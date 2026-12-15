// Charts for the Report Builder: a bar chart, a line chart and a pie / doughnut, drawn as plain SVG (no chart library) in the dashboards' palette.
// Styles live in styles.css under .ch-*, so they follow the light / dark theme through the CSS variables.
//
//   <BarChart  categories={['Windows','Linux']} series={[{ name: 'Active', values: [10, 4] }]} stacked horizontal format yTitle xTitle height ariaLabel />
//   <LineChart categories={['Jan 2025', ...]}   series={[{ name, values: [n | null, ...] }]} format yTitle xTitle height ariaLabel />   (null = a gap)
//   <PieChart  slices={[{ label, value, color? }]} doughnut centerLabel centerValue showPercent format height ariaLabel />
//
// `xTitle` always names the CATEGORY axis (what the data is grouped by) and `yTitle` the VALUE axis (the measure), whichever way the bars point,
// so a caller does not need to know whether the bar chart turned horizontal by itself (it does when there are more than 8 categories or a label
// is longer than 14 characters, unless `horizontal` is passed explicitly).
import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { PALETTE, dec1 } from './dashkit';

const GRAY = '#9AA3B2';
const OTHER = 'Everything else';
const FS = 11; // font size of the axis text
const CW = 0.58; // average glyph width in em, for a quick label-width estimate (SVG cannot wrap or measure text on its own)

/**
 * Default number format: thousands separators, at most 2 decimals. The caller passes its own `format` for units, abbreviations, durations...
 * The axes call this one with the decimals the tick step needs as a second argument `{ digits }` (0.005 steps need 3), so no tick is rounded into
 * another one. A caller's own `format` is only ever called with the value.
 */
