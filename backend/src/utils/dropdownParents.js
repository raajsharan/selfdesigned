// A dropdown value can belong to more than one value of another list (os_version "Windows Server 2022" -> os_type "Windows" and "Hyper-V").
// The parents are kept in the one parent_value column as a comma-separated list, so a parent value itself cannot contain a comma.
const { bad } = require('./httpError');

/** "Windows, Hyper-V" -> ['Windows', 'Hyper-V'] (also takes an array); blanks and repeats dropped. */
function parentList(v) {
  const parts = Array.isArray(v) ? v : String(v ?? '').split(',');
  const seen = new Set(); const out = [];
  for (const p of parts) { const t = String(p ?? '').trim(); if (t && !seen.has(t.toLowerCase())) { seen.add(t.toLowerCase()); out.push(t); } }
  return out;
}
/** The text to store: the parents joined by ", ", or null for none. Throws when it does not fit the column. */
function parentText(v) {
  const list = parentList(v); if (!list.length) return null;
  const text = list.join(', ');
  if (text.length > 255) throw bad('Too many parent values: they must fit in 255 characters together');
  return text;
}

module.exports = { parentList, parentText };
