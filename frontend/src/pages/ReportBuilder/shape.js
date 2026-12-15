// Report Builder: turns the rows the server returns into what the charts and the pivot table draw (top N, "Everything else", missing buckets, ordering).
// No React in this file, so it can be tested on its own.
import dayjs from 'dayjs';
import { BLANK, OTHER, additiveAgg, bucketLabel, fmtValue, isDate, zeroFillAgg } from './helpers';

const isBlank = (v) => v === null || v === undefined || v === '';
const cmpText = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
/** Two groups of a chart by their labels: numbers by their value (the label "1,024" would sort before "8"), the rest by their text. */
const cmpGroup = (a, b, type) => {
  const x = Number(a.x); const y = Number(b.x);
  return type === 'number' && Number.isFinite(x) && Number.isFinite(y) ? x - y : cmpText(a.label, b.label);
};

/** The label of one group (x) of a chart. */
export const groupLabel = (x, gb) => (isBlank(x) ? BLANK : isDate(gb.type) ? bucketLabel(x, gb.bucket, gb.type) : fmtValue(x, gb.type));
const seriesLabel = (s, type) => (isBlank(s) ? BLANK : s === OTHER ? OTHER : fmtValue(s, type || 'text'));

const STEP = { day: (d) => d.add(1, 'day'), week: (d) => d.add(7, 'day'), month: (d) => d.add(1, 'month'), quarter: (d) => d.add(3, 'month'), year: (d) => d.add(1, 'year') };
/**
 * Every bucket start from the first to the last one, so a month with no rows is a point at 0 and not a straight line across the gap.
 * Gives up when the range would be longer than `cap` (returns false) or when a bucket does not fall on the steps (returns null): the server's buckets are then left as they are.
 */
export function fillBuckets(keys, bucket, cap = 600) {
  const step = STEP[bucket]; if (!step || keys.length < 2) return null;
  const sorted = [...keys].sort(); const last = dayjs(sorted[sorted.length - 1]);
  const out = []; let d = dayjs(sorted[0]);
  if (!d.isValid() || !last.isValid()) return null;
  while (!d.isAfter(last)) { out.push(d.format('YYYY-MM-DD')); if (out.length > cap) return false; d = step(d); }
  const set = new Set(out);
  return sorted.every((k) => set.has(k)) ? out : null;
}

const NOT_ADDITIVE = { avg: 'an average', min: 'a minimum', max: 'a maximum', count_distinct: 'a distinct count' };   // measures whose left-out series cannot be folded into "Everything else"

/**
 * The rows of a bar / pie / line result as groups: Top N by value (the server sent them largest first), the rest added up as "Everything else"
 * (only when that sum is exact: count and sum, and nothing was cut by the server), then ordered the way the user asked.
 * Returns { groups: [{ x, label, vals: Map(series name -> value) }], seriesNames, note, blankDropped }.
 */
export function shapeGroups(res, opts) {
  const { topN, order, dropBlankDates } = opts;
  const gb = res.groupBy; const hasS = !!res.series; const sType = opts.seriesType;
  const additive = additiveAgg(res.metric.agg);
  const single = res.metric.label || 'Value';
  let groups = []; const idx = new Map(); const totals = new Map();
  for (const r of res.rows || []) {
    const xk = isBlank(r.x) ? null : r.x;
    let g = idx.get(xk);
    if (!g) { g = { x: xk, label: groupLabel(xk, gb), vals: new Map() }; idx.set(xk, g); groups.push(g); }
    const sn = hasS ? seriesLabel(r.s, sType) : single;
    const v = r.value === null || r.value === undefined ? null : Number(r.value);
    g.vals.set(sn, Number.isFinite(v) ? v : null);
    totals.set(sn, (totals.get(sn) || 0) + (Number.isFinite(v) ? v : 0));
  }
  const dated = isDate(gb.type);
  const total = Number.isFinite(res.groupCount) ? res.groupCount : groups.length;
  let note = ''; let blankDropped = false;
  if (dated && dropBlankDates) { const n = groups.length; groups = groups.filter((g) => g.x !== null); blankDropped = groups.length < n; }
  if (!dated && topN && groups.length > topN) {
    const kept = groups.slice(0, topN); const rest = groups.slice(topN);
    if (additive && !res.truncated) {
      const other = { x: null, label: OTHER, isOther: true, vals: new Map() };
      for (const g of rest) g.vals.forEach((v, k) => other.vals.set(k, (other.vals.get(k) || 0) + (v || 0)));
      kept.push(other);
      note = `Showing the top ${topN} of ${total} groups; the other ${rest.length} are added up as "${OTHER}".`;
    } else note = `Showing the top ${topN} of ${total} groups.`;
    groups = kept;
  } else if (res.truncated) note = dated ? `Showing the most recent ${groups.length} of ${total} groups.` : `Showing the ${groups.length} largest of ${total} groups.`;   // the server keeps the newest buckets / the largest groups
  if (!dated && order && order !== 'value_desc') {
    const other = groups.filter((g) => g.isOther); const rest = groups.filter((g) => !g.isOther);
    if (order === 'value_asc') rest.reverse();
    else rest.sort((a, b) => { if (a.x === null || b.x === null) return a.x === null ? (b.x === null ? 0 : 1) : -1; const d = cmpGroup(a, b, gb.type); return order === 'label_desc' ? -d : d; });   // (blank) stays last either way
    groups = [...rest, ...other];
  }
  let seriesNames = [...totals.keys()];
  const rank = (n) => (n === OTHER ? 2 : n === BLANK ? 1 : 0);
  seriesNames.sort((a, b) => rank(a) - rank(b) || (hasS && additive ? (totals.get(b) - totals.get(a)) || cmpText(a, b) : cmpText(a, b)));
  if (!hasS) seriesNames = [single];
  if (hasS && res.seriesTruncated) note = `${note} Only the ${seriesNames.length} largest series are shown. The others are left out because ${NOT_ADDITIVE[res.metric.agg] || 'this measure'} cannot be added up.`.trim();
  return { groups, seriesNames, note, blankDropped, additive };
}

