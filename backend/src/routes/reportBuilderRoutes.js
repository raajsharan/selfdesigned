const router = require('express').Router();
const c = require('../controllers/reportBuilderController');
const { authenticate } = require('../middleware/auth');
const { strict } = require('../middleware/limits');
const h = require('../utils/asyncHandler');

// Everything here is a POST that only reads data (the report spec is the body), so read-only users may use it: the gate is the 'report-builder' page,
// and every data source is gated again by the page it belongs to (registry.resolve).
router.use(authenticate, c.gate);

router.post('/describe', h(c.describe));
router.post('/run', h(c.run));
router.post('/values', h(c.values));
router.post('/export', strict, h(c.exportReport));   // a whole data set at once: the stricter rate limit of the other bulk actions

module.exports = router;
