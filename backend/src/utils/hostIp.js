// The "Host IP Address" of a discovered VM (Filled tab): which of the known addresses of its host is shown, and where it came from. Pure: no database.
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * The address of the host a VM runs on, best source first:
 *   'host name'        the host is named by its address (an IPv4 literal);
 *   'inventory record' the IP of the host's record in the inventory (the user's own record wins: a cluster link address read from Proxmox can differ from the management address);
 *   'discovered'       the address read from the hypervisor at discovery (Proxmox: proxmox_nodes.ip_address); `discoveredVia` says which route gave it (proxmox_nodes.ip_from: 'node network',
 *                      'cluster status', 'remote config' or 'server address'), returned as `via`;
 *   'server address'   the address of the discovery server when that server IS the host (a standalone ESXi, a Hyper-V host, a Proxmox server with a single node).
 * `host` is the host's own name (Proxmox: the node part of "remote / node", see proxmoxNodePart), so an IPv4 node name is recognised under a Datacenter Manager too.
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
 * The node part of a Proxmox host string: the text after the FIRST ' / ' when the string has one ("dc1 / pve1" -> "pve1"; a remote id cannot contain a slash, so the first separator is the one), else the string itself
 * (a plain Proxmox VE node). '' for "dc1 / " (a VM without a node); null for null / undefined. The inventory knows the node by its name (and address), never by "remote / node".
 */
function proxmoxNodePart(host) {
  if (host === null || host === undefined) return null;
  const s = String(host); const i = s.indexOf(HOST_SEP);
  return i < 0 ? s : s.slice(i + HOST_SEP.length);
}

/**
 * The (lower-case) node names that more than one Proxmox host carries. A name such as "pve" (the installer default) is the node of many servers and remotes, so it says nothing about WHICH host a VM runs on.
 * `rows`: [{ server_id, remote, node }], one per node of proxmox_nodes and per host of a VM of proxmox_vms; the same host listed twice (once as a node, once as a VM's host, or in another letter case) counts once.
 * Two hosts are two (server, remote) pairs: the same node name under two servers or under two remotes of one Datacenter Manager. A name that is an IPv4 address is an address, not a name: it is never shared. Pure.
 */
function sharedNodeNames(rows) {
  const hosts = new Map();   // lower-case node name -> Set of the (server, remote) that have a node of that name
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r || r.node === null || r.node === undefined) continue;
    const name = String(r.node).toLowerCase();
    if (!name || IPV4.test(name)) continue;
    if (!hosts.has(name)) hosts.set(name, new Set());
    hosts.get(name).add(`${r.server_id}\u0001${r.remote || ''}`);
  }
  return new Set([...hosts].filter(([, where]) => where.size > 1).map(([name]) => name));
}

/**
 * The node addresses that more than one Proxmox host carries (two remotes at two sites that both use 10.0.0.0/24, or the same node registered twice). An address that two hosts have cannot say WHICH host a VM runs on either, so it is
 * not looked up by (the Virtual Env. record of one of them would be handed to both). `rows`: [{ server_id, remote, node, ip_address }]; a row without an address is skipped, the same host listed twice counts once. Pure.
 */
function sharedNodeIps(rows) {
  const hosts = new Map();   // address -> Set of the (server, remote, node) that carry it
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r || !r.ip_address) continue;
    if (!hosts.has(r.ip_address)) hosts.set(r.ip_address, new Set());
    hosts.get(r.ip_address).add(`${r.server_id}\u0001${r.remote || ''}\u0001${String(r.node === null || r.node === undefined ? '' : r.node).toLowerCase()}`);
  }
  return new Set([...hosts].filter(([, where]) => where.size > 1).map(([ip]) => ip));
}

/**
 * The hosts of the Proxmox servers, for sharedNodeNames and sharedNodeIps: the nodes read at discovery (with their address) and the hosts of the VMs that are not templates. `live` is false for a host of a server that is switched off and for
 * a VM that discovery no longer sees (the same test as the Missing filter), so that what is gone does not keep a name or an address "shared" for the hosts that are there; both are still listed, for a VM that is gone itself.
 */
const SHARED_HOSTS_SQL = `SELECT n.server_id, n.remote, n.node, n.ip_address, s.enabled AS live FROM proxmox_nodes n JOIN proxmox_servers s ON s.id = n.server_id
  UNION SELECT v.server_id, v.remote, v.node, NULL, (s.enabled AND v.last_seen >= COALESCE(s.last_discovery_at, now()) - interval '1 minute') FROM proxmox_vms v JOIN proxmox_servers s ON s.id = v.server_id WHERE NOT v.is_template`;

