// Weekly Report > Weekly Status Report / Update Weekly Status: the pure helpers (text markup, numbers, dates, week labels, editor state).
// No React and no Vite-only imports in this file, so `node --test` can load it (see helpers.test.mjs).
export const API = '/reports/weekly-status';
export const LIMITS = { title: 200, content: 20000, sections: 60, label: 120 };
export const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad2 = (n) => String(n).padStart(2, '0');

// ------------------------------------------------------------------------------------------------ numbers
const INT = new Intl.NumberFormat('en-US');
/** 1467 -> "1,467"; nothing (null, NaN) -> "-". */
export const fmtInt = (n) => (n === null || n === undefined || n === '' || !Number.isFinite(Number(n)) ? '-' : INT.format(Number(n)));
/** The figure of a percentage without the sign, rounded to 2 decimals and without trailing zeros: 80.6, 50.44, 58. */
export function pctText(n) {
  if (n === null || n === undefined || n === '' || !Number.isFinite(Number(n))) return '-';
  const r = Math.round(Number(n) * 100) / 100;
  return INT.format(Object.is(r, -0) ? 0 : r);   // the formatter already leaves trailing zeros out (at most 3 decimals: the rounding above leaves 2)
}
/** 80.6 -> "80.6%"; nothing -> "-". */
export const fmtPct = (n) => { const t = pctText(n); return t === '-' ? '-' : `${t}%`; };
/** "1,467 / 1,820" */
export const fmtRatio = (a, b) => `${fmtInt(a)} / ${fmtInt(b)}`;
/** The small line under a KPI: "1,467 / 1,820", and "11 / 19 hosts" for the hosts of the migration (like the PDF the report follows). */
export const kpiLine = (k) => `${fmtRatio(k.numerator, k.denominator)}${k.unit === 'hosts' ? ' hosts' : ''}`;
/** A percentage as the width of a bar: 0 to 100, 0 when it is not a number. */
export const barWidth = (p) => (Number.isFinite(Number(p)) && p !== null ? Math.max(0, Math.min(100, Number(p))) : 0);
export const sectionsLabel = (n) => `${fmtInt(n)} section${n === 1 ? '' : 's'}`;

