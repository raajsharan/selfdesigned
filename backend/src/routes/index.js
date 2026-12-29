const express = require('express');
const { body, param, query } = require('express-validator');
const db = require('../config/db');
const { authenticate, authorize, requirePageAccess } = require('../middleware/auth');
const { getSetting, setSetting } = require('../services/settingsService');
const validate = require('../middleware/validate');
const { uploader } = require('../utils/upload');
const h = require('../utils/asyncHandler');
const pageRoutes = require('./pageRoutes');
const buildDiscoveryRouter = require('./discoveryRoutes');
const lookups = require('../controllers/lookupControllers');
const serverModels = require('../controllers/serverModelController');
const life = require('../controllers/lifecycleControllers');
const rep = require('../controllers/reportControllers');
const ec = require('../controllers/endpointCentralController');
const tenable = require('../controllers/tenableController');
const nessus = require('../controllers/nessusController');
const meDeploy = require('../controllers/meDeployController');
const backup = require('../controllers/backupController');
const { strict } = require('../middleware/limits');

const api = express.Router();
const auth = authenticate;
const intId = param('id').isInt({ min: 1 });
const adminOnly = authorize('superadmin', 'admin');

api.get('/health', h(async (req, res) => { await db.query('SELECT 1'); res.json({ ok: true }); }));
api.get('/branding', h(lookups.getBranding));                       // public: themes the login page
// Sidebar order: everyone reads it, only the superadmin changes it.
api.get('/nav-order', auth, h(async (req, res) => res.json((await getSetting('nav_order', { keys: [] })).keys)));
api.put('/nav-order', auth, authorize('superadmin'), body('keys').isArray({ max: 200 }), body('keys.*').isString().isLength({ max: 100 }), validate,
  h(async (req, res) => { await setSetting('nav_order', { keys: req.body.keys }); res.json(req.body.keys); }));
api.use('/auth', require('./authRoutes'));
api.use('/users', require('./userRoutes'));
api.use('/roles', require('./rolesRoutes'));

api.get('/hostname-pattern', auth, h(require('../controllers/hostnamePatternController').get));   // forms read it
api.get('/hostname-pattern/rename-jobs/:jobId', auth, h(require('../controllers/hostnamePatternController').renameJob));
api.put('/hostname-pattern', auth, requirePageAccess('admin-hostname-pattern'), body('order').isArray(), validate, h(require('../controllers/hostnamePatternController').put));
api.post('/hostname-pattern/locations', auth, requirePageAccess('admin-hostname-pattern'), body('name').isString().isLength({ min: 1, max: 255 }), validate, h(require('../controllers/hostnamePatternController').addLocation));
api.use('/field-library', require('./fieldLibraryRoutes'));
api.use('/pages', pageRoutes.designer);          // designing pages
api.use('/p/:slug', pageRoutes.data);            // records / rows of one designed page
api.use('/vmware', buildDiscoveryRouter('vmware'));
api.use('/proxmox', buildDiscoveryRouter('proxmox'));
api.use('/hyperv', buildDiscoveryRouter('hyperv'));
api.use('/hyperv-collect-test', require('./hypervCollectTestRoutes'));
api.use('/migration', require('./migrationRoutes'));
api.use('/report-builder', require('./reportBuilderRoutes'));
api.use('/overview', require('./overviewRoutes'));   // the Overview Dashboard: gated by the 'overview' page, every figure again by the page it comes from
api.use('/record-import', require('./recordImportRoutes'));
api.use('/asset-transfer', require('./assetTransferRoutes'));
api.use('/password-export', require('./passwordExportRoutes'));
api.use('/reports/weekly-pivot', require('./weeklyPivotRoutes'));
api.use('/reports/weekly-status', require('./weeklyStatusRoutes'));

