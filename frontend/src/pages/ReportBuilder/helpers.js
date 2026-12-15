// Report Builder: constants, number / date formatting, the request body, and the clean-up of the options when the data sources change.
// No React in this file, so the logic can be tested on its own.
import dayjs from 'dayjs';

export const MAX_SOURCES = 20;
export const MAX_FILTERS = 20;
export const MAX_COLUMNS = 60;
export const PAGE_SIZES = [25, 50, 100, 200, 500];
export const OTHER = 'Everything else';
export const BLANK = '(blank)';
export const CHART_GROUP_CAP = 500;   // the most groups the server returns; Top N is applied here, in the browser, so changing it never reloads

export const VIZ = [
  { key: 'table', label: 'Data Table' },
  { key: 'bar', label: 'Bar Chart' },
  { key: 'pie', label: 'Pie Chart' },
  { key: 'doughnut', label: 'Doughnut Chart' },
  { key: 'line', label: 'Line Chart' },
  { key: 'pivot', label: 'Pivot Table' },
];
export const isChartViz = (v) => v === 'bar' || v === 'pie' || v === 'doughnut' || v === 'line';
export const isDate = (t) => t === 'date' || t === 'datetime';

export const BUCKETS = [{ value: 'day', label: 'Day' }, { value: 'week', label: 'Week' }, { value: 'month', label: 'Month' }, { value: 'quarter', label: 'Quarter' }, { value: 'year', label: 'Year' }];
export const SORTS = [{ value: 'value_desc', label: 'Largest first' }, { value: 'value_asc', label: 'Smallest first' }, { value: 'label_asc', label: 'A to Z' }, { value: 'label_desc', label: 'Z to A' }];
export const AGGS = [
  { value: 'count', label: 'Count of rows' }, { value: 'count_distinct', label: 'Count distinct' }, { value: 'sum', label: 'Sum' },
  { value: 'avg', label: 'Average' }, { value: 'min', label: 'Min' }, { value: 'max', label: 'Max' },
];
export const additiveAgg = (agg) => agg === 'count' || agg === 'sum';                                   // the groups add up to the whole
export const zeroFillAgg = (agg) => agg === 'count' || agg === 'count_distinct' || agg === 'sum';       // "no rows" means 0 (not "unknown")

/** Can `field` be measured with `agg`? Charts draw numbers only, so a Min / Max of a date is offered in the pivot table only. */
export function aggFieldOk(agg, f, viz) {
  if (!f) return false;
  if (agg === 'count_distinct') return true;
  if (agg === 'sum' || agg === 'avg') return f.type === 'number' && f.aggregatable !== false;
  if (agg === 'min' || agg === 'max') return f.aggregatable !== false && (f.type === 'number' || (viz === 'pivot' && isDate(f.type)));
  return false;
}

/** The filter operators of each field type (the labels are what the user sees), and how many values each one takes. */
const TEXT_OPS = [['eq', 'is'], ['neq', 'is not'], ['contains', 'contains'], ['not_contains', 'does not contain'], ['starts_with', 'starts with'], ['in', 'is any of'], ['not_in', 'is none of'], ['is_empty', 'is empty'], ['not_empty', 'is not empty']];
const NUM_OPS = [['eq', '='], ['neq', '≠'], ['gt', '>'], ['gte', '≥'], ['lt', '<'], ['lte', '≤'], ['between', 'between'], ['is_empty', 'is empty'], ['not_empty', 'is not empty']];
const DATE_OPS = [['on', 'on'], ['before', 'before'], ['after', 'after'], ['between', 'between'], ['last_days', 'in the last'], ['is_empty', 'is empty'], ['not_empty', 'is not empty']];
const BOOL_OPS = [['is_true', 'is Yes'], ['is_false', 'is No'], ['is_empty', 'is empty']];
export const OPS = { text: TEXT_OPS, number: NUM_OPS, date: DATE_OPS, datetime: DATE_OPS, boolean: BOOL_OPS };
export const opsFor = (type) => (OPS[type] || TEXT_OPS).map(([value, label]) => ({ value, label }));
export const defaultOp = (type) => ({ text: 'contains', number: 'eq', date: 'on', datetime: 'on', boolean: 'is_true' }[type] || 'contains');
export const opKind = (op) => ({ is_empty: 'none', not_empty: 'none', is_true: 'none', is_false: 'none', between: 'range', in: 'many', not_in: 'many', last_days: 'days' }[op] || 'one');

