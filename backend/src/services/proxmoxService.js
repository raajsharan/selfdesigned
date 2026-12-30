const db = require('../config/db');
const { requestJson } = require('../utils/http');
const { decrypt } = require('../utils/crypto');
const { agentOs, agentEnabled } = require('../utils/proxmoxOs');

const NONE = '-';   // placeholder stored for a secret that is not known yet
const secretOf = (enc) => { try { const v = enc ? decrypt(enc) : ''; return v && v !== NONE ? v : ''; } catch { return ''; } };

/**
 * Request headers for one server. An API token (when one is saved) is used as is; otherwise the username + realm + password
 * are exchanged for a login ticket once and the ticket is reused for the rest of the run.
 * Proxmox Datacenter Manager (PDM, port 8443) is read the same two ways but names them differently: its API token goes in
 * "PDMAPIToken=<tokenid>:<secret>" and its ticket comes back as a cookie (the body need not carry it). Both spellings are tried
 * (the PDM one first on port 8443); the one that is accepted is kept for the rest of the run.
 */
const isPdmPort = (server) => Number(server.port) === 8443;

/** A refused connection on 8006 is, more often than not, a Proxmox Datacenter Manager (it listens on 8443). */
function portHint(server, e) {
  if (e && /connection was refused/.test(e.message) && Number(server.port) === 8006) e.message += ' (Proxmox Datacenter Manager listens on port 8443, not 8006.)';
  throw e;
}

/** The login cookie of a ticket response: the Set-Cookie of PDM (whose body carries no ticket), or the one built from the ticket in the body (PVE; PDM's name is added, a PVE server ignores it). */
function ticketCookie(r) {
  const set = [].concat((r.headers && r.headers['set-cookie']) || []).map((c) => String(c).split(';')[0]).filter((c) => /^[A-Za-z]+AuthCookie=.+/.test(c));
  if (set.length) return set.join('; ');
  const t = r.json && r.json.data && r.json.data.ticket;
  return t ? `PVEAuthCookie=${encodeURIComponent(t)}; PDMAuthCookie=${encodeURIComponent(t)}` : '';
}

function authHeaders(server) {
  if (server._auth) return server._auth;
  server._auth = (async () => {
    const tokenSecret = secretOf(server.token_secret_encrypted);
    if (server.token_id && tokenSecret) {
      const pveHdr = { Authorization: `PVEAPIToken=${server.token_id}=${tokenSecret}` };
      const pdmHdr = { Authorization: `PDMAPIToken=${server.token_id}:${tokenSecret}` };
      return { variants: isPdmPort(server) ? [pdmHdr, pveHdr] : [pveHdr, pdmHdr], how: 'API token' };
    }
    const password = secretOf(server.password_encrypted);
    if (!server.username || !password) throw new Error('No login saved: enter the username and password (or an API token) for this server');
    const user = server.username.includes('@') ? server.username : `${server.username}@${server.realm || 'pam'}`;
    const r = await requestJson(`https://${server.host}:${server.port}/api2/json/access/ticket`, { method: 'POST', body: { username: user, password }, verifySsl: server.verify_ssl }).catch((e) => portHint(server, e));
    const cookie = ticketCookie(r);
    if (r.status === 401 || r.status === 403 || (r.status < 300 && !cookie)) throw new Error('Proxmox rejected the username, realm or password');
    if (r.status >= 300) throw new Error(`login -> HTTP ${r.status}`);
    return { variants: [{ Cookie: cookie }], how: 'login' };
  })();
  server._auth.catch(() => { server._auth = null; });   // a failed login is retried next time
  return server._auth;
}

/** One GET with the first accepted spelling of the credentials. */
async function call(server, path) {
  const { variants, how } = await authHeaders(server);
  let r;
  for (let i = server._variant || 0; i < variants.length; i++) {
    r = await requestJson(`https://${server.host}:${server.port}/api2/json${path}`, { headers: variants[i], verifySsl: server.verify_ssl }).catch((e) => portHint(server, e));
    if (r.status !== 401 && r.status !== 403) { server._variant = i; break; }
  }
  return { r, how };
}

async function pve(server, path, soft = false, probe = null) {   // (`probe`, an object: a soft read that answers nothing leaves the HTTP status in probe.status, for the warning about the node addresses)
  const { r, how } = await call(server, path);
  if (r.status === 401 || r.status === 403) throw new Error(`Proxmox rejected the ${how === 'login' ? 'login' : 'API token'} (HTTP ${r.status})`);
  if (r.status >= 300 || !r.json) { if (soft) { if (probe) probe.status = r.status; return null; } throw new Error(`${path} -> HTTP ${r.status}`); }
  return r.json.data;
}

async function inChunks(items, size, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  return out;
}

const MAC = /([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})/;
function netInfo(config) {
  const macs = []; let ip = null;
  for (const [k, v] of Object.entries(config || {})) {
    if (!/^net\d+$/.test(k)) continue;
    const m = String(v).match(MAC); if (m) macs.push(m[1].toUpperCase());
    const ipm = String(v).match(/(?:^|,)ip=(\d+\.\d+\.\d+\.\d+)/);   // LXC static address
    if (ipm && !ip) ip = ipm[1];
  }
  return { macs, ip };
}

