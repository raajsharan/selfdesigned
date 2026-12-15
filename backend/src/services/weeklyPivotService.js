// Weekly Report > Pivot Table: a pivot of the records of the designed pages (counts of rows by one field, optionally across a second field), with any number of filters.
//
// The data work is done by the Report Builder engine (services/reportBuilder/engine.js): this file only builds the engine's sources (the records pages the user may open, every one
// of them read live from the database, so a page created later is included without any change here), turns the pivot settings into an engine request, and shapes the answer.
// What the engine does for us: whitelisted fields (a field key is only ever looked up in a Map), bound $n parameters, one read-only snapshot transaction with a statement timeout,
// at most 6 reports at once, the 500 row / 30 column cap, and the CSV / XLSX writers with formula-injection protection.
// What this file adds: a filter on ANY field type with several values (a value list is an `in` on a text copy of the field, built here from the registry's own SQL fragments, so the
// engine never sees anything it has not seen before), the "(blank)" value, the % of all and the percentage column, saved tables and the lists the page needs.
// Passwords never get in: the registry leaves out password and suggested-hostname fields and fields named like a credential; long text fields are left out here.
const engine = require('./reportBuilder/engine');
const registry = require('./reportBuilder/registry');
const { ROLE_COLUMNS } = require('./pageService');
const { pageKey } = require('../config/pages');
const { bad, forbidden, notFound, conflict } = require('../utils/httpError');

const getDb = () => require('../config/db');

// ------------------------------------------------------------------------------------------------ constants
const LIMITS = { inventories: 100, filters: 12, filterValues: 200, percentValues: 30, name: 80, tables: 100, valuesListed: 200, valueLen: 500, search: 100 };
const BLANK = '(blank)';
const MODES = ['count', 'percent'];
const FIELD_KEY_RE = /^[a-z_][a-z0-9_]{0,60}$/;
const PAGE_KEY_RE = /^page:[a-z][a-z0-9-]{1,47}$/;
const SOURCE_FIELD = '_source';   // the engine's field "which source did the row come from": for us, the inventory page
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const show = (v) => String(typeof v === 'string' ? v : JSON.stringify(v)).replace(/[^\x20-\x7e]/g, '?').slice(0, 60);
const isDateType = (t) => t === 'date' || t === 'datetime';
const round6 = (x) => Math.round(x * 1e6) / 1e6;

// ------------------------------------------------------------------------------------------------ the inventories (records pages)
/** The records pages this user may open: [{ key, slug, label, description }] in the order of the menu. Read live on every call. */
async function listInventories(user) {
  const { rows } = await getDb().query("SELECT slug, title, description FROM inventory_pages WHERE kind = 'records' ORDER BY sort_order, lower(title), id");
  return rows.filter((r) => user.pages.has(pageKey(r.slug)))
    .map((r) => ({ key: pageKey(r.slug), slug: r.slug, label: String(r.title || r.slug), description: String(r.description || '').trim().slice(0, 200) }));
}

/** The `inventories` of a request: a list of page keys ("page:servers"), at most 100, a key twice counts once. An empty list means every inventory the user may open. */
function parseInventories(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw bad('"inventories" must be a list of inventory page keys');
  if (raw.length > LIMITS.inventories) throw bad(`Select at most ${LIMITS.inventories} inventories`);
  const out = [];
  for (const k of raw) {
    if (typeof k !== 'string' || !PAGE_KEY_RE.test(k)) throw bad(`"${show(k)}" is not an inventory page key (such as "page:servers")`);
    if (!out.includes(k)) out.push(k);
  }
  return out;
}

/** The long-text fields of a page, as the registry would key them (the registry lists them as plain text; a pivot of free text makes no sense). */
const longTextKeys = (fields) => new Set((Array.isArray(fields) ? fields : []).filter((f) => f && f.type === 'textarea' && !f.role && typeof f.key === 'string').map((f) => `f_${f.key}`));

/**
 * The engine sources for the chosen inventories, in the order asked (the menu order for "all").
 * strict (default): an unknown key is a 400 and a page the user may not open a 403. lenient (a saved table): such a key is skipped and counted, never named.
 * Returns { sources, skipped: { hidden, missing }, all } where `all` says the request named no inventory (so the user's whole list was used).
 */
