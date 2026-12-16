// Weekly Report > Weekly Status Report and Update Weekly Status (mounted at /api/reports/weekly-status).
const router = require('express').Router();
const c = require('../controllers/weeklyStatusController');
const { authenticate } = require('../middleware/auth');
const { strict } = require('../middleware/limits');
const h = require('../utils/asyncHandler');

// Every route needs a sign-in and the 'weekly-report' page; reading needs nothing more. Everything that changes something also needs write permission (c.needWrite).
// What the report shows of an inventory is decided again, per user, by the page keys of that inventory (service): the page gate does not grant any inventory.
router.use(authenticate, c.gate);

router.get('/', h(c.report));

router.get('/snapshots', h(c.listSnapshots));
router.post('/snapshots', strict, c.needWrite, h(c.createSnapshot));   // collects every figure at once: the stricter rate limit of the other heavy actions
router.delete('/snapshots/:id', c.needWrite, c.adminOnly, h(c.deleteSnapshot));

router.get('/sections', h(c.listSections));
router.post('/sections', c.needWrite, h(c.createSection));
router.put('/sections/order', c.needWrite, h(c.reorderSections));   // declared before /sections/:id so "order" is not read as an id
router.put('/sections/:id', c.needWrite, h(c.updateSection));
router.delete('/sections/:id', c.needWrite, h(c.deleteSection));

router.get('/settings', h(c.getSettings));
router.put('/settings', c.needWrite, h(c.putSettings));

module.exports = router;