// ---- What the nodes report about themselves (the Topology tab). Best effort: a login that may not read it, or an API that answers differently, leaves the figures empty and never fails a discovery.
const num = (x) => { const n = Number(x); return x !== null && x !== undefined && x !== '' && Number.isFinite(n) && n >= 0 ? n : null; };
const mb = (bytes) => { const n = num(bytes); return n === null ? null : Math.round(n / 1048576); };
const clip = (v, max) => { const t = v === null || v === undefined ? '' : String(v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max); return t || null; };
const flag = (v) => v === true || Number(v) === 1 || v === '1';

/** The storages that hold guest disks, as [{ id, shared, total, used }] (bytes). A storage that is off, empty or only holds ISOs and backups is left out. */
function storagesOf(list) {
  return (Array.isArray(list) ? list : []).map((x) => {
    if (!x || typeof x !== 'object') return null;
    const total = num(x.total !== undefined ? x.total : x.maxdisk); const used = num(x.used !== undefined ? x.used : x.disk);
    const off = (x.active !== undefined && !flag(x.active)) || (x.enabled !== undefined && !flag(x.enabled));
    if (!total || off || (x.content && !/images|rootdir/.test(String(x.content)))) return null;
    return { id: String(x.storage || x.id || '').slice(0, 128), shared: flag(x.shared), total, used: used === null ? 0 : Math.min(used, total) };
  }).filter(Boolean);
}

/**
 * One node row from what Proxmox said: `item` is the list entry, `st` the node status (cpuinfo, memory, uptime) when it could be read, `stor` its storages.
 * A node whose status is present and is not "online" (offline, unknown) has nothing to measure. A Datacenter Manager still lists it with zeros (uptime 0, maxcpu 0, maxmem 0 ...),
 * and a stored 0 would read as "just booted"; so its figures stay empty. An online node keeps what it reports, a small or zero uptime included.
 */
function nodeRow(remote, item, st, stor) {
  const state = clip(item.status, 32);
  const down = state !== null && state.toLowerCase() !== 'online';   // no status at all is not taken as down
  const s = down ? null : st;
  const cores = num(s && s.cpuinfo && s.cpuinfo.cpus) || num(item.maxcpu);
  const load = num(s && s.cpu !== undefined ? s.cpu : item.cpu);
  const mem = s && s.memory ? { total: s.memory.total, used: s.memory.used } : { total: item.maxmem, used: item.mem };
  const up = num(s && s.uptime !== undefined ? s.uptime : item.uptime);
  return { remote: clip(remote, 128) || '', node: String(item.node).slice(0, 128), status: state, cpu_model: clip(s && s.cpuinfo && s.cpuinfo.model, 255),
    cpu_cores: down ? null : cores, cpu_used: !down && cores !== null && load !== null ? Math.round(load * cores * 1000) / 1000 : null,
    mem_mb_total: down ? null : mb(mem.total), mem_mb_used: down ? null : mb(mem.used), storages: storagesOf(stor), uptime_s: down || up === null ? null : Math.round(up), ip_address: null, ip_from: null };
}

// ---- The IP address of each node (the "Host IP Address" of the Filled tab). IPv4 literals only; every read is best effort: a login that may not read a route, a route that does not exist or an answer of another shape leaves the IP empty and never fails a discovery.
/** The IPv4 address `v` is ("10.1.2.3"), normalised, or null: four parts of 0-255 without leading zeros. 0.x.x.x (0.0.0.0 included), loopback (127.x), link-local (169.254.x), multicast and reserved (224 and up) are no address of a host; an IPv6 address or a name gives null. */
function validIpv4(v) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(typeof v === 'string' ? v.trim() : '');
  if (!m) return null;
  const parts = m.slice(1);
  if (parts.some((p) => Number(p) > 255 || (p.length > 1 && p[0] === '0'))) return null;
  const [a, b] = parts.map(Number);
  if (a === 0 || a === 127 || (a === 169 && b === 254) || a >= 224) return null;
  return parts.map(Number).join('.');
}

/**
 * The management address of a node from its GET /nodes/{node}/network answer (items: iface, type, address, cidr, gateway, active ...): among the interfaces that are up and have an IPv4 address, the one that carries
 * a gateway (normally vmbr0); when none has a gateway the interface named vmbr0. Otherwise null: there is no guess by list order (the first bridge, bond or ethernet device could be a storage or cluster network),
 * so the node's entry in /cluster/status is asked next. The list is built from the interfaces file, so it also holds interfaces that are down or only staged: when any interface says whether it is up (`active`),
 * one that is not marked up is skipped; when none does (an answer of another shape), every interface counts as up.
 */
function pickNetworkIp(list) {
  const items = (Array.isArray(list) ? list : []).filter((x) => x && typeof x === 'object');
  const states = items.some((x) => x.active !== undefined && x.active !== null);
  const up = [];
  for (const x of items) {
    const ip = validIpv4(x.address) || validIpv4(String(x.cidr || '').split('/')[0]);
    if (ip && (!states || flag(x.active))) up.push({ x, ip });
  }
  const hit = up.find(({ x }) => validIpv4(x.gateway)) || up.find(({ x }) => x.iface === 'vmbr0');
  return hit ? hit.ip : null;
}

