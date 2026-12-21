// Pure helpers of the Overview Dashboard (no React, no network), so they can be tested on their own.

export const int = (n) => Number(n || 0).toLocaleString();
/** 66.7 -> "66.7%", 50 -> "50%", null -> "—". */
export const pctText = (p, digits = 1) => (p === null || p === undefined || Number.isNaN(Number(p)) ? '—' : `${Number(p).toFixed(digits).replace(/\.0+$/, '')}%`);
/** A percentage as a number between 0 and 100 for a ring or a bar (a missing figure is 0). */
export const clampPct = (p) => Math.max(0, Math.min(100, Number(p) || 0));

// ------------------------------------------------------------------------------------------------ where a location is on the map
// A location is whatever the Location field of a record says ("Boston", "Beijing DC", "Boston Bomgar"). The map only needs a point for it, so this is a plain lookup of
// well-known cities and sites ([longitude, latitude], the order d3-geo expects) matched by whole word: no geocoding service is called and nothing leaves the browser.
// A location that matches nothing is not plotted; the card lists it beside the map instead, so nothing is hidden.
export const CITIES = {
  beijing: [116.4074, 39.9042], burlington: [-71.1912, 42.5048], toronto: [-79.3832, 43.6532], boston: [-71.0589, 42.3601],
  'new york': [-74.006, 40.7128], 'san francisco': [-122.4194, 37.7749], 'san jose': [-121.8863, 37.3382], seattle: [-122.3321, 47.6062], 'los angeles': [-118.2437, 34.0522],
  chicago: [-87.6298, 41.8781], dallas: [-96.797, 32.7767], atlanta: [-84.388, 33.749], washington: [-77.0369, 38.9072], ashburn: [-77.4875, 39.0438], austin: [-97.7431, 30.2672],
  denver: [-104.9903, 39.7392], miami: [-80.1918, 25.7617], phoenix: [-112.074, 33.4484], vancouver: [-123.1207, 49.2827], montreal: [-73.5673, 45.5017], ottawa: [-75.6972, 45.4215],
  'mexico city': [-99.1332, 19.4326], 'sao paulo': [-46.6333, -23.5505], 'buenos aires': [-58.3816, -34.6037], bogota: [-74.0721, 4.711],
  london: [-0.1276, 51.5072], dublin: [-6.2603, 53.3498], paris: [2.3522, 48.8566], frankfurt: [8.6821, 50.1109], amsterdam: [4.9041, 52.3676], madrid: [-3.7038, 40.4168],
  milan: [9.19, 45.4642], zurich: [8.5417, 47.3769], stockholm: [18.0686, 59.3293], warsaw: [21.0122, 52.2297], prague: [14.4378, 50.0755], moscow: [37.6173, 55.7558],
  dubai: [55.2708, 25.2048], 'tel aviv': [34.7818, 32.0853], istanbul: [28.9784, 41.0082], johannesburg: [28.0473, -26.2041], 'cape town': [18.4241, -33.9249], cairo: [31.2357, 30.0444],
  mumbai: [72.8777, 19.076], pune: [73.8567, 18.5204], hyderabad: [78.4867, 17.385], bangalore: [77.5946, 12.9716], bengaluru: [77.5946, 12.9716], chennai: [80.2707, 13.0827],
  delhi: [77.1025, 28.7041], noida: [77.391, 28.5355], gurgaon: [77.0266, 28.4595], kolkata: [88.3639, 22.5726],
  singapore: [103.8198, 1.3521], 'kuala lumpur': [101.6869, 3.139], jakarta: [106.8456, -6.2088], bangkok: [100.5018, 13.7563], manila: [120.9842, 14.5995],
  'hong kong': [114.1694, 22.3193], shanghai: [121.4737, 31.2304], shenzhen: [114.0579, 22.5431], guangzhou: [113.2644, 23.1291], chengdu: [104.0665, 30.5728], taipei: [121.5654, 25.033],
  seoul: [126.978, 37.5665], tokyo: [139.6917, 35.6895], osaka: [135.5023, 34.6937], sydney: [151.2093, -33.8688], melbourne: [144.9631, -37.8136], auckland: [174.7633, -36.8485],
};
const CITY_KEYS = Object.keys(CITIES).sort((a, b) => b.length - a.length);   // "new york" before "york", the longest match first
const words = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z]+/g, ' ').trim();

