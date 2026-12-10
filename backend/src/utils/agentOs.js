// The agents (Nessus, ManageEngine) go on Windows and Linux servers only. VMware ESXi / Proxmox VE hosts and appliances are not applicable:
// no install, no verify, and they are left out of the coverage figures.
const db = require('../config/db');

const HYPERVISOR = /esxi|proxmox|\bvmware\b/i;
const APPLIANCE = /appliance/i;

/**
 * 'windows' or 'linux' for an asset the agents can be installed on, null when they do not apply:
 *   - VMware ESXi / Proxmox VE hosts (by OS type),
 *   - appliances: an OS type that says so ("Appliance", "Virtual Appliance", "vCenter Server Appliance"), or a record on a page whose name says so ("Appliances").
 * `where` = the names of the page the record is on (its slug and title). An OS type that is not recognised counts as Linux, as it always did.
 * VMware Photon OS is a Linux, not a hypervisor.
 */
function agentOs(osType, ...where) {
  const s = String(osType || '');
  if (APPLIANCE.test(s) || where.some((w) => APPLIANCE.test(String(w || '')))) return null;
  if (/photon/i.test(s)) return 'linux';
  if (HYPERVISOR.test(s)) return null;
  return /windows|\bhyper-?v\b/i.test(s) ? 'windows' : 'linux';   // a Hyper-V host is a Windows Server: the agents go on it
}

/** slug -> title of every page, for the lists that only have a record's page slug. */
async function pageTitles() {
  return new Map((await db.query('SELECT slug, title FROM inventory_pages')).rows.map((p) => [p.slug, p.title]));
}

const NOT_APPLICABLE = 'Not applicable: agents are installed on Windows and Linux servers only, not on VMware ESXi or Proxmox VE hosts, or on appliances.';

module.exports = { agentOs, pageTitles, NOT_APPLICABLE };