/** Map(node name -> IPv4) from GET /cluster/status: the entries of type "node" carry the name and the address of the cluster link (which can differ from the management address). */
function clusterIps(status) {
  const out = new Map();
  for (const x of Array.isArray(status) ? status : []) {
    if (!x || typeof x !== 'object' || x.type !== 'node' || !x.name) continue;
    const ip = validIpv4(x.ip);
    if (ip && !out.has(String(x.name))) out.set(String(x.name), ip);
  }
  return out;
}

/** The host name one configured node of a Datacenter Manager remote has: from an object ({ hostname, fingerprint }) or from a property string ("hostname=10.1.2.3,fingerprint=AA:BB:..."; a first item without a key counts as the host name). A ":port" is cut off. null when there is none. */
function remoteHostname(item) {
  let host = null;
  if (item && typeof item === 'object') host = item.hostname;
  else if (typeof item === 'string') {
    const parts = item.split(',').map((p) => p.trim());
    const named = parts.find((p) => /^hostname\s*=/.test(p));
    host = named ? named.replace(/^hostname\s*=/, '') : parts[0] && !parts[0].includes('=') ? parts[0] : null;
  }
  const t = clip(host, 255);
  return t ? t.replace(/:\d+$/, '') : null;
}

/** Map(remote id -> [configured host names]) from GET /remotes/remote of a Datacenter Manager (the Proxmox VE remotes; each lists its nodes as objects or property strings). */
function parseRemoteNodes(list) {
  const out = new Map();
  for (const r of Array.isArray(list) ? list : []) {
    if (!r || typeof r !== 'object') continue;
    const id = clip(r.id !== undefined ? r.id : r.remote !== undefined ? r.remote : r.name, 128);
    if (!id || /^pbs$/i.test(String(r.type || r.ty || ''))) continue;
    const nodes = Array.isArray(r.nodes) ? r.nodes : typeof r.nodes === 'string' ? [r.nodes] : [];
    out.set(id, nodes.map(remoteHostname).filter(Boolean));
  }
  return out;
}

/** The address a remote was added with, when it can only be its one node: the remote has exactly one node in the resources list (`nodeCount`) and exactly one configured host name, an IPv4 literal. */
function remoteConfigIp(hostnames, nodeCount) {
  if (nodeCount !== 1 || !Array.isArray(hostnames) || hostnames.length !== 1) return null;
  return validIpv4(hostnames[0]);
}

/** Proxmox VE: gives the nodes that have no IP yet the one of /cluster/status (`cluster`: Map name -> ip), then, when the server has a single node, the server's own address when that is an IPv4 literal. Pure. */
function fillPveIps(rows, cluster, serverHost) {
  const single = rows.length === 1 ? validIpv4(serverHost) : null;
  return rows.map((r) => {
    if (r.ip_address) return r;
    const c = cluster instanceof Map ? cluster.get(r.node) : null;
    if (c) return { ...r, ip_address: c, ip_from: 'cluster status' };
    return single ? { ...r, ip_address: single, ip_from: 'server address' } : r;
  });
}

/** Datacenter Manager: gives the nodes that have no IP yet the address their remote was configured with (see remoteConfigIp; `remotes` is the Map of parseRemoteNodes). The server's own address is the PDM's, never a node's. Pure. */
function fillPdmIps(rows, remotes) {
  const count = new Map();
  for (const r of rows) count.set(r.remote, (count.get(r.remote) || 0) + 1);
  return rows.map((r) => {
    if (r.ip_address) return r;
    const ip = remoteConfigIp(remotes instanceof Map ? remotes.get(r.remote) : null, count.get(r.remote));
    return ip ? { ...r, ip_address: ip, ip_from: 'remote config' } : r;
  });
}

/**
 * Datacenter Manager: gives the nodes that have no IP yet the one their remote's GET /pve/remotes/{remote}/cluster-status lists for the node of that NAME (`byRemote`: Map(remote id -> Map(node name -> ip)), each
 * from clusterIps). That route lists every node of the remote, offline ones too. A node whose name is not in the answer of its remote stays empty: no guess by position or count. Pure.
 */
function fillPdmClusterIps(rows, byRemote) {
  return rows.map((r) => {
    if (r.ip_address) return r;
    const names = byRemote instanceof Map ? byRemote.get(r.remote) : null;
    const ip = names instanceof Map ? names.get(r.node) : null;
    return ip ? { ...r, ip_address: ip, ip_from: 'cluster status' } : r;
  });
}

/** Where an address was read from, best first: the management interface of the node, the address a Datacenter Manager remote was added with, the cluster link address of /cluster/status (a Datacenter Manager: of the remote's cluster-status), the server's own address. */
const IP_RANK = { manual: 9, 'node network': 4, 'remote config': 3, 'cluster status': 2, 'server address': 1 };   // 'manual': typed in by a user (the Add dialog), above every discovered address
const ipRank = (from) => IP_RANK[from] || 0;
const IP_KEEP_MS = 14 * 24 * 3600 * 1000;   // a stored address is kept this long after it was last read, then let go (the node may have been re-addressed, or the server pointed at another machine)

