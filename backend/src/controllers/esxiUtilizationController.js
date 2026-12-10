// ESXi utilization: capacity and current usage of every ESXi host (read at discovery time), with the department, location and owner of its inventory record.
// The list is every ESXi host on "Virtual Env. Records" PLUS every discovered host that is not on it, so the count here matches the inventory: a record that
// discovery has not reached yet is listed too (flagged, with why), and one host seen twice (through vCenter and as a standalone ESXi server) is one row.
// The page does the grouping and the percentages; this returns one row per host and how each VMware server stands.
const db = require('../config/db');
const { loadHostRecords, hostKeys, IPV4 } = require('../utils/hostRecords');
const { sendCsv } = require('../utils/csv');
const { audit } = require('../services/auditService');
const { forbidden, conflict } = require('../utils/httpError');

const TIB = 1024 ** 4;
const round = (n, d = 1) => (n === null || n === undefined ? null : Math.round(n * 10 ** d) / 10 ** d);
const per = (v, div, d) => (v === null || v === undefined ? null : round(v / div, d));   // null stays null (null / 1000 would be 0)
const hasCapacity = (h) => !(h.cpu_mhz_total === null && h.mem_mb_total === null && !(h.datastores || []).length);
const stripPort = (h) => String(h || '').replace(/:\d+$/, '').toLowerCase();

/** A vSphere connection / power state in words: "notResponding" and "NOT_RESPONDING" -> "not responding". */
const stateText = (s) => String(s || '').replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();

/**
 * Why a host has no capacity figures. What the server said (it can hold addresses and fault text) goes only to users who may open VMware Discovery,
 * the people who see that server's own error; the others get a plain sentence.
 */
function whyNoCapacity(h, detail) {
  if (/disconnected|not.?responding/i.test(h.state || '')) return `The host is ${stateText(h.state)}, so there are no capacity figures for it.`;
  if (h.stats_error) return detail ? h.stats_error : 'The capacity of this server\'s hosts could not be read at the last discovery. Someone who can open VMware Discovery can see why.';
  return 'The server did not report capacity for this host (the account may not be allowed to read host hardware and statistics).';
}

/** Why an ESXi record of Virtual Env. Records has no discovered host: `s` is the VMware server registered for it (or null). */
function whyNotDiscovered(s, seeWhy) {
  if (!s) return `Not set up for discovery: no VMware server has this address. ${seeWhy ? 'Press "Refresh from servers" to add it from this record (the record needs its login), or add it on VMware Discovery.' : 'Someone who can open VMware Discovery can add it.'}`;
  if (!s.enabled) return `Registered as the discovery server "${s.name}" but switched off, usually because its login is missing.${seeWhy ? ' Add the login on VMware Discovery.' : ''}`;
  if (s.last_error) return seeWhy ? `Discovery of "${s.name}" failed: ${s.last_error}` : `Discovery of "${s.name}" failed at its last run.`;
  if (!s.last_discovery_at) return `Registered as "${s.name}" but not discovered yet.${seeWhy ? ' Press "Refresh from servers".' : ''}`;
  return `"${s.name}" was discovered, but it reported no host that matches this record.`;
}

/** How one VMware server stands: ok | partial (some hosts without capacity) | no_hosts | never | error | disabled, and what to do about it. */
function serverStatus(s, hosts, withCapacity) {
  if (!s.enabled) return { status: 'disabled', note: 'Switched off, so it is not discovered (usually because its login is missing). Open it on the VMware Discovery page, add the login and switch it on.' };
  if (s.last_error) return { status: 'error', note: s.last_error };
  if (!s.last_discovery_at) return { status: 'never', note: 'Not discovered yet. Run a refresh.' };
  if (!hosts) return { status: 'no_hosts', note: s.stats_error ? `The discovery reported no ESXi hosts. ${s.stats_error}` : 'The discovery finished but reported no ESXi hosts.' };
  if (s.stats_error) return { status: 'partial', note: s.stats_error };   // already a sentence: what could not be read, and why
  if (withCapacity < hosts) return { status: 'partial', note: `${hosts - withCapacity} of ${hosts} hosts did not report capacity.` };
  return { status: 'ok', note: null };
}

const NO_FIGURES = { cpu_ghz_total: null, cpu_ghz_used: null, ram_gb_total: null, ram_gb_used: null, storage_tb_total: null, storage_tb_used: null, datastores: [], collected_at: null };

/**
 * One row per ESXi host: every ESXi record of Virtual Env. Records (discovered or not) and every other discovered host (has_stats says whether it reported
 * capacity, discovered whether discovery has seen it), and, for users who may open VMware Discovery, one row per VMware server.
 */
