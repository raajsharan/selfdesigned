// Report Builder engine: describes the fields of the chosen data sources, validates a report spec, compiles it to SQL and runs it.
//
// The core functions take the ALREADY RESOLVED source definitions (see registry.js: { key, label, from, where, scope, fields:[{key,label,type,sql}], defaultColumns, identity }),
// so everything here can be tested with fixture sources. What this file puts into SQL text:
//   * the registry's own fragments (`from`, `where`, `scope`, each field's `sql`, `identity`): trusted constants;
//   * names it makes up itself: column aliases c0..cN, x, s, m, v, r1, r2, pc ...; the date-bucket word comes from a fixed list; integers it computed.
// A field key a user sends is only ever looked up in a Map of the allowed fields; it never reaches the SQL text. Every value a user sends is a bound $n parameter.
// Each report runs in its own READ ONLY, REPEATABLE READ transaction (one snapshot for all of its statements) with a statement timeout.
const ExcelJS = require('exceljs');
const { HttpError, bad } = require('../../utils/httpError');

const getDb = () => require('../../config/db');   // loaded when a query runs, so the pure parts can be used and tested without a database

// ------------------------------------------------------------------------------------------------ constants
const LIMITS = { sources: 20, filters: 20, columns: 60, pageSize: 500, chartLimit: 500, exportRows: 100000, exportCells: 2000000, inValues: 200, valueLen: 1000, pivotRows: 500, pivotCols: 30, seriesLimit: 12, seriesMax: 50, valuesMax: 200, page: 1000000 };
const TIMEOUT_MS = 30000;
const TIMEOUT_MSG = 'The report took too long. Add a filter or pick fewer sources.';
const SOURCE_KEY = '_source';
const OTHER = 'Everything else';
const BLANK = '(blank)';
const TYPES = ['text', 'number', 'date', 'datetime', 'boolean'];
const PG = { text: 'text', number: 'numeric', date: 'date', datetime: 'timestamptz', boolean: 'boolean' };
const VIZ = ['table', 'bar', 'pie', 'doughnut', 'line', 'pivot'];
const SCOPES = ['current', 'former', 'all'];
const BUCKETS = ['day', 'week', 'month', 'quarter', 'year'];
const AGGS = ['count', 'count_distinct', 'sum', 'avg', 'min', 'max'];
const CHART_SORTS = ['value_desc', 'value_asc', 'label_asc', 'label_desc'];
const FIELD_KEY_RE = /^[a-z_][a-z0-9_]{0,60}$/;
const OPS = {
  text: ['eq', 'neq', 'contains', 'not_contains', 'starts_with', 'in', 'not_in', 'is_empty', 'not_empty'],
  number: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'between', 'is_empty', 'not_empty'],
  date: ['on', 'before', 'after', 'between', 'last_days', 'is_empty', 'not_empty'],
  datetime: ['on', 'before', 'after', 'between', 'last_days', 'is_empty', 'not_empty'],
  boolean: ['is_true', 'is_false', 'is_empty'],
};
const NO_VALUE = new Set(['is_empty', 'not_empty', 'is_true', 'is_false']);

// ------------------------------------------------------------------------------------------------ small helpers
const own = (o, k) => (o !== null && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** A value of the request, made safe to quote back in an error message. */
const show = (v) => String(typeof v === 'string' ? v : JSON.stringify(v)).replace(/[^\x20-\x7e]/g, '?').slice(0, 60);
const escapeLike = (s) => s.replace(/[\\%_]/g, '\\$&');
const num = (v) => (v === null || v === undefined ? null : Number(v));
const pad2 = (n) => String(n).padStart(2, '0');

function intIn(v, min, max, what, def) {
  if (v === undefined || v === null) return def;
  const n = typeof v === 'number' ? v : (typeof v === 'string' && /^\d{1,9}$/.test(v) ? Number(v) : NaN);
  if (!Number.isInteger(n) || n < min || n > max) throw bad(`${what} must be a whole number from ${min} to ${max}`);
  return n;
}

/** The statement-timeout error pg raises (57014) as a friendly 400; anything else is returned unchanged. Never carries pg text. */
function mapDbError(e) {
  if (e && e.code === '57014') return bad(TIMEOUT_MSG);
  return e;
}

// ------------------------------------------------------------------------------------------------ the sources of a request
/** The `sources` list of a request: at most 20 text keys, a key twice counts once. Which keys exist and may be used is for registry.resolve to say. */
function parseSourceKeys(raw, { min = 0 } = {}) {
  if (raw === undefined || raw === null) raw = [];
  if (!Array.isArray(raw)) throw bad('"sources" must be a list of data source keys');
  if (raw.length > LIMITS.sources) throw bad(`Select at most ${LIMITS.sources} data sources`);
  const out = [];
  for (const k of raw) {
    if (typeof k !== 'string' || !k || k.length > 100 || /[\u0000-\u001f]/.test(k)) throw bad('Every data source must be given as its text key, such as "vmware-vms"');
    if (!out.includes(k)) out.push(k);
  }
  if (out.length < min) throw bad('Select at least one data source');
  return out;
}

function requireBody(raw) {
  if (raw === undefined || raw === null) return {};
  if (!isObj(raw)) throw bad('The request body must be a JSON object');
  return raw;
}

/** The one-line summary of a source of the "available" list. */
const availableEntry = (s) => ({ key: s.key, label: s.label, group: s.group, description: s.description, hasScope: s.hasScope !== undefined ? !!s.hasScope : !!s.scope });

// ------------------------------------------------------------------------------------------------ merging the fields of several sources
function mergeType(types) {
  if (types.size === 1) return [...types][0];
  if (types.size === 2 && types.has('date') && types.has('datetime')) return 'datetime';
  return 'text';   // conflicting types: everything is read as text
}
const aggregatable = (type) => type === 'number' || type === 'date' || type === 'datetime';

/**
 * One field list for the chosen sources, keyed by field key. Returns { sources, fields:[{key,label,type,inSources,partial,groupable,aggregatable,per}], byKey:Map,
 * defaultColumns, hasScope }. `per` (source key -> the source's own field) is internal. `_source` (the label of the source a row comes from) is always added last.
 */
function mergeFields(sources) {
  const map = new Map();
  for (const s of sources) {
    if (!s || !Array.isArray(s.fields)) throw new Error('Report source without fields');
    const seen = new Set();
    for (const f of s.fields) {
      if (!f || typeof f.key !== 'string' || !FIELD_KEY_RE.test(f.key) || f.key === '__proto__' || f.key === SOURCE_KEY || !TYPES.includes(f.type) || typeof f.sql !== 'string') {
        throw new Error(`Report source "${s.key}" has a malformed field "${show(f && f.key)}"`);
      }
      if (seen.has(f.key)) continue;
      seen.add(f.key);
      let m = map.get(f.key);
      if (!m) { m = { key: f.key, label: String(f.label || f.key), types: new Set(), per: new Map(), inSources: [] }; map.set(f.key, m); }
      m.types.add(f.type); m.per.set(s.key, f); m.inSources.push(s.key);
    }
  }
  const fields = [...map.values()].map((m) => {
    const type = mergeType(m.types);
    return { key: m.key, label: m.label, type, inSources: m.inSources, partial: m.inSources.length < sources.length, groupable: true, aggregatable: aggregatable(type), per: m.per };
  });
  if (sources.length) fields.push({ key: SOURCE_KEY, label: 'Source', type: 'text', inSources: sources.map((s) => s.key), partial: false, groupable: true, aggregatable: false, per: new Map() });
  const byKey = new Map(fields.map((f) => [f.key, f]));
  return { sources, fields, byKey, defaultColumns: defaultColumnsOf(sources, fields, byKey), hasScope: sources.some((s) => s.scope) };
}

function defaultColumnsOf(sources, fields, byKey) {
  if (!sources.length) return [];
  let cols = [];
  for (const s of sources) for (const k of s.defaultColumns || []) if (k !== SOURCE_KEY && byKey.has(k) && !cols.includes(k)) cols.push(k);
  if (sources.length > 1) cols = cols.slice(0, 10);
  if (!cols.length) cols = fields.filter((f) => f.key !== SOURCE_KEY).slice(0, 6).map((f) => f.key);
  if (sources.length > 1 || !cols.length) cols.unshift(SOURCE_KEY);
  return cols;
}

/** The answer of POST /describe for the chosen sources (the `available` list is added by the caller). */
function describeSources(sources) {
  const m = mergeFields(sources);
  return {
    sources: sources.map((s) => ({ key: s.key, label: s.label })),
    fields: m.fields.map((f) => ({ key: f.key, label: f.label, type: f.type, inSources: f.inSources, partial: f.partial, groupable: f.groupable, aggregatable: f.aggregatable })),
    defaultColumns: m.defaultColumns,
    hasScope: m.hasScope,
  };
}

// ------------------------------------------------------------------------------------------------ validating a spec
function need(m, key) {
  if (typeof key !== 'string' || !m.byKey.has(key)) throw bad(`Field "${show(key)}" is not available in the selected sources`);
  return m.byKey.get(key);
}

function parseDate(v, what) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw bad(`${what} must be a date such as 2025-03-01`);
  const y = Number(v.slice(0, 4)); const mo = Number(v.slice(5, 7)); const d = Number(v.slice(8, 10));
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const dim = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1];
  if (y < 1 || mo < 1 || mo > 12 || d < 1 || d > dim) throw bad(`${what} is not a real date: "${show(v)}"`);
  return v;
}
function parseNumber(v, what) {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v === 'string' && /^-?\d{1,30}(\.\d{1,20})?$/.test(v)) return v;
  throw bad(`${what} must be a number`);
}
function parseString(v, what) {
  if (typeof v !== 'string' || !v.length) throw bad(`${what} needs a value`);
  if (v.length > LIMITS.valueLen) throw bad(`${what} is too long (at most ${LIMITS.valueLen} characters)`);
  if (v.indexOf('\u0000') !== -1) throw bad(`${what} contains a character that cannot be used`);
  return v;
}

