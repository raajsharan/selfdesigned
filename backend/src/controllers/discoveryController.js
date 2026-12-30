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
const { proxmoxHostLabel, proxmoxHostSql, nodeIpKey, sharedHosts, SHARED_HOSTS_SQL, proxmoxSingleHost } = require('../utils/hostIp');
const { proxmoxOsSql } = require('../utils/proxmoxOs');
const { rankedSql } = require('../utils/filledDedup');

const MISSING = "(v.last_seen < COALESCE(s.last_discovery_at, now()) - interval '1 minute')";
const TYPES = {
  vmware: {
    serversTable: 'vmware_servers', vmsTable: 'vmware_vms', snapTable: 'vmware_snapshots', secrets: { password: 'password_encrypted' }, needs: (b) => (b.password ? null : 'password is required'),
    serverCols: ['name', 'host', 'username', 'verify_ssl', 'is_standalone_esxi', 'enabled'],
    view: `SELECT v.id, v.server_id, s.name AS server_name, v.moid AS ref, v.name, v.power_state AS state, v.ip_address, v.ip_source, v.mac_addresses, v.guest_os AS os,
      v.cpu_count, v.memory_mb, v.host_name AS host, v.cluster, v.datacenter, v.snapshot_count, v.last_seen, v.tools_status AS extra,
      v.guest_hostname, v.disk_gb, (v.power_state = 'POWERED_OFF') AS is_off, ${MISSING} AS is_missing, FALSE AS is_template, v.folder, NULL::text AS vm_type, NULL::bigint AS uptime_s, NULL::text AS pool, NULL::text AS tags, NULL::int AS generation, v.first_seen, s.host AS server_host
      FROM vmware_vms v JOIN vmware_servers s ON s.id = v.server_id`,
    offLabel: 'Powered off', svc: () => require('../services/vmwareService'), sched: () => require('../services/vmwareSchedulerService'),
  },
  proxmox: {
    serversTable: 'proxmox_servers', vmsTable: 'proxmox_vms', snapTable: 'proxmox_snapshots', secrets: { password: 'password_encrypted', token_secret: 'token_secret_encrypted' },
    needs: (b) => ((b.username && b.password) || (b.token_id && b.token_secret) ? null : 'Enter the username and password, or an API token ID and secret'),
    serverCols: ['name', 'host', 'port', 'username', 'realm', 'token_id', 'verify_ssl', 'enabled'],
    view: `SELECT v.id, v.server_id, s.name AS server_name, v.vmid::text AS ref, v.name, v.status AS state, v.ip_address, v.ip_source, v.mac_addresses, ${proxmoxOsSql('v.os_type', 'v.guest_os')} AS os,
      v.cpu_count, v.memory_mb, ${proxmoxHostSql('v.remote', 'v.node')} AS host, NULL::text AS cluster, s.name AS datacenter, v.snapshot_count, v.last_seen, v.type AS extra,
      v.guest_hostname, v.disk_gb, (v.status = 'stopped') AS is_off, ${MISSING} AS is_missing, v.is_template, NULL::text AS folder, v.remote AS node_remote, v.node AS node_name, v.type AS vm_type, v.uptime_s AS uptime_s, v.pool AS pool, v.tags AS tags, NULL::int AS generation, v.first_seen, s.host AS server_host,
      (NULLIF(btrim(v.guest_os), '') IS NOT NULL) AS os_exact
      FROM proxmox_vms v JOIN proxmox_servers s ON s.id = v.server_id`,
    offLabel: 'Stopped', svc: () => require('../services/proxmoxService'), sched: () => require('../services/proxmoxSchedulerService'),
  },
  hyperv: {
    serversTable: 'hyperv_servers', vmsTable: 'hyperv_vms', snapTable: 'hyperv_snapshots', secrets: { password: 'password_encrypted' },
    needs: (b) => (b.username && b.password ? null : 'username and password are required'),
    serverCols: ['name', 'host', 'username', 'enabled', 'compat_mode', 'collect_via'],
    view: `SELECT v.id, v.server_id, s.name AS server_name, v.vm_guid AS ref, v.name, v.state, v.ip_address, v.ip_source, v.mac_addresses, v.guest_os AS os,
      v.cpu_count, v.memory_mb, s.host AS host, NULL::text AS cluster, s.name AS datacenter, v.snapshot_count, v.last_seen, ('Generation ' || v.generation) AS extra,
      v.guest_hostname, v.disk_gb, (v.state IN ('Off', 'Saved')) AS is_off, ${MISSING} AS is_missing, FALSE AS is_template, NULL::text AS folder, NULL::text AS vm_type, v.uptime_s AS uptime_s, NULL::text AS pool, NULL::text AS tags, v.generation AS generation, v.first_seen, s.host AS server_host
      FROM hyperv_vms v JOIN hyperv_servers s ON s.id = v.server_id`,
    offLabel: 'Off', svc: () => require('../services/hypervService'), sched: () => require('../services/hypervSchedulerService'),
  },
};