async function load(req) {
  const rows = (await db.query(
    `SELECT h.server_id, s.name AS server_name, s.host AS server_host, s.is_standalone_esxi, s.stats_error, h.moid, h.name, h.cluster, h.datacenter, h.state,
            st.cpu_mhz_total, st.cpu_mhz_used, st.mem_mb_total, st.mem_mb_used, st.datastores, st.collected_at, st.ips,
            (SELECT COUNT(*)::int FROM vmware_vms v WHERE v.server_id = h.server_id AND v.host_name = h.name) AS vms
     FROM vmware_hosts h JOIN vmware_servers s ON s.id = h.server_id LEFT JOIN vmware_host_stats st ON st.server_id = h.server_id AND st.moid = h.moid
     WHERE h.last_seen >= (SELECT MAX(h2.last_seen) FROM vmware_hosts h2 WHERE h2.server_id = h.server_id) - interval '1 day'   -- hosts that vanished from a server drop out
     ORDER BY lower(h.name)`)).rows;
  const vmServers = (await db.query('SELECT id, name, host, is_standalone_esxi, enabled, last_discovery_at, last_error, stats_error, record_id FROM vmware_servers ORDER BY lower(name)')).rows;

  // Department, location, owner and IP come from the inventory record of the host, on pages this user may open. The record is found by the host's addresses and
  // name (a standalone ESXi server IS the host, so its address comes first; a default name like localhost.localdomain is never used); the "Virtual Env. Records"
  // page wins, and it works even when that page's fields have no roles. See utils/hostRecords.js.
  const recs = await loadHostRecords(req.user);
  const seeWhy = req.user.pages.has('vmware');   // may see what a server said about a failed read

  // 1. every discovered host
  const built = rows.map((h) => {
    const has = hasCapacity(h);
    const keys = hostKeys({ name: h.name, standalone: h.is_standalone_esxi, serverHost: h.server_host, ips: h.ips || [] });
    const rec = recs.find(keys);
    const ds = has ? (h.datastores || []).map((d) => ({ key: `${h.server_id}:${d.id}`, name: d.name, total_tb: round(d.capacity / TIB, 3), used_tb: round((d.capacity - (d.free || 0)) / TIB, 3) })) : [];
    return {
      key: `${h.server_id}:${h.moid}`, name: h.name, server: h.server_name, cluster: h.cluster, datacenter: h.datacenter, state: h.state, vms: h.vms,
      department: (rec && recs.detail(rec, 'department')) || 'Unassigned', location: (rec && recs.detail(rec, 'location')) || 'Unknown', owner: (rec && recs.detail(rec, 'owner')) || 'Unassigned', in_inventory: !!rec, tried: rec ? null : keys,   // tried: what was looked for when no record was found
      record_id: rec ? rec.id : null, discovered: true, also_via: [],
      ip: (rec && recs.detail(rec, 'ip')) || (h.ips || [])[0] || (IPV4.test(h.name) ? h.name : null) || (h.is_standalone_esxi ? stripPort(h.server_host) : null),   // the record's IP, else the host's own address
      has_stats: has, note: has ? null : whyNoCapacity(h, seeWhy),
      cpu_ghz_total: has ? per(h.cpu_mhz_total, 1000, 2) : null, cpu_ghz_used: has ? per(h.cpu_mhz_used, 1000, 2) : null,
      ram_gb_total: has ? per(h.mem_mb_total, 1024, 1) : null, ram_gb_used: has ? per(h.mem_mb_used, 1024, 1) : null,
      storage_tb_total: has ? round(ds.reduce((n, d) => n + d.total_tb, 0), 3) : null, storage_tb_used: has ? round(ds.reduce((n, d) => n + d.used_tb, 0), 3) : null, datastores: ds,
      collected_at: has ? h.collected_at : null,
    };
  });

  // 2. one row per record: the same ESXi seen twice (through vCenter and as a standalone server registered from its record) is one host; the row that has capacity wins
  const best = (a, b) => (a.has_stats !== b.has_stats ? a.has_stats : String(a.collected_at || '') >= String(b.collected_at || ''));
  const byRecord = new Map(); const loose = [];
  for (const r of built) {
    if (r.record_id === null) { loose.push(r); continue; }
    const prev = byRecord.get(r.record_id);
    if (!prev) { byRecord.set(r.record_id, r); continue; }
    const [win, lose] = best(r, prev) ? [r, prev] : [prev, r];
    win.also_via = [...new Set([...win.also_via, ...lose.also_via, lose.server])].filter((x) => x && x !== win.server);
    byRecord.set(r.record_id, win);
  }

  // 3. every ESXi record of Virtual Env. Records: its discovered host, or a row saying it has not been discovered and why
  const out = [...loose]; const onVenv = new Set(recs.esxi.map((e) => e.id));
  for (const r of byRecord.values()) if (!onVenv.has(r.record_id)) out.push(r);
  const summary = { records: recs.esxi.length, with_capacity: 0, without_capacity: 0, not_discovered: 0, elsewhere: out.length };
  for (const e of recs.esxi) {
    const r = byRecord.get(e.id);
    if (r) { out.push(r); if (r.has_stats) summary.with_capacity++; else summary.without_capacity++; continue; }
    const texts = recs.texts(e.rec);
    const s = vmServers.find((x) => x.record_id === e.id || texts.has(stripPort(x.host))) || null;
    summary.not_discovered++;
    out.push({
      key: `record:${e.id}`, name: e.name || e.ip || `Record ${e.id}`, server: s ? s.name : null, cluster: null, datacenter: null, state: null, vms: null,
      department: recs.detail(e.rec, 'department') || 'Unassigned', location: recs.detail(e.rec, 'location') || 'Unknown', owner: recs.detail(e.rec, 'owner') || 'Unassigned', in_inventory: true, tried: null,
      record_id: e.id, discovered: false, also_via: [], ip: e.ip, has_stats: false, note: whyNotDiscovered(s, seeWhy), ...NO_FIGURES,
    });
  }
  const hosts = out.sort((a, b) => String(a.name).toLowerCase().localeCompare(String(b.name).toLowerCase()));
  const last = hosts.reduce((m, h) => (h.collected_at && (!m || h.collected_at > m) ? h.collected_at : m), null);

  // Every VMware server and what it contributed: a host that is missing here is traced to its server. Only for users who may open VMware Discovery.
  let servers = null;
  if (seeWhy) {
    const perServer = new Map();
    for (const h of built) { const c = perServer.get(h.key.split(':')[0]) || { hosts: 0, with_capacity: 0 }; c.hosts++; if (h.has_stats) c.with_capacity++; perServer.set(h.key.split(':')[0], c); }
    servers = vmServers.map((s) => {
      const c = perServer.get(String(s.id)) || { hosts: 0, with_capacity: 0 };
      return { id: s.id, name: s.name, address: s.host, kind: s.is_standalone_esxi ? 'ESXi host' : 'vCenter', enabled: s.enabled, last_discovery_at: s.last_discovery_at, hosts: c.hosts, with_capacity: c.with_capacity, ...serverStatus(s, c.hosts, c.with_capacity) };
    });
  }
  return { hosts, without_stats: hosts.filter((h) => !h.has_stats).length, collected_at: last, servers, inventory: summary };
}