function parseFilter(m, raw, i) {
  if (!isObj(raw)) throw bad(`Filter ${i + 1} must be an object { field, op, value }`);
  const f = need(m, own(raw, 'field'));
  const op = own(raw, 'op');
  if (typeof op !== 'string' || !OPS[f.type].includes(op)) throw bad(`The operator "${show(op)}" cannot be used on "${f.label}" (a ${f.type} field). Use one of: ${OPS[f.type].join(', ')}`);
  const what = `The filter on "${f.label}"`;
  const v = own(raw, 'value');
  let value = null;
  if (!NO_VALUE.has(op)) {
    if (v === undefined || v === null) throw bad(`${what} needs a value`);
    if (f.type === 'text') {
      if (op === 'in' || op === 'not_in') {
        if (!Array.isArray(v) || !v.length) throw bad(`${what} needs a list of values`);
        if (v.length > LIMITS.inValues) throw bad(`${what} may list at most ${LIMITS.inValues} values`);
        value = v.map((x) => parseString(x, what));
      } else value = parseString(v, what);
    } else if (f.type === 'number') {
      if (op === 'between') {
        if (!Array.isArray(v) || v.length !== 2) throw bad(`${what} needs two numbers: [from, to]`);
        value = v.map((x) => parseNumber(x, what));
        if (Number(value[0]) > Number(value[1])) value.reverse();
      } else value = parseNumber(v, what);
    } else if (f.type === 'boolean') {
      value = null;
    } else if (op === 'last_days') {
      value = String(intIn(v, 0, 36500, `${what}: the number of days`, 0));
    } else if (op === 'between') {
      if (!Array.isArray(v) || v.length !== 2) throw bad(`${what} needs two dates: [from, to]`);
      value = v.map((x) => parseDate(x, what));
      if (value[0] > value[1]) value.reverse();
    } else value = parseDate(v, what);
  }
  return { field: f, op, value };
}

function parseFilters(m, raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw bad('"filters" must be a list');
  if (raw.length > LIMITS.filters) throw bad(`Use at most ${LIMITS.filters} filters`);
  return raw.map((f, i) => parseFilter(m, f, i));
}

const AGG_LABEL = { count_distinct: 'Distinct count of', sum: 'Sum of', avg: 'Average of', min: 'Min of', max: 'Max of' };
function parseMetric(m, raw) {
  if (raw === undefined || raw === null) return { agg: 'count', field: null, label: 'Count of rows', type: 'number' };
  if (!isObj(raw)) throw bad('"metric" must be an object such as { "agg": "count" }');
  const agg = own(raw, 'agg') === undefined || own(raw, 'agg') === null ? 'count' : own(raw, 'agg');
  if (typeof agg !== 'string' || !AGGS.includes(agg)) throw bad(`Unknown measure "${show(agg)}". Use one of: ${AGGS.join(', ')}`);
  if (agg === 'count') return { agg, field: null, label: 'Count of rows', type: 'number' };
  const key = own(raw, 'field');
  if (key === undefined || key === null) throw bad(`The measure "${agg}" needs a field`);
  const f = need(m, key);
  if ((agg === 'sum' || agg === 'avg') && f.type !== 'number') throw bad(`Cannot calculate "${agg}" of "${f.label}": it is not a number field`);
  if ((agg === 'min' || agg === 'max') && !aggregatable(f.type)) throw bad(`Cannot calculate "${agg}" of "${f.label}": it is not a number or date field`);
  const type = (agg === 'min' || agg === 'max') && f.type !== 'number' ? f.type : 'number';
  return { agg, field: f, label: `${AGG_LABEL[agg]} ${f.label}`, type };
}

function parseBucket(raw) {
  if (raw === undefined || raw === null) return 'month';
  if (typeof raw !== 'string' || !BUCKETS.includes(raw)) throw bad(`Unknown date grouping "${show(raw)}". Use one of: ${BUCKETS.join(', ')}`);
  return raw;
}

