// HTTP side of Administration > Export Passwords: the saved passwords of several records pages in one Excel file (the work is in services/passwordExportService.js).
const db = require('../config/db');
const { pageKey } = require('../config/pages');
const { SLUG_RE, getPageBySlug } = require('../services/pageService');
const svc = require('../services/passwordExportService');
const { bad, forbidden } = require('../utils/httpError');

/** The records pages the user may open that hold at least one password field, with their counts. Read from the database on every call: a page designed later is listed by itself. */
exports.targets = async (req, res) => {
  const { rows: pages } = await db.query("SELECT id, slug, title, icon, config FROM inventory_pages WHERE kind = 'records' ORDER BY sort_order, id");
  const mine = pages.filter((p) => req.user.pages.has(pageKey(p.slug)) && svc.hasPasswords(p));
  const counts = mine.length
    ? (await db.query(`SELECT page_id, COUNT(*)::int AS records, COUNT(*) FILTER (WHERE is_decommissioned)::int AS decommissioned,
                              COUNT(*) FILTER (WHERE secrets <> '{}'::jsonb)::int AS with_password
                       FROM inventory_records WHERE page_id = ANY($1) AND is_deleted = FALSE GROUP BY page_id`, [mine.map((p) => p.id)])).rows
    : [];
  const byId = new Map(counts.map((c) => [c.page_id, c]));
  res.setHeader('Cache-Control', 'no-store');
  res.json(mine.map((p) => {
    const c = byId.get(p.id) || {};
    return { slug: p.slug, title: p.title, icon: p.icon, passwordFields: svc.passwordFields(p).map((f) => ({ key: f.key, label: f.label })),
      records: c.records || 0, decommissioned: c.decommissioned || 0, withPassword: c.with_password || 0 };
  }));
};

/** ?slugs=a,b (or slugs repeated) names the pages; ?show=active leaves out the decommissioned records (the default is all). Every page must be one the user may open. */
exports.download = async (req, res) => {
  const slugs = [...new Set([].concat(req.query.slugs ?? []).flatMap((s) => String(s).split(',')).map((s) => s.trim()).filter(Boolean))];
  if (!slugs.length) throw bad('Choose at least one list to export.');
  if (slugs.length > 100) throw bad('Choose at most 100 lists at a time.');
  const show = req.query.show === 'active' ? 'active' : 'all';
  const sheets = []; let used = 0;
  for (const slug of slugs) {
    if (!SLUG_RE.test(slug)) throw bad('A list name is not valid.');
    const page = await getPageBySlug(slug);                                              // 404 for an unknown page
    if (!req.user.pages.has(pageKey(page.slug))) throw forbidden(`You do not have access to ${page.title}.`);
    if (page.kind !== 'records') throw bad(`${page.title} is not a records page.`);
    if (!svc.hasPasswords(page)) throw bad(`${page.title} has no password field.`);
    let rows = [];
    if (used <= svc.MAX_ROWS) {                                                          // past the limit nothing more is read: the file is refused below
      rows = (await db.query(`SELECT * FROM inventory_records WHERE page_id = $1 AND is_deleted = FALSE${show === 'active' ? ' AND is_decommissioned = FALSE' : ''} ORDER BY id LIMIT ${svc.MAX_ROWS + 1 - used}`, [page.id])).rows;
      used += rows.length;
    }
    sheets.push({ page, rows });
  }
  await svc.sendWorkbook(req, res, sheets, {
    entity: 'password_export', filename: `inventory-passwords-${new Date().toISOString().slice(0, 10)}.xlsx`, meta: { show, requested: slugs },
  });
};
