// Field Library: reusable field definitions for the Page Designer. Using one on a page copies it, so later edits here never change a page.
const db = require('../config/db');
const svc = require('../services/pageService');
const { audit } = require('../services/auditService');
const { bad, notFound, conflict } = require('../utils/httpError');

const meta = () => ({ roles: Object.entries(svc.ROLE_LABELS).map(([key, label]) => ({ key, label })), types: svc.FIELD_TYPES });
const shape = (r) => ({ id: r.id, key: r.key, ...r.def });

/**
 * Validate one definition with the same rules the Page Designer applies. A dependency on another list belongs to a page, so it is dropped.
 * "Only show when another field has a value" is kept: the other field is picked from this library (checked by `checkCondition`).
 */
function clean(body) {
  const { showIf, dependsOn, ...rest } = body || {};   // eslint-disable-line no-unused-vars
  if (!String(rest.label || '').trim()) throw bad('A label is required');
  const [f] = svc.cleanFields([rest]);
  const { key, ...def } = f;
  if (showIf && showIf.key) def.showIf = { key: svc.str(showIf.key, 41), value: showIf.value === undefined ? true : typeof showIf.value === 'boolean' ? showIf.value : svc.str(showIf.value, 255) };
  return { key, def };
}

/** The controlling field must be another library field (or a Dropdown Master list, which the library also offers), and two fields must not wait on each other. */
async function checkCondition(key, def, selfId) {
  if (!def.showIf) return;
  const on = def.showIf.key;
  if (on === key) throw bad('A field cannot be shown depending on itself');
  const { rows } = await db.query('SELECT id, key, def FROM field_library');
  const hit = rows.find((r) => r.key === on && String(r.id) !== String(selfId));
  if (!hit && !(await db.query('SELECT 1 FROM dropdown_values WHERE category = $1 LIMIT 1', [on])).rowCount) throw bad(`"${on}" is not a field in the Field Library`);
  if (hit && hit.def.showIf && hit.def.showIf.key === key) throw bad(`"${hit.def.label}" is already shown depending on this field`);
}

exports.list = async (req, res) => {
  const { rows } = await db.query('SELECT * FROM field_library ORDER BY sort_order, id');
  res.json({ fields: rows.map(shape), ...meta() });
};

exports.create = async (req, res) => {
  const { key, def } = clean(req.body);
  if ((await db.query('SELECT 1 FROM field_library WHERE key = $1', [key])).rowCount) throw conflict(`A library field with the key "${key}" already exists`);
  await checkCondition(key, def, null);
  const { rows } = await db.query('INSERT INTO field_library (key, def, sort_order) VALUES ($1,$2,(SELECT COALESCE(MAX(sort_order),0)+1 FROM field_library)) RETURNING *', [key, JSON.stringify(def)]);
  audit(req, 'create', 'field_library', rows[0].id, { name: def.label });
  res.status(201).json(shape(rows[0]));
};

exports.update = async (req, res) => {
  const { key, def } = clean(req.body);
  const dup = await db.query('SELECT 1 FROM field_library WHERE key = $1 AND id <> $2', [key, req.params.id]);
  if (dup.rowCount) throw conflict(`A library field with the key "${key}" already exists`);
  await checkCondition(key, def, req.params.id);
  const old = (await db.query('SELECT key FROM field_library WHERE id = $1', [req.params.id])).rows[0];
  const { rows } = await db.query('UPDATE field_library SET key = $1, def = $2, updated_at = now() WHERE id = $3 RETURNING *', [key, JSON.stringify(def), req.params.id]);
  if (!rows[0]) throw notFound('Field not found');
  // Library fields that wait on this one follow it when its key is renamed.
  if (old && old.key !== key) await db.query("UPDATE field_library SET def = jsonb_set(def, '{showIf,key}', to_jsonb($1::text)) WHERE def->'showIf'->>'key' = $2", [key, old.key]);
  audit(req, 'update', 'field_library', rows[0].id, { name: def.label });
  res.json(shape(rows[0]));
};

exports.remove = async (req, res) => {
  const { rows } = await db.query('DELETE FROM field_library WHERE id = $1 RETURNING key, def', [req.params.id]);
  if (!rows[0]) throw notFound('Field not found');
  await db.query("UPDATE field_library SET def = def - 'showIf' WHERE def->'showIf'->>'key' = $1", [rows[0].key]);   // nothing is left waiting on a field that is gone
  audit(req, 'delete', 'field_library', req.params.id, { name: rows[0].def.label });
  res.json({ ok: true });
};