function parseTable(m, raw) {
  const t = raw === undefined || raw === null ? {} : raw;
  if (!isObj(t)) throw bad('"table" must be an object');
  let cols = own(t, 'columns');
  if (cols === undefined || cols === null) cols = m.defaultColumns;
  else if (!Array.isArray(cols)) throw bad('"table.columns" must be a list of field keys');
  if (cols.length > LIMITS.columns) throw bad(`Show at most ${LIMITS.columns} columns`);
  const columns = [];
  for (const k of cols) { need(m, k); if (!columns.includes(k)) columns.push(k); }
  if (!columns.length) columns.push(...m.defaultColumns);
  let sort = null;
  const s = own(t, 'sort');
  if (s !== undefined && s !== null) {
    if (!isObj(s)) throw bad('"table.sort" must be an object { field, order }');
    const field = need(m, own(s, 'field'));
    const order = own(s, 'order') === undefined || own(s, 'order') === null ? 'asc' : own(s, 'order');
    if (order !== 'asc' && order !== 'desc') throw bad('The sort order must be "asc" or "desc"');
    sort = { field, order };
  }
  return { columns, sort, page: intIn(own(t, 'page'), 1, LIMITS.page, 'The page number', 1), pageSize: intIn(own(t, 'pageSize'), 1, LIMITS.pageSize, 'The page size', 50) };
}

function parseChart(m, raw, viz) {
  if (!isObj(raw)) throw bad(`A ${viz} chart needs a "chart" setting with a "groupBy" field`);
  const gb = own(raw, 'groupBy');
  if (gb === undefined || gb === null) throw bad('Choose a field to group by ("chart.groupBy")');
  const groupBy = need(m, gb);
  const bucket = parseBucket(own(raw, 'bucket'));
  let series = null;
  const sr = own(raw, 'series');
  if (sr !== undefined && sr !== null && viz !== 'pie' && viz !== 'doughnut') series = need(m, sr);   // a pie has no second dimension
  const sort = own(raw, 'sort') === undefined || own(raw, 'sort') === null ? 'value_desc' : own(raw, 'sort');
  if (typeof sort !== 'string' || !CHART_SORTS.includes(sort)) throw bad(`Unknown chart order "${show(sort)}". Use one of: ${CHART_SORTS.join(', ')}`);
  return {
    groupBy, bucket, series, sort,
    metric: parseMetric(m, own(raw, 'metric')),
    limit: intIn(own(raw, 'limit'), 1, LIMITS.chartLimit, 'The chart limit', 50),
    seriesLimit: intIn(own(raw, 'seriesLimit'), 1, LIMITS.seriesMax, 'The series limit', LIMITS.seriesLimit),
  };
}

function parsePivot(m, raw) {
  if (!isObj(raw)) throw bad('A pivot table needs a "pivot" setting with "rows"');
  const r = own(raw, 'rows');
  if (!Array.isArray(r) || r.length < 1 || r.length > 2) throw bad('A pivot table needs one or two row fields ("pivot.rows")');
  const rows = r.map((k) => need(m, k));
  if (new Set(rows.map((f) => f.key)).size !== rows.length) throw bad('The two row fields of a pivot table must be different');
  let col = own(raw, 'columns');
  if (Array.isArray(col)) {
    if (col.length > 1) throw bad('A pivot table has at most one column field');
    col = col.length ? col[0] : null;
  }
  const column = col === undefined || col === null ? null : need(m, col);
  return { rows, column, bucket: parseBucket(own(raw, 'bucket')), metric: parseMetric(m, own(raw, 'metric')) };
}

/** Validates a /run (or /export) body against the merged fields. Only the settings of the chosen visualisation are looked at. */
function parseRun(m, body) {
  const viz = own(body, 'viz') === undefined || own(body, 'viz') === null ? 'table' : own(body, 'viz');
  if (typeof viz !== 'string' || !VIZ.includes(viz)) throw bad(`Unknown visualization "${show(viz)}". Use one of: ${VIZ.join(', ')}`);
  const scope = own(body, 'scope') === undefined || own(body, 'scope') === null ? 'current' : own(body, 'scope');
  if (typeof scope !== 'string' || !SCOPES.includes(scope)) throw bad(`Unknown scope "${show(scope)}". Use one of: ${SCOPES.join(', ')}`);
  const spec = { viz, scope, filters: parseFilters(m, own(body, 'filters')) };
  if (viz === 'table') spec.table = parseTable(m, own(body, 'table'));
  else if (viz === 'pivot') spec.pivot = parsePivot(m, own(body, 'pivot'));
  else spec.chart = parseChart(m, own(body, 'chart'), viz);
  return spec;
}

// ------------------------------------------------------------------------------------------------ SQL building blocks
class Ctx {
  constructor(params = []) { this.params = params; }
  add(v) { this.params.push(v); return `$${this.params.length}`; }
  fork() { return new Ctx(this.params.slice()); }
}

/** Which merged fields the sub-selects have to project, and under which alias (c0, c1 ...). */
class Plan {
  constructor(m) { this.m = m; this.used = []; this.alias = new Map(); this.hidden = false; }
  col(key) {
    let a = this.alias.get(key);
    if (!a) { a = `c${this.used.length}`; this.alias.set(key, a); this.used.push(key); }
    return a;
  }
}