async function resolveSources(user, keys, { lenient = false } = {}) {
  const { rows } = await getDb().query("SELECT id, slug, title, description, config->'fields' AS fields FROM inventory_pages WHERE kind = 'records' ORDER BY sort_order, lower(title), id");
  const byKey = new Map(rows.map((r) => [pageKey(r.slug), r]));
  const skipped = { hidden: 0, missing: 0 };
  let picked = [];
  if (!keys.length) {
    picked = rows.filter((r) => user.pages.has(pageKey(r.slug)));
    if (picked.length > LIMITS.inventories) picked = picked.slice(0, LIMITS.inventories);
  } else {
    for (const k of keys) {
      const row = byKey.get(k);
      if (!row) { if (lenient) { skipped.missing += 1; continue; } throw bad(`There is no inventory "${show(k)}"`); }
      if (!user.pages.has(k)) { if (lenient) { skipped.hidden += 1; continue; } throw forbidden(`You do not have access to the inventory "${show(k)}"`); }
      picked.push(row);
    }
  }
  // A field that is long text on ANY chosen page is left out on all of them: kept on the others it would count that page's records as (blank).
  const drop = new Set(); for (const row of picked) for (const k of longTextKeys(row.fields)) drop.add(k);
  const sources = picked.map((row) => {
    const src = registry.buildPageSource({ id: row.id, slug: row.slug, title: row.title, description: row.description, config: { fields: Array.isArray(row.fields) ? row.fields : [] } });
    if (drop.size) {
      src.fields = src.fields.filter((f) => !drop.has(f.key));
      src.defaultColumns = src.defaultColumns.filter((k) => src.fields.some((f) => f.key === k));
      if (!src.defaultColumns.length) src.defaultColumns.push('record_state');
    }
    return registry.validateSource(src, { dynamic: true });
  });
  return { sources, skipped, all: !keys.length };
}

// ------------------------------------------------------------------------------------------------ the fields
/**
 * The merged fields of the sources, the way the page lists them: Inventory first, then the common fields (Name ... Last patched), then every page-defined field, then record state and
 * the two time stamps. Fields with the same key on several pages are ONE field with the label of the first page; a conflicting type reads as text.
 * Returns { fields:[{ key, label, type, partial, inventories, filterable }], byKey: Map }.
 */
function catalogOf(sources) {
  const merged = engine.mergeFields(sources);
  const roleKeys = Object.keys(ROLE_COLUMNS);
  const rank = (k) => (k === SOURCE_FIELD ? 0 : roleKeys.includes(k) ? 1 + roleKeys.indexOf(k) : k.startsWith('f_') ? 100 : k === 'record_state' ? 200 : k === 'created_at' ? 201 : k === 'updated_at' ? 202 : 150);
  const fields = merged.fields.map((f, i) => ({ f, i })).sort((a, b) => rank(a.f.key) - rank(b.f.key) || a.i - b.i).map(({ f }) => ({
    key: f.key, label: f.key === SOURCE_FIELD ? 'Inventory' : f.label, type: f.type, partial: f.partial, inventories: f.inSources.length, filterable: f.key !== SOURCE_FIELD,
  }));
  return { fields, byKey: new Map(fields.map((f) => [f.key, f])) };
}

// ------------------------------------------------------------------------------------------------ the settings of a pivot
function parseFieldKey(v, what, { required = false } = {}) {
  if (v === undefined || v === null || v === '') { if (required) throw bad(`Choose a field for ${what}`); return null; }
  if (typeof v !== 'string' || !FIELD_KEY_RE.test(v)) throw bad(`${what} must be a field key`);
  return v;
}

function parseStringList(raw, what, max) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw bad(`${what} must be a list`);
  if (raw.length > max) throw bad(`${what} may list at most ${max} values`);
  const out = [];
  for (const v of raw) {
    if (typeof v !== 'string' || !v.length) throw bad(`${what} must be a list of values`);
    if (v.length > LIMITS.valueLen) throw bad(`A value in ${what} is too long (at most ${LIMITS.valueLen} characters)`);
    if (v.indexOf('\u0000') !== -1) throw bad(`A value in ${what} contains a character that cannot be used`);
    if (!out.includes(v)) out.push(v);
  }
  return out;
}

