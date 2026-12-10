// A dropdown value can belong to more than one value of another list (os_version "Windows Server 2022" -> os_type "Windows" and "Hyper-V").
// The parents are kept in the one parent_value column as a comma-separated list. A parent whose own name has a comma ("Boston, MA", saved before several parents
// existed) is still read as one parent when `known` (a Set of every value that exists in some list) contains the whole text.
const { bad } = require('./httpError');

/** "Windows, Hyper-V" -> ['Windows', 'Hyper-V'] (also takes an array); blanks and repeats dropped. */
function parentList(v, known) {
  if (typeof v === 'string' && known && known.has(v.trim())) return [v.trim()];
  const parts = Array.isArray(v) ? v : String(v ?? '').split(',');
  const seen = new Set(); const out = [];
  for (const p of parts) { const t = String(p ?? '').trim(); if (t && !seen.has(t.toLowerCase())) { seen.add(t.toLowerCase()); out.push(t); } }
  return out;
}
/** The text to store: the parents joined by ", ", or null for none. Throws when it does not fit the column or a parent would be split in two. */
function parentText(v, known) {
  if (known && typeof v === 'string' && known.has(v.trim())) return v.trim();   // one existing value whose name has a comma
  if (known && Array.isArray(v) && v.length === 1 && known.has(String(v[0]).trim())) return String(v[0]).trim();
  const list = parentList(v);
  if (!list.length) return null;
  if (Array.isArray(v) && list.some((p) => p.includes(','))) throw bad('A parent value cannot contain a comma');
  const text = list.join(', ');
  if (text.length > 255) throw bad('Too many parent values: they must fit in 255 characters together');
  return text;
}

module.exports = { parentList, parentText };