// ---- lifecycle
api.get('/decommissioned', auth, requirePageAccess('decommissioned'), h(life.decommissionedList));
api.post('/decommissioned/:id/reactivate', auth, requirePageAccess('decommissioned'), intId, validate, h(life.reactivate));
api.get('/recycle-bin', auth, requirePageAccess('recycle-bin'), h(life.recycleList));
api.post('/recycle-bin/:id/restore', auth, requirePageAccess('recycle-bin'), intId, validate, h(life.recycleRestore));
api.delete('/recycle-bin/:id', auth, requirePageAccess('recycle-bin'), adminOnly, intId, validate, h(life.recyclePurge));
api.post('/recycle-bin/purge', strict, auth, requirePageAccess('recycle-bin'), adminOnly, body('ids').isArray({ min: 1, max: 500 }), body('ids.*').isInt({ min: 1, max: Number.MAX_SAFE_INTEGER }), validate, h(life.recyclePurgeMany));   // select and delete several for good
api.get('/search', auth, requirePageAccess('search'), query('q').isString().isLength({ min: 2, max: 100 }), validate, h(life.search));

// ---- reports
api.get('/dashboard', auth, requirePageAccess('dashboard'), h(rep.dashboard));
api.get('/reports/weekly', auth, requirePageAccess('weekly-report'), h(rep.weeklyReport));
api.get('/reports/weekly/csv', auth, requirePageAccess('weekly-report'), h(rep.weeklyReportCsv));
api.get('/data-health', auth, requirePageAccess('data-health'), h(rep.dataHealth));
api.get('/reconcile', auth, requirePageAccess('reconcile'), h(rep.reconcile));
api.get('/compliance-config', auth, h(rep.getCompliance));
api.put('/compliance-config', auth, requirePageAccess('admin-compliance'), body('report_day').optional().isInt({ min: 0, max: 6 }), validate, h(rep.putCompliance));

// ---- admin lookups
const crud = (path, page, c, rules = []) => {
  api.get(path, auth, h(c.list));           // read-only data feeds forms everywhere
  api.post(path, auth, requirePageAccess(page), ...rules, validate, h(c.create));
  api.put(`${path}/:id`, auth, requirePageAccess(page), intId, validate, h(c.update));
  api.delete(`${path}/:id`, auth, requirePageAccess(page), intId, validate, h(c.remove));
};
crud('/department-tag-ranges', 'admin-tag-ranges', lookups.tagRanges, [body('department').isString().trim().notEmpty(), body('range_start').isInt({ min: 0 }), body('range_end').isInt({ min: 0 }), body('sort_order').optional().isInt({ min: 0, max: 100000 }), body('is_active').optional().isBoolean()]);
api.get('/dropdowns', auth, h(lookups.dropdownsMap));
api.get('/dropdowns/all', auth, requirePageAccess('admin-dropdowns'), h(lookups.dropdownCrud.list));
api.post('/dropdowns', auth, requirePageAccess('admin-dropdowns'), body('category').matches(/^[a-z_]{2,64}$/), body('value').isString().trim().notEmpty().isLength({ max: 255 }), validate, h(lookups.dropdownCrud.create));
api.put('/dropdowns/:id', auth, requirePageAccess('admin-dropdowns'), intId, validate, h(lookups.dropdownCrud.update));
api.delete('/dropdowns/category/:name', auth, requirePageAccess('admin-dropdowns'), param('name').matches(/^[a-z_]{2,64}$/), validate, h(lookups.dropdownCategoryRemove));
api.delete('/dropdowns/:id', auth, requirePageAccess('admin-dropdowns'), intId, validate, h(lookups.dropdownCrud.remove));

const smRules = [body('manufacturer').isString().trim().notEmpty().isLength({ max: 128 }), body('model_name').isString().trim().notEmpty().isLength({ max: 255 }), body('description').optional({ nullable: true }).isString().isLength({ max: 2000 })];
api.get('/server-models', auth, requirePageAccess('admin-server-models'), h(serverModels.list));
api.post('/server-models', auth, requirePageAccess('admin-server-models'), ...smRules, validate, h(serverModels.create));
api.put('/server-models/:id', auth, requirePageAccess('admin-server-models'), intId, ...smRules, validate, h(serverModels.update));
api.delete('/server-models/:id', auth, requirePageAccess('admin-server-models'), intId, validate, h(serverModels.remove));