/**
 * What was known stays, as long as nothing as good is read: a node keeps the stored IP (with where it came from and when it was read) of the same (remote, node) when this run read no IP for it, or read one from a
 * LOWER-ranked source (IP_RANK): a failed /network read, or a node that is offline, must not swap the management address for the cluster link address. An IP from a source of the same or a higher rank replaces it, so a node
 * that was re-addressed follows. A stored IP is kept for IP_KEEP_MS after it was last read, never longer; one stored without a read time is not kept. Every returned row has `ip_at`: when its IP was read (null without an IP).
 * `stored`: [{ remote, node, ip_address, ip_from, ip_at }]; `now`: ms since the epoch. Pure.
 */
function keepKnownIps(nodes, stored, now = Date.now()) {
  const keyOf = (o) => `${o.remote || ''}\u0001${o.node}`;
  const known = new Map();
  for (const o of Array.isArray(stored) ? stored : []) {
    const ip = o ? validIpv4(o.ip_address) : null; const at = o && o.ip_at ? new Date(o.ip_at).getTime() : NaN;
    if (ip && (o.ip_from === 'manual' || now - at <= IP_KEEP_MS)) known.set(keyOf(o), { ip_address: ip, ip_from: o.ip_from || null, ip_at: Number.isNaN(at) ? new Date(now) : new Date(at) });   // (NaN: no read time, not kept; a typed-in address is kept as long as the node is there)
  }
  return nodes.map((n) => {
    const kept = known.get(keyOf(n));
    if (kept && (!validIpv4(n.ip_address) || ipRank(n.ip_from) < ipRank(kept.ip_from))) return { ...n, ...kept };
    return { ...n, ip_at: validIpv4(n.ip_address) ? new Date(now) : null };
  });
}

/**
 * Proxmox VE: the nodes of the cluster the server belongs to. null when the list could not be read (the stored nodes are then kept).
 * Each node's IP (best effort, see fillPveIps): the management interface of GET /nodes/{node}/network (online nodes), else its entry in GET /cluster/status (read once, only when a node still has no IP), else the server's own address when it has a single node.
 */
async function pveNodes(server, get = pve) {   // (`get`: how a route is read; the tests give another)
  const list = await get(server, '/nodes', true).catch(() => null);
  if (!Array.isArray(list)) return null;
  const rows = await inChunks(list.filter((n) => n && n.node), 4, async (n) => {
    const online = n.status === 'online'; const name = encodeURIComponent(n.node);
    const [st, stor, net] = online ? await Promise.all(['status', 'storage', 'network'].map((r) => get(server, `/nodes/${name}/${r}`, true).catch(() => null))) : [null, null, null];   // in parallel: a hung node costs one timeout, not three
    const ip = pickNetworkIp(net);
    return { ...nodeRow('', n, st, stor), ip_address: ip, ip_from: ip ? 'node network' : null };
  });
  const cluster = rows.some((r) => !r.ip_address) ? clusterIps(await get(server, '/cluster/status', true).catch(() => null)) : null;
  return fillPveIps(rows, cluster, server.host);
}

/**
 * The content types of the storages of one node of a Datacenter Manager remote, as Map(storage id -> "images,rootdir"). A PDM storage entry of /resources/list has no "content" (PveStorageResource: disk, maxdisk,
 * id, storage, node, status, shared), so an ISO or backup storage cannot be told from a guest-disk one by it; GET /pve/remotes/{remote}/nodes/{node}/storage lists the node's storages with theirs
 * (pve_api_types::StorageInfo, "content" a comma separated string; an array is taken as well). Best effort: a login that may not read it, an error or an answer of another shape gives an empty map and the entries stay as they were.
 */
async function pdmStorageContent(server, remote, node, get = pve) {
  const found = new Map();
  let list = null;
  try { list = await get(server, `/pve/remotes/${encodeURIComponent(remote)}/nodes/${encodeURIComponent(node)}/storage`, true); } catch { /* best effort */ }
  for (const x of Array.isArray(list) ? list : []) {
    if (!x || typeof x !== 'object' || !x.storage) continue;
    const content = (Array.isArray(x.content) ? x.content.map(String).join(',') : typeof x.content === 'string' ? x.content : '').trim();
    if (content) found.set(String(x.storage), content);
  }
  return found;
}

/** Why a best-effort read got nothing, for the warning: its HTTP status (a number, never the text of an error), or 'no usable answer'. */
const whyNoAnswer = (status) => (Number(status) >= 100 ? `HTTP ${Number(status)}` : 'no usable answer');
const statusOfError = (e) => { const m = /HTTP (\d{3})/.exec(String(e && e.message)); return m ? Number(m[1]) : 0; };   // pve() says "(HTTP 403)" when the login may not read a route

/**
 * The one line for a run about the address routes of a Datacenter Manager that answered nothing (a login that may not read them, a route that is not there, an error), so that a node without an IP can be told from a
 * login that cannot read it. `gaps`: { network, cluster, list }, each { asked, failed, why: Set }; counted per route for the whole run, not per node. null when every read answered. Only HTTP statuses are named.
 */