export const defaultFormat = (n, opt) => {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '-';
  const v = Number(n);
  if (opt && typeof opt === 'object' && Number.isFinite(opt.digits)) return v.toLocaleString('en-US', { maximumFractionDigits: clamp(Math.ceil(opt.digits), 0, 20) });
  return v !== 0 && Math.abs(v) < 0.01 ? v.toLocaleString('en-US', { maximumSignificantDigits: 2 }) : v.toLocaleString('en-US', { maximumFractionDigits: 2 });
};

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const label = (v) => (v === null || v === undefined || v === '' ? '(blank)' : String(v));
const num = (v) => { if (v === null || v === undefined || v === '') return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
// Width of one code point in em: CJK, Hangul and full-width forms are 1 em, emoji and pictographs a little more (1.4, as Segoe UI Emoji measures 1.37),
// combining marks, joiners and variation selectors 0, anything else the average CW.
const WIDE = [[0x1100, 0x115F], [0x2E80, 0x303E], [0x3041, 0x33FF], [0x3400, 0x4DBF], [0x4E00, 0xA4CF], [0xA960, 0xA97F], [0xAC00, 0xD7FF], [0xF900, 0xFAFF], [0xFE10, 0xFE19], [0xFE30, 0xFE6F], [0xFF00, 0xFF60], [0xFFE0, 0xFFE6], [0x1B000, 0x1B2FF], [0x20000, 0x3FFFD]];
const PICTO = [[0x2600, 0x27BF], [0x2B00, 0x2BFF], [0x1F000, 0x1FAFF]];
const inRanges = (cp, ranges) => ranges.some((r) => cp >= r[0] && cp <= r[1]);
const glyphEm = (cp) => {
  if (cp < 0x300) return CW;
  if (cp <= 0x36F || (cp >= 0x200B && cp <= 0x200F) || cp === 0x2060 || (cp >= 0xFE00 && cp <= 0xFE0F) || (cp >= 0x1F3FB && cp <= 0x1F3FF)) return 0;
  if (cp < 0x1100) return CW;
  return inRanges(cp, WIDE) ? 1 : inRanges(cp, PICTO) ? 1.4 : CW;
};
const emW = (s) => { let em = 0; for (const ch of String(s)) em += glyphEm(ch.codePointAt(0)); return em; };
const textW = (s, fs = FS) => emW(s) * fs;
/** Cut a label to the width of `chars` average characters (a wide glyph counts for its real width), with an ellipsis; it never splits a surrogate pair and keeps at least one glyph. */
const trunc = (s, chars) => {
  const cap = chars * CW + 1e-9;
  if (emW(s) <= cap) return s;
  let out = ''; let em = 0;
  for (const ch of s) { const w = glyphEm(ch.codePointAt(0)); if (out && em + w + CW > cap) break; out += ch; em += w; }
  return `${out}…`;
};
const pctText = (v, total) => { if (!(total > 0)) return ''; const p = (100 * v) / total; return p > 0 && p < 0.1 ? '<0.1%' : `${dec1(p)}%`; };
const maxOf = (arr, fallback = 0) => (arr.length ? Math.max(...arr) : fallback);

/* ---------- colours ---------- */

const hsl2hex = (h, s, l) => {
  const c = (1 - Math.abs(2 * l - 1)) * s; const x = c * (1 - Math.abs(((h / 60) % 2) - 1)); const m = l - c / 2;
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return `#${[r, g, b].map((v) => Math.round((v + m) * 255).toString(16).padStart(2, '0')).join('')}`.toUpperCase();
};
// The dashboards' palette without its grey: that grey is reserved for "Everything else", so a real series never looks like the leftover bucket.
const BASE = PALETTE.filter((c) => c.toUpperCase() !== GRAY);
const GOLDEN = 137.50776405; // degrees: stepping the hue by this never lands near an earlier hue, so neighbours and near neighbours stay apart
const LEVELS = [0.45, 0.6, 0.74, 0.35]; // fixed lightness levels, used in turn (all stay readable on the light and the dark surface)
/** k-th colour: the palette in order, then golden-angle hues at four fixed lightness levels in turn (the first ~60 colours are all distinguishable). */
function paletteColor(k) {
  if (k < BASE.length) return BASE[k];
  const j = k - BASE.length;
  return hsl2hex((120 + j * GOLDEN) % 360, 0.7, LEVELS[j % LEVELS.length]);
}
/** One colour per item: its own `color`, the neutral grey for "Everything else", otherwise the next palette colour. */
function assignColors(items, nameOf) {
  let k = 0;
  return items.map((it) => (nameOf(it) === OTHER ? GRAY : it.color || paletteColor(k++)));
}

/* ---------- scales ---------- */

function niceNum(x, round) {
  const exp = Math.floor(Math.log10(x)); const f = x / 10 ** exp;
  const nf = round ? (f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10) : (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10);
  return nf * 10 ** exp;
}
/** Axis ticks on 1-2-5 steps that cover [min, max]; `integer` keeps the step a whole number (counts never get a 0.2 gridline). */
function niceScale(min, max, maxTicks, integer) {
  let lo = min; let hi = max;
  if (!(hi > lo)) { if (lo === 0) hi = 1; else { hi = lo + Math.abs(lo) * 0.1; lo -= Math.abs(lo) * 0.1; } }
  const range = niceNum(hi - lo, false);
  let step = niceNum(range / Math.max(1, maxTicks - 1), true);
  if (integer && step < 1) step = 1;
  const nlo = Math.floor(lo / step + 1e-9) * step; const nhi = Math.ceil(hi / step - 1e-9) * step;
  const ticks = [];
  for (let i = 0; i < 60; i++) { const t = Number((nlo + i * step).toPrecision(12)); ticks.push(t); if (t >= nhi - step * 1e-6) break; }
  return { lo: ticks[0], hi: ticks[ticks.length - 1], ticks, step };
}
/** The tick labels: every tick through `format`, with the decimals the step needs (0.005 steps need 3) so no tick is rounded into its neighbour. */
const tickTexts = (sc, format) => {
  const digits = sc.step > 0 ? Math.max(0, Math.ceil(-Math.log10(sc.step) - 1e-9)) : 0;
  return sc.ticks.map((t) => (format === defaultFormat ? format(t, { digits }) : format(t))); // a caller's own format is only ever called with the value
};

/**
 * How the category labels sit under a horizontal axis: straight when each fits its slot, else rotated 45 degrees or every other / third label,
 * whichever hides fewer. `labels` are already cut to a sensible length (the full text goes into a <title>).
 */
function xLabelPlan(cats, slot) {
  const flat = cats.map((c) => trunc(c, 24)); const flatW = maxOf(flat.map((l) => textW(l)));
  const stepFlat = Math.max(1, Math.ceil((flatW + 8) / slot));
  if (stepFlat === 1) return { rot: false, step: 1, labels: flat, extent: 16 };
  const turned = cats.map((c) => trunc(c, 16)); const turnedW = maxOf(turned.map((l) => textW(l)));
  const stepTurned = Math.max(1, Math.ceil(13 / slot));
  if (stepTurned < stepFlat) return { rot: true, step: stepTurned, labels: turned, extent: Math.min(Math.round(0.72 * turnedW) + 12, 96) };
  return { rot: false, step: stepFlat, labels: flat, extent: 16 };
}

/* ---------- shared plumbing ---------- */

/** The measured width of an element (ResizeObserver), 640 until it is known (or while it is hidden). */
function useWidth(ref) {
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current; if (!el) return undefined;
    const read = () => { const nw = Math.round(el.getBoundingClientRect().width); setW((p) => (p === nw ? p : nw)); };
    read();
    if (typeof ResizeObserver === 'undefined') { window.addEventListener('resize', read); return () => window.removeEventListener('resize', read); }
    const ro = new ResizeObserver(read); ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return w > 0 ? Math.max(w, 160) : 640;
}

/** The hover / focus tooltip. It is its own component so moving the pointer re-renders only this box, not the whole chart. */
const Tip = forwardRef(function Tip({ boxRef }, ref) {
  const [t, setT] = useState(null); const el = useRef(null);
  useImperativeHandle(ref, () => ({ show: setT, move: (p) => setT((o) => (o ? { ...o, ...p } : o)), hide: () => setT(null) }), []);
  useLayoutEffect(() => {
    if (!t || !el.current || !boxRef.current) return;
    const bw = boxRef.current.clientWidth; const w = el.current.offsetWidth; const h = el.current.offsetHeight;
    el.current.style.left = `${Math.round(Math.max(4, Math.min(t.x - w / 2, bw - w - 4)))}px`;
    el.current.style.top = `${Math.round(t.y - h - 12 < 0 ? t.y + 18 : t.y - h - 12)}px`;
  });
  if (!t) return null;
  return (
    <div ref={el} className="ch-tip" role="tooltip">
      {t.title ? <div className="ch-tip-t">{t.title}</div> : null}
      {t.rows.map((r, k) => (
        <div key={k} className={`ch-tip-r${r.em ? ' em' : ''}`}>
          <i className="ch-sw" style={{ background: r.color }} /><span className="ch-tip-k" title={r.k}>{r.k}</span><b>{r.v}</b>{r.p ? <span className="ch-tip-p">{r.p}</span> : null}
        </div>
      ))}
      {t.foot ? <div className="ch-tip-f"><span>{t.foot[0]}</span><b>{t.foot[1]}</b></div> : null}
    </div>
  );
});

function useChart() {
  const rootRef = useRef(null); const tipRef = useRef(null);
  const tip = useMemo(() => ({
    root: () => rootRef.current,
    pt: (e) => { const b = rootRef.current.getBoundingClientRect(); return { x: e.clientX - b.left, y: e.clientY - b.top }; },
    anchor: (el) => { const b = rootRef.current.getBoundingClientRect(); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2 - b.left, y: r.top - b.top }; },
    show: (t) => { if (tipRef.current) tipRef.current.show(t); },
    move: (p) => { if (tipRef.current) tipRef.current.move(p); },
    hide: () => { if (tipRef.current) tipRef.current.hide(); },
  }), []);
  const [act, setAct] = useState(0); // roving tabindex: the index of the one focusable item that is a Tab stop
  return { rootRef, tipRef, tip, act, setAct };
}

