// One controller factory for both hypervisor discovery pages (VMware vSphere, Proxmox VE).
const db = require('../config/db');
const { encrypt } = require('../utils/crypto');
const { sendCsv } = require('../utils/csv');
const { bad, notFound, conflict, forbidden } = require('../utils/httpError');
const { pageKey } = require('../config/pages');
const { getPageBySlug } = require('../services/pageService');
const { createFromData } = require('./recordController');
const { audit } = require('../services/auditService');
const teams = require('../services/teamsNotificationService');
const { loadInventoryIndex, classify, redact, macKey } = require('../services/reconcileService');
const addFields = require('../services/addFieldsService');
const { parentList } = require('../utils/dropdownParents');

const MISSING = "(v.last_seen < COALESCE(s.last_discovery_at, now()) - interval '1 minute')";
const TYPES = {
  vmware: {
    serversTable: 'vmware_servers', vmsTable: 'vmware_vms', snapTable: 'vmware_snapshots', secrets: { password: 'password_encrypted' }, needs: (b) => (b.password ? null : 'password is required'),
    serverCols: ['name', 'host', 'username', 'verify_ssl', 'is_standalone_esxi', 'enabled'],
    view: `SELECT v.id, v.server_id, s.name AS server_name, v.moid AS ref, v.name, v.power_state AS state, v.ip_address, v.ip_source, v.mac_addresses, v.guest_os AS os,
      v.cpu_count, v.memory_mb, v.host_name AS host, v.cluster, v.datacenter, v.snapshot_count, v.last_seen, v.tools_status AS extra,
      v.guest_hostname, v.disk_gb, (v.power_state = 'POWERED_OFF') AS is_off, ${MISSING} AS is_missing, FALSE AS is_template, v.folder
      FROM vmware_vms v JOIN vmware_servers s ON s.id = v.server_id`,
    offLabel: 'Powered off', svc: () => require('../services/vmwareService'), sched: () => require('../services/vmwareSchedulerService'),
  },
  proxmox: {
    serversTable: 'proxmox_servers', vmsTable: 'proxmox_vms', snapTable: 'proxmox_snapshots', secrets: { password: 'password_encrypted', token_secret: 'token_secret_encrypted' },
    needs: (b) => ((b.username && b.password) || (b.token_id && b.token_secret) ? null : 'Enter the username and password, or an API token ID and secret'),
    serverCols: ['name', 'host', 'port', 'username', 'realm', 'token_id', 'verify_ssl', 'enabled'],
    view: `SELECT v.id, v.server_id, s.name AS server_name, v.vmid::text AS ref, v.name, v.status AS state, v.ip_address, v.ip_source, v.mac_addresses, v.os_type AS os,
      v.cpu_count, v.memory_mb, v.node AS host, NULL::text AS cluster, s.name AS datacenter, v.snapshot_count, v.last_seen, v.type AS extra,
      v.guest_hostname, v.disk_gb, (v.status = 'stopped') AS is_off, ${MISSING} AS is_missing, v.is_template, NULL::text AS folder
      FROM proxmox_vms v JOIN proxmox_servers s ON s.id = v.server_id`,
    offLabel: 'Stopped', svc: () => require('../services/proxmoxService'), sched: () => require('../services/proxmoxSchedulerService'),
  },
  hyperv: {
    serversTable: 'hyperv_servers', vmsTable: 'hyperv_vms', snapTable: 'hyperv_snapshots', secrets: { password: 'password_encrypted' },
    needs: (b) => (b.username && b.password ? null : 'username and password are required'),
    serverCols: ['name', 'host', 'username', 'enabled'],
    view: `SELECT v.id, v.server_id, s.name AS server_name, v.vm_guid AS ref, v.name, v.state, v.ip_address, v.ip_source, v.mac_addresses, v.guest_os AS os,
      v.cpu_count, v.memory_mb, s.host AS host, NULL::text AS cluster, s.name AS datacenter, v.snapshot_count, v.last_seen, ('Generation ' || v.generation) AS extra,
      v.guest_hostname, v.disk_gb, (v.state IN ('Off', 'Saved')) AS is_off, ${MISSING} AS is_missing, FALSE AS is_template, NULL::text AS folder
      FROM hyperv_vms v JOIN hyperv_servers s ON s.id = v.server_id`,
    offLabel: 'Off', svc: () => require('../services/hypervService'), sched: () => require('../services/hypervSchedulerService'),
  },
};

const guessOsType = (os = '') => (/windows/i.test(os) ? 'Windows' : /esxi/i.test(os) ? 'VMware ESXi' : /linux|ubuntu|debian|centos|rhel|red hat|suse|alma|rocky|l2[46]|other26|oracle/i.test(os) ? 'Linux' : null);

