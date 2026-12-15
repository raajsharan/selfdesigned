// Weekly Report > Pivot Table: the HTTP side. The work is in services/weeklyPivotService.js (which uses the Report Builder engine).
const svc = require('../services/weeklyPivotService');
const { audit } = require('../services/auditService');
const { bad } = require('../utils/httpError');

/** The signed-in user must hold the Weekly Report page. Own gate (not requirePageAccess): running a pivot is a POST that writes nothing, so read-only users must be able to do it. */
function gate(req, res, next) {
  if (!req.user.pages.has('weekly-report')) return res.status(403).json({ error: 'You do not have access to this page' });
  next();
}

/** Saving, changing and deleting a saved table needs write permission (and, for a change, being its creator or an administrator: the service checks that). */
function needWrite(req, res, next) {
  if (!req.user.canWrite) return res.status(403).json({ error: 'Read-only access' });
  next();
}

/** GET /inventories -> the records pages this user may open (read live: a page created a moment ago is there). */
async function inventories(req, res) {
  res.json({ inventories: await svc.listInventories(req.user) });
}

/** POST /fields { inventories: [] } -> the fields the chosen inventories (empty = all of them) have, merged by key. */
async function fields(req, res) {
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  res.json(await svc.describe(req.user, body.inventories));
}

/** POST /values { inventories, field, includeDecommissioned, q } -> the values of a field, for a filter's list. */
async function values(req, res) {
  res.json(await svc.filterValues(req.user, req.body));
}

/** POST /run { ...settings } -> the pivot. */
async function run(req, res) {
  res.json(await svc.runPivot(req.user, req.body));
}

function formatOf(raw) {
  const format = raw === undefined || raw === null ? 'csv' : raw;
  if (format !== 'csv' && format !== 'xlsx') throw bad('The format must be "csv" or "xlsx"');
  return format;
}

/** Sends the file; a failure before the first byte is a normal JSON error, a failure after it breaks the download. */
async function send(req, res, format, result, name, extra) {
  audit(req, 'export', 'weekly_pivot', extra.id || null, { ...extra, format, rows: result.rows.length });   // the name of the table and counts only, never a value of a row
  try {
    await svc.sendExport(res, format, result, name);
  } catch (e) {
    console.error('[weekly-pivot] sending the export failed:', e.message);
    if (!res.headersSent) throw e;
    res.destroy(e);
  }
}

/** POST /export { format, ...settings } -> the pivot as a CSV or XLSX file. */
async function exportPivot(req, res) {
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const format = formatOf(body.format);
  const result = await svc.runPivot(req.user, body);
  await send(req, res, format, result, result.rowField ? `${result.rowField.label}${result.columnField ? `-by-${result.columnField.label}` : ''}` : 'table', {});
}

/** GET /tables -> every saved table (shared by everybody who has the page), the inventories this user cannot open taken out. */
async function listTables(req, res) {
  res.json({ tables: await svc.listTables(req.user), canWrite: !!req.user.canWrite });
}

/** POST /tables { name, showOnReport, config } */
async function createTable(req, res) {
  const t = await svc.createTable(req.user, req.body);
  audit(req, 'create', 'weekly_pivot_table', t.id, { name: t.name, showOnReport: t.showOnReport });
  res.status(201).json(t);
}

/** PUT /tables/:id { name?, showOnReport?, config? } */
async function updateTable(req, res) {
  const t = await svc.updateTable(req.user, req.params.id, req.body);
  audit(req, 'update', 'weekly_pivot_table', t.id, { name: t.name, showOnReport: t.showOnReport });
  res.json(t);
}

/** DELETE /tables/:id */
async function deleteTable(req, res) {
  const row = await svc.deleteTable(req.user, req.params.id);
  audit(req, 'delete', 'weekly_pivot_table', row.id, { name: row.name });
  res.json({ ok: true });
}

/** GET /tables/:id/run -> the live result of a saved table (what the Report tab's card shows). */
async function runTable(req, res) {
  res.json(await svc.runSaved(req.user, req.params.id));
}

/** GET /tables/:id/export?format=csv|xlsx -> a saved table as a file. */
async function exportTable(req, res) {
  const format = formatOf(req.query.format);
  const { table, result } = await svc.runSaved(req.user, req.params.id);
  await send(req, res, format, result, table.name, { id: table.id, name: table.name });
}

module.exports = { gate, needWrite, inventories, fields, values, run, exportPivot, listTables, createTable, updateTable, deleteTable, runTable, exportTable };
