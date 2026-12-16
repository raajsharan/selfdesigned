// Weekly Report > Weekly Status Report and Update Weekly Status: the sections (data, edited by the team), the settings, the saved snapshots, the report itself and the scheduler that saves
// a snapshot every week. The HTTP side is controllers/weeklyStatusController.js. Where the figures come from: collect.js (database, the same for everybody) and view.js (pure, per user).
const crypto = require('crypto');
const db = require('../../config/db');
const { getSetting, setSetting } = require('../settingsService');
const { pageKey } = require('../../config/pages');
const { audit } = require('../auditService');
const { bad, notFound, forbidden } = require('../../utils/httpError');
const C = require('./constants');
const schedule = require('./schedule');
const { collect } = require('./collect');
const { makeCache, ttlFromEnv } = require('./cache');
const { buildView, sectionData } = require('./view');
const { isObj, parseId, whoIs, sanitizeSettings, applySettings, cleanTitle, cleanContent, parsePagesParam } = require('./validate');

const LOCK_SECTIONS = 7340501;    // pg_advisory_xact_lock keys: one writer at a time to the list of sections / to the snapshots
const LOCK_SNAPSHOTS = 7340502;
const lock = (client, key) => client.query('SELECT pg_advisory_xact_lock($1)', [key]);

/** An administrator (the same rule as the delete route): the only one who can remove a saved report, so the only one who can replace one. */
const isAdmin = (user) => !!user && ['superadmin', 'admin'].includes(user.role);

// The raw figures of the live report are the same for everybody, so they are counted once for a few seconds and shared (see cache.js). WEEKLY_STATUS_CACHE_MS=0 turns this off.
const liveRaw = makeCache({ ttlMs: ttlFromEnv(process.env.WEEKLY_STATUS_CACHE_MS, C.LIVE_CACHE_MS) });
const clearLiveCache = () => liveRaw.clear();

// ------------------------------------------------------------------------------------------------ settings
async function getSettings() { return sanitizeSettings(await getSetting(C.SETTINGS_KEY, C.DEFAULT_SETTINGS)); }

async function saveSettings(body) {
  const next = applySettings(await getSettings(), body);
  await setSetting(C.SETTINGS_KEY, next);
  return next;
}

// ------------------------------------------------------------------------------------------------ sections
const SECTION_COLS = 'id, key, title, kind, auto_type, content, sort_order, updated_at, updated_by';
const sectionOut = (r) => ({ id: r.id, key: r.key, title: r.title, kind: r.kind, auto_type: r.auto_type, content: r.content, sort_order: r.sort_order, updated_at: r.updated_at, updated_by: r.updated_by });

async function listSections() {
  return (await db.query(`SELECT ${SECTION_COLS} FROM weekly_status_sections ORDER BY sort_order, id`)).rows.map(sectionOut);
}
async function getSection(id) {
  const { rows } = await db.query(`SELECT ${SECTION_COLS} FROM weekly_status_sections WHERE id = $1`, [id]);
  return rows[0] ? sectionOut(rows[0]) : null;
}

/** Adds a section at the end. Manual: the text is the body. Auto: one of the four kinds of figures, with the text as notes under them. */
async function createSection(user, body) {
  if (!isObj(body)) throw bad('Send the section as a JSON object');
  const title = cleanTitle(body.title);
  if (body.kind !== 'manual' && body.kind !== 'auto') throw bad('The kind must be "manual" or "auto"');
  let autoType = null;
  if (body.kind === 'auto') {
    if (typeof body.auto_type !== 'string' || !C.AUTO_TYPE_KEYS.includes(body.auto_type)) throw bad(`An automatic section needs an auto_type: ${C.AUTO_TYPE_KEYS.join(', ')}`);
    autoType = body.auto_type;
  }
  const content = body.content === undefined || body.content === null ? '' : cleanContent(body.content);
  return db.withTx(async (client) => {
    await lock(client, LOCK_SECTIONS);
    const { rows: [c] } = await client.query('SELECT COUNT(*)::int AS n, COALESCE(MAX(sort_order), 0) AS top FROM weekly_status_sections');
    if (c.n >= C.LIMITS.sections) throw bad(`A report can have at most ${C.LIMITS.sections} sections`);
    const key = `s${crypto.randomBytes(6).toString('hex')}`;
    const { rows } = await client.query(
      `INSERT INTO weekly_status_sections (key, title, kind, auto_type, content, sort_order, updated_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING ${SECTION_COLS}`,
      [key, title, body.kind, autoType, content, c.top + 1, whoIs(user)]);
    return sectionOut(rows[0]);
  });
}