function addressWarning(gaps) {
  const g = gaps || {};
  const part = (x, what, unit) => (x && x.failed ? `${what} not readable for ${x.failed} of ${x.asked} ${unit}${x.asked === 1 ? '' : 's'} (${[...x.why].sort().join(', ')})` : null);
  const parts = [part(g.network, 'network', 'node'), part(g.cluster, 'cluster-status', 'remote'), part(g.list, 'remote list', 'read')].filter(Boolean);
  return parts.length ? `node addresses: ${parts.join('; ')}` : null;
}

/** The ids of the remotes a Datacenter Manager listed with an error (it could not read them this time), as stored in proxmox_nodes.remote. Their nodes are not in the answer, so their stored nodes must stay. */
function failedRemoteIds(remotes) {
  return [...new Set((Array.isArray(remotes) ? remotes : []).filter((rr) => rr && rr.error).map((rr) => clip(rr.remote, 128)).filter(Boolean))];
}

/**
 * Proxmox Datacenter Manager: the node and storage entries that /resources/list carries for every remote, plus (best effort) the status of each node for its CPU model and the content types of its storages.
 * Each node's IP (best effort, written against the PDM API reference, not run with a real login), best source first, each only for the nodes that still have none:
 *   1. the management interface of GET /pve/remotes/{remote}/nodes/{node}/network ('node network');
 *   2. (a remote with a single node) the address the remote was added with, from GET /remotes/remote ('remote config'; read once, only when a node still has no IP after 1);
 *   3. the node's entry in GET /pve/remotes/{remote}/cluster-status ('cluster status'; read once per remote that still has a node without an IP, the remotes in parallel; it lists every node of the remote by name, offline ones too).
 * The server's own address is the Datacenter Manager's, so it is never used for a node. `get` is how a route is read (the tests give another).
 * `warnings` (an array, optional): gets ONE line (addressWarning) when the network, cluster-status or remote-list reads answered nothing, so a login that cannot read them shows (the nodes are still returned).
 * `notes` (a Map, optional): gets, for every node that still has no IP, why (key `remote\u0001node`; only HTTP statuses and what was missing, never a login or the text of an error), for the Add dialog.
 */
async function pdmNodes(server, remotes, get = pve, warnings = null, notes = null) {
  const gaps = {};   // route -> { asked, failed, why }: what the address reads of this run got
  const why = new Map();   // `remote\u0001node` -> what the network read of that node said
  const soft = async (path, route, trace = null) => {   // best effort: a route that fails or does not exist is an empty answer; `route` (network, cluster, list) says it is one of the address reads; `trace` gets `why` when it answered nothing
    const gap = route ? (gaps[route] = gaps[route] || { asked: 0, failed: 0, why: new Set() }) : null; const probe = {};
    if (gap) gap.asked++;
    try { const a = await get(server, path, true, probe); if (a === null || a === undefined) { if (gap) { gap.failed++; gap.why.add(whyNoAnswer(probe.status)); } if (trace) trace.why = whyNoAnswer(probe.status); } return a; }
    catch (e) { if (gap) { gap.failed++; gap.why.add(whyNoAnswer(statusOfError(e))); } if (trace) trace.why = whyNoAnswer(statusOfError(e)); return null; }
  };
  const jobs = [];
  for (const rr of remotes || []) {
    if (!rr || rr.error) continue;
    const res = Array.isArray(rr.resources) ? rr.resources : [];
    const storages = res.filter((x) => x && /storage$/i.test(String(x.type || '')));
    for (const n of res) if (n && n.node && /node$/i.test(String(n.type || ''))) jobs.push({ remote: rr.remote, n, stor: storages.filter((x) => x.node === n.node) });
  }
  const rows = await inChunks(jobs, 4, async ({ remote, n, stor }) => {
    const read = n.status === 'online' || n.status === undefined;   // a node that is down is not asked
    const base = `/pve/remotes/${encodeURIComponent(remote)}/nodes/${encodeURIComponent(n.node)}`;
    const nt = {};
    const [st, content, net] = read ? await Promise.all([soft(`${base}/status`), pdmStorageContent(server, remote, n.node, get).catch(() => new Map()), soft(`${base}/network`, 'network', nt)]) : [null, new Map(), null];
    const typed = stor.map((x) => (content.has(String(x.storage)) ? { ...x, content: content.get(String(x.storage)) } : x));
    const ip = pickNetworkIp(net);
    const row = { ...nodeRow(remote, n, st && typeof st === 'object' ? st : null, typed), ip_address: ip, ip_from: ip ? 'node network' : null };
    why.set(`${row.remote}\u0001${row.node}`, !read ? 'the node is offline' : net === null || net === undefined ? `network ${nt.why || 'no usable answer'}` : ip ? null : 'network has no interface with a gateway');
    return row;
  });
  let out = rows; let cfg = null; let cfgWhy = null; const csWhy = new Map(); let byRemote = new Map();
  try {   // the addresses are an extra: whatever goes wrong here, the nodes themselves are kept as read
    if (out.some((r) => !r.ip_address)) { const t = {}; const list = await soft('/remotes/remote', 'list', t); cfgWhy = list === null || list === undefined ? `remote list ${t.why || 'no usable answer'}` : null; cfg = parseRemoteNodes(list); out = fillPdmIps(out, cfg); }
    const need = [...new Set(out.filter((r) => !r.ip_address && r.remote).map((r) => r.remote))];   // the remotes that still have a node without an IP
    if (need.length) {
      byRemote = new Map(await inChunks(need, 6, async (remote) => {
        const t = {}; const status = await soft(`/pve/remotes/${encodeURIComponent(remote)}/cluster-status`, 'cluster', t);
        if (status === null || status === undefined) csWhy.set(remote, `cluster-status ${t.why || 'no usable answer'}`);
        return [remote, clusterIps(status)];
      }));
      out = fillPdmClusterIps(out, byRemote);
    }
  } catch { /* the nodes stay as they were read */ }
  if (notes instanceof Map) {   // why each node that still has no address has none: the first thing to look at is the line that says what was not readable
    try {
      const count = new Map(); for (const r of out) count.set(r.remote, (count.get(r.remote) || 0) + 1);
      for (const r of out) {
        if (r.ip_address) continue;
        const names = cfg instanceof Map ? cfg.get(r.remote) : null;
        const cfgNote = cfgWhy || (count.get(r.remote) === 1 && Array.isArray(names) && names.length === 1 && !validIpv4(names[0]) ? 'remote config is a host name, not an address' : null);
        const cluster = csWhy.get(r.remote) || (byRemote.get(r.remote) instanceof Map ? 'cluster-status has no address for this node' : null);
        const text = [why.get(`${r.remote}\u0001${r.node}`), cfgNote, cluster].filter(Boolean).join('; ');
        if (text) notes.set(`${r.remote}\u0001${r.node}`, text.slice(0, 250));
      }
    } catch { /* a note is an extra */ }
  }
  if (Array.isArray(warnings)) { try { const w = addressWarning(gaps); if (w) warnings.push(w); } catch { /* a warning is an extra */ } }
  return out;
}

