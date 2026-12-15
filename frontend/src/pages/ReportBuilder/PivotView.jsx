import { useMemo } from 'react';
import dayjs from 'dayjs';
import { BLANK, bucketLabel, fmtNum, fmtValue, isDate } from './helpers';
import { pivotModel } from './shape';

/** A measure value: a number as 1,234.5, a date (the Min / Max of a date field) as a date, nothing as a quiet dash. */
function fmtMeasure(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return fmtNum(v, 2);
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) { const d = dayjs(v); if (d.isValid()) return d.format(v.length > 10 ? 'D MMM YYYY HH:mm' : 'D MMM YYYY'); }
  return Number.isFinite(Number(v)) ? fmtNum(Number(v), 2) : String(v);
}
const Val = ({ v }) => { const t = fmtMeasure(v); return t === null ? <span className="rb-null">-</span> : t; };
/** A row / column heading: a date is the start of its bucket, so it reads as the bucket (Mar 2025, Q1 2025, 2025), not as a single day. */
const Head = ({ v, type, bucket }) => (v === null || v === undefined || v === '' ? <span className="rb-null">{BLANK}</span> : isDate(type) ? bucketLabel(v, bucket, type) : fmtValue(v, type));

/** The pivot table: rows (one or two fields), optional columns, a measure, and row / column / grand totals computed by the server. Cells are shaded by size. */
export default function PivotView({ result }) {
  const m = useMemo(() => pivotModel(result), [result]);
  const { rowFields: rf, columnField: cf } = m; const nr = rf.length;
  const bucket = result.bucket || 'month';   // how the server grouped the date rows / columns (the page tags the answer with it; month is the server's default)
  const fieldHead = (f) => (isDate(f.type) ? `${f.label} (by ${bucket})` : f.label);
  const heat = (v) => {
    const n = Math.abs(Number(v));
    if (!(m.maxAbs > 0) || !Number.isFinite(n) || n === 0) return undefined;
    return Math.max(6, Math.round((n / m.maxAbs) * 40));   // 6 - 40: how strongly the cell is shaded
  };
  return (
    <div className="rb-pivot-wrap" role="region" aria-label="Pivot table" tabIndex={0}>
      <table className="rb-pivot">
        <thead>
          {cf ? (
            <>
              <tr><th colSpan={nr} className="rb-pv-corner" /><th colSpan={m.cols.length + 1} className="rb-pv-over">{fieldHead(cf)}</th></tr>
              <tr>
                {rf.map((f) => <th key={f.key} scope="col">{fieldHead(f)}</th>)}
                {m.cols.map((c, i) => <th key={i} scope="col" className="rb-num"><Head v={c} type={cf.type} bucket={bucket} /></th>)}
                <th scope="col" className="rb-num rb-tot">Total</th>
              </tr>
            </>
          ) : (
            <tr>{rf.map((f) => <th key={f.key} scope="col">{fieldHead(f)}</th>)}<th scope="col" className="rb-num">{result.metric.label}</th></tr>
          )}
        </thead>
        <tbody>
          {m.rows.map((r, i) => (
            <tr key={i}>
              {rf.map((f, j) => (j === 0 && nr > 1
                ? (m.spans[i] ? <th key={j} scope="row" rowSpan={m.spans[i]} className="rb-pv-grp"><Head v={r[0]} type={f.type} bucket={bucket} /></th> : null)
                : <th key={j} scope="row"><Head v={r[j]} type={f.type} bucket={bucket} /></th>))}
              {m.cols.map((c, k) => { const v = m.cellValue(r, c); const h = heat(v); return <td key={k} className={`rb-num${h ? ' rb-heat' : ''}`} style={h ? { '--h': h } : undefined}><Val v={v} /></td>; })}
              {cf ? <td className="rb-num rb-tot"><Val v={m.rowTotal(r)} /></td> : null}
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th colSpan={nr} scope="row">Total</th>
            {m.cols.map((c, k) => <td key={k} className="rb-num rb-tot"><Val v={cf ? m.colTotal(c) : m.grand} /></td>)}
            {cf ? <td className="rb-num rb-tot"><Val v={m.grand} /></td> : null}
          </tr>
        </tfoot>
      </table>
    </div>
  );
}