// What the VM list's CSV carries besides the columns every platform has (the list on screen shows these per platform).
const CSV_EXTRA = {
  vmware: [],
  proxmox: [['vm_type', 'Type'], ['ref', 'VMID'], ['guest_hostname', 'Hostname'], ['disk_gb', 'Disk (GB)'], ['uptime_s', 'Uptime (seconds)'], ['pool', 'Pool'], ['tags', 'Tags'], ['is_template', 'Template'], ['server_host', 'Source host'], ['first_seen', 'First seen']],
  hyperv: [['guest_hostname', 'Hostname'], ['disk_gb', 'Disk (GB)'], ['generation', 'Generation'], ['uptime_s', 'Uptime (seconds)'], ['first_seen', 'Discovered']],
};

const guessOsType = (os = '') => (/windows/i.test(os) ? 'Windows' : /esxi/i.test(os) ? 'VMware ESXi' : /linux|ubuntu|debian|centos|rhel|red hat|suse|alma|rocky|fedora|alpine|gentoo|devuan|nixos|l2[46]|other26|oracle/i.test(os) ? 'Linux' : null);

module.exports = function buildDiscoveryController(typeKey) {
  const T = TYPES[typeKey];
  const SECRET_COLS = Object.values(T.secrets);
  const secretOf = (row) => { const rest = { ...row }; let has = false; for (const c of SECRET_COLS) { has = has || !!row[c]; rest[c] = undefined; } return { ...rest, has_secret: has }; };

  function where(q) {
    const p = []; const w = ['TRUE'];
    if (q.state) { p.push(q.state); w.push(`state = $${p.length}`); }
    if (q.server_id) { p.push(parseInt(q.server_id, 10)); w.push(`server_id = $${p.length}`); }
    if (q.vm_id) { p.push(parseInt(q.vm_id, 10)); w.push(`id = $${p.length}`); }
    if (q.vm_type) { p.push(q.vm_type); w.push(`vm_type = $${p.length}`); }   // Proxmox: qemu | lxc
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
      // Pointed at another machine: the node addresses read from the old one are not the new one's (a node of the same name, such as the default "pve", would keep the old address). The next discovery reads them again.
      if (typeKey === 'proxmox' && ['host', 'port'].some((c) => req.body[c] !== undefined && !same(c))) await db.query('UPDATE proxmox_nodes SET ip_address = NULL, ip_from = NULL, ip_at = NULL WHERE server_id = $1', [rows[0].id]);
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
      const cl = classify({ name: v.name, hostname: v.guest_hostname, ip: v.ip_address, macs: v.mac_addresses }, idx); const seen = cl.status !== 'not_in_inventory' ? redact(cl, req.user) : null;
      return { ...v, in_inventory: cl.status !== 'not_in_inventory', inventory_page: seen && seen.asset ? seen.asset.source : null, inventory_by: seen ? seen.matched_by : null,
        inventory_name: seen && seen.asset ? seen.asset.name : null, inventory_ip: seen && seen.asset ? seen.asset.ip : null };
    }), total, page, pageSize });
  };

  const exportCsv = async (req, res) => {
    const { sql, p } = where(req.query);
    const { rows } = await db.query(`SELECT * FROM (${T.view}) t WHERE ${sql} ORDER BY lower(name) LIMIT 50000`, p);
    audit(req, 'export', typeKey, null, { rows: rows.length });
    sendCsv(res, `${typeKey}-vms-${new Date().toISOString().slice(0, 10)}.csv`,
      [['server_name', 'Server'], ['name', 'Name'], ['state', 'State'], ['ip_address', 'IP'], ['mac_addresses', 'MAC addresses'], ['os', 'OS'], ['cpu_count', 'CPU'], ['memory_mb', 'Memory (MB)'],
       ['datacenter', 'Datacenter'], ['cluster', 'Cluster'], ['host', 'Host / Node'], ['snapshot_count', 'Snapshots'], ['last_seen', 'Last seen'], ...CSV_EXTRA[typeKey]].map(([key, label]) => ({ key, label })),
      rows.map((r) => ({ ...r, mac_addresses: (r.mac_addresses || []).join(' '), is_template: r.is_template ? 'Yes' : 'No' })));
  };

  const dashboard = async (req, res) => {
    const q = async (sql) => (await db.query(sql)).rows;
    const [totals] = await q(`SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE is_off)::int AS off, COUNT(*) FILTER (WHERE is_missing)::int AS missing,
      COUNT(*) FILTER (WHERE snapshot_count > 0)::int AS with_snapshots, COALESCE(SUM(cpu_count),0)::int AS cpus, COALESCE(SUM(memory_mb),0)::bigint AS memory_mb FROM (${T.view}) t`);
    const idx = await loadInventoryIndex();
    const all = await q(`SELECT name, guest_hostname, ip_address, mac_addresses FROM (${T.view}) t WHERE NOT is_template`);
    const notIn = all.filter((v) => classify({ name: v.name, hostname: v.guest_hostname, ip: v.ip_address, macs: v.mac_addresses }, idx).status === 'not_in_inventory').length;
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
      const c = redact(classify({ name: v.name, hostname: v.guest_hostname, ip: v.ip_address, macs: v.mac_addresses }, idx), req.user);
      summary[c.status] += 1;
      if (c.status !== 'in_sync' || req.query.all === '1') out.push({ id: v.id, name: v.name, ip_address: v.ip_address, mac_addresses: v.mac_addresses, server_name: v.server_name, os: v.os, ...c });
    }
    res.json({ summary, rows: out.slice(0, 1000) });
  };

  // The Topology tab: every server with its hosts (see topologyService). The schedule is the page's, shown on each server row.
  const topology = async (req, res) => {
    const settings = await T.sched().getSettings().catch(() => null);
    res.json(await require('../services/topologyService').build(typeKey, settings));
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
    if (q.host) {   // the host (ESXi host / node / Hyper-V host) or the address of the discovery server; Proxmox: also the address read from the node itself (proxmox_nodes), which the host column does not carry
      p.push(`%${String(q.host).replace(/[%_\\]/g, '\\$&')}%`); const n = p.length;
      const nodeIp = typeKey === 'proxmox' ? ` OR EXISTS (SELECT 1 FROM proxmox_nodes pn WHERE pn.server_id = t.server_id AND pn.node = t.node_name AND COALESCE(pn.remote, '') = COALESCE(t.node_remote, '') AND pn.ip_address ILIKE $${n})` : '';
      w.push(`(t.host ILIKE $${n} OR t.source ILIKE $${n}${nodeIp})`);
    }
    if (q.q) {
      p.push(`%${String(q.q).replace(/[%_\\]/g, '\\$&')}%`); const n = p.length; const key = macKey(q.q);
      // The MAC addresses are searched by their hex digits (so "bc2411", "BC-24-11" and "bc24.1123" find "BC:24:11:..") only when the text can be (a part of) a MAC address: hex digits and the separators : - . and nothing else.
      // A name that merely holds some hex letters ("web-01" -> EB01) or an IP address is not one: it would list every VM whose MAC contains those digits.
      const macish = /^[0-9a-f]+([.:-][0-9a-f]+)*$/i.test(String(q.q).trim()) && !/^\d+(\.\d+)+$/.test(String(q.q).trim()) && (/[.:-]/.test(q.q) ? key.length >= 4 : key.length === 12 || (key.length >= 6 && /[a-f]/i.test(q.q)));
      const hexMac = macish ? ` OR upper(regexp_replace(array_to_string(t.mac_addresses, ''), '[^0-9A-Fa-f]', '', 'g')) LIKE '%${key}%'` : '';   // key is hex digits only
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
  // The same VM can be stored twice (two server entries for one vCenter, ...): the tab shows it once, see utils/filledDedup.js for the rule and the keep order. The universe is the rows of the chosen server (all servers
  // without the Server filter); it is deduplicated FIRST (one query, once per request: { kept: the ids of the copies that are shown, duplicates: how many copies are left out }) and every other filter (status, IP,
  // search ...) is applied to those ids only, so a filter cannot bring back the copy that lost. ONE VM asked for by its id (the Add-to-inventory dialog) is never deduplicated. Nothing is deleted.
  const dedupe = async (serverId) => {
    const id = serverId ? parseInt(serverId, 10) : null;
    const { rows: [r] } = await db.query(`SELECT COALESCE(array_agg(id) FILTER (WHERE dd_rn = 1), '{}') AS kept, COUNT(*) FILTER (WHERE dd_rn > 1)::int AS duplicates FROM (${rankedSql(T.view, T.serversTable, id ? 1 : null)}) k`, id ? [id] : []);
    return r;
  };
  const filledRows = async (req, q, limit, offset, dedup) => {
    const { sql, p } = where(q); const w = [sql, 'NOT is_template'];
    if (!q.vm_id) { p.push((dedup || await dedupe(q.server_id)).kept); w.push(`id = ANY($${p.length}::bigint[])`); }
    const empty = "(ip_address IS NULL OR ip_address = '')";
    if (q.ip === 'missing') w.push(empty); else if (q.ip === 'mapped') w.push("ip_source = 'mac_mapping'"); else if (q.ip === 'discovered') w.push(`NOT ${empty} AND ip_source IS NULL`);
    const base = `FROM (${T.view}) t WHERE ${w.join(' AND ')}`;
    const total = (await db.query(`SELECT COUNT(*)::int n ${base}`, p)).rows[0].n;
    const rows = (await db.query(`SELECT * ${base} ORDER BY lower(name), id${limit ? ` LIMIT ${limit} OFFSET ${offset}` : ''}`, p)).rows;

    // Not saved yet (discovery has not run since the file was uploaded, nobody pressed Update): show what the mapping says, marked as pending.
    const map = await require('./macMappingController').lookupMacs(rows.filter((r) => !r.ip_address).flatMap((r) => r.mac_addresses || []));
    const mk = require('./macMappingController').macKeyOf;

    // The host a VM runs on, and its record in the inventory (pages this user may open). The record gives the host's IP address and the department, location and
    // assigned user the VM inherits. The host's record on the "Virtual Env. Records" page wins over a record of the same host on another page.
    // The host's record in the inventory (pages this user may open) gives its IP address and the department, location and assigned user the VM inherits.
    // The host's record on the "Virtual Env. Records" page wins over a record of the same host on another page; see utils/hostRecords.js.
    const { loadHostRecords, describeHost } = require('../utils/hostRecords'); const hostRecs = await loadHostRecords(req.user);
    const servers = new Map((await db.query(`SELECT id, host, enabled${typeKey === 'vmware' ? ', is_standalone_esxi' : ''} FROM ${T.serversTable}`)).rows.map((s) => [s.id, s]));
    // Proxmox only, per server: how many nodes it really has (proxmox_nodes, read at discovery), how many distinct host strings its VMs show (the stand-in when the nodes could not be read) and whether it is a
    // Datacenter Manager (its VMs carry a remote): see proxmoxSingleHost. A server with one VM-hosting node is not necessarily a server with one node (a cluster whose VMs all run on one node).
    const px = typeKey === 'proxmox' ? new Map() : null;
    if (px) {
      const at = (id) => { if (!px.has(id)) px.set(id, { nodes: 0, vmHosts: 0, pdm: false }); return px.get(id); };
      for (const r of (await db.query(`SELECT server_id, COUNT(DISTINCT host)::int n FROM (${T.view}) t GROUP BY server_id`)).rows) at(r.server_id).vmHosts = r.n;
      for (const r of (await db.query('SELECT server_id, COUNT(*)::int n FROM proxmox_nodes GROUP BY server_id')).rows) at(r.server_id).nodes = r.n;
      for (const r of (await db.query("SELECT DISTINCT server_id FROM proxmox_vms WHERE remote <> ''")).rows) at(r.server_id).pdm = true;
    }
    // Proxmox only: the address read from each node at discovery (proxmox_nodes.ip_address, and the route that gave it), by server and the host string the view builds ("remote / node", or the node).
    const nodeRows = typeKey === 'proxmox' ? (await db.query('SELECT server_id, remote, node, ip_address, ip_from, ip_note FROM proxmox_nodes')).rows : [];
    const nodeIps = typeKey === 'proxmox' ? new Map(nodeRows.filter((r) => r.ip_address).map((r) => [nodeIpKey(r.server_id, proxmoxHostLabel(r.remote, r.node)), { ip: r.ip_address, from: r.ip_from }])) : null;
    // Every node discovery knows (has()), and why its address could not be read (the value): the Add dialog says why, and offers to type the address in for a node it knows.
    const nodeNotes = new Map(nodeRows.map((r) => [nodeIpKey(r.server_id, proxmoxHostLabel(r.remote, r.node)), r.ip_note || null]));
    // Proxmox only: the node names and node addresses that more than one host carries (the installer default "pve" is the node of many servers and remotes; two sites can both use 10.0.0.0/24). Such a name or address says nothing
    // about WHICH host a VM runs on, so it is not looked up by (a name that is shared can then only be told by the node's address). One host is one (server, remote, node) of proxmox_nodes or of the hosts of the VMs; a switched-off
    // server and a VM that is no longer seen do not keep a name shared for a VM that is there, see sharedHosts.
    const shared = typeKey === 'proxmox' ? sharedHosts((await db.query(SHARED_HOSTS_SQL)).rows) : null;
    const hostInfo = (v) => {   // { ip, ip_from, ip_via, department, location, owner, record_page, tried, note } of the host the VM runs on: see describeHost (utils/hostRecords.js)
      const s = servers.get(v.server_id);
      const standalone = s && ((typeKey === 'vmware' && s.is_standalone_esxi) || (typeKey === 'proxmox' && proxmoxSingleHost(px.get(v.server_id))) || typeKey === 'hyperv') ? s.host : null;   // such a server IS the host
      const sh = shared && (s && s.enabled && !v.is_missing ? shared.live : shared.all);
      const nk = typeKey === 'proxmox' ? nodeIpKey(v.server_id, v.host) : null; const known = !!(nk && nodeNotes.has(nk)); const canSet = known && !!(req.user && req.user.canWrite);   // canSet: the note offers to type the address in only to a caller who may (write access)
      const info = describeHost({ typeKey, host: v.host, standalone, discovered: nodeIps && nodeIps.get(nk), sharedNames: sh && sh.names, sharedIps: sh && sh.ips, ipNote: known ? nodeNotes.get(nk) : null, nodeKnown: canSet }, hostRecs);
      return { ...info, node: known ? { server_id: v.server_id, remote: v.node_remote || '', node: v.node_name } : null };   // node: which proxmox_nodes row the dialog may set the address of   // (the stored node address is keyed by the host string of the view: "remote / node" under a Datacenter Manager)
    };
    const idx = await loadInventoryIndex();
    const out = rows.map((v) => {
      let ip = v.ip_address || null; let source = v.ip_source === 'mac_mapping' ? 'mac_mapping' : ip ? 'discovered' : null; let pending = false;
      if (!ip) { const hit = (v.mac_addresses || []).map((m) => map.get(mk(m))).find(Boolean); if (hit) { ip = hit.ip; source = 'mac_mapping'; pending = true; } }
      const cl = classify({ name: v.name, hostname: v.guest_hostname, ip, macs: v.mac_addresses }, idx); const in_inventory = cl.status !== 'not_in_inventory';
      const seen = in_inventory ? redact(cl, req.user) : null;   // where it was found (not shown for a page the user cannot open)
      const hi = hostInfo(v);
      return { id: v.id, name: v.name, guest_hostname: v.guest_hostname || null, state: v.state, is_off: v.is_off, in_inventory, inventory_page: seen && seen.asset ? seen.asset.source : null, inventory_by: seen ? seen.matched_by : null,
        inventory_name: seen && seen.asset ? seen.asset.name : null, inventory_ip: seen && seen.asset ? seen.asset.ip : null,
        ip_address: ip, ip_source: source, pending, mac_addresses: v.mac_addresses || [], os: v.os, os_exact: v.os_exact, host: v.host, host_ip: hi.ip, host_ip_from: hi.ip_from, host_ip_via: hi.ip_via,
        host_department: hi.department || null, host_location: hi.location || null, host_owner: hi.owner || null, host_record_page: hi.record_page || null, host_tried: hi.tried, host_note: hi.note, host_node: hi.node, disk_gb: v.disk_gb === null || v.disk_gb === undefined ? null : Number(v.disk_gb), cpu_count: v.cpu_count, memory_mb: v.memory_mb, cluster: v.cluster, datacenter: v.datacenter, server_name: v.server_name, folder: v.folder || null, ref: v.ref };
    });
    return { rows: out, total };
  };

  const filled = async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(500, Math.max(1, parseInt(req.query.pageSize, 10) || 50));
    // The rows, the tiles, the Status counts and the duplicates count are over the same VMs: the chosen server's (every server without the Server filter), each VM once (the ids in dedup.kept), whatever the other
    // filters say. The states are the ones the Status filter offers, with their counts: they do not shrink while filtering. duplicates: the copies left out (same name and same MAC addresses / IP address).
    const dedup = await dedupe(req.query.server_id);
    const { rows, total } = await filledRows(req, req.query, pageSize, (page - 1) * pageSize, dedup);
    const { states, ...summary } = (await db.query(`WITH s AS MATERIALIZED (SELECT state, ip_address, ip_source FROM (${T.view}) t WHERE NOT is_template AND id = ANY($1::bigint[]))
      SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE ip_source IS NULL AND ip_address <> '' AND ip_address IS NOT NULL)::int AS discovered,
        COUNT(*) FILTER (WHERE ip_source = 'mac_mapping')::int AS from_mapping, COUNT(*) FILTER (WHERE ip_address IS NULL OR ip_address = '')::int AS missing,
        (SELECT COALESCE(json_agg(json_build_object('state', g.state, 'n', g.n) ORDER BY g.n DESC, g.state), '[]'::json) FROM (SELECT state, COUNT(*)::int AS n FROM s WHERE state IS NOT NULL AND state <> '' GROUP BY state) g) AS states
      FROM s`, [dedup.kept])).rows[0];
    const { duplicates } = dedup;
    res.json({ rows, total, page, pageSize, summary, states, duplicates, pending: rows.filter((r) => r.pending).length });
  };

  const filledApply = async (req, res) => {
    const serverId = req.body && req.body.server_id ? parseInt(req.body.server_id, 10) : null;
    const done = await require('./macMappingController').fillVmIps(T.vmsTable, serverId, true);
    // Every stored row is updated (a copy that the tab leaves out may become the shown one later, and must already have its IP), but the numbers say what happened to the VMs the tab lists, so the message agrees
    // with the tiles; not_listed is how many other stored rows (left-out copies, Proxmox templates) were updated as well.
    const ids = done.ids || { filled: [], changed: [], cleared: [] }; const touched = ids.filled.length + ids.changed.length + ids.cleared.length;
    let shown = new Set();
    if (touched) shown = new Set((await dedupe(serverId)).kept.map(String));
    const on = (list) => list.filter((id) => shown.has(String(id))).length;
    const r = { filled: on(ids.filled), changed: on(ids.changed), cleared: on(ids.cleared) };
    r.not_listed = touched - r.filled - r.changed - r.cleared;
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
  /** "12d 3h 4m" from a number of seconds; nothing for a VM that is not running (0 or unknown). */
  const fmtUptime = (s) => {
    const n = Math.floor(Number(s));
    if (!Number.isFinite(n) || n <= 0) return null;
    const d = Math.floor(n / 86400); const h = Math.floor((n % 86400) / 3600); const m = Math.floor((n % 3600) / 60);
    return [d ? d + 'd' : '', d || h ? h + 'h' : '', m + 'm'].filter(Boolean).join(' ');
  };
  /** The details of a discovered VM that the dialog offers beside the basics (all off until an admin turns them on): its snapshots, and for Hyper-V its generation, memory type and uptime. */
  const vmExtras = async (id) => {
    const hv = typeKey === 'hyperv';
    const { rows } = await db.query(`SELECT v.snapshot_count, (SELECT MIN(s.created_at) FROM ${T.snapTable} s WHERE s.vm_id = v.id) AS oldest${hv ? ', v.generation, v.memory_type, v.uptime_s' : ''} FROM ${T.vmsTable} v WHERE v.id = $1`, [id]);
    const r = rows[0] || {};
    return {
      snapshot_count: r.snapshot_count ?? null, oldest_snapshot: r.oldest ? new Date(r.oldest).toISOString().slice(0, 10) : null,
      generation: hv ? r.generation ?? null : null, memory_type: hv ? r.memory_type || null : null, uptime: hv ? fmtUptime(r.uptime_s) : null,
    };
  };
  /** Everything about a discovered VM that the "Add to inventory" form can be filled with. */
  const inventoryDefaults = async (req, res) => {
    const { rows } = await filledRows(req, { vm_id: req.params.id }, 1, 0);
    const v = rows[0]; if (!v) throw notFound('VM not found');
    const x = await vmExtras(v.id);
    const os_type = guessOsType(v.os) || null; const full = cleanOs(v.os);
    // Proxmox, no guest agent answer: the OS Type setting of the guest names several systems ("Windows 11/2022/2025") or just a kernel ("Linux (2.6 - 6.x kernel)"): it does not say which version is installed, so none is filled in.
    const guessedOnly = typeKey === 'proxmox' && v.os_exact === false && /\/|kernel/i.test(v.os || '');
    // OS version: the Dropdown Master value that the guest OS name contains (preferring the ones for this OS type), else the cleaned guest OS name.
    const vers = (await db.query("SELECT value, parent_value FROM dropdown_values WHERE category = 'os_version'")).rows;
    const low = full.toLowerCase();
    const pick = (list) => list.filter((x) => low.includes(String(x.value).toLowerCase())).sort((a, b) => b.value.length - a.value.length)[0];
    const known = new Set((await db.query('SELECT DISTINCT value FROM dropdown_values')).rows.map((r) => r.value));
    const hit = pick(vers.filter((x) => { const ps = parentList(x.parent_value, known); return !ps.length || !os_type || ps.some((p) => p.toLowerCase() === os_type.toLowerCase()); })) || pick(vers);
    res.json({
      name: v.name, hostname: v.guest_hostname || v.name, ip_address: v.ip_address, ip_source: v.ip_source, mac_address: (v.mac_addresses || [])[0] || null, os_type, os_version: guessedOnly ? null : hit ? hit.value : full || null,
      server_status: v.is_off ? 'Inactive' : 'Active', host_name: v.host, host_ip: v.host_ip, host_ip_from: v.host_ip_from, host_ip_via: v.host_ip_via, cpu_count: v.cpu_count, memory_gb: v.memory_mb ? Math.round((v.memory_mb / 1024) * 10) / 10 : null, disk_gb: v.disk_gb,
      cluster: v.cluster, datacenter: v.datacenter, department: v.host_department, location: v.host_location, assigned_user: v.host_owner, host_record_page: v.host_record_page, host_tried: v.host_tried, host_note: v.host_note, host_node: v.host_node,
      power_state: powerLabel(v.state), vm_folder: v.folder, discovery_server: v.server_name, vm_id: v.ref,
      generation: x.generation, memory_type: x.memory_type, uptime: x.uptime, snapshot_count: x.snapshot_count, oldest_snapshot: x.oldest_snapshot, guest_os: v.os || null,
      fields: await addFields.forDialog(),   // the fields the dialog shows, in order (Administration > Add-to-Inventory Fields)
    });
  };

  /**
   * Proxmox: type in the address of a node discovery could not read (the Add dialog offers it), or clear it again (empty ip_address). It is stored as ip_from 'manual': above every discovered address and never replaced by a
   * discovery. The node has to be one discovery knows (a row of proxmox_nodes); the address has to be an IPv4 literal. Needs write access to the page (the router).
   */
  const setNodeAddress = async (req, res) => {
    if (typeKey !== 'proxmox') throw notFound('Not available');
    const { server_id: serverId, node } = req.body; const remote = req.body.remote || '';
    const given = req.body.ip_address === undefined || req.body.ip_address === null ? '' : String(req.body.ip_address).trim();
    const ip = given ? require('../services/proxmoxService')._internals.validIpv4(given) : null;
    if (given && !ip) throw bad("Enter the node's IPv4 address, for example 192.168.75.104 (not a host name, and not a loopback or link-local address)");
    const r = ip
      ? await db.query("UPDATE proxmox_nodes SET ip_address = $4, ip_from = 'manual', ip_at = now(), ip_note = NULL WHERE server_id = $1 AND remote = $2 AND node = $3", [serverId, remote, node, ip])
      : await db.query("UPDATE proxmox_nodes SET ip_address = NULL, ip_from = NULL, ip_at = NULL WHERE server_id = $1 AND remote = $2 AND node = $3 AND ip_from = 'manual'", [serverId, remote, node]);
    if (!r.rowCount) { if (!ip && (await db.query('SELECT 1 FROM proxmox_nodes WHERE server_id = $1 AND remote = $2 AND node = $3', [serverId, remote, node])).rowCount) return res.json({ ok: true, ip_address: null, shared_with: 0 }); throw notFound('That node is not known to discovery yet. Run discovery on its server first.'); }
    audit(req, ip ? 'set_node_address' : 'clear_node_address', 'proxmox', `${serverId}/${remote}/${node}`, { server_id: serverId, remote, node, ip_address: ip });
    const shared = ip ? (await db.query('SELECT COUNT(*)::int n FROM proxmox_nodes WHERE ip_address = $4 AND NOT (server_id = $1 AND remote = $2 AND node = $3)', [serverId, remote, node, ip])).rows[0].n : 0;
    res.json({ ok: true, ip_address: ip, shared_with: shared });   // shared_with: other nodes carrying the same address (it cannot identify a record then)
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
    const x = await vmExtras(v.id);
    const assertNotInInventory = (idx) => {
      const hit = classify({ name: v.name, hostname: v.guest_hostname, ip: o.ip_address || v.ip_address, macs: mac ? [mac] : [] }, idx);
      if (hit.status === 'not_in_inventory') return;
      const seen = redact(hit, req.user);
      throw conflict(seen.asset.restricted ? 'Already in inventory (on a page you cannot open)' : `Already in inventory (${hit.asset.source} #${hit.asset.id}, matched by ${hit.matched_by})`);
    };
    assertNotInInventory(await loadInventoryIndex());
    // Only the fields kept in the dialog (Administration > Add-to-Inventory Fields) are pushed. Each goes into the page's field that carries its role (Name, IP address,
    // Department ...) or, for the others (OS version, host, CPU, power state ...), the page's field with a matching name. A page without such a field simply skips it.
    const cfg = (await addFields.effective()).filter((f) => f.enabled);
    const values = {
      vm_name: o.vm_name || v.name, hostname: o.hostname || v.guest_hostname || v.name, ip_address: o.ip_address || v.ip_address, mac_address: mac,
      os_type: o.os_type || guessOsType(v.os) || v.os, server_status: o.server_status || (v.is_off ? 'Inactive' : 'Active'), power_state: o.power_state || powerLabel(v.state),
      department: o.department, location: o.location, asset_tag: o.asset_tag, assigned_user: o.assigned_user,
      os_version: o.os_version, host_name: o.host_name, host_ip: IPV4.test(String(o.host_ip || '')) ? o.host_ip : null, cpu_count: o.cpu_count, memory_gb: o.memory_gb, disk_gb: o.disk_gb,
      cluster: o.cluster, datacenter: o.datacenter, vm_folder: o.vm_folder ?? v.folder, discovery_server: o.discovery_server ?? v.server_name, vm_id: o.vm_id ?? v.ref,
      generation: o.generation ?? x.generation, memory_type: o.memory_type ?? x.memory_type, uptime: o.uptime ?? x.uptime, snapshot_count: o.snapshot_count ?? x.snapshot_count, oldest_snapshot: o.oldest_snapshot ?? x.oldest_snapshot, guest_os: o.guest_os ?? (v.os || null),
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
    // Two clicks, or two users, must not both add it: the VM (and the asset tag, which is only checked before it is inserted) is locked for the transaction, and the
    // check is repeated under the lock, so the second request answers 409 instead of creating a duplicate.
    const tag = String(values.asset_tag ?? '').trim();
    const row = await createFromData(page, data, req.user, { lock: [`vm:${typeKey}:${v.id}`, ...(tag ? [`tag:${tag.toLowerCase()}`] : [])], before: async (c) => assertNotInInventory(await loadInventoryIndex(c)) });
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

  return { servers, discover, list, exportCsv, dashboard, drift, topology, snapshots, stale, macLookup, macTable, macTableCsv, filled, filledApply, filledCsv, inventoryDefaults, setNodeAddress, addToInventory, schedule, editVm };
};