// ------------------------------------------------------------------------------------------------ dates
/** The calendar day ("YYYY-MM-DD") of a date value as the server sends it: the first ten characters of an ISO date. Null when it is not one. */
export function ymd(v) {
  const m = typeof v === 'string' ? /^(\d{4})-(\d{2})-(\d{2})/.exec(v) : null;
  if (!m) return null;
  const y = +m[1]; const mo = +m[2]; const d = +m[3];
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d ? `${m[1]}-${m[2]}-${m[3]}` : null;
}
/** "Wed 16 Dec 2026" (the weekday only when asked for); the text itself when it is not a date. */
export function fmtDay(v, { weekday = true } = {}) {
  const s = ymd(v);
  if (!s) return v === null || v === undefined ? '' : String(v);
  const [y, m, d] = s.split('-').map(Number);
  const wd = WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return `${weekday ? `${wd} ` : ''}${d} ${MONTHS[m - 1]} ${y}`;
}
/** "16 Dec 2026, 17:05" in the time zone of the browser. */
export function fmtDateTime(iso) {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return '';
  return `${t.getDate()} ${MONTHS[t.getMonth()]} ${t.getFullYear()}, ${pad2(t.getHours())}:${pad2(t.getMinutes())}`;
}
/** "Dec 16, 2026": the date on the banner of the report, as the PDF writes it. */
export function fmtBannerDate(v) {
  const s = ymd(v);
  if (!s) return '';
  const [y, m, d] = s.split('-').map(Number);
  return `${MONTHS[m - 1]} ${d}, ${y}`;
}
/** Today in the time zone of the browser as "YYYY-MM-DD". */
export function todayYmd(now = new Date()) { return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`; }
export const hourLabel = (h) => `${pad2(Number(h) || 0)}:00`;

export const sourceWord = (source) => (source === 'auto' ? 'automatic' : 'manual');
/** "Wed 16 Dec 2026 (automatic)" / "Tue 15 Dec 2026 (manual)": a saved week in the snapshot list. */
export const weekLabel = (s) => `${fmtDay(s.week_date)} (${sourceWord(s.source)})`;
/** The "Current (live)" entry first, then the saved weeks as the server sent them (newest first). */
export function snapshotOptions(snapshots) {
  return [{ value: 'live', label: 'Current (live)' }, ...(snapshots || []).map((s) => ({ value: String(s.id), label: weekLabel(s) }))];
}
/** "Next automatic snapshot: Wed 23 Dec 2026, 17:00 (server time)" or "Automatic snapshots are off". */
export function nextSnapshotText(next, settings) {
  if (!next || !next.enabled) return 'Automatic snapshots are off';
  const day = ymd(next.week_date) ? fmtDay(next.week_date) : '';
  if (!day) return 'Next automatic snapshot: not scheduled';
  const base = `Next automatic snapshot: ${day}${settings && Number.isInteger(settings.hour) ? `, ${hourLabel(settings.hour)}` : ''} (server time)`;
  // the server says when that save will NOT happen: a saved report is never overwritten, and a deleted automatic one is never made again
  const skip = next.skip;
  if (skip && skip.reason === 'exists' && skip.snapshot) return `${base}. It will be skipped: the report of that day is already saved (${savedHow(skip.snapshot)}, ${fmtDateTime(skip.snapshot.saved_at)}) and a saved report is never overwritten`;
  if (skip && skip.reason === 'deleted') return `${base}. It will be skipped: the automatic report of that day was deleted and is not made again`;
  return base;
}
/** "automatically" / "manually by Sam": how a saved week was made. */
const savedHow = (s) => (s.source === 'auto' ? 'automatically' : `manually${s.saved_by ? ` by ${s.saved_by}` : ''}`);
/**
 * Is the automatic snapshot still to come TODAY (the server's date)? Then a save by hand now takes the date and that one is skipped. Resolves the time to show ("17:00 (server time)")
 * or null when there is nothing to warn about.
 */
export function autoLaterToday(next, serverToday, settings, nowMs = Date.now()) {
  if (!next || !next.enabled || next.skip || !next.at || ymd(next.week_date) !== serverToday) return null;
  const at = new Date(next.at).getTime();
  if (Number.isNaN(at) || at <= nowMs) return null;
  return settings && Number.isInteger(settings.hour) ? `${hourLabel(settings.hour)} (server time)` : 'later today';
}
/** "Wed 16 Dec 2026, saved 16 Dec 2026, 17:00 automatically" / "..., manually by Sam". */
export function lastSnapshotText(s) {
  if (!s) return 'No snapshot has been saved yet';
  const how = s.source === 'auto' ? 'automatically' : `manually${s.saved_by ? ` by ${s.saved_by}` : ''}`;
  return `${fmtDay(s.week_date)}, saved ${fmtDateTime(s.saved_at)} ${how}`;
}
/** The line over a saved week shown in the viewer. */
export function savedNote(s) {
  if (!s) return '';
  return `Saved report of ${fmtDay(s.week_date)}. Saved ${fmtDateTime(s.saved_at)}, ${s.source === 'auto' ? 'automatically' : `manually${s.saved_by ? ` by ${s.saved_by}` : ''}`}. It is kept as it was saved.`;
}

// ------------------------------------------------------------------------------------------------ source (inventory page) selection
/** `pages=a,b` for the report request; nothing when no source is chosen (= all). */
export const pagesParams = (selected) => (selected && selected.length ? { pages: selected.join(',') } : {});
/** The chosen sources with `slug` switched on or off, in the order of `all`. */
export function toggleSlug(selected, slug, on, all = []) {
  const set = new Set(selected); if (on) set.add(slug); else set.delete(slug);
  const known = all.map((p) => p.slug).filter((s) => set.has(s));
  return [...known, ...[...set].filter((s) => !known.includes(s))];
}
/** What the checkboxes show: the chosen sources the user can still choose from. */
export const shownSelection = (selected, pages) => { const have = new Set((pages || []).map((p) => p.slug)); return (selected || []).filter((s) => have.has(s)); };

// ------------------------------------------------------------------------------------------------ editor state
export const moveItem = (list, index, delta) => {
  const to = index + delta;
  if (index < 0 || index >= list.length || to < 0 || to >= list.length) return list;
  const next = list.slice(); const [x] = next.splice(index, 1); next.splice(to, 0, x); return next;
};
/** Is what is typed (`edit`: { title?, content? }) different from what is saved? */
export const isDirty = (section, edit) => !!edit && ((edit.title !== undefined && edit.title !== section.title) || (edit.content !== undefined && edit.content !== section.content));
/** The body of the save request: only the parts that changed, and the time of the version they were typed over. */
export function saveBody(section, edit) {
  const b = {};
  if (edit && edit.title !== undefined && edit.title !== section.title) b.title = edit.title.trim();
  if (edit && edit.content !== undefined && edit.content !== section.content) b.content = edit.content;
  if (section.updated_at) b.expected_updated_at = section.updated_at;
  return b;
}
/** The problem with a title or text (null when it is fine), so a save is never sent for a request the server refuses. */
export function titleProblem(t) {
  const s = String(t === undefined || t === null ? '' : t).trim();
  if (!s) return 'The title cannot be empty';
  return s.length > LIMITS.title ? `The title can have at most ${LIMITS.title} characters` : null;
}
export const contentProblem = (c) => (String(c === undefined || c === null ? '' : c).length > LIMITS.content ? `The text can have at most ${fmtInt(LIMITS.content)} characters` : null);
/** Who changed a section in the meantime, for the conflict notice. */
export function conflictText(current) {
  if (!current) return 'This section was changed by somebody else.';
  const who = current.updated_by ? current.updated_by : 'somebody else';
  const when = current.updated_at ? ` at ${fmtDateTime(current.updated_at)}` : '';
  return `${who} changed this section${when}, after you opened it.`;
}

// ------------------------------------------------------------------------------------------------ the text of a section: a small, safe markup
// Block syntax: "- " / "* " / a bullet character = bullet; "1. " / "1) " = numbered item; "## text" = sub-heading; a blank line ends a paragraph.
// Inline syntax: **bold** and http(s) links. Everything else is plain text: the parser never produces HTML, and the renderer (Markup.jsx) uses React elements only.
const HEADING = /^\s*##\s+(.*\S)\s*$/;
const BULLET = /^\s*(?:[-*]\s+|[•●◦▪·]\s*)(.*)$/;
const NUMBERED = /^\s*(\d{1,3})[.)]\s+(.*)$/;
const URL_RE = /https?:\/\/[^\s<>"'`]+/gi;
const BOLD_RE = /\*\*(?=\S)([\s\S]*?\S)\*\*/g;

