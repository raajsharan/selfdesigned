// HTTP side of Administration > Import Records (the work is in services/recordImportService.js).
const multer = require('multer');
const path = require('path');
const { pageKey } = require('../config/pages');
const { SLUG_RE, getPageBySlug } = require('../services/pageService');
const svc = require('../services/recordImportService');
const { bad, forbidden, HttpError } = require('../utils/httpError');

// What a browser sends for each kind of file (it varies: Windows says "application/vnd.ms-excel" for a .csv). The bytes are checked again when the file is read.
const MIME = {
  '.xlsx': ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/octet-stream', 'application/zip', 'application/x-zip-compressed'],
  '.csv': ['text/csv', 'application/csv', 'text/comma-separated-values', 'application/vnd.ms-excel', 'text/plain', 'application/octet-stream'],
};
const multipart = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: svc.MAX_BYTES, files: 1, fields: 8, fieldSize: 512 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (ext === '.xls') return cb(bad(svc.XLS_MSG));
    if (!MIME[ext]) return cb(bad(svc.TYPE_MSG));
    if (!MIME[ext].includes(String(file.mimetype || '').toLowerCase())) return cb(bad(`This is not a ${ext} file (the browser says ${String(file.mimetype).slice(0, 60)}).`));
    cb(null, true);
  },
}).single('file');

/** The upload: the size is judged from the header before a byte is read, and again while the file streams in. */
exports.upload = (req, res, next) => {
  if (Number(req.headers['content-length']) > svc.MAX_BYTES + 1024 * 1024) return next(new HttpError(413, 'The file is too large (at most 10 MB).'));
  multipart(req, res, (err) => {
    if (err && err.code === 'LIMIT_FILE_SIZE') return next(new HttpError(413, 'The file is too large (at most 10 MB).'));
    next(err);
  });
};

/** ?slug= names the target page: it must be a records page the user may open. This runs before the upload is read. */
exports.loadTarget = async (req, res, next) => {
  try {
    const slug = String(req.query.slug || '');
    if (!SLUG_RE.test(slug)) throw bad('Choose the list to import into.');
    const page = await getPageBySlug(slug);                                           // 404 for an unknown page
    if (!req.user.pages.has(pageKey(page.slug))) throw forbidden('You do not have access to this page');
    if (page.kind !== 'records') throw bad('Records can only be imported into a records page.');
    req.page = page; next();
  } catch (e) { next(e); }
};

exports.targets = async (req, res) => res.json(await svc.listTargets(req.user));

function mappingOf(body) {
  if (body.mapping === undefined || body.mapping === null || body.mapping === '') return null;
  let m; try { m = JSON.parse(body.mapping); } catch { throw bad('The column mapping is not valid.'); }
  if (!m || typeof m !== 'object' || Array.isArray(m)) throw bad('The column mapping is not valid.');
  return m;
}
function needFile(req) { if (!req.file) throw bad('Attach an .xlsx or .csv file in the "file" field.'); return req.file; }

exports.verify = async (req, res) => {
  const file = needFile(req);
  const out = await svc.verify(req.page, file.buffer, file.originalname, { mapping: mappingOf(req.body), compare: req.query.compare === '1' || req.query.compare === 'true' });
  res.setHeader('Cache-Control', 'no-store');
  res.json({ target: { slug: req.page.slug, title: req.page.title }, ...out });
};

exports.commit = async (req, res) => {
  const file = needFile(req);
  let rows; try { rows = JSON.parse(req.body.rows); } catch { throw bad('Choose the rows to import.'); }
  if (!Array.isArray(rows) || !rows.length) throw bad('Choose at least one row to import.');
  if (rows.length > svc.MAX_ROWS) throw bad(`At most ${svc.MAX_ROWS} rows can be imported at a time.`);
  if (!rows.every((n) => Number.isInteger(n) && n >= 1 && n <= 2000000)) throw bad('The row numbers are not valid.');
  const out = await svc.commit(req, req.page, file.buffer, file.originalname, { mapping: mappingOf(req.body), rows: [...new Set(rows)] });
  res.setHeader('Cache-Control', 'no-store');
  res.json({ target: { slug: req.page.slug, title: req.page.title }, ...out });
};