/**
 * Validates and normalises the settings of a pivot: { inventories, rows, columns, mode, bucket, includeDecommissioned, filters:[{ field, values }], percentage:{ numerators, denominators } }.
 * With a catalog (catalogOf) the field keys are checked against it too. A filter without a value is dropped (it restricts nothing); the same parser runs for a run, an export and a save.
 * `needRows` = false lets a caller parse a partial draft.
 */
function parseConfig(raw, catalog, { needRows = true } = {}) {
  if (!isObj(raw)) throw bad('The table settings must be a JSON object');
  const rows = parseFieldKey(raw.rows, 'Rows', { required: needRows });
  const columns = parseFieldKey(raw.columns, 'Columns');
  if (rows && columns && rows === columns) throw bad('Rows and Columns must be different fields');
  const mode = raw.mode === undefined || raw.mode === null ? 'count' : raw.mode;
  if (typeof mode !== 'string' || !MODES.includes(mode)) throw bad(`The mode must be one of: ${MODES.join(', ')}`);
  const bucket = raw.bucket === undefined || raw.bucket === null ? 'month' : raw.bucket;
  if (typeof bucket !== 'string' || !engine.BUCKETS.includes(bucket)) throw bad(`The date grouping must be one of: ${engine.BUCKETS.join(', ')}`);
  const inc = raw.includeDecommissioned === undefined || raw.includeDecommissioned === null ? false : raw.includeDecommissioned;
  if (typeof inc !== 'boolean') throw bad('"includeDecommissioned" must be true or false');
  if (raw.filters !== undefined && raw.filters !== null && !Array.isArray(raw.filters)) throw bad('"filters" must be a list');
  const filters = []; const seen = new Set();
  for (const f of raw.filters || []) {
    if (!isObj(f)) throw bad('Every filter must be an object { field, values }');
    const field = parseFieldKey(f.field, 'A filter', { required: true });
    const values = parseStringList(f.values, `The filter on "${show(field)}"`, LIMITS.filterValues);
    if (seen.has(field)) throw bad('Each field can be filtered once: put all its values into one filter');
    seen.add(field);
    if (values.length) filters.push({ field, values });
  }
  if (filters.length > LIMITS.filters) throw bad(`Use at most ${LIMITS.filters} filters`);
  const pr = raw.percentage === undefined || raw.percentage === null ? {} : raw.percentage;
  if (!isObj(pr)) throw bad('"percentage" must be an object { numerators, denominators }');
  const percentage = { numerators: parseStringList(pr.numerators, 'The percentage numerator', LIMITS.percentValues), denominators: parseStringList(pr.denominators, 'The percentage denominator', LIMITS.percentValues) };
  if (!columns) { percentage.numerators = []; percentage.denominators = []; }   // the percentage is made of column values: no columns, no percentage
  const cfg = { inventories: parseInventories(raw.inventories), rows, columns, mode, bucket, includeDecommissioned: inc, filters, percentage };
  if (catalog) {
    for (const [what, key] of [['Rows', rows], ['Columns', columns]]) if (key && !catalog.byKey.has(key)) throw bad(`${what}: the field "${show(key)}" is not available in the selected inventories`);
    for (const f of filters) {
      const def = catalog.byKey.get(f.field);
      if (!def || !def.filterable) throw bad(`The filter field "${show(f.field)}" is not available in the selected inventories`);
    }
  }
  return cfg;
}

// ------------------------------------------------------------------------------------------------ filters: a text copy of each filtered field
/**
 * SQL text of a source's own field as the value a user sees in a filter list: dates as 2025-03-01, yes / no as Yes / No, numbers without trailing zeros; blank becomes "(blank)".
 * `merged` = the type of the merged field (a conflict reads as text, exactly the way the engine reads it, so a filter value matches the group label shown in the table).
 * The only SQL put together here is made of the registry's own fragments (`f.sql`); no text a user sent.
 */