/** The URL of a link as it can be used: only http and https, with a host. Null otherwise. */
export function safeUrl(u) {
  try { const x = new URL(u); return (x.protocol === 'http:' || x.protocol === 'https:') && x.hostname ? x.href : null; } catch { return null; }
}
const OPENER = { ')': '(', ']': '[', '}': '{' };
/**
 * A URL found in running text without the punctuation that ends the sentence ("see https://x.com/a." -> "https://x.com/a"): trailing . , ; : ! ? are dropped, and so is a closing
 * bracket that has no opening bracket in the address ("(see https://x.com/a)"), but not one that has ("https://en.wikipedia.org/wiki/A_(b)"). One pass: the brackets are counted
 * once and the end moves back over the characters that go, so a very long run of closing brackets costs no more than its length.
 */
function trimUrl(u) {
  const n = { '(': 0, ')': 0, '[': 0, ']': 0, '{': 0, '}': 0 };
  for (let i = 0; i < u.length; i += 1) if (u[i] in n) n[u[i]] += 1;
  let end = u.length;
  while (end > 0) {
    const last = u[end - 1];
    if ('.,;:!?'.includes(last)) { end -= 1; continue; }
    if (OPENER[last] && n[last] > n[OPENER[last]]) { n[last] -= 1; end -= 1; continue; }
    break;
  }
  return u.slice(0, end);
}
function splitLinks(text) {
  const out = []; let at = 0; URL_RE.lastIndex = 0;
  let m = URL_RE.exec(text);
  while (m) {
    const raw = trimUrl(m[0]); const href = safeUrl(raw);
    if (href) {
      if (m.index > at) out.push({ t: 'text', v: text.slice(at, m.index) });
      out.push({ t: 'link', href: raw, v: raw });
      at = m.index + raw.length;
    }
    URL_RE.lastIndex = m.index + Math.max(raw.length, 1);
    m = URL_RE.exec(text);
  }
  if (at < text.length) out.push({ t: 'text', v: text.slice(at) });
  return out;
}
/** One line of text as tokens: { t: 'text', v } | { t: 'bold', c: [tokens] } | { t: 'link', href, v }. */
export function parseInline(text) {
  const s = String(text === undefined || text === null ? '' : text);
  const out = []; let at = 0; BOLD_RE.lastIndex = 0;
  let m = BOLD_RE.exec(s);
  while (m) {
    if (m.index > at) out.push(...splitLinks(s.slice(at, m.index)));
    out.push({ t: 'bold', c: splitLinks(m[1]) });
    at = m.index + m[0].length;
    m = BOLD_RE.exec(s);
  }
  if (at < s.length) out.push(...splitLinks(s.slice(at)));
  return out;
}

