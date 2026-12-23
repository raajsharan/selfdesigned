// Asset Transfer (Administration): moves records from one records page to another.
//
// A transfer is a MOVE: the same inventory_records row (same id, created_at, created_by, audit history and discovery links) changes page_id. Everything travels:
// the data values converted to the fields of the target page, and ALL stored passwords as ciphertext (never decrypted here). A source field that has no match on the
// target is not dropped: its value stays in the record's data (a password in secrets) under its original key, so moving the record back restores everything.
//
// Field mapping, in this order: same role, same key, same normalised label (the last two only with a compatible type), then none. A password field maps only to a
// password field, and two fields that carry different roles are never matched by key or label.
//
// Nothing here edits recordController.js. The record engine (recordController.engine) supplies the shared rules (isVisible, finalize, normalizeMac, assertGlobalUnique,
// assertFieldUnique); the few things that must be done differently (collecting every problem of a record instead of the first, batching the checks of a preview) are written here.
const db = require('../config/db');
const { pageKey } = require('../config/pages');
const { bad, forbidden } = require('../utils/httpError');
const { getPageBySlug, promote, ROLE_COLUMNS, KEY_RE, isSystemField } = require('./pageService');
const { getRange, formatTag, validateTag } = require('./tagRangeService');
const registerDiscovery = require('./discoveryRegistrationService');
const { engine } = require('../controllers/recordController');

const MAX_IDS = 1000;
const COLS = Object.values(ROLE_COLUMNS);
const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
const isEmpty = (v) => v === undefined || v === null || v === '';
const stored = (f) => f.type !== 'hostname_suggest' && !isSystemField(f);  // computed on the form, never stored; and a system field (the ManageEngine agent state) is not mapped: its value simply stays in the record's data
const fieldsOf = (page) => ((page.config && page.config.fields) || []).filter(stored);
const recName = (r) => r.vm_name || r.hostname || r.ip_address || `#${r.id}`;
const jsonEq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---------------------------------------------------------------------------------------------------------------- access
/** The page `slug`, when it is a records page this user may open. 404 unknown, 403 not allowed, 400 not a records page. */
async function openPage(user, slug, label) {
  if (typeof slug !== 'string' || !slug) throw bad(`Choose the ${label} inventory`);
  const page = await getPageBySlug(slug);
  if (!user.pages.has(pageKey(page.slug))) throw forbidden(`You do not have access to "${page.title}"`);
  if (page.kind !== 'records') throw bad(`"${page.title}" is not a records page`);
  return page;
}
async function openPair(user, from, to) {
  const F = await openPage(user, from, 'From');
  const T = await openPage(user, to, 'To');
  if (F.id === T.id) throw bad('From and To must be two different inventories');
  return { F, T };
}
function cleanIds(ids) {
  if (!Array.isArray(ids) || !ids.length) throw bad('Select at least one record');
  if (ids.length > MAX_IDS) throw bad(`A transfer moves at most ${MAX_IDS} records at a time`);
  const out = []; const seen = new Set();
  for (const x of ids) {
    const n = Number(x);
    if (!Number.isSafeInteger(n) || n < 1) throw bad('Record ids must be positive whole numbers');
    if (!seen.has(n)) { seen.add(n); out.push(n); }
  }
  return out;
}

/** Every records page the user may open, with the number of active records on it. */
async function listPages(user) {
  const { rows } = await db.query("SELECT id, slug, title, icon, description FROM inventory_pages WHERE kind = 'records' ORDER BY sort_order, id");
  const open = rows.filter((p) => user.pages.has(pageKey(p.slug)));
  const counts = new Map((await db.query('SELECT page_id, COUNT(*)::int AS n FROM inventory_records WHERE page_id = ANY($1::int[]) AND is_deleted = FALSE AND is_decommissioned = FALSE GROUP BY page_id', [open.map((p) => p.id)])).rows.map((r) => [r.page_id, r.n]));
  return open.map((p) => ({ slug: p.slug, title: p.title, icon: p.icon, description: p.description, records: counts.get(p.id) || 0 }));
}

// ---------------------------------------------------------------------------------------------------------------- the list
/** Where the five listed columns of a page come from: a promoted column (a field with that role) or a field found by its label. Keys are validated before they go into SQL. */
function listSpec(page) {
  const fs = fieldsOf(page).filter((f) => f.type !== 'password');
  const roleOf = (role) => fs.find((f) => f.role === role);
  const byLabel = (re) => fs.find((f) => KEY_RE.test(f.key) && (re.test(norm(f.label)) || re.test(norm(f.key))));
  const fieldSql = (f) => `NULLIF(r.data->>'${f.key}', '')`;
  const nameFields = [byLabel(/^(vm)?name$|^(vm|server|host|device|machine|computer|asset)name$|^hostname$/)].filter(Boolean);
  const name = `COALESCE(${['NULLIF(r.vm_name, \'\')', 'NULLIF(r.hostname, \'\')', ...nameFields.map(fieldSql)].join(', ')})`;
  const ip = 'NULLIF(r.ip_address, \'\')';
  const typeField = fs.find((f) => KEY_RE.test(f.key) && f.key === 'asset_type') || byLabel(/^(asset)?type$/);
  const type = typeField ? { label: 'Asset Type', sql: fieldSql(typeField) } : roleOf('os') ? { label: 'OS', sql: 'NULLIF(r.os_type, \'\')' } : null;
  const statusField = roleOf('status') ? null : byLabel(/^(server)?status$/);
  const status = roleOf('status') ? 'NULLIF(r.server_status, \'\')' : statusField ? fieldSql(statusField) : null;
  const locField = roleOf('location') ? null : byLabel(/^location$/);
  const location = roleOf('location') ? 'NULLIF(r.location, \'\')' : locField ? fieldSql(locField) : null;
  return { name, ip, type, status, location };
}
const ipOrder = "CASE WHEN r.ip_address ~ '^[0-9]{1,3}(\\.[0-9]{1,3}){3}$' THEN string_to_array(r.ip_address, '.')::int[] END";