function textExpr(f, merged) {
  let x;
  const asText = merged === 'text' && f.type !== 'text';
  switch (f.type) {
    case 'number': x = asText ? `(${f.sql})::text` : `regexp_replace((${f.sql})::text, '\\.0+$|(\\.[0-9]*[1-9])0+$', '\\1')`; break;
    case 'date': x = `to_char((${f.sql}), 'YYYY-MM-DD')`; break;
    case 'datetime': x = asText ? `to_char((${f.sql}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')` : `to_char((${f.sql}) AT TIME ZONE 'UTC', 'YYYY-MM-DD')`; break;
    case 'boolean': x = `CASE (${f.sql}) WHEN TRUE THEN 'Yes' WHEN FALSE THEN 'No' END`; break;
    default: x = `(${f.sql})`;
  }
  return `COALESCE(NULLIF(btrim(${x}), ''), '${BLANK}')`;
}

/** The sources with one extra text field per filter (`_f0`, `_f1` ...): the value the filter compares, "(blank)" included. A page without the field counts as blank, like in the table. */
function withFilterFields(sources, catalog, filters) {
  if (!filters.length) return sources;
  return sources.map((src) => ({
    ...src,
    fields: [...src.fields, ...filters.map((flt, i) => {
      const own = src.fields.find((f) => f.key === flt.field);
      return { key: `_f${i}`, label: `Filter ${i + 1}`, type: 'text', sql: own ? textExpr(own, catalog.byKey.get(flt.field).type) : `'${BLANK}'::text` };
    })],
  }));
}

/** The engine request for the settings (they have been parsed and checked against the catalog). */
function engineBody(cfg) {
  return {
    viz: 'pivot', scope: cfg.includeDecommissioned ? 'all' : 'current',
    filters: cfg.filters.map((f, i) => ({ field: `_f${i}`, op: 'in', value: f.values })),
    pivot: { rows: [cfg.rows], columns: cfg.columns ? [cfg.columns] : undefined, bucket: cfg.bucket, metric: { agg: 'count' } },
  };
}

// ------------------------------------------------------------------------------------------------ shaping the answer
const pad2 = (n) => String(n).padStart(2, '0');
/** The heading of a group of a field: a date as the start of its bucket's period (2025-03 for a month, 2025 Q1, 2025), blank as "(blank)", yes / no as Yes / No. */
function labelOf(raw, field, bucket) {
  if (raw === null || raw === undefined || raw === '') return BLANK;
  if (field.type === 'boolean') return raw === true || raw === 'true' ? 'Yes' : 'No';
  if (isDateType(field.type)) {
    const s = String(raw).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return String(raw);
    if (bucket === 'month') return s.slice(0, 7);
    if (bucket === 'year') return s.slice(0, 4);
    if (bucket === 'quarter') return `${s.slice(0, 4)} Q${Math.floor((Number(s.slice(5, 7)) - 1) / 3) + 1}`;
    return s;
  }
  return String(raw);
}
const keyOfRaw = (raw) => (raw === null || raw === undefined || raw === '' ? BLANK : String(raw));

/** The extra "%" column: (the numerator columns added up) / (the denominator columns added up) x 100 per row and for the total row; null where the denominator is nothing. */
function percentColumn(res, pc) {
  const num = new Set(pc.numerators || []); const den = new Set(pc.denominators || []);
  if (!res.columns.length || !num.size || !den.size) return null;
  const idx = (set) => res.columns.map((c, i) => (set.has(c.key) ? i : -1)).filter((i) => i >= 0);
  const ni = idx(num); const di = idx(den);
  const sum = (list, get) => list.reduce((a, i) => a + get(i), 0);
  const ratio = (n, d) => (d > 0 ? round6((n * 100) / d) : null);
  const have = new Set(res.columns.map((c) => c.key));
  return {
    label: '%',
    rows: res.rows.map((_, r) => ratio(sum(ni, (i) => res.cells[r][i]), sum(di, (i) => res.cells[r][i]))),
    total: ratio(sum(ni, (i) => res.colTotals[i]), sum(di, (i) => res.colTotals[i])),
    missing: [...new Set([...num, ...den])].filter((k) => !have.has(k)),
  };
}