/** The text as blocks: { type: 'h' | 'p', c: tokens } | { type: 'ul', items: [tokens] } | { type: 'ol', start, items: [tokens] }. Empty text gives []. */
export function parseMarkup(text) {
  const lines = String(text === undefined || text === null ? '' : text).replace(/\r\n?/g, '\n').split('\n');
  const blocks = []; let cur = null;   // cur: the open paragraph or list
  const raw = [];                      // the unparsed text of the open block (items / paragraph lines)
  const close = () => {
    if (!cur) return;
    if (cur.type === 'p') cur.c = parseInline(raw.join('\n'));
    else cur.items = raw.map(parseInline);
    blocks.push(cur); cur = null; raw.length = 0;
  };
  const open = (type, extra) => { close(); cur = { type, ...extra }; };
  for (const line of lines) {
    if (!line.trim()) { close(); continue; }
    let m = HEADING.exec(line);
    if (m) { close(); blocks.push({ type: 'h', c: parseInline(m[1].trim()) }); continue; }
    m = BULLET.exec(line);
    if (m) { if (!m[1].trim()) continue; if (!cur || cur.type !== 'ul') open('ul'); raw.push(m[1].trim()); continue; }
    m = NUMBERED.exec(line);
    if (m) { if (!m[2].trim()) continue; if (!cur || cur.type !== 'ol') open('ol', { start: Number(m[1]) }); raw.push(m[2].trim()); continue; }
    if (cur && cur.type !== 'p' && /^\s/.test(line)) { raw[raw.length - 1] += `\n${line.trim()}`; continue; }   // an indented line goes on with the item above
    if (!cur || cur.type !== 'p') open('p');
    raw.push(line.trim());
  }
  close();
  return blocks;
}
export const isEmptyText = (text) => parseMarkup(text).length === 0;

// ------------------------------------------------------------------------------------------------ the viewer (figures, tables, request)
/** The small line over the title of the report: the team label as the PDF writes it ("Server Team - Weekly Report" -> "Server Team · Weekly Report"; the style makes it capitals). */
export const eyebrowText = (label) => String(label === undefined || label === null ? '' : label).trim().replace(/\s+[-\u2013\u2014]\s+/g, ' \u00B7 ');
/** The value of a snapshot selector: "live" or the id as text. null, undefined, "" and "live" are the live report. */
export const snapValue = (id) => (id === null || id === undefined || id === '' || id === 'live' ? 'live' : String(id));
/** The query string of GET /reports/weekly-status: the saved week (none = live) and the chosen sources (none = all). */
export const reportParams = (snapshotId, selected) => {
  const v = snapValue(snapshotId);
  return { ...(v === 'live' ? {} : { snapshot: v }), ...pagesParams(selected) };
};
/** "1,048 / 1,404 = 74.64%": a compliance line; the percentage is "-" when there is nothing to divide by. */
export const complianceText = (numerator, denominator, percent) => `${fmtRatio(numerator, denominator)} = ${fmtPct(percent)}`;
/**
 * The totals row of a table of the patching section ({ columns, rows: [{ name, counts, total }] }), added up from the rows: { counts: { column: n }, total }.
 * (The server's own `totals` object has the grand total under the key "total", which a patching type of that name would overwrite.)
 */
