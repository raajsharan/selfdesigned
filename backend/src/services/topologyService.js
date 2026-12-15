// Migration & Discovery > Topology of VMware, Proxmox and Windows Hypervisor: one row per discovery server (address, login, status, last discovery, schedule and the
// totals of its hosts) that opens into its hosts (VMs by power state, hardware model, CPU / RAM / disk usage, uptime). Read-only; everything comes from the last discovery.
const db = require('../config/db');
const { isRunning } = require('./discoveryRunning');

// A VM that the last discovery did not see any more is not counted (same rule as "Not seen last run" on the dashboards); neither is a Proxmox template.
const SEEN = "NOT (v.last_seen < COALESCE(s.last_discovery_at, now()) - interval '1 minute')";
const PARTIAL = /^Read, but not everything/;   // a Datacenter Manager remote that could not be read: the others were stored

const SQL = {
  vmware: {
    servers: 'SELECT id, name, host, NULL::int AS port, NULL::text AS via, username, enabled, last_discovery_at, last_error, stats_error AS note FROM vmware_servers',
    vms: `SELECT v.server_id, v.host_name AS host_key, COUNT(*)::int AS vms, COUNT(*) FILTER (WHERE v.power_state = 'POWERED_ON')::int AS n_on, COUNT(*) FILTER (WHERE v.power_state = 'POWERED_OFF')::int AS n_off
      FROM vmware_vms v JOIN vmware_servers s ON s.id = v.server_id WHERE ${SEEN} GROUP BY 1, 2`,
    hosts: `SELECT h.server_id, h.name AS host_key, h.name, h.cluster, h.state, st.cpu_mhz_total AS cpu_total, st.cpu_mhz_used AS cpu_used, st.mem_mb_total AS mem_total, st.mem_mb_used AS mem_used,
        st.datastores AS disks, st.model, st.vendor, st.uptime_s
      FROM vmware_hosts h JOIN vmware_servers s ON s.id = h.server_id LEFT JOIN vmware_host_stats st ON st.server_id = h.server_id AND st.moid = h.moid
      WHERE NOT (h.last_seen < COALESCE(s.last_discovery_at, now()) - interval '1 minute')`,
  },
  proxmox: {
    servers: 'SELECT id, name, host, port, NULL::text AS via, username, enabled, last_discovery_at, last_error, NULL::text AS note FROM proxmox_servers',
    vms: `SELECT v.server_id, v.remote || chr(1) || COALESCE(v.node, '') AS host_key, COUNT(*)::int AS vms, COUNT(*) FILTER (WHERE v.status = 'running')::int AS n_on, COUNT(*) FILTER (WHERE v.status = 'stopped')::int AS n_off
      FROM proxmox_vms v JOIN proxmox_servers s ON s.id = v.server_id WHERE NOT v.is_template AND ${SEEN} GROUP BY 1, 2`,
    hosts: `SELECT n.server_id, n.remote || chr(1) || n.node AS host_key, (CASE WHEN n.remote <> '' THEN n.remote || ' / ' || n.node ELSE n.node END) AS name, NULL::text AS cluster, n.status AS state,
        n.cpu_cores AS cpu_total, n.cpu_used, n.mem_mb_total AS mem_total, n.mem_mb_used AS mem_used, n.storages AS disks, n.cpu_model AS model, NULL::text AS vendor, n.uptime_s, n.remote
      FROM proxmox_nodes n`,
  },
  hyperv: {
    servers: 'SELECT id, name, host, NULL::int AS port, last_via AS via, username, enabled, last_discovery_at, last_error, NULL::text AS note FROM hyperv_servers',
    vms: `SELECT v.server_id, '' AS host_key, COUNT(*)::int AS vms, COUNT(*) FILTER (WHERE v.state = 'Running')::int AS n_on, COUNT(*) FILTER (WHERE v.state IN ('Off', 'Saved'))::int AS n_off
      FROM hyperv_vms v JOIN hyperv_servers s ON s.id = v.server_id WHERE ${SEEN} GROUP BY 1, 2`,
    hosts: `SELECT s.id AS server_id, '' AS host_key, COALESCE(i.host_name, s.host) AS name, NULL::text AS cluster, NULL::text AS state, i.cpu_pct AS cpu_used, (CASE WHEN i.cpu_pct IS NULL THEN NULL ELSE 100 END) AS cpu_total,
        i.mem_mb_total AS mem_total, i.mem_mb_used AS mem_used, i.disk_gb_total, i.disk_gb_used, i.model, i.manufacturer AS vendor, i.uptime_s
      FROM hyperv_servers s LEFT JOIN hyperv_host_info i ON i.server_id = s.id
      WHERE i.server_id IS NOT NULL OR s.last_discovery_at IS NOT NULL`,
  },
};

