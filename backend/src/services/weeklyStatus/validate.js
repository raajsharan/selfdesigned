// Validation and normalising of what the Weekly Status API accepts. Pure: no database.
const C = require('./constants');

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const { bad } = require('../../utils/httpError');

/** A positive id that fits an integer column, or null (anything else is "no such record"). */
const parseId = (v) => { const s = String(v === undefined || v === null ? '' : v); return /^\d{1,10}$/.test(s) && Number(s) >= 1 && Number(s) <= 2147483647 ? Number(s) : null; };
/** The name saved with a snapshot or an edit: the full name, else the e-mail address. */
const whoIs = (user) => (user ? String(user.full_name || user.email || '').trim().slice(0, 255) || null : null);

// ------------------------------------------------------------------------------------------------ settings
/** The settings as stored, with anything missing or invalid replaced by its default (the stored JSON can have been edited by hand). */
function sanitizeSettings(stored) {
  const v = isObj(stored) ? stored : {}; const out = { ...C.DEFAULT_SETTINGS };
  if (typeof v.enabled === 'boolean') out.enabled = v.enabled;
  if (Number.isInteger(v.day) && v.day >= 0 && v.day <= 6) out.day = v.day;
  if (Number.isInteger(v.hour) && v.hour >= 0 && v.hour <= 23) out.hour = v.hour;
  if (typeof v.report_title === 'string' && v.report_title.trim()) out.report_title = v.report_title.trim().slice(0, C.LIMITS.reportTitle);
  if (typeof v.team_label === 'string') out.team_label = v.team_label.trim().slice(0, C.LIMITS.teamLabel);
  return out;
}

/** The settings after a PUT: only the keys sent change; a value that is not valid is a 400, never silently corrected. */
function applySettings(current, body) {
  if (!isObj(body)) throw bad('Send the settings as a JSON object');
  const out = { ...current };
  if (body.enabled !== undefined) { if (typeof body.enabled !== 'boolean') throw bad('"enabled" must be true or false'); out.enabled = body.enabled; }
  if (body.day !== undefined) { if (!Number.isInteger(body.day) || body.day < 0 || body.day > 6) throw bad('"day" must be a whole number from 0 (Sunday) to 6 (Saturday)'); out.day = body.day; }
  if (body.hour !== undefined) { if (!Number.isInteger(body.hour) || body.hour < 0 || body.hour > 23) throw bad('"hour" must be a whole number from 0 to 23'); out.hour = body.hour; }
  const text = (key, label, max, required) => {
    if (body[key] === undefined) return;
    if (typeof body[key] !== 'string') throw bad(`${label} must be text`);
    const t = body[key].trim();
    if (required && !t) throw bad(`${label} cannot be empty`);
    if (t.length > max) throw bad(`${label} can be at most ${max} characters`);
    if (t.indexOf('\u0000') !== -1) throw bad(`${label} contains a character that cannot be used`);
    out[key] = t;
  };
  text('report_title', 'The report title', C.LIMITS.reportTitle, true);
  text('team_label', 'The team label', C.LIMITS.teamLabel, false);
  return out;
}

// ------------------------------------------------------------------------------------------------ sections
function cleanTitle(v) {
  if (typeof v !== 'string') throw bad('The title must be text');
  const t = v.trim().replace(/\s+/g, ' ');
  if (!t) throw bad('The title cannot be empty');
  if (t.length > C.LIMITS.title) throw bad(`The title can be at most ${C.LIMITS.title} characters`);
  if (t.indexOf('\u0000') !== -1) throw bad('The title contains a character that cannot be used');
  return t;
}
function cleanContent(v) {
  if (typeof v !== 'string') throw bad('The content must be text');
  if (v.length > C.LIMITS.content) throw bad(`The content can be at most ${C.LIMITS.content} characters`);
  if (v.indexOf('\u0000') !== -1) throw bad('The content contains a character that cannot be used');
  return v.replace(/\r\n?/g, '\n');
}

// ------------------------------------------------------------------------------------------------ the report request
/** The ?pages= of a request: slugs separated by commas (or repeated). Anything else is ignored. */
function parsePagesParam(raw) {
  const parts = (Array.isArray(raw) ? raw : [raw]).filter((v) => typeof v === 'string').flatMap((v) => v.split(','));
  return [...new Set(parts.map((p) => p.trim()).filter(Boolean))].slice(0, C.LIMITS.pagesParam);
}

module.exports = { isObj, parseId, whoIs, sanitizeSettings, applySettings, cleanTitle, cleanContent, parsePagesParam };
