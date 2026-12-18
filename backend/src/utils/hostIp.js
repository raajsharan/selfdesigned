// The "Host IP Address" of a discovered VM (Filled tab): which of the known addresses of its host is shown, and where it came from. Pure: no database.
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * The address of the host a VM runs on, best source first:
 *   'host name'        the host is named by its address (an IPv4 literal);
 *   'inventory record' the IP of the host's record in the inventory (the user's own record wins: a cluster link address read from Proxmox can differ from the management address);
 *   'discovered'       the address read from the hypervisor at discovery (Proxmox: proxmox_nodes.ip_address); `discoveredVia` says which route gave it (proxmox_nodes.ip_from: 'node network',
 *                      'cluster status', 'remote config' or 'server address'), returned as `via`;
 *   'server address'   the address of the discovery server when that server IS the host (a standalone ESXi, a Hyper-V host, a Proxmox server with a single node).
 * Returns { ip, from, via }; ip and from are null when nothing is known; via is null unless from is 'discovered'.
 */
function pickHostIp({ host, recordIp, discoveredIp, discoveredVia, standaloneIp } = {}) {
  if (host && IPV4.test(host)) return { ip: host, from: 'host name', via: null };
  if (recordIp) return { ip: recordIp, from: 'inventory record', via: null };
  if (discoveredIp) return { ip: discoveredIp, from: 'discovered', via: discoveredVia || null };
  if (standaloneIp) return { ip: standaloneIp, from: 'server address', via: null };
  return { ip: null, from: null, via: null };
}

// ---- The host string of a Proxmox VM: "remote / node" under a Datacenter Manager (remote not empty), else the node. ONE definition, in two forms that must agree: the SQL of the view of TYPES.proxmox
// in controllers/discoveryController.js (built with proxmoxHostSql) and the JS one that keys proxmox_nodes rows (proxmoxHostLabel); the unit test ties them.
const HOST_SEP = ' / ';
const proxmoxHostLabel = (remote, node) => (remote ? `${remote}${HOST_SEP}${node === null || node === undefined ? '' : node}` : node);
const proxmoxHostSql = (remote, node) => `(CASE WHEN ${remote} <> '' THEN ${remote} || '${HOST_SEP}' || COALESCE(${node}, '') ELSE ${node} END)`;
/** The key of the address read from a node: by server and the host string the view shows for the VMs on it. */
const nodeIpKey = (serverId, host) => `${serverId}|${host}`;

/**
 * Is this Proxmox server the host itself (so its own address may stand for the host)? Never a Datacenter Manager (its address is the manager's, not a node's); otherwise a server with exactly one node.
 * `nodes` is how many nodes were read at discovery (proxmox_nodes); when none were read, `vmHosts` (how many distinct host strings its VMs show) is the fallback, as before the nodes were read.
 */
function proxmoxSingleHost({ pdm, nodes, vmHosts } = {}) {
  if (pdm) return false;
  return nodes > 0 ? nodes === 1 : vmHosts === 1;
}

module.exports = { pickHostIp, proxmoxHostLabel, proxmoxHostSql, nodeIpKey, proxmoxSingleHost };