/**
 * A Proxmox Datacenter Manager (PDM) has no /cluster/resources: it lists the guests of every remote (cluster) it manages under /resources/list and reads one guest through
 * /pve/remotes/{remote}/{qemu|lxc}/{vmid}/... . There is no guest-agent route there, so the address of a QEMU guest comes from the MAC mapping, as for a guest without an agent.
 * Guests of different remotes may share a VM ID, so the remote is part of the key (proxmox_vms.remote). A remote that PDM could not read is reported, the others are kept.
 */
async function fetchPdmInventory(server) {
  const remotes = (await pve(server, '/resources/list')) || [];
  const guests = []; const warnings = [];
  for (const rr of remotes) {
    if (rr.error) warnings.push(`remote "${rr.remote}": ${String(rr.error).slice(0, 120)}`);
    for (const g of rr.resources || []) {
      const kind = /lxc$/i.test(String(g.type || '')) ? 'lxc' : /qemu$/i.test(String(g.type || '')) ? 'qemu' : null;   // "pve-qemu" / "pve-lxc"; storage, network ... are not guests
      if (kind && g.vmid !== undefined && g.vmid !== null) guests.push({ remote: rr.remote, kind, g });
    }
  }
  const vms = await inChunks(guests, 6, async ({ remote, kind, g }) => {
    const base = `/pve/remotes/${encodeURIComponent(remote)}/${kind}/${g.vmid}`; const node = g.node ? `node=${encodeURIComponent(g.node)}&` : '';
    const cfg = (await pve(server, `${base}/config?${node}state=active`, true)) || {};
    const { macs, ip } = netInfo(cfg);
    const snaps = ((await pve(server, `${base}/snapshot${g.node ? `?node=${encodeURIComponent(g.node)}` : ''}`, true)) || []).filter((s) => s.name !== 'current');
    return {
      remote: String(remote || '').slice(0, 128), vmid: g.vmid, type: kind, name: g.name || cfg.name || cfg.hostname || null, node: g.node || null, status: g.status, ip_address: ip,
      guest_hostname: kind === 'lxc' && cfg.hostname ? String(cfg.hostname).slice(0, 255) : null, mac_addresses: macs, os_type: cfg.ostype || null, guest_os: null,
      cpu_count: g.maxcpu || null, memory_mb: g.maxmem ? Math.round(g.maxmem / 1048576) : null, disk_gb: g.maxdisk ? Math.round((g.maxdisk / 1073741824) * 10) / 10 : null,
      tags: Array.isArray(g.tags) ? g.tags.join(';') || null : g.tags || null, is_template: !!g.template, uptime_s: guestUptime(g.status, g.uptime), pool: guestPool(g.pool),
      snapshots: snaps.map((s) => ({ name: s.name, description: s.description || null, created_at: s.snaptime ? new Date(s.snaptime * 1000) : null })),
    };
  });
  vms.warnings = warnings;
  vms.failedRemotes = failedRemoteIds(remotes);   // their nodes (and the addresses read from them) stay in proxmox_nodes: see discover()
  const notes = new Map();   // why a node has no address (see pdmNodes)
  vms.nodes = await pdmNodes(server, remotes, pve, warnings, notes).catch(() => null);   // (it adds one line to the warnings when the login may not read the routes of the node addresses)
  if (Array.isArray(vms.nodes)) vms.nodes = vms.nodes.map((n) => (n.ip_address || !notes.has(`${n.remote}\u0001${n.node}`) ? n : { ...n, ip_note: notes.get(`${n.remote}\u0001${n.node}`) }));
  return vms;
}

