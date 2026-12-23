// The ManageEngine agent state of an asset: ONE rule, used by the ME Status page (GET /api/software-status) and by the copy of it stored on every record
// (the "ManageEngine Agent" field, data->me_agent_status), so the page and the records can never disagree.
//
//   Pure part      agentIndex, agentStateOf, planChanges, STATE_WORD, createGate    no database, no network
//   Database part  loadEc, syncMeAgentStatus, refresh, afterStatusLoad, scheduler   the sync that keeps the stored copy current
//
// The rule (what ME Status has always done): an asset that takes no agent (ESXi / Proxmox VE hosts, appliances) is not applicable; otherwise the Endpoint Central
// computer that matches (MAC, then host name, then VM name, then IP) decides: Live = healthy, anything else but Unknown = down; when EC does not know the asset (or says
// Unknown) our own last install / verify check decides (failed / installed / not installed); without any check the answer is "not installed" when EC answered and
// "not checked" when it could not be reached.
const db = require('../config/db');
const svc = require('./endpointCentralService');
const shortName = require('../utils/shortName');
const { agentOs, pageTitles } = require('../utils/agentOs');
const { ME_AGENT_FIELD } = require('./pageService');
const { makeScheduler } = require('./schedulerFactory');
const { audit } = require('./auditService');

/** state -> the word ME Status shows for it (the labels of frontend/src/pages/MEStatus/index.jsx; the tests keep the two lists equal). */
const STATE_WORD = {
  healthy: 'Healthy', down: 'Down', installed: 'Installed', not_installed: 'Not installed', failed: 'Check failed', not_checked: 'Unknown', not_applicable: 'Not applicable',
};
const wordOf = (state) => STATE_WORD[state];

const macKey = (m) => String(m || '').toUpperCase().replace(/[^0-9A-F]/g, '');

/**
 * Lookup of the Endpoint Central computers by short name, IP and MAC (a later computer with the same key wins). An empty key never matches: an asset with no MAC or no
 * host name must not "match" a computer whose MAC or name is blank (the Weekly Status report always worked that way).
 */
function agentIndex(agents) {
  const byName = new Map(); const byIp = new Map(); const byMac = new Map();
  for (const a of agents || []) {
    const n = shortName(a.name); if (n) byName.set(n, a);
    if (a.ip_address) byIp.set(a.ip_address, a);
    const m = macKey(a.mac_address); if (m) byMac.set(m, a);
  }
  return {
    find(rec) {
      const m = macKey(rec.mac_address); const h = shortName(rec.hostname); const v = shortName(rec.vm_name);
      return (m && byMac.get(m)) || (h && byName.get(h)) || (v && byName.get(v)) || (rec.ip_address && byIp.get(rec.ip_address)) || null;
    },
  };
}

/**
 * { state, match } of one asset. `a` = { source, os_type, hostname, vm_name, ip_address, mac_address, local_installed, local_checked_at, local_error } (the local_* columns are
 * the asset's me_agent_status row). `ctx` = { index (agentIndex), error (why Endpoint Central could not be asked, or null), titles (Map page slug -> title) }.
 */
function agentStateOf(a, ctx) {
  // VMware ESXi / Proxmox VE hosts and appliances take no agent: not applicable, whatever Endpoint Central knows about them.
  if (!agentOs(a.os_type, a.source, ctx.titles && ctx.titles.get(a.source))) return { state: 'not_applicable', match: null };
  const m = ctx.index.find(a);
  let state;
  // Endpoint Central is the source of truth when it knows the asset; otherwise fall back to our own last check.
  if (m && m.status !== 'Unknown') state = m.status === 'Live' ? 'healthy' : 'down';
  else if (a.local_error) state = 'failed';
  else if (a.local_installed) state = 'installed';
  else if (!ctx.error || a.local_checked_at) state = 'not_installed';
  else state = 'not_checked';
  return { state, match: m };
}

/**
 * What a run writes. `rows` = [{ id, stored (the word on the record now, or null), ...the asset columns }]. A row is written when its word differs from the stored one,
 * with ONE exception: "Unknown" (Endpoint Central could not be asked and no check of ours exists) never replaces a word that is already there, so a short outage of
 * Endpoint Central does not blank every record. Returns { changes: [[id, word]], checked, kept }.
 */