const num = (x) => { const n = Number(x); return x !== null && x !== undefined && x !== '' && Number.isFinite(n) ? n : null; };
const round1 = (n) => Math.round(n * 10) / 10;
const pct = (used, total) => (total > 0 && used !== null ? Math.min(100, Math.max(0, round1((used / total) * 100))) : null);

/** The disks of one host as [{ key, total, used }]: a storage several hosts share has the same key on each of them, so a server counts it once. */
function disksOf(type, serverId, h) {
  if (type === 'hyperv') { const total = num(h.disk_gb_total); return total > 0 ? [{ key: 'local', total, used: Math.min(total, num(h.disk_gb_used) ?? 0) }] : []; }
  const raw = Array.isArray(h.disks) ? h.disks : [];
  if (type === 'vmware') {
    return raw.map((d) => { const total = num(d && d.capacity); return total > 0 ? { key: String(d.id || d.name), total, used: Math.min(total, Math.max(0, total - (num(d.free) ?? total))) } : null; }).filter(Boolean);
  }
  return raw.map((d) => { const total = num(d && d.total); return total > 0 ? { key: d.shared ? `s${String(d.id)}${h.remote || ''}` : `n${String(d.id)}${h.host_key}`, total, used: Math.min(total, num(d.used) ?? 0) } : null; }).filter(Boolean);
}

const modelOf = (list) => {
  const m = [...new Set(list.map((c) => c.model).filter(Boolean))];
  return m.length === 0 ? null : m.length === 1 ? m[0] : `Mixed (${m.length} models)`;
};

