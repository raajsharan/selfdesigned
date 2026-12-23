// The Filled tab of the VMware / Proxmox / Hyper-V discovery pages shows each VM once: the copies of one VM that are stored under two server entries are left out (nothing is deleted).
//
//   Part 1 (no database, always runs):  node --test test/filled-dedup.test.js            the SQL builder in src/utils/filledDedup.js: the keep order, the placeholders.
//   Part 2 (needs a database):          TEST_DB_NAME=inv_filled_dedup TEST_PORT=4982 node --test --test-concurrency=1 test/filled-dedup.test.js   (npm run test:filled-dedup)
//     starts the REAL backend (server.js) on the throw-away database TEST_DB_NAME (the name must start with inv_ or test; the file refuses anything else, and DATABASE_URL, which would override DB_NAME in
//     config/db.js, is taken out of the backend's environment: see childEnv),
//     plants VMs straight into vmware_vms / proxmox_vms / hyperv_vms and asks the real endpoints (/filled, /filled/csv, /vms/:id/inventory-defaults). TEST_PORT is optional (a free port is used without it);
//     DB_HOST, DB_PORT, DB_USER and DB_PASSWORD come from the environment or backend/.env. The tests DELETE every discovery server of that database, so it must be throw-away. The database must already exist
//     (without TEST_DB_NAME every test of this part is skipped and the run still ends with exit code 0).
// The expectations are worked out from the planted data: by hand for the named cases (which copy wins, which VMs are two), and by a small independent reference model for the random data.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const dd = require('../src/utils/filledDedup');

// ================================================================================================ part 1: the SQL builder, no database
test('keep order: not missing, server enabled, has a host, readable OS, has an IP, latest last_seen, lowest id', () => {
  assert.deepEqual(dd.KEEP_ORDER.map((k) => k[0]), ['live (not missing)', 'server enabled', 'has a host', 'readable OS name', 'has an IP address', 'latest last_seen', 'lowest id']);
  const sql = dd.rankedSql('SELECT 1 AS id', 'some_servers', null);
  let at = -1;
  for (const [label, term] of dd.KEEP_ORDER) { const i = sql.indexOf(term); assert.ok(i > at, `${label}: "${term}" must come after the previous term`); at = i; }
  assert.match(sql, /id ASC\) AS dd_rn/, 'the id is the last term: the choice (and so the paging) is deterministic');
  assert.match(sql, /id ASC\) END AS dd_slot/, 'and the numbering of the guests of one server uses the same order');
});

test('the key: same name and same MAC set, else same name and same IP for a row without a MAC; a row with neither is its own VM', () => {
  assert.match(dd.MAC_SET, /lower\(m\)/);
  assert.match(dd.MAC_SET, /\[\^0-9a-f\]/, 'separators and letter case do not matter');
  assert.match(dd.MAC_SET, /ORDER BY n\)/, 'the set does not depend on the order');
  assert.match(dd.MAC_SET, /SELECT DISTINCT/, 'a MAC listed twice in one row counts once');
  assert.match(dd.MAC_SET, /q\.m1 ~ '\^\(0\+\|f\+\)\$'/, 'an all-zero or all-ff address says nothing, on the one-address shortcut too');
  assert.match(dd.KEY_KIND, /x\.dd_name IS NULL THEN 'u'/, 'no name: never merged');
  assert.match(dd.KEY_KIND, /cardinality\(x\.dd_macs\) > 0 THEN 'm'/);
  assert.match(dd.KEY_KIND, /x\.dd_ip IS NOT NULL THEN 'i'/);
  assert.match(dd.KEY_KIND, /ELSE 'u'/, 'neither a MAC nor an IP: never merged');
  assert.match(dd.KEY_VALUE, /ELSE x\.id::text/, 'a row that is its own VM gets a value no other row has');
});

test('one server never lists a VM twice: the live rows of a server are numbered inside their key (slot), a stale row is slot 1, and only rows of one slot compete', () => {
  const sql = dd.rankedSql('SELECT 1 AS id', 'vmware_servers', null);
  assert.match(sql, /CASE WHEN x\.dd_missing THEN 1 ELSE ROW_NUMBER\(\) OVER \(PARTITION BY .*, x\.server_id, x\.dd_missing ORDER BY /s, 'a stale row is slot 1; a live row is numbered among the live rows of its own server');
  assert.match(sql, /PARTITION BY s\.dd_kind, s\.dd_name, s\.dd_val, s\.dd_slot ORDER BY /, 'the copies of one VM are the rows with the same key AND the same slot, from any server');
  assert.ok(!/PARTITION BY s\.dd_kind, s\.dd_name, s\.dd_val ORDER/.test(sql), 'the key alone never decides');
});

test('placeholders: none without a server, exactly the given one with a server; nothing else can get into the text', () => {
  const none = dd.rankedSql('SELECT 1 AS id', 'vmware_servers', null);
  assert.ok(!/\$\d/.test(none), 'no placeholder without a server filter');
  assert.ok(!/server_id = /.test(none), 'every server is in the universe');
  const one = dd.rankedSql('SELECT 1 AS id', 'vmware_servers', 3);
  assert.deepEqual(one.match(/\$\d+/g), ['$3']);
  assert.match(one, /AND t\.server_id = \$3 OFFSET 0\) q OFFSET 0/, 'the server scope is inside the universe; OFFSET 0 keeps the MAC set from being worked out once per use');
  for (const bad of ['1; DROP TABLE vmware_vms', 0, -1, 1.5, '2', NaN, undefined]) {
    const s = dd.rankedSql('SELECT 1 AS id', 'vmware_servers', bad);
    assert.ok(!/\$\d/.test(s) && !/DROP/.test(s), `a bad server parameter (${String(bad)}) is ignored, never copied into the SQL`);
  }
  assert.match(none, /WHERE NOT t\.is_template/, 'templates are not VMs of the tab: they are left out before the rule is applied');
  assert.match(none, /JOIN vmware_servers sv ON sv\.id = t\.server_id/, 'the server row gives "enabled"');
  assert.match(none, /^SELECT s\.id, ROW_NUMBER\(\) OVER/, 'the ranking is narrow: the id and the rank, never the wide view row (the caller reads the view for the ids it keeps)');
});

test('the backend of the database tests never gets a DATABASE_URL: config/db.js lets it override DB_NAME', () => {
  const e = childEnv({ PATH: 'p', DATABASE_URL: 'postgres://someone@example.invalid/another_database', DB_NAME: 'inventory_new' }, 'inv_throwaway', 4999);
  assert.ok(!e.DATABASE_URL, 'no DATABASE_URL in the backend\'s environment');
  assert.equal(e.DB_NAME, 'inv_throwaway'); assert.equal(e.PORT, '4999'); assert.equal(e.NODE_ENV, 'development'); assert.equal(e.PATH, 'p');
  assert.match(e.JWT_SECRET, /^[0-9a-f]{64}$/); assert.match(e.ENCRYPTION_KEY, /^[0-9a-f]{64}$/);
});

// ================================================================================================ part 2: the real backend on a throw-away database
const DBN = process.env.TEST_DB_NAME || '';
if (DBN && !/^(inv_|test)[a-z0-9_]*$/.test(DBN)) throw new Error(`TEST_DB_NAME "${DBN}" does not look like a throw-away database (it must start with inv_ or test)`);
const SKIP = DBN ? false : 'needs TEST_DB_NAME (a throw-away database the test starts the backend on)';
const SUPER = { email: 'dedup-sa@example.com', password: 'Test1234Pass' };
const S = { base: null, token: null, pg: null, child: null, log: '' };
const hex = (n) => crypto.randomBytes(n).toString('hex');