// The fields of the discovery "Add to inventory" dialog (the dialog itself reads them through the discovery routes).
const addFields = require('../controllers/addFieldsController');
api.get('/add-fields', auth, requirePageAccess('admin-add-fields'), h(addFields.get));
api.put('/add-fields', auth, requirePageAccess('admin-add-fields'), body('fields').isArray({ min: 1, max: 100 }), body('fields.*.key').isString().isLength({ max: 40 }), body('fields.*.label').optional({ nullable: true }).isString().isLength({ max: 200 }),
  body('fields.*.enabled').optional().isBoolean(), body('fields.*.required').optional().isBoolean(), validate, h(addFields.put));
api.delete('/add-fields', auth, requirePageAccess('admin-add-fields'), h(addFields.reset));

api.put('/branding', auth, requirePageAccess('admin-branding'), body('app_name').optional().isString().isLength({ max: 64 }), validate, h(lookups.putBranding));
api.get('/teams-notification', auth, requirePageAccess('admin-teams'), h(lookups.getTeams));
api.put('/teams-notification', auth, requirePageAccess('admin-teams'), body('enabled').optional().isBoolean(), body('webhook_url').optional().isString().isLength({ max: 2000 }), validate, h(lookups.putTeams));
api.post('/teams-notification/test', auth, requirePageAccess('admin-teams'), h(lookups.testTeams));
api.get('/audit', auth, requirePageAccess('admin-audit'), h(lookups.auditList));

// ---- ManageEngine Endpoint Central
const ecPage = [auth, requirePageAccess('endpoint-central')]; const ecCfg = [auth, requirePageAccess('admin-endpoint-central')];
api.get('/endpoint-central', ...ecPage, h(ec.computers));
api.get('/endpoint-central/groups', ...ecPage, h(ec.groups));
api.get('/endpoint-central/groups/sync', ...ecPage, h(ec.syncState));
api.post('/endpoint-central/groups/sync', ...ecPage, body('force').optional().isBoolean(), validate, h(ec.syncStart));
api.put('/endpoint-central/groups/auto-sync', ...ecPage, body('enabled').isBoolean(), body('interval_minutes').optional().isInt({ min: 15, max: 10080 }), validate, h(ec.putAutoSync));
api.get('/endpoint-central/groups/:id/members', ...ecPage, intId, validate, h(ec.groupMembers));
api.get('/endpoint-central/staged', ...ecPage, query('status').optional().isIn(['1', '2', '3']), validate, h(ec.staged));
api.get('/endpoint-central/staged-computers', ...ecPage, h(ec.stagedComputers));
api.get('/endpoint-central/software', ...ecPage, h(ec.software));
api.get('/endpoint-central/config', ...ecCfg, h(ec.getConfig));
api.put('/endpoint-central/config', ...ecCfg, body('base_url').optional().isString().isLength({ max: 500 }), body('auth_mode').optional().isIn(['apikey', 'credentials']), validate, h(ec.putConfig));
api.post('/endpoint-central/test', ...ecCfg, h(ec.test));
api.post('/endpoint-central/login', ...ecCfg, h(ec.login));
api.post('/endpoint-central/login/otp', ...ecCfg, body('otp').matches(/^\d{6}$/).withMessage('Enter the 6-digit code'), validate, h(ec.otp));
api.get('/software-status', auth, requirePageAccess('software-status'), h(ec.softwareStatus));

