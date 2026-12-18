// Administration > Hyper-V Collect Test (see services/hypervWmiCollect.js). Credentials come with the request and are used for it alone.
const svc = require('../services/hypervWmiCollect');
const { audit } = require('../services/auditService');

exports.collect = async (req, res) => {
  const { host, username, password, domain } = req.body;
  const target = { host: host.trim(), username, domain: domain || undefined };   // what the audit log may hold: never the password
  let data;
  try { data = await svc.collect({ host: target.host, username, password, domain: domain || '' }); } catch (e) {
    // The host (or Python) said no. The error handler hides every 5xx, so say what happened here, as the Test button of the discovery servers does.
    audit(req, 'hyperv_collect_test', 'hyperv', target.host, { ...target, failed: true });
    return res.status(e.status || 502).json({ error: e.message });
  }
  audit(req, 'hyperv_collect_test', 'hyperv', target.host, { ...target, vms: data.VMCount });
  res.json({ data });
};
