// Windows Hypervisor (Hyper-V) discovery: Ansible runs PowerShell on the host over SSH (Windows OpenSSH Server) and brings back its VMs.
const path = require('path');
const db = require('../config/db');
const { decrypt } = require('../utils/crypto');
const { runPlaybook } = require('./ansibleRunner');

const PLAYBOOK = path.resolve(__dirname, '../../ansible/hyperv_discover.yml');
const NONE = '-';   // placeholder stored for a password that is not known yet
const passwordOf = (enc) => { try { const v = enc ? decrypt(enc) : ''; return v && v !== NONE ? v : ''; } catch { return ''; } };
const MSG = {
  login_failed: 'The username or password was rejected by the host',
  unreachable: 'The host could not be reached over SSH (is OpenSSH Server running on it, and port 22 open?)',
};

/** Run the playbook against a server row; throws a readable Error when it did not work. */
async function ask(server, listVms) {
  const password = passwordOf(server.password_encrypted);
  if (!server.username || !password) throw new Error('No login saved: enter the username and password for this server');
  const r = await runPlaybook({ playbook: PLAYBOOK, marker: 'HYPERV_JSON', payload: true, asset: { host: server.host, os: 'windows', username: server.username, password }, vars: { list_vms: !!listVms } });
  if (r.kind !== 'present') throw new Error(r.kind === 'failed' ? r.msg : `${MSG[r.kind] || r.kind}${r.msg ? `: ${r.msg}` : ''}`);
  return r.data;
}

const list = (x) => (Array.isArray(x) ? x : x === null || x === undefined ? [] : [x]);   // PowerShell turns a one-item list into a plain value
const int = (n) => (Number.isFinite(Number(n)) ? Math.round(Number(n)) : null);

async function discover(serverId) {
  const { rows } = await db.query('SELECT * FROM hyperv_servers WHERE id = $1', [serverId]);
  const server = rows[0];
  if (!server) throw new Error('Server not found');
  try {
    const doc = await ask(server, true);
    const host = String(doc.host || server.host).slice(0, 255);
    const vms = list(doc.vms);
    await db.withTx(async (c) => {
      for (const v of vms) {
        const ips = list(v.ips).filter(Boolean); const macs = list(v.macs).filter(Boolean); const snaps = list(v.snapshots);
        const { rows: r } = await c.query(
          `INSERT INTO hyperv_vms (server_id, vm_guid, name, state, ip_address, mac_addresses, guest_os, guest_hostname, cpu_count, memory_mb, disk_gb, generation, snapshot_count, last_seen)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13, now())
           ON CONFLICT (server_id, vm_guid) DO UPDATE SET name = EXCLUDED.name, state = EXCLUDED.state,
             ip_address = COALESCE(EXCLUDED.ip_address, hyperv_vms.ip_address), ip_source = CASE WHEN EXCLUDED.ip_address IS NOT NULL THEN NULL ELSE hyperv_vms.ip_source END,
             mac_addresses = EXCLUDED.mac_addresses, guest_os = COALESCE(EXCLUDED.guest_os, hyperv_vms.guest_os), guest_hostname = COALESCE(EXCLUDED.guest_hostname, hyperv_vms.guest_hostname),
             cpu_count = EXCLUDED.cpu_count, memory_mb = EXCLUDED.memory_mb, disk_gb = EXCLUDED.disk_gb, generation = EXCLUDED.generation, snapshot_count = EXCLUDED.snapshot_count, last_seen = now()
           RETURNING id`,
          [serverId, String(v.guid).slice(0, 64), String(v.name || '').slice(0, 255), v.state ? String(v.state).slice(0, 32) : null, ips[0] || null, macs.map((m) => String(m).toUpperCase()),
            v.os ? String(v.os).slice(0, 255) : null, v.fqdn ? String(v.fqdn).slice(0, 255) : null, int(v.cpu), int(v.memory_mb || v.memory_startup_mb), Number.isFinite(Number(v.disk_gb)) ? Number(v.disk_gb) : null, int(v.generation), snaps.length]);
        await c.query('DELETE FROM hyperv_snapshots WHERE vm_id = $1', [r[0].id]);
        for (const s of snaps) await c.query('INSERT INTO hyperv_snapshots (vm_id, name, created_at) VALUES ($1,$2,$3)', [r[0].id, String(s.name || '').slice(0, 255), s.created ? new Date(s.created) : null]);
      }
      await c.query('UPDATE hyperv_servers SET last_discovery_at = now(), last_error = NULL WHERE id = $1', [serverId]);
    });
    try { await require('../controllers/macMappingController').fillVmIps('hyperv_vms', serverId); } catch (e) { console.error('[hyperv] MAC mapping fill failed:', e.message); }
    return { server: server.name, host, vms: vms.length };
  } catch (e) {
    await db.query('UPDATE hyperv_servers SET last_error = $2 WHERE id = $1', [serverId, String(e.message).slice(0, 500)]);
    throw e;
  }
}

async function test(server) { await ask(server, false); return true; }
module.exports = { discover, test };