/** The value of a source's own field read as the merged type (text for conflicting types, datetime for date + datetime). */
function castSql(sql, from, to) {
  if (from === to) return `(${sql})::${PG[to]}`;
  if (to === 'datetime') return `(${sql})::date::timestamptz`;   // from date
  switch (from) {   // to === 'text'
    case 'boolean': return `CASE (${sql}) WHEN TRUE THEN 'Yes' WHEN FALSE THEN 'No' END`;
    case 'date': return `to_char((${sql}), 'YYYY-MM-DD')`;
    case 'datetime': return `to_char((${sql}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;
    default: return `(${sql})::text`;
  }
}

/** One sub-select per source, each projecting exactly the used fields (NULL of the right type where the source lacks one), glued by UNION ALL. */
function baseSql(m, plan, scope, ctx, where) {
  const branches = m.sources.map((src, si) => {
    const cols = plan.used.map((key, i) => {
      const alias = plan.alias.get(key);
      const mf = m.byKey.get(key);
      if (key === SOURCE_KEY) return `${ctx.add(String(src.label))}::text AS ${alias}`;
      const f = mf.per.get(src.key);
      return f ? `${castSql(f.sql, f.type, mf.type)} AS ${alias}` : `NULL::${PG[mf.type]} AS ${alias}`;
    });
    if (plan.hidden) {   // the row identity: stable paging
      cols.push(`${si}::int AS si`);
      cols.push(src.identity ? `(${src.identity})::text AS rid` : 'NULL::text AS rid');
    }
    if (!cols.length) cols.push('TRUE AS ph');
    const preds = (Array.isArray(src.where) && src.where.length ? src.where : ['TRUE']).map((w) => `(${w})`);
    const sc = scope !== 'all' && src.scope && src.scope[scope];
    if (sc) preds.push(`(${sc})`);
    return `SELECT ${cols.join(', ')} FROM ${src.from} WHERE ${preds.join(' AND ')}`;
  });
  return `(${branches.join(' UNION ALL ')}) t${where ? ` WHERE ${where}` : ''}`;
}

const blankNull = (c) => `CASE WHEN btrim(${c}) = '' THEN NULL ELSE ${c} END`;

/**
 * One filter as a SQL predicate on the alias of its field; every user value is a $n parameter.
 * "Is not" operators (neq, not_contains, not_in) keep the rows where the field is empty: a blank department is "not Finance". Text comparisons ignore case.
 * A day (date and datetime filters) is a day of the database session's time zone; datetimes are always returned as UTC.
 */
function filterSql(flt, plan, ctx) {
  const c = plan.col(flt.field.key);
  const { op, value: v } = flt;
  const type = flt.field.type;
  switch (op) {
    case 'is_empty': return type === 'text' ? `(${c} IS NULL OR btrim(${c}) = '')` : `${c} IS NULL`;
    case 'not_empty': return type === 'text' ? `(${c} IS NOT NULL AND btrim(${c}) <> '')` : `${c} IS NOT NULL`;
    case 'is_true': return `${c} IS TRUE`;
    case 'is_false': return `${c} IS FALSE`;
    default: break;
  }
  if (type === 'text') {
    switch (op) {
      case 'eq': return `lower(${c}) = lower(${ctx.add(v)}::text)`;
      case 'neq': return `lower(${c}) IS DISTINCT FROM lower(${ctx.add(v)}::text)`;
      case 'contains': return `${c} ILIKE ${ctx.add(`%${escapeLike(v)}%`)}::text`;
      case 'not_contains': return `(${c} IS NULL OR ${c} NOT ILIKE ${ctx.add(`%${escapeLike(v)}%`)}::text)`;
      case 'starts_with': return `${c} ILIKE ${ctx.add(`${escapeLike(v)}%`)}::text`;
      case 'in': return `lower(${c}) IN (SELECT lower(u) FROM unnest(${ctx.add(v)}::text[]) AS u)`;
      case 'not_in': return `(${c} IS NULL OR lower(${c}) NOT IN (SELECT lower(u) FROM unnest(${ctx.add(v)}::text[]) AS u))`;
      default: break;
    }
  } else if (type === 'number') {
    const cmp = { eq: '=', gt: '>', gte: '>=', lt: '<', lte: '<=' }[op];
    if (cmp) return `${c} ${cmp} ${ctx.add(v)}::numeric`;
    if (op === 'neq') return `${c} IS DISTINCT FROM ${ctx.add(v)}::numeric`;
    if (op === 'between') return `${c} BETWEEN ${ctx.add(v[0])}::numeric AND ${ctx.add(v[1])}::numeric`;
  } else if (type === 'date') {
    switch (op) {
      case 'on': return `${c} = ${ctx.add(v)}::date`;
      case 'before': return `${c} < ${ctx.add(v)}::date`;
      case 'after': return `${c} > ${ctx.add(v)}::date`;
      case 'between': return `${c} BETWEEN ${ctx.add(v[0])}::date AND ${ctx.add(v[1])}::date`;
      case 'last_days': return `(${c} >= CURRENT_DATE - ${ctx.add(v)}::int AND ${c} <= CURRENT_DATE)`;
      default: break;
    }
  } else if (type === 'datetime') {   // a day is a day of the database session's time zone
    switch (op) {
      case 'on': { const d = ctx.add(v); return `(${c} >= ${d}::date::timestamptz AND ${c} < (${d}::date + 1)::timestamptz)`; }
      case 'before': return `${c} < ${ctx.add(v)}::date::timestamptz`;
      case 'after': return `${c} >= (${ctx.add(v)}::date + 1)::timestamptz`;
      case 'between': return `(${c} >= ${ctx.add(v[0])}::date::timestamptz AND ${c} < (${ctx.add(v[1])}::date + 1)::timestamptz)`;
      case 'last_days': return `(${c} >= now() - (${ctx.add(v)}::int * interval '1 day') AND ${c} <= now())`;
      default: break;
    }
  }
  throw new Error('Unhandled filter operator');   // parseFilter lets nothing else through
}

function whereSql(filters, plan, ctx) {
  return filters.map((f) => `(${filterSql(f, plan, ctx)})`).join(' AND ');
}

/** The value of a field as a grouping dimension: blank text is NULL, a date is cut to its bucket's first day. `name` = the column name in the `f` sub-select. */
function dimOf(plan, field, bucket, name) {
  const c = plan.col(field.key);
  const base = { field, name, bucket: null };
  switch (field.type) {
    case 'text': return { ...base, kind: 'text', pg: 'text', expr: blankNull(c), out: (x) => x, conv: (v) => v };
    case 'number': return { ...base, kind: 'number', pg: 'numeric', expr: c, out: (x) => x, conv: num };
    case 'boolean': return { ...base, kind: 'boolean', pg: 'boolean', expr: c, out: (x) => x, conv: (v) => v };
    default: {
      if (!BUCKETS.includes(bucket)) throw new Error('Unhandled date bucket');
      const arg = field.type === 'date' ? `${c}::timestamp` : c;
      return { ...base, kind: 'date', bucket, pg: 'date', expr: `date_trunc('${bucket}', ${arg})::date`, out: (x) => `to_char(${x}, 'YYYY-MM-DD')`, conv: (v) => v };
    }
  }
}

/** A key that tells two group values apart, whatever the driver made of them (numbers by value, null apart from the text "null"). */
const keyOf = (d, v) => (v === null || v === undefined ? '\u0000' : d.kind === 'number' ? `n${Number(v)}` : `s${String(v)}`);

/** `f.<name>` is one of the listed value tuples (NULL counts as a value). */
function membership(dims, tuples, ctx) {
  if (dims.length === 1) {
    const d = dims[0];
    const vals = tuples.map((t) => t[0]);
    return `(f.${d.name} = ANY(${ctx.add(vals.filter((v) => v !== null))}::${d.pg}[]) OR (f.${d.name} IS NULL AND ${ctx.add(vals.some((v) => v === null))}::boolean))`;
  }
  const arrays = dims.map((d, i) => `${ctx.add(tuples.map((t) => t[i]))}::${d.pg}[]`);
  const cmp = dims.map((d, i) => `f.${d.name} IS NOT DISTINCT FROM d.a${i}`).join(' AND ');
  return `EXISTS (SELECT 1 FROM unnest(${arrays.join(', ')}) AS d(${dims.map((d, i) => `a${i}`).join(', ')}) WHERE ${cmp})`;
}

/**
 * One value of the measure as the answer carries it. A number for every measure, except the Min / Max of a date or datetime field: that is a date ("2025-03-01", like every
 * date the API returns) or an ISO-8601 UTC timestamp, so a client can show it as a date and never as a count of milliseconds. `metric.type` says which one it is.
 */
const measureOut = (metric) => (v) => {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  if (metric.type === 'date') return new Date(n).toISOString().slice(0, 10);
  if (metric.type === 'datetime') return new Date(n).toISOString();
  return n;
};
/** The measure over the column `m` of the `f` sub-select, as a number (the Min / Max of a date as milliseconds since 1970 UTC; measureOut turns that into a date). */
function aggSql(metric) {
  const f = metric.field;
  switch (metric.agg) {
    case 'count': return 'count(*)';
    case 'count_distinct': return 'count(DISTINCT m)';
    case 'sum': return 'COALESCE(sum(m), 0)';
    case 'avg': return 'round(avg(m), 2)';
    default: {   // min, max
      const fn = metric.agg;
      if (f.type === 'number') return `${fn}(m)`;
      if (f.type === 'date') return `floor(extract(epoch FROM ${fn}(m)::timestamp) * 1000)`;
      return `floor(extract(epoch FROM ${fn}(m)) * 1000)`;
    }
  }
}
/** What the sub-select `f` has to project as `m` for the measure (nothing for a plain count). */
function metricCol(plan, metric) {
  if (!metric.field) return null;
  const c = plan.col(metric.field.key);
  return metric.agg === 'count_distinct' && metric.field.type === 'text' ? blankNull(c) : c;
}
const additive = (metric) => metric.agg === 'count' || metric.agg === 'sum';
const metricInfo = (metric) => ({ agg: metric.agg, field: metric.field ? metric.field.key : null, label: metric.label, type: metric.type });

/** A column of the table read back as its JSON value: dates as text, numbers via the driver's text. */
function tableOut(type, c) {
  if (type === 'date') return `to_char(${c}, 'YYYY-MM-DD')`;
  if (type === 'datetime') return `to_char(${c} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
  return c;
}
const fromDriver = (type, v) => (v === null || v === undefined ? null : type === 'number' ? Number(v) : v);

// ------------------------------------------------------------------------------------------------ running: slot limit and transaction
const MAX_RUNNING = 6; const MAX_WAITING = 20;
let running = 0; const waiting = [];
/** At most MAX_RUNNING reports at once (a few slow ones must not drain the connection pool of the whole application); a few more wait, the rest are turned away. */
async function withSlot(fn) {
  if (running >= MAX_RUNNING) {
    if (waiting.length >= MAX_WAITING) throw new HttpError(429, 'Too many reports are running right now. Please try again in a moment.');
    await new Promise((resolve) => waiting.push(resolve));   // the slot is handed over, `running` stays as it is
  } else running += 1;
  try { return await fn(); } finally {
    const next = waiting.shift();
    if (next) next(); else running -= 1;
  }
}

/**
 * Runs fn(q) in one read-only, repeatable-read transaction. q(text, values, rowMode?) runs one statement; the statement timeout is the time left of `timeoutMs` for the whole report.
 * `trace(text, values)` (optional, for tests) sees every statement.
 */
async function inReportTx(fn, { timeoutMs = TIMEOUT_MS, trace } = {}) {
  return withSlot(async () => {
    try {
      return await getDb().withTx(async (client) => {
        await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
        await client.query(`SET LOCAL statement_timeout = ${Math.max(1, Math.floor(timeoutMs))}`);
        const deadline = Date.now() + timeoutMs; let first = true;
        const q = async (text, values, rowMode) => {
          if (!first) {
            const left = deadline - Date.now();
            if (left <= 0) { const e = new Error('statement timeout'); e.code = '57014'; throw e; }
            await client.query(`SET LOCAL statement_timeout = ${Math.max(1, Math.floor(left))}`);
          }
          first = false;
          if (trace) trace(text, values);
          return client.query(rowMode ? { text, values, rowMode: 'array' } : { text, values });
        };
        return fn(q);
      });
    } catch (e) { throw mapDbError(e); }
  });
}

// ------------------------------------------------------------------------------------------------ table
async function runTable(q, m, spec, { forExport = false } = {}) {
  const t = spec.table;
  const plan = new Plan(m); const ctx = new Ctx();
  const cols = t.columns.map((key) => ({ f: m.byKey.get(key), alias: plan.col(key) }));
  plan.hidden = true;
  const sortCol = t.sort ? plan.col(t.sort.field.key) : null;
  const where = whereSql(spec.filters, plan, ctx);
  const noIdentity = m.sources.some((s) => !s.identity);
  const order = [];
  if (t.sort) order.push(`${t.sort.field.type === 'text' ? blankNull(sortCol) : sortCol} ${t.sort.order === 'desc' ? 'DESC' : 'ASC'} NULLS LAST`);
  if (noIdentity) for (const c of cols) order.push(`${c.alias} ASC NULLS LAST`);   // a source without a row identity: tie-break on everything shown
  order.push('si ASC', 'rid ASC NULLS LAST');
  const base = baseSql(m, plan, spec.scope, ctx, where);
  const select = cols.map((c, i) => `${tableOut(c.f.type, c.alias)} AS o${i}`).join(', ');
  const types = cols.map((c) => c.f.type);
  if (forExport) {
    // At most 100 000 rows, and at most 2 000 000 cells (rows x columns): a file of 60 wide columns would otherwise need gigabytes of memory to build.
    const cap = Math.max(1, Math.min(LIMITS.exportRows, Math.floor(LIMITS.exportCells / cols.length)));
    const r = await q(`SELECT ${select} FROM ${base} ORDER BY ${order.join(', ')} LIMIT ${cap + 1}`, ctx.params, true);
    const truncated = r.rows.length > cap;
    const rows = (truncated ? r.rows.slice(0, cap) : r.rows).map((row) => row.map((v, i) => fromDriver(types[i], v)));
    return { columns: cols.map((c) => ({ key: c.f.key, label: c.f.label, type: c.f.type })), matrix: rows, truncated };
  }
  const offset = (t.page - 1) * t.pageSize;
  const r = await q(`SELECT ${select}, count(*) OVER () AS total FROM ${base} ORDER BY ${order.join(', ')} LIMIT ${ctx.add(t.pageSize)}::int OFFSET ${ctx.add(offset)}::bigint`, ctx.params);
  let total = r.rows.length ? Number(r.rows[0].total) : 0;
  if (!r.rows.length && offset > 0) {   // a page past the end: the window count has nothing to ride on
    const c2 = new Ctx(); const p2 = new Plan(m);
    const w2 = whereSql(spec.filters, p2, c2);
    total = Number((await q(`SELECT count(*) AS total FROM ${baseSql(m, p2, spec.scope, c2, w2)}`, c2.params)).rows[0].total);
  }
  const rows = r.rows.map((row) => { const o = {}; cols.forEach((c, i) => { o[c.f.key] = fromDriver(types[i], row[`o${i}`]); }); return o; });
  return { columns: cols.map((c) => ({ key: c.f.key, label: c.f.label, type: c.f.type })), rows, total, page: t.page, pageSize: t.pageSize };
}

// ------------------------------------------------------------------------------------------------ chart (bar | pie | doughnut | line)
async function runChart(q, m, spec, viz) {
  const ch = spec.chart; const metric = ch.metric;
  const plan = new Plan(m); const ctx = new Ctx();
  const xd = dimOf(plan, ch.groupBy, ch.bucket, 'x');
  const sd = ch.series ? dimOf(plan, ch.series, 'month', 's') : null;
  const mcol = metricCol(plan, metric);
  const where = whereSql(spec.filters, plan, ctx);
  const base = baseSql(m, plan, spec.scope, ctx, where);
  const inner = `SELECT ${xd.expr} AS x${sd ? `, ${sd.expr} AS s` : ''}${mcol ? `, ${mcol} AS m` : ''} FROM ${base}`;
  const agg = aggSql(metric);
  const isDate = xd.kind === 'date';
  const rank = isDate ? 'x DESC NULLS LAST' : { value_desc: 'v DESC NULLS LAST, x ASC NULLS LAST', value_asc: 'v ASC NULLS LAST, x ASC NULLS LAST', label_asc: 'x ASC NULLS LAST', label_desc: 'x DESC NULLS LAST' }[ch.sort];
  const final = isDate ? 'x ASC NULLS LAST' : rank;
  const c1 = ctx.fork();
  const r1 = await q(`SELECT ${xd.out('x')} AS ox, v, gc FROM (SELECT x, ${agg} AS v, count(*) OVER () AS gc FROM (${inner}) f GROUP BY x ORDER BY ${rank} LIMIT ${c1.add(ch.limit)}::int) g ORDER BY ${final}`, c1.params);
  const mv = measureOut(metric);
  const groups = r1.rows.map((r) => ({ raw: r.ox, v: mv(r.v) }));
  const groupCount = r1.rows.length ? Number(r1.rows[0].gc) : 0;
  const out = {
    viz, groupBy: { key: ch.groupBy.key, label: ch.groupBy.label, type: ch.groupBy.type, bucket: xd.kind === 'date' ? ch.bucket : null },
    series: sd ? { key: ch.series.key, label: ch.series.label } : null, metric: metricInfo(metric),
    rows: [], groupCount, truncated: groupCount > groups.length, seriesTruncated: false, additive: additive(metric),
  };
  if (!sd) { out.rows = groups.map((g) => ({ x: xd.conv(g.raw), value: g.v })); return out; }
  if (!groups.length) return out;

  // The groups on show (all of them unless the limit cut some) and the series ranked by their total on those groups.
  const shown = out.truncated ? (c) => ` WHERE ${membership([xd], groups.map((g) => [g.raw]), c)}` : () => '';
  const c2 = ctx.fork();
  const r2 = await q(`SELECT ${sd.out('s')} AS os, v, sc FROM (SELECT s, ${agg} AS v, count(*) OVER () AS sc FROM (${inner}) f${shown(c2)} GROUP BY s ORDER BY v DESC NULLS LAST, s ASC NULLS LAST LIMIT ${c2.add(ch.seriesLimit)}::int) q ORDER BY v DESC NULLS LAST, s ASC NULLS LAST`, c2.params);
  const tops = r2.rows.map((r) => ({ raw: r.os }));
  const seriesCount = r2.rows.length ? Number(r2.rows[0].sc) : 0;
  const folded = seriesCount > tops.length;

  // The cells. Series beyond the limit are folded into "Everything else" when the measure can be added up, and left out when it cannot (an average of averages is not an average).
  const c3 = ctx.fork();
  const inTop = `(f.s = ANY(${c3.add(tops.map((t) => t.raw).filter((v) => v !== null))}::${sd.pg}[]) OR (f.s IS NULL AND ${c3.add(tops.some((t) => t.raw === null))}::boolean))`;
  const cond = [];
  if (out.truncated) cond.push(membership([xd], groups.map((g) => [g.raw]), c3));
  const mc = mcol ? ', m' : '';
  const innerCells = `SELECT x, s${mc}, ${inTop} AS intop FROM (${inner}) f${cond.length ? ` WHERE ${cond.join(' AND ')}` : ''}`;
  const r3 = await q(`SELECT ${xd.out('x')} AS ox, intop, ${sd.out('s2')} AS os, v FROM (SELECT x, intop, s2, ${agg} AS v FROM (SELECT x, s${mc}, intop, CASE WHEN intop THEN s END AS s2 FROM (${innerCells}) f1) f${additive(metric) ? '' : ' WHERE intop'} GROUP BY x, intop, s2) g`, c3.params);
  const cell = new Map();
  let anyOther = false;
  for (const r of r3.rows) {
    const sk = r.intop ? keyOf(sd, r.os) : 'other';
    if (!r.intop) anyOther = true;
    cell.set(`${keyOf(xd, r.ox)}\u0001${sk}`, mv(r.v));
  }
  const cols = tops.map((t) => ({ key: keyOf(sd, t.raw), label: sd.conv(t.raw) }));
  if (anyOther && additive(metric)) cols.push({ key: 'other', label: OTHER });
  for (const g of groups) {
    for (const c of cols) {
      const k = `${keyOf(xd, g.raw)}\u0001${c.key}`;
      if (cell.has(k)) out.rows.push({ x: xd.conv(g.raw), s: c.label, value: cell.get(k) });
    }
  }
  out.seriesTruncated = folded && !additive(metric);
  return out;
}

// ------------------------------------------------------------------------------------------------ pivot
async function runPivot(q, m, spec) {
  const pv = spec.pivot; const metric = pv.metric;
  const plan = new Plan(m); const ctx = new Ctx();
  const rd = pv.rows.map((f, i) => dimOf(plan, f, pv.bucket, `r${i + 1}`));
  const cd = pv.column ? dimOf(plan, pv.column, pv.bucket, 'pc') : null;
  const mcol = metricCol(plan, metric);
  const where = whereSql(spec.filters, plan, ctx);
  const base = baseSql(m, plan, spec.scope, ctx, where);
  const dims = cd ? [...rd, cd] : rd;
  const inner = `SELECT ${dims.map((d) => `${d.expr} AS ${d.name}`).join(', ')}${mcol ? `, ${mcol} AS m` : ''} FROM ${base}`;
  const agg = aggSql(metric);
  const names = (ds) => ds.map((d) => d.name).join(', ');
  const asc = (ds) => ds.map((d) => `${d.name} ASC NULLS LAST`).join(', ');
  const selOut = (ds) => ds.map((d) => `${d.out(d.name)} AS o_${d.name}`).join(', ');
  const tuple = (ds, row) => ds.map((d) => (row[`o_${d.name}`] === undefined ? null : row[`o_${d.name}`]));

  // the largest row groups / columns by their own total (a total is its own aggregate, never a sum of cells)
  const c1 = ctx.fork();
  const r1 = await q(`SELECT ${selOut(rd)}, v, gc FROM (SELECT ${names(rd)}, ${agg} AS v, count(*) OVER () AS gc FROM (${inner}) f GROUP BY ${names(rd)} ORDER BY v DESC NULLS LAST, ${asc(rd)} LIMIT ${c1.add(LIMITS.pivotRows)}::int) g ORDER BY ${asc(rd)}`, c1.params);
  const mv = measureOut(metric);
  const rowGroups = r1.rows.map((r) => ({ tuple: tuple(rd, r), labels: rd.map((d) => d.conv(r[`o_${d.name}`])), v: mv(r.v) }));
  const rowCount = r1.rows.length ? Number(r1.rows[0].gc) : 0;
  let colGroups = []; let colCount = 0;
  if (cd) {
    const c2 = ctx.fork();
    const r2 = await q(`SELECT ${selOut([cd])}, v, gc FROM (SELECT ${cd.name}, ${agg} AS v, count(*) OVER () AS gc FROM (${inner}) f GROUP BY ${cd.name} ORDER BY v DESC NULLS LAST, ${cd.name} ASC NULLS LAST LIMIT ${c2.add(LIMITS.pivotCols)}::int) g ORDER BY ${cd.name} ASC NULLS LAST`, c2.params);
    colGroups = r2.rows.map((r) => ({ tuple: tuple([cd], r), label: cd.conv(r[`o_${cd.name}`]), v: mv(r.v) }));
    colCount = r2.rows.length ? Number(r2.rows[0].gc) : 0;
  }
  const grand = mv((await q(`SELECT ${agg} AS v FROM (${inner}) f`, ctx.params)).rows[0].v);

  const rowsCut = rowCount > rowGroups.length; const colsCut = colCount > colGroups.length;
  const out = {
    viz: 'pivot', rowFields: pv.rows.map((f) => ({ key: f.key, label: f.label, type: f.type })), columnField: pv.column ? { key: pv.column.key, label: pv.column.label, type: pv.column.type } : null,
    metric: metricInfo(metric), cells: [], rowTotals: rowGroups.map((g) => ({ r: g.labels, value: g.v })), colTotals: colGroups.map((g) => ({ c: g.label, value: g.v })),
    grandTotal: grand, truncated: { rows: rowsCut, columns: colsCut },
  };
  if (!cd) { out.cells = rowGroups.map((g) => ({ r: g.labels, c: null, value: g.v })); return out; }
  if (!rowGroups.length || !colGroups.length) return out;

  const c3 = ctx.fork();
  const cond = [];
  if (rowsCut) cond.push(membership(rd, rowGroups.map((g) => g.tuple), c3));
  if (colsCut) cond.push(membership([cd], colGroups.map((g) => g.tuple), c3));
  const cellDims = [...rd, cd];
  const r3 = await q(`SELECT ${selOut(cellDims)}, v FROM (SELECT ${names(cellDims)}, ${agg} AS v FROM (${inner}) f${cond.length ? ` WHERE ${cond.join(' AND ')}` : ''} GROUP BY ${names(cellDims)}) g`, c3.params);
  const found = new Map(r3.rows.map((r) => [`${rd.map((d) => keyOf(d, r[`o_${d.name}`])).join('\u0002')}\u0001${keyOf(cd, r[`o_${cd.name}`])}`, mv(r.v)]));
  for (const g of rowGroups) {
    const rk = rd.map((d, i) => keyOf(d, g.tuple[i])).join('\u0002');
    for (const c of colGroups) {
      const k = `${rk}\u0001${keyOf(cd, c.tuple[0])}`;
      if (found.has(k)) out.cells.push({ r: g.labels, c: c.label, value: found.get(k) });
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ run / values / export
async function execute(q, m, spec, opts) {
  if (spec.viz === 'table') return { viz: 'table', ...(await runTable(q, m, spec, opts)) };
  if (spec.viz === 'pivot') return runPivot(q, m, spec);
  return runChart(q, m, spec, spec.viz);
}
const envelope = (m, spec) => ({ viz: spec.viz, sources: m.sources.map((s) => ({ key: s.key, label: s.label })), scope: spec.scope, generatedAt: new Date().toISOString() });

/** POST /run. `sources` are resolved source definitions; `body` is the request body. */
async function run(sources, body, opts = {}) {
  const m = mergeFields(sources);
  const spec = parseRun(m, requireBody(body));
  const payload = await inReportTx((q) => execute(q, m, spec, {}), opts);
  return { ...envelope(m, spec), ...payload };
}

/** POST /values: the distinct non-blank values of a text (or boolean) field, for the filter drop-downs. */
async function values(sources, body, opts = {}) {
  const m = mergeFields(sources);
  const b = requireBody(body);
  const scope = own(b, 'scope') === undefined || own(b, 'scope') === null ? 'current' : own(b, 'scope');
  if (typeof scope !== 'string' || !SCOPES.includes(scope)) throw bad(`Unknown scope "${show(scope)}". Use one of: ${SCOPES.join(', ')}`);
  const field = need(m, own(b, 'field'));
  if (field.type !== 'text' && field.type !== 'boolean') throw bad(`Values can only be listed for text and yes/no fields, and "${field.label}" is a ${field.type} field`);
  let qtext = own(b, 'q');
  if (qtext !== undefined && qtext !== null && typeof qtext !== 'string') throw bad('"q" must be text');
  qtext = typeof qtext === 'string' ? qtext.trim() : '';
  if (qtext.length > 200 || qtext.indexOf('\u0000') !== -1) throw bad('"q" is too long or contains a character that cannot be used');
  const plan = new Plan(m); const ctx = new Ctx();
  const c = plan.col(field.key);
  const preds = field.type === 'text' ? [`${c} IS NOT NULL`, `btrim(${c}) <> ''`] : [`${c} IS NOT NULL`];
  if (qtext && field.type === 'text') preds.push(`${c} ILIKE ${ctx.add(`%${escapeLike(qtext)}%`)}::text`);
  const base = baseSql(m, plan, scope, ctx, preds.join(' AND '));
  const r = await inReportTx((q) => q(`SELECT DISTINCT ${c} AS v FROM ${base} ORDER BY v LIMIT ${LIMITS.valuesMax + 1}`, ctx.params), opts);
  const list = r.rows.map((row) => row.v);
  return { values: list.slice(0, LIMITS.valuesMax), truncated: list.length > LIMITS.valuesMax };
}

/** The result of a report as one flat table: { columns:[{label,type}], rows:[[...]] } with display-ready cells (types text, number, date, datetime). */
function tabularize(p) {
  const metricCell = (v) => (v === undefined ? null : v);   // already a number, a date text or a timestamp text (measureOut)
  const labelOf = (v, type) => (v === null || v === undefined ? BLANK : type === 'boolean' ? (v ? 'Yes' : 'No') : String(v));
  const yesNo = (v) => (v === true ? 'Yes' : v === false ? 'No' : v);
  if (p.viz === 'table') {
    return { columns: p.columns.map((c) => ({ label: c.label, type: c.type === 'boolean' ? 'text' : c.type })), rows: p.matrix.map((r) => r.map((v, i) => (p.columns[i].type === 'boolean' ? yesNo(v) : v))) };
  }
  if (p.viz === 'pivot') {
    const mt = p.metric.type;
    const cols = [...p.rowFields.map((f) => ({ label: f.label, type: 'text' }))];
    const cellMap = new Map(p.cells.map((c) => [`${JSON.stringify(c.r)}|${JSON.stringify(c.c)}`, c.value]));
    const rowLabels = (r) => r.map((v, i) => labelOf(v, p.rowFields[i].type));
    const rows = [];
    if (p.columnField) {
      for (const c of p.colTotals) cols.push({ label: labelOf(c.c, p.columnField.type), type: mt });
      cols.push({ label: 'Total', type: mt });
      for (const rt of p.rowTotals) {
        rows.push([...rowLabels(rt.r), ...p.colTotals.map((c) => { const v = cellMap.get(`${JSON.stringify(rt.r)}|${JSON.stringify(c.c)}`); return metricCell(v === undefined ? null : v, mt); }), metricCell(rt.value, mt)]);
      }
      rows.push(['Total', ...p.rowFields.slice(1).map(() => ''), ...p.colTotals.map((c) => metricCell(c.value, mt)), metricCell(p.grandTotal, mt)]);
    } else {
      cols.push({ label: p.metric.label, type: mt });
      for (const rt of p.rowTotals) rows.push([...rowLabels(rt.r), metricCell(rt.value, mt)]);
      rows.push(['Total', ...p.rowFields.slice(1).map(() => ''), metricCell(p.grandTotal, mt)]);
    }
    return { columns: cols, rows };
  }
  const gtype = p.groupBy.type === 'boolean' ? 'text' : (p.groupBy.bucket ? 'date' : p.groupBy.type);
  const mt = p.metric.type;
  const columns = [{ label: p.groupBy.label, type: gtype }];
  if (p.series) columns.push({ label: p.series.label, type: 'text' });
  columns.push({ label: p.metric.label, type: mt });
  const rows = p.rows.map((r) => {
    const row = [r.x === null || r.x === undefined ? null : p.groupBy.type === 'boolean' ? yesNo(r.x) : r.x];
    if (p.series) row.push(r.s === null || r.s === undefined ? null : r.s);
    row.push(metricCell(r.value, mt));
    return row;
  });
  return { columns, rows };
}

/** POST /export: the report as { viz, scope, tabular, truncated, rowCount }. A table gives every matching row (at most 100 000) in the chosen columns and order. */
async function exportData(sources, body, opts = {}) {
  const m = mergeFields(sources);
  const spec = parseRun(m, requireBody(body));
  const payload = await inReportTx((q) => execute(q, m, spec, { forExport: true }), opts);
  const tabular = tabularize(payload);
  return { viz: spec.viz, scope: spec.scope, tabular, truncated: !!payload.truncated && spec.viz === 'table', rowCount: tabular.rows.length, sources: m.sources.map((s) => s.key) };
}

// ------------------------------------------------------------------------------------------------ files
const FORMULA_RE = /^[=+\-@\t\r]/;
/** Excel evaluates a text cell that starts like a formula: a leading ' makes it text (the same rule as utils/csv.js). */
const xlsxText = (s) => { const t = String(s).slice(0, 32000); return FORMULA_RE.test(t) ? `'${t}` : t; };

/**
 * One cell of the CSV file: the rule of utils/csv.js (text that starts like a formula gets a leading '), except that a NUMBER is written as it is.
 * utils/csv.js cannot tell the number -3 from the text "-3", so it would turn every negative number (a license that expired 5 days ago, a cost of -3) into the text '-3.
 */
function csvCell(v, type) {
  if (v === null || v === undefined) return '';
  if (type === 'number' && typeof v === 'number' && Number.isFinite(v)) return String(v);   // a number cannot be a formula
  const s = v instanceof Date ? v.toISOString() : String(v);
  const t = FORMULA_RE.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
}
/** The report as CSV text: a byte-order mark (Excel reads UTF-8 with it), the header, one line per row, CRLF line ends, like utils/csv.js. */
function toReportCsv(tab) {
  const head = tab.columns.map((c) => csvCell(c.label, 'text')).join(',');
  const body = tab.rows.map((r) => r.map((v, i) => csvCell(v, tab.columns[i].type)).join(','));
  return `﻿${[head, ...body].join('\r\n')}`;
}

function reportFileName(sources, ext, now = new Date()) {
  const slug = sources.length === 1 ? String(sources[0]).replace(/^page:/, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) : 'combined';
  return `report-${slug || 'report'}-${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}.${ext}`;
}

const XLSX_FORMAT = { date: 'yyyy-mm-dd', datetime: 'yyyy-mm-dd hh:mm:ss' };
async function writeXlsx(stream, tab, { filter = false } = {}) {
  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream, useStyles: true, useSharedStrings: false });
  const ws = wb.addWorksheet('Report', { views: [{ state: 'frozen', ySplit: 1 }] });
  const widths = tab.columns.map((c) => String(c.label).length);
  for (const r of tab.rows.slice(0, 200)) r.forEach((v, i) => { if (v !== null && v !== undefined) widths[i] = Math.max(widths[i], String(v).length); });
  ws.columns = tab.columns.map((c, i) => ({ width: Math.min(60, Math.max(8, widths[i] + 2)), style: XLSX_FORMAT[c.type] ? { numFmt: XLSX_FORMAT[c.type] } : {} }));
  const head = ws.addRow(tab.columns.map((c) => xlsxText(c.label)));
  head.font = { bold: true };
  head.commit();
  for (const r of tab.rows) {
    ws.addRow(r.map((v, i) => {
      if (v === null || v === undefined || v === '') return null;
      const t = tab.columns[i].type;
      if (t === 'date') return new Date(`${v}T00:00:00Z`);
      if (t === 'datetime') return new Date(v);
      if (t === 'number') return typeof v === 'number' ? v : Number(v);
      return xlsxText(v);
    })).commit();
  }
  if (filter && tab.columns.length) ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: tab.columns.length } };
  ws.commit();
  await wb.commit();
}

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
/** Sends the exported report as a download. */
async function sendExport(res, format, exported, filename) {
  res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, X-Report-Truncated');
  res.setHeader('Cache-Control', 'no-store');
  if (exported.truncated) res.setHeader('X-Report-Truncated', '1');
  const tab = exported.tabular;
  if (format === 'csv') {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(toReportCsv(tab));
    return;
  }
  res.setHeader('Content-Type', XLSX_MIME);
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  await writeXlsx(res, tab, { filter: exported.viz === 'table' });
}

module.exports = {
  LIMITS, TIMEOUT_MS, TIMEOUT_MSG, OTHER, SOURCE_KEY, OPS, BUCKETS, AGGS,
  parseSourceKeys, requireBody, availableEntry, mergeFields, describeSources, parseRun,
  run, values, exportData, tabularize, sendExport, reportFileName, writeXlsx, xlsxText, csvCell, toReportCsv,
  mapDbError, escapeLike, inReportTx,
};
