// Administration > Asset Transfer. Everything needs the 'admin-asset-transfer' page; the POSTs also need write permission (requirePageAccess), and every page named in a
// request must be a records page the user may open (the service checks it).
const router = require('express').Router();
const { body, query } = require('express-validator');
const c = require('../controllers/assetTransferController');
const { authenticate, requirePageAccess } = require('../middleware/auth');
const validate = require('../middleware/validate');
const { strict } = require('../middleware/limits');
const h = require('../utils/asyncHandler');
const { MAX_IDS } = require('../services/assetTransferService');

router.use(authenticate, requirePageAccess('admin-asset-transfer'));

const from = query('from').isString().isLength({ min: 1, max: 48 });
const filters = [query('q').optional().isString().isLength({ max: 100 }), query('location').optional().isString().isLength({ max: 200 })];
const pair = [body('from').isString().isLength({ min: 1, max: 48 }), body('to').isString().isLength({ min: 1, max: 48 }),
  body('ids').isArray({ min: 1, max: MAX_IDS }).withMessage(`Select between 1 and ${MAX_IDS} records`), body('ids.*').isInt({ min: 1, max: Number.MAX_SAFE_INTEGER })];

router.get('/pages', h(c.pages));
router.get('/records', from, ...filters, query('sort').optional().isString().isLength({ max: 16 }), query('order').optional().isIn(['asc', 'desc']), validate, h(c.records));
router.get('/select-all', from, ...filters, validate, h(c.selectAll));
router.get('/locations', from, validate, h(c.locations));
router.post('/preview', ...pair, validate, h(c.preview));
router.post('/commit', strict, ...pair, validate, h(c.commit));

module.exports = router;
