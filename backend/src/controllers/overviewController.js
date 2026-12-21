// The Overview Dashboard: two read-only views. The page key ('overview') is checked by the route; every figure is limited again to the pages the user may open (services/overviewDashboard).
const svc = require('../services/overviewDashboard');

exports.inventory = async (req, res) => res.json(await svc.inventory(req.user));
exports.infrastructure = async (req, res) => res.json(await svc.infrastructure(req.user));
