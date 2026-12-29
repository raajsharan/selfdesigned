// Administration > Export Passwords: the saved passwords of several records pages in one Excel file.
//   GET /targets                                the records pages the user may open that hold a password field, with their counts (read from the database on every call)
//   GET /download?slugs=a,b&show=all|active     the Excel file, passwords in plain text; the export is written to the audit log first and is refused when that fails
// Every route needs the page key admin-export-passwords AND the permission to view passwords (the same as revealing one: the "can view passwords" flag or the superadmin),
// and the download is rate-limited like a reveal. Each page asked for must be one the user may open.
const express = require('express');
const { authenticate, requirePageAccess, requirePasswordAccess } = require('../middleware/auth');
const { strict } = require('../middleware/limits');
const h = require('../utils/asyncHandler');
const ctl = require('../controllers/passwordExportController');

const router = express.Router();
router.use(authenticate, requirePageAccess('admin-export-passwords'), requirePasswordAccess);
router.get('/targets', h(ctl.targets));
router.get('/download', strict, h(ctl.download));

module.exports = router;