function listWhere(page, q) {
  const spec = listSpec(page); const p = [page.id];
  const w = ['r.page_id = $1', 'r.is_deleted = FALSE', 'r.is_decommissioned = FALSE'];
  const text = String(q.q ?? '').replace(/\0/g, '').trim().slice(0, 100);
  if (text) {
    p.push(`%${text.replace(/[%_\\]/g, '\\$&')}%`); const n = `$${p.length}`;
    w.push(`(r.vm_name ILIKE ${n} OR r.hostname ILIKE ${n} OR r.ip_address ILIKE ${n} OR r.asset_tag ILIKE ${n} OR EXISTS (SELECT 1 FROM jsonb_each_text(r.data) e WHERE e.value ILIKE ${n}))`);
  }
  const loc = String(q.location ?? '').replace(/\0/g, '');
  if (loc && spec.location) { p.push(loc.slice(0, 200)); w.push(`${spec.location} = $${p.length}`); }
  return { where: w.join(' AND '), params: p, spec };
}

async function listRecords(page, q) {
  const pageNo = Math.min(1000000, Math.max(1, parseInt(q.page, 10) || 1));
  const pageSize = [10, 25, 50, 100].includes(parseInt(q.pageSize, 10)) ? parseInt(q.pageSize, 10) : 25;
  const { where, params, spec } = listWhere(page, q);
  const dir = q.order === 'desc' ? 'DESC' : 'ASC';
  const orders = { name: `lower(${spec.name})`, ip: ipOrder, type: spec.type && `lower(${spec.type.sql})`, status: spec.status && `lower(${spec.status})`, location: spec.location && `lower(${spec.location})` };
  const order = (Object.prototype.hasOwnProperty.call(orders, q.sort) && orders[q.sort]) || `lower(${spec.name})`;   // an own key only: `constructor` or `toString` must not reach the SQL
  const total = (await db.query(`SELECT COUNT(*)::int AS n FROM inventory_records r WHERE ${where}`, params)).rows[0].n;
  const sel = [`r.id`, `${spec.name} AS name`, `${spec.ip} AS ip`, spec.type ? `${spec.type.sql} AS type` : 'NULL AS type', spec.status ? `${spec.status} AS status` : 'NULL AS status', spec.location ? `${spec.location} AS location` : 'NULL AS location'];
  const { rows } = await db.query(`SELECT ${sel.join(', ')} FROM inventory_records r WHERE ${where} ORDER BY ${order} ${dir} NULLS LAST, r.id ASC LIMIT ${pageSize} OFFSET ${(pageNo - 1) * pageSize}`, params);   // no secrets or data blob are ever selected
  return { rows: rows.map((r) => ({ ...r, id: Number(r.id) })), total, page: pageNo, pageSize, columns: { type: spec.type ? spec.type.label : null, status: !!spec.status, location: !!spec.location }, max_ids: MAX_IDS };
}

/** The ids of every record that matches the filter, at most MAX_IDS, in the order of the list. */
async function selectAll(page, q) {
  const { where, params, spec } = listWhere(page, q);
  const total = (await db.query(`SELECT COUNT(*)::int AS n FROM inventory_records r WHERE ${where}`, params)).rows[0].n;
  const { rows } = await db.query(`SELECT r.id FROM inventory_records r WHERE ${where} ORDER BY lower(${spec.name}) ASC NULLS LAST, r.id ASC LIMIT ${MAX_IDS}`, params);
  return { ids: rows.map((r) => Number(r.id)), total, capped: total > MAX_IDS, max_ids: MAX_IDS };
}

async function locations(page) {
  const spec = listSpec(page);
  if (!spec.location) return { available: false, values: [] };
  const { rows } = await db.query(`SELECT DISTINCT ${spec.location} AS v FROM inventory_records r WHERE r.page_id = $1 AND r.is_deleted = FALSE AND r.is_decommissioned = FALSE AND ${spec.location} IS NOT NULL ORDER BY 1 LIMIT 500`, [page.id]);
  return { available: true, values: rows.map((r) => r.v) };
}

