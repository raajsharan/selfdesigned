// The agents (Nessus, ManageEngine) go on Windows and Linux servers only. A VMware ESXi or Proxmox VE host is not applicable:
// no install, no verify, and it is left out of the coverage figures.
const HYPERVISOR = /esxi|proxmox|\bvmware\b/i;

/**
 * 'windows' or 'linux' for an asset the agents can be installed on, null when they do not apply (VMware ESXi, Proxmox VE).
 * An OS type that is not recognised counts as Linux, as it always did. VMware Photon OS is a Linux, not a hypervisor.
 */
function agentOs(osType) {
  const s = String(osType || '');
  if (/photon/i.test(s)) return 'linux';
  if (HYPERVISOR.test(s)) return null;
  return /windows/i.test(s) ? 'windows' : 'linux';
}

const NOT_APPLICABLE = 'Not applicable: agents are installed on Windows and Linux servers only, not on VMware ESXi or Proxmox VE hosts.';

module.exports = { agentOs, NOT_APPLICABLE };