// ---- Tenable & Nessus
const tenablePage = [auth, requirePageAccess('tenable')];
api.get('/tenable/report', ...tenablePage, h(tenable.report));
api.get('/tenable/report/csv', ...tenablePage, h(tenable.reportCsv));
api.post('/tenable/import', ...tenablePage, adminOnly, uploader(['xlsx'], 25).single('file'), h(tenable.import));
const nessusPage = [auth, requirePageAccess('nessus-status')];
api.get('/nessus-status', ...nessusPage, h(nessus.list));
api.get('/nessus-status/config', ...nessusPage, adminOnly, h(nessus.getConfig));
api.put('/nessus-status/config', ...nessusPage, adminOnly, h(nessus.putConfig));
// The Windows setup file (.msi or .exe): sign-in, page access and admin are checked before the upload is read.
api.post('/nessus-status/windows-installer', strict, ...nessusPage, adminOnly, nessus.installerUpload, h(nessus.uploadInstaller));
api.delete('/nessus-status/windows-installer', strict, ...nessusPage, adminOnly, h(nessus.removeInstaller));
const nessusItems = [body('items').isArray({ min: 1, max: 200 }), body('items.*.source').isString(), body('items.*.id').isInt({ min: 1 })];
api.post('/nessus-status/preview', ...nessusPage, adminOnly, ...nessusItems, validate, h(nessus.preview));
api.post('/nessus-status/jobs', strict, ...nessusPage, adminOnly, ...nessusItems, body('mode').isIn(['verify', 'install']), body('options').optional().isObject(), validate, h(nessus.startJob));
api.get('/nessus-status/jobs/:jobId', ...nessusPage, adminOnly, h(nessus.getJob));
api.get('/nessus-status/jobs/:jobId/log', ...nessusPage, adminOnly, h(nessus.jobLog));
api.put('/nessus-status/:source/:id', ...nessusPage, intId, body('installed').isBoolean(), validate, h(nessus.setStatus));
const mePage = [auth, requirePageAccess('software-status')];
api.get('/software-status/config', ...mePage, adminOnly, h(meDeploy.getConfig));
api.put('/software-status/config', ...mePage, adminOnly, h(meDeploy.putConfig));
// The setup files of a location (Linux .bin + serverinfo.json, Windows .exe): sign-in, page access and admin are checked before the upload is read.
api.post('/software-status/installers', strict, ...mePage, adminOnly, meDeploy.installerUpload, h(meDeploy.uploadInstaller));
api.delete('/software-status/installers', strict, ...mePage, adminOnly, body('location').isString().isLength({ min: 1, max: 128 }), body('kind').isIn(['linux_bin', 'linux_json', 'windows_exe']), validate, h(meDeploy.removeInstaller));
api.post('/software-status/preview', ...mePage, adminOnly, ...nessusItems, validate, h(meDeploy.preview));
api.post('/software-status/jobs', strict, ...mePage, adminOnly, ...nessusItems, body('mode').isIn(['verify', 'install']), body('options').optional().isObject(), validate, h(meDeploy.startJob));
api.get('/software-status/jobs/:jobId', ...mePage, adminOnly, h(meDeploy.getJob));
api.get('/software-status/jobs/:jobId/log', ...mePage, adminOnly, h(meDeploy.jobLog));

// ---- ESXi utilization: capacity and usage of the discovered ESXi hosts, by department
const esxiPage = [auth, requirePageAccess('esxi-utilization')];
api.get('/esxi-utilization', ...esxiPage, h(require('../controllers/esxiUtilizationController').get));
api.get('/esxi-utilization/csv', ...esxiPage, h(require('../controllers/esxiUtilizationController').csv));
api.post('/esxi-utilization/refresh', strict, ...esxiPage, h(require('../controllers/esxiUtilizationController').refresh));   // registers missing ESXi records and discovers every VMware server (write access)

// ---- MAC -> IP mapping files (read by the MAC lookup tab; managed here)
const macPage = [auth, requirePageAccess('admin-mac-mapping')];
api.get('/mac-mapping', ...macPage, h(require('../controllers/macMappingController').list));
api.post('/mac-mapping/files', strict, ...macPage, uploader(['xlsx', 'csv'], 20).single('file'), h(require('../controllers/macMappingController').upload));
api.delete('/mac-mapping/files/:id', ...macPage, intId, validate, h(require('../controllers/macMappingController').remove));
api.delete('/mac-mapping/files', ...macPage, adminOnly, h(require('../controllers/macMappingController').clear));

// ---- Backup & restore
const bk = [auth, requirePageAccess('admin-backup'), adminOnly, strict];
api.get('/backup', ...bk, h(backup.tables));
api.get('/backup/csv/:table', ...bk, h(backup.csvTable));
api.post('/backup/run', ...bk, h(backup.run));
api.put('/backup/schedule', ...bk, h(backup.putSchedule));
api.post('/backup/csv/:table', ...bk, uploader(['csv'], 50).single('file'), h(backup.restoreUpload));
api.post('/backup/restore/:id', ...bk, intId, validate, h(backup.restoreHistory));

// ---- user page control is mounted under /users/page-control (see userRoutes)
module.exports = api;