// ---------------------------------------------------------------------------------------------------------------- mapping
const TEXTY = new Set(['text', 'textarea', 'select', 'ip', 'mac']);
/** Can a value of one field type be carried into another? A password only into a password; text-like types into each other; text into number / date / boolean (checked value by value). */
function compatible(a, b) {
  if (a === 'password' || b === 'password') return a === b;
  if (a === b) return true;
  return TEXTY.has(a) || TEXTY.has(b);   // text-like with anything that is not a password; number, date and boolean do not convert into each other
}
const roleClash = (a, b) => !!(a.role && b.role && a.role !== b.role);

/** { pairs: [{ from, to|null, via }], sf, tf } for a source page S and a target page T. */
function buildMapping(S, T) {
  const sf = fieldsOf(S); const tf = fieldsOf(T);
  const taken = new Set(); const found = new Map();
  const link = (fs, ft, via) => { found.set(fs.key, { to: ft, via }); taken.add(ft.key); };
  for (const fs of sf) {
    if (!fs.role) continue;
    const ft = tf.find((x) => x.role === fs.role && !taken.has(x.key) && (fs.type === 'password') === (x.type === 'password'));
    if (ft) link(fs, ft, 'role');
  }
  for (const fs of sf) {
    if (found.has(fs.key)) continue;
    const ft = tf.find((x) => x.key === fs.key && !taken.has(x.key) && compatible(fs.type, x.type) && !roleClash(fs, x));
    if (ft) link(fs, ft, 'key');
  }
  for (const fs of sf) {
    if (found.has(fs.key)) continue;
    const l = norm(fs.label); if (!l) continue;
    const ft = tf.find((x) => norm(x.label) === l && !taken.has(x.key) && compatible(fs.type, x.type) && !roleClash(fs, x));
    if (ft) link(fs, ft, 'label');
  }
  return { sf, tf, pairs: sf.map((fs) => ({ from: fs, to: found.has(fs.key) ? found.get(fs.key).to : null, via: found.has(fs.key) ? found.get(fs.key).via : null })) };
}

const BOOL_TRUE = new Set(['true', 'yes', 'y', '1']); const BOOL_FALSE = new Set(['false', 'no', 'n', '0']);
const NUM_RE = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/;
/**
 * One value into one target field, lossless or not at all: { value, warn? } or { error }.
 * `ctx.options(field)` is the Set of values a select field accepts, or null when that is not known: a value outside it is still carried (with a warning).
 */
function convertValue(ft, v, ctx) {
  if (v !== null && typeof v === 'object') return { error: 'The value is not a plain value' };
  const label = ft.label;
  switch (ft.type) {
    case 'number': {
      if (typeof v === 'number') return Number.isFinite(v) ? { value: v } : { error: 'The value is not a number' };
      if (typeof v === 'string' && NUM_RE.test(v.trim()) && Number.isFinite(Number(v.trim()))) return { value: Number(v.trim()) };
      return { error: `"${String(v).slice(0, 40)}" is not a number` };
    }
    case 'boolean': {
      if (typeof v === 'boolean') return { value: v };
      const s = String(v).trim().toLowerCase();
      if (BOOL_TRUE.has(s)) return { value: true };
      if (BOOL_FALSE.has(s)) return { value: false };
      return { error: `"${String(v).slice(0, 40)}" is not a yes / no value` };
    }
    case 'date': {
      const m = typeof v === 'string' ? /^(\d{4})-(\d{2})-(\d{2})(?:[T ].*)?$/.exec(v.trim()) : null;
      if (m) { const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])); if (d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3]) return { value: `${m[1]}-${m[2]}-${m[3]}` }; }
      return { error: `"${String(v).slice(0, 40)}" is not a date (use YYYY-MM-DD)` };
    }
    case 'ip': {
      const s = String(v).trim();
      if (/\s/.test(s)) return { error: `"${s.slice(0, 40)}" is not an address (it has spaces)` };
      if (s.length > 64) return { error: 'The value is too long (at most 64 characters)' };
      return { value: s };
    }
    case 'mac': {
      try { return { value: engine.normalizeMac(String(v).trim()) }; } catch { return { error: `"${String(v).slice(0, 40)}" is not a MAC address` }; }
    }
    case 'password': return { error: 'A password only moves into a password field' };
    default: {   // text, textarea, select
      const s = String(v).trim(); const max = ft.type === 'textarea' ? 5000 : 255;
      if (s.length > max) return { error: `The value is too long (at most ${max} characters)` };
      if (ft.role === 'mac') { try { return { value: engine.normalizeMac(s) }; } catch { return { error: `"${s.slice(0, 40)}" is not a MAC address` }; } }
      if (ft.type === 'select') { const opts = ctx.options(ft); if (opts && s !== '' && !opts.has(s)) return { value: s, warn: `A "${label}" value is not one of the options on the target page (kept as it is)` }; }
      return { value: s };
    }
  }
}

