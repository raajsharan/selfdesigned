const db = require('../config/db');
const { requestJson } = require('../utils/http');
const { decrypt } = require('../utils/crypto');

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

async function pve(server, path, soft = false) {
  const { r, how } = await call(server, path);
  if (r.status === 401 || r.status === 403) throw new Error(`Proxmox rejected the ${how === 'login' ? 'login' : 'API token'} (HTTP ${r.status})`);
  if (r.status >= 300 || !r.json) { if (soft) return null; throw new Error(`${path} -> HTTP ${r.status}`); }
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
    mem_mb_total: down ? null : mb(mem.total), mem_mb_used: down ? null : mb(mem.used), storages: storagesOf(stor), uptime_s: down || up === null ? null : Math.round(up) };
}

/** Proxmox VE: the nodes of the cluster the server belongs to. null when the list could not be read (the stored nodes are then kept). */
async function pveNodes(server) {
  const list = await pve(server, '/nodes', true).catch(() => null);
  if (!Array.isArray(list)) return null;
  return inChunks(list.filter((n) => n && n.node), 4, async (n) => {
    const online = n.status === 'online'; const name = encodeURIComponent(n.node);
    const st = online ? await pve(server, `/nodes/${name}/status`, true).catch(() => null) : null;
    const stor = online ? await pve(server, `/nodes/${name}/storage`, true).catch(() => null) : null;
    return nodeRow('', n, st, stor);
  });
}

/**
 * The content types of the storages of one node of a Datacenter Manager remote, as Map(storage id -> "images,rootdir"). A PDM storage entry of /resources/list has no "content" (PveStorageResource: disk, maxdisk,
 * id, storage, node, status, shared), so an ISO or backup storage cannot be told from a guest-disk one by it; GET /pve/remotes/{remote}/nodes/{node}/storage lists the node's storages with theirs
 * (pve_api_types::StorageInfo, "content" a comma separated string; an array is taken as well). Best effort: a login that may not read it, an error or an answer of another shape gives an empty map and the entries stay as they were.
 */
async function pdmStorageContent(server, remote, node) {
  const found = new Map();
  const list = await pve(server, `/pve/remotes/${encodeURIComponent(remote)}/nodes/${encodeURIComponent(node)}/storage`, true).catch(() => null);
  for (const x of Array.isArray(list) ? list : []) {
    if (!x || typeof x !== 'object' || !x.storage) continue;
    const content = (Array.isArray(x.content) ? x.content.map(String).join(',') : typeof x.content === 'string' ? x.content : '').trim();
    if (content) found.set(String(x.storage), content);
  }
  return found;
}

/** Proxmox Datacenter Manager: the node and storage entries that /resources/list carries for every remote, plus (best effort) the status of each node for its CPU model and the content types of its storages. */
async function pdmNodes(server, remotes) {
  const jobs = [];
  for (const rr of remotes || []) {
    if (!rr || rr.error) continue;
    const res = Array.isArray(rr.resources) ? rr.resources : [];
    const storages = res.filter((x) => x && /storage$/i.test(String(x.type || '')));
    for (const n of res) if (n && n.node && /node$/i.test(String(n.type || ''))) jobs.push({ remote: rr.remote, n, stor: storages.filter((x) => x.node === n.node) });
  }
  return inChunks(jobs, 4, async ({ remote, n, stor }) => {
    const read = n.status === 'online' || n.status === undefined;   // a node that is down is not asked
    const [st, content] = read ? await Promise.all([
      pve(server, `/pve/remotes/${encodeURIComponent(remote)}/nodes/${encodeURIComponent(n.node)}/status`, true).catch(() => null),
      pdmStorageContent(server, remote, n.node).catch(() => new Map())]) : [null, new Map()];
    const typed = stor.map((x) => (content.has(String(x.storage)) ? { ...x, content: content.get(String(x.storage)) } : x));
    return nodeRow(remote, n, st && typeof st === 'object' ? st : null, typed);
  });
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
      guest_hostname: kind === 'lxc' && cfg.hostname ? String(cfg.hostname).slice(0, 255) : null, mac_addresses: macs, os_type: cfg.ostype || null,
      cpu_count: g.maxcpu || null, memory_mb: g.maxmem ? Math.round(g.maxmem / 1048576) : null, disk_gb: g.maxdisk ? Math.round((g.maxdisk / 1073741824) * 10) / 10 : null,
      tags: Array.isArray(g.tags) ? g.tags.join(';') || null : g.tags || null, is_template: !!g.template,
      snapshots: snaps.map((s) => ({ name: s.name, description: s.description || null, created_at: s.snaptime ? new Date(s.snaptime * 1000) : null })),
    };
  });
  vms.warnings = warnings;
  vms.nodes = await pdmNodes(server, remotes).catch(() => null);
  return vms;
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
    const snaps = ((await pve(server, `/nodes/${r.node}/${kind}/${r.vmid}/snapshot`, true)) || []).filter((s) => s.name !== 'current');
    return {
      vmid: r.vmid, type: kind, name: r.name || cfg.hostname || null, node: r.node, status: r.status, ip_address: ip, guest_hostname: hostname ? String(hostname).slice(0, 255) : null, mac_addresses: macs,
      os_type: cfg.ostype || null, cpu_count: r.maxcpu || null, memory_mb: r.maxmem ? Math.round(r.maxmem / 1048576) : null,
      disk_gb: r.maxdisk ? Math.round((r.maxdisk / 1073741824) * 10) / 10 : null, tags: r.tags || null, is_template: !!r.template,
      snapshots: snaps.map((s) => ({ name: s.name, description: s.description || null, created_at: s.snaptime ? new Date(s.snaptime * 1000) : null })),
    };
  });
  vms.nodes = await pveNodes(server).catch(() => null);
  return vms;
}

