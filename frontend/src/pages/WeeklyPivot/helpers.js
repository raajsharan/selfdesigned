// Weekly Report > Pivot Table: the settings of a pivot, the numbers on screen and the small helpers (files, formatting) both the tab and the Report-page cards use.
export const API = '/reports/weekly-pivot';
export const BLANK = '(blank)';
export const BUCKETS = [{ value: 'day', label: 'Day' }, { value: 'week', label: 'Week' }, { value: 'month', label: 'Month' }, { value: 'quarter', label: 'Quarter' }, { value: 'year', label: 'Year' }];
export const MODES = [{ label: 'Count', value: 'count' }, { label: '% of all', value: 'percent' }];
export const isDate = (type) => type === 'date' || type === 'datetime';

export const emptyConfig = () => ({ inventories: [], rows: null, columns: null, mode: 'count', bucket: 'month', includeDecommissioned: false, filters: [], percentage: { numerators: [], denominators: [] } });

/** The settings as a saved table keeps them (and as the server's parser reads them): filters that pick no value restrict nothing and are left out. */
export function toConfig(cfg) {
  return {
    inventories: cfg.inventories, rows: cfg.rows, columns: cfg.columns || null, mode: cfg.mode, bucket: cfg.bucket, includeDecommissioned: !!cfg.includeDecommissioned,
    filters: cfg.filters.filter((f) => f.values.length).map((f) => ({ field: f.field, values: f.values })),
    percentage: cfg.columns ? { numerators: cfg.percentage.numerators, denominators: cfg.percentage.denominators } : { numerators: [], denominators: [] },
  };
}

/** The settings of a saved table, as the page's own state. */
export function fromConfig(c) {
  const base = emptyConfig(); const o = c && typeof c === 'object' ? c : {};
  const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
  const pr = o.percentage && typeof o.percentage === 'object' ? o.percentage : {};
  return {
    ...base, inventories: list(o.inventories), rows: typeof o.rows === 'string' ? o.rows : null, columns: typeof o.columns === 'string' ? o.columns : null,
    mode: o.mode === 'percent' ? 'percent' : 'count', bucket: BUCKETS.some((b) => b.value === o.bucket) ? o.bucket : 'month', includeDecommissioned: o.includeDecommissioned === true,
    filters: (Array.isArray(o.filters) ? o.filters : []).filter((f) => f && typeof f.field === 'string').map((f) => ({ field: f.field, values: list(f.values) })),
    percentage: { numerators: list(pr.numerators), denominators: list(pr.denominators) },
  };
}

/**
 * What a run depends on: the settings that change the data. The mode (count or % of all) and the percentage are shown from the numbers already received, so changing them
 * never asks the server again. The date grouping only counts while a date field is in use.
 */
export function runBody(cfg, fieldMap) {
  if (!cfg.rows) return null;
  const dated = [cfg.rows, cfg.columns].some((k) => k && fieldMap.get(k) && isDate(fieldMap.get(k).type));
  return {
    inventories: cfg.inventories, rows: cfg.rows, columns: cfg.columns || null, bucket: dated ? cfg.bucket : 'month', includeDecommissioned: !!cfg.includeDecommissioned,
    filters: cfg.filters.filter((f) => f.values.length).map((f) => ({ field: f.field, values: f.values })),
  };
}

// ------------------------------------------------------------------------------------------------ numbers
const INT = new Intl.NumberFormat('en-US');
export const fmtInt = (n) => INT.format(n);
/** A percentage with one decimal and the sign: 12.3%. */
export const fmtPct = (n) => (n === null || n === undefined || !Number.isFinite(n) ? '-' : `${n.toFixed(1)}%`);
/** A count as its share of the grand total, in percent (null while there is no total). */
export const share = (n, grand) => (grand > 0 ? (n * 100) / grand : null);

/**
 * The extra "%" column: the numerator columns added up divided by the denominator columns added up, per row and for the total row (null where the denominator is nothing).
 * The same sums the server makes for the export. Returns null unless both groups name at least one column.
 */
export function percentColumn(result, pc) {
  if (!result || !result.columns || !result.columns.length || !pc) return null;
  const num = new Set(pc.numerators || []); const den = new Set(pc.denominators || []);
  if (!num.size || !den.size) return null;
  const idx = (set) => result.columns.map((c, i) => (set.has(c.key) ? i : -1)).filter((i) => i >= 0);
  const ni = idx(num); const di = idx(den);
  const sum = (list, get) => list.reduce((a, i) => a + get(i), 0);
  const ratio = (n, d) => (d > 0 ? (n * 100) / d : null);
  return {
    rows: result.rows.map((_, r) => ratio(sum(ni, (i) => result.cells[r][i]), sum(di, (i) => result.cells[r][i]))),
    total: ratio(sum(ni, (i) => result.colTotals[i]), sum(di, (i) => result.colTotals[i])),
  };
}

// ------------------------------------------------------------------------------------------------ files
/** The file name of a download from its Content-Disposition header, never with a path in it. */
export function fileNameFrom(cd, fallback) {
  if (!cd) return fallback;
  const m = /filename\s*=\s*"([^"]*)"/i.exec(cd) || /filename\s*=\s*([^;]+)/i.exec(cd);
  // eslint-disable-next-line no-control-regex
  const name = m ? m[1].trim().replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').replace(/^\.+/, '') : '';
  return name || fallback;
}

export function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** A download asks for a Blob, so an error body arrives as a Blob too: read the server's message out of it. */
export async function blobError(e, errMsg) {
  const d = e && e.response && e.response.data;
  if (d && typeof d.text === 'function') {
    try { const j = JSON.parse(await d.text()); return errMsg({ response: { data: j }, message: e.message }); } catch { /* not JSON: the generic text */ }
  }
  return errMsg(e);
}

/** The one-line description of a table's settings, for the Report page cards and the chips' tooltips. */
export function describeConfig(cfg, fieldLabel) {
  const bits = [];
  if (cfg.rows) bits.push(`Rows: ${fieldLabel(cfg.rows)}`);
  if (cfg.columns) bits.push(`Columns: ${fieldLabel(cfg.columns)}`);
  if (cfg.filters && cfg.filters.length) bits.push(`${cfg.filters.length} filter${cfg.filters.length === 1 ? '' : 's'}`);
  if (cfg.mode === 'percent') bits.push('% of all');
  if (cfg.includeDecommissioned) bits.push('incl. decommissioned');
  return bits.join(' · ');
}
