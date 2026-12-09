const { makeScheduler, discoverAll } = require('./schedulerFactory');
const hyperv = require('./hypervService');
module.exports = makeScheduler('hyperv', () => discoverAll('hyperv_servers', hyperv.discover));
module.exports.runAll = () => discoverAll('hyperv_servers', hyperv.discover);
