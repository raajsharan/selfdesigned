// Weekly Report > Pivot Table (mounted at /api/reports/weekly-pivot).
const router = require('express').Router();
const c = require('../controllers/weeklyPivotController');
const { authenticate } = require('../middleware/auth');
const { strict } = require('../middleware/limits');
const h = require('../utils/asyncHandler');

// Running a pivot, loading the fields and values and exporting only read data (the settings travel in the body), so every gate here is the 'weekly-report' page and nothing more:
// a read-only user may use them. Only saving, changing and deleting a saved table needs write permission (c.needWrite). Every inventory is gated again by its own page (service).
router.use(authenticate, c.gate);

router.get('/inventories', h(c.inventories));
router.post('/fields', h(c.fields));
router.post('/values', h(c.values));
router.post('/run', h(c.run));
router.post('/export', strict, h(c.exportPivot));   // a whole table at once: the stricter rate limit of the other bulk actions

router.get('/tables', h(c.listTables));
router.post('/tables', c.needWrite, h(c.createTable));
router.put('/tables/:id', c.needWrite, h(c.updateTable));
router.delete('/tables/:id', c.needWrite, h(c.deleteTable));
router.get('/tables/:id/run', h(c.runTable));
router.get('/tables/:id/export', strict, h(c.exportTable));

module.exports = router;