const ALIAS_RE = /^(.+)@([a-z][a-z0-9-]*)(?:#\d+)?$/;
const ROLE_NOTE = '@role:';   // `@role:os_type` = 'os': the key `os_type` came from a field with the role `os` (the ALIAS_RE above never matches it)
/** Hide `val` under `key@origin` (the key is taken by another field of the target); returns the new key. */
function park(obj, key, val, origin) {
  let k = `${key}@${origin}`; let n = 1;
  while (k in obj) { if (jsonEq(obj[k], val)) return k; n += 1; k = `${key}@${origin}#${n}`; }
  obj[k] = val; return k;
}

/**
 * The record as it will be on page T: { data, secrets, issues (blockers), warns, failed (target keys that could not be converted) }. Pure: reads the row, writes nothing.
 * Values with no home are kept under their own key; one whose key the target uses for another field is parked as `key@fromSlug` and comes back when the record returns to that page.
 */
function transform(map, S, T, row, ctx) {
  const D = row.data || {}; const X = row.secrets || {};
  const issues = []; const warns = []; const failed = new Set();
  const N = {}; const NS = {};
  const movedData = new Set(); const movedSecret = new Set();
  const sKeys = new Set(map.sf.map((f) => f.key));
  const tData = new Map(map.tf.filter((f) => f.type !== 'password').map((f) => [f.key, f]));
  const tPass = new Map(map.tf.filter((f) => f.type === 'password').map((f) => [f.key, f]));
  const labelOf = new Map(map.sf.map((f) => [f.key, f.label]));
  const sRole = new Map(map.sf.filter((f) => f.role && f.type !== 'password').map((f) => [f.key, f.role]));   // a value that has no home on this page keeps its role, so a later page can give it one
  const tByRole = new Map(map.tf.filter((f) => f.role && f.type !== 'password').map((f) => [f.role, f]));
  const notes = {};   // `@role:<key>` -> role, for the values below that are kept without a field

  for (const p of map.pairs) {   // 1. the values that have a field to go to
    if (!p.to) continue;
    if (p.from.type === 'password') { movedSecret.add(p.from.key); if (!isEmpty(X[p.from.key])) NS[p.to.key] = X[p.from.key]; continue; }
    movedData.add(p.from.key);
    const v = D[p.from.key]; if (isEmpty(v)) continue;
    const c = convertValue(p.to, v, ctx);
    if (c.error) { issues.push(`${p.to.label}: ${c.error}`); failed.add(p.to.key); } else { N[p.to.key] = c.value; if (c.warn) warns.push(c.warn); }
  }
  const later = [];   // 2. everything else stays in the record under its own key
  for (const [k, v] of Object.entries(D)) {
    if (movedData.has(k) || k.startsWith(ROLE_NOTE)) continue;                      // the role notes are written again below, for the values that are still without a field
    const alias = !sKeys.has(k) && ALIAS_RE.exec(k);
    if (alias && alias[2] === T.slug) { later.push([k, v, alias[1]]); continue; }   // a value that left this page earlier: put back below
    const ft = tData.get(k);
    if (!ft) {                                                                      // no field of the target uses this key
      const role = sKeys.has(k) ? sRole.get(k) : D[ROLE_NOTE + k];
      const tr = role && !sKeys.has(k) && !isEmpty(v) ? tByRole.get(role) : null;   // a value an earlier page left without a field (OS, Location...) goes to this page's field of the same role
      if (tr && isEmpty(N[tr.key]) && !failed.has(tr.key)) { const c = convertValue(tr, v, ctx); if (!c.error) { N[tr.key] = c.value; continue; } }
      N[k] = v; if (role) notes[ROLE_NOTE + k] = role; continue;
    }
    if (sKeys.has(k)) {                                                             // an unmatched field of the source whose key the target uses for another field
      if (isEmpty(v)) continue;
      const pk = park(N, k, v, S.slug); warns.push(`"${labelOf.get(k) || k}" has no match, and its key is used by another field of the target: its value is kept hidden as "${pk}"`);
    } else if (isEmpty(v)) continue;
    else if (!isEmpty(N[k]) || failed.has(k)) park(N, k, v, S.slug);              // a hidden value of an earlier page, and this key now holds a mapped value
    else { const c = convertValue(ft, v, ctx); if (c.error) park(N, k, v, S.slug); else N[k] = c.value; }
  }
  for (const [k, v, base] of later) {
    const ft = tData.get(base);
    if (ft && isEmpty(N[base]) && !failed.has(base)) { const c = convertValue(ft, v, ctx); if (!c.error) { N[base] = c.value; continue; } }
    N[k] = v;
  }
  Object.assign(N, notes);
  for (const [k, enc] of Object.entries(X)) {
    if (movedSecret.has(k)) continue;
    const alias = !sKeys.has(k) && ALIAS_RE.exec(k);
    if (alias && alias[2] === T.slug && tPass.has(alias[1]) && isEmpty(NS[alias[1]]) && isEmpty(X[alias[1]])) { NS[alias[1]] = enc; continue; }
    if (k in NS) park(NS, k, enc, S.slug); else NS[k] = enc;
  }
  return { data: N, secrets: NS, issues, warns, failed };
}

// ---------------------------------------------------------------------------------------------------------------- one record against the target page
/** What the checks need that is the same for every record of one transfer (the tag ranges, the option lists of the target's dropdowns). */
async function makeCtx(T, { exactTag = false } = {}) {
  const cats = [...new Set(fieldsOf(T).filter((f) => f.type === 'select' && !(Array.isArray(f.options) && f.options.length) && f.optionsCategory).map((f) => f.optionsCategory))];
  const lists = new Map();
  if (cats.length) for (const r of (await db.query('SELECT category, value FROM dropdown_values WHERE category = ANY($1)', [cats])).rows) { if (!lists.has(r.category)) lists.set(r.category, new Set()); lists.get(r.category).add(r.value); }
  const ranges = new Map();
  return {
    options: (f) => (Array.isArray(f.options) && f.options.length ? new Set(f.options) : f.optionsCategory && lists.has(f.optionsCategory) ? lists.get(f.optionsCategory) : null),
    // The tag rule of validateTag. The preview reads each department's range once; a transfer asks validateTag itself for every record.
    // `client`: the transaction client of a transfer (the check must not wait for a second pool connection while the transaction holds one).
    async tagCheck(department, tag, client) {
      if (!department || !tag) return null;
      if (exactTag) { try { await validateTag(department, tag, client); return null; } catch (e) { return e.message; } }
      if (!ranges.has(department)) ranges.set(department, await getRange(department));
      const range = ranges.get(department); if (!range) return null;
      const n = /^\d+$/.test(tag) ? parseInt(tag, 10) : NaN;
      return Number.isNaN(n) || n < range.range_start || n > range.range_end ? `Asset tag for ${department} must be ${formatTag(range, range.range_start)} to ${formatTag(range, range.range_end)}` : null;
    },
  };
}

/** Convert one record for T and apply the rules of the target page that need no other record: { data, secrets, visible, cols, blockers, warnings }. */
async function evaluate(map, S, T, row, ctx, client) {
  const t = transform(map, S, T, row, ctx);
  const blockers = [...t.issues]; const warnings = [...t.warns];
  const d = { ...t.data }; const s = { ...t.secrets };   // what the page would keep: a field its "show if" rule hides is dropped here (and kept in the stored data)
  const mappedTo = new Set(map.pairs.filter((p) => p.to).map((p) => p.to.key));
  for (const f of map.tf) {
    if (!engine.isVisible(f, d)) { delete d[f.key]; delete s[f.key]; continue; }
    if (!f.required || f.type === 'boolean' || t.failed.has(f.key)) continue;
    const empty = f.type === 'password' ? isEmpty(s[f.key]) : isEmpty(d[f.key]);
    if (empty) blockers.push(mappedTo.has(f.key) ? `"${f.label}" is required on ${T.title} and the record has no value for it` : `"${f.label}" is required on ${T.title}, but no field of ${S.title} maps to it`);
  }
  const cols = promote(T, d);
  const tag = await ctx.tagCheck(cols.department, cols.asset_tag, client); if (tag) blockers.push(tag);
  return { data: t.data, secrets: t.secrets, visible: d, cols, blockers, warnings };
}

// ---------------------------------------------------------------------------------------------------------------- preview
const hypervisorKind = (page, rec) => registerDiscovery.kindOf(registerDiscovery.osTypeOf(page, rec), registerDiscovery.osVersionOf(page, rec));
/** The discovery kind a record is registered as on `page` ('vmware' | 'proxmox' | 'hyperv' | null): Hyper-V counts only on the Virtual Env. page. */
const effectiveKind = (page, rec) => { const k = hypervisorKind(page, rec); return k === 'hyperv' && !registerDiscovery.isVenvPage(page) ? null : k; };
const recLike = (row, data, cols) => ({ id: row.id, data, os_type: cols.os_type, ip_address: cols.ip_address, hostname: cols.hostname, vm_name: cols.vm_name });

async function linkedIds(ids) {
  const out = new Set();
  for (const t of ['vmware_servers', 'proxmox_servers', 'hyperv_servers']) for (const r of (await db.query(`SELECT record_id AS a, detached_record_id AS b FROM ${t} WHERE record_id = ANY($1::bigint[]) OR detached_record_id = ANY($1::bigint[])`, [ids])).rows) { if (r.a) out.add(String(r.a)); if (r.b) out.add(String(r.b)); }
  return out;
}

// Why a selected record cannot be moved, or null when it can be looked at. A record that is on neither page is reported as gone, whatever page it is on: nothing about it is told.
const ABSENT = (row, F, T) => (!row || (row.page_id !== F.id && row.page_id !== T.id) ? 'The record is no longer on this inventory (it was moved or removed)'
  : row.page_id === T.id ? `Already on ${T.title}`
  : row.is_deleted ? 'The record is in the Recycle Bin'
  : row.is_decommissioned ? 'The record is decommissioned' : null);

async function preview(user, body) {
  const { F, T } = await openPair(user, body.from, body.to);
  const ids = cleanIds(body.ids);
  const rows = (await db.query('SELECT * FROM inventory_records WHERE id = ANY($1::bigint[])', [ids])).rows;
  const byId = new Map(rows.map((r) => [String(r.id), r]));
  const map = buildMapping(F, T); const ctx = await makeCtx(T);
  const results = [];
  for (const id of ids) {
    const row = byId.get(String(id)); const gone = ABSENT(row, F, T);
    if (gone) { results.push({ id, name: row && (row.page_id === F.id || row.page_id === T.id) ? recName(row) : `#${id}`, blockers: [gone], warnings: [] }); continue; }
    results.push({ id, row, name: recName(row), ...(await evaluate(map, F, T, row, ctx)) });
  }
  const live = results.filter((r) => r.row && !r.blockers.length);

  // The checks that look at other records, for the whole selection at once. They run in the order of the list, like a transfer, so the first of two that clash is the one that moves.
  const uniqueFields = map.tf.filter((f) => f.unique && f.type !== 'password');
  const used = { ip_address: new Map(), asset_tag: new Map() };
  for (const col of ['ip_address', 'asset_tag']) {
    const vals = [...new Set(live.map((r) => r.cols[col]).filter(Boolean))];
    if (vals.length) for (const x of (await db.query(`SELECT r.id, r.${col} AS v, p.title FROM inventory_records r JOIN inventory_pages p ON p.id = r.page_id WHERE r.${col} = ANY($1) AND r.is_deleted = FALSE AND r.is_decommissioned = FALSE`, [vals])).rows) {
      if (!used[col].has(x.v)) used[col].set(x.v, []); used[col].get(x.v).push({ id: String(x.id), title: x.title });
    }
  }
  const usedField = new Map();
  for (const f of uniqueFields) {
    const vals = [...new Set(live.map((r) => r.visible[f.key]).filter((v) => !isEmpty(v)).map(String))];
    if (vals.length) usedField.set(f.key, new Set((await db.query('SELECT data->>$2 AS v FROM inventory_records WHERE page_id = $1 AND is_deleted = FALSE AND is_decommissioned = FALSE AND data->>$2 = ANY($3)', [T.id, f.key, vals])).rows.map((x) => x.v)));
  }
  const seen = { ip_address: new Map(), asset_tag: new Map() }; const seenField = new Map(uniqueFields.map((f) => [f.key, new Map()]));
  for (const r of live) {
    for (const [col, label] of [['ip_address', 'IP address'], ['asset_tag', 'Asset tag']]) {
      const v = r.cols[col]; if (!v) continue;
      const other = (used[col].get(v) || []).find((x) => x.id !== String(r.id));
      if (other) { r.blockers.push(`${label} ${v} is already used on "${other.title}"`); continue; }
      if (seen[col].has(v)) r.blockers.push(`${label} ${v} is also on another record in this transfer`); else seen[col].set(v, r.id);
    }
    for (const f of uniqueFields) {
      const v = r.visible[f.key]; if (isEmpty(v)) continue;
      if (usedField.has(f.key) && usedField.get(f.key).has(String(v))) { r.blockers.push(`${f.label} "${v}" is already used on ${T.title}`); continue; }
      const m = seenField.get(f.key);
      if (m.has(String(v))) r.blockers.push(`${f.label} "${v}" is also on another record in this transfer`); else m.set(String(v), r.id);
    }
  }

  // A hypervisor host registered for discovery that the target page would not recognise any more.
  const linked = live.length ? await linkedIds(live.map((r) => r.id)) : new Set();
  const stops = new Map();
  for (const r of live.filter((x) => !x.blockers.length && linked.has(String(x.id)))) {
    const before = effectiveKind(F, r.row); const after = effectiveKind(T, recLike(r.row, r.data, r.cols));
    if (before && before !== after) { const m = `Discovery of a hypervisor host will be switched off: on ${T.title} the record is not recognised as a ${{ vmware: 'VMware ESXi / vCenter', proxmox: 'Proxmox', hyperv: 'Windows Hyper-V' }[before]} host (it needs an OS Type${before === 'hyperv' ? ' and the Virtual Env. page' : ''}). Moving it back switches it on again`; stops.set(m, (stops.get(m) || 0) + 1); }
  }

  const ok = results.filter((r) => !r.blockers.length); const blocked = results.filter((r) => r.blockers.length);
  const tally = (list) => { const m = new Map(); for (const x of list) m.set(x, (m.get(x) || 0) + 1); return [...m].map(([message, count]) => ({ message, count })).sort((a, b) => b.count - a.count); };
  const withValue = (f) => results.filter((r) => r.row && (f.type === 'password' ? !isEmpty((r.row.secrets || {})[f.key]) : !isEmpty((r.row.data || {})[f.key]))).length;
  // A password with no password field on the target still moves (as stored ciphertext), but cannot be shown or edited there until the record is on a page that has one.
  const hidden = map.pairs.filter((p) => !p.to && p.from.type === 'password').map((p) => ({ f: p.from, n: ok.filter((r) => r.row && !isEmpty((r.row.secrets || {})[p.from.key])).length })).filter((x) => x.n);
  const warnings = [...tally(ok.flatMap((r) => [...new Set(r.warnings)])), ...[...stops].map(([message, count]) => ({ message, count })),
    ...hidden.map(({ f, n }) => ({ message: `The password "${f.label}" has no password field on ${T.title}: it moves with the record, but cannot be viewed or changed there until the record is on a page that has one`, count: n }))];
  const mapped = new Set(map.pairs.filter((p) => p.to).map((p) => p.to.key));
  const pick = (f) => ({ key: f.key, label: f.label, type: f.type });
  return {
    from: { slug: F.slug, title: F.title }, to: { slug: T.slug, title: T.title }, max_ids: MAX_IDS,
    counts: { selected: ids.length, will_move: ok.length, blocked: blocked.length },
    mapping: map.pairs.filter((p) => p.to).map((p) => ({ from: pick(p.from), to: pick(p.to), via: p.via, converted: p.from.type !== p.to.type })),
    no_match: map.pairs.filter((p) => !p.to).map((p) => ({ ...pick(p.from), records: withValue(p.from) })),
    target_only: map.tf.filter((f) => !mapped.has(f.key)).map((f) => ({ ...pick(f), required: !!f.required })),
    warnings,
    blocked_summary: tally(blocked.flatMap((r) => r.blockers)).slice(0, 10),
    blocked: blocked.slice(0, 50).map((r) => ({ id: r.id, name: r.name, reasons: r.blockers.slice(0, 5) })), blocked_total: blocked.length,
  };
}

// ---------------------------------------------------------------------------------------------------------------- commit
class Skip extends Error {}
const ENTITY = (slug) => `page:${slug}`;

/**
 * Moves one record inside its own transaction, with the row locked. Throws Skip with the reason when it cannot move. The advisory lock serialises transfers into
 * one target page, so two records with the same value of a unique field cannot both pass the check.
 */
async function moveOne(user, F, T, map, id, ctx, actor) {
  return db.withTx(async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(7101, $1)', [T.id]);
    const { rows } = await c.query('SELECT * FROM inventory_records WHERE id = $1 AND page_id = $2 AND is_deleted = FALSE FOR UPDATE', [id, F.id]);
    const row = rows[0];
    if (!row) {   // not there any more: say what happened to it (another transfer may have moved it a moment ago)
      const now = (await c.query('SELECT r.page_id, r.is_deleted FROM inventory_records r WHERE r.id = $1', [id])).rows[0];
      throw new Skip(now && now.page_id === T.id && !now.is_deleted ? `Already moved to ${T.title}` : now && now.page_id === F.id && now.is_deleted ? 'The record is in the Recycle Bin' : 'The record is no longer on this inventory (it was moved or removed)');
    }
    if (row.is_decommissioned) throw new Skip('The record is decommissioned');
    const r = await evaluate(map, F, T, row, ctx, c);
    if (r.blockers.length) throw new Skip(r.blockers[0]);
    try { await engine.assertGlobalUnique(c, row.id, r.cols); await engine.assertFieldUnique(c, T, row.id, r.visible); } catch (e) { if (e.status && e.status < 500) throw new Skip(e.message); throw e; }
    const { rows: out } = await c.query(
      `UPDATE inventory_records SET page_id = $1, data = $2, secrets = $3, ${COLS.map((n, i) => `${n} = $${i + 4}`).join(', ')}, updated_by = $${COLS.length + 4}, updated_at = now() WHERE id = $${COLS.length + 5} RETURNING *`,
      [T.id, JSON.stringify(r.data), JSON.stringify(r.secrets), ...COLS.map((n) => r.cols[n]), user.id, row.id]);
    // The agent-status rows (Nessus, ManageEngine) are keyed by page slug and record id: they follow the record.
    await c.query(`WITH a AS (UPDATE nessus_status s SET source = $2::varchar WHERE s.source = $1::varchar AND s.asset_id = $3::bigint AND NOT EXISTS (SELECT 1 FROM nessus_status x WHERE x.source = $2::varchar AND x.asset_id = $3::bigint)),
                        b AS (UPDATE me_agent_status s SET source = $2::varchar WHERE s.source = $1::varchar AND s.asset_id = $3::bigint AND NOT EXISTS (SELECT 1 FROM me_agent_status x WHERE x.source = $2::varchar AND x.asset_id = $3::bigint))
                   SELECT 1`, [F.slug, T.slug, row.id]);
    // The Activity tab reads the history under the slug of the record's current page. audit_logs is append-only, so the earlier entries are carried over as copies
    // (marked carried_over, with the id of the original; entries that are already there, from an earlier stay on that page, are not copied twice), then the move itself is written.
    await c.query(
      `INSERT INTO audit_logs (user_id, user_email, action, entity, entity_id, details, ip, created_at)
       SELECT a.user_id, a.user_email, a.action, $2::varchar, a.entity_id,
              (CASE WHEN jsonb_typeof(a.details) = 'object' THEN a.details ELSE '{}'::jsonb END) || jsonb_build_object('carried_over', true, 'carried_from', a.entity, 'source_audit_id', COALESCE(NULLIF(a.details->>'source_audit_id', '')::bigint, a.id)),
              a.ip, a.created_at
       FROM (SELECT * FROM audit_logs WHERE entity = $1::varchar AND entity_id = $3::varchar ORDER BY id DESC LIMIT 60) a
       WHERE NOT EXISTS (SELECT 1 FROM audit_logs b WHERE b.entity = $2::varchar AND b.entity_id = a.entity_id
                           AND (b.id = COALESCE(NULLIF(a.details->>'source_audit_id', '')::bigint, a.id) OR b.details->>'source_audit_id' = COALESCE(a.details->>'source_audit_id', a.id::text)))
       ORDER BY a.id ASC`, [ENTITY(F.slug), ENTITY(T.slug), String(row.id)]);
    await c.query('INSERT INTO audit_logs (user_id, user_email, action, entity, entity_id, details, ip) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [actor.id || null, actor.email || null, 'transfer', ENTITY(T.slug), String(row.id), JSON.stringify({ name: recName(out[0]), reason: `Transferred from ${F.title} to ${T.title}`, from: F.slug, to: T.slug }), actor.ip || null]);
    return { before: row, after: out[0] };
  });
}

/** Moves the records (in the given order, each in its own transaction). Resolves to { moved, moved_ids, skipped: [{ id, name, reason }], discovery }. */
async function commit(req, body) {
  const user = req.user;
  const { F, T } = await openPair(user, body.from, body.to);
  const ids = cleanIds(body.ids);
  const map = buildMapping(F, T); const ctx = await makeCtx(T, { exactTag: true });
  const names = new Map((await db.query('SELECT id, vm_name, hostname, ip_address FROM inventory_records WHERE id = ANY($1::bigint[]) AND page_id IN ($2, $3)', [ids, F.id, T.id])).rows.map((r) => [String(r.id), recName(r)]));
  const actor = { id: user.id, email: user.email, ip: req.ip };
  const moved = []; const skipped = []; const done = []; let failures = 0; let aborted = false;
  for (const id of ids) {
    if (aborted) { skipped.push({ id, name: names.get(String(id)) || `#${id}`, reason: 'Not attempted: the transfer was stopped after repeated database errors' }); continue; }
    try { const r = await moveOne(user, F, T, map, id, ctx, actor); moved.push(id); done.push(r); failures = 0; }
    catch (e) {
      if (e instanceof Skip) skipped.push({ id, name: names.get(String(id)) || `#${id}`, reason: e.message });
      else { console.error(`[asset-transfer] record ${id}:`, e.message); skipped.push({ id, name: names.get(String(id)) || `#${id}`, reason: 'Could not be moved (a database error); nothing was changed for it' }); if (++failures >= 5) aborted = true; }
    }
  }
  const discovery = await keepDiscovery(req, F, T, done);
  if (moved.length) require('./meAgentState').refresh({ pageId: T.id, assetIds: moved, trigger: 'transfer' });   // its "ManageEngine Agent" word depends on the page it is on now
  // One entry for the whole transfer: from, to, counts and the record ids. No values and no secrets.
  try {
    await db.query('INSERT INTO audit_logs (user_id, user_email, action, entity, entity_id, details, ip) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [user.id || null, user.email || null, 'transfer', 'assets', null, JSON.stringify({ from: F.slug, to: T.slug, requested: ids.length, moved: moved.length, skipped: skipped.length, ids: moved, skipped_ids: skipped.map((s) => s.id) }), req.ip || null]);
  } catch (e) { console.error('[audit] failed:', e.message); }
  return { from: { slug: F.slug, title: F.title }, to: { slug: T.slug, title: T.title }, moved: moved.length, moved_ids: moved, skipped, ...(aborted ? { aborted: true } : {}), ...(discovery ? { discovery } : {}) };
}

/**
 * Hypervisor hosts registered for discovery are linked by record id, which a transfer does not change, so a host that still is the same kind of host on the target page keeps its server
 * as it is (nothing is registered, nothing twice). The registration rules also depend on the page (an OS Type field, the Virtual Env. page for Hyper-V): for a linked record whose kind
 * changes they are applied with the target page, as for any other edit, so a host the target page no longer recognises is switched off (and on again when the record comes back).
 * Resolves to { checked, switched_off, notes } or null when nothing was involved.
 */
async function keepDiscovery(req, F, T, done) {
  if (!done.length) return null;
  const linked = await linkedIds(done.map((d) => d.after.id));
  const out = { checked: 0, switched_off: 0, notes: [] };
  for (const { before, after } of done) {
    if (!linked.has(String(after.id))) continue;                                            // nothing was registered from this record
    if (effectiveKind(F, before) === effectiveKind(T, after)) continue;                    // still the same kind of host: its server stays linked, by record id
    out.checked += 1;
    const r = await registerDiscovery.sync(req, T, after, {}, null);   // nothing typed, and `before` empty: no login is ever sent anywhere new
    if (!r) continue;
    out.switched_off += r.off || 0;
    if (r.action === 'detached' || r.action === 'skipped' || r.action === 'exists' || r.off) { if (out.notes.length < 20) out.notes.push(`${recName(after)}: ${r.message}`); }
  }
  return out.checked ? out : null;
}

module.exports = { MAX_IDS, openPage, openPair, cleanIds, listPages, listRecords, selectAll, locations, preview, commit, buildMapping, convertValue, compatible, transform };
