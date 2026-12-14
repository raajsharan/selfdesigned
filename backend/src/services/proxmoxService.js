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
  return vms;
}

async function fetchInventory(server) {
  let resources;
  try { resources = (await pve(server, '/cluster/resources?type=vm')) || []; }
  catch (e) { if (/\/cluster\/resources\?type=vm -> HTTP (404|501)/.test(e.message)) return fetchPdmInventory(server); throw e; }   // not a Proxmox VE: a Datacenter Manager
  return inChunks(resources, 6, async (r) => {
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
module.exports = { discover, test };