async function discover(serverId) {
  const { rows } = await db.query('SELECT * FROM proxmox_servers WHERE id = $1', [serverId]);
  const server = rows[0];
  if (!server) throw new Error('Server not found');
  try {
    const vms = await fetchInventory(server);
    await db.withTx(async (c) => {
      for (const v of vms) {
        const { rows: r } = await c.query(
          `INSERT INTO proxmox_vms (server_id, vmid, type, name, node, status, ip_address, mac_addresses, os_type, cpu_count, memory_mb, disk_gb, tags, is_template, snapshot_count, guest_hostname, remote, last_seen)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17, now())
           ON CONFLICT (server_id, remote, vmid, type) DO UPDATE SET name = EXCLUDED.name, node = EXCLUDED.node, status = EXCLUDED.status,
             ip_address = COALESCE(EXCLUDED.ip_address, proxmox_vms.ip_address), ip_source = CASE WHEN EXCLUDED.ip_address IS NOT NULL THEN NULL ELSE proxmox_vms.ip_source END, mac_addresses = EXCLUDED.mac_addresses, os_type = EXCLUDED.os_type, cpu_count = EXCLUDED.cpu_count,
             memory_mb = EXCLUDED.memory_mb, disk_gb = EXCLUDED.disk_gb, tags = EXCLUDED.tags, is_template = EXCLUDED.is_template, snapshot_count = EXCLUDED.snapshot_count, guest_hostname = COALESCE(EXCLUDED.guest_hostname, proxmox_vms.guest_hostname), last_seen = now()
           RETURNING id`,
          [serverId, v.vmid, v.type, v.name, v.node, v.status, v.ip_address, v.mac_addresses, v.os_type, v.cpu_count, v.memory_mb, v.disk_gb, v.tags, v.is_template, v.snapshots.length, v.guest_hostname, v.remote || '']);
        await c.query('DELETE FROM proxmox_snapshots WHERE vm_id = $1', [r[0].id]);
        for (const s of v.snapshots) await c.query('INSERT INTO proxmox_snapshots (vm_id, name, description, created_at) VALUES ($1,$2,$3,$4)', [r[0].id, s.name, s.description, s.created_at]);
      }
      if (Array.isArray(vms.nodes)) {   // the nodes as they are now (null: they could not be read this time, the stored ones stay)
        await c.query('DELETE FROM proxmox_nodes WHERE server_id = $1', [serverId]);
        for (const n of vms.nodes) {
          await c.query(
            `INSERT INTO proxmox_nodes (server_id, remote, node, status, cpu_model, cpu_cores, cpu_used, mem_mb_total, mem_mb_used, storages, uptime_s, collected_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, now())
             ON CONFLICT (server_id, remote, node) DO NOTHING`,
            [serverId, n.remote, n.node, n.status, n.cpu_model, n.cpu_cores, n.cpu_used, n.mem_mb_total, n.mem_mb_used, JSON.stringify(n.storages || []), n.uptime_s]);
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
module.exports = { discover: require('./discoveryRunning').track('proxmox', discover), test };