function planChanges(rows, ctx) {
  const changes = []; let kept = 0;
  for (const r of rows) {
    const { state } = agentStateOf(r, ctx);
    const word = wordOf(state);
    if (word === r.stored) continue;
    if (state === 'not_checked' && r.stored) { kept += 1; continue; }
    changes.push([r.id, word]);
  }
  return { changes, checked: rows.length, kept };
}

/**
 * A trigger: runs `fn` at once, then at most once per `minMs`. A call inside the window is not lost: one more run is queued for when the window ends (any number of calls
 * in between share it). Returns 'ran', 'queued' or 'dropped' (already queued). Timers are injectable for the tests.
 */
function createTrigger(minMs, fn, { now = Date.now, setTimer = setTimeout } = {}) {
  let last = -Infinity; let pending = null;
  return () => {
    const t = now();
    if (t - last >= minMs) { last = t; fn(); return 'ran'; }
    if (pending) return 'dropped';
    pending = setTimer(() => { pending = null; last = now(); fn(); }, Math.max(0, last + minMs - t));
    if (pending && pending.unref) pending.unref();
    return 'queued';
  };
}

/** A gate that opens at most once per `minMs`. */
function createGate(minMs, now = Date.now) {
  let last = -Infinity;
  return () => { const t = now(); if (t - last < minMs) return false; last = t; return true; };
}

// ------------------------------------------------------------------------------------------------------------------ the database part
/** The Endpoint Central computers, or why there are none: { agents, error }. The message is the one ME Status shows. */
async function loadEc() {
  const cfg = await svc.getConfig();
  let agents = []; let error = null;
  if (cfg.base_url && (cfg.has_api_key || cfg.session_active)) {
    try { agents = await svc.listComputers(); } catch (e) { error = e.message; }
  } else error = 'Endpoint Central is not configured or the session has expired';
  return { agents, error };
}

const CHUNK = 1000;
const FIELD_FILTER = JSON.stringify([{ key: ME_AGENT_FIELD }]);
const log = (what, e) => console.error(`[me-agent-field] ${what}:`, e && e.message ? e.message : e);

/** One run: states of the (selected) records of the pages that have the field, written where they differ. */
async function run({ pageId, pageSlug, assetIds, trigger = 'manual' } = {}) {
  const { agents, error } = await loadEc();
  const params = [FIELD_FILTER];
  const where = ["p.kind = 'records'", 'r.is_deleted = FALSE', 'r.is_decommissioned = FALSE', "p.config->'fields' @> $1::jsonb"];
  if (pageId !== undefined && pageId !== null) { params.push(pageId); where.push(`p.id = $${params.length}`); }
  if (pageSlug) { params.push(pageSlug); where.push(`p.slug = $${params.length}`); }
  if (assetIds) { params.push(assetIds.map(Number).filter(Number.isSafeInteger)); where.push(`r.id = ANY($${params.length}::bigint[])`); }
  const { rows } = await db.query(
    `SELECT r.id, p.slug AS source, r.os_type, r.hostname, r.vm_name, r.ip_address, r.mac_address, r.data->>'${ME_AGENT_FIELD}' AS stored,
            l.installed AS local_installed, l.last_checked_at AS local_checked_at, l.check_error AS local_error
     FROM inventory_records r JOIN inventory_pages p ON p.id = r.page_id
     LEFT JOIN me_agent_status l ON l.source = p.slug AND l.asset_id = r.id
     WHERE ${where.join(' AND ')} ORDER BY r.id`, params);
  const ctx = { index: agentIndex(agents), error, titles: await pageTitles() };
  const plan = planChanges(rows, ctx);

  // Set-based and in chunks, one short transaction each: only the one JSON key of rows whose word differs changes. updated_at, updated_by and the activity log of the
  // record are NOT touched (this is a system write: "Last updated" and the sort by it must not move), and a user saving the record meanwhile keeps all of their changes.
  let changed = 0; let busy = 0;
  for (let i = 0; i < plan.changes.length; i += CHUNK) {
    const part = plan.changes.slice(i, i + CHUNK);
    try {
      changed += await db.withTx(async (c) => {
        await c.query("SET LOCAL lock_timeout = '3s'");   // a record somebody is saving this very moment is left for the next run instead of waiting for it
        const res = await c.query(
          `UPDATE inventory_records r SET data = jsonb_set(r.data, ARRAY[$3::text], to_jsonb(v.word), true)
           FROM unnest($1::bigint[], $2::text[]) AS v(id, word)
           WHERE r.id = v.id AND r.is_deleted = FALSE AND r.is_decommissioned = FALSE AND r.data->>$3::text IS DISTINCT FROM v.word
             AND EXISTS (SELECT 1 FROM inventory_pages p WHERE p.id = r.page_id AND p.config->'fields' @> $4::jsonb)`,
          [part.map((x) => x[0]), part.map((x) => x[1]), ME_AGENT_FIELD, FIELD_FILTER]);
        return res.rowCount;
      });
    } catch (e) {
      if (e.code === '55P03' || e.code === '40P01') { busy += part.length; continue; }   // lock timeout / deadlock: try again next run
      throw e;
    }
  }
  const out = { checked: plan.checked, changed, kept: plan.kept, busy, ec_error: error, trigger };
  if (changed && trigger !== 'record-save') audit(null, 'me_agent_status_sync', 'inventory_records', null, { trigger, checked: out.checked, changed, kept: out.kept, ec: error ? 'unreachable' : 'ok' });   // counts only
  return out;
}