let idSeq = 0;
export const newFilter = (field, type) => ({ id: ++idSeq, field, type, op: defaultOp(type), value: undefined });

const present = (v) => v !== undefined && v !== null && v !== '';
/** The value a filter sends, or `undefined` when the filter is not complete yet (it is then left out of the request, not guessed). */
export function filterValue(f) {
  const kind = opKind(f.op); const num = f.type === 'number'; const v = f.value;
  if (kind === 'none') return null;
  if (kind === 'one') {
    if (num) return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
    if (isDate(f.type)) return typeof v === 'string' && dayjs(v, 'YYYY-MM-DD', true).isValid() ? v : undefined;
    return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
  }
  if (kind === 'many') return Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string') ? v.slice(0, 200) : undefined;
  if (kind === 'days') return Number.isInteger(v) && v >= 1 && v <= 36500 ? v : undefined;
  // range
  if (!Array.isArray(v) || v.length !== 2 || !present(v[0]) || !present(v[1])) return undefined;
  if (num) { if (!Number.isFinite(v[0]) || !Number.isFinite(v[1])) return undefined; return v[0] <= v[1] ? [v[0], v[1]] : [v[1], v[0]]; }
  if (!dayjs(v[0], 'YYYY-MM-DD', true).isValid() || !dayjs(v[1], 'YYYY-MM-DD', true).isValid()) return undefined;
  return v[0] <= v[1] ? [v[0], v[1]] : [v[1], v[0]];
}
export const filtersBody = (filters) => filters.map((f) => ({ f, v: filterValue(f) })).filter((x) => x.v !== undefined).map(({ f, v }) => (v === null ? { field: f.field, op: f.op } : { field: f.field, op: f.op, value: v }));
export const incompleteFilters = (filters) => filters.filter((f) => filterValue(f) === undefined).length;

/* ---------- the field list of the selected sources ---------- */

/** What /describe returned, in the shape the page uses. The synthetic "Source" field is added when the server did not list it. */
export function normalizeCatalog(d, key) {
  const fields = (d.fields || []).map((f) => ({ ...f, groupable: f.groupable !== false }));
  if (!fields.some((f) => f.key === '_source')) fields.unshift({ key: '_source', label: 'Source', type: 'text', inSources: [], partial: false, groupable: true, aggregatable: false });
  return { key, fields, map: Object.fromEntries(fields.map((f) => [f.key, f])), defaultColumns: d.defaultColumns || [], hasScope: !!d.hasScope };
}

/** The columns a table shows: the picked ones, else the source's defaults (with "Source" first when several sources are mixed). */
export function effectiveColumns(table, cat, multi) {
  if (table.columns && table.columns.length) return table.columns.filter((k) => cat.map[k]);
  const base = cat.defaultColumns.filter((k) => k !== '_source' && cat.map[k]);
  const cols = base.length ? base : cat.fields.filter((f) => f.key !== '_source').slice(0, 6).map((f) => f.key);
  return multi && cat.map._source ? ['_source', ...cols] : cols;
}

const PREFER = ['os', 'status', 'department', 'power_state', 'location'];
/** A sensible first "group by": one of the usual categories, else the first text field. */
export function pickGroupBy(cat, viz) {
  const ok = (f) => f && f.groupable !== false;
  if (viz === 'line') { const d = cat.fields.find((f) => isDate(f.type) && ok(f)); if (d) return d.key; }
  for (const k of PREFER) if (ok(cat.map[k])) return k;
  const t = cat.fields.find((f) => f.type === 'text' && f.key !== '_source' && ok(f));
  if (t) return t.key;
  const s = cat.map._source; if (ok(s)) return s.key;
  const any = cat.fields.find(ok); return any ? any.key : null;
}

export function fixMetric(m, cat, viz) {
  if (!m || m.agg === 'count') return { agg: 'count', field: null };
  const cur = cat.map[m.field];
  if (cur && aggFieldOk(m.agg, cur, viz)) return { agg: m.agg, field: m.field };
  const first = cat.fields.find((f) => aggFieldOk(m.agg, f, viz));
  return first ? { agg: m.agg, field: first.key } : { agg: 'count', field: null };
}