/** Arrow keys / Home / End move between the focusable bars, points or slices (they are not Tab stops themselves, see `rove`); Escape closes the tooltip. */
function navKey(e, tip) {
  const k = e.key;
  if (k === 'Escape') { tip.hide(); return; }
  const dir = k === 'ArrowRight' || k === 'ArrowDown' ? 1 : k === 'ArrowLeft' || k === 'ArrowUp' ? -1 : k === 'Home' ? 'first' : k === 'End' ? 'last' : 0;
  if (!dir) return;
  const items = Array.from(tip.root().querySelectorAll('[data-ch-item]'));
  const at = items.indexOf(e.currentTarget);
  const next = dir === 'first' ? 0 : dir === 'last' ? items.length - 1 : clamp(at + dir, 0, items.length - 1);
  e.preventDefault(); if (items[next]) items[next].focus();
}

/**
 * Pointer + keyboard behaviour of one bar / column / slice. `build()` returns the tooltip content, `setHot(on)` marks it, `rove` is left out for
 * the transparent hover areas (they only follow the mouse). A touch tap keeps the tooltip until the item loses focus.
 * `rove` = { tab, set } makes the item part of the chart's roving tabindex: only the active item has `tab` 0 (the chart is a single Tab stop, Tab then
 * leaves it), the others -1 and are reached with the arrow keys / Home / End; focusing an item makes it the active one (`set`).
 */
function itemProps(tip, build, setHot, rove) {
  const p = {
    onPointerEnter: (e) => { setHot(true); tip.show({ ...build(), ...tip.pt(e) }); },
    onPointerMove: (e) => tip.move(tip.pt(e)),
    onPointerLeave: (e) => { if (rove && e.pointerType === 'touch') return; setHot(false); tip.hide(); },
  };
  if (!rove) return p;
  return {
    ...p, tabIndex: rove.tab, 'data-ch-item': '',
    onFocus: (e) => { rove.set(); setHot(true); tip.show({ ...build(), ...tip.anchor(e.currentTarget) }); },
    onBlur: () => { setHot(false); tip.hide(); },
    onKeyDown: (e) => navKey(e, tip),
  };
}

const Empty = ({ children = 'No data' }) => <div className="ch-empty">{children}</div>;

function Legend({ items, onHot }) {
  return (
    <div className="ch-legend">
      {items.map((it, k) => (
        <span key={k} className="ch-lg" onPointerEnter={() => onHot(k)} onPointerLeave={() => onHot(null)}>
          <i className="ch-sw" style={{ background: it.color }} /><span className="ch-lg-n" title={it.name}>{it.name}</span>
        </span>
      ))}
    </div>
  );
}

function normSeries(series, n) {
  return (series || []).map((s, k) => ({
    name: s && s.name === undefined ? (series.length > 1 ? `Series ${k + 1}` : 'Value') : label(s && s.name),
    color: s && s.color,
    values: Array.from({ length: n }, (_, i) => num(s && s.values ? s.values[i] : null)),
  }));
}

/**
 * Every value of one category as tooltip rows (the hovered series in bold), with a total + shares when the bars are stacked.
 * Shares only make sense when every value is 0 or more; a category that mixes in negative values shows no shares and its sum as "Net".
 */
function categoryTip(ser, colors, i, s, format, stacked, title) {
  const rows = ser.map((sr, k) => ({ color: colors[k], name: sr.name, v: sr.values[i], em: k === s })).filter((r) => r.v !== null);
  const total = rows.reduce((a, r) => a + r.v, 0);
  const shares = rows.every((r) => r.v >= 0);
  return {
    title,
    rows: rows.map((r) => ({ color: r.color, k: r.name, v: format(r.v), p: stacked && shares && total > 0 ? pctText(r.v, total) : '', em: r.em })),
    foot: stacked && rows.length > 1 ? [shares ? 'Total' : 'Net', format(total)] : null,
  };
}

/* ---------- bar chart ---------- */

/**
 * How the S bars of one category (grouped bars) share its `slot` px: the room for the whole group, the gap between the bars and the width of each.
 * The group never grows past the slot: when there is little room the gap goes first (2, 1, 0 px), then the bars simply get thinner.
 */
function splitGroup(slot, S, cap) {
  let room = Math.min(slot * 0.74, cap);
  if (room / S < 1) room = Math.max(room, Math.min(S, slot * 0.9)); // very narrow: up to 90% of the slot, so each bar keeps about 1 px
  const gap = room / S > 8 ? 2 : (room - (S - 1)) / S >= 1 ? 1 : 0;
  return { room, gap, bar: (room - gap * (S - 1)) / S };
}

