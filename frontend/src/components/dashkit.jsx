// Small building blocks for the dashboards: a hero banner, KPI tiles, "worth a look" cards, bar lists, a stacked bar and a donut.
// Plain React + CSS / SVG (styles in styles.css under .dx-*), so they follow the light / dark theme and need no chart library.
import { Tooltip } from 'antd';

export const PALETTE = ['#876BCF', '#FF7347', '#9AA3B2', '#5B3FA8', '#C9B8F0', '#FFB199', '#4B5563', '#B7A3E6'];
export const COLORS = { lav: '#876BCF', tan: '#FF7347', gry: '#9AA3B2', pur: '#200B4E' };
export const int = (v) => (v === null || v === undefined || Number.isNaN(Number(v)) ? '-' : Number(v).toLocaleString('en-US'));
export const dec1 = (v) => (Number.isFinite(Number(v)) ? (Math.round(Number(v) * 10) / 10).toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : '-');
/** Share of `part` in `whole` as "12.3%" ("-" when there is no whole). */
export const pct = (part, whole) => (Number(whole) > 0 ? `${dec1((100 * Number(part)) / Number(whole))}%` : '-');

/** The banner. `big` (+ `bigLabel`) adds one large headline number, `ribbon` ([{ value, label }]) a row of smaller figures under the sentence. */
export function Hero({ title, logo, asof, children, big, bigLabel, ribbon }) {
  const hasBig = big !== undefined && big !== null;
  return (
    <header className={`dx-hero${hasBig ? ' has-big' : ''}`}>
      {logo ? <img className="dx-logo" src={logo} alt="" /> : null}
      <h1>{title}</h1>
      {hasBig ? <div className="dx-bigrow"><span className="dx-big">{big}</span>{bigLabel ? <span className="dx-bigl">{bigLabel}</span> : null}</div> : null}
      <p className="dx-sub">{children}</p>
      {ribbon && ribbon.length ? <div className="dx-rib">{ribbon.map((r) => <div key={r.label}><b>{r.value}</b>{r.label}</div>)}</div> : null}
      {asof ? <p className="dx-asof">{asof}</p> : null}
    </header>
  );
}

/** A heading with an optional one-line lede under it. */
export const Section = ({ title, lede, children }) => <><h2 className="dx-h2">{title}</h2>{lede ? <p className="dx-lede">{lede}</p> : null}{children}</>;

/** tone: '' | 'ok' (lavender edge) | 'warn' (orange edge) */
export function Kpi({ value, label, note, tone = '', onClick }) {
  return (
    <div className={`dx-kpi ${tone}${onClick ? ' link' : ''}`} onClick={onClick} role={onClick ? 'link' : undefined} tabIndex={onClick ? 0 : undefined}
      onKeyDown={onClick ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onClick(e); } } : undefined}>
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
export function BarList({ rows, value = 'n', label = 'name', limit, flag, color, share, onPick, unit = 'VMs', total, fmt = int, empty = 'Nothing to show yet.' }) {
  let list = (rows || []).filter((r) => Number(r[value]) > 0).sort((a, b) => Number(b[value]) - Number(a[value]));
  const all = total ?? list.reduce((s, r) => s + Number(r[value]), 0);
  if (limit) list = list.slice(0, limit);
  if (!list.length) return <div className="dx-empty">{empty}</div>;
  const max = Math.max(...list.map((r) => Number(r[value]))) || 1;
  return (
    <div className="dx-bars">
      {list.map((r) => (
        <Tooltip key={String(r[label])} title={`${r[label]}: ${fmt(r[value])} ${unit}${all ? ` (${pct(r[value], all)})` : ''}`} mouseEnterDelay={0.1}>
          <div className={`dx-br${onPick ? ' click' : ''}`} onClick={onPick ? () => onPick(r) : undefined}
            role={onPick ? 'button' : undefined} tabIndex={onPick ? 0 : undefined} onKeyDown={onPick ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onPick(r); } } : undefined}>
            <div className="dx-bl">{r[label]}</div>
            <div className="dx-bt"><div className="dx-bf" style={{ width: `${(100 * Number(r[value])) / max}%`, background: color ? color(r) : flag && flag(r) ? COLORS.tan : COLORS.lav }} /></div>
            <div className="dx-bv">{fmt(r[value])}{share && all ? <small>{pct(r[value], all)}</small> : null}</div>
          </div>
        </Tooltip>
      ))}
    </div>
  );
}