/**
 * The operating system the QEMU guest agent reports for a running QEMU guest (agent/get-osinfo): "Windows Server 2019 Standard", "Ubuntu 22.04.3 LTS". Best effort, null when the guest is not running,
 * its agent is not switched on in the config (a call could only fail, and wait), or the agent does not answer: the page then shows the OS Type setting in words, and a stopped guest keeps what it said while it ran
 * (see the upsert). `get` reads one route softly. A Datacenter Manager has no agent route, and a container has no agent.
 */
async function readGuestOs(get, kind, status, cfg, node, vmid) {
  if (kind !== 'qemu' || status !== 'running' || !agentEnabled(cfg && cfg.agent)) return null;
  try { return agentOs(await get(`/nodes/${node}/qemu/${vmid}/agent/get-osinfo`)); } catch { return null; }
}

async function fetchInventory(server) {
  let resources;
  try { resources = (await pve(server, '/cluster/resources?type=vm')) || []; }
  catch (e) { if (/\/cluster\/resources\?type=vm -> HTTP (404|501)/.test(e.message)) return fetchPdmInventory(server); throw e; }   // not a Proxmox VE: a Datacenter Manager
  const vms = await inChunks(resources, 6, async (r) => {
    const kind = r.type === 'lxc' ? 'lxc' : 'qemu';
    const cfg = (await pve(server, `/nodes/${r.node}/${kind}/${r.vmid}/config`, true)) || {};
    const { macs, ip: cfgIp } = netInfo(cfg);
    let ip = cfgIp;
    if (!ip && kind === 'qemu' && r.status === 'running') {
      const ag = await pve(server, `/nodes/${r.node}/qemu/${r.vmid}/agent/network-get-interfaces`, true);   // needs qemu-guest-agent
      const ifaces = (ag && ag.result) || [];
      for (const i of ifaces) {
        if (i.name === 'lo') continue;
        const v4 = (i['ip-addresses'] || []).find((a) => a['ip-address-type'] === 'ipv4');
        if (v4) { ip = v4['ip-address']; break; }
      }
    }
    let hostname = kind === 'lxc' ? cfg.hostname || null : null;
    if (!hostname && kind === 'qemu' && r.status === 'running') { const hn = await pve(server, `/nodes/${r.node}/qemu/${r.vmid}/agent/get-host-name`, true); hostname = (hn && hn.result && hn.result['host-name']) || null; }   // needs qemu-guest-agent
    const guestOs = await readGuestOs((p) => pve(server, p, true), kind, r.status, cfg, r.node, r.vmid);   // needs qemu-guest-agent, like the address and the host name above
    const snaps = ((await pve(server, `/nodes/${r.node}/${kind}/${r.vmid}/snapshot`, true)) || []).filter((s) => s.name !== 'current');
    return {
      vmid: r.vmid, type: kind, name: r.name || cfg.hostname || null, node: r.node, status: r.status, ip_address: ip, guest_hostname: hostname ? String(hostname).slice(0, 255) : null, mac_addresses: macs,
      os_type: cfg.ostype || null, guest_os: guestOs, cpu_count: r.maxcpu || null, memory_mb: r.maxmem ? Math.round(r.maxmem / 1048576) : null,
      disk_gb: r.maxdisk ? Math.round((r.maxdisk / 1073741824) * 10) / 10 : null, tags: r.tags || null, is_template: !!r.template, uptime_s: guestUptime(r.status, r.uptime), pool: guestPool(r.pool),
      snapshots: snaps.map((s) => ({ name: s.name, description: s.description || null, created_at: s.snaptime ? new Date(s.snaptime * 1000) : null })),
    };
  });
  vms.nodes = await pveNodes(server).catch(() => null);
  return vms;
}

/** Seconds since a guest started: only a running guest has one (a stopped guest reports 0, which would read as "just started"). */
function guestUptime(status, up) { const n = Number(up); return status === 'running' && up !== null && up !== undefined && up !== '' && Number.isFinite(n) && n >= 0 ? Math.round(n) : null; }
/** The resource pool a guest belongs to, when Proxmox says it (a Datacenter Manager may not). */
function guestPool(p) { return typeof p === 'string' && p.trim() ? p.trim().slice(0, 128) : null; }

