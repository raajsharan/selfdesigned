const router = require('express').Router();
const c = require('../controllers/overviewController');
const { authenticate, requirePageAccess } = require('../middleware/auth');
const h = require('../utils/asyncHandler');

// Only GETs that read data, so every role that may open the page may use them (requirePageAccess only checks the page key for a GET).
router.use(authenticate, requirePageAccess('overview'));

router.get('/inventory', h(c.inventory));
router.get('/infrastructure', h(c.infrastructure));

module.exports = router;