/** The engine's pivot answer as the table the page draws: row / column headings, a matrix of counts (0 where nothing matches), totals and the notes. */
function shape(p, cfg, catalog, meta) {
  const rf = catalog.byKey.get(cfg.rows); const cf = cfg.columns ? catalog.byKey.get(cfg.columns) : null;
  const bucket = isDateType(rf.type) || (cf && isDateType(cf.type)) ? cfg.bucket : null;
  const rows = p.rowTotals.map((t) => ({ key: keyOfRaw(t.r[0]), label: labelOf(t.r[0], rf, bucket) }));
  const columns = cf ? p.colTotals.map((t) => ({ key: keyOfRaw(t.c), label: labelOf(t.c, cf, bucket) })) : [];
  const cellMap = new Map(p.cells.map((c) => [`${keyOfRaw(c.r[0])}\u0001${cf ? keyOfRaw(c.c) : ''}`, Number(c.value)]));   // without a column field the engine's column is always null: not a blank group
  const cells = rows.map((r) => (cf ? columns.map((c) => cellMap.get(`${r.key}\u0001${c.key}`) || 0) : [cellMap.get(`${r.key}\u0001`) || 0]));
  const res = {
    viz: 'pivot', generatedAt: p.generatedAt, mode: cfg.mode, bucket,
    includeDecommissioned: cfg.includeDecommissioned,
    rowField: { key: rf.key, label: rf.label, type: rf.type }, columnField: cf ? { key: cf.key, label: cf.label, type: cf.type } : null,
    rows, columns, cells,
    rowTotals: p.rowTotals.map((t) => Number(t.value)), colTotals: p.colTotals.map((t) => Number(t.value)), grandTotal: Number(p.grandTotal),
    truncated: { rows: !!p.truncated.rows, columns: !!p.truncated.columns },
    inventories: meta.sources.map((s) => ({ key: s.key, label: s.label })), skipped: meta.skipped, notes: [],
  };
  res.pct = percentColumn(res, cfg.percentage);
  res.notes = notesOf(res, cfg, meta);
  return res;
}

function notesOf(res, cfg, meta) {
  const notes = [];
  const sk = meta.skipped;
  if (sk.hidden) notes.push(`${sk.hidden} inventor${sk.hidden === 1 ? 'y' : 'ies'} of this table you do not have access to ${sk.hidden === 1 ? 'was' : 'were'} left out.`);
  if (sk.missing) notes.push(`${sk.missing} inventor${sk.missing === 1 ? 'y' : 'ies'} of this table no longer exist${sk.missing === 1 ? 's' : ''} and ${sk.missing === 1 ? 'was' : 'were'} left out.`);
  if (res.truncated.rows) notes.push(`Only the ${engine.LIMITS.pivotRows} largest rows are shown. Totals still count every record. Add a filter or choose another field to see the rest.`);
  if (res.truncated.columns) notes.push(`Only the ${engine.LIMITS.pivotCols} largest columns are shown. Totals still count every record.`);
  if (res.pct && res.pct.missing.length) notes.push(`These columns of the percentage are not in the table and count as 0: ${res.pct.missing.slice(0, 5).join(', ')}${res.pct.missing.length > 5 ? ', ...' : ''}.`);
  if (meta.cappedInventories) notes.push(`Only the first ${LIMITS.inventories} inventories are included.`);
  return notes;
}

/** The answer when there is nothing to run on (a saved table whose inventories are all gone or hidden). */
function emptyResult(cfg, meta) {
  const res = {
    viz: 'pivot', generatedAt: new Date().toISOString(), mode: cfg.mode, bucket: null, includeDecommissioned: cfg.includeDecommissioned, rowField: null, columnField: null,
    rows: [], columns: [], cells: [], rowTotals: [], colTotals: [], grandTotal: 0, truncated: { rows: false, columns: false }, inventories: [], skipped: meta.skipped, pct: null, notes: [], empty: true,
  };
  res.notes = notesOf(res, cfg, meta);
  if (!res.notes.length) res.notes.push('There is no inventory to show.');
  return res;
}

// ------------------------------------------------------------------------------------------------ running
/** Runs a pivot for this user. `rawConfig` = the settings; `lenient` = skip inventories the user cannot open instead of refusing (a saved table). */
async function runPivot(user, rawConfig, { lenient = false } = {}) {
  const first = parseConfig(rawConfig);   // the shape first: a malformed request is refused before the database is asked anything
  const { sources, skipped, all } = await resolveSources(user, first.inventories, { lenient });
  if (!sources.length) {
    if (!lenient || all) throw bad('There is no inventory page you may open');
    return emptyResult(first, { sources, skipped });
  }
  const catalog = catalogOf(sources);
  const cfg = parseConfig(rawConfig, catalog);
  const p = await engine.run(withFilterFields(sources, catalog, cfg.filters), engineBody(cfg));
  return shape(p, cfg, catalog, { sources, skipped, cappedInventories: all && sources.length >= LIMITS.inventories });
}

