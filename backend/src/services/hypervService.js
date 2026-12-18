// Windows Hypervisor (Hyper-V) discovery: Ansible runs PowerShell on the host over SSH (Windows OpenSSH Server) or, when port 22 is closed, WinRM, and brings back its VMs.
// A server can instead be read by PowerShell on this server (collect_via = 'pwsh', hypervPwsh.js): Invoke-Command over WinRM, no Ansible, so no "Ansible requires PowerShell v5.1".
const path = require('path');
const net = require('net');
const db = require('../config/db');
const { decrypt } = require('../utils/crypto');
const { runPlaybook } = require('./ansibleRunner');
const pwsh = require('./hypervPwsh');

const PLAYBOOK = path.resolve(__dirname, '../../ansible/hyperv_discover.yml');
// Compatibility mode: Ansible's own Windows modules need PowerShell 5.1 on the host, so a host with less answers "Ansible requires PowerShell v5.1" (a few others fail in the
// module wrapper with "Module result deserialization failed"). That playbook copies a PowerShell script over and runs it (ansible.builtin.script, no Windows modules), which
// needs only PowerShell 3.0 and the Hyper-V module. A host is read that way when its server row says so (compat_mode), or once, automatically, after one of these two answers.
const PLAYBOOK_COMPAT = path.resolve(__dirname, '../../ansible/hyperv_discover_compat.yml');
const NEEDS_COMPAT = /requires PowerShell v?\d|Module result deserialization failed/i;
const NONE = '-';   // placeholder stored for a password that is not known yet
const passwordOf = (enc) => { try { const v = enc ? decrypt(enc) : ''; return v && v !== NONE ? v : ''; } catch { return ''; } };
const MSG = {
  login_failed: 'The username or password was rejected by the host',
  unreachable: 'The host could not be reached (check the address, that OpenSSH Server or WinRM is running on it, and the firewall)',
};

// Every run is an ansible-playbook process that can live for minutes: at most MAX_RUNS at a time, the rest wait their turn (a bounded queue),
// and a run already going for the same server is shared instead of started again.
const MAX_RUNS = 4; const MAX_WAITING = 50;
let active = 0; const waiting = []; const running = new Map();
async function slot(fn) {
  if (active >= MAX_RUNS) {
    if (waiting.length >= MAX_WAITING) throw new Error('Too many Hyper-V runs are waiting. Try again in a few minutes.');
    await new Promise((r) => waiting.push(r));   // the slot is handed over by whoever finishes
  } else active++;
  try { return await fn(); } finally { const next = waiting.shift(); if (next) next(); else active--; }
}
const once = (key, fn) => {
  if (running.has(key)) return running.get(key);
  const p = slot(fn).finally(() => running.delete(key));
  running.set(key, p); return p;
};

// How a host is reached: SSH (OpenSSH Server) when its port 22 answers, otherwise WinRM, which Windows Server has on by default (HTTPS 5986, else HTTP 5985).
// The ports are tried first with a plain TCP connect, so a host with nothing listening says so at once instead of after a slow Ansible failure.
const PORTS = { ssh: 22, winrmHttps: 5986, winrmHttp: 5985 };
// WinRM over plain HTTP (5985) keeps the payload encrypted but not the NTLM handshake: HYPERV_WINRM_HTTP=off refuses it, and HYPERV_WINRM_VERIFY_CERT=true checks
// the certificate on HTTPS (the default accepts the self-signed one Windows creates).
const probeMs = () => Math.max(1000, parseInt(process.env.HYPERV_PROBE_MS, 10) || 5000);
const internals = {
  /** Resolves true when the port accepts a connection, else the reason: 'ENOTFOUND' (name does not resolve), 'ECONNREFUSED', 'timeout' ... */
  probe: (host, port, ms = probeMs()) => new Promise((resolve) => {
    const s = net.connect({ host, port }); let done = false;
    const end = (r) => { if (!done) { done = true; s.destroy(); resolve(r); } };
    s.setTimeout(ms); s.once('connect', () => end(true)); s.once('timeout', () => end('timeout')); s.once('error', (e) => end((e && e.code) || 'error'));
  }),
};
async function transportOf(host, winrmOnly = false) {   // winrmOnly: PowerShell remoting has no SSH transport here
  const tried = [];
  const open = async (port) => { const r = await internals.probe(host, port); if (r !== true) tried.push(r || 'closed'); return r === true; };
  const unresolved = () => { if (tried[0] === 'ENOTFOUND' || tried[0] === 'EAI_AGAIN') throw new Error(`The host name "${host}" could not be resolved. Check the address of the server.`); };
  if (!winrmOnly && (await open(PORTS.ssh))) return { name: 'SSH', winrm: null };
  unresolved();
  if (await open(PORTS.winrmHttps)) return { name: `WinRM (HTTPS ${PORTS.winrmHttps})`, winrm: { port: PORTS.winrmHttps, https: true } };
  if (winrmOnly) unresolved();
  const httpOff = process.env.HYPERV_WINRM_HTTP === 'off';
  if (!httpOff && (await open(PORTS.winrmHttp))) return { name: `WinRM (HTTP ${PORTS.winrmHttp})`, winrm: { port: PORTS.winrmHttp, https: false } };
  const slow = tried.length && tried.every((t) => t === 'timeout');
  throw new Error(`${slow ? `No answer from ${host} (timed out). It may be off, unreachable from this server, or a firewall is dropping the connection.` : `Nothing answers on ${host}`}: ${winrmOnly ? '' : `not on SSH (port ${PORTS.ssh}) and `}not on WinRM (${httpOff ? `port ${PORTS.winrmHttps}` : `ports ${PORTS.winrmHttps} and ${PORTS.winrmHttp}`}). ${winrmOnly ? 'Start WinRM' : 'Start OpenSSH Server or WinRM'} on the host (WinRM: run "winrm quickconfig" in an elevated prompt) and allow that port in the Windows firewall.`);
}