/**
 * Renames a section and / or changes its text. With `expected_updated_at` the change only happens when the section is still as that person last loaded it: otherwise nothing changes and
 * { conflict: <the section as it is now> } comes back (two people editing the same section). Resolves { section } | { conflict } and throws 404 / 400.
 */
async function updateSection(user, id, body) {
  if (!isObj(body)) throw bad('Send the changes as a JSON object');
  const title = body.title === undefined ? null : cleanTitle(body.title);
  const content = body.content === undefined ? null : cleanContent(body.content);
  if (title === null && content === null) throw bad('Send a title and / or the content to change');
  let expected = null;
  if (body.expected_updated_at !== undefined && body.expected_updated_at !== null) {
    if (typeof body.expected_updated_at !== 'string' || Number.isNaN(new Date(body.expected_updated_at).getTime())) throw bad('"expected_updated_at" must be the updated_at of the section as you loaded it');
    expected = new Date(body.expected_updated_at).toISOString();
  }
  // One statement: the check and the change cannot be separated by somebody else's save. (Time stamps are compared to the millisecond, the precision the API shows.)
  const { rows } = await db.query(
    `UPDATE weekly_status_sections SET title = COALESCE($2::text, title), content = COALESCE($3::text, content), updated_at = now(), updated_by = $4
     WHERE id = $1 AND ($5::timestamptz IS NULL OR date_trunc('milliseconds', updated_at) = date_trunc('milliseconds', $5::timestamptz)) RETURNING ${SECTION_COLS}`,
    [id, title, content, whoIs(user), expected]);
  if (rows[0]) return { section: sectionOut(rows[0]), changed: { title: title !== null, content: content !== null } };
  const current = await getSection(id);
  if (!current) throw notFound('Section not found');
  return { conflict: current };
}

/** The new order: `ids` must be exactly the ids of all the sections, each once. */
async function reorderSections(ids) {
  if (!Array.isArray(ids) || ids.length > C.LIMITS.sections) throw bad('Send the ids of all the sections, in the new order');
  const list = ids.map((v) => (typeof v === 'number' ? parseId(v) : null));
  if (list.some((v) => v === null)) throw bad('Every id must be a whole number');
  if (new Set(list).size !== list.length) throw bad('An id is listed twice');
  return db.withTx(async (client) => {
    await lock(client, LOCK_SECTIONS);
    const have = (await client.query('SELECT id FROM weekly_status_sections')).rows.map((r) => r.id);
    if (have.length !== list.length || !have.every((i) => list.includes(i))) throw bad('The list must contain every section exactly once. The list of sections has changed: reload it and try again');
    await client.query('UPDATE weekly_status_sections s SET sort_order = x.pos FROM unnest($1::int[]) WITH ORDINALITY AS x(id, pos) WHERE s.id = x.id', [list]);
    return list.length;
  });
}

async function deleteSection(id) {
  return db.withTx(async (client) => {
    await lock(client, LOCK_SECTIONS);
    const { rows } = await client.query('DELETE FROM weekly_status_sections WHERE id = $1 RETURNING kind, auto_type, char_length(title) AS title_length, char_length(content) AS content_length', [id]);
    if (!rows[0]) throw notFound('Section not found');
    return rows[0];
  });
}

/** The 15 sections a new installation starts with. Only ever inserts into an EMPTY table; ensureSchema.js runs it once (a flag in app_settings), so deleting them all is never undone. */
async function seedDefaultSections() {
  return db.withTx(async (client) => {
    await lock(client, LOCK_SECTIONS);
    if ((await client.query('SELECT COUNT(*)::int AS n FROM weekly_status_sections')).rows[0].n > 0) return 0;
    for (const [i, s] of C.DEFAULT_SECTIONS.entries()) {
      await client.query('INSERT INTO weekly_status_sections (key, title, kind, auto_type, content, sort_order) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (key) DO NOTHING',
        [s.key, s.title, s.kind, s.auto_type || null, '', i + 1]);
    }
    return C.DEFAULT_SECTIONS.length;
  });
}

// ------------------------------------------------------------------------------------------------ snapshots
const SNAP_META = "id, to_char(week_date, 'YYYY-MM-DD') AS week_date, saved_at, source, saved_by";
const snapMeta = (r) => ({ id: r.id, week_date: r.week_date, saved_at: r.saved_at, source: r.source, saved_by: r.saved_by });