/** The fields (and the inventories they come from) for a choice of inventories. */
async function describe(user, rawInventories) {
  const inventories = parseInventories(rawInventories);
  const { sources } = await resolveSources(user, inventories);
  const cat = sources.length ? catalogOf(sources) : { fields: [] };
  return { inventories: sources.map((s) => ({ key: s.key, label: s.label })), fields: cat.fields.map((f) => ({ ...f })) };
}

/** The values a field takes in the chosen inventories, with how many records have each: [{ value, count }], "(blank)" first. `q` narrows by a piece of text. */
async function filterValues(user, body) {
  const b = isObj(body) ? body : {};
  const inventories = parseInventories(b.inventories);
  const field = parseFieldKey(b.field, 'The filter field', { required: true });
  const inc = b.includeDecommissioned === undefined || b.includeDecommissioned === null ? false : b.includeDecommissioned;
  if (typeof inc !== 'boolean') throw bad('"includeDecommissioned" must be true or false');
  let q = b.q === undefined || b.q === null ? '' : b.q;
  if (typeof q !== 'string') throw bad('"q" must be text');
  q = q.trim();
  if (q.length > LIMITS.search || q.indexOf('\u0000') !== -1) throw bad('The search text is too long or contains a character that cannot be used');
  const { sources } = await resolveSources(user, inventories);
  if (!sources.length) return { values: [], truncated: false };
  const catalog = catalogOf(sources);
  const def = catalog.byKey.get(field);
  if (!def || !def.filterable) throw bad(`The filter field "${show(field)}" is not available in the selected inventories`);
  const branches = sources.map((src) => {
    const own = src.fields.find((f) => f.key === field);
    const preds = (Array.isArray(src.where) && src.where.length ? src.where : ['TRUE']).map((w) => `(${w})`);
    if (!inc && src.scope && src.scope.current) preds.push(`(${src.scope.current})`);
    return `SELECT ${own ? textExpr(own, def.type) : `'${BLANK}'::text`} AS v FROM ${src.from} WHERE ${preds.join(' AND ')}`;
  });
  const params = [];
  if (q) params.push(`%${engine.escapeLike(q)}%`);
  const sql = `SELECT v, count(*)::int AS n FROM (${branches.join(' UNION ALL ')}) t${q ? ' WHERE v ILIKE $1' : ''} GROUP BY v ORDER BY (v = '${BLANK}') DESC, v LIMIT ${LIMITS.valuesListed + 1}`;
  const r = await engine.inReportTx((run) => run(sql, params));
  const list = r.rows.map((row) => ({ value: row.v, count: Number(row.n) }));
  return { values: list.slice(0, LIMITS.valuesListed), truncated: list.length > LIMITS.valuesListed };
}

