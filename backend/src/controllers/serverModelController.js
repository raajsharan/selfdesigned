// Server Models (Administration): the list of physical server models. Each one is offered as a choice by the "Server Model" field
// (a choice list on the category "server_model", filled from this table by the dropdowns feed).
const db = require('../config/db');
const { audit } = require('../services/auditService');
const { bad, notFound, conflict } = require('../utils/httpError');

const CATEGORY = 'server_model';
const one = (v, max, what) => { const s = String(v ?? '').replace(/\s+/g, ' ').trim(); if (!s) throw bad(`${what} is required`); if (s.length > max) throw bad(`${what} is too long (max ${max})`); return s; };

/** What a record stores and the form shows: "Dell PowerEdge R220" (the manufacturer is not repeated when the model name already starts with it). */
const labelOf = (m) => (m.model_name.toLowerCase().startsWith(m.manufacturer.toLowerCase()) ? m.model_name : `${m.manufacturer} ${m.model_name}`);

/** Every page field that is a choice list on this category: [{ page_id, slug, key }]. */
async function modelFields(c = db) {
  const { rows } = await c.query("SELECT id, slug, config FROM inventory_pages WHERE kind = 'records'");
  return rows.flatMap((p) => (p.config.fields || []).filter((f) => f.optionsCategory === CATEGORY).map((f) => ({ page_id: p.id, slug: p.slug, key: f.key })));
}

/** label -> number of records (not in the recycle bin) that hold it. */
async function usage() {
  const out = new Map();
  for (const f of await modelFields()) {
    const { rows } = await db.query("SELECT data->>$2 AS v, COUNT(*)::int n FROM inventory_records WHERE page_id = $1 AND is_deleted = FALSE AND data->>$2 IS NOT NULL GROUP BY 1", [f.page_id, f.key]);
    for (const r of rows) out.set(r.v, (out.get(r.v) || 0) + r.n);
  }
  return out;
}

const shape = (m, used) => ({ ...m, label: labelOf(m), servers_using: used.get(labelOf(m)) || 0 });

exports.list = async (req, res) => {
  const used = await usage();
  const rows = (await db.query('SELECT * FROM server_models ORDER BY lower(manufacturer), lower(model_name)')).rows.map((m) => shape(m, used));
  res.json({ rows, summary: { total: rows.length, in_use: rows.filter((r) => r.servers_using > 0).length, unused: rows.filter((r) => !r.servers_using).length } });
};

const fields = (b) => ({ manufacturer: one(b.manufacturer, 128, 'Manufacturer'), model_name: one(b.model_name, 255, 'Model name'), description: String(b.description || '').trim().slice(0, 2000) || null });
const dupMsg = (f) => `${f.manufacturer} ${f.model_name} is already in the list`;

exports.create = async (req, res) => {
  const f = fields(req.body);
  try {
    const { rows } = await db.query('INSERT INTO server_models (manufacturer, model_name, description) VALUES ($1,$2,$3) RETURNING *', [f.manufacturer, f.model_name, f.description]);
    audit(req, 'create', 'server_model', rows[0].id, { name: labelOf(rows[0]) });
    res.status(201).json(shape(rows[0], new Map()));
  } catch (e) { if (e.code === '23505') throw conflict(dupMsg(f)); throw e; }
};

exports.update = async (req, res) => {
  const f = fields(req.body);
  const out = await db.withTx(async (c) => {
    const old = (await c.query('SELECT * FROM server_models WHERE id = $1 FOR UPDATE', [req.params.id])).rows[0];
    if (!old) throw notFound('Server model not found');
    let row;
    try { row = (await c.query('UPDATE server_models SET manufacturer = $1, model_name = $2, description = $3, updated_at = now() WHERE id = $4 RETURNING *', [f.manufacturer, f.model_name, f.description, old.id])).rows[0]; }
    catch (e) { if (e.code === '23505') throw conflict(dupMsg(f)); throw e; }
    // Records keep the text of the choice: a renamed model is renamed on them too, so none is left pointing at a name that no longer exists.
    if (labelOf(old) !== labelOf(row)) for (const fl of await modelFields(c)) {
      await c.query('UPDATE inventory_records SET data = jsonb_set(data, ARRAY[$2]::text[], to_jsonb($3::text)) WHERE page_id = $1 AND data->>$2 = $4', [fl.page_id, fl.key, labelOf(row), labelOf(old)]);
    }
    return { old, row };
  });
  audit(req, 'update', 'server_model', out.row.id, { name: labelOf(out.row), was: labelOf(out.old) });
  res.json(shape(out.row, await usage()));
};

exports.remove = async (req, res) => {
  const m = (await db.query('SELECT * FROM server_models WHERE id = $1', [req.params.id])).rows[0];
  if (!m) throw notFound('Server model not found');
  const n = (await usage()).get(labelOf(m)) || 0;
  if (n) throw conflict(`${labelOf(m)} is used by ${n} server${n === 1 ? '' : 's'}. Change those records first, then delete the model.`);
  await db.query('DELETE FROM server_models WHERE id = $1', [m.id]);
  audit(req, 'delete', 'server_model', m.id, { name: labelOf(m) });
  res.json({ ok: true });
};

/** Choices for the dropdowns feed. */
exports.labels = async () => (await db.query('SELECT manufacturer, model_name FROM server_models ORDER BY lower(manufacturer), lower(model_name)')).rows.map(labelOf);
exports.CATEGORY = CATEGORY;
