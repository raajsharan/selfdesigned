const express = require('express');
const { body, param, query } = require('express-validator');
const build = require('../controllers/discoveryController');
const { authenticate, requirePageAccess } = require('../middleware/auth');
const validate = require('../middleware/validate');
const h = require('../utils/asyncHandler');

const id = param('id').isInt({ min: 1 });
const { HOST_RE, blockedHost } = require('../utils/hostName');   // a plain host name or IPv4 address, never loopback / link-local
const hostRule = body('host').optional().isString().trim().isLength({ min: 1, max: 255 }).custom((h) => HOST_RE.test(h) && !blockedHost(h)).withMessage('Enter a host name or IP address only (no http://, port or path; not localhost or a link-local address)');

module.exports = (typeKey) => {
  const c = build(typeKey);
  const r = express.Router();
  r.use(authenticate, requirePageAccess(typeKey));

  const serverRules = [body('name').optional().isString().trim().isLength({ min: 1, max: 128 }), hostRule, body('port').optional({ nullable: true }).isInt({ min: 1, max: 65535 }),
    body('verify_ssl').optional().isBoolean(), body('enabled').optional().isBoolean(), body('collect_via').optional().isIn(['ansible', 'pwsh']),
    body('realm').optional({ values: 'falsy' }).isString().matches(/^[A-Za-z0-9_.-]{1,32}$/).withMessage('Realm: letters, digits, . _ - only'),
    body('username').optional({ values: 'falsy' }).isString().isLength({ max: 128 }), body('token_id').optional({ values: 'falsy' }).isString().isLength({ max: 255 })];
  r.get('/servers', h(c.servers.list));
  r.post('/servers', body('name').notEmpty(), body('host').notEmpty(), ...(typeKey === 'vmware' || typeKey === 'hyperv' ? [body('username').notEmpty()] : []), ...serverRules, validate, h(c.servers.create));
  r.put('/servers/:id', id, ...serverRules, validate, h(c.servers.update));
  r.delete('/servers/:id', id, validate, h(c.servers.remove));
  r.post('/servers/:id/test', id, validate, h(c.servers.test));
  // Proxmox: the address of a node discovery could not read, typed in by hand (the Add dialog), or cleared again with an empty ip_address
  if (typeKey === 'proxmox') r.put('/node-address', body('server_id').isInt({ min: 1 }), body('remote').optional({ values: 'falsy' }).isString().isLength({ max: 128 }), body('node').isString().trim().isLength({ min: 1, max: 128 }),
    body('ip_address').optional({ values: 'falsy' }).isString().isLength({ max: 64 }), validate, h(c.setNodeAddress));

  // Register the hosts already in the inventory whose OS Type belongs to this discovery (the same thing that happens when such a record is saved).
  r.post('/sync-records', h(async (req, res) => {
    const out = await require('../services/discoveryRegistrationService').syncExisting(req, typeKey, { applyAddresses: true });
    require('../services/auditService').audit(req, 'sync_records', typeKey, null, { checked: out.checked, created: out.created, updated: out.updated });
    res.json(out);
  }));
  r.post('/discover', h(c.discover));
  r.post('/discover/:serverId', param('serverId').isInt({ min: 1 }), validate, h(c.discover));
  r.get('/schedule', h(c.schedule.get));
  r.put('/schedule', body('enabled').isBoolean(), body('interval_minutes').optional().isInt({ min: 15, max: 10080 }), validate, h(c.schedule.put));

  r.get('/vms', query('page').optional().isInt({ min: 1 }), query('pageSize').optional().isInt({ min: 1, max: 500 }), query('vm_type').optional().isIn(['qemu', 'lxc']), validate, h(c.list));
  r.get('/vms/export', h(c.exportCsv));
  r.patch('/vms/:id', id, validate, h(c.editVm));
  r.get('/vms/:id/inventory-defaults', id, validate, h(c.inventoryDefaults));
  r.post('/vms/:id/add-to-inventory', id, validate, h(c.addToInventory));
  r.get('/dashboard', h(c.dashboard));
  r.get('/drift', h(c.drift));
  r.get('/topology', h(c.topology));
  r.get('/snapshots', h(c.snapshots));
  r.get('/stale', h(c.stale));
  r.get('/filled', query('page').optional().isInt({ min: 1 }), query('pageSize').optional().isInt({ min: 1, max: 500 }), query('ip').optional().isIn(['missing', 'mapped', 'discovered']), validate, h(c.filled));
  r.get('/filled/csv', query('ip').optional().isIn(['missing', 'mapped', 'discovered']), validate, h(c.filledCsv));
  r.post('/filled/apply', body('server_id').optional().isInt({ min: 1 }), validate, h(c.filledApply));
  const macQ = [query('page').optional().isInt({ min: 1 }), query('pageSize').optional().isInt({ min: 1, max: 500 }), query('match').optional().isIn(['matched', 'unmatched']), query('power').optional().isIn(['on', 'off']),
    query('server_id').optional().isInt({ min: 1 }), query('q').optional().isString().isLength({ max: 200 }), query('host').optional().isString().isLength({ max: 255 })];
  r.get('/mac-table', ...macQ, validate, h(c.macTable));
  r.get('/mac-table/csv', ...macQ, validate, h(c.macTableCsv));
  r.get('/mac-lookup', query('mac').isString().isLength({ min: 6, max: 40 }), validate, h(c.macLookup));
  return r;
};