// Runs are serialised in this process (two at once would only repeat each other's work). A run that is still waiting for its turn is shared by everybody who asks for the
// same thing: a full run by every full run, a run for some records of a page by every later request for that page (their record ids are added to it). So a burst of
// saves, or an Endpoint Central that does not answer, cannot pile up a queue of runs.
let chain = Promise.resolve(); let fullWaiting = null; const targetedWaiting = new Map();
/**
 * Brings the stored field up to date. Options: pageId / pageSlug (one page), assetIds (some records of it), trigger (a label for the audit entry).
 * Resolves to { checked, changed, kept, busy, ec_error, trigger }.
 */
function syncMeAgentStatus(opts = {}) {
  if (Array.isArray(opts.assetIds) && !opts.assetIds.length) return Promise.resolve({ checked: 0, changed: 0, kept: 0, busy: 0, ec_error: null, trigger: opts.trigger || 'manual' });
  const full = (opts.pageId === undefined || opts.pageId === null) && !opts.pageSlug && !opts.assetIds;
  if (full && fullWaiting) return fullWaiting;
  let p;
  if (opts.assetIds) {
    const scope = `${opts.pageId ?? ''}|${opts.pageSlug || ''}`; const waiting = targetedWaiting.get(scope);
    if (waiting) { opts.assetIds.forEach((id) => waiting.ids.add(String(id))); return waiting.promise; }
    const w = { ids: new Set(opts.assetIds.map(String)), promise: null };
    w.promise = chain.then(() => { targetedWaiting.delete(scope); return run({ ...opts, assetIds: [...w.ids] }); });
    targetedWaiting.set(scope, w);
    p = w.promise;
  } else {
    p = chain.then(() => { if (full) fullWaiting = null; return run(opts); });
    if (full) fullWaiting = p;
  }
  chain = p.catch(() => {});
  return p;
}

/** The same, for the paths that must not wait for it or fail because of it (a record save, an install result): errors are logged and dropped. */
function refresh(opts) { return syncMeAgentStatus(opts).catch((e) => log('refresh failed', e)); }

/**
 * After a load of the ME Status page: a full run, at most once a minute (a busy page cannot cause a storm). A load inside the minute is not lost: one more run follows when
 * the minute is over, so the stored field catches up with what the page just showed. Never waits and never fails the page.
 */
const statusTrigger = createTrigger(60000, () => { setImmediate(() => { refresh({ trigger: 'me-status' }); }); });
function afterStatusLoad() { statusTrigger(); }

const scheduler = makeScheduler('me_agent_field', () => syncMeAgentStatus({ trigger: 'scheduler' }), { enabled: true, interval_minutes: 30, last_run: null });   // on by default, every 30 minutes
const STARTUP_DELAY_MS = 5000;
/** Called once at start-up: the scheduler, and a first run a few seconds in so the field is filled without waiting for the first scheduled one. */
function start() {
  scheduler.start();
  setTimeout(() => { refresh({ trigger: 'startup' }); }, STARTUP_DELAY_MS).unref();
}

module.exports = { STATE_WORD, wordOf, macKey, agentIndex, agentStateOf, planChanges, createGate, createTrigger, loadEc, syncMeAgentStatus, refresh, afterStatusLoad, scheduler, start, FIELD: ME_AGENT_FIELD };