// ------------------------------------------------------------------------------------------------ export
/** The result as a flat table for the CSV / XLSX writers. Counts are exact integers; in "% of all" mode the numbers are the percentages (to six decimals, not rounded to the one decimal of the screen). */
function tabular(res) {
  if (res.empty || !res.rowField) return { columns: [{ label: 'Rows', type: 'text' }, { label: 'Count', type: 'number' }], rows: [['Total', 0]] };
  const pctMode = res.mode === 'percent';
  const conv = (v) => (pctMode ? (res.grandTotal > 0 ? round6((v * 100) / res.grandTotal) : null) : v);
  const head0 = pctMode ? `${res.rowField.label} (% of all)` : res.rowField.label;
  const cols = [{ label: head0, type: 'text' }];
  const rows = [];
  // When the engine cut the table to its largest rows / columns, the file says so with one extra row / column holding the rest, so every row and column still adds up to its Total.
  const rowsCut = !!(res.truncated && res.truncated.rows); const colsCut = !!(res.truncated && res.truncated.columns);
  const sum = (a) => a.reduce((t, x) => t + (Number(x) || 0), 0);
  const rest = (total, shown) => Math.max(0, total - sum(shown));
  if (res.columnField) {
    for (const c of res.columns) cols.push({ label: c.label, type: 'number' });
    if (colsCut) cols.push({ label: 'All other columns', type: 'number' });
    cols.push({ label: 'Total', type: 'number' });
    if (res.pct) cols.push({ label: res.pct.label, type: 'number' });
    res.rows.forEach((r, i) => rows.push([r.label, ...res.cells[i].map(conv), ...(colsCut ? [conv(rest(res.rowTotals[i], res.cells[i]))] : []), conv(res.rowTotals[i]), ...(res.pct ? [res.pct.rows[i]] : [])]));
    if (rowsCut) {
      const restTotal = rest(res.grandTotal, res.rowTotals);
      const restCells = res.colTotals.map((t, j) => rest(t, res.cells.map((row) => row[j])));
      rows.push(['All other rows', ...restCells.map(conv), ...(colsCut ? [conv(rest(restTotal, restCells))] : []), conv(restTotal), ...(res.pct ? [null] : [])]);
    }
    rows.push(['Total', ...res.colTotals.map(conv), ...(colsCut ? [conv(rest(res.grandTotal, res.colTotals))] : []), conv(res.grandTotal), ...(res.pct ? [res.pct.total] : [])]);
  } else {
    cols.push({ label: pctMode ? '% of all' : 'Count', type: 'number' });
    res.rows.forEach((r, i) => rows.push([r.label, conv(res.rowTotals[i])]));
    if (rowsCut) rows.push(['All other rows', conv(rest(res.grandTotal, res.rowTotals))]);
    rows.push(['Total', conv(res.grandTotal)]);
  }
  return { columns: cols, rows };
}

const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
function fileName(base, ext, now = new Date()) {
  return `weekly-pivot-${slug(base) || 'table'}-${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}.${ext}`;
}

/** Sends the pivot as a CSV or XLSX download (the engine's writers: formula text is neutralised, numbers stay numbers). */
async function sendExport(res, format, result, name) {
  const tab = tabular(result);
  const cut = !!(result.truncated && (result.truncated.rows || result.truncated.columns));
  await engine.sendExport(res, format, { tabular: tab, truncated: cut, viz: 'pivot' }, fileName(name, format === 'xlsx' ? 'xlsx' : 'csv'));
  return tab.rows.length;
}

// ------------------------------------------------------------------------------------------------ saved tables
function cleanName(v) {
  if (typeof v !== 'string') throw bad('Give the table a name');
  const name = v.replace(/\s+/g, ' ').trim();
  if (!name) throw bad('Give the table a name');
  if (name.length > LIMITS.name) throw bad(`The name may have at most ${LIMITS.name} characters`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) throw bad('The name contains a character that cannot be used');
  return name;
}

const isAdmin = (u) => !!u && (u.role === 'superadmin' || u.role === 'admin');
const canChange = (user, row) => !!user.canWrite && (isAdmin(user) || (row.created_by !== null && row.created_by !== undefined && Number(row.created_by) === Number(user.id)));

const TABLE_SQL = `SELECT t.id, t.name, t.config, t.show_on_report, t.created_by, t.created_at, t.updated_at, COALESCE(NULLIF(u.full_name, ''), u.email) AS created_by_name
  FROM weekly_pivot_tables t LEFT JOIN users u ON u.id = t.created_by`;

/** One saved table as the API gives it. The inventories the viewer may not open are taken out of the list (a hidden page is never named); `skippedInventories` counts them. */
function tableOut(row, user, known) {
  const stored = isObj(row.config) ? row.config : {};
  const inv = Array.isArray(stored.inventories) ? stored.inventories : [];
  const visible = inv.filter((k) => known.has(k) && user.pages.has(k));
  const config = { ...stored, inventories: visible };
  const skipped = inv.length - visible.length;
  return {
    id: row.id, name: row.name, showOnReport: !!row.show_on_report, config, skippedInventories: skipped, unavailable: inv.length > 0 && visible.length === 0,
    createdBy: row.created_by_name || null, createdAt: row.created_at, updatedAt: row.updated_at, canEdit: canChange(user, row),
  };
}
const knownPageKeys = async () => new Set((await getDb().query("SELECT slug FROM inventory_pages WHERE kind = 'records'")).rows.map((r) => pageKey(r.slug)));