function dbConfig() {
  const env = { ...process.env };
  if (!env.DB_PASSWORD) { try { const cfg = require('dotenv').parse(fs.readFileSync(path.join(__dirname, '..', '.env'))); for (const k of ['DB_HOST', 'DB_PORT', 'DB_USER', 'DB_PASSWORD']) if (env[k] === undefined && cfg[k] !== undefined) env[k] = cfg[k]; } catch { /* no .env */ } }
  return { host: env.DB_HOST || 'localhost', port: parseInt(env.DB_PORT, 10) || 5432, user: env.DB_USER || 'postgres', password: env.DB_PASSWORD || '', database: DBN };
}
/** The environment of the backend the database tests start: the inherited one with DATABASE_URL taken out (config/db.js lets it override DB_NAME, so a shell that exports one would send the backend to another database),
 *  a fresh JWT secret and encryption key, and the super administrator that the tests log in as. */
function childEnv(base, dbName, port) {
  const env = { ...base, DB_NAME: dbName, PORT: String(port), NODE_ENV: 'development', JWT_SECRET: hex(32), ENCRYPTION_KEY: hex(32), SUPERADMIN_EMAIL: SUPER.email, SUPERADMIN_PASSWORD: SUPER.password, RATE_LIMIT_LOGIN: '10000', RATE_LIMIT_API: '100000' };
  delete env.DATABASE_URL;
  return env;
}
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); s.on('error', reject); });