async function discover(serverId) {
  const { rows } = await db.query('SELECT * FROM proxmox_servers WHERE id = $1', [serverId]);
  const server = rows[0];
  if (!server) throw new Error('Server not found');
  try {
    const vms = await fetchInventory(server);
    await db.withTx(async (c) => {
      for (const v of vms) {
        const { rows: r } = await c.query(
          `INSERT INTO proxmox_vms (server_id, vmid, type, name, node, status, ip_address, mac_addresses, os_type, cpu_count, memory_mb, disk_gb, tags, is_template, snapshot_count, guest_hostname, remote, uptime_s, pool, guest_os, last_seen)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20, now())
           ON CONFLICT (server_id, remote, vmid, type) DO UPDATE SET name = EXCLUDED.name, node = EXCLUDED.node, status = EXCLUDED.status,
             ip_address = COALESCE(EXCLUDED.ip_address, proxmox_vms.ip_address), ip_source = CASE WHEN EXCLUDED.ip_address IS NOT NULL THEN NULL ELSE proxmox_vms.ip_source END, mac_addresses = EXCLUDED.mac_addresses, os_type = EXCLUDED.os_type, cpu_count = EXCLUDED.cpu_count,
             memory_mb = EXCLUDED.memory_mb, disk_gb = EXCLUDED.disk_gb, tags = EXCLUDED.tags, is_template = EXCLUDED.is_template, snapshot_count = EXCLUDED.snapshot_count, guest_hostname = COALESCE(EXCLUDED.guest_hostname, proxmox_vms.guest_hostname), uptime_s = EXCLUDED.uptime_s, pool = EXCLUDED.pool, guest_os = COALESCE(EXCLUDED.guest_os, proxmox_vms.guest_os), last_seen = now()
           RETURNING id`,
          [serverId, v.vmid, v.type, v.name, v.node, v.status, v.ip_address, v.mac_addresses, v.os_type, v.cpu_count, v.memory_mb, v.disk_gb, v.tags, v.is_template, v.snapshots.length, v.guest_hostname, v.remote || '', v.uptime_s ?? null, v.pool ?? null, v.guest_os ?? null]);
        await c.query('DELETE FROM proxmox_snapshots WHERE vm_id = $1', [r[0].id]);
        for (const s of v.snapshots) await c.query('INSERT INTO proxmox_snapshots (vm_id, name, description, created_at) VALUES ($1,$2,$3,$4)', [r[0].id, s.name, s.description, s.created_at]);
      }
      if (Array.isArray(vms.nodes)) {   // the nodes as they are now (null: they could not be read this time, the stored ones stay)
        // A node whose IP could not be read this time (or only from a lower-ranked source) keeps the stored one for a while, see keepKnownIps: read before the rows are replaced.
        const { rows: stored } = await c.query('SELECT remote, node, ip_address, ip_from, ip_at FROM proxmox_nodes WHERE server_id = $1', [serverId]);
        const nodes = keepKnownIps(vms.nodes, stored);
        // A Datacenter Manager remote that could not be read this time has no nodes in the answer, but they are still there: its stored rows stay (with the addresses read from them, which would otherwise be lost to a short outage),
        // and an address of such a row still lets go after IP_KEEP_MS. The nodes of every other remote, and of a remote that is no longer listed, are replaced as before.
        const keep = Array.isArray(vms.failedRemotes) ? vms.failedRemotes : [];
        await c.query('DELETE FROM proxmox_nodes WHERE server_id = $1 AND NOT (remote = ANY($2::text[]))', [serverId, keep]);
        if (keep.length) await c.query('UPDATE proxmox_nodes SET ip_address = NULL, ip_from = NULL, ip_at = NULL WHERE server_id = $1 AND remote = ANY($2::text[]) AND ip_address IS NOT NULL AND ip_from IS DISTINCT FROM $4 AND (ip_at IS NULL OR ip_at < $3)', [serverId, keep, new Date(Date.now() - IP_KEEP_MS), 'manual']);
        for (const n of nodes) {
          await c.query(
            `INSERT INTO proxmox_nodes (server_id, remote, node, status, cpu_model, cpu_cores, cpu_used, mem_mb_total, mem_mb_used, storages, uptime_s, ip_address, ip_from, ip_at, ip_note, collected_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15, now())
             ON CONFLICT (server_id, remote, node) DO NOTHING`,
            [serverId, n.remote, n.node, n.status, n.cpu_model, n.cpu_cores, n.cpu_used, n.mem_mb_total, n.mem_mb_used, JSON.stringify(n.storages || []), n.uptime_s, n.ip_address || null, n.ip_address ? n.ip_from || null : null, n.ip_address ? n.ip_at || null : null, n.ip_address || !n.ip_note ? null : String(n.ip_note).slice(0, 255)]);
        }
      }
      const partly = vms.warnings && vms.warnings.length ? `Read, but not everything: ${vms.warnings.join('; ')}`.slice(0, 500) : null;   // a Datacenter Manager remote that could not be read
      await c.query('UPDATE proxmox_servers SET last_discovery_at = now(), last_error = $2 WHERE id = $1', [serverId, partly]);
    });
    try { await require('../controllers/macMappingController').fillVmIps('proxmox_vms', serverId); } catch (e) { console.error('[proxmox] MAC mapping fill failed:', e.message); }
    return { server: server.name, vms: vms.length };
  } catch (e) {
    await db.query('UPDATE proxmox_servers SET last_error = $2 WHERE id = $1', [serverId, String(e.message).slice(0, 500)]);
    throw e;
  }
}

async function test(server) { await pve(server, '/version'); return true; }
module.exports = { discover: require('./discoveryRunning').track('proxmox', discover), test,
  _internals: { validIpv4, pickNetworkIp, clusterIps, remoteHostname, parseRemoteNodes, remoteConfigIp, fillPveIps, fillPdmIps, fillPdmClusterIps, keepKnownIps, nodeRow, IP_RANK, IP_KEEP_MS, pveNodes, pdmNodes, addressWarning, failedRemoteIds, readGuestOs } };   // for the tests