/** Run the playbook against a server row; throws a readable Error when it did not work. Resolves to { data, via }. */
async function ask(server, listVms) {
  const password = passwordOf(server.password_encrypted);
  if (!server.username || server.username === NONE || !password) throw new Error('No login saved: enter the username and password for this server');
  if (server.collect_via === 'pwsh') {   // PowerShell on this server, over WinRM
    const w = await transportOf(server.host, true);
    try {
      const data = await pwsh.collect({ host: server.host, port: w.winrm.port, https: w.winrm.https, verifyCert: process.env.HYPERV_WINRM_VERIFY_CERT === 'true', username: server.username, password, listVms: !!listVms });
      return { data, via: `PowerShell over ${w.name}`, compat: false, port: `WinRM ${w.winrm.port}` };
    } catch (e) { throw new Error(`${e.message} (PowerShell on this server, over ${w.name})`); }
  }
  const via = await transportOf(server.host);
  const run = (playbook) => runPlaybook({ playbook, marker: 'HYPERV_JSON', payload: true, winrm: via.winrm, asset: { host: server.host, os: 'windows', username: server.username, password }, vars: { list_vms: !!listVms } });
  // What a failed run says, as one readable sentence. `where` adds how the host was reached (and that it was read in compatibility mode).
  const explain = (r, compat, where = true) => {
    const why = r.kind === 'failed' ? r.msg : `${MSG[r.kind] || r.kind}${r.msg ? `: ${r.msg}` : ''}`;
    if (via.winrm && /winrm or requests is not installed|No module named '?winrm|requests_ntlm/i.test(`${r.msg || ''} ${r.log || ''}`)) return `This host answers on WinRM, but the server that runs Ansible has no WinRM support. Install it there ("pip install pywinrm"), or start OpenSSH Server on the host.`;
    if (!where) return why;
    return via.winrm ? `${why} (over ${via.name}${compat ? ', compatibility mode' : ''})` : `${why}${compat ? ' (compatibility mode)' : ''}`;
  };

  let compat = !!server.compat_mode;   // set on the server row (by hand, or by an earlier run that needed it): go straight to the playbook that works on an old PowerShell
  let r = await run(compat ? PLAYBOOK_COMPAT : PLAYBOOK);
  if (r.kind !== 'present' && !compat && NEEDS_COMPAT.test(r.msg || '')) {
    const again = await run(PLAYBOOK_COMPAT);
    if (again.kind !== 'present') throw new Error(`${explain(r, false)}. Compatibility mode, which collects without Ansible's Windows modules, was tried as well and failed: ${explain(again, true, false)}`);
    r = again; compat = true;
    if (server.id) await db.query('UPDATE hyperv_servers SET compat_mode = TRUE WHERE id = $1', [server.id]);   // the next runs skip the attempt that cannot work
  }
  if (r.kind !== 'present') throw new Error(explain(r, compat));
  return { data: r.data, via: compat ? `${via.name}, compatibility mode` : via.name, compat, port: via.winrm ? `WinRM ${via.winrm.port}` : `SSH ${PORTS.ssh}` };
}

// What the host reports is data from a machine we do not control (and from guests): every value is checked and cut to its column before it is stored.
const list = (x) => (Array.isArray(x) ? x : x === null || x === undefined ? [] : [x]);   // PowerShell turns a one-item list into a plain value
const int = (n) => { const x = Math.round(Number(n)); return Number.isFinite(x) && x >= 0 && x <= 2147483647 ? x : null; };
const text = (s, max) => (s === null || s === undefined || s === '' ? null : String(s).replace(/[\u0000-\u001f]/g, ' ').slice(0, max));
const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const within = (n, max) => { const x = Number(n); return n !== null && n !== undefined && n !== '' && Number.isFinite(x) && x >= 0 && x <= max ? x : null; };
const MAC = /^[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5}$/;

async function discover(serverId) {
  return once(`d${serverId}`, async () => {
    const { rows } = await db.query('SELECT * FROM hyperv_servers WHERE id = $1', [serverId]);
    const server = rows[0];
    if (!server) throw new Error('Server not found');
    try {
      const { data: doc, compat, port } = await ask(server, true);
      const host = text(doc.host, 255) || server.host;
      const vms = list(doc.vms).filter((v) => v && v.guid && v.name);
      await db.withTx(async (c) => {
        for (const v of vms) {
          const ip = list(v.ips).map(String).find((a) => IPV4.test(a)) || null;
          const macs = list(v.macs).map((m) => String(m).toUpperCase()).filter((m) => MAC.test(m)).slice(0, 32);
          const snaps = list(v.snapshots).filter((s) => s && s.name);
          const disk = Number(v.disk_gb);
          const { rows: r } = await c.query(
            `INSERT INTO hyperv_vms (server_id, vm_guid, name, state, ip_address, mac_addresses, guest_os, guest_hostname, cpu_count, memory_mb, disk_gb, generation, snapshot_count, memory_type, uptime_s, last_seen)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15, now())
             ON CONFLICT (server_id, vm_guid) DO UPDATE SET name = EXCLUDED.name, state = EXCLUDED.state,
               ip_address = COALESCE(EXCLUDED.ip_address, hyperv_vms.ip_address), ip_source = CASE WHEN EXCLUDED.ip_address IS NOT NULL THEN NULL ELSE hyperv_vms.ip_source END,
               mac_addresses = EXCLUDED.mac_addresses, guest_os = COALESCE(EXCLUDED.guest_os, hyperv_vms.guest_os), guest_hostname = COALESCE(EXCLUDED.guest_hostname, hyperv_vms.guest_hostname),
               cpu_count = EXCLUDED.cpu_count, memory_mb = EXCLUDED.memory_mb, disk_gb = EXCLUDED.disk_gb, generation = EXCLUDED.generation, snapshot_count = EXCLUDED.snapshot_count, memory_type = COALESCE(EXCLUDED.memory_type, hyperv_vms.memory_type), uptime_s = COALESCE(EXCLUDED.uptime_s, hyperv_vms.uptime_s), last_seen = now()
             RETURNING id`,
            [serverId, text(v.guid, 64), text(v.name, 255), text(v.state, 32), ip, macs, text(v.os, 255), text(v.host_name || v.fqdn, 255), int(v.cpu), int(v.memory_mb || v.memory_startup_mb),
              Number.isFinite(disk) && disk >= 0 && disk < 1e7 ? disk : null, int(v.generation), snaps.length, /^(dynamic|static)$/i.test(String(v.memory_type || '')) ? String(v.memory_type)[0].toUpperCase() + String(v.memory_type).slice(1).toLowerCase() : null, int(v.uptime_s)]);
          await c.query('DELETE FROM hyperv_snapshots WHERE vm_id = $1', [r[0].id]);
          for (const s of snaps.slice(0, 200)) { const when = s.created ? new Date(s.created) : null; await c.query('INSERT INTO hyperv_snapshots (vm_id, name, created_at) VALUES ($1,$2,$3)', [r[0].id, text(s.name, 255), when && !Number.isNaN(when.getTime()) ? when : null]); }
        }
        const hw = doc.hw && typeof doc.hw === 'object' && !Array.isArray(doc.hw) ? doc.hw : null;   // the host's own details (older playbooks do not send them)
        if (hw) {
          await c.query(
            `INSERT INTO hyperv_host_info (server_id, host_name, manufacturer, model, cpu_pct, mem_mb_total, mem_mb_used, disk_gb_total, disk_gb_used, uptime_s, collected_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now())
             ON CONFLICT (server_id) DO UPDATE SET host_name = EXCLUDED.host_name, manufacturer = COALESCE(EXCLUDED.manufacturer, hyperv_host_info.manufacturer), model = COALESCE(EXCLUDED.model, hyperv_host_info.model),
               cpu_pct = EXCLUDED.cpu_pct, mem_mb_total = EXCLUDED.mem_mb_total, mem_mb_used = EXCLUDED.mem_mb_used, disk_gb_total = EXCLUDED.disk_gb_total, disk_gb_used = EXCLUDED.disk_gb_used,
               uptime_s = EXCLUDED.uptime_s, collected_at = now()`,
            [serverId, host, text(hw.manufacturer, 128), text(hw.model, 128), within(hw.cpu_pct, 100), int(hw.mem_total_mb), int(hw.mem_used_mb), within(hw.disk_total_gb, 1e9), within(hw.disk_used_gb, 1e9), int(hw.uptime_s)]);
        }
        await c.query('UPDATE hyperv_servers SET last_discovery_at = now(), last_error = NULL, last_via = $2 WHERE id = $1', [serverId, text(port, 64)]);
      });
      try { await require('../controllers/macMappingController').fillVmIps('hyperv_vms', serverId); } catch (e) { console.error('[hyperv] MAC mapping fill failed:', e.message); }
      return { server: server.name, host, vms: vms.length, ...(compat ? { compat: true } : {}) };
    } catch (e) {
      await db.query('UPDATE hyperv_servers SET last_error = $2 WHERE id = $1', [serverId, String(e.message).slice(0, 800)]);   // 800: a failure in both modes says two things
      throw e;
    }
  });
}

async function test(server) { const r = await once(`t${server.id}`, () => ask(server, false)); return { ok: true, via: r.via }; }
module.exports = { discover: require('./discoveryRunning').track('hyperv', discover), test, internals, PORTS };