function layoutBars({ cats, ser, W, height, horiz, stacked, format, xTitle, yTitle }) {
  const n = cats.length; const S = ser.length;
  let lo = 0; let hi = 0;
  if (stacked) {
    for (let i = 0; i < n; i++) {
      let p = 0; let q = 0;
      ser.forEach((s) => { const v = s.values[i]; if (v > 0) p += v; else if (v < 0) q += v; });
      hi = Math.max(hi, p); lo = Math.min(lo, q);
    }
  } else ser.forEach((s) => s.values.forEach((v) => { if (v !== null) { hi = Math.max(hi, v); lo = Math.min(lo, v); } }));
  const allInt = ser.every((s) => s.values.every((v) => v === null || Number.isInteger(v)));
  const single = S === 1 || stacked;
  const wantVals = !stacked && S === 1; // the value written at the end of each bar, when it fits
  const valText = wantVals ? ser[0].values.map((v) => (v === null ? '' : format(v))) : [];
  const vw = wantVals ? Math.ceil(maxOf(valText.map((t) => textW(t)))) : 0;
  const out = { horiz, n, S, allZero: lo === 0 && hi === 0 };

  if (!horiz) {
    const top = 16;
    const sc = niceScale(lo, hi, clamp(Math.floor(Math.max(80, height - top - 56) / 44) + 1, 2, 8), allInt);
    const tickText = tickTexts(sc, format);
    let left = Math.ceil(maxOf(tickText.map((t) => textW(t)))) + 12 + (yTitle ? 18 : 0);
    const right = 14;
    let plotW = Math.max(60, W - left - right); let slot = plotW / n;
    const plan = xLabelPlan(cats, slot);
    if (plan.rot) { // the first rotated label hangs to the left of its slot
      const need = Math.ceil(0.72 * maxOf(plan.labels.map((l) => textW(l))) - slot / 2 + 6);
      if (need > left) { left = need; plotW = Math.max(60, W - left - right); slot = plotW / n; }
    }
    const showVals = wantVals && n <= 40 && slot >= vw + 6;
    const negPad = showVals && lo < 0 ? 14 : 0; // room for the value written under a negative bar
    const bottom = plan.extent + 10 + (xTitle ? 18 : 0) + negPad;
    const plotH = Math.max(80, height - top - bottom);
    const y = (v) => top + (plotH * (sc.hi - v)) / (sc.hi - sc.lo);
    const one = Math.min(slot * 0.74, 64);
    const { room: groupW, gap, bar: barW } = single ? { room: one, gap: 0, bar: one } : splitGroup(slot, S, S * 40 + (S - 1) * 2);
    const items = [];
    for (let i = 0; i < n; i++) {
      let pos = 0; let neg = 0;
      for (let s = 0; s < S; s++) {
        const v = ser[s].values[i]; if (v === null) continue;
        let a = 0; let b = v;
        if (stacked) { if (v >= 0) { a = pos; pos += v; b = pos; } else { a = neg; neg += v; b = neg; } }
        const ya = y(a); const yb = y(b);
        let h = Math.abs(ya - yb); let yy = Math.min(ya, yb);
        if (v !== 0 && h < 1.5) { yy = v > 0 ? ya - 1.5 : ya; h = 1.5; }
        items.push({ i, s, v, x: left + slot * i + (slot - groupW) / 2 + (stacked ? 0 : s * (barW + gap)), y: yy, w: barW, h, tx: left + slot * i + slot / 2, ty: v >= 0 ? yy - 4 : yy + h + 11 });
      }
    }
    Object.assign(out, { H: top + plotH + bottom, top, left, plotW, plotH, slot, sc, tickText, plan, negPad, items, showVals, valText, pos0: y(0), tickPos: sc.ticks.map(y), bottom });
    return out;
  }

  // horizontal bars: the labels in a column on the left, the value axis under the bars; the chart grows with the number of bars
  const maxChars = Math.max(5, Math.floor(Math.min(W * 0.4, 220) / (FS * CW)));
  const labels = cats.map((c) => trunc(c, maxChars));
  const left = Math.ceil(maxOf(labels.map((l) => textW(l)))) + 12 + (xTitle ? 18 : 0);
  const top = 8; const bottom = 32 + (yTitle ? 18 : 0);
  const bandBase = single ? 26 : S * 13 + 10;
  const plotH = Math.max(height - top - bottom, Math.min(n * bandBase, 1600));
  const band = plotH / n;
  const showVals = wantVals && n <= 80 && band >= 13;
  const padR = showVals && hi > 0 ? vw + 8 : 0; const padL = showVals && lo < 0 ? vw + 8 : 0;
  let sc = null; let tickText = []; const plotL0 = left + padL;
  const estW = Math.max(60, W - plotL0 - 14 - padR);
  for (let nt = clamp(Math.floor(estW / 64) + 1, 2, 9); nt >= 2; nt--) {
    sc = niceScale(lo, hi, nt, allInt); tickText = tickTexts(sc, format);
    if (sc.ticks.length < 2 || estW / (sc.ticks.length - 1) >= maxOf(tickText.map((t) => textW(t))) + 14) break;
  }
  const right = Math.max(14, Math.ceil(textW(tickText[tickText.length - 1]) / 2) + 2);
  const plotL = Math.max(plotL0, Math.ceil(textW(tickText[0]) / 2) + 2);
  const plotW = Math.max(60, W - plotL - right - padR);
  const x = (v) => plotL + (plotW * (v - sc.lo)) / (sc.hi - sc.lo);
  const oneT = Math.min(band * 0.74, 28);
  const { room: groupT, gap, bar: barT } = single ? { room: oneT, gap: 0, bar: oneT } : splitGroup(band, S, S * 18 + (S - 1) * 2);
  const items = [];
  for (let i = 0; i < n; i++) {
    let pos = 0; let neg = 0;
    for (let s = 0; s < S; s++) {
      const v = ser[s].values[i]; if (v === null) continue;
      let a = 0; let b = v;
      if (stacked) { if (v >= 0) { a = pos; pos += v; b = pos; } else { a = neg; neg += v; b = neg; } }
      const xa = x(a); const xb = x(b);
      let w = Math.abs(xa - xb); let xx = Math.min(xa, xb);
      if (v !== 0 && w < 1.5) { xx = v > 0 ? xa : xa - 1.5; w = 1.5; }
      const yy = top + band * i + (band - groupT) / 2 + (stacked ? 0 : s * (barT + gap));
      items.push({ i, s, v, x: xx, y: yy, w, h: barT, tx: v >= 0 ? xx + w + 5 : xx - 5, ty: yy + barT / 2 + 4 });
    }
  }
  Object.assign(out, { H: top + plotH + bottom, top, left, plotL, plotW, plotH, band, sc, tickText, labels, items, showVals, valText, pos0: x(0), tickPos: sc.ticks.map(x), bottom, step: Math.max(1, Math.ceil(14 / band)) });
  return out;
}