/**
 * Bars made of coloured pieces, one row each, sized against the longest row. rows: [{ label, segments: [{ label, value, color }] }].
 * `noun(total)` is the small word after the row total ("1 server", "3 servers").
 */
export function StackRows({ rows, noun = (n) => (n === 1 ? 'server' : 'servers'), empty = 'Nothing to show yet.' }) {
  const list = (rows || []).map((r) => ({ ...r, total: r.segments.reduce((s, x) => s + Number(x.value || 0), 0) }));
  const max = Math.max(0, ...list.map((r) => r.total));
  if (!max) return <div className="dx-empty">{empty}</div>;
  return (
    <div className="dx-bars">
      {list.map((r) => (
        <Tooltip key={r.label} title={`${r.label}: ${r.segments.map((s) => `${int(s.value)} ${s.label}`).join(', ')}`} mouseEnterDelay={0.1}>
          <div className="dx-br">
            <div className="dx-bl">{r.label}</div>
            <div className="dx-bt stk">{r.segments.filter((s) => Number(s.value) > 0).map((s) => <div key={s.label} className="dx-bf" style={{ width: `${(100 * Number(s.value)) / max}%`, background: s.color }} />)}</div>
            <div className="dx-bv">{int(r.total)}<small>{noun(r.total)}</small></div>
          </div>
        </Tooltip>
      ))}
    </div>
  );
}

/** A colour key under a chart: items [{ label, color }]. */
export const Key = ({ items }) => <div className="dx-leg dx-key">{items.map((i) => <span key={i.label}><i className="dx-dot sq" style={{ background: i.color }} />{i.label}</span>)}</div>;

/** The bucket the backend adds for everything past the top few ("Everything else") is always neutral, so it never repeats a real slice's colour. */
const colorOf = (p, i) => p.color || (p.label === 'Everything else' ? '#C7CCD6' : PALETTE[i % PALETTE.length]);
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

/**
 * A thin ring that answers one question: the share that matters (`big`, e.g. "42.5%") in the middle with `small` under it, and a row per part below
 * with its count, zero ones too. parts: [{ label, value, color }].
 */
export function Ring({ parts, big, small, unit = 'VMs', size = 150, empty = 'Nothing to show yet.' }) {
  const list = (parts || []).filter((p) => Number(p.value) > 0);
  const total = list.reduce((s, p) => s + Number(p.value), 0);
  if (!total) return <div className="dx-empty">{empty}</div>;
  const r = 64; const c = 2 * Math.PI * r; const gap = list.length > 1 ? 2 : 0; let off = 0;
  return (
    <div className="dx-ring">
      <svg className="dx-ringsvg" viewBox="0 0 150 150" width={size} height={size} role="img" aria-label={(parts || []).map((p) => `${p.label} ${p.value}`).join(', ')}>
        <circle cx="75" cy="75" r={r} fill="none" stroke="rgba(128,128,128,.16)" strokeWidth="18" />
        <g transform="rotate(-90 75 75)">
          {list.map((p) => {
            // a slice is never thinner than about 3px, so a handful of snapshots among thousands of VMs still shows; it is centred on its true arc
            const len = (Number(p.value) / total) * c; const draw = Math.max(3, len - gap); const start = off + (len - draw) / 2;
            const el = (
              <Tooltip key={p.label} title={`${p.label}: ${int(p.value)} ${unit} (${pct(p.value, total)})`}>
                <circle cx="75" cy="75" r={r} fill="none" stroke={p.color} strokeWidth="18" strokeDasharray={`${draw} ${c - draw}`} strokeDashoffset={-start} />
              </Tooltip>); off += len; return el;
          })}
        </g>
        <text x="75" y="79" textAnchor="middle" className="dx-rbig">{big}</text>
        {small ? <text x="75" y="97" textAnchor="middle" className="dx-rsm">{small}</text> : null}
      </svg>
      <div className="dx-lg">{(parts || []).map((p) => <div key={p.label}><i className="dx-sw" style={{ background: p.color }} /><span>{p.label}</span><b>{int(p.value)}</b></div>)}</div>
    </div>
  );
}
export const Rings = ({ children }) => <section className="dx-rings">{children}</section>;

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