export function nestedTotals(table) {
  const cols = table && Array.isArray(table.columns) ? table.columns : [];
  const rows = table && Array.isArray(table.rows) ? table.rows : [];
  const counts = Object.fromEntries(cols.map((c) => [c, 0]));
  let total = 0;
  for (const r of rows) {
    for (const c of cols) { const n = Number(r && r.counts && r.counts[c]) || 0; counts[c] += n; total += n; }
  }
  return { counts, total };
}
/** The rows of the Nessus table as shown: the position (1, 2, ...) of the plain rows; the "of which" row and the Total row have none. */
export function nessusRows(rows) {
  let n = 0;
  return (Array.isArray(rows) ? rows : []).map((r) => ({ ...r, no: r.sub || r.key === 'total' ? null : ++n }));
}
/** The Nessus table gets a Total column only when it has more than one inventory column (with one, the column is the total). */
export const showTotalColumn = (columns) => Array.isArray(columns) && columns.length > 1;
/** What the migration source card says about the VMs that are not done: "13 not started", "2 in progress", "1 blocked" (only the ones above zero). */
export function sourceStates(s) {
  const out = [];
  if (s && s.not_started > 0) out.push({ key: 'not_started', n: s.not_started, text: 'not started' });
  if (s && s.in_progress > 0) out.push({ key: 'in_progress', n: s.in_progress, text: 'in progress' });
  if (s && s.blocked > 0) out.push({ key: 'blocked', n: s.blocked, text: 'blocked' });
  return out;
}
/** The accessible name of a progress bar: "94% migrated". */
export const progressLabel = (p, what) => `${fmtPct(p)} ${what}`;
/** The file name the browser proposes when the report is saved as a PDF: "Weekly Status Report 2026-12-16". */
export const printTitle = (reportDate) => `Weekly Status Report${ymd(reportDate) ? ` ${ymd(reportDate)}` : ''}`;

// ------------------------------------------------------------------------------------------------ the editor (Update Weekly Status)
/** Where the figures of an automatic section come from: "Calculated automatically from <this>". */
const AUTO_SOURCES = {
  assets: 'the inventory pages',
  patching: 'the inventory pages and the patch agent (ManageEngine) checks',
  nessus: 'the Nessus agent checks of the inventory pages',
  migration: 'the Migration Tracker',
};
export const autoSource = (type) => AUTO_SOURCES[type] || 'the inventory';
/** The line an automatic section shows in the editor instead of an empty-text hint. */
export const autoNote = (type) => `Calculated automatically from ${autoSource(type)}. Anything you type here appears as a note under the figures.`;
/** The label of an automatic kind ("Assets inventory") from the list the server sent; the kind itself when it is not in the list. */
export const autoLabel = (types, type) => { const t = (types || []).find((x) => x.type === type); return t ? t.label : type || ''; };

/** The ids of the sections that have unsaved changes, in the order of the list. */
export const dirtyIds = (list, edits) => (list || []).filter((s) => isDirty(s, edits && edits[s.id])).map((s) => s.id);
/** What is wrong with the typed title / text of a section: { title, content }, each a message or null. */
export const sectionProblems = (edit) => ({
  title: edit && edit.title !== undefined ? titleProblem(edit.title) : null,
  content: edit && edit.content !== undefined ? contentProblem(edit.content) : null,
});
export const hasProblem = (p) => !!(p && (p.title || p.content));
/** "1,234 / 20,000" under the text of a section. */
export const contentCount = (text) => `${fmtInt(String(text === undefined || text === null ? '' : text).length)} / ${fmtInt(LIMITS.content)}`;
/** "3 sections have unsaved changes" / "All changes are saved". */
export const unsavedText = (n) => (n > 0 ? `${n === 1 ? '1 section has' : `${fmtInt(n)} sections have`} unsaved changes` : 'All changes are saved');
/** "Last saved 16 Dec 2026, 17:02 by Priya Nair" / "Not edited yet". */
export function sectionStamp(s) {
  if (!s || !s.updated_by) return 'Not edited yet';
  const when = fmtDateTime(s.updated_at);
  return `Last saved${when ? ` ${when}` : ''} by ${s.updated_by}`;
}
/** Who saved a week, for the list of saved weeks. */
export const savedByText = (s) => (s && s.source === 'auto' ? 'Automatic' : (s && s.saved_by) || 'Unknown');

/**
 * What is still unsaved of `edit` after the request `sent` (the body of the save: title trimmed, content as typed) went through. A part that was typed again while the request was out
 * stays. Undefined when nothing is left.
 */
export function afterSave(edit, sent) {
  if (!edit) return undefined;
  const left = { ...edit };
  if (sent && sent.title !== undefined && left.title !== undefined && left.title.trim() === sent.title) delete left.title;
  if (sent && sent.content !== undefined && left.content === sent.content) delete left.content;
  return Object.keys(left).length ? left : undefined;
}

/**
 * The list of sections as the server has it now, merged with what is on the screen (`prev`) and typed (`edits`).
 * A section that has unsaved changes AND was changed by somebody else since it was loaded keeps the version the person started from (so a later save is refused, not silently
 * overwriting) and the new version comes back in `conflicts`; a section somebody deleted while it had unsaved changes is named in `dropped`.
 */
