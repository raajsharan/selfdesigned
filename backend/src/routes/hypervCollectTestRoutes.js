// Administration > Hyper-V Collect Test. Needs the 'admin-hyperv-collect' page and write permission (it contacts a host with the login it is given).
const router = require('express').Router();
const { body } = require('express-validator');
const c = require('../controllers/hypervCollectTestController');
const { authenticate, requirePageAccess } = require('../middleware/auth');
const validate = require('../middleware/validate');
const { strict } = require('../middleware/limits');
const h = require('../utils/asyncHandler');
const { HOST_RE, blockedHost } = require('../utils/hostName');   // a plain host name or IPv4 address, never loopback / link-local

router.use(authenticate, requirePageAccess('admin-hyperv-collect'));

router.post('/collect', strict,
  body('host').isString().trim().isLength({ min: 1, max: 255 }).custom((v) => HOST_RE.test(v) && !blockedHost(v)).withMessage('Enter a host name or IP address only (no http://, port or path; not localhost or a link-local address)'),
  body('username').isString().trim().isLength({ min: 1, max: 128 }).withMessage('Username is required'),
  body('password').isString().isLength({ min: 1, max: 256 }).withMessage('Password is required'),
  body('domain').optional({ values: 'falsy' }).isString().trim().matches(/^[A-Za-z0-9._-]{1,128}$/).withMessage('Domain: letters, digits, . _ - only'),
  validate, h(c.collect));

module.exports = router;
