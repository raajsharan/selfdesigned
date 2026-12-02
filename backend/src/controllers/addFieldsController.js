// Administration > Add-to-Inventory Fields: which details the "Add" dialog of VMware / Proxmox Discovery asks for and pushes into a records page.
const svc = require('../services/addFieldsService');
const { audit } = require('../services/auditService');

exports.get = async (req, res) => res.json(await svc.describe());

exports.put = async (req, res) => {
  await svc.save(req.body.fields);
  audit(req, 'update', 'add_inventory_fields', null, { shown: req.body.fields.filter((f) => f.enabled !== false).length });
  res.json(await svc.describe());
};

exports.reset = async (req, res) => {
  await svc.reset();
  audit(req, 'update', 'add_inventory_fields', null, { reset: true });
  res.json(await svc.describe());
};