/** { schedule, servers: [...] } of one discovery page. `schedule` is the page's { enabled, interval_minutes }. */
async function build(type, scheduleSettings) {
  const q = SQL[type];
  const [servers, vms, hosts] = await Promise.all([db.query(`${q.servers} ORDER BY lower(name)`), db.query(q.vms), db.query(q.hosts)]);

  const hostsOf = new Map(); const vmsOf = new Map();
  for (const h of hosts.rows) { if (!hostsOf.has(h.server_id)) hostsOf.set(h.server_id, []); hostsOf.get(h.server_id).push(h); }
  for (const v of vms.rows) { if (!vmsOf.has(v.server_id)) vmsOf.set(v.server_id, []); vmsOf.get(v.server_id).push(v); }

  const out = servers.rows.map((s) => {
    const children = []; const byKey = new Map(); const disks = new Map();
    for (const h of hostsOf.get(s.id) || []) {
      const dl = disksOf(type, s.id, h);
      for (const d of dl) disks.set(d.key, d);
      const used = dl.reduce((a, d) => a + d.used, 0); const total = dl.reduce((a, d) => a + d.total, 0);
      const down = type === 'proxmox' && !!h.state && String(h.state).toLowerCase() !== 'online';   // a node that is not online has no uptime (rows stored before that was left empty hold 0)
      const c = { key: h.host_key, name: h.name, cluster: h.cluster || null, state: h.state || null, vms: 0, on: 0, off: 0, other: 0, model: h.model || null, vendor: h.vendor || null, uptime_s: down ? null : num(h.uptime_s),
        cpu: num(h.cpu_total) > 0 && num(h.cpu_used) !== null ? { used: num(h.cpu_used), total: num(h.cpu_total) } : null,
        mem: num(h.mem_total) > 0 && num(h.mem_used) !== null ? { used: num(h.mem_used), total: num(h.mem_total) } : null, disk: total > 0 ? { used, total } : null };
      if (!byKey.has(c.key)) byKey.set(c.key, c);
      children.push(c);
    }
    // VMs of a host that is not in the host list (the list could not be read, or the VM sits on a host that has left) get a row of their own; VMs with no host at all share "(unknown host)".
    for (const v of vmsOf.get(s.id) || []) {
      const k = v.host_key === null || v.host_key === undefined ? '' : String(v.host_key);
      let c = byKey.get(k);
      if (!c) {
        const bare = k === '' || k === '\u0001';
        const at = k.indexOf('\u0001');   // Proxmox: remote + \u0001 + node; the remote may be empty (a Proxmox VE cluster), then the host is just the node
        c = { key: k, name: bare ? '(unknown host)' : at < 0 ? k : [k.slice(0, at), k.slice(at + 1)].filter(Boolean).join(' / '), cluster: null, state: null, vms: 0, on: 0, off: 0, other: 0, model: null, vendor: null, uptime_s: null, cpu: null, mem: null, disk: null, unplaced: bare };
        byKey.set(k, c); children.push(c);
      }
      c.vms += v.vms; c.on += v.n_on; c.off += v.n_off; c.other += v.vms - v.n_on - v.n_off;
    }
    children.sort((a, b) => (a.unplaced ? 1 : 0) - (b.unplaced ? 1 : 0) || String(a.name).localeCompare(String(b.name), 'en', { numeric: true, sensitivity: 'base' }));

    const sum = (f) => children.reduce((a, c) => (c[f] ? { used: a.used + c[f].used, total: a.total + c[f].total, n: a.n + 1 } : a), { used: 0, total: 0, n: 0 });
    const cpu = sum('cpu'); const mem = sum('mem'); const dsk = [...disks.values()].reduce((a, d) => ({ used: a.used + d.used, total: a.total + d.total }), { used: 0, total: 0 });
    const ups = children.map((c) => c.uptime_s).filter((u) => u !== null);
    const partial = s.last_error && PARTIAL.test(s.last_error);
    const status = !s.enabled ? 'disabled' : isRunning(type, s.id) ? 'running' : s.last_error && !partial ? 'error' : !s.last_discovery_at ? 'never' : 'idle';
    const real = children.filter((c) => !c.unplaced);
    return {
      id: s.id, name: s.name, host: type === 'vmware' ? String(s.host).replace(/:\d+$/, '') : s.host, username: s.username || null,
      port: type === 'vmware' ? (String(s.host).match(/:(\d+)$/) || [])[1] || '443' : type === 'proxmox' ? s.port : s.via || null,
      enabled: !!s.enabled, status, error: s.last_error || null, note: partial ? s.last_error : s.note || null, last_discovery_at: s.last_discovery_at,
      vms: children.reduce((a, c) => a + c.vms, 0), hosts: real.length, model: modelOf(real),
      cpu_pct: pct(cpu.used, cpu.total), mem_pct: pct(mem.used, mem.total), disk_pct: pct(dsk.used, dsk.total), uptime_s: ups.length ? Math.min(...ups) : null,
      host_list: children.map((c) => ({ name: c.name, cluster: c.cluster, state: c.state, unplaced: !!c.unplaced, vms: c.vms, on: c.on, off: c.off, other: c.other, model: c.model, vendor: c.vendor, uptime_s: c.uptime_s,
        cpu_pct: c.cpu ? pct(c.cpu.used, c.cpu.total) : null, mem_pct: c.mem ? pct(c.mem.used, c.mem.total) : null, disk_pct: c.disk ? pct(c.disk.used, c.disk.total) : null })),
    };
  });
  return { schedule: { enabled: !!(scheduleSettings && scheduleSettings.enabled), interval_minutes: (scheduleSettings && scheduleSettings.interval_minutes) || null }, servers: out };
}

module.exports = { build };