export function BarChart({ categories = [], series = [], stacked = false, horizontal, format = defaultFormat, yTitle, xTitle, height = 320, ariaLabel }) {
  const { rootRef, tipRef, tip, act, setAct } = useChart();
  const W = useWidth(rootRef);
  const [hot, setHot] = useState(null); // { i: category | null, s: series | null }
  const cats = useMemo(() => (categories || []).map(label), [categories]);
  const ser = useMemo(() => normSeries(series, cats.length), [series, cats.length]);
  const colors = useMemo(() => assignColors(ser, (s) => s.name), [ser]);
  const n = cats.length;
  useEffect(() => { setHot(null); setAct(0); tip.hide(); }, [cats, ser, tip, setAct]); // new data: nothing is under the pointer any more, the Tab stop is the first bar
  const hasData = n > 0 && ser.length > 0 && ser.some((s) => s.values.some((v) => v !== null));
  const horiz = horizontal === undefined || horizontal === null || horizontal === 'auto' ? n > 8 || cats.some((c) => emW(c) > 14 * CW + 1e-9) : !!horizontal;
  const stk = !!stacked && ser.length > 1;
  const L = useMemo(() => (hasData ? layoutBars({ cats, ser, W, height, horiz, stacked: stk, format, xTitle, yTitle }) : null), [hasData, cats, ser, W, height, horiz, stk, format, xTitle, yTitle]);
  const label0 = ariaLabel || `Bar chart: ${n} ${n === 1 ? 'category' : 'categories'}, ${ser.length} series`;
  if (!L) return <div ref={rootRef} className="ch" role="img" aria-label={label0}><Empty /><Tip ref={tipRef} boxRef={rootRef} /></div>;

  const dim = (it) => hot && !((hot.i == null || hot.i === it.i) && (hot.s == null || hot.s === it.s));
  const catTip = (i, s) => categoryTip(ser, colors, i, s, format, stk, cats[i]);
  const bandPos = (i) => (L.horiz ? L.top + L.band * i : L.left + L.slot * i); const bandLen = L.horiz ? L.band : L.slot;
  const hitProps = (i) => itemProps(tip, () => catTip(i, null), (on) => setHot(on ? { i, s: null } : null));
  const shown = L.items.filter((it) => it.h !== 0 && it.w !== 0); // the bars that are drawn (and focusable)
  const actIx = Math.min(act, shown.length - 1); // the one that is a Tab stop

  return (
    <div ref={rootRef} className="ch" role="img" aria-label={label0}>
      <svg className="ch-svg" width={W} height={L.H} viewBox={`0 0 ${W} ${L.H}`} style={{ width: '100%', height: 'auto' }}>
        {/* gridlines and the value-axis labels */}
        {L.sc.ticks.map((t, k) => (L.horiz
          ? <g key={k}><line className="ch-grid" x1={L.tickPos[k]} x2={L.tickPos[k]} y1={L.top} y2={L.top + L.plotH} /><text className="ch-tick" x={L.tickPos[k]} y={L.top + L.plotH + 16} textAnchor="middle">{L.tickText[k]}</text></g>
          : <g key={k}><line className="ch-grid" x1={L.left} x2={L.left + L.plotW} y1={L.tickPos[k]} y2={L.tickPos[k]} /><text className="ch-tick" x={L.left - 8} y={L.tickPos[k] + 4} textAnchor="end">{L.tickText[k]}</text></g>))}
        {/* the hover areas: a whole category, so thin and zero-height bars are easy to point at */}
        {cats.map((c, i) => (L.horiz
          ? <rect key={i} className="ch-hit" x={L.plotL} y={bandPos(i)} width={L.plotW} height={bandLen} {...hitProps(i)} />
          : <rect key={i} className="ch-hit" x={bandPos(i)} y={L.top} width={bandLen} height={L.plotH} {...hitProps(i)} />))}
        {L.sc.lo < 0 && (L.horiz ? <line className="ch-zero" x1={L.pos0} x2={L.pos0} y1={L.top} y2={L.top + L.plotH} /> : <line className="ch-zero" x1={L.left} x2={L.left + L.plotW} y1={L.pos0} y2={L.pos0} />)}
        {shown.map((it, ix) => (
          <rect key={`${it.i}-${it.s}`} className={`ch-bar${dim(it) ? ' ch-dim' : ''}`} x={it.x} y={it.y} width={it.w} height={it.h} rx={stk ? 0 : 2} fill={colors[it.s]}
            aria-label={`${cats[it.i]}, ${ser[it.s].name}: ${format(it.v)}`}
            {...itemProps(tip, () => catTip(it.i, it.s), (on) => setHot(on ? { i: it.i, s: it.s } : null), { tab: ix === actIx ? 0 : -1, set: () => setAct(ix) })} />
        ))}
        {L.showVals && L.items.map((it) => <text key={`v${it.i}`} className="ch-val" x={it.tx} y={it.ty} textAnchor={L.horiz ? (it.v >= 0 ? 'start' : 'end') : 'middle'}>{L.valText[it.i]}</text>)}
        {/* category labels */}
        {L.horiz
          ? cats.map((c, i) => (i % L.step ? null : (
            <text key={i} className="ch-tick" x={L.left - 8} y={L.top + L.band * i + L.band / 2 + 4} textAnchor="end">{L.labels[i]}{L.labels[i] !== c ? <title>{c}</title> : null}</text>)))
          : cats.map((c, i) => {
            if (i % L.plan.step) return null;
            const cx = L.left + L.slot * i + L.slot / 2; const cy = L.top + L.plotH + L.negPad + (L.plan.rot ? 12 : 16);
            return <text key={i} className="ch-tick" x={cx} y={cy} textAnchor={L.plan.rot ? 'end' : 'middle'} transform={L.plan.rot ? `rotate(-45 ${cx} ${cy})` : undefined}>{L.plan.labels[i]}{L.plan.labels[i] !== c ? <title>{c}</title> : null}</text>;
          })}
        {/* axis titles: x = what the bars are grouped by, y = the measure */}
        {L.horiz ? (
          <>
            {xTitle ? <text className="ch-title" transform={`rotate(-90 12 ${L.top + L.plotH / 2})`} x="12" y={L.top + L.plotH / 2} textAnchor="middle">{xTitle}</text> : null}
            {yTitle ? <text className="ch-title" x={L.plotL + L.plotW / 2} y={L.H - 6} textAnchor="middle">{yTitle}</text> : null}
          </>
        ) : (
          <>
            {yTitle ? <text className="ch-title" transform={`rotate(-90 12 ${L.top + L.plotH / 2})`} x="12" y={L.top + L.plotH / 2} textAnchor="middle">{yTitle}</text> : null}
            {xTitle ? <text className="ch-title" x={L.left + L.plotW / 2} y={L.H - 6} textAnchor="middle">{xTitle}</text> : null}
          </>
        )}
      </svg>
      {L.allZero ? <div className="ch-note">Every value is 0.</div> : null}
      {ser.length > 1 ? <Legend items={ser.map((s, k) => ({ name: s.name, color: colors[k] }))} onHot={(k) => setHot(k === null ? null : { i: null, s: k })} /> : null}
      <Tip ref={tipRef} boxRef={rootRef} />
    </div>
  );
}

