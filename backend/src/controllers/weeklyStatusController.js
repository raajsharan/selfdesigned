// Weekly Report > Weekly Status Report / Update Weekly Status: the HTTP side. The work is in services/weeklyStatus/ (see index.js).
// Every write is audited with ids and sizes only: the text of a section is never written to the audit log.
const svc = require('../services/weeklyStatus');
const { audit } = require('../services/auditService');
const { bad, notFound } = require('../utils/httpError');

const body = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

/** The signed-in user must hold the Weekly Report page. Own gate (not requirePageAccess), like the Pivot Table: reading must never need write access. */
function gate(req, res, next) {
  if (!req.user.pages.has('weekly-report')) return res.status(403).json({ error: 'You do not have access to this page' });
  next();
}

/** Everything that changes something needs write permission. */
function needWrite(req, res, next) {
  if (!req.user.canWrite) return res.status(403).json({ error: 'Read-only access' });
  next();
}

/** Deleting a saved report is for an administrator only: a snapshot is a record for future reference. */
function adminOnly(req, res, next) {
  if (!svc.isAdmin(req.user)) return res.status(403).json({ error: 'Only an administrator can delete a saved report' });
  next();
}

const idOf = (req) => { const id = svc.parseId(req.params.id); if (id === null) throw notFound('Not found'); return id; };

/** GET /?snapshot=<id>&pages=<slug,slug> -> the report, live or a saved week, for this user. */
async function report(req, res) {
  res.json(await svc.report(req.user, { snapshot: req.query.snapshot, pages: req.query.pages }));
}

/** GET /snapshots -> the saved weeks, newest first, and when the next automatic save is. */
async function listSnapshots(req, res) {
  res.json(await svc.listSnapshots());
}

/**
 * POST /snapshots { replace? } -> saves the report as it is now, dated today. 409 when today already has one and replace is not true. Replacing removes a saved report, so, like
 * DELETE /snapshots/:id, only an administrator may (403 for anybody else, nothing is changed); the audit row names the report that was replaced.
 */
async function createSnapshot(req, res) {
  const b = body(req);
  if (b.replace !== undefined && typeof b.replace !== 'boolean') throw bad('"replace" must be true or false');
  const r = await svc.saveSnapshotNow(req.user, { replace: b.replace === true });
  if (r.exists) return res.status(409).json({ error: `A snapshot dated ${r.exists.week_date} already exists. Save with replace to replace it.`, exists: true, snapshot: r.exists });
  const was = r.replaced_snapshot;
  audit(req, r.replaced ? 'replace' : 'create', 'weekly_status_snapshot', r.snapshot.id, {
    week_date: r.snapshot.week_date, source: 'manual', replaced: r.replaced, sections: r.sections, size_bytes: r.size,
    ...(was ? { replaced_snapshot: { id: was.id, source: was.source, saved_at: was.saved_at, saved_by: was.saved_by } } : {}),
  });
  res.status(201).json(r.snapshot);
}

/** DELETE /snapshots/:id (administrator) */
async function deleteSnapshot(req, res) {
  const row = await svc.deleteSnapshot(idOf(req));
  audit(req, 'delete', 'weekly_status_snapshot', req.params.id, { week_date: row.week_date, source: row.source });
  res.json({ ok: true });
}

/** GET /sections -> the sections in order, and the kinds of automatic figures that can be added. */
async function listSections(req, res) {
  res.json({ sections: await svc.listSections(), auto_types: svc.AUTO_TYPES });
}

/** POST /sections { title, kind, auto_type? } */
async function createSection(req, res) {
  const s = await svc.createSection(req.user, req.body);
  audit(req, 'create', 'weekly_status_section', s.id, { kind: s.kind, auto_type: s.auto_type, title_length: s.title.length, content_length: s.content.length });
  res.status(201).json(s);
}

/** PUT /sections/order { ids } -> the new order. */
async function reorderSections(req, res) {
  const n = await svc.reorderSections(body(req).ids);
  audit(req, 'reorder', 'weekly_status_section', null, { count: n });
  res.json({ ok: true });
}

/** PUT /sections/:id { title?, content?, expected_updated_at? } -> the section; 409 { error, current } when somebody changed it since the caller loaded it. */
async function updateSection(req, res) {
  const r = await svc.updateSection(req.user, idOf(req), req.body);
  if (r.conflict) return res.status(409).json({ error: 'This section was changed by somebody else after you opened it. Reload it to see their version.', current: r.conflict });
  const s = r.section;
  audit(req, 'update', 'weekly_status_section', s.id, { changed: Object.keys(r.changed).filter((k) => r.changed[k]), title_length: s.title.length, content_length: s.content.length });
  res.json(s);
}

/** DELETE /sections/:id */
async function deleteSection(req, res) {
  const row = await svc.deleteSection(idOf(req));
  audit(req, 'delete', 'weekly_status_section', req.params.id, { kind: row.kind, auto_type: row.auto_type, title_length: row.title_length, content_length: row.content_length });
  res.json({ ok: true });
}

/** GET /settings */
async function getSettings(req, res) {
  res.json(await svc.getSettings());
}

/** PUT /settings { enabled?, day?, hour?, report_title?, team_label? } -> the settings as stored. */
async function putSettings(req, res) {
  const s = await svc.saveSettings(req.body);
  audit(req, 'update', 'weekly_status_settings', null, { enabled: s.enabled, day: s.day, hour: s.hour, title_length: s.report_title.length, team_label_length: s.team_label.length });
  res.json(s);
}

module.exports = { gate, needWrite, adminOnly, report, listSnapshots, createSnapshot, deleteSnapshot, listSections, createSection, reorderSections, updateSection, deleteSection, getSettings, putSettings };