module.exports = function buildDiscoveryController(typeKey) {
  const T = TYPES[typeKey];
  const SECRET_COLS = Object.values(T.secrets);
  const secretOf = (row) => { const rest = { ...row }; let has = false; for (const c of SECRET_COLS) { has = has || !!row[c]; rest[c] = undefined; } return { ...rest, has_secret: has }; };

  function where(q) {
    const p = []; const w = ['TRUE'];
    if (q.state) { p.push(q.state); w.push(`state = $${p.length}`); }
    if (q.server_id) { p.push(parseInt(q.server_id, 10)); w.push(`server_id = $${p.length}`); }
    if (q.vm_id) { p.push(parseInt(q.vm_id, 10)); w.push(`id = $${p.length}`); }
    for (const c of ['cluster', 'host', 'datacenter']) if (q[c]) { p.push(q[c]); w.push(`${c} = $${p.length}`); }
    if (q.stale === '1') w.push('(is_missing OR is_off)');
    if (q.q) { p.push(`%${String(q.q).replace(/[%_\\]/g, '\\$&')}%`); w.push(`(name ILIKE $${p.length} OR ip_address ILIKE $${p.length} OR os ILIKE $${p.length} OR array_to_string(mac_addresses, ',') ILIKE $${p.length})`); }
    return { sql: w.join(' AND '), p };
  }

  const servers = {
    list: async (req, res) => res.json((await db.query(`SELECT * FROM ${T.serversTable} ORDER BY name`)).rows.map(secretOf)),
    create: async (req, res) => {
      const missing = T.needs(req.body); if (missing) throw bad(missing[0].toUpperCase() + missing.slice(1));
      const cols = T.serverCols.filter((c) => req.body[c] !== undefined && req.body[c] !== '' && req.body[c] !== null);
      const secs = Object.keys(T.secrets).filter((f) => req.body[f]);
      const all = [...cols, ...secs.map((f) => T.secrets[f])];
      const { rows } = await db.query(
        `INSERT INTO ${T.serversTable} (${all.join(',')}) VALUES (${all.map((_, i) => `$${i + 1}`).join(',')}) RETURNING *`,
        [...cols.map((c) => req.body[c]), ...secs.map((f) => encrypt(req.body[f]))]);
      audit(req, 'create', `${typeKey}_server`, rows[0].id, { name: rows[0].name });
      res.status(201).json(secretOf(rows[0]));
    },
    update: async (req, res) => {
      // The stored password / token must not be redirected: changing where it is sent needs the secret to be typed again.
      const { rows: now } = await db.query(`SELECT * FROM ${T.serversTable} WHERE id = $1`, [req.params.id]);
      if (!now[0]) throw notFound('Server not found');
      const same = (c) => String(req.body[c] ?? '') === String(now[0][c] ?? '');
      const moved = ['host', 'port', 'username', 'realm', 'token_id'].some((c) => T.serverCols.includes(c) && req.body[c] !== undefined && !same(c));
      const typed = Object.keys(T.secrets).filter((f) => req.body[f]);
      if (moved && !typed.length) throw bad('You changed where or how this server is reached. Enter the password (or token secret) again to save it.');
      const sets = []; const v = [];
      for (const c of T.serverCols) if (req.body[c] !== undefined) { v.push(req.body[c] === '' && !['name', 'host', 'realm', 'username'].includes(c) ? null : req.body[c]); sets.push(`${c} = $${v.length}`); }
      for (const f of typed) { v.push(encrypt(req.body[f])); sets.push(`${T.secrets[f]} = $${v.length}`); }
      if (!sets.length) throw bad('Nothing to update');
      v.push(req.params.id);
      const { rows } = await db.query(`UPDATE ${T.serversTable} SET ${sets.join(', ')} WHERE id = $${v.length} RETURNING *`, v);
      if (!rows[0]) throw notFound('Server not found');
      audit(req, 'update', `${typeKey}_server`, rows[0].id, { name: rows[0].name });
      res.json(secretOf(rows[0]));
    },
    remove: async (req, res) => {
      const { rows } = await db.query(`DELETE FROM ${T.serversTable} WHERE id = $1 RETURNING name`, [req.params.id]);
      if (!rows[0]) throw notFound('Server not found');
      audit(req, 'delete', `${typeKey}_server`, req.params.id, { name: rows[0].name });
      res.json({ ok: true });
    },
    test: async (req, res) => {
      const { rows } = await db.query(`SELECT * FROM ${T.serversTable} WHERE id = $1`, [req.params.id]);
      if (!rows[0]) throw notFound('Server not found');
      try { const r = await T.svc().test(rows[0]); res.json({ ok: true, ...(r && r.via ? { via: r.via } : {}) }); } catch (e) { res.status(502).json({ error: `Connection failed: ${e.message}` }); }
    },
  };

  const discover = async (req, res) => {
    let results;
    if (req.params.serverId) {
      try { results = [{ ok: true, ...(await T.svc().discover(req.params.serverId)) }]; }
      catch (e) { if (/not found/i.test(e.message)) throw notFound(e.message); results = [{ ok: false, error: e.message }]; }
    } else results = await T.sched().runAll();
    audit(req, 'discover', typeKey, req.params.serverId || 'all', { results });
    res.json({ results });
  };

  const list = async (req, res) => {
    const { sql, p } = where(req.query);
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(500, Math.max(1, parseInt(req.query.pageSize, 10) || 50));
    const total = (await db.query(`SELECT COUNT(*)::int n FROM (${T.view}) t WHERE ${sql}`, p)).rows[0].n;
    const { rows } = await db.query(`SELECT * FROM (${T.view}) t WHERE ${sql} ORDER BY lower(name) LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`, p);
    const idx = await loadInventoryIndex();
    res.json({ rows: rows.map((v) => {
      const cl = classify({ name: v.name, ip: v.ip_address, macs: v.mac_addresses }, idx); const seen = cl.status !== 'not_in_inventory' ? redact(cl, req.user) : null;
      return { ...v, in_inventory: cl.status !== 'not_in_inventory', inventory_page: seen && seen.asset ? seen.asset.source : null, inventory_by: seen ? cl.matched_by : null };
    }), total, page, pageSize });
  };

  const exportCsv = async (req, res) => {
    const { sql, p } = where(req.query);
    const { rows } = await db.query(`SELECT * FROM (${T.view}) t WHERE ${sql} ORDER BY lower(name) LIMIT 50000`, p);
    audit(req, 'export', typeKey, null, { rows: rows.length });
    sendCsv(res, `${typeKey}-vms-${new Date().toISOString().slice(0, 10)}.csv`,
      [['server_name', 'Server'], ['name', 'Name'], ['state', 'State'], ['ip_address', 'IP'], ['mac_addresses', 'MAC addresses'], ['os', 'OS'], ['cpu_count', 'CPU'], ['memory_mb', 'Memory (MB)'],
       ['datacenter', 'Datacenter'], ['cluster', 'Cluster'], ['host', 'Host / Node'], ['snapshot_count', 'Snapshots'], ['last_seen', 'Last seen']].map(([key, label]) => ({ key, label })),
      rows.map((r) => ({ ...r, mac_addresses: (r.mac_addresses || []).join(' ') })));
  };

  const dashboard = async (req, res) => {
    const q = async (sql) => (await db.query(sql)).rows;
    const [totals] = await q(`SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE is_off)::int AS off, COUNT(*) FILTER (WHERE is_missing)::int AS missing,
      COUNT(*) FILTER (WHERE snapshot_count > 0)::int AS with_snapshots, COALESCE(SUM(cpu_count),0)::int AS cpus, COALESCE(SUM(memory_mb),0)::bigint AS memory_mb FROM (${T.view}) t`);
    const idx = await loadInventoryIndex();
    const all = await q(`SELECT name, ip_address, mac_addresses FROM (${T.view}) t WHERE NOT is_template`);
    const notIn = all.filter((v) => classify({ name: v.name, ip: v.ip_address, macs: v.mac_addresses }, idx).status === 'not_in_inventory').length;
    // Size, snapshots and power per group: the same columns for servers, hosts and clusters, so the page can rank them by any of them.
    const sums = 'COUNT(*)::int AS n, COALESCE(SUM(cpu_count),0)::int AS cpus, ROUND(COALESCE(SUM(memory_mb),0) / 1024.0)::int AS memory_gb, COUNT(*) FILTER (WHERE snapshot_count > 0)::int AS with_snapshots, COUNT(*) FILTER (WHERE is_off)::int AS off';
    const [srv] = await q(`SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE enabled)::int AS enabled, COUNT(*) FILTER (WHERE last_error IS NOT NULL)::int AS with_errors, MAX(last_discovery_at) AS last_discovery_at FROM ${T.serversTable}`);
    res.json({ totals: { ...totals, memory_mb: Number(totals.memory_mb), not_in_inventory: notIn, checked: all.length }, servers: srv,
      by_state: await q(`SELECT COALESCE(state,'unknown') AS name, COUNT(*)::int AS n FROM (${T.view}) t GROUP BY 1 ORDER BY 2 DESC`),
      by_server: await q(`SELECT server_name AS name, ${sums} FROM (${T.view}) t GROUP BY 1 ORDER BY 2 DESC LIMIT 300`),
      by_os: await q(`SELECT COALESCE(os,'Unknown') AS name, COUNT(*)::int AS n FROM (${T.view}) t GROUP BY 1 ORDER BY 2 DESC LIMIT 10`),
      by_host: await q(`SELECT COALESCE(host,'Unknown') AS name, ${sums} FROM (${T.view}) t GROUP BY 1 ORDER BY 2 DESC LIMIT 300`),
      by_cluster: await q(`SELECT cluster AS name, ${sums} FROM (${T.view}) t WHERE cluster IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 300`) });
  };

  const drift = async (req, res) => {
    const idx = await loadInventoryIndex();
    const { rows } = await db.query(`SELECT * FROM (${T.view}) t WHERE NOT is_template ORDER BY lower(name)`);
    const out = []; const summary = { in_sync: 0, drift: 0, not_in_inventory: 0 };
    for (const v of rows) {
      const c = redact(classify({ name: v.name, ip: v.ip_address, macs: v.mac_addresses }, idx), req.user);
      summary[c.status] += 1;
      if (c.status !== 'in_sync' || req.query.all === '1') out.push({ id: v.id, name: v.name, ip_address: v.ip_address, mac_addresses: v.mac_addresses, server_name: v.server_name, os: v.os, ...c });
    }
    res.json({ summary, rows: out.slice(0, 1000) });
  };

  const topology = async (req, res) => {
    const { rows } = await db.query(`SELECT COALESCE(datacenter,'(no datacenter)') AS dc, COALESCE(cluster,'(standalone)') AS cl, COALESCE(host,'(unknown host)') AS host,
      COUNT(*)::int AS vms, COUNT(*) FILTER (WHERE is_off)::int AS off FROM (${T.view}) t GROUP BY 1,2,3 ORDER BY 1,2,3`);
    const tree = {};
    for (const r of rows) {
      const dc = (tree[r.dc] ||= { name: r.dc, vms: 0, clusters: {} });
      const cl = (dc.clusters[r.cl] ||= { name: r.cl, vms: 0, hosts: [] });
      cl.hosts.push({ name: r.host, vms: r.vms, off: r.off });
      cl.vms += r.vms; dc.vms += r.vms;
    }
    res.json(Object.values(tree).map((d) => ({ ...d, clusters: Object.values(d.clusters) })));
  };

  const snapshots = async (req, res) => {
    const { rows } = await db.query(`SELECT s.id, s.name AS snapshot, s.description, s.created_at, v.id AS vm_id, v.name AS vm_name, v.server_name, v.host
      FROM ${T.snapTable} s JOIN (${T.view}) v ON v.id = s.vm_id ORDER BY s.created_at DESC NULLS LAST LIMIT 1000`);
    res.json({ rows, supported: typeKey !== 'vmware',
      note: typeKey === 'vmware' ? 'The vSphere REST API does not expose snapshot details, so snapshots are not collected for VMware yet.' : null });
  };

  const stale = async (req, res) => {
    const { rows } = await db.query(`SELECT *, CASE WHEN is_missing THEN 'Not seen in last discovery' ELSE '${T.offLabel}' END AS reason FROM (${T.view}) t WHERE (is_missing OR is_off) AND NOT is_template ORDER BY last_seen LIMIT 1000`);
    res.json(rows);
  };

  const macLookup = async (req, res) => {
    const key = macKey(req.query.mac);
    if (key.length < 6) throw bad('Enter at least 6 hex digits of a MAC address');
    const disc = (await db.query(`SELECT * FROM (${T.view}) t WHERE EXISTS (SELECT 1 FROM unnest(mac_addresses) m WHERE replace(replace(upper(m), ':', ''), '-', '') LIKE $1)`, [`%${key}%`])).rows;
    const idx = await loadInventoryIndex();
    const inv = idx.rows.filter((a) => req.user.pages.has(pageKey(a.source)) && macKey(a.mac_address).includes(key));   // only pages this user may open
    res.json({ discovered: disc, inventory: inv, mapping: await require('./macMappingController').lookup(key) });
  };

  // ---- "MAC lookup" tab: every VM with what the uploaded MAC mapping files say about its MAC addresses.
  const MATCHED = "EXISTS (SELECT 1 FROM unnest(t.mac_addresses) m JOIN mac_mapping_entries e ON e.mac_key = upper(regexp_replace(m, '[^0-9A-Fa-f]', '', 'g')))";
  const macTableRows = async (q, limit, offset) => {
    const p = []; const w = ['NOT t.is_template'];
    if (q.server_id) { p.push(parseInt(q.server_id, 10)); w.push(`t.server_id = $${p.length}`); }
    if (q.match === 'matched') w.push(MATCHED); else if (q.match === 'unmatched') w.push(`NOT ${MATCHED}`);
    if (q.power === 'on') w.push('NOT t.is_off'); else if (q.power === 'off') w.push('t.is_off');
    if (q.host) { p.push(`%${String(q.host).replace(/[%_\\]/g, '\\$&')}%`); w.push(`(t.host ILIKE $${p.length} OR t.source ILIKE $${p.length})`); }
    if (q.q) {
      p.push(`%${String(q.q).replace(/[%_\\]/g, '\\$&')}%`); const n = p.length; const key = macKey(q.q);
      const hexMac = /[:-]/.test(q.q) && key.length >= 4 ? ` OR upper(regexp_replace(array_to_string(t.mac_addresses, ''), '[^0-9A-Fa-f]', '', 'g')) LIKE '%${key}%'` : '';   // key is hex digits only
      w.push(`(t.name ILIKE $${n} OR t.guest_hostname ILIKE $${n} OR t.ip_address ILIKE $${n} OR t.os ILIKE $${n} OR t.host ILIKE $${n} OR array_to_string(t.mac_addresses, ',') ILIKE $${n}${hexMac}
        OR EXISTS (SELECT 1 FROM unnest(t.mac_addresses) m JOIN mac_mapping_entries e ON e.mac_key = upper(regexp_replace(m, '[^0-9A-Fa-f]', '', 'g')) WHERE e.ip ILIKE $${n}))`);
    }
    const base = `FROM (SELECT x.*, sv.host AS source FROM (${T.view}) x LEFT JOIN ${T.serversTable} sv ON sv.id = x.server_id) t WHERE ${w.join(' AND ')}`;
    const total = (await db.query(`SELECT COUNT(*)::int n ${base}`, p)).rows[0].n;
    const rows = (await db.query(`SELECT t.*, ${MATCHED} AS matched ${base} ORDER BY lower(t.name), t.id${limit ? ` LIMIT ${limit} OFFSET ${offset}` : ''}`, p)).rows;
    const mm = require('./macMappingController');
    const map = await mm.lookupMacs(rows.flatMap((r) => r.mac_addresses || []));
    const uniq = (a) => [...new Set(a.filter(Boolean))];
    const out = rows.map((v) => {
      const hits = (v.mac_addresses || []).map((m) => map.get(mm.macKeyOf(m))).filter(Boolean);
      return { id: v.id, name: v.name, hostname: v.guest_hostname || null, host: v.host, os: v.os, vm_ips: v.ip_source ? [] : uniq([v.ip_address]), mac_addresses: v.mac_addresses || [],
        mapped_ips: uniq(hits.map((h) => h.ip)), lan_vlan: uniq(hits.map((h) => [h.lan_segment, h.vlan_group].filter(Boolean).join(' / '))), data_retrieved: uniq(hits.map((h) => h.data_retrieved)),
        matched: !!v.matched, is_off: !!v.is_off, state: v.state, source: v.source || null, server_name: v.server_name };
    });
    return { rows: out, total };
  };

  const macTable = async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(500, Math.max(1, parseInt(req.query.pageSize, 10) || 50));
    const { rows, total } = await macTableRows(req.query, pageSize, (page - 1) * pageSize);
    const [s] = (await db.query(`SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE ${MATCHED})::int AS matched FROM (${T.view}) t WHERE NOT t.is_template`)).rows;
    const entries = (await db.query('SELECT COUNT(DISTINCT mac_key)::int n FROM mac_mapping_entries')).rows[0].n;
    res.json({ rows, total, page, pageSize, summary: { total: s.total, matched: s.matched, unmatched: s.total - s.matched, entries } });
  };

  const macTableCsv = async (req, res) => {
    const { rows } = await macTableRows(req.query, 50000, 0);
    audit(req, 'export', `${typeKey}_mac_lookup`, null, { rows: rows.length });
    sendCsv(res, `${typeKey}-mac-lookup-${new Date().toISOString().slice(0, 10)}.csv`,
      [['name', 'VM Name'], ['hostname', 'Hostname'], ['host', 'Host'], ['os', 'OS Type'], ['vm_ips', 'VM IPs'], ['macs', 'MAC Address(es)'], ['mapped_ips', 'Mapped IP(s)'], ['lan_vlan', 'LAN / VLAN'],
       ['data_retrieved', 'Data Retrieved'], ['match', 'Match'], ['power', 'Power'], ['source', 'Source']].map(([key, label]) => ({ key, label })),
      rows.map((r) => ({ ...r, vm_ips: r.vm_ips.join(' '), macs: r.mac_addresses.join(' '), mapped_ips: r.mapped_ips.join(' '), lan_vlan: r.lan_vlan.join(' | '), data_retrieved: r.data_retrieved.join(' | '),
        match: r.matched ? 'Matched' : 'Unmatched', power: r.is_off ? 'Off' : 'On' })));
  };

  // ---- "Filled" tab: Name, Status, IP, MAC, OS version, host IP. A VM without an IP gets it from the uploaded MAC mapping files.
  const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
  const filledRows = async (req, q, limit, offset) => {
    const { sql, p } = where(q); const w = [sql, 'NOT is_template'];
    const empty = "(ip_address IS NULL OR ip_address = '')";
    if (q.ip === 'missing') w.push(empty); else if (q.ip === 'mapped') w.push("ip_source = 'mac_mapping'"); else if (q.ip === 'discovered') w.push(`NOT ${empty} AND ip_source IS NULL`);
    const base = `FROM (${T.view}) t WHERE ${w.join(' AND ')}`;
    const total = (await db.query(`SELECT COUNT(*)::int n ${base}`, p)).rows[0].n;
    const rows = (await db.query(`SELECT * ${base} ORDER BY lower(name)${limit ? ` LIMIT ${limit} OFFSET ${offset}` : ''}`, p)).rows;

    // Not saved yet (discovery has not run since the file was uploaded, nobody pressed Update): show what the mapping says, marked as pending.
    const map = await require('./macMappingController').lookupMacs(rows.filter((r) => !r.ip_address).flatMap((r) => r.mac_addresses || []));
    const mk = require('./macMappingController').macKeyOf;

    // The host a VM runs on, and its record in the inventory (pages this user may open). The record gives the host's IP address and the department, location and
    // assigned user the VM inherits. The host's record on the "Virtual Env. Records" page wins over a record of the same host on another page.
    const short = require('../utils/shortName'); const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const venv = (r) => (/virtual[\s_-]*env/i.test(`${r.title} ${r.slug}`) ? 1 : 0);
    const recs = (await db.query(`SELECT p.slug, p.title, p.config, r.data, r.hostname, r.vm_name, r.ip_address, r.department, r.location, r.asset_owner FROM inventory_records r JOIN inventory_pages p ON p.id = r.page_id
      WHERE r.is_deleted = FALSE AND r.is_decommissioned = FALSE`)).rows.filter((r) => req.user.pages.has(pageKey(r.slug))).sort((a, b) => venv(a) - venv(b));   // the Virtual Env. ones last: they overwrite in the maps
    const index = () => ({ name: new Map(), short: new Map(), ip: new Map(), any: new Map() });
    const V = index(); const O = index();   // Virtual Env. Records / every other page
    const text = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '');
    for (const r of recs) {
      const I = venv(r) ? V : O;
      for (const n of [r.hostname, r.vm_name]) if (n) { I.name.set(String(n).toLowerCase(), r); I.short.set(short(n), r); }
      if (r.ip_address) I.ip.set(r.ip_address, r);
      // On the Virtual Env. page a field without a role still counts: any text value of the record can be the host's name or IP.
      if (I === V) for (const val of Object.values(r.data || {})) { const t = text(val); if (t && t.length <= 255) { if (!I.any.has(t)) I.any.set(t, r); const sn = short(t); if (!I.any.has(sn)) I.any.set(sn, r); } }
    }
    // A field of the record's page that holds a value of this kind: by its role when it has one, else by its name ("Department", "Location", "Assigned User" ...).
    const WORDS = { department: /^(department|dept|team)$/, location: /^(location|site|datacenter|dc)$/, owner: /^(assigneduser|assignedto|assigned|assetowner|owner|user|username|contact)$/ };
    const ROLE_COL = { department: 'department', location: 'location', owner: 'asset_owner' };
    const detail = (r, kind) => {
      if (r[ROLE_COL[kind]]) return r[ROLE_COL[kind]];
      const f = (r.config.fields || []).find((x) => x.role === (kind === 'owner' ? 'owner' : kind) || (!x.role && x.type !== 'password' && WORDS[kind].test(norm(x.label))) || (!x.role && WORDS[kind].test(norm(x.key))));
      const v = f && r.data ? r.data[f.key] : null;
      return v === undefined || v === null || v === '' ? null : String(v);
    };
    const servers = new Map((await db.query(`SELECT id, host${typeKey === 'vmware' ? ', is_standalone_esxi' : ''} FROM ${T.serversTable}`)).rows.map((s) => [s.id, s]));
    const nodes = typeKey === 'proxmox' ? new Map((await db.query(`SELECT server_id, COUNT(DISTINCT host)::int n FROM (${T.view}) t GROUP BY server_id`)).rows.map((r) => [r.server_id, r.n])) : null;
    const hostInfo = (v) => {   // { ip, department, location, owner, record_page, tried } of the host the VM runs on
      const h = v.host; if (!h) return { ip: null, tried: [] };
      const s = servers.get(v.server_id);
      const standalone = s && ((typeKey === 'vmware' && s.is_standalone_esxi) || (typeKey === 'proxmox' && nodes.get(v.server_id) === 1) || typeKey === 'hyperv') ? s.host : null;   // such a server IS the host
      const keys = [...new Set([String(h).toLowerCase(), short(h), ...(standalone ? [String(standalone).toLowerCase()] : [])])];
      const find = (I) => { for (const k of keys) { const r = I.name.get(k) || I.short.get(k) || I.ip.get(k) || I.any.get(k); if (r) return r; } return null; };
      const r = find(V) || find(O);
      const ip = IPV4.test(h) ? h : r && r.ip_address ? r.ip_address : standalone || null;
      return { ip, tried: [h, ...(standalone && standalone !== h ? [standalone] : [])], ...(r ? { department: detail(r, 'department'), location: detail(r, 'location'), owner: detail(r, 'owner'), record_page: r.slug } : {}) };
    };
    const idx = await loadInventoryIndex();
    const out = rows.map((v) => {
      let ip = v.ip_address || null; let source = v.ip_source === 'mac_mapping' ? 'mac_mapping' : ip ? 'discovered' : null; let pending = false;
      if (!ip) { const hit = (v.mac_addresses || []).map((m) => map.get(mk(m))).find(Boolean); if (hit) { ip = hit.ip; source = 'mac_mapping'; pending = true; } }
      const cl = classify({ name: v.name, ip, macs: v.mac_addresses }, idx); const in_inventory = cl.status !== 'not_in_inventory';
      const seen = in_inventory ? redact(cl, req.user) : null;   // where it was found (not shown for a page the user cannot open)
      const hi = hostInfo(v);
      return { id: v.id, name: v.name, guest_hostname: v.guest_hostname || null, state: v.state, is_off: v.is_off, in_inventory, inventory_page: seen && seen.asset ? seen.asset.source : null, inventory_by: seen ? cl.matched_by : null,
        ip_address: ip, ip_source: source, pending, mac_addresses: v.mac_addresses || [], os: v.os, host: v.host, host_ip: hi.ip,
        host_department: hi.department || null, host_location: hi.location || null, host_owner: hi.owner || null, host_record_page: hi.record_page || null, host_tried: hi.tried, disk_gb: v.disk_gb === null || v.disk_gb === undefined ? null : Number(v.disk_gb), cpu_count: v.cpu_count, memory_mb: v.memory_mb, cluster: v.cluster, datacenter: v.datacenter, server_name: v.server_name, folder: v.folder || null, ref: v.ref };
    });
    return { rows: out, total };
  };

  const filled = async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(500, Math.max(1, parseInt(req.query.pageSize, 10) || 50));
    const { rows, total } = await filledRows(req, req.query, pageSize, (page - 1) * pageSize);
    const [s] = (await db.query(`SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE ip_source IS NULL AND ip_address <> '' AND ip_address IS NOT NULL)::int AS discovered,
      COUNT(*) FILTER (WHERE ip_source = 'mac_mapping')::int AS from_mapping, COUNT(*) FILTER (WHERE ip_address IS NULL OR ip_address = '')::int AS missing FROM (${T.view}) t WHERE NOT is_template`)).rows;
    res.json({ rows, total, page, pageSize, summary: s, pending: rows.filter((r) => r.pending).length });
  };

  const filledApply = async (req, res) => {
    const r = await require('./macMappingController').fillVmIps(T.vmsTable, req.body && req.body.server_id ? parseInt(req.body.server_id, 10) : null);
    audit(req, 'fill_ips', typeKey, null, r);
    res.json(r);
  };

  const filledCsv = async (req, res) => {
    const { rows } = await filledRows(req, req.query, 50000, 0);
    audit(req, 'export', `${typeKey}_filled`, null, { rows: rows.length });
    sendCsv(res, `${typeKey}-filled-${new Date().toISOString().slice(0, 10)}.csv`,
      [['name', 'Name'], ['status', 'Status'], ['ip_address', 'IP Address'], ['ip_from', 'IP from'], ['mac', 'MAC'], ['os', 'OS Version'], ['host_ip', 'Host IP Address'], ['host', 'Host'], ['server_name', 'Server']].map(([key, label]) => ({ key, label })),
      rows.map((r) => ({ ...r, status: (r.state || '').replace('POWERED_', '').toLowerCase(), ip_from: r.ip_source === 'mac_mapping' ? 'MAC mapping' : r.ip_source ? 'discovery' : '', mac: r.mac_addresses.join(' ') })));
  };

  const cleanOs = (s) => String(s || '').replace(/^microsoft\s+/i, '').replace(/\s*\((32|64)-bit\)/i, '').replace(/\s+/g, ' ').trim();
  /** VMware says POWERED_ON / POWERED_OFF / SUSPENDED, Proxmox running / stopped / paused: one wording for the inventory. */
  const powerLabel = (s) => {
    const t = String(s || '').toLowerCase().replace(/[_\s-]+/g, '');
    return /suspend|paused/.test(t) ? 'Suspended' : /^(powered)?off$|stopped|shutdown/.test(t) ? 'Powered Off' : /^(powered)?on$|running/.test(t) ? 'Powered On' : (s || null);
  };
  /** Everything about a discovered VM that the "Add to inventory" form can be filled with. */
  const inventoryDefaults = async (req, res) => {
    const { rows } = await filledRows(req, { vm_id: req.params.id }, 1, 0);
    const v = rows[0]; if (!v) throw notFound('VM not found');
    const os_type = guessOsType(v.os) || null; const full = cleanOs(v.os);
    // OS version: the Dropdown Master value that the guest OS name contains (preferring the ones for this OS type), else the cleaned guest OS name.
    const vers = (await db.query("SELECT value, parent_value FROM dropdown_values WHERE category = 'os_version'")).rows;
    const low = full.toLowerCase();
    const pick = (list) => list.filter((x) => low.includes(String(x.value).toLowerCase())).sort((a, b) => b.value.length - a.value.length)[0];
    const known = new Set((await db.query('SELECT DISTINCT value FROM dropdown_values')).rows.map((r) => r.value));
    const hit = pick(vers.filter((x) => { const ps = parentList(x.parent_value, known); return !ps.length || !os_type || ps.some((p) => p.toLowerCase() === os_type.toLowerCase()); })) || pick(vers);
    res.json({
      name: v.name, hostname: v.guest_hostname || v.name, ip_address: v.ip_address, ip_source: v.ip_source, mac_address: (v.mac_addresses || [])[0] || null, os_type, os_version: hit ? hit.value : full || null,
      server_status: v.is_off ? 'Inactive' : 'Active', host_name: v.host, host_ip: v.host_ip, cpu_count: v.cpu_count, memory_gb: v.memory_mb ? Math.round((v.memory_mb / 1024) * 10) / 10 : null, disk_gb: v.disk_gb,
      cluster: v.cluster, datacenter: v.datacenter, department: v.host_department, location: v.host_location, assigned_user: v.host_owner, host_record_page: v.host_record_page, host_tried: v.host_tried,
      power_state: powerLabel(v.state), vm_folder: v.folder, discovery_server: v.server_name, vm_id: v.ref,
      fields: await addFields.forDialog(),   // the fields the dialog shows, in order (Administration > Add-to-Inventory Fields)
    });
  };

  const addToInventory = async (req, res) => {
    const { rows } = await db.query(`SELECT * FROM (${T.view}) t WHERE id = $1`, [req.params.id]);
    const v = rows[0];
    if (!v) throw notFound('VM not found');
    const o = req.body || {};
    if (!o.page) throw bad('Choose the page to add this VM to');
    const page = await getPageBySlug(o.page);
    if (page.kind !== 'records') throw bad('Choose a records page, not a view');
    if (!req.user.pages.has(pageKey(page.slug))) throw forbidden('You do not have access to that page');
    const mac = o.mac_address || (v.mac_addresses || [])[0];
    const idx = await loadInventoryIndex();
    const hit = classify({ name: v.name, ip: o.ip_address || v.ip_address, macs: mac ? [mac] : [] }, idx);
    if (hit.status !== 'not_in_inventory') {
      const seen = redact(hit, req.user);
      throw conflict(seen.asset.restricted ? 'Already in inventory (on a page you cannot open)' : `Already in inventory (${hit.asset.source} #${hit.asset.id}, matched by ${hit.matched_by})`);
    }
    // Only the fields kept in the dialog (Administration > Add-to-Inventory Fields) are pushed. Each goes into the page's field that carries its role (Name, IP address,
    // Department ...) or, for the others (OS version, host, CPU, power state ...), the page's field with a matching name. A page without such a field simply skips it.
    const cfg = (await addFields.effective()).filter((f) => f.enabled);
    const values = {
      vm_name: o.vm_name || v.name, hostname: o.hostname || v.guest_hostname || v.name, ip_address: o.ip_address || v.ip_address, mac_address: mac,
      os_type: o.os_type || guessOsType(v.os) || v.os, server_status: o.server_status || (v.is_off ? 'Inactive' : 'Active'), power_state: o.power_state || powerLabel(v.state),
      department: o.department, location: o.location, asset_tag: o.asset_tag, assigned_user: o.assigned_user,
      os_version: o.os_version, host_name: o.host_name, host_ip: IPV4.test(String(o.host_ip || '')) ? o.host_ip : null, cpu_count: o.cpu_count, memory_gb: o.memory_gb, disk_gb: o.disk_gb,
      cluster: o.cluster, datacenter: o.datacenter, vm_folder: o.vm_folder ?? v.folder, discovery_server: o.discovery_server ?? v.server_name, vm_id: o.vm_id ?? v.ref,
    };
    const blank = (x) => x === undefined || x === null || String(x).trim() === '';
    for (const f of cfg) if (f.required && blank(values[f.key])) throw bad(`${f.label} is required`);
    // Sizes go in the unit the field's name asks for: "RAM (GB)", "Total Disks (TB)", "Memory (MB)". GB when it does not say.
    const sized = (gb, f) => {
      const n = Number(gb); if (!Number.isFinite(n)) return gb;
      const unit = (`${f.label} ${f.key}`.match(/(?:^|[\s_(\[])(tb|gb|mb)(?:$|[\s_)\]])/i) || [])[1];
      return /^tb$/i.test(unit || '') ? Math.round((n / 1024) * 100) / 100 : /^mb$/i.test(unit || '') ? Math.round(n * 1024) : n;
    };
    const data = {};
    for (const def of cfg) {
      const val = values[def.key]; if (blank(val)) continue;
      const f = addFields.targetField(page, def);
      if (f && data[f.key] === undefined) data[f.key] = def.sized ? sized(val, f) : val;
    }
    if (!Object.keys(data).length) throw bad('That page has no fields with a recognised role (name, IP, MAC, ...) to fill in. Assign roles to fields in the page designer.');
    const row = await createFromData(page, data, req.user);
    audit(req, 'create', `page:${page.slug}`, row.id, { name: values.vm_name, from: typeKey });
    teams.notify('asset_created', { title: `New record: ${values.vm_name}`, status: 'good',
      facts: [['Page', page.title], ['Source', `${typeKey} discovery`], ['IP', values.ip_address], ['MAC', values.mac_address], ['By', req.user.email]] });
    res.status(201).json({ ok: true, id: row.id, page: page.slug });
  };

  const schedule = {
    get: async (req, res) => res.json(await T.sched().getSettings()),
    put: async (req, res) => { const v = await T.sched().saveSettings(req.body); audit(req, 'update', `${typeKey}_schedule`, null, v); res.json(v); },
  };

  // Editing a discovered VM's recorded IP / OS (kept in an audit table).
  const editVm = async (req, res) => {
    if (typeKey !== 'vmware') throw bad('Only VMware records can be edited here');
    const { rows } = await db.query('SELECT * FROM vmware_vms WHERE id = $1', [req.params.id]);
    if (!rows[0]) throw notFound('VM not found');
    const map = { ip_address: 'ip_address', os: 'guest_os' };
    for (const [field, col] of Object.entries(map)) {
      if (req.body[field] === undefined || String(req.body[field] || '') === String(rows[0][col] || '')) continue;
      await db.query('INSERT INTO vmware_asset_edits (vm_id, field, old_value, new_value, edited_by) VALUES ($1,$2,$3,$4,$5)', [rows[0].id, field, rows[0][col], req.body[field] || null, req.user.email]);
      await db.query(`UPDATE vmware_vms SET ${col} = $1 WHERE id = $2`, [req.body[field] || null, rows[0].id]);
    }
    audit(req, 'update', 'vmware_vm', rows[0].id, { name: rows[0].name });
    res.json({ ok: true });
  };

  return { servers, discover, list, exportCsv, dashboard, drift, topology, snapshots, stale, macLookup, macTable, macTableCsv, filled, filledApply, filledCsv, inventoryDefaults, addToInventory, schedule, editVm };
};