exports.get = async (req, res) => res.json(await load(req));

let refreshing = false;
/**
 * Brings the whole list up to date: registers the ESXi / vCenter inventory records that are not a discovery server yet, discovers every enabled VMware
 * server (the same read-only discovery as the VMware Discovery page) and returns the fresh list with what each server did.
 */
exports.refresh = async (req, res) => {
  if (!req.user.pages.has('vmware')) throw forbidden('Refreshing runs the VMware discovery, which needs access to the VMware Discovery page.');
  if (refreshing) throw conflict('A refresh is already running. Wait for it to finish, then reload the page.');
  refreshing = true;
  try {
    let sync = null;
    try { sync = await require('../services/discoveryRegistrationService').syncExisting(req, 'vmware'); } catch (e) { sync = { error: String(e.message).slice(0, 200) }; }
    const results = await require('../services/vmwareSchedulerService').runAll();
    audit(req, 'discover', 'esxi_utilization', 'all', { results, sync: sync && !sync.error ? { checked: sync.checked, created: sync.created, updated: sync.updated } : sync });
    res.json({ sync, results, ...(await load(req)) });
  } finally { refreshing = false; }
};

exports.csv = async (req, res) => {
  const { hosts } = await load(req);
  const pct = (u, t) => (t ? Math.round((u / t) * 100) : '');
  audit(req, 'export', 'esxi_utilization', null, { rows: hosts.length });
  sendCsv(res, `esxi-utilization-${new Date().toISOString().slice(0, 10)}.csv`,
    [['name', 'Host'], ['ip', 'IP Address'], ['server', 'Server'], ['department', 'Department'], ['owner', 'Owner'], ['location', 'Location'], ['vms', 'VMs'],
      ['cpu_ghz_total', 'CPU total (GHz)'], ['cpu_ghz_used', 'CPU used (GHz)'], ['cpu_used_pct', 'CPU used %'], ['cpu_free_pct', 'CPU free %'],
      ['ram_gb_total', 'RAM total (GB)'], ['ram_gb_used', 'RAM used (GB)'], ['ram_used_pct', 'RAM used %'], ['ram_free_pct', 'RAM free %'],
      ['storage_tb_total', 'Storage total (TB)'], ['storage_tb_used', 'Storage used (TB)'], ['storage_used_pct', 'Storage used %'], ['storage_free_pct', 'Storage free %'], ['collected_at', 'Collected'],
      ['discovery', 'Discovered'], ['capacity', 'Capacity data']].map(([key, label]) => ({ key, label })),
    hosts.map((h) => ({ ...h,
      cpu_used_pct: pct(h.cpu_ghz_used, h.cpu_ghz_total), cpu_free_pct: h.cpu_ghz_total ? 100 - pct(h.cpu_ghz_used, h.cpu_ghz_total) : '',
      ram_used_pct: pct(h.ram_gb_used, h.ram_gb_total), ram_free_pct: h.ram_gb_total ? 100 - pct(h.ram_gb_used, h.ram_gb_total) : '',
      storage_used_pct: pct(h.storage_tb_used, h.storage_tb_total), storage_free_pct: h.storage_tb_total ? 100 - pct(h.storage_tb_used, h.storage_tb_total) : '',
      discovery: h.discovered ? 'yes' : 'no', capacity: h.has_stats ? 'yes' : `no: ${h.note}` })));
};
