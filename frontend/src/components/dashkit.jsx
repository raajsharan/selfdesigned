// Small building blocks for the dashboards: a hero banner, KPI tiles, "worth a look" cards, bar lists, a stacked bar and a donut.
// Plain React + CSS / SVG (styles in styles.css under .dx-*), so they follow the light / dark theme and need no chart library.
import { Tooltip } from 'antd';

export const PALETTE = ['#876BCF', '#FF7347', '#9AA3B2', '#5B3FA8', '#C9B8F0', '#FFB199', '#4B5563', '#B7A3E6'];
export const COLORS = { lav: '#876BCF', tan: '#FF7347', gry: '#9AA3B2', pur: '#200B4E' };
export const int = (v) => (v === null || v === undefined || Number.isNaN(Number(v)) ? '-' : Number(v).toLocaleString('en-US'));
export const dec1 = (v) => (Number.isFinite(Number(v)) ? (Math.round(Number(v) * 10) / 10).toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : '-');
/** Share of `part` in `whole` as "12.3%" ("-" when there is no whole). */
export const pct = (part, whole) => (Number(whole) > 0 ? `${dec1((100 * Number(part)) / Number(whole))}%` : '-');

export function Hero({ title, logo, asof, children }) {
  return (
    <header className="dx-hero">
      {logo ? <img className="dx-logo" src={logo} alt="" /> : null}
      <h1>{title}</h1>
      <p className="dx-sub">{children}</p>
      {asof ? <p className="dx-asof">{asof}</p> : null}
    </header>
  );
}

export const Section = ({ title, children }) => <><h2 className="dx-h2">{title}</h2>{children}</>;

/** tone: '' | 'ok' (lavender edge) | 'warn' (orange edge) */
export function Kpi({ value, label, note, tone = '', onClick }) {
  return (
    <div className={`dx-kpi ${tone}${onClick ? ' link' : ''}`} onClick={onClick} role={onClick ? 'link' : undefined}>
      <div className="dx-kv">{value}</div><div className="dx-kl">{label}</div>{note ? <div className="dx-kn">{note}</div> : null}
    </div>
  );
}
export const Kpis = ({ children }) => <section className="dx-kpis">{children}</section>;

/** items: [{ title, body }] shown only when `show !== false`. */
export function Attention({ items }) {
  const list = items.filter((i) => i && i.show !== false);
  if (!list.length) return <div className="dx-card" style={{ color: 'var(--muted)' }}>Nothing needs attention right now.</div>;
  return <section className="dx-atts">{list.map((i) => <div className="dx-att" key={i.title}><h3>{i.title}</h3><p>{i.body}</p></div>)}</section>;
}

export function Panel({ title, note, right, children, wide }) {
  return (
    <div className={`dx-card${wide ? ' wide' : ''}`}>
      <div className="dx-card-head"><div><h3>{title}</h3>{note ? <p className="dx-note">{note}</p> : null}</div>{right}</div>
      {children}
    </div>
  );
}
export const Grid = ({ children }) => <section className="dx-grid">{children}</section>;

/**
 * Horizontal bars, biggest first. rows: [{ name, n, ... }]; `value` / `label` name the columns, `flag(row)` marks a row orange,
 * `unit` is the word in the tooltip, `total` (default the sum of the shown rows) gives the share.
 */
export function BarList({ rows, value = 'n', label = 'name', limit, flag, unit = 'VMs', total, fmt = int, empty = 'Nothing to show yet.' }) {
  let list = (rows || []).filter((r) => Number(r[value]) > 0).sort((a, b) => Number(b[value]) - Number(a[value]));
  const all = total ?? list.reduce((s, r) => s + Number(r[value]), 0);
  if (limit) list = list.slice(0, limit);
  if (!list.length) return <div className="dx-empty">{empty}</div>;
  const max = Math.max(...list.map((r) => Number(r[value]))) || 1;
  return (
    <div className="dx-bars">
      {list.map((r) => (
        <Tooltip key={String(r[label])} title={`${r[label]}: ${fmt(r[value])} ${unit}${all ? ` (${pct(r[value], all)})` : ''}`} mouseEnterDelay={0.1}>
          <div className="dx-br">
            <div className="dx-bl">{r[label]}</div>
            <div className="dx-bt"><div className="dx-bf" style={{ width: `${(100 * Number(r[value])) / max}%`, background: flag && flag(r) ? COLORS.tan : COLORS.lav }} /></div>
            <div className="dx-bv">{fmt(r[value])}</div>
          </div>
        </Tooltip>
      ))}
    </div>
  );
}

const colorOf = (p, i) => p.color || PALETTE[i % PALETTE.length];
function Legend({ parts, total }) {
  return (
    <div className="dx-leg">
      {parts.map((p, i) => <span key={p.label}><i className="dx-dot" style={{ background: colorOf(p, i) }} />{p.label} {int(p.value)} ({pct(p.value, total)})</span>)}
    </div>
  );
}

/** One bar split into shares. parts: [{ label, value, color? }]. */
export function StackBar({ parts, empty = 'Nothing to show yet.' }) {
  const list = (parts || []).filter((p) => Number(p.value) > 0);
  const total = list.reduce((s, p) => s + Number(p.value), 0);
  if (!total) return <div className="dx-empty">{empty}</div>;
  return (
    <div>
      <div className="dx-stack" role="img" aria-label={list.map((p) => `${p.label} ${p.value}`).join(', ')}>
        {list.map((p, i) => <Tooltip key={p.label} title={`${p.label}: ${int(p.value)} (${pct(p.value, total)})`}><div style={{ width: `${Math.max(0.5, (100 * p.value) / total)}%`, background: colorOf(p, i) }} /></Tooltip>)}
      </div>
      <Legend parts={list} total={total} />
    </div>
  );
}

/** Ring split into shares, the total in the middle. */
export function Donut({ parts, center, size = 150, empty = 'Nothing to show yet.' }) {
  const list = (parts || []).filter((p) => Number(p.value) > 0);
  const total = list.reduce((s, p) => s + Number(p.value), 0);
  if (!total) return <div className="dx-empty">{empty}</div>;
  const r = 52; const c = 2 * Math.PI * r; let off = 0;
  return (
    <div className="dx-donut">
      <svg viewBox="0 0 140 140" width={size} height={size} role="img" aria-label={list.map((p) => `${p.label} ${p.value}`).join(', ')}>
        <g transform="rotate(-90 70 70)">
          {list.map((p, i) => {
            const len = (p.value / total) * c; const el = (
              <Tooltip key={p.label} title={`${p.label}: ${int(p.value)} (${pct(p.value, total)})`}>
                <circle cx="70" cy="70" r={r} fill="none" stroke={colorOf(p, i)} strokeWidth="20" strokeDasharray={`${len} ${c - len}`} strokeDashoffset={-off} />
              </Tooltip>); off += len; return el;
          })}
        </g>
        <text x="70" y="68" textAnchor="middle" className="dx-dn">{center ?? int(total)}</text>
        <text x="70" y="86" textAnchor="middle" className="dx-dl">total</text>
      </svg>
      <Legend parts={list} total={total} />
    </div>
  );
}