/* ---------- line chart ---------- */

export function LineChart({ categories = [], series = [], format = defaultFormat, yTitle, xTitle, height = 320, ariaLabel }) {
  const { rootRef, tipRef, tip, act, setAct } = useChart();
  const W = useWidth(rootRef);
  const [hot, setHot] = useState(null); // { i: category | null, s: series | null }
  const cats = useMemo(() => (categories || []).map(label), [categories]);
  const ser = useMemo(() => normSeries(series, cats.length), [series, cats.length]);
  const colors = useMemo(() => assignColors(ser, (s) => s.name), [ser]);
  const n = cats.length;
  useEffect(() => { setHot(null); setAct(0); tip.hide(); }, [cats, ser, tip, setAct]);
  const hasData = n > 0 && ser.length > 0 && ser.some((s) => s.values.some((v) => v !== null));
  const L = useMemo(() => {
    if (!hasData) return null;
    const vals = ser.flatMap((s) => s.values.filter((v) => v !== null));
    let a = Math.min(...vals); let b = Math.max(...vals);
    // the line starts at zero unless all the points sit close together far from it (then zero would only flatten them)
    if (a >= 0 && (a === b || b - a >= 0.3 * b)) a = 0; else if (b <= 0 && (a === b || b - a >= -0.3 * a)) b = 0;
    const allInt = vals.every((v) => Number.isInteger(v));
    const top = 14;
    const sc = niceScale(a, b, clamp(Math.floor(Math.max(80, height - top - 56) / 44) + 1, 2, 8), allInt);
    const tickText = tickTexts(sc, format);
    let left = Math.ceil(maxOf(tickText.map((t) => textW(t)))) + 12 + (yTitle ? 18 : 0); const right = 16;
    let plotW = Math.max(60, W - left - right); let slot = plotW / n;
    const plan = xLabelPlan(cats, slot);
    if (plan.rot) { const need = Math.ceil(0.72 * maxOf(plan.labels.map((l) => textW(l))) - slot / 2 + 6); if (need > left) { left = need; plotW = Math.max(60, W - left - right); slot = plotW / n; } }
    const bottom = plan.extent + 10 + (xTitle ? 18 : 0);
    const plotH = Math.max(80, height - top - bottom);
    const y = (v) => top + (plotH * (sc.hi - v)) / (sc.hi - sc.lo);
    const x = (i) => left + slot * i + slot / 2;
    // one path per run of consecutive values: a null is a real gap, never a line down to zero
    const paths = ser.map((s) => {
      let d = ''; let open = false;
      s.values.forEach((v, i) => { if (v === null) { open = false; return; } d += `${open ? 'L' : 'M'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`; open = true; });
      return d;
    });
    const isolated = ser.map((s) => s.values.map((v, i) => v !== null && (i === 0 || s.values[i - 1] === null) && (i === n - 1 || s.values[i + 1] === null)));
    return { H: top + plotH + bottom, top, left, plotW, plotH, slot, sc, tickText, plan, x, y, paths, isolated, tickPos: sc.ticks.map(y) };
  }, [hasData, cats, ser, W, height, n, format, xTitle, yTitle]);
  const label0 = ariaLabel || `Line chart: ${n} ${n === 1 ? 'point' : 'points'} on the x axis, ${ser.length} ${ser.length === 1 ? 'line' : 'lines'}`;
  if (!L) return <div ref={rootRef} className="ch" role="img" aria-label={label0}><Empty /><Tip ref={tipRef} boxRef={rootRef} /></div>;

  const colTip = (i) => ({ title: cats[i], rows: ser.map((s, k) => ({ color: colors[k], k: s.name, v: s.values[i], em: hot && hot.s === k })).filter((r) => r.v !== null).map((r) => ({ ...r, v: format(r.v) })), foot: null });
  const showDots = n <= 50;
  const actIx = Math.min(act, n - 1); // the one column that is a Tab stop

  return (
    <div ref={rootRef} className="ch" role="img" aria-label={label0}>
      <svg className="ch-svg" width={W} height={L.H} viewBox={`0 0 ${W} ${L.H}`} style={{ width: '100%', height: 'auto' }}>
        {L.sc.ticks.map((t, k) => (
          <g key={k}><line className={t === 0 && L.sc.lo < 0 ? 'ch-zero' : 'ch-grid'} x1={L.left} x2={L.left + L.plotW} y1={L.tickPos[k]} y2={L.tickPos[k]} /><text className="ch-tick" x={L.left - 8} y={L.tickPos[k] + 4} textAnchor="end">{L.tickText[k]}</text></g>
        ))}
        {hot && hot.i != null && hot.i < n ? <line className="ch-guide" x1={L.x(hot.i)} x2={L.x(hot.i)} y1={L.top} y2={L.top + L.plotH} /> : null}
        {ser.map((s, k) => (
          <g key={k} className={hot && hot.s != null && hot.s !== k ? 'ch-dim' : undefined}>
            <path className="ch-line" d={L.paths[k]} stroke={colors[k]} />
            {s.values.map((v, i) => (v === null || !(showDots || L.isolated[k][i] || (hot && hot.i === i)) ? null
              : <circle key={i} className="ch-dot" cx={L.x(i)} cy={L.y(v)} r={hot && hot.i === i ? 4.5 : 3} fill={colors[k]} />))}
          </g>
        ))}
        {/* one focusable column per category: it shows every series at that point */}
        {cats.map((c, i) => (
          <g key={i} className="ch-col" aria-label={`${c}: ${ser.filter((s) => s.values[i] !== null).map((s) => `${s.name} ${format(s.values[i])}`).join(', ')}`}
            {...itemProps(tip, () => colTip(i), (on) => setHot(on ? { i, s: null } : null), { tab: i === actIx ? 0 : -1, set: () => setAct(i) })}>
            <rect className="ch-hit" x={L.left + L.slot * i} y={L.top} width={L.slot} height={L.plotH} />
          </g>
        ))}
        {cats.map((c, i) => {
          if (i % L.plan.step) return null;
          const cx = L.x(i); const cy = L.top + L.plotH + (L.plan.rot ? 12 : 16);
          return <text key={i} className="ch-tick" x={cx} y={cy} textAnchor={L.plan.rot ? 'end' : 'middle'} transform={L.plan.rot ? `rotate(-45 ${cx} ${cy})` : undefined}>{L.plan.labels[i]}{L.plan.labels[i] !== c ? <title>{c}</title> : null}</text>;
        })}
        {yTitle ? <text className="ch-title" transform={`rotate(-90 12 ${L.top + L.plotH / 2})`} x="12" y={L.top + L.plotH / 2} textAnchor="middle">{yTitle}</text> : null}
        {xTitle ? <text className="ch-title" x={L.left + L.plotW / 2} y={L.H - 6} textAnchor="middle">{xTitle}</text> : null}
      </svg>
      {ser.length > 1 ? <Legend items={ser.map((s, k) => ({ name: s.name, color: colors[k] }))} onHot={(k) => setHot(k === null ? null : { i: null, s: k })} /> : null}
      <Tip ref={tipRef} boxRef={rootRef} />
    </div>
  );
}