/** Bar chart / line chart data: { categories, series: [{ name, values }], note }. For a line over dates the empty buckets are filled in. */
export function shapeLines(res, opts) {
  const gb = res.groupBy;
  const { groups, seriesNames, note, blankDropped } = shapeGroups(res, { ...opts, dropBlankDates: true });
  let notes = note; let cats = groups;
  const zero = zeroFillAgg(res.metric.agg);
  if (isDate(gb.type) && gb.bucket) {
    const filled = fillBuckets(groups.map((g) => g.x), gb.bucket);
    if (filled) { const by = new Map(groups.map((g) => [g.x, g])); cats = filled.map((k) => by.get(k) || { x: k, label: groupLabel(k, gb), vals: new Map() }); }
    else if (filled === false) notes = `${notes} Buckets without rows are not filled in because the range is too long.`.trim();
  }
  if (blankDropped) notes = `${notes} Rows with no date are not on the line.`.trim();
  return {
    categories: cats.map((g) => g.label),
    series: seriesNames.map((name) => ({ name, values: cats.map((g) => (g.vals.has(name) ? g.vals.get(name) : zero ? 0 : null)) })),
    note: notes,
  };
}

/** Bars: like the lines, but a group with no value for a series stays empty (no bar) instead of 0, and nothing is filled in. */
export function shapeBars(res, opts) {
  const { groups, seriesNames, note } = shapeGroups(res, opts);
  return { categories: groups.map((g) => g.label), series: seriesNames.map((name) => ({ name, values: groups.map((g) => (g.vals.has(name) ? g.vals.get(name) : null)) })), note };
}

/** Pie / doughnut slices: { slices: [{ label, value }], note }. */
export function shapePie(res, opts) {
  const { groups, seriesNames, note } = shapeGroups(res, opts);
  const name = seriesNames[0];
  return { slices: groups.map((g) => ({ label: g.label, value: g.vals.has(name) ? g.vals.get(name) : null })), note };
}

/** The chart's numbers as flat rows for the "Show data" table: group, (series), value. */
export function longRows(shaped, hasSeries) {
  const out = [];
  shaped.categories.forEach((c, i) => shaped.series.forEach((s) => { if (s.values[i] !== null && s.values[i] !== undefined) out.push({ key: out.length, group: c, series: hasSeries ? s.name : undefined, value: s.values[i] }); }));
  return out;
}

/* ---------- pivot ---------- */

const cmpValue = (a, b, type) => {
  if (isBlank(a)) return isBlank(b) ? 0 : 1;
  if (isBlank(b)) return -1;
  if (type === 'number') return Number(a) - Number(b);
  if (type === 'boolean') return (a === true || a === 'true' ? 1 : 0) - (b === true || b === 'true' ? 1 : 0);
  if (isDate(type)) return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
  return cmpText(a, b);
};

/**
 * The pivot response as a grid: row groups (sorted by their labels, blanks last), columns, the cell values, and the totals the server computed
 * (a total is never added up here: an average or a distinct count does not add up).
 */
export function pivotModel(res) {
  const rf = res.rowFields || []; const cf = res.columnField;
  const k = (a) => JSON.stringify(a);
  const rowMap = new Map(); const colMap = new Map(); const cell = new Map();
  const addRow = (r) => { if (!rowMap.has(k(r))) rowMap.set(k(r), r); };
  const addCol = (c) => { const key = k(c === undefined ? null : c); if (!colMap.has(key)) colMap.set(key, c === undefined ? null : c); };
  for (const t of res.rowTotals || []) addRow(t.r);
  for (const c of res.cells || []) { addRow(c.r); addCol(c.c); const rk = k(c.r); if (!cell.has(rk)) cell.set(rk, new Map()); cell.get(rk).set(k(c.c === undefined ? null : c.c), c.value); }
  for (const t of res.colTotals || []) addCol(t.c);
  const rowTot = new Map((res.rowTotals || []).map((t) => [k(t.r), t.value]));
  const colTot = new Map((res.colTotals || []).map((t) => [k(t.c === undefined ? null : t.c), t.value]));
  const rows = [...rowMap.values()].sort((a, b) => { for (let i = 0; i < rf.length; i++) { const d = cmpValue(a[i], b[i], rf[i].type); if (d) return d; } return 0; });
  const cols = cf ? [...colMap.values()].sort((a, b) => cmpValue(a, b, cf.type)) : [null];
  let maxAbs = 0;
  for (const m of cell.values()) for (const v of m.values()) { const n = Math.abs(Number(v)); if (Number.isFinite(n) && n > maxAbs) maxAbs = n; }
  // rows of the first field that follow each other share one cell (rowSpan)
  const spans = rows.map(() => 0);
  if (rf.length > 1) { let i = 0; while (i < rows.length) { let j = i + 1; while (j < rows.length && k(rows[j][0]) === k(rows[i][0])) j++; spans[i] = j - i; i = j; } }
  return {
    rowFields: rf, columnField: cf, rows, cols, spans, maxAbs, grand: res.grandTotal,
    cellValue: (r, c) => { const m = cell.get(k(r)); const v = m ? m.get(k(c === undefined ? null : c)) : undefined; return v === undefined ? null : v; },
    rowTotal: (r) => { const v = rowTot.get(k(r)); return v === undefined ? null : v; },
    colTotal: (c) => { const v = colTot.get(k(c === undefined ? null : c)); return v === undefined ? null : v; },
  };
}
