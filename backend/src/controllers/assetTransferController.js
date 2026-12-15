// Administration > Asset Transfer: move records from one records page to another (see services/assetTransferService.js).
const svc = require('../services/assetTransferService');

exports.pages = async (req, res) => res.json(await svc.listPages(req.user));

exports.records = async (req, res) => res.json(await svc.listRecords(await svc.openPage(req.user, req.query.from, 'From'), req.query));

exports.selectAll = async (req, res) => res.json(await svc.selectAll(await svc.openPage(req.user, req.query.from, 'From'), req.query));

exports.locations = async (req, res) => res.json(await svc.locations(await svc.openPage(req.user, req.query.from, 'From')));

/** Writes nothing: what a transfer of these records would do, record by record. */
exports.preview = async (req, res) => res.json(await svc.preview(req.user, req.body));

exports.commit = async (req, res) => res.json(await svc.commit(req, req.body));
