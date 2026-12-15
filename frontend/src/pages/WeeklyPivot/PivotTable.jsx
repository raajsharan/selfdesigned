import { useMemo } from 'react';
import { BLANK, fmtInt, fmtPct, isDate, percentColumn, share } from './helpers';
import './pivot-table.css';

const Head = ({ label }) => (label === BLANK ? <span className="wp-null">{BLANK}</span> : label);

/**
 * The pivot table: rows down, columns across, a total at the end of every row and a totals row. `mode` "count" shows the counts; "percent" shows every cell, row total and column total
 * as a share of the grand total with one decimal. `percentage` ({ numerators, denominators }) adds the extra "%" column. The numbers are the server's exact counts.
 */
export default function PivotTable({ result, mode, percentage, label = 'Pivot table' }) {
  const pc = useMemo(() => percentColumn(result, percentage), [result, percentage]);
  const maxCell = useMemo(() => result.cells.reduce((m, r) => r.reduce((a, v) => Math.max(a, v), m), 0), [result]);
  const rf = result.rowField; const cf = result.columnField;
  const pctMode = mode === 'percent'; const grand = result.grandTotal;
  const bucket = result.bucket;
  const heading = (f) => (isDate(f.type) && bucket ? `${f.label} (by ${bucket})` : f.label);
  const show = (n) => (pctMode ? fmtPct(share(n, grand)) : fmtInt(n));
  const heat = (n) => (maxCell > 0 && n > 0 ? Math.max(6, Math.round((n / maxCell) * 40)) : undefined);
  const Num = ({ n, tot }) => <td className={`wp-num${tot ? ' wp-tot' : ''}${n === 0 ? ' wp-zero' : ''}`}>{show(n)}</td>;

  return (
    <div className="wp-wrap" role="region" aria-label={label} tabIndex={0}>
      <table className="wp-table">
        <thead>
          {cf ? (
            <>
              <tr>
                <th rowSpan={2} scope="col" className="wp-corner">{heading(rf)}</th>
                <th colSpan={Math.max(1, result.columns.length)} scope="colgroup" className="wp-over">{heading(cf)}</th>
                <th rowSpan={2} scope="col" className="wp-num wp-tot">Total</th>
                {pc ? <th rowSpan={2} scope="col" className="wp-num wp-tot" title="Numerator columns added up / denominator columns added up">%</th> : null}
              </tr>
              <tr>{result.columns.map((c) => <th key={c.key} scope="col" className="wp-num"><Head label={c.label} /></th>)}</tr>
            </>
          ) : (
            <tr>
              <th scope="col" className="wp-corner">{heading(rf)}</th>
              <th scope="col" className="wp-num wp-tot">{pctMode ? '% of all' : 'Count'}</th>
            </tr>
          )}
        </thead>
        <tbody>
          {result.rows.map((r, i) => (
            <tr key={r.key}>
              <th scope="row"><Head label={r.label} /></th>
              {cf ? result.cells[i].map((n, j) => { const h = heat(n); return <td key={j} className={`wp-num${h ? ' wp-heat' : ''}${n === 0 ? ' wp-zero' : ''}`} style={h ? { '--h': h } : undefined}>{show(n)}</td>; }) : null}
              <Num n={result.rowTotals[i]} tot />
              {pc ? <td className="wp-num wp-tot">{pc.rows[i] === null ? <span className="wp-null">-</span> : fmtPct(pc.rows[i])}</td> : null}
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row">Total</th>
            {cf ? result.colTotals.map((n, j) => <Num key={j} n={n} tot />) : null}
            <Num n={grand} tot />
            {pc ? <td className="wp-num wp-tot">{pc.total === null ? <span className="wp-null">-</span> : fmtPct(pc.total)}</td> : null}
          </tr>
        </tfoot>
      </table>
    </div>
  );
}
