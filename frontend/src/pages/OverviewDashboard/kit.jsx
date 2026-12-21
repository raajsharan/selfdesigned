// Building blocks shared by the three parts of the Overview Dashboard: count-up numbers, icon chips, headline cards, tiles, rings and the collapsible table card.
import { useEffect, useState } from 'react';
import { Card, Collapse, Tooltip, Typography } from 'antd';
import { CaretRightOutlined, InfoCircleOutlined } from '@ant-design/icons';
import { TONES, clampPct, int } from './helpers';

const reducedMotion = () => typeof window !== 'undefined' && !!window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Counts up from 0 to `target` with an ease-out curve (not at all for a user who asked for reduced motion). `decimals` keeps that many decimals while it runs. */
export function useCountUp(target, duration = 700, decimals = 0) {
  const to = Number(target) || 0;
  const [value, setValue] = useState(() => (reducedMotion() ? to : 0));
  useEffect(() => {
    if (reducedMotion()) { setValue(to); return undefined; }
    const scale = 10 ** decimals; const start = performance.now(); let raf = 0;
    const step = (ts) => {
      const p = Math.max(0, Math.min((ts - start) / duration, 1));   // the first frame can be stamped a few ms before `start`: never a negative step
      setValue(Math.round(to * scale * (1 - (1 - p) ** 3)) / scale);
      if (p < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [to, duration, decimals]);
  return value;
}

export function Chip({ icon, color, bg }) {
  return <span className="ov-chip" style={{ background: bg, color }} aria-hidden="true">{icon}</span>;
}

/** The title row of a card: a coloured icon chip, the title and a one-line explanation. */
export function CardTitle({ icon, color = '#1677ff', bg = 'rgba(22,119,255,0.12)', title, sub, help }) {
  return (
    <div className="ov-title">
      <Chip icon={icon} color={color} bg={bg} />
      <div>
        <h3>{title}{help && <Tooltip title={help}><span className="ov-help" tabIndex={0} aria-label="How this is worked out"><InfoCircleOutlined /></span></Tooltip>}</h3>
        {sub && <p>{sub}</p>}
      </div>
    </div>
  );
}

/** A headline card: label, big number, one line under it, and an icon. `text` shows a ready-made string (a percentage) instead of counting up `value`. */
export function Kpi({ label, value, text, suffix = '', sub, icon, delay = 0, tone, plain, decimals = 0, help }) {
  const animated = useCountUp(value, 700, decimals);
  const shown = text !== undefined ? text : `${decimals ? animated.toFixed(decimals).replace(/\.0+$/, '') : int(animated)}${suffix}`;
  return (
    <Card className="ov-card ov-lift" style={{ animationDelay: `${delay}ms`, height: '100%' }}>
      <div className="ov-kpi">
        <div style={{ minWidth: 0 }}>
          <div className="ov-kpi-l">{label}{help && <Tooltip title={help}><span className="ov-help" tabIndex={0} aria-label="How this is worked out"><InfoCircleOutlined /></span></Tooltip>}</div>
          <div className={`ov-kpi-v ${tone || ''}`}>{shown}</div>
          <div className="ov-kpi-s">{sub}</div>
        </div>
        <span className={`ov-kpi-i${plain ? ' plain' : ''}`} aria-hidden="true">{icon}</span>
      </div>
    </Card>
  );
}

/** A small tile: coloured icon, a number and its label. */
export function Tile({ icon, value, label, tone = 'blue', title }) {
  const t = TONES[tone] || TONES.blue; const n = useCountUp(Number.isFinite(value) ? value : 0);
  return (
    <Card size="small" className="ov-card ov-lift" styles={{ body: { padding: 10 } }}>
      <div className="ov-tile" title={title || label}>
        <span className="ov-tile-i" style={{ background: t.bg, '--tone-fg': t.fg, '--tone-dark': t.dark }} aria-hidden="true">{icon}</span>
        <div style={{ minWidth: 0 }}>
          <div className="ov-tile-v">{Number.isFinite(value) ? int(n) : '—'}</div>
          <div className="ov-tile-l">{label}</div>
        </div>
      </div>
    </Card>
  );
}

/** A coloured box with a number and a label (a status, a patching type). */
export function Box({ value, label, tone = 'gray' }) {
  const t = TONES[tone] || TONES.gray; const n = useCountUp(Number.isFinite(value) ? value : 0);
  return (
    <div className="ov-box ov-card" style={{ background: t.bg, '--tone-fg': t.fg, '--tone-dark': t.dark }}>
      <div className="ov-box-v">{int(n)}</div>
      <div className="ov-box-l">{label}</div>
    </div>
  );
}

/** A ring gauge, drawn in SVG so its colour is exactly the one asked for. `center` replaces the percentage in the middle. */
export function Ring({ percent, color = '#22c55e', size = 110, center, caption }) {
  const r = (size / 2) - 8; const c = 2 * Math.PI * r; const p = clampPct(percent);
  const shown = useCountUp(p, 700, 1);
  const half = size / 2;
  return (
    <div className="ov-ring" style={{ width: size, height: size }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={caption || `${p}%`}>
        <circle className="ov-ring-track" cx={half} cy={half} r={r} strokeWidth="10" fill="none" />
        <circle cx={half} cy={half} r={r} stroke={color} strokeWidth="10" fill="none" strokeDasharray={c} strokeDashoffset={c - (shown / 100) * c} strokeLinecap="round" />
      </svg>
      <div className="ov-ring-c"><b>{center !== undefined ? center : `${String(shown.toFixed(1)).replace(/\.0$/, '')}%`}</b>{caption && <span>{caption}</span>}</div>
    </div>
  );
}

/** Statistic card of the infrastructure view: a coloured icon beside the number. */
export function StatCard({ icon, color, bg, title, value, index = 0 }) {
  const n = useCountUp(value);
  return (
    <Card size="small" className="ov-card ov-lift" style={{ animationDelay: `${index * 70}ms` }}>
      <div className="ov-pair" style={{ gap: 12 }}>
        <span className="ov-chip" style={{ background: bg, color, width: 40, height: 40 }} aria-hidden="true">{icon}</span>
        <div>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>{title}</Typography.Text>
          <div style={{ fontSize: 22, fontWeight: 700, color, lineHeight: 1.3, fontVariantNumeric: 'tabular-nums' }}>{int(n)}</div>
        </div>
      </div>
    </Card>
  );
}

/** A row of stat cards that fills the width and wraps evenly (no lonely card on a line of its own). */
export function StatGrid({ children, min = 180, gap = 16, style }) {
  return <div style={{ display: 'grid', gridTemplateColumns: `repeat(auto-fit, minmax(${min}px, 1fr))`, gap, ...style }}>{children}</div>;
}

/** A small bar in proportion to count / max, beside a number in a table. */
export function MiniBar({ count, max, color, width = 80 }) {
  const w = max ? Math.max(4, Math.round((count / max) * 100)) : 0;
  return <div className="ov-minibar" style={{ width }} role="presentation"><div className="ov-minibar-fill" style={{ width: `${w}%`, background: color }} /></div>;
}

/** One stacked bar of named counts against one total (on / off / paused for a host). */
export function SplitBar({ segments, total, width = 100 }) {
  if (!total) return null;
  return (
    <div className="ov-split" style={{ width }} role="presentation">
      {segments.filter((s) => s.value > 0).map((s) => <div key={s.color} title={`${s.label}: ${int(s.value)}`} style={{ width: `${(s.value / total) * 100}%`, background: s.color }} />)}
    </div>
  );
}

/** A card with one panel that opens and closes (the host and OS tables of the infrastructure view). */
export function Expandable({ title, extra, defaultOpen = true, index = 0, style, children }) {
  return (
    <Collapse className="ov-card ov-collapse" style={{ animationDelay: `${index * 40}ms`, ...style }} defaultActiveKey={defaultOpen ? ['1'] : []}
      expandIcon={({ isActive }) => <CaretRightOutlined rotate={isActive ? 90 : 0} />}
      items={[{ key: '1', label: <Typography.Text strong>{title}</Typography.Text>, extra, children }]} />
  );
}

/** Icon + label + coloured dot rows of a donut's legend. */
export function Legend({ rows, color, value }) {
  return rows.map((r, i) => (
    <div key={r.key ?? r.name ?? r.location} className="ov-legend-row">
      <span><i style={{ background: color(i) }} /><Typography.Text style={{ fontSize: 12 }} ellipsis>{r.label ?? r.name ?? r.location}</Typography.Text></span>
      <b>{value(r)}</b>
    </div>
  ));
}