/** [lng, lat] of a location name, or null when it is not a place this lookup knows. */
export function coordsFor(location) {
  const n = words(location);
  if (!n) return null;
  if (CITIES[n]) return CITIES[n];
  const padded = ` ${n} `;
  const key = CITY_KEYS.find((k) => padded.includes(` ${k} `));
  return key ? CITIES[key] : null;
}

/** Split location rows ([{ location, count }]) into the ones that can be drawn and the ones that cannot. */
export function plotLocations(rows) {
  const plotted = []; const unplotted = [];
  for (const r of rows || []) {
    const coords = coordsFor(r.location);
    if (coords) plotted.push({ ...r, coords }); else unplotted.push(r);
  }
  return { plotted, unplotted };
}

// The picture the map is drawn in and the projection that fits every city of the table above inside it with room for a label (checked for all of them: the southern
// hemisphere, Auckland and Sydney included, is on the map; Equal Earth, scale 182, centred on 23 E 8 N).
export const MAP = { width: 800, height: 384, scale: 182, center: [23, 8] };

// Labels are 11 px bold text. A box of `labelWidth(text)` by 13 px is kept for each one, and a label is put where its box meets no other label, no other dot and the edge
// of the picture: first above the dot, then below, right, left and the four corners; when every place is taken, the one that overlaps least.
const CHAR_W = 6.4;
export const labelWidth = (text) => Math.ceil(String(text ?? '').length * CHAR_W) + 4;
const SLOT_ORDER = [
  (r) => ({ dx: 0, dy: -(r + 4), anchor: 'middle' }), (r) => ({ dx: 0, dy: r + 13, anchor: 'middle' }), (r) => ({ dx: r + 4, dy: 4, anchor: 'start' }), (r) => ({ dx: -(r + 4), dy: 4, anchor: 'end' }),
  (r) => ({ dx: r + 2, dy: -(r + 2), anchor: 'start' }), (r) => ({ dx: -(r + 2), dy: -(r + 2), anchor: 'end' }), (r) => ({ dx: r + 2, dy: r + 12, anchor: 'start' }), (r) => ({ dx: -(r + 2), dy: r + 12, anchor: 'end' }),
];
/** The rectangle [x0, y0, x1, y1] the text of a label takes when it is anchored by `slot` at the point (x, y). */
export function labelBox(x, y, slot, width) {
  const x0 = slot.anchor === 'start' ? x + slot.dx : slot.anchor === 'end' ? x + slot.dx - width : x + slot.dx - width / 2;
  return [x0, y + slot.dy - 10, x0 + width, y + slot.dy + 3];
}
const overlap = (a, b) => Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
/**
 * Where to put each label. `items` = [{ x, y, r, text }] (pixels, in the order of importance: the first one chooses first); `bounds` = { width, height }.
 * Returns an array parallel to `items` of { dx, dy, anchor } (relative to the dot, as the SVG text needs them).
 */
export function placeLabels(items, bounds = { width: MAP.width, height: MAP.height }) {
  const dots = items.map((p) => [p.x - p.r, p.y - p.r, p.x + p.r, p.y + p.r]);
  const placed = []; const out = [];
  items.forEach((p, i) => {
    const w = labelWidth(p.text); let best = null;
    for (const make of SLOT_ORDER) {
      const slot = make(p.r); const box = labelBox(p.x, p.y, slot, w);
      let cost = 0;
      const outside = (box[2] - box[0]) * (box[3] - box[1]) - overlap(box, [0, 0, bounds.width, bounds.height]);
      cost += outside * 4;                                                    // off the picture: worse than touching anything
      for (const q of placed) cost += overlap(box, q);                        // another label
      dots.forEach((d, j) => { if (j !== i) cost += overlap(box, d) * 2; });  // another site's dot
      if (best === null || cost < best.cost) best = { cost, slot, box };
      if (cost === 0) break;
    }
    placed.push(best.box); out.push(best.slot);
  });
  return out;
}

/** A name for an axis: the first `max` characters and an ellipsis (the chart keeps the full name for its tooltip). */
export const shortLabel = (name, max = 22) => { const s = String(name ?? ''); return s.length > max ? `${s.slice(0, max - 1)}…` : s; };

// ------------------------------------------------------------------------------------------------ colours and kinds
export const LOCATION_COLORS = ['#13a8a8', '#1677ff', '#fa8c16', '#722ed1', '#eb2f96', '#52c41a', '#faad14', '#f5222d'];
export const locationColor = (i) => LOCATION_COLORS[i % LOCATION_COLORS.length];