async function api(method, p, { body, raw } = {}) {
  const r = await fetch(S.base + '/api' + p, { method, headers: { ...(S.token ? { Authorization: `Bearer ${S.token}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await r.text(); if (raw) return { status: r.status, text };
  let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, json, text };
}
const okJson = (r, what) => { assert.equal(r.status, 200, `${what} -> ${r.status} ${String(r.text).slice(0, 300)}`); return r.json; };
const qs = (o) => Object.entries(o || {}).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
// the id of a VM is a BIGSERIAL: the API sends it as a string; the tests plant and compare numbers
const filled = async (platform, o, what) => { const j = okJson(await api('GET', `/${platform}/filled?${qs({ pageSize: 500, ...o })}`), what || `${platform}/filled ${qs(o)}`); for (const r of j.rows) r.id = Number(r.id); return j; };

/** RFC 4180 enough for the export: quotes, doubled quotes, CRLF; the BOM is dropped. */
function parseCsv(text) {
  const rows = []; let row = []; let cell = ''; let q = false; const t = text.replace(/^\ufeff/, '');
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) { if (c === '"') { if (t[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true; else if (c === ',') { row.push(cell); cell = ''; } else if (c === '\r') { /* with the \n */ } else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; } else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

// ------------------------------------------------------------------------------------------------ planting
const SHAPE = {
  vmware: { servers: 'vmware_servers', on: 'POWERED_ON', off: 'POWERED_OFF' },
  proxmox: { servers: 'proxmox_servers', on: 'running', off: 'stopped' },
  hyperv: { servers: 'hyperv_servers', on: 'Running', off: 'Off' },
};
const Q = async (sql, params) => (await S.pg.query(sql, params)).rows;
const wipe = async () => { for (const k of Object.keys(SHAPE)) await Q(`DELETE FROM ${SHAPE[k].servers}`); };   // the VMs, snapshots and nodes follow (ON DELETE CASCADE)

/** { key: { id, enabled, host } } for the servers asked for: [key, { enabled }]. All were "discovered" at T0, so a VM last seen more than a minute before T0 is missing. */
async function addServers(platform, defs, T0) {
  const out = {};
  for (const [key, o] of Object.entries(defs)) {
    const host = `${key.toLowerCase()}.${platform}.lab`; const enabled = o.enabled !== false;
    const r = await Q(`INSERT INTO ${SHAPE[platform].servers} (name, host, username, password_encrypted, enabled, last_discovery_at) VALUES ($1,$2,'u','x',$3,$4) RETURNING id`, [`${platform}-${key}`, host, enabled, T0]);
    out[key] = { id: r[0].id, enabled, host, name: `${platform}-${key}` };
  }
  return out;
}
/** r: { tag, server, name, macs, ip, ip_source, os, host, state, ago (seconds before T0), remote, template, type } -> the same plus id, enabled and the host the tab shows. */
async function addVm(platform, servers, r, n, T0) {
  const sv = servers[r.server]; const seen = new Date(T0.getTime() - (r.ago ?? 5) * 1000);
  const macs = r.macs || []; const ip = r.ip ?? null; const state = r.state || SHAPE[platform].on;
  let rows; let host; let os;
  if (platform === 'vmware') {
    host = r.host === undefined ? 'esx-1.lab' : r.host; os = r.os === undefined ? 'Ubuntu Linux (64-bit)' : r.os;
    rows = await Q('INSERT INTO vmware_vms (server_id, moid, name, power_state, ip_address, ip_source, mac_addresses, guest_os, host_name, last_seen) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id',
      [sv.id, r.moid || `vm-${n}`, r.name, state, ip, r.ip_source || null, macs, os, host, seen]);
  } else if (platform === 'proxmox') {
    host = r.host === undefined ? 'pve1' : r.host; os = r.os === undefined ? 'l26' : r.os;   // the node; under a Datacenter Manager remote the tab shows "remote / node"
    rows = await Q('INSERT INTO proxmox_vms (server_id, vmid, type, name, node, status, ip_address, ip_source, mac_addresses, os_type, is_template, remote, last_seen) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id',
      [sv.id, r.vmid || 1000 + n, r.type || 'qemu', r.name, host, state, ip, r.ip_source || null, macs, os, !!r.template, r.remote || '', seen]);
    if (r.remote) host = `${r.remote} / ${host === null ? '' : host}`;
  } else {
    host = sv.host; os = r.os === undefined ? 'Windows Server 2019 Datacenter' : r.os;   // a Hyper-V server IS the host
    rows = await Q('INSERT INTO hyperv_vms (server_id, vm_guid, name, state, ip_address, ip_source, mac_addresses, guest_os, last_seen) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id',
      [sv.id, r.moid || `guid-${n}`, r.name, state, ip, r.ip_source || null, macs, os, seen]);
  }
  return { ...r, macs, ip, os, id: Number(rows[0].id), enabled: sv.enabled, shownHost: host, state, ago: r.ago ?? 5 };
}
async function plant(platform, serverDefs, list) {
  const T0 = new Date(); const servers = await addServers(platform, serverDefs, T0); const rows = [];
  for (const [n, r] of list.entries()) rows.push(await addVm(platform, servers, r, n + 1, T0));
  return { servers, rows, byTag: Object.fromEntries(rows.filter((r) => r.tag).map((r) => [r.tag, r])) };
}

// ------------------------------------------------------------------------------------------------ the reference model (written for this test, shares no code with the server)
const trimSp = (s) => String(s ?? '').replace(/^ +| +$/g, '');
const macSet = (macs) => [...new Set((macs || []).map((m) => String(m).toLowerCase().replace(/[^0-9a-f]/g, '')).filter((m) => m && !/^0+$/.test(m) && !/^f+$/.test(m)))].sort();
function keyOf(r) {
  const name = trimSp(r.name).toLowerCase(); if (!name) return `u${r.id}`;
  const m = macSet(r.macs); if (m.length) return `m ${JSON.stringify([name, m])}`;
  const ip = trimSp(r.ip).toLowerCase(); if (ip) return `i ${JSON.stringify([name, ip])}`;
  return `u${r.id}`;
}
const readable = (os) => trimSp(os) !== '' && !/^[A-Z0-9_]+$/.test(trimSp(os));
const rankOf = (r) => [r.ago > 60 ? 1 : 0, r.enabled ? 0 : 1, trimSp(r.shownHost) !== '' ? 0 : 1, readable(r.os) ? 0 : 1, trimSp(r.ip) !== '' ? 0 : 1, r.ago, r.id];   // smaller is better; ago: more recent = smaller
const cmp = (a, b) => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1; return 0; };
/**
 * The rows of the universe (the given server, or every server) that the tab must show, each VM once. Templates are not VMs of the tab.
 * Rows with one key are copies of one VM, EXCEPT that one server never lists a VM twice: its live rows (seen in the last discovery) with that key are different guests, so the n-th best live row of every server is
 * the same VM, and a stale row is a copy of the first one. The copy that is shown of each VM is the best by rankOf.
 */
function expectedShown(rows, serverKey) {
  const universe = rows.filter((r) => !r.template && (!serverKey || r.server === serverKey));
  const groups = new Map(); for (const r of universe) { const k = keyOf(r); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
  const shown = [];
  for (const list of groups.values()) {
    const vms = [[]]; const taken = new Map();   // vms[n]: the rows of the n-th VM of this key
    for (const r of list.filter((x) => x.ago <= 60).sort((a, b) => cmp(rankOf(a), rankOf(b)))) { const n = taken.get(r.server) || 0; taken.set(r.server, n + 1); (vms[n] = vms[n] || []).push(r); }
    vms[0].push(...list.filter((x) => x.ago > 60));
    for (const copies of vms) shown.push(copies.sort((a, b) => cmp(rankOf(a), rankOf(b)))[0]);
  }
  return { shown, universe };
}

// ------------------------------------------------------------------------------------------------ the backend
test.before(async () => {
  if (SKIP) return;
  const { Client } = require('pg');
  S.pg = new Client(dbConfig()); await S.pg.connect();
  // a database used before may hold another super administrator (the server only creates the one it is given when there is none): this database is throw-away, so only ours is kept
  await S.pg.query('DELETE FROM users WHERE lower(email) <> $1', [SUPER.email]).catch(() => { /* a new database has no users table yet */ });
  const port = Number(process.env.TEST_PORT) || await freePort();
  S.child = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env: childEnv(process.env, DBN, port), stdio: ['ignore', 'pipe', 'pipe'] });
  S.child.stdout.on('data', (d) => { S.log += d; }); S.child.stderr.on('data', (d) => { S.log += d; });
  let exited = false; S.child.on('exit', () => { exited = true; });
  S.base = `http://127.0.0.1:${port}`;
  const until = Date.now() + 60000;
  for (;;) {
    if (exited) throw new Error(`the backend stopped at start-up: ${S.log.slice(-600)}`);
    try { const r = await fetch(S.base + '/api/health'); if (r.status === 200) break; } catch { /* not listening yet */ }
    if (Date.now() > until) throw new Error(`the backend did not start: ${S.log.slice(-600)}`);
    await new Promise((r) => setTimeout(r, 300));
  }
  const l = await api('POST', '/auth/login', { body: SUPER });
  assert.equal(l.status, 200, `login -> ${l.status} ${String(l.text).slice(0, 200)}`);
  S.token = l.json.token;
  // proof that the server runs on the throw-away database: a server planted there is the one the API lists
  await wipe();
  const probe = await Q("INSERT INTO vmware_servers (name, host, username, password_encrypted) VALUES ('probe','probe.lab','u','x') RETURNING id");
  const seen = okJson(await api('GET', '/vmware/servers'), 'servers');
  assert.ok(seen.some((x) => x.id === probe[0].id && x.name === 'probe'), 'the backend does not run on TEST_DB_NAME: refusing to go on');
  await wipe();
});
test.after(async () => {
  if (S.child) { S.child.kill(); await new Promise((r) => { S.child.once('exit', r); setTimeout(r, 3000); }); }
  if (S.pg) await S.pg.end().catch(() => {});
});

// ------------------------------------------------------------------------------------------------ VMware: the named cases
const M = (n) => `00:50:56:aa:00:${String(n).padStart(2, '0')}`;
const V = (tag, server, name, o = {}) => ({ tag, server, name, ...o });
const VMWARE = [
  // the screenshot: one VM under two server entries, with VMware Tools data on one and the raw guest OS enum on the other
  V('basic@A', 'A', '10.1.1_Windows_Server', { macs: [M(1)], ip: '192.168.30.166', os: 'Microsoft Windows Server 2016 (64-bit)', host: '192.168.30.92' }),
  V('basic@B', 'B', '10.1.1_Windows_Server', { macs: [M(1)], ip: '192.168.30.166', os: 'WINDOWS_9_SERVER_64', host: null }),
  // the keep order, one criterion at a time (the better copy has the worse value of every LATER criterion)
  V('live@A', 'A', 'dup-live', { macs: [M(2)], ip: '10.0.0.2', ago: 86400 }),                                              // missing, but the best documented
  V('live@B', 'B', 'dup-live', { macs: [M(2)], os: 'OTHER_64', host: null }),                                              // seen in the last discovery: wins
  V('en@B', 'B', 'dup-enabled', { macs: [M(3)], os: 'WINDOWS_9_64', host: null }),                                         // enabled server: wins
  V('en@C', 'C', 'dup-enabled', { macs: [M(3)], ip: '10.0.0.3' }),                                                        // disabled server, better documented
  V('mx@B', 'B', 'dup-missing-vs-disabled', { macs: [M(4)], ago: 3600 }),                                                  // enabled but missing
  V('mx@C', 'C', 'dup-missing-vs-disabled', { macs: [M(4)], os: 'RAW', host: null }),                                      // disabled but live: wins (missing is the first criterion)
  V('host@A', 'A', 'dup-host', { macs: [M(5)], host: null }),
  V('host@B', 'B', 'dup-host', { macs: [M(5)], os: 'OTHER_X', ip: null }),                                                 // has a host: wins
  V('hostos@A', 'A', 'dup-host-vs-os', { macs: [M(6)], os: 'OTHER_X' }),                                                   // has a host, raw OS: wins
  V('hostos@B', 'B', 'dup-host-vs-os', { macs: [M(6)], host: null }),                                                      // readable OS, no host
  V('os@A', 'A', 'dup-os', { macs: [M(7)], os: 'OTHER_LINUX_64' }),
  V('os@B', 'B', 'dup-os', { macs: [M(7)], os: 'Other Linux (64-bit)' }),                                                  // readable OS: wins
  V('osip@A', 'A', 'dup-os-vs-ip', { macs: [M(8)] }),                                                                      // readable OS, no IP: wins
  V('osip@B', 'B', 'dup-os-vs-ip', { macs: [M(8)], os: 'OTHER_X', ip: '10.0.0.8' }),
  V('ip@A', 'A', 'dup-ip', { macs: [M(9)], ago: 5 }),
  V('ip@B', 'B', 'dup-ip', { macs: [M(9)], ip: '10.0.0.9', ago: 40 }),                                                    // has an IP: wins although seen earlier
  V('seen@A', 'A', 'dup-seen', { macs: [M(10)], ago: 40 }),
  V('seen@B', 'B', 'dup-seen', { macs: [M(10)], ago: 10 }),                                                                // seen last: wins
  V('id@A', 'A', 'dup-id', { macs: [M(11)] }),                                                                             // identical copies: the lowest id wins
  V('id@B', 'B', 'dup-id', { macs: [M(11)] }),
  V('tri@A', 'A', 'dup-three', { macs: [M(12)], host: null }), V('tri@B', 'B', 'dup-three', { macs: [M(12)] }), V('tri@C', 'C', 'dup-three', { macs: [M(12)] }),   // three copies: one shown (B: has a host, enabled, first)
  // the same VM written differently
  V('case@A', 'A', 'Case VM ', { macs: ['AA:BB:CC:00:00:01'] }), V('case@B', 'B', 'case vm', { macs: ['aa-bb-cc-00-00-01'] }),
  V('nics@A', 'A', 'two-nics', { macs: [M(13), M(14)] }), V('nics@B', 'B', 'two-nics', { macs: [M(14), M(13), M(13)] }),
  V('moved-old@A', 'A', 'moved', { macs: [M(15)], ago: 86400, moid: 'vm-old' }), V('moved-new@A', 'A', 'moved', { macs: [M(15)], moid: 'vm-new' }),   // one server, a new moid: the stale row is the copy
  V('ipdup@A', 'A', 'nomac-same-ip', { ip: '10.3.0.9' }), V('ipdup@B', 'B', 'nomac-same-ip', { ip: '10.3.0.9' }),         // no MAC at all: same name and same IP
  V('zip@A', 'A', 'zero-mac-same-ip', { macs: ['00:00:00:00:00:00'], ip: '10.3.0.8' }), V('zip@B', 'B', 'zero-mac-same-ip', { macs: ['00:00:00:00:00:00'], ip: '10.3.0.8' }),   // an all-zero MAC is no MAC
  // different VMs: all of these stay
  V('ub@A', 'A', 'ubuntu', { macs: [M(20)], ip: '10.2.0.1' }), V('ub@B', 'B', 'ubuntu', { macs: [M(21)], ip: '10.2.0.2' }),               // same name, different MACs and IPs
  V('ovl@A', 'A', 'overlap', { macs: [M(22), M(23)] }), V('ovl@B', 'B', 'overlap', { macs: [M(23), M(24)] }),               // MAC sets that only overlap
  V('nm@A', 'A', 'nomac', { ip: '10.3.0.1' }), V('nm@B', 'B', 'nomac', { ip: '10.3.0.2' }),                                // no MAC, different IPs
  V('none@A', 'A', 'neither', {}), V('none@B', 'B', 'neither', {}),                                                       // no MAC, no IP
  V('sm@A', 'A', 'alpha', { macs: [M(25)] }), V('sm@B', 'B', 'beta', { macs: [M(25)] }),                                  // same MAC, different names
  V('mix@A', 'A', 'mixed', { macs: [M(26)], ip: '10.3.0.5' }), V('mix@B', 'B', 'mixed', { ip: '10.3.0.5' }),             // one has MACs, one has none: not merged
  V('zero@A', 'A', 'zero-mac', { macs: ['00:00:00:00:00:00'], ip: '10.3.0.6' }), V('zero@B', 'B', 'zero-mac', { macs: ['00:00:00:00:00:00'], ip: '10.3.0.7' }),
  V('blank@A', 'A', '', { macs: [M(27)] }), V('blank@B', 'B', '', { macs: [M(27)] }),                                      // no name: never merged
  // for the filters
  V('st@A', 'A', 'dup-state', { macs: [M(40)], state: 'POWERED_OFF', ip: '10.4.0.1' }),                                   // wins: readable OS, has an IP, powered off
  V('st@B', 'B', 'dup-state', { macs: [M(40)], state: 'POWERED_ON', os: 'RAW_ENUM_X', ip: null }),                         // the copy that must stay hidden under every filter
  V('ni@A', 'A', 'dup-noip', { macs: [M(41)] }),                                                                           // wins (has a host) and has no IP
  V('ni@B', 'B', 'dup-noip', { macs: [M(41)], ip: '10.4.0.2', os: 'RAW_ENUM_Y', host: null }),
  V('map@A', 'A', 'mapped-vm', { macs: [M(42)], ip: '10.4.0.3', ip_source: 'mac_mapping' }),
  V('map@B', 'B', 'mapped-vm', { macs: [M(42)], ip: '10.4.0.3', ip_source: 'mac_mapping', os: 'RAW', host: null }),
  // ONE SERVER NEVER LISTS A VM TWICE: two live rows of one server with the same name and MAC are two guests (a restored copy keeps both), not a VM and its copy
  V('rs@A1', 'A', 'restored', { macs: [M(30)], ip: '10.7.0.1' }), V('rs@A2', 'A', 'restored', { macs: [M(30)], state: 'POWERED_OFF', os: 'OTHER_X', host: null }),
  // server A has two guests of that name and MAC, server B has one: two VMs. B's row is the copy of A's better one (it has no host), A's second guest has no copy
  V('sl@A1', 'A', 'multi', { macs: [M(31)], ip: '10.7.0.2' }), V('sl@A2', 'A', 'multi', { macs: [M(31)] }), V('sl@B1', 'B', 'multi', { macs: [M(31)], os: 'RAW_X', host: null }),
];
const WINNERS_VMWARE = ['basic@A', 'live@B', 'en@B', 'mx@C', 'host@B', 'hostos@A', 'os@B', 'osip@A', 'ip@B', 'seen@B', 'id@A', 'tri@B', 'case@A', 'nics@A', 'moved-new@A', 'ipdup@A', 'zip@A', 'st@A', 'ni@A', 'map@A', 'sl@A1', 'sl@A2'];
const LOSERS_VMWARE = ['basic@B', 'live@A', 'en@C', 'mx@B', 'host@A', 'hostos@B', 'os@A', 'osip@B', 'ip@A', 'seen@A', 'id@B', 'tri@A', 'tri@C', 'case@B', 'nics@B', 'moved-old@A', 'ipdup@B', 'zip@B', 'st@B', 'ni@B', 'map@B', 'sl@B1'];
const KEPT_BOTH_VMWARE = [['ub@A', 'ub@B'], ['ovl@A', 'ovl@B'], ['nm@A', 'nm@B'], ['none@A', 'none@B'], ['sm@A', 'sm@B'], ['mix@A', 'mix@B'], ['zero@A', 'zero@B'], ['blank@A', 'blank@B'], ['rs@A1', 'rs@A2'], ['sl@A1', 'sl@A2']];

/** Everything the tab shows for one view must agree: rows, pager total, pages, tiles, Status counts, CSV. `rows`: the planted rows of the universe. */
async function checkAgreement(platform, serverKey, servers, planted, label) {
  const sid = serverKey ? servers[serverKey].id : undefined;
  const { shown, universe } = expectedShown(planted, serverKey);
  const all = await filled(platform, { server_id: sid });
  const ids = all.rows.map((r) => r.id).sort((a, b) => a - b);
  assert.deepEqual(ids, shown.map((r) => r.id).sort((a, b) => a - b), `${label}: the rows are the best copy of each VM`);
  assert.equal(all.total, shown.length, `${label}: the pager total is the number of rows`);
  assert.equal(all.rows.length, shown.length);
  assert.equal(all.duplicates, universe.length - shown.length, `${label}: duplicates = the copies left out`);
  // tiles
  const tiles = { total: all.rows.length, discovered: all.rows.filter((r) => r.ip_source === 'discovered').length, from_mapping: all.rows.filter((r) => r.ip_source === 'mac_mapping').length, missing: all.rows.filter((r) => !r.ip_address).length };
  assert.deepEqual(all.summary, tiles, `${label}: the tiles count the rows`);
  // Status counts
  const byState = new Map(); for (const r of all.rows) if (r.state) byState.set(r.state, (byState.get(r.state) || 0) + 1);
  const bySt = (a, b) => (a.state < b.state ? -1 : 1);
  assert.deepEqual([...all.states].sort(bySt), [...byState].map(([state, n]) => ({ state, n })).sort(bySt), `${label}: the Status counts count the rows`);
  for (let i = 1; i < all.states.length; i++) assert.ok(all.states[i - 1].n >= all.states[i].n, `${label}: the biggest state first`);
  // ties by name keep the id order; the pages are slices of the list (no row on two pages, none skipped)
  const sameName = new Map(); for (const r of all.rows) { const k = String(r.name).toLowerCase(); if (sameName.has(k)) assert.ok(sameName.get(k) < r.id, `${label}: rows with one name are in id order`); sameName.set(k, r.id); }
  for (const size of shown.length <= 80 ? [1, 7, 20] : [7, 50]) {
    const seen = []; const pages = Math.ceil(shown.length / size);
    for (let p = 1; p <= pages + 1; p++) { const pg = await filled(platform, { server_id: sid, page: p, pageSize: size }); assert.equal(pg.total, shown.length, `${label}: total on page ${p}`); assert.ok(pg.rows.length <= size); seen.push(...pg.rows.map((r) => r.id)); }
    assert.deepEqual(seen, all.rows.map((r) => r.id), `${label}: pages of ${size} are slices of the full list, nothing repeated, nothing skipped`);
  }
  // the export
  const csv = await api('GET', `/${platform}/filled/csv?${qs({ server_id: sid })}`, { raw: true });
  assert.equal(csv.status, 200, 'csv');
  const lines = parseCsv(csv.text);
  assert.equal(lines.length - 1, shown.length, `${label}: the CSV has one line per row of the tab`);
  const nameCol = lines[0].indexOf('Name'); assert.ok(nameCol >= 0);
  assert.deepEqual(lines.slice(1).map((l) => l[nameCol]), all.rows.map((r) => (/^[=+\-@]/.test(String(r.name ?? '')) ? `'${r.name}` : r.name ?? '')), `${label}: the CSV is the list, in order`);
  return all;
}

test('VMware: the screenshot, one VM stored under two servers, is listed once, and the plain /filled call counts it once', { skip: SKIP }, async () => {
  S.vm = await plant('vmware', { A: {}, B: {}, C: { enabled: false } }, VMWARE);
  const f = await filled('vmware', {});
  const names = f.rows.filter((r) => r.name === '10.1.1_Windows_Server');
  assert.equal(names.length, 1, 'listed once');
  assert.equal(names[0].id, S.vm.byTag['basic@A'].id, 'the copy with the readable OS, the host and the host IP');
  assert.equal(names[0].os, 'Microsoft Windows Server 2016 (64-bit)');
  assert.equal(names[0].host, '192.168.30.92');
});

test('VMware: which copy is kept, one criterion at a time; which VMs are two', { skip: SKIP }, async (t) => {
  if (!S.vm) return t.skip('the setup did not run');
  const f = await filled('vmware', {}); const shown = new Set(f.rows.map((r) => r.id)); const id = (tag) => S.vm.byTag[tag].id;
  for (const tag of WINNERS_VMWARE) assert.ok(shown.has(id(tag)), `${tag} is the copy that is shown`);
  for (const tag of LOSERS_VMWARE) assert.ok(!shown.has(id(tag)), `${tag} is a copy that is left out`);
  for (const [a, b] of KEPT_BOTH_VMWARE) assert.ok(shown.has(id(a)) && shown.has(id(b)), `${a} and ${b} are two VMs: both stay`);
  // the hand-worked answer and the reference model agree (the reference is then trusted for the random data)
  const ref = expectedShown(S.vm.rows).shown.map((r) => r.id).sort((a, b) => a - b);
  assert.deepEqual([...shown].sort((a, b) => a - b), ref);
  assert.equal(f.total, S.vm.rows.length - LOSERS_VMWARE.length, 'every planted row is shown, except the left-out copies');
  assert.equal(f.duplicates, LOSERS_VMWARE.length);
});

test('VMware: rows, pager, pages, tiles, Status counts, CSV and the duplicates count agree, for every server and for all', { skip: SKIP }, async (t) => {
  if (!S.vm) return t.skip('the setup did not run');
  await checkAgreement('vmware', null, S.vm.servers, S.vm.rows, 'all servers');
  for (const k of ['A', 'B', 'C']) await checkAgreement('vmware', k, S.vm.servers, S.vm.rows, `server ${k}`);
});

test('VMware: with a Server filter the tab shows that server\'s own copy; the duplicates are counted for that server', { skip: SKIP }, async (t) => {
  if (!S.vm) return t.skip('the setup did not run');
  const id = (tag) => S.vm.byTag[tag].id; const sv = S.vm.servers;
  const a = await filled('vmware', { server_id: sv.A.id }); const b = await filled('vmware', { server_id: sv.B.id }); const c = await filled('vmware', { server_id: sv.C.id });
  const idsOf = (f) => new Set(f.rows.map((r) => r.id));
  assert.ok(idsOf(a).has(id('basic@A')) && !idsOf(a).has(id('basic@B')));
  assert.ok(idsOf(b).has(id('basic@B')) && !idsOf(b).has(id('basic@A')), 'server B: its own copy of the VM, though another server has the better copy');
  assert.ok(idsOf(c).has(id('en@C')), 'the disabled server shows its own copy');
  assert.ok(idsOf(b).has(id('live@B')) && idsOf(a).has(id('live@A')), 'a missing copy is shown for its own server');
  assert.equal(a.duplicates, 1, 'server A: only "moved" is stored twice inside it (a stale row next to its live one); the two live "restored" rows and the two live "multi" rows are guests, not copies');
  assert.equal(b.duplicates, 0); assert.equal(c.duplicates, 0);
  for (const tag of ['rs@A1', 'rs@A2', 'sl@A1', 'sl@A2']) assert.ok(idsOf(a).has(id(tag)), `server A lists its own guest ${tag}`);
  assert.ok(idsOf(b).has(id('sl@B1')), 'server B lists its one guest of that name, though server A has the better copy of it');
  assert.equal(a.summary.total, a.total, 'the tiles follow the Server filter like the Status counts do');
  assert.ok(![...idsOf(a)].includes(id('moved-old@A')) && idsOf(a).has(id('moved-new@A')));
});

test('VMware: two live rows of one server with the same name and MAC are two VMs, with and without the Server filter, in the rows, the tiles, the Status counts and the CSV', { skip: SKIP }, async (t) => {
  if (!S.vm) return t.skip('the setup did not run');
  const id = (tag) => S.vm.byTag[tag].id; const sv = S.vm.servers;
  for (const [label, o] of [['all servers', {}], ['server A', { server_id: sv.A.id }]]) {
    const f = await filled('vmware', o); const has = (tag) => f.rows.some((r) => r.id === id(tag));
    assert.ok(has('rs@A1') && has('rs@A2'), `${label}: the two "restored" guests are both listed`);
    assert.ok(has('sl@A1') && has('sl@A2'), `${label}: both guests of "multi" on server A are listed`);
    assert.equal(f.rows.filter((r) => r.name === 'restored').length, 2);
    assert.equal(f.rows.filter((r) => r.name === 'multi').length, 2, `${label}: two VMs called "multi" (server A has two, server B one: that is two VMs)`);
    const off = await filled('vmware', { ...o, state: 'POWERED_OFF' }); assert.ok(off.rows.some((r) => r.id === id('rs@A2')), `${label}: the stopped guest answers to the Status filter`);
    const csv = parseCsv((await api('GET', `/vmware/filled/csv?${qs(o)}`, { raw: true })).text); const nameCol = csv[0].indexOf('Name');
    assert.equal(csv.slice(1).filter((l) => l[nameCol] === 'restored').length, 2, `${label}: both guests are in the CSV`);
  }
  const all = await filled('vmware', {}); const a = await filled('vmware', { server_id: sv.A.id }); const b = await filled('vmware', { server_id: sv.B.id });
  assert.ok(!all.rows.some((r) => r.id === id('sl@B1')), 'all servers: the row of server B is the copy of the better guest of server A and is left out');
  assert.ok(b.rows.some((r) => r.id === id('sl@B1')), 'server B alone: its own guest is listed');
  assert.equal(a.duplicates, 1, 'server A: two live rows of one name and MAC are not counted as duplicates');
});

test('VMware: the other filters act on the copies that are shown, never on the ones left out', { skip: SKIP }, async (t) => {
  if (!S.vm) return t.skip('the setup did not run');
  const id = (tag) => S.vm.byTag[tag].id; const has = (f, tag) => f.rows.some((r) => r.id === id(tag));
  // status: the hidden copy is POWERED_ON, the shown one POWERED_OFF
  const on = await filled('vmware', { state: 'POWERED_ON' }); const off = await filled('vmware', { state: 'POWERED_OFF' });
  assert.ok(!has(on, 'st@B') && !has(on, 'st@A'), 'powered on: the VM is not listed (its shown copy is off), the hidden copy does not come back');
  assert.ok(has(off, 'st@A') && !has(off, 'st@B'));
  assert.equal(on.total + off.total, S.vm.rows.length - LOSERS_VMWARE.length, 'the two states split the shown rows');
  // IP: a VM whose shown copy has an IP is not "without an IP", even if the hidden copy has none
  const missing = await filled('vmware', { ip: 'missing' });
  assert.ok(!has(missing, 'st@A') && !has(missing, 'st@B'), 'Without an IP does not list a VM whose shown copy has an IP');
  assert.ok(has(missing, 'ni@A') && !has(missing, 'ni@B'), 'the shown copy has no IP: it is listed (once), its hidden copy has one');
  const discovered = await filled('vmware', { ip: 'discovered' });
  assert.ok(!has(discovered, 'ni@A') && !has(discovered, 'ni@B') && has(discovered, 'st@A'));
  const mapped = await filled('vmware', { ip: 'mapped' });
  assert.deepEqual(mapped.rows.map((r) => r.id), [id('map@A')], 'one row for the VM that has an IP from the MAC mapping on both copies');
  for (const f of [missing, discovered, mapped]) assert.equal(f.total, f.rows.length);
  // search: a word that only the hidden copy has finds nothing; a word of the shown copy finds one row
  const raw = await filled('vmware', { q: 'RAW_ENUM_X' }); assert.equal(raw.total, 0, 'search does not look into the copies that are left out');
  const word = await filled('vmware', { q: 'dup-state' }); assert.deepEqual(word.rows.map((r) => r.id), [id('st@A')]);
  const ub = await filled('vmware', { q: '10.2.0.' }); assert.equal(ub.total, 2, 'two VMs of one name are both found');
  const mac = await filled('vmware', { q: M(40) }); assert.deepEqual(mac.rows.map((r) => r.id), [id('st@A')]);
  // the filters never change what the tiles and the Status counts say, nor the duplicates count
  const all = await filled('vmware', {});
  for (const f of [on, off, missing, discovered, mapped, raw, word]) { assert.deepEqual(f.summary, all.summary); assert.deepEqual(f.states, all.states); assert.equal(f.duplicates, all.duplicates); }
  // filter + server
  const bState = await filled('vmware', { server_id: S.vm.servers.B.id, state: 'POWERED_ON' });
  assert.ok(has(bState, 'st@B'), 'with the Server filter set, server B\'s copy is the VM and its status counts');
});

test('VMware: pages of a list with duplicates repeat nothing and skip nothing, even with a filter and the id tie-break', { skip: SKIP }, async (t) => {
  if (!S.vm) return t.skip('the setup did not run');
  for (const o of [{}, { q: 'dup' }, { state: 'POWERED_ON' }, { ip: 'missing' }]) {
    const full = await filled('vmware', o); const seen = [];
    for (let p = 1; p <= Math.ceil(full.total / 3) + 1; p++) { const f = await filled('vmware', { ...o, page: p, pageSize: 3 }); assert.equal(f.total, full.total); seen.push(...f.rows.map((r) => r.id)); }
    assert.deepEqual(seen, full.rows.map((r) => r.id), `filter ${JSON.stringify(o)}`);
    assert.equal(new Set(seen).size, seen.length);
  }
});

test('VMware: asking for one VM by its id is never deduplicated: the Add-to-inventory dialog still opens for a left-out copy', { skip: SKIP }, async (t) => {
  if (!S.vm) return t.skip('the setup did not run');
  const hidden = S.vm.byTag['basic@B']; const shown = S.vm.byTag['basic@A'];
  const d = okJson(await api('GET', `/vmware/vms/${hidden.id}/inventory-defaults`), 'inventory-defaults of the left-out copy');
  assert.equal(d.name, '10.1.1_Windows_Server'); assert.equal(d.discovery_server, S.vm.servers.B.name); assert.equal(d.guest_os, 'WINDOWS_9_SERVER_64');
  const d2 = okJson(await api('GET', `/vmware/vms/${shown.id}/inventory-defaults`), 'inventory-defaults of the shown copy');
  assert.equal(d2.discovery_server, S.vm.servers.A.name);
  const one = await filled('vmware', { vm_id: hidden.id });
  assert.equal(one.total, 1); assert.deepEqual(one.rows.map((r) => r.id), [hidden.id], 'the by-id lookup returns the copy that the list leaves out');
  assert.equal((await api('GET', '/vmware/vms/999999999/inventory-defaults')).status, 404);
  // the plain VM list and the dashboard are not touched: they still know every copy
  const list = okJson(await api('GET', '/vmware/vms?pageSize=500'), 'vms');
  assert.equal(list.total, S.vm.rows.length, 'the Virtual machines list still shows every stored row');
  const dash = okJson(await api('GET', '/vmware/dashboard'), 'dashboard');
  assert.equal(dash.totals.total, S.vm.rows.length);
  // nothing was deleted
  assert.equal((await Q('SELECT COUNT(*)::int n FROM vmware_vms'))[0].n, S.vm.rows.length);
});

test('VMware: Update from MAC mapping reports the VMs the tab lists, and still fills every stored copy', { skip: SKIP }, async () => {
  await wipe();
  const p = await plant('vmware', { A: {}, B: {} }, [
    V('dup@A', 'A', 'map-dup', { macs: [M(60)] }), V('dup@B', 'B', 'map-dup', { macs: [M(60)], os: 'RAW_X', host: null }),   // one VM stored twice, no IP on either
    V('solo@A', 'A', 'map-solo', { macs: [M(61)] }), V('known@A', 'A', 'map-known', { macs: [M(62)], ip: '10.9.0.9' }),     // the last one has a discovered IP: never touched
  ]);
  const mac = (m) => m.toUpperCase(); const key = (m) => m.replace(/:/g, '').toUpperCase();
  const file = (await Q("INSERT INTO mac_mapping_files (filename, row_count) VALUES ('dedup-test.csv', 3) RETURNING id"))[0].id;
  try {
    await Q("INSERT INTO mac_mapping_entries (file_id, mac, mac_key, ip) VALUES ($1,$2,$3,'10.9.0.1'), ($1,$4,$5,'10.9.0.2'), ($1,$6,$7,'10.9.0.3')", [file, mac(M(60)), key(M(60)), mac(M(61)), key(M(61)), mac(M(62)), key(M(62))]);
    const before = await filled('vmware', {});
    assert.equal(before.total, 3); assert.equal(before.duplicates, 1); assert.equal(before.summary.from_mapping, 0); assert.equal(before.summary.missing, 2);
    const r = okJson(await api('POST', '/vmware/filled/apply', { body: {} }), 'apply');
    assert.deepEqual({ filled: r.filled, changed: r.changed, cleared: r.cleared }, { filled: 2, changed: 0, cleared: 0 }, 'the message counts the two VMs the tab lists, not the three stored rows that were filled');
    assert.equal(r.not_listed, 1, 'and says how many other stored rows were filled as well');
    assert.equal((await Q("SELECT count(*)::int n FROM vmware_vms WHERE ip_source = 'mac_mapping'"))[0].n, 3, 'every stored copy is filled (the one that is left out may be the shown one later)');
    assert.equal((await Q("SELECT ip_address FROM vmware_vms WHERE id = $1", [p.byTag['known@A'].id]))[0].ip_address, '10.9.0.9', 'a discovered IP is never touched');
    const after = await filled('vmware', {});
    assert.equal(after.summary.from_mapping - before.summary.from_mapping, r.filled, 'the tile moves by the number in the message');
    assert.equal(before.summary.missing - after.summary.missing, r.filled);
    const again = okJson(await api('POST', '/vmware/filled/apply', { body: {} }), 'apply again');
    assert.deepEqual({ filled: again.filled, changed: again.changed, cleared: again.cleared, not_listed: again.not_listed }, { filled: 0, changed: 0, cleared: 0, not_listed: 0 });
    // the file goes: the filled IPs are taken back, and the message counts the listed VMs again
    await Q('DELETE FROM mac_mapping_files WHERE id = $1', [file]);
    const gone = okJson(await api('POST', '/vmware/filled/apply', { body: {} }), 'apply after the file is deleted');
    assert.deepEqual({ filled: gone.filled, changed: gone.changed, cleared: gone.cleared, not_listed: gone.not_listed }, { filled: 0, changed: 0, cleared: 2, not_listed: 1 });
    // the Server filter reaches the update too: server B holds only the copy that is left out when the universe is every server, but alone it is the VM
    await Q("INSERT INTO mac_mapping_files (filename, row_count) VALUES ('dedup-test.csv', 1)");
    const f2 = (await Q("SELECT id FROM mac_mapping_files WHERE filename = 'dedup-test.csv'"))[0].id;
    await Q("INSERT INTO mac_mapping_entries (file_id, mac, mac_key, ip) VALUES ($1,$2,$3,'10.9.0.1')", [f2, mac(M(60)), key(M(60))]);
    const onB = okJson(await api('POST', '/vmware/filled/apply', { body: { server_id: p.servers.B.id } }), 'apply for server B');
    assert.deepEqual({ filled: onB.filled, not_listed: onB.not_listed }, { filled: 1, not_listed: 0 }, 'inside server B its row is the VM');
  } finally { await Q("DELETE FROM mac_mapping_files WHERE filename = 'dedup-test.csv'"); }
});

// ------------------------------------------------------------------------------------------------ Proxmox
const PX = [
  V('web@D', 'D', 'web1', { macs: ['BC:24:11:00:00:01'], remote: '', host: 'pve1', vmid: 100 }),                           // direct Proxmox entry, upper-case MAC, readable OS ("l26")
  V('web@P', 'P', 'web1', { macs: ['bc:24:11:00:00:01'], remote: 'dc1', host: 'pve1', vmid: 150, os: null }),               // the same VM through the Datacenter Manager remote "dc1"
  V('ubu1@P', 'P', 'ubuntu', { macs: ['BC:24:11:00:00:11'], ip: '10.5.0.1', remote: 'dc1', vmid: 101 }),                   // two clusters, both have VMID 101 and a VM called "ubuntu"
  V('ubu2@P', 'P', 'ubuntu', { macs: ['BC:24:11:00:00:12'], ip: '10.5.0.2', remote: 'dc2', vmid: 101 }),
  V('ubu3@P', 'P', 'ubuntu', { macs: ['BC:24:11:00:00:13'], ip: '10.5.0.3', remote: 'dc1', vmid: 100 }),                   // VMID 100 on dc1 and on dc2: different VMs
  V('ubu4@P', 'P', 'ubuntu', { macs: ['BC:24:11:00:00:14'], ip: '10.5.0.4', remote: 'dc2', vmid: 100 }),
  V('tpl@D', 'D', 'tpl-base', { macs: ['BC:24:11:00:00:21'], template: true, vmid: 9000 }),                              // a template is not a VM of the tab: it neither hides nor is hidden
  V('tpl@O', 'O', 'tpl-base', { macs: ['BC:24:11:00:00:21'], vmid: 9001, host: null, os: 'OTHER' }),                       // the real VM on a disabled server: shown, and no duplicate is counted
  V('ct@D', 'D', 'ct-nomac', { ip: '10.5.1.1', type: 'lxc', vmid: 300 }),                                                  // a container without a MAC address: same name and IP
  V('ct@O', 'O', 'ct-nomac', { ip: '10.5.1.1', type: 'lxc', vmid: 300 }),
  V('nn@D', 'D', null, { macs: ['BC:24:11:00:00:31'], vmid: 400 }), V('nn@O', 'O', null, { macs: ['BC:24:11:00:00:31'], vmid: 400 }),   // a VM without a name: never merged
  V('off@D', 'D', 'stopped-vm', { macs: ['BC:24:11:00:00:41'], state: 'stopped', vmid: 500 }), V('off@O', 'O', 'stopped-vm', { macs: ['BC:24:11:00:00:41'], state: 'running', vmid: 500, os: 'OTHER' }),
  // a backup restored to a new VMID (the Restore dialog's "Unique" box is off by default) keeps the name and the MAC: two live guests of one server, never merged
  V('rs@D1', 'D', 'web01', { macs: ['BC:24:11:00:00:51'], ip: '10.5.2.2', vmid: 600 }), V('rs@D2', 'D', 'web01', { macs: ['bc:24:11:00:00:51'], state: 'stopped', vmid: 605 }),
];
test('Proxmox: a VM seen through the Datacenter Manager and directly is listed once; two clusters with the same VMID and name are two VMs; templates stay out', { skip: SKIP }, async () => {
  await wipe();
  S.px = await plant('proxmox', { D: {}, P: {}, O: { enabled: false } }, PX);
  const id = (tag) => S.px.byTag[tag].id;
  const f = await filled('proxmox', {}); const shown = new Set(f.rows.map((r) => r.id));
  for (const tag of ['web@D', 'ubu1@P', 'ubu2@P', 'ubu3@P', 'ubu4@P', 'tpl@O', 'ct@D', 'nn@D', 'nn@O', 'off@D', 'rs@D1', 'rs@D2']) assert.ok(shown.has(id(tag)), `${tag} is shown`);
  for (const tag of ['web@P', 'tpl@D', 'ct@O', 'off@O']) assert.ok(!shown.has(id(tag)), `${tag} is not shown`);
  assert.equal(f.rows.find((r) => r.id === id('web@D')).os, 'l26');
  // only real copies are counted: the template is not one
  assert.equal(f.duplicates, 3, 'web1 on the Datacenter Manager, the container on the disabled server, the stopped VM seen running on the disabled server (the restored guest of server D is not one)');
  const onlyD = await filled('proxmox', { server_id: S.px.servers.D.id });
  assert.ok(onlyD.rows.some((r) => r.id === id('rs@D1')) && onlyD.rows.some((r) => r.id === id('rs@D2')), 'with the Server filter set the restored guest is listed next to the one it was restored from');
  assert.equal(onlyD.duplicates, 0, 'and nothing is stored twice inside server D');
  await checkAgreement('proxmox', null, S.px.servers, S.px.rows, 'proxmox all');
  for (const k of ['D', 'P', 'O']) await checkAgreement('proxmox', k, S.px.servers, S.px.rows, `proxmox server ${k}`);
  const viaP = await filled('proxmox', { server_id: S.px.servers.P.id });
  assert.ok(viaP.rows.some((r) => r.id === id('web@P')) && viaP.rows.find((r) => r.id === id('web@P')).host === 'dc1 / pve1', 'under the Datacenter Manager entry the VM shows its own copy, with its remote / node host');
  const lxc = await filled('proxmox', { vm_type: 'lxc' });
  assert.deepEqual(lxc.rows.map((r) => r.id), [id('ct@D')], 'the Type filter acts on the shown copies');
  const byId = await filled('proxmox', { vm_id: id('web@P') }); assert.equal(byId.total, 1);
  assert.equal((await filled('proxmox', { vm_id: id('tpl@D') })).total, 0, 'a template is still not a VM of the tab, by id or not');
  okJson(await api('GET', `/proxmox/vms/${id('ct@O')}/inventory-defaults`), 'inventory-defaults of a left-out Proxmox copy');
  const stopped = await filled('proxmox', { state: 'running' });
  assert.ok(!stopped.rows.some((r) => r.name === 'stopped-vm'), 'the shown copy of "stopped-vm" is stopped: a running filter does not list it');
});

// ------------------------------------------------------------------------------------------------ Hyper-V
const HV = [
  V('dc@1', '1', 'dc01', { macs: ['00:15:5D:01:00:01'] }), V('dc@2', '2', 'dc01', { macs: ['00155D010001'], os: null }),                  // MAC without separators on one server: the same MAC
  V('sql@1', '1', 'sql', { macs: ['00:15:5D:01:00:02'], ago: 3600, ip: '10.6.0.2' }), V('sql@2', '2', 'sql', { macs: ['00:15:5D:01:00:02'] }),   // the other server saw it last
  V('app@1', '1', 'app', { macs: ['00:15:5D:01:00:03'] }), V('app@2', '2', 'app', { macs: ['00:15:5D:01:00:04'] }),                   // same name, other MAC: two VMs
  V('bak@2', '2', 'bak', { macs: ['00:15:5D:01:00:05'] }), V('bak@3', '3', 'bak', { macs: ['00:15:5D:01:00:05'], ip: '10.6.0.5' }),   // the server that is switched on wins
  V('none@1', '1', 'noinfo', {}), V('none@2', '2', 'noinfo', {}),
  V('ipd@1', '1', 'ipdup', { ip: '10.6.0.1', os: 'WS2019_RAW' }), V('ipd@2', '2', 'ipdup', { ip: '10.6.0.1' }),                         // no MAC: same name and IP; the readable OS wins
  V('tw@1a', '1', 'twin', { macs: ['00:15:5D:01:00:09'], moid: 'guid-twin-a' }), V('tw@1b', '1', 'twin', { macs: ['00:15:5D:01:00:09'], moid: 'guid-twin-b' }),   // one host, two live VMs with one name and MAC: two VMs
];
test('Hyper-V: the same VM on two hosts is listed once, a different VM of the same name is not hidden', { skip: SKIP }, async () => {
  await wipe();
  S.hv = await plant('hyperv', { 1: {}, 2: {}, 3: { enabled: false } }, HV);
  const id = (tag) => S.hv.byTag[tag].id;
  const f = await filled('hyperv', {}); const shown = new Set(f.rows.map((r) => r.id));
  for (const tag of ['dc@1', 'sql@2', 'app@1', 'app@2', 'bak@2', 'none@1', 'none@2', 'ipd@2', 'tw@1a', 'tw@1b']) assert.ok(shown.has(id(tag)), `${tag} is shown`);
  for (const tag of ['dc@2', 'sql@1', 'bak@3', 'ipd@1']) assert.ok(!shown.has(id(tag)), `${tag} is not shown`);
  assert.equal(f.duplicates, 4);
  await checkAgreement('hyperv', null, S.hv.servers, S.hv.rows, 'hyperv all');
  for (const k of ['1', '2', '3']) await checkAgreement('hyperv', k, S.hv.servers, S.hv.rows, `hyperv server ${k}`);
  const two = await filled('hyperv', { server_id: S.hv.servers['2'].id });
  assert.ok(two.rows.some((r) => r.id === id('dc@2')), 'Server filter: host 2 shows its own copy of dc01');
  okJson(await api('GET', `/hyperv/vms/${id('bak@3')}/inventory-defaults`), 'inventory-defaults of a left-out Hyper-V copy');
});

// ------------------------------------------------------------------------------------------------ random data against the reference model
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function randomList(platform, seed, count) {
  const r = rng(seed); const pick = (a) => a[Math.floor(r() * a.length)];
  const names = ['web', 'Web ', ' db', 'app', 'ubuntu', 'dc01', '', 'x y', 'WEB', 'db'].concat(platform === 'proxmox' ? [null] : []);
  const macPool = Array.from({ length: 12 }, (_, i) => `00:50:56:00:00:${String(i + 1).padStart(2, '0')}`).concat(['00:00:00:00:00:00', 'ff:ff:ff:ff:ff:ff']);
  const fmt = (m) => pick([(x) => x, (x) => x.toUpperCase(), (x) => x.replace(/:/g, '-'), (x) => x.replace(/:/g, '')])(m);
  const ips = [null, '', '10.8.0.1', '10.8.0.2', '10.8.0.3', ' 10.8.0.1', '10.8.0.4'];
  const oss = ['Windows Server 2019', 'RAW_ENUM', 'Ubuntu Linux (64-bit)', null, '', 'WINDOWS_9_SERVER_64', ' ', 'l26'];
  const hosts = [null, '', 'h1', 'h2', 'h3'];
  return Array.from({ length: count }, () => {
    const nm = Math.floor(r() * 3); const macs = r() < 0.25 ? [] : Array.from({ length: 1 + Math.floor(r() * 2) }, () => fmt(pick(macPool)));
    return { server: pick(['X', 'Y', 'Z']), name: pick(names), macs, ip: pick(ips), os: pick(oss), host: pick(hosts), ago: pick([0, 10, 30, 90, 3600]), state: r() < 0.7 ? SHAPE[platform].on : SHAPE[platform].off, template: platform === 'proxmox' && r() < 0.08, nm };
  });
}
for (const platform of ['vmware', 'proxmox', 'hyperv']) {
  test(`${platform}: 240 random rows over three servers (two enabled, one not) give exactly the rows the reference model picks, in every view`, { skip: SKIP }, async (t) => {
    await wipe();
    const list = randomList(platform, 20260101 + ['vmware', 'proxmox', 'hyperv'].indexOf(platform) * 7919, 240).map((r) => (platform === 'vmware' && r.name === null ? { ...r, name: '' } : r));
    const p = await plant(platform, { X: {}, Y: {}, Z: { enabled: false } }, list);
    const { shown } = expectedShown(p.rows);
    const f = await filled(platform, {});
    assert.deepEqual(f.rows.map((r) => r.id).sort((a, b) => a - b), shown.map((r) => r.id).sort((a, b) => a - b), 'the same VMs as the reference model');
    t.diagnostic(`${platform}: ${p.rows.length} rows planted, ${shown.length} shown, ${f.duplicates} left out`);
    assert.ok(f.duplicates > 20 && f.duplicates < 200, `the random data has duplicates (${f.duplicates}) and different VMs`);
    await checkAgreement(platform, null, p.servers, p.rows, `${platform} random, all`);
    for (const k of ['X', 'Y', 'Z']) await checkAgreement(platform, k, p.servers, p.rows, `${platform} random, server ${k}`);
    // the filters on the shown copies, against the model
    const sel = (fn) => shown.filter(fn).map((r) => r.id).sort((a, b) => a - b); const got = async (o) => (await filled(platform, o)).rows.map((r) => r.id).sort((a, b) => a - b);
    assert.deepEqual(await got({ ip: 'missing' }), sel((r) => r.ip === null || r.ip === ''), 'Without an IP');
    assert.deepEqual(await got({ state: SHAPE[platform].off }), sel((r) => r.state === SHAPE[platform].off), 'Status');
    assert.deepEqual(await got({ q: 'web' }), sel((r) => String(r.name ?? '').toLowerCase().includes('web') || String(r.ip ?? '').toLowerCase().includes('web') || String(r.os ?? '').toLowerCase().includes('web') || r.macs.join(',').toLowerCase().includes('web')), 'search');
  });
}