async function listTables(user) {
  const [{ rows }, known] = await Promise.all([getDb().query(`${TABLE_SQL} ORDER BY lower(t.name), t.id`), knownPageKeys()]);
  return rows.map((r) => tableOut(r, user, known));
}

const idOf = (v) => { if (!/^\d{1,9}$/.test(String(v))) throw notFound('That saved table does not exist'); return Number(v); };
async function getRow(id) {
  const { rows } = await getDb().query(`${TABLE_SQL} WHERE t.id = $1`, [idOf(id)]);
  if (!rows[0]) throw notFound('That saved table does not exist');
  return rows[0];
}

/** Checks the settings the same way a run does (strictly: the saving user must be able to open every inventory) and returns what is stored. */
async function validateForSave(user, rawConfig) {
  const first = parseConfig(rawConfig);
  const { sources } = await resolveSources(user, first.inventories);
  if (!sources.length) throw bad('There is no inventory page you may open');
  return parseConfig(rawConfig, catalogOf(sources));
}

const showFlag = (v) => { if (v === undefined || v === null) return false; if (typeof v !== 'boolean') throw bad('"showOnReport" must be true or false'); return v; };
const dupMessage = (name) => `A saved table named "${name}" already exists. Choose another name.`;

/** One saved table, shaped for this viewer. */
async function oneOut(user, id) { return tableOut(await getRow(id), user, await knownPageKeys()); }

async function createTable(user, body) {
  const b = isObj(body) ? body : {};
  const name = cleanName(b.name); const show_ = showFlag(b.showOnReport);
  const config = await validateForSave(user, b.config);
  try {
    const r = await getDb().query(`INSERT INTO weekly_pivot_tables (name, config, show_on_report, created_by, updated_by)
      SELECT $1, $2::jsonb, $3, $4, $4 WHERE (SELECT count(*) FROM weekly_pivot_tables) < ${LIMITS.tables} RETURNING id`, [name, JSON.stringify(config), show_, user.id]);
    if (!r.rows[0]) throw bad(`There can be at most ${LIMITS.tables} saved tables. Delete one you no longer need first.`);
    return oneOut(user, r.rows[0].id);
  } catch (e) {
    if (e && e.code === '23505') throw conflict(dupMessage(name));
    throw e;
  }
}

async function updateTable(user, id, body) {
  const b = isObj(body) ? body : {};
  const row = await getRow(id);
  if (!canChange(user, row)) throw forbidden('Only the person who saved this table, or an administrator, can change it');
  const name = b.name === undefined ? row.name : cleanName(b.name);
  const show_ = b.showOnReport === undefined ? !!row.show_on_report : showFlag(b.showOnReport);
  const config = b.config === undefined ? null : await validateForSave(user, b.config);
  try {
    await getDb().query('UPDATE weekly_pivot_tables SET name = $2, show_on_report = $3, config = COALESCE($4::jsonb, config), updated_by = $5, updated_at = now() WHERE id = $1',
      [row.id, name, show_, config ? JSON.stringify(config) : null, user.id]);
  } catch (e) {
    if (e && e.code === '23505') throw conflict(dupMessage(name));
    throw e;
  }
  return oneOut(user, row.id);
}

async function deleteTable(user, id) {
  const row = await getRow(id);
  if (!canChange(user, row)) throw forbidden('Only the person who saved this table, or an administrator, can delete it');
  await getDb().query('DELETE FROM weekly_pivot_tables WHERE id = $1', [row.id]);
  return row;
}

/** The live result of a saved table for this viewer: inventories they cannot open are skipped (and counted in the notes). */
async function runSaved(user, id) {
  const row = await getRow(id);
  const result = await runPivot(user, isObj(row.config) ? row.config : {}, { lenient: true });
  return { table: { id: row.id, name: row.name, showOnReport: !!row.show_on_report }, result };
}

module.exports = {
  LIMITS, BLANK, listInventories, resolveSources, catalogOf, parseConfig, runPivot, describe, filterValues, tabular, sendExport, fileName,
  listTables, createTable, updateTable, deleteTable, runSaved, percentColumn, textExpr,
};