/**
 * The saved weeks (newest first), the server's date today (the date "Save snapshot now" is dated with, which is not always the browser's) and the next automatic save:
 * { at, week_date, enabled, skip }. `skip` says when that save will NOT happen, because it never overwrites and never re-creates: { reason: 'exists', snapshot } when a report dated that
 * day is already saved (for example by hand earlier that day), { reason: 'deleted' } when the automatic report of that day was deleted; null otherwise.
 */
async function listSnapshots(now = new Date()) {
  const s = await getSettings();
  const next = schedule.nextSlot(now, s.day, s.hour); const nextDate = schedule.localDateString(next);
  let skip = null;
  if (s.enabled) {
    const existing = await snapshotOn(nextDate);
    if (existing) skip = { reason: 'exists', snapshot: existing };
    else if ((await deletedSlots()).includes(nextDate)) skip = { reason: 'deleted' };
  }
  return {
    snapshots: (await db.query(`SELECT ${SNAP_META} FROM weekly_status_snapshots ORDER BY week_date DESC, id DESC`)).rows.map(snapMeta),
    today: schedule.localDateString(now),
    next: { at: s.enabled ? next.toISOString() : null, week_date: nextDate, enabled: s.enabled, skip },
  };
}
// The dates of automatic snapshots that an administrator deleted. The scheduler is stateless (it only asks "is the latest slot recent and is nothing dated that day?"), so without this a
// deleted automatic report would be saved again at the next check, with today's figures under the old date.
const DELETED_SLOTS_KEY = 'weekly_status_deleted_slots';
async function deletedSlots(client = db) {
  const { rows } = await client.query('SELECT value FROM app_settings WHERE key = $1', [DELETED_SLOTS_KEY]);
  const dates = rows[0] && rows[0].value && Array.isArray(rows[0].value.dates) ? rows[0].value.dates : [];
  return dates.filter((d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d));
}
async function rememberDeletedSlot(client, weekDate) {
  const dates = [weekDate, ...(await deletedSlots(client)).filter((d) => d !== weekDate)].slice(0, 20);   // only the latest slots can still be due, 20 is plenty
  await client.query(`INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [DELETED_SLOTS_KEY, JSON.stringify({ dates })]);
}

async function snapshotOn(weekDate, client = db) {
  const { rows } = await client.query(`SELECT ${SNAP_META} FROM weekly_status_snapshots WHERE week_date = $1`, [weekDate]);
  return rows[0] ? snapMeta(rows[0]) : null;
}

/**
 * Saves the report as it is now, dated `weekDate` (a "YYYY-MM-DD"). Never overwrites a snapshot of another date. One of that date already there: with `replace` (a manual save
 * only) it is replaced, otherwise nothing is saved and { exists: <that snapshot> } comes back. Replacing deletes a saved report, so, like deleting one, it needs an administrator
 * (anybody else gets a 403 and nothing is touched). Resolves { snapshot, replaced, replaced_snapshot, size, sections } or { exists }; `replaced_snapshot` is the id, source, saved_at and
 * saved_by of the report that was replaced (the audit log keeps them).
 * The saved copy holds the title, the team label, a copy of the sections AS THEY ARE NOW and the raw figures: later edits of the sections never change it.
 */
async function saveSnapshot({ weekDate, source, user = null, replace = false, now = new Date(), loadAgents } = {}) {
  const wantReplace = replace === true && source === 'manual';
  const mayReplace = wantReplace && isAdmin(user);
  const before = await snapshotOn(weekDate);
  if (before && !wantReplace) return { exists: before };   // checked first: collecting the figures can take a while
  if (before && !mayReplace) throw forbidden('Only an administrator can replace a saved report');
  const settings = await getSettings();
  const raw = await collect({ now, ...(loadAgents ? { loadAgents } : {}) });
  const sections = (await listSections()).map((s) => ({ key: s.key, title: s.title, kind: s.kind, auto_type: s.auto_type, content: s.content }));
  const payload = { generated_at: raw.generated_at, title: settings.report_title, team_label: settings.team_label, sections, raw };
  return db.withTx(async (client) => {
    await lock(client, LOCK_SNAPSHOTS);
    if (source === 'auto' && (await deletedSlots(client)).includes(weekDate)) return { suppressed: true };   // an administrator deleted this automatic report: it is not made again
    let replacedSnapshot = null;
    if (mayReplace) {
      const gone = (await client.query('DELETE FROM weekly_status_snapshots WHERE week_date = $1 RETURNING id, source, saved_at, saved_by', [weekDate])).rows[0];
      if (gone) replacedSnapshot = { id: gone.id, source: gone.source, saved_at: gone.saved_at, saved_by: gone.saved_by };
    }
    const { rows } = await client.query(
      `INSERT INTO weekly_status_snapshots (week_date, source, saved_by, payload) VALUES ($1,$2,$3,$4) ON CONFLICT (week_date) DO NOTHING
       RETURNING ${SNAP_META}, octet_length(payload::text) AS size`, [weekDate, source, source === 'manual' ? whoIs(user) : null, JSON.stringify(payload)]);
    if (!rows[0]) return { exists: await snapshotOn(weekDate, client) };   // somebody else saved the same date a moment ago
    return { snapshot: snapMeta(rows[0]), replaced: replacedSnapshot !== null, replaced_snapshot: replacedSnapshot, size: rows[0].size, sections: sections.length };
  });
}

/** "Save snapshot now": dated TODAY (the server's local date). An existing snapshot of today is only replaced with replace = true. */
function saveSnapshotNow(user, { replace = false, now = new Date(), loadAgents } = {}) {
  return saveSnapshot({ weekDate: schedule.localDateString(now), source: 'manual', user, replace, now, loadAgents });
}

async function deleteSnapshot(id) {
  return db.withTx(async (client) => {
    await lock(client, LOCK_SNAPSHOTS);   // the same lock as a save: the scheduler cannot save this date again between the delete and the note below
    const { rows } = await client.query("DELETE FROM weekly_status_snapshots WHERE id = $1 RETURNING to_char(week_date, 'YYYY-MM-DD') AS week_date, source", [id]);
    if (!rows[0]) throw notFound('Snapshot not found');
    if (rows[0].source === 'auto') await rememberDeletedSlot(client, rows[0].week_date);
    return rows[0];
  });
}

// ------------------------------------------------------------------------------------------------ the scheduler
const skipLogged = new Set();   // "<reason>:<date>" of the skipped slots that were already logged (one line each, however often the check runs)
const logSkipOnce = (log, reason, weekDate, text) => { const k = `${reason}:${weekDate}`; if (skipLogged.has(k)) return; if (skipLogged.size > 50) skipLogged.clear(); skipLogged.add(k); log(text); };
/**
 * One look at the clock (the scheduler calls it every 30 minutes; tests call it with their own `now`). The slot is the settings' weekday at their hour, in server local time.
 * It saves a snapshot (source "auto", nobody as the author) when it is enabled, the most recent slot at or before `now` is at most 24 hours old and no snapshot is dated that day.
 * It never backdates beyond 24 hours, never overwrites, and two checks at once cannot save twice (the unique week_date). Resolves { saved, reason?, week_date?, snapshot? }.
 */
async function checkAndSave({ now = new Date(), loadAgents, log = console.log } = {}) {
  const s = await getSettings();
  if (!s.enabled) return { saved: false, reason: 'disabled' };
  const due = schedule.dueSlot(now, s.day, s.hour);
  if (!due.due) {
    logSkipOnce(log, 'old', due.week_date, `[weekly-status] skipped the slot of ${due.week_date}: it is more than 24 hours old, a snapshot is never backdated`);
    return { saved: false, reason: 'slot-too-old', week_date: due.week_date };
  }
  const r = await saveSnapshot({ weekDate: due.week_date, source: 'auto', now, loadAgents });
  if (r.suppressed) {
    logSkipOnce(log, 'deleted', due.week_date, `[weekly-status] skipped the slot of ${due.week_date}: its automatic report was deleted by an administrator, it is not made again`);
    return { saved: false, reason: 'deleted', week_date: due.week_date };
  }
  if (r.exists) {
    if (r.exists.source === 'manual') logSkipOnce(log, 'manual', due.week_date, `[weekly-status] skipped the slot of ${due.week_date}: a report of that day was already saved by hand (snapshot ${r.exists.id}), the automatic save never overwrites a saved report`);
    return { saved: false, reason: 'exists', week_date: due.week_date };
  }
  audit(null, 'create', 'weekly_status_snapshot', r.snapshot.id, { week_date: due.week_date, source: 'auto', sections: r.sections, size_bytes: r.size });
  log(`[weekly-status] saved snapshot for ${due.week_date}`);
  return { saved: true, week_date: due.week_date, snapshot: r.snapshot };
}

/** Starts the weekly check: 30 seconds after the start, then every 30 minutes. Does nothing twice at once. */
function startScheduler({ firstMs = C.FIRST_CHECK_MS, everyMs = C.CHECK_EVERY_MS } = {}) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try { await checkAndSave(); } catch (e) { console.error('[weekly-status] check failed:', e.message); } finally { running = false; }
  };
  const first = setTimeout(tick, firstMs); const timer = setInterval(tick, everyMs);
  first.unref(); timer.unref();
  return { tick, stop() { clearTimeout(first); clearInterval(timer); } };
}

// ------------------------------------------------------------------------------------------------ the report
/** Parts of the stored payload, defensively (the payload is JSON that may come from another version). */
const payloadSections = (p) => (Array.isArray(p.sections) ? p.sections.filter(isObj) : []);

/**
 * The report for one user: live ("Current") or a saved snapshot. The raw figures are the same for everybody; what this user may see of them is worked out here, now, from THEIR
 * pages (so a snapshot never shows a page the reader cannot open). `query` = { snapshot: id, pages: "slug,slug" }.
 */
async function report(user, query = {}) {
  const wantsSnapshot = query.snapshot !== undefined && query.snapshot !== null && query.snapshot !== '';
  const base = { mode: 'live', snapshot: null, report_date: schedule.localDateString(new Date()) };
  let raw; let sections; let title; let teamLabel; let generatedAt;
  if (wantsSnapshot) {
    const id = parseId(query.snapshot);
    const row = id === null ? null : (await db.query(`SELECT ${SNAP_META}, payload FROM weekly_status_snapshots WHERE id = $1`, [id])).rows[0];
    if (!row) throw notFound('Snapshot not found');
    const p = isObj(row.payload) ? row.payload : {};
    raw = isObj(p.raw) ? p.raw : {};
    sections = payloadSections(p).map((s) => ({ id: null, key: String(s.key), title: String(s.title || ''), kind: s.kind === 'auto' ? 'auto' : 'manual', auto_type: s.kind === 'auto' ? s.auto_type || null : null, content: typeof s.content === 'string' ? s.content : '' }));
    title = typeof p.title === 'string' ? p.title : C.DEFAULT_SETTINGS.report_title; teamLabel = typeof p.team_label === 'string' ? p.team_label : '';
    generatedAt = p.generated_at || row.saved_at;
    Object.assign(base, { mode: 'snapshot', snapshot: snapMeta(row), report_date: row.week_date });
  } else {
    const settings = await getSettings();
    raw = await liveRaw.get(() => collect());
    sections = (await listSections()).map((s) => ({ id: s.id, key: s.key, title: s.title, kind: s.kind, auto_type: s.kind === 'auto' ? s.auto_type : null, content: s.content }));
    title = settings.report_title; teamLabel = settings.team_label; generatedAt = raw.generated_at;
  }
  const pages = (Array.isArray(raw.pages) ? raw.pages : []).filter((p) => p && typeof p.slug === 'string' && user.pages.has(pageKey(p.slug))).map((p) => ({ slug: p.slug, title: String(p.title || p.slug) }));
  const asked = new Set(parsePagesParam(query.pages));
  const selected = asked.size ? pages.filter((p) => asked.has(p.slug)).map((p) => p.slug) : [];   // a slug that is unknown or not allowed is ignored; none left = all
  const view = buildView(raw, { allowedSlugs: pages.map((p) => p.slug), selectedSlugs: selected, can: (k) => user.pages.has(k) });
  return {
    ...base, generated_at: generatedAt, title, team_label: teamLabel, pages, selected, kpis: view.kpis,
    sections: sections.map((s, i) => ({ id: s.id, number: i + 1, key: s.key, title: s.title, kind: s.kind, auto_type: s.auto_type, content: s.content, ...sectionData(view, s) })),
  };
}

module.exports = {
  AUTO_TYPES: C.AUTO_TYPES, LIMITS: C.LIMITS, DEFAULT_SECTIONS: C.DEFAULT_SECTIONS,
  getSettings, saveSettings, applySettings, sanitizeSettings,
  listSections, getSection, createSection, updateSection, reorderSections, deleteSection, seedDefaultSections,
  listSnapshots, saveSnapshot, saveSnapshotNow, deleteSnapshot, snapshotOn, report,
  checkAndSave, startScheduler, parseId, parsePagesParam, isAdmin, clearLiveCache,
};
