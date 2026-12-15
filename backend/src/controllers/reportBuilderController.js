// Report Builder: the HTTP side. The work is in services/reportBuilder/engine.js; the data sources come from services/reportBuilder/registry.js.
const engine = require('../services/reportBuilder/engine');
const { audit } = require('../services/auditService');
const { bad } = require('../utils/httpError');

const registry = () => require('../services/reportBuilder/registry');   // loaded per call: the registry reads the database for the designed pages

/** The sources of a request, resolved by the registry (400 unknown, 403 not allowed for this user). */
async function sourcesOf(req, body, { min }) {
  const keys = engine.parseSourceKeys(body.sources, { min });
  return { keys, sources: keys.length ? await registry().resolve(req.user, keys) : [] };
}

/** The signed-in user must hold the Report Builder page. Own gate (not requirePageAccess): the endpoints are POST but write nothing, so read-only users may use them. */
function gate(req, res, next) {
  if (!req.user.pages.has('report-builder')) return res.status(403).json({ error: 'You do not have access to this page' });
  next();
}

/** POST /describe  { sources: [] }  ->  the sources this user may pick, and the merged fields of the picked ones. */
async function describe(req, res) {
  const body = engine.requireBody(req.body);
  const { sources } = await sourcesOf(req, body, { min: 0 });
  const available = (await registry().listAvailable(req.user)).map(engine.availableEntry);
  res.json({ available, ...engine.describeSources(sources) });
}

/** POST /run  ->  a table page, a chart's rows or a pivot. */
async function run(req, res) {
  const body = engine.requireBody(req.body);
  const { sources } = await sourcesOf(req, body, { min: 1 });
  res.json(await engine.run(sources, body));
}

/** POST /values  ->  the distinct values of a text field, for the filter drop-downs. */
async function values(req, res) {
  const body = engine.requireBody(req.body);
  const { sources } = await sourcesOf(req, body, { min: 1 });
  res.json(await engine.values(sources, body));
}

/** POST /export  ->  the report as a CSV or XLSX download. */
async function exportReport(req, res) {
  const body = engine.requireBody(req.body);
  const format = body.format === undefined || body.format === null ? 'csv' : body.format;
  if (format !== 'csv' && format !== 'xlsx') throw bad('The format must be "csv" or "xlsx"');
  const { keys, sources } = await sourcesOf(req, body, { min: 1 });
  const exported = await engine.exportData(sources, body);   // runs the whole report before anything is sent, so a failure is still a normal JSON error
  audit(req, 'export', 'report-builder', null, { sources: keys, viz: exported.viz, format, rows: exported.rowCount });   // counts only, never row values
  try {
    await engine.sendExport(res, format, exported, engine.reportFileName(keys, format));
  } catch (e) {
    console.error('[report-builder] sending the export failed:', e.message);
    if (!res.headersSent) throw e;
    res.destroy(e);   // the file is half sent: the only honest answer is a broken download
  }
}

module.exports = { gate, describe, run, values, exportReport };