/**
 * { live: { names, ips }, all: { names, ips } }: what is shared by the live hosts only (for a VM that is live itself) and by every host (for a VM of a switched-off server, or one that is no longer seen: it is not
 * told apart from the hosts that were there). `rows` as SHARED_HOSTS_SQL returns them. Pure.
 */
function sharedHosts(rows) {
  const list = Array.isArray(rows) ? rows.filter(Boolean) : [];
  const of = (rs) => ({ names: sharedNodeNames(rs), ips: sharedNodeIps(rs) });
  return { live: of(list.filter((r) => r.live)), all: of(list) };
}

/**
 * What the Filled tab looks the host of a VM up by: { name, shared, keyName, ips, ipShared, tried }.
 *   name     the host's own name: for Proxmox the node part of the host string (see proxmoxNodePart), for VMware and Hyper-V the host as it is;
 *   shared   Proxmox only: the name is carried by more than one host (`sharedNames`: see sharedNodeNames), so it is not looked up by (keyName is empty) and only an address can find the host's record;
 *   keyName  the name that goes into hostKeys: name, or '' when it is shared;
 *   ips      the addresses that identify the host besides its name: Proxmox only, the address read from the node at discovery, unless more than one host carries it (`sharedIps`: see sharedNodeIps);
 *   ipShared Proxmox only: the address read from the node is carried by more than one host, so it is not looked up by (ips is empty);
 *   tried    what is listed as "tried" when no record is found: the name, the address read from the node, then the server's own address when the server is the host.
 * `host` is the host string of the view, `collectedIp` the address read from the node (proxmox_nodes.ip_address), `standaloneIp` the server's address when the server IS the host. Pure.
 */
function hostLookup({ typeKey, host, collectedIp, standaloneIp, sharedNames, sharedIps } = {}) {
  const proxmox = typeKey === 'proxmox';
  const name = proxmox ? proxmoxNodePart(host) : host;
  const shared = !!(proxmox && name && sharedNames instanceof Set && sharedNames.has(String(name).toLowerCase()));
  const ipShared = !!(proxmox && collectedIp && sharedIps instanceof Set && sharedIps.has(collectedIp));
  const ips = proxmox && collectedIp && !ipShared ? [collectedIp] : [];
  const tried = [];
  for (const x of [name, proxmox ? collectedIp : null, standaloneIp]) if (x && !tried.includes(x)) tried.push(x);
  return { name, shared, keyName: shared ? '' : name, ips, ipShared, tried };
}

/**
 * The sentence the "record not found" notice of a Proxmox VM gets when the node's NAME could not identify the record (it is shared by more than one host, or by more than one record): only the node's address can.
 * `ip` is the address read from the node, null when none is known; `ipShared`: more than one host carries it, so it cannot identify the record either; `ipNote`: why it could not be read (stored at discovery);
 * `canSet`: the dialog offers to type the address in. Never mentions a login or anything else of the server.
 */
function hostNote({ name, ip, ipShared, ipNote, canSet } = {}) {
  const head = `The node name "${String(name === null || name === undefined ? '' : name).slice(0, 100)}" is used by more than one host or record, so only the node's IP address can identify its record`;
  if (ip && ipShared) return `${head}, and ${ip} is also the address of another host, so it cannot identify it either.`;
  if (ip) return `${head}, and no record carries ${ip}.`;
  const why = ipNote ? ` (${String(ipNote).slice(0, 250)})` : '';   // what discovery could not read: HTTP statuses, no login and no text of an error
  return `${head}, and that address could not be read${why}. ${canSet ? 'Enter it below, or run discovery again.' : 'Run discovery to read it.'}`;
}

/**
 * Is this Proxmox server the host itself (so its own address may stand for the host)? Never a Datacenter Manager (its address is the manager's, not a node's); otherwise a server with exactly one node.
 * `nodes` is how many nodes were read at discovery (proxmox_nodes); when none were read, `vmHosts` (how many distinct host strings its VMs show) is the fallback, as before the nodes were read.
 */
function proxmoxSingleHost({ pdm, nodes, vmHosts } = {}) {
  if (pdm) return false;
  return nodes > 0 ? nodes === 1 : vmHosts === 1;
}

module.exports = { pickHostIp, proxmoxHostLabel, proxmoxHostSql, nodeIpKey, proxmoxNodePart, sharedNodeNames, sharedNodeIps, sharedHosts, SHARED_HOSTS_SQL, hostLookup, hostNote, proxmoxSingleHost };