export function mergeServerList(prev, edits, server) {
  const byId = new Map((prev || []).map((s) => [s.id, s]));
  const conflicts = {};
  const list = (server || []).map((s) => {
    const old = byId.get(s.id);
    if (old && isDirty(old, edits && edits[s.id]) && old.updated_at !== s.updated_at) { conflicts[s.id] = s; return old; }
    return s;
  });
  const have = new Set(list.map((s) => s.id));
  const dropped = (prev || []).filter((s) => !have.has(s.id) && isDirty(s, edits && edits[s.id])).map((s) => s.title);
  return { list, conflicts, dropped };
}

/** After a move: the order the server must be told (the ids), and the 1-based position the section is now at (for the announcement). */
export const orderIds = (list) => (list || []).map((s) => s.id);
export const sameIds = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
export const movedText = (title, position, total) => `Moved "${title}" to position ${position} of ${total}`;

/** The question before "Save snapshot now" when something needs saying first (null: save right away). `existing`: the snapshot of today; `dirty`: sections with unsaved changes. */
export function snapshotPrompt({ existing, dirty, canReplace = true, autoLater = null }) {
  const had = existing ? `A snapshot dated ${fmtDay(existing.week_date)} already exists (saved ${fmtDateTime(existing.saved_at)}, ${savedHow(existing)}).` : '';
  // replacing removes a saved report, like deleting it: only an administrator can. Nothing to confirm for anybody else, only to read.
  if (existing && !canReplace) return { blocked: true, title: 'Today already has a saved report', description: `${had} Only an administrator can replace a saved report.`, okText: 'OK' };
  if (!existing && !(dirty > 0) && !autoLater) return null;
  const parts = [];
  if (existing) parts.push(`${had} It will be replaced.`);
  if (dirty > 0) parts.push(`${dirty === 1 ? '1 section has' : `${fmtInt(dirty)} sections have`} unsaved changes, which are not part of the snapshot: it holds the saved text only.`);
  if (!existing && autoLater) parts.push(`The automatic snapshot of today, at ${autoLater}, is then skipped: a saved report is never overwritten, so this one stays the report of the week. Wait until then if it should show the state at the end of the day.`);
  const title = existing ? 'Replace the snapshot of today?' : dirty > 0 ? 'Save the snapshot without these changes?' : 'Save now and skip the automatic snapshot of today?';
  return { title, description: parts.join(' '), okText: existing ? 'Replace it' : dirty > 0 ? 'Save snapshot anyway' : 'Save now' };
}
/** The snapshot saved for `today` (the browser's date) in the list, if any. The server decides in the end (409), this only avoids a round trip. */
export const snapshotOfDay = (snapshots, day) => (snapshots || []).find((s) => ymd(s.week_date) === day) || null;

/** The body of the save request for the settings the editor form holds (text trimmed; a day or hour that is not a number stays NaN, which settingsProblem refuses). */
const wholeOrNaN = (v) => (v === null || v === undefined || v === '' ? NaN : Number(v));
export const settingsBody = (s) => ({ enabled: !!s.enabled, day: wholeOrNaN(s.day), hour: wholeOrNaN(s.hour), report_title: String(s.report_title || '').trim(), team_label: String(s.team_label || '').trim() });
export function settingsProblem(s) {
  const b = settingsBody(s || {});
  if (!b.report_title) return 'The report title cannot be empty';
  if (b.report_title.length > LIMITS.label) return `The report title can have at most ${LIMITS.label} characters`;
  if (b.team_label.length > LIMITS.label) return `The team label can have at most ${LIMITS.label} characters`;
  if (!Number.isInteger(b.day) || b.day < 0 || b.day > 6 || !Number.isInteger(b.hour) || b.hour < 0 || b.hour > 23) return 'Choose a day and an hour';
  return null;
}
export const settingsChanged = (a, b) => JSON.stringify(settingsBody(a || {})) !== JSON.stringify(settingsBody(b || {}));
export const DAY_OPTIONS = DAY_NAMES.map((n, i) => ({ value: i, label: n }));
export const HOUR_OPTIONS = Array.from({ length: 24 }, (_, h) => ({ value: h, label: hourLabel(h) }));
/** "Every Wednesday at 17:00 (server time)". */
export const scheduleText = (s) => (s && Number.isInteger(s.day) && s.day >= 0 && s.day <= 6 ? `Every ${DAY_NAMES[s.day]} at ${hourLabel(s.hour)} (server time)` : '');