/* ---------- pie / doughnut ---------- */

/** One slice as an SVG path; angles in radians from 12 o'clock, clockwise. A full circle (a single slice) needs its own path. */
function arcPath(cx, cy, r, ri, a0, a1) {
  const f = (v) => v.toFixed(2);
  if (a1 - a0 >= 2 * Math.PI - 1e-6) {
    const outer = `M${f(cx - r)} ${f(cy)}A${f(r)} ${f(r)} 0 1 1 ${f(cx + r)} ${f(cy)}A${f(r)} ${f(r)} 0 1 1 ${f(cx - r)} ${f(cy)}Z`;
    return ri ? `${outer}M${f(cx - ri)} ${f(cy)}A${f(ri)} ${f(ri)} 0 1 0 ${f(cx + ri)} ${f(cy)}A${f(ri)} ${f(ri)} 0 1 0 ${f(cx - ri)} ${f(cy)}Z` : outer;
  }
  const pt = (a, rr) => [cx + rr * Math.sin(a), cy - rr * Math.cos(a)];
  const large = a1 - a0 > Math.PI ? 1 : 0;
  const [x0, y0] = pt(a0, r); const [x1, y1] = pt(a1, r);
  if (!ri) return `M${f(cx)} ${f(cy)}L${f(x0)} ${f(y0)}A${f(r)} ${f(r)} 0 ${large} 1 ${f(x1)} ${f(y1)}Z`;
  const [x2, y2] = pt(a1, ri); const [x3, y3] = pt(a0, ri);
  return `M${f(x0)} ${f(y0)}A${f(r)} ${f(r)} 0 ${large} 1 ${f(x1)} ${f(y1)}L${f(x2)} ${f(y2)}A${f(ri)} ${f(ri)} 0 ${large} 0 ${f(x3)} ${f(y3)}Z`;
}

