// Administration > Import Records: add the missing items of an existing records page from an Excel / CSV file, matched by IP address.
//   GET  /targets                                  the records pages the user may import into (read from the database on every call)
//   POST /verify?slug=<page>&compare=0|1           multipart: file, mapping (JSON, optional)               -> the plan; nothing is written
//   POST /commit?slug=<page>                       multipart: file, mapping (JSON, optional), rows (JSON)  -> saves the chosen rows
// Every route needs the page key admin-import-records; the POSTs also need write permission (requirePageAccess), and the target page must be one the user may open.
const express = require('express');
const { authenticate, requirePageAccess } = require('../middleware/auth');
const h = require('../utils/asyncHandler');
const ctl = require('../controllers/recordImportController');

const router = express.Router();
router.use(authenticate, requirePageAccess('admin-import-records'));
router.get('/targets', h(ctl.targets));
router.post('/verify', ctl.loadTarget, ctl.upload, h(ctl.verify));
router.post('/commit', ctl.loadTarget, ctl.upload, h(ctl.commit));

module.exports = router;