export const initialConfig = () => ({
  sources: [], viz: 'table', scope: 'current', filters: [],
  table: { columns: null, sort: null, page: 1, pageSize: 50 },
  chart: { groupBy: null, bucket: 'month', series: null, top: null, sort: 'value_desc', stacked: false, horizontal: 'auto' },
  pivot: { rows: [], columns: null, bucket: 'month' },
  metric: { agg: 'count', field: null },   // the measure of the charts and the pivot table (kept when you switch between them)
});

/**
 * Keep what still exists in the (new) field list and drop the rest: columns, sort, filters, group-by, split-by, measures, pivot fields.
 * The filters keep their value only while the field keeps its type. Then fill in what the current visualisation needs.
 */
export function reconcile(cfg, cat) {
  const has = (k) => !!(k && cat.map[k]);
  const filters = cfg.filters.filter((f) => has(f.field)).map((f) => {
    const type = cat.map[f.field].type;
    if (type === f.type && opsFor(type).some((o) => o.value === f.op)) return f;
    return { ...f, type, op: defaultOp(type), value: undefined };
  });
  const cols = cfg.table.columns ? cfg.table.columns.filter(has) : null;
  const table = { ...cfg.table, columns: cols && cols.length ? cols : null };
  const eff = effectiveColumns(table, cat, cfg.sources.length > 1);
  if (table.sort && !eff.includes(table.sort.field)) table.sort = null;
  const ch = cfg.chart;
  const groupBy = has(ch.groupBy) && cat.map[ch.groupBy].groupable ? ch.groupBy : null;
  const series = has(ch.series) && !isDate(cat.map[ch.series].type) ? ch.series : null;
  const chart = { ...ch, groupBy, series };
  const pv = cfg.pivot;
  const rows = [...new Set(pv.rows.filter(has))].slice(0, 2);
  const pivot = { ...pv, rows, columns: has(pv.columns) ? pv.columns : null, bucket: pv.bucket || 'month' };
  const metric = fixMetric(cfg.metric, cat, cfg.viz === 'pivot' ? 'pivot' : 'bar');
  if (isChartViz(cfg.viz) && !chart.groupBy) chart.groupBy = pickGroupBy(cat, cfg.viz);
  if (cfg.viz === 'pivot' && !pivot.rows.length) {   // the field you grouped by in a chart is the natural first row
    const cur = cat.map[chart.groupBy]; const g = cur && !isDate(cur.type) ? cur.key : pickGroupBy(cat, 'pivot'); if (g) pivot.rows = [g];
  }
  // last, once the defaults are in: a chart is never split by the field it is grouped by, and a pivot never has a row field as its column field
  if (chart.series && chart.series === chart.groupBy) chart.series = null;
  if (pivot.columns && pivot.rows.includes(pivot.columns)) pivot.columns = null;
  return { ...cfg, filters, table, chart, pivot, metric };
}

/** Is a row or the column field of the pivot table a date / date and time? Then it is grouped by a bucket (Day ... Year), which the user picks. */
export const pivotHasDate = (p, cat) => [...p.rows, p.columns].some((k) => k && cat.map[k] && isDate(cat.map[k].type));

/** The Top N in force: the user's number, else a default that suits the chart. */
export const topFor = (viz, chart) => chart.top || (viz === 'bar' ? 15 : viz === 'line' ? 50 : 10);