// bg and fg for the light theme; `dark` is the text colour on the same tint in the dark theme (the dark fg of a tint is a lighter shade, or the label would be hard to read).
export const TONES = {
  green: { bg: 'rgba(34,197,94,0.12)', fg: '#15803d', dark: '#4ade80' }, orange: { bg: 'rgba(249,115,22,0.12)', fg: '#c2410c', dark: '#fb923c' }, cyan: { bg: 'rgba(6,182,212,0.12)', fg: '#0e7490', dark: '#22d3ee' },
  gray: { bg: 'rgba(148,163,184,0.16)', fg: '#475569', dark: '#cbd5e1' }, blue: { bg: 'rgba(59,130,246,0.12)', fg: '#1d4ed8', dark: '#60a5fa' }, yellow: { bg: 'rgba(234,179,8,0.16)', fg: '#a16207', dark: '#facc15' },
  purple: { bg: 'rgba(168,85,247,0.12)', fg: '#7e22ce', dark: '#c084fc' }, red: { bg: 'rgba(239,68,68,0.12)', fg: '#b91c1c', dark: '#f87171' },
};
const TONE_ORDER = ['green', 'orange', 'cyan', 'blue', 'purple', 'yellow', 'red', 'gray'];
/** The tone of a status box: well-known statuses keep their colour, any other status takes the next free one. */
export function statusTone(name, index) {
  const s = String(name || '').toLowerCase();
  if (s === 'active') return 'green';
  if (/^(inactive|non-?active|retired|decommission)/.test(s)) return 'orange';
  if (/^(pending|onboard|planned|new)/.test(s)) return 'cyan';
  if (/^(on hold|hold|maintenance|under maintenance)/.test(s)) return 'yellow';
  if (/^(na|n\/a|not in scope|not set|unspecified|unknown)$/.test(s)) return 'gray';
  return TONE_ORDER[(index + 3) % TONE_ORDER.length];
}

/** 'windows' | 'linux' | 'other' for an operating system name, to pick its icon and colour. */
export function osKind(os) {
  const s = String(os || '').toLowerCase();
  if (/win/.test(s)) return 'windows';
  if (/linux|centos|ubuntu|rhel|red ?hat|debian|rocky|alma|suse|fedora|photon|oracle|^l2[46]$|^l26$/.test(s)) return 'linux';
  return 'other';
}
export const OS_COLOR = { windows: '#40a9ff', linux: '#faad14', other: '#8c8c8c' };
/** The eight slices of an operating-system donut; "Everything else" (a ninth) is always the grey one, so no two categories share a colour. */
export const OS_PALETTE = ['#40a9ff', '#faad14', '#13a8a8', '#722ed1', '#eb2f96', '#52c41a', '#fa541c', '#2f54eb'];
export const ELSE_COLOR = '#bfbfbf';
export const ELSE_NAME = 'Everything else';

/** Words to say how long ago, in the short form used in the activity table ("3 min ago"), without a date library plugin. */
export function ago(iso, now = Date.now()) {
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 45) return 'just now';
  const m = Math.round(s / 60); if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60); if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24); if (d < 30) return `${d} d ago`;
  const mo = Math.round(d / 30); if (mo < 12) return `${mo} mo ago`;
  return `${Math.round(mo / 12)} y ago`;
}

/** "create" -> "Create", "user_login" -> "User login". */
export const actionLabel = (a) => { const s = String(a || '').replace(/[_-]+/g, ' ').trim(); return s ? s[0].toUpperCase() + s.slice(1) : '—'; };

/** Proxmox stores the guest type as a short code ("l26", "win10"); this is how its own documentation names them. Any other name is returned as it is. */
const PVE_OS = {
  l24: 'Linux 2.4 kernel', l26: 'Linux 2.6 - 6.x kernel', win11: 'Windows 11 / 2022 / 2025', win10: 'Windows 10 / 2016 / 2019', win8: 'Windows 8 / 2012', win7: 'Windows 7 / 2008 R2',
  w2k8: 'Windows 2008', wvista: 'Windows Vista', w2k3: 'Windows 2003', w2k: 'Windows 2000', wxp: 'Windows XP', solaris: 'Solaris', other: 'Other',
};
export const osLabel = (os) => PVE_OS[String(os || '').toLowerCase()] || os;