/** Angle of each slice in degrees; a slice is never thinner than 2 degrees (so it stays a visible sliver), the others give up the difference. */
function sliceAngles(values) {
  const total = values.reduce((a, v) => a + v, 0); const n = values.length;
  const minA = Math.min(2, 180 / n);
  const raw = values.map((v) => (360 * v) / total);
  const small = raw.filter((a) => a < minA); const bigSum = raw.reduce((a, v) => (v < minA ? a : a + v), 0);
  const scale = bigSum > 0 ? (360 - small.length * minA) / bigSum : 1;
  return raw.map((a) => (a < minA ? minA : a * scale));
}

export function PieChart({ slices = [], doughnut = false, centerLabel, centerValue, showPercent = true, format = defaultFormat, height = 320, ariaLabel }) {
  const { rootRef, tipRef, tip, act, setAct } = useChart();
  const W = useWidth(rootRef);
  const [hot, setHot] = useState(null);
  const all = useMemo(() => (slices || []).map((s) => ({ label: label(s && s.label), value: num(s && s.value), color: s && s.color })), [slices]);
  const drawn = useMemo(() => all.filter((s) => s.value !== null && s.value > 0), [all]);
  const colors = useMemo(() => assignColors(drawn, (s) => s.label), [drawn]);
  const total = useMemo(() => drawn.reduce((a, s) => a + s.value, 0), [drawn]);
  useEffect(() => { setHot(null); setAct(0); tip.hide(); }, [drawn, tip, setAct]);
  const label0 = ariaLabel || `${doughnut ? 'Doughnut' : 'Pie'} chart: ${all.length} ${all.length === 1 ? 'slice' : 'slices'}`;
  if (!all.length) return <div ref={rootRef} className="ch" role="img" aria-label={label0}><Empty /><Tip ref={tipRef} boxRef={rootRef} /></div>;
  if (!drawn.length) return <div ref={rootRef} className="ch" role="img" aria-label={label0}><Empty>Nothing to draw: there is no value above 0.</Empty><Tip ref={tipRef} boxRef={rootRef} /></div>;

  const side = Math.round(clamp(Math.min(height, W - 4), 140, 520));
  const c = side / 2; const r = c - 6; const ri = doughnut ? r * 0.6 : 0;
  const deg = sliceAngles(drawn.map((s) => s.value));
  let acc = 0;
  const arcs = drawn.map((s, k) => { const a0 = (acc * Math.PI) / 180; acc += deg[k]; return { d: arcPath(c, c, r, ri, a0, Math.min((acc * Math.PI) / 180, 2 * Math.PI)), a0, a1: (acc * Math.PI) / 180 }; });
  const sliceTip = (k) => ({ title: null, rows: [{ color: colors[k], k: drawn[k].label, v: format(drawn[k].value), p: showPercent ? pctText(drawn[k].value, total) : '' }], foot: null });
  const cv = centerValue === undefined ? format(total) : centerValue; const cl = centerLabel === undefined ? (centerValue === undefined ? 'Total' : '') : centerLabel;
  const cvSize = cv === null || cv === '' ? 0 : clamp((1.7 * ri) / Math.max(1, emW(cv)), 12, 26);
  const hiddenN = all.length - drawn.length;
  const actIx = Math.min(act, drawn.length - 1); // the one slice that is a Tab stop

  return (
    <div ref={rootRef} className="ch ch-pie" role="img" aria-label={label0}>
      <div className="ch-pie-wrap">
        <div className="ch-pie-fig">
          <svg className="ch-svg" width={side} height={side} viewBox={`0 0 ${side} ${side}`}>
            {drawn.map((s, k) => (
              <path key={k} className={`ch-slice${hot !== null && hot !== k ? ' ch-dim' : ''}`} d={arcs[k].d} fill={colors[k]} fillRule="evenodd"
                aria-label={`${s.label}: ${format(s.value)}${showPercent ? ` (${pctText(s.value, total)})` : ''}`}
                {...itemProps(tip, () => sliceTip(k), (on) => setHot(on ? k : null), { tab: k === actIx ? 0 : -1, set: () => setAct(k) })} />
            ))}
            {hot !== null && arcs[hot] ? <path className="ch-slice-hot" d={arcs[hot].d} fillRule="evenodd" /> : null}
            {doughnut && cvSize ? (
              <>
                <text className="ch-cv" x={c} y={c + (cl ? 0 : cvSize * 0.35)} textAnchor="middle" style={{ fontSize: cvSize }}>{cv}</text>
                {cl ? <text className="ch-cl" x={c} y={c + 16} textAnchor="middle">{cl}</text> : null}
              </>
            ) : null}
          </svg>
        </div>
        <div className="ch-pl">
          {drawn.map((s, k) => (
            <div key={k} className={`ch-pl-row${hot !== null && hot !== k ? ' ch-dim' : ''}`} onPointerEnter={() => setHot(k)} onPointerLeave={() => setHot(null)}>
              <i className="ch-sw" style={{ background: colors[k] }} /><span className="ch-pl-n" title={s.label}>{s.label}</span><b>{format(s.value)}</b>{showPercent ? <span className="ch-pl-p">{pctText(s.value, total)}</span> : null}
            </div>
          ))}
          {hiddenN > 0 ? <div className="ch-note">{hiddenN} {hiddenN === 1 ? 'group' : 'groups'} with a value of 0 or less {hiddenN === 1 ? 'is' : 'are'} not drawn.</div> : null}
        </div>
      </div>
      <Tip ref={tipRef} boxRef={rootRef} />
    </div>
  );
}