/** The /run request for the current options, or a `hint` saying what is still missing. Display-only options (Top N, order, stacking) are not in it. */
export function buildRequest(cfg, cat) {
  const multi = cfg.sources.length > 1;
  const body = { sources: cfg.sources, viz: cfg.viz, filters: filtersBody(cfg.filters) };
  if (cat.hasScope) body.scope = cfg.scope;
  const metricOf = (m, viz) => { const f = fixMetric(m, cat, viz); return f.agg === m.agg ? { agg: f.agg, field: f.agg === 'count' ? null : f.field } : null; };
  if (cfg.viz === 'table') {
    const columns = effectiveColumns(cfg.table, cat, multi);
    if (!columns.length) return { hint: 'Pick at least one column.' };
    const t = cfg.table; body.table = { columns, page: t.page, pageSize: t.pageSize };
    if (t.sort && columns.includes(t.sort.field)) body.table.sort = t.sort;
  } else if (isChartViz(cfg.viz)) {
    const c = cfg.chart; const gf = cat.map[c.groupBy];
    if (!gf) return { hint: cfg.viz === 'line' ? 'Choose a field for the X axis.' : 'Choose a field to group by.' };
    const metric = metricOf(cfg.metric, 'bar'); if (!metric) return { hint: 'Choose a field to measure.' };
    body.chart = { groupBy: c.groupBy, metric, limit: CHART_GROUP_CAP };
    if (isDate(gf.type)) body.chart.bucket = c.bucket || 'month'; else body.chart.sort = 'value_desc';
    if ((cfg.viz === 'bar' || cfg.viz === 'line') && c.series && cat.map[c.series]) body.chart.series = c.series;
  } else {
    const p = cfg.pivot;
    if (!p.rows.length) return { hint: 'Choose at least one field for the rows.' };
    const metric = metricOf(cfg.metric, 'pivot'); if (!metric) return { hint: 'Choose a field to measure.' };
    body.pivot = { rows: p.rows, columns: p.columns || null, metric };
    if (pivotHasDate(p, cat)) body.pivot.bucket = p.bucket || 'month';   // the server groups a date row / column by this (month when it is not sent)
  }
  return { body };
}

/* ---------- formatting ---------- */

const NF = {};
const nf = (max) => NF[max] || (NF[max] = new Intl.NumberFormat('en-US', { maximumFractionDigits: max }));
/** 1,234.5 (thousands separators, at most `max` decimals). */
export const fmtNum = (v, max = 6) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? '-' : nf(max).format(Number(v)));
const asBool = (v) => (v === true || v === 'true' || v === 't' ? true : v === false || v === 'false' || v === 'f' ? false : null);

/** A value of a field of `type` as text: dates as 6 Mar 2026, date and time as 6 Mar 2026 14:05, booleans Yes / No. A missing value is `(blank)`. */
export function fmtValue(v, type) {
  if (v === null || v === undefined || v === '') return BLANK;
  if (type === 'number') return fmtNum(v);
  if (type === 'boolean') { const b = asBool(v); return b === null ? String(v) : b ? 'Yes' : 'No'; }
  if (type === 'date' || type === 'datetime') { const d = dayjs(v); return d.isValid() ? d.format(type === 'datetime' ? 'D MMM YYYY HH:mm' : 'D MMM YYYY') : String(v); }
  return String(v);
}

/** A bucket start date (YYYY-MM-DD) as the chart label: Day / Week `6 Mar 2026`, Month `Mar 2026`, Quarter `Q1 2026`, Year `2026`. */
export function bucketLabel(x, bucket, type) {
  if (x === null || x === undefined || x === '') return BLANK;
  const d = dayjs(x); if (!d.isValid()) return String(x);
  if (bucket === 'month') return d.format('MMM YYYY');
  if (bucket === 'quarter') return `Q${Math.floor(d.month() / 3) + 1} ${d.year()}`;
  if (bucket === 'year') return d.format('YYYY');
  if (bucket === 'day' || bucket === 'week') return d.format('D MMM YYYY');
  return fmtValue(x, type);
}

/* ---------- files ---------- */

/** The file name of a download from its Content-Disposition header (plain or RFC 5987), never with a path in it. */
export function fileNameFrom(cd, fallback) {
  if (!cd) return fallback;
  let name = null;
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/i.exec(cd);
  if (star) { try { name = decodeURIComponent(star[1].trim()); } catch { name = null; } }
  if (!name) { const m = /filename\s*=\s*"([^"]*)"/i.exec(cd) || /filename\s*=\s*([^;]+)/i.exec(cd); if (m) name = m[1].trim(); }
  if (!name) return fallback;
  // eslint-disable-next-line no-control-regex
  name = name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').replace(/^\.+/, '');
  return name || fallback;
}

export function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** An export asks for a Blob, so an error body arrives as a Blob too: read the server's message out of it. */
export async function blobError(e, errMsg) {
  const d = e && e.response && e.response.data;
  if (d && typeof d.text === 'function') {
    try { const j = JSON.parse(await d.text()); return errMsg({ response: { data: j }, message: e.message }); } catch { /* not JSON: use the generic text */ }
  }
  return errMsg(e);
}
