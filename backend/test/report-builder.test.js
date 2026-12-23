// End-to-end tests of the Report Builder (POST /api/report-builder/describe | run | values | export) against a running server.
//   BASE_URL=http://localhost:4000 TEST_EMAIL=... TEST_PASSWORD=... TEST_DB_NAME=inv_reports_test npm run test:reports:e2e
// Use a THROW-AWAY database: the tests create pages, users, roles and rows. Start the server on it (DB_NAME=inv_reports_test) and give the same name as TEST_DB_NAME.
// TEST_DB_NAME is optional. When it is set the tests also connect to that database (DB_HOST, DB_PORT, DB_USER, DB_PASSWORD as for the server; when DB_PASSWORD is not in the environment they are read from backend/.env, never the database name) to plant what the API
// cannot create: discovery rows (VMware / Proxmox / Hyper-V, snapshots, hosts), Tenable, Nessus, ManageEngine, migration and decommission rows, malformed values of designed
// pages and secrets that must never come out. Without it only the API part runs and the rest is skipped. The database name must start with "inv_" or "test".
const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');

const BASE = process.env.BASE_URL || 'http://localhost:4000';
const SUPER = { email: process.env.TEST_EMAIL, password: process.env.TEST_PASSWORD };
const DBN = process.env.TEST_DB_NAME || '';
if (DBN && !/^(inv_|test)[a-z0-9_]*$/.test(DBN)) throw new Error(`TEST_DB_NAME "${DBN}" does not look like a throw-away database (it must start with inv_ or test)`);
const HAVE_DB = !!DBN;
const SKIP_DB = HAVE_DB ? false : 'needs TEST_DB_NAME (a throw-away database the server runs on)';
const run = Date.now().toString(36);
const PW = 'Passw0rdOK';
const SENT = `RBSENT${run}`;   // planted in every column that must never be reported on: it must not turn up anywhere

let ipCounter = 0;
const uip = () => { const t = (Date.now() & 0xffffff) + (ipCounter++); return `10.${(t >> 16) & 255}.${(t >> 8) & 255}.${t & 255}`; };

async function api(method, path, { token, body, raw } = {}) {
  const r = await fetch(BASE + '/api' + path, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined || raw !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: raw !== undefined ? raw : (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const buf = Buffer.from(await r.arrayBuffer()); const text = buf.toString('utf8');
  let json = null; try { json = JSON.parse(text); } catch { /* a file */ }
  return { status: r.status, json, text, buf, headers: r.headers };
}
const RB = (token, ep, body) => api('POST', `/report-builder/${ep}`, { token, body });
const S = {};   // shared state of the ordered tests
const A = {};   // expected data of the designed pages

let pg = null;
test.after(async () => { if (pg) await pg.end().catch(() => {}); });   // an open connection would keep the test process alive
const Q = async (sql, params) => (await pg.query(sql, params)).rows;
const q1 = async (sql, params) => (await Q(sql, params))[0];

// ------------------------------------------------------------------------------------------------ helpers
/** Every value of the answer is a plain JSON type, rows have exactly the asked keys. */
const roundHalfAway = (x, d = 2) => { const f = 10 ** d; return Math.sign(x) * Math.round(Math.abs(x) * f) / f; };
const nz = (v) => (v === undefined || v === '' ? null : v);
function aggOf(list, field, how) {
  const vals = list.map((r) => nz(r[field])).filter((v) => v !== null);
  switch (how) {
    case 'count': return list.length;
    case 'count_distinct': return new Set(vals).size;
    case 'sum': return vals.reduce((a, b) => a + b, 0);
    case 'avg': return vals.length ? roundHalfAway(vals.reduce((a, b) => a + b, 0) / vals.length) : null;
    case 'min': return vals.length ? Math.min(...vals) : null;
    case 'max': return vals.length ? Math.max(...vals) : null;
    default: throw new Error(how);
  }
}
const near = (a, b) => (a === null || b === null ? a === b : Math.abs(a - b) < 1e-9);
/** The pivot an independent computation gives for `rows` (an array of plain objects). */
function expectPivot(rows, rowKeys, colKey, how, field) {
  const rg = new Map(); const cg = new Map(); const cells = new Map();
  for (const r of rows) {
    const rk = JSON.stringify(rowKeys.map((k) => nz(r[k]))); const ck = colKey ? JSON.stringify(nz(r[colKey])) : null;
    if (!rg.has(rk)) rg.set(rk, []); rg.get(rk).push(r);
    if (colKey) { if (!cg.has(ck)) cg.set(ck, []); cg.get(ck).push(r); const k = `${rk}|${ck}`; if (!cells.has(k)) cells.set(k, []); cells.get(k).push(r); }
  }
  const f = (l) => aggOf(l, field, how);
  return {
    rowTotals: new Map([...rg].map(([k, l]) => [k, f(l)])), colTotals: new Map([...cg].map(([k, l]) => [k, f(l)])),
    cells: colKey ? new Map([...cells].map(([k, l]) => [k, f(l)])) : new Map([...rg].map(([k, l]) => [`${k}|null`, f(l)])), grand: f(rows),
  };
}
function checkPivot(res, exp, label) {
  assert.equal(res.status, 200, `${label}: ${res.text}`);
  const p = res.json;
  const got = { rowTotals: new Map(p.rowTotals.map((x) => [JSON.stringify(x.r), x.value])), colTotals: new Map(p.colTotals.map((x) => [JSON.stringify(x.c), x.value])), cells: new Map(p.cells.map((x) => [`${JSON.stringify(x.r)}|${JSON.stringify(x.c)}`, x.value])) };
  for (const part of ['rowTotals', 'colTotals', 'cells']) {
    assert.deepEqual([...got[part].keys()].sort(), [...exp[part].keys()].sort(), `${label}: ${part} keys`);
    for (const [k, v] of exp[part]) assert.ok(near(got[part].get(k), v), `${label}: ${part} ${k}: got ${got[part].get(k)}, expected ${v}`);
  }
  assert.ok(near(p.grandTotal, exp.grand), `${label}: grand total got ${p.grandTotal}, expected ${exp.grand}`);
}
/** Group expectations of a chart: Map(x -> value). */
function expectGroups(rows, key, how, field) {
  const g = new Map();
  for (const r of rows) { const k = nz(r[key]); if (!g.has(k)) g.set(k, []); g.get(k).push(r); }
  return new Map([...g].map(([k, l]) => [k, aggOf(l, field, how)]));
}
const asMap = (rows) => new Map(rows.map((r) => [r.x, r.value]));
function sameMap(got, exp, label) {
  assert.deepEqual([...got.keys()].map(String).sort(), [...exp.keys()].map(String).sort(), `${label}: groups`);
  for (const [k, v] of exp) assert.ok(near(got.get(k), v), `${label}: group ${k}: got ${got.get(k)}, expected ${v}`);
}
/** The first day of the day / week (Monday) / month / quarter / year of a 'YYYY-MM-DD' date. */
function bucketOf(d, b) {
  const t = new Date(`${d}T00:00:00Z`);
  if (b === 'week') { const dow = (t.getUTCDay() + 6) % 7; t.setUTCDate(t.getUTCDate() - dow); return t.toISOString().slice(0, 10); }
  const y = t.getUTCFullYear(); const m = t.getUTCMonth();
  if (b === 'month') return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
  if (b === 'quarter') return new Date(Date.UTC(y, m - (m % 3), 1)).toISOString().slice(0, 10);
  if (b === 'year') return new Date(Date.UTC(y, 0, 1)).toISOString().slice(0, 10);
  return d;
}
/** A small CSV reader (quotes, doubled quotes, CRLF, BOM) for the exports. */
function parseCsv(text) {
  const rows = []; let row = []; let cur = ''; let inQ = false; let s = text.replace(/^\ufeff/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQ) { if (c === '"') { if (s[i + 1] === '"') { cur += '"'; i++; } else inQ = false; } else cur += c; }
    else if (c === '"') inQ = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\r') { /* the \n follows */ }
    else if (c === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
    else cur += c;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  return rows;
}
async function readXlsx(buf) {
  const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf);
  const ws = wb.worksheets[0]; const rows = [];
  ws.eachRow({ includeEmpty: false }, (row) => rows.push(row.values.slice(1)));
  return { ws, rows };
}
const post = (token, ep, body) => RB(token, ep, body);
const okRun = async (token, body) => { const r = await RB(token, 'run', body); assert.equal(r.status, 200, `run ${JSON.stringify(body).slice(0, 300)} -> ${r.status} ${r.text.slice(0, 300)}`); return r.json; };
const keysOf = (j) => j.available.map((a) => a.key);
const tableAll = async (token, sources, columns, extra = {}) => (await okRun(token, { sources, viz: 'table', table: { columns, pageSize: 500 }, ...extra })).rows;

// ------------------------------------------------------------------------------------------------ the designed pages
const aConfig = () => ({
  fields: [
    { key: 'vm_name', label: 'Machine Name', type: 'text', role: 'name' },
    { key: 'ip', label: 'IP Address', type: 'ip', role: 'ip' },
    { key: 'status', label: 'Status', type: 'select', role: 'status', optionsCategory: 'server_status' },
    { key: 'department', label: 'Department', type: 'select', role: 'department', optionsCategory: 'department' },
    { key: 'cost', label: 'Cost', type: 'number' },
    { key: 'bought', label: 'Bought on', type: 'date' },
    { key: 'active', label: 'In service', type: 'boolean' },
    { key: 'notes', label: 'Notes', type: 'text' },
    { key: 'root_pw', label: 'Root Password', type: 'password' },
    { key: 'vault', label: 'Vault', type: 'password' },   // a password field that is not named like one
    { key: 'suggest', label: 'Suggested hostname', type: 'hostname_suggest' },
  ],
  form: { sections: [{ id: 's1', title: 'All', columns: 2, items: ['vm_name', 'ip', 'status', 'department', 'cost', 'bought', 'active', 'notes', 'root_pw', 'vault'].map((key) => ({ key })) }] },
  table: { columns: [{ key: 'vm_name' }, { key: 'ip' }, { key: 'status' }], filters: [], pageSize: 25, sort: { key: 'vm_name', order: 'asc' } },
});
// the same words with other types: number vs text, boolean vs text, date vs number
const bConfig = () => ({
  fields: [
    { key: 'device', label: 'Device', type: 'text', role: 'name' },
    { key: 'address', label: 'Address', type: 'ip', role: 'ip' },
    { key: 'state', label: 'State', type: 'text', role: 'status' },
    { key: 'cost', label: 'Cost (text)', type: 'text' },
    { key: 'active', label: 'Active (text)', type: 'text' },
    { key: 'bought', label: 'Bought (number)', type: 'number' },
    { key: 'only_b', label: 'Only on B', type: 'text' },
  ],
  form: { sections: [{ id: 's1', title: 'All', columns: 1, items: ['device', 'address', 'state', 'cost', 'active', 'bought', 'only_b'].map((key) => ({ key })) }] },
  table: { columns: [{ key: 'device' }, { key: 'state' }], filters: [], pageSize: 25, sort: { key: 'device', order: 'asc' } },
});
const cConfig = () => ({
  fields: [{ key: 'asset', label: 'Asset', type: 'text', role: 'name' }, { key: 'expires', label: 'Expires', type: 'date' }, { key: 'weight', label: 'Weight', type: 'number' }],
  form: { sections: [{ id: 's1', title: 'All', columns: 1, items: ['asset', 'expires', 'weight'].map((key) => ({ key })) }] },
  table: { columns: [{ key: 'asset' }], filters: [], pageSize: 25, sort: { key: 'asset', order: 'asc' } },
});

// name, status, department, cost, bought, active, notes, flags
const A_ROWS = [
  ['srv-01', 'Active', 'IT', 10, '2024-01-15', true, 'alpha'],
  ['srv-02', 'Active', 'IT', 20, '2024-01-31', true, 'beta'],
  ['srv-03', 'Inactive', 'IT', 20, '2024-02-29', false, null],
  ['srv-04', 'Active', 'HR', 5.5, '2024-04-01', true, 'gamma'],
  ['srv-05', 'Active', 'HR', null, '2023-12-31', null, null],
  ['srv-06', 'Under Maintenance', 'HR', 7, null, false, 'delta'],
  ['srv-07', 'Active', null, 100, '2024-07-04', true, null],
  ['srv-08', null, 'Finance', 0, '2025-03-10', false, 'eps'],
  ["=cmd|' /C calc'!A0", 'Active', 'Finance', -3, '2025-03-11', true, '+1+1'],
  ['+SUM(1)', 'Inactive', 'Finance', -4.25, '2025-06-30', true, '@SUM(1)'],
  ['-2+3', 'Active', 'IT', 2.5, '2025-09-01', false, '-5'],
  ['@name', 'Active', 'HR', 2.5, '2025-12-31', true, null],
  ['100%_done', 'Active', 'IT', 1, '2024-05-05', true, null],
  ['x_y', 'Active', 'IT', 1, '2024-05-06', true, null],
  ['xay', 'Active', 'IT', 1, '2024-05-07', true, null],
  ['50x', 'Active', 'IT', 3, '2024-05-08', true, null],
  ['a\\b', 'Active', 'IT', 3, '2024-05-09', true, null],
  ["o'brien", 'Active', 'IT', 3, '2024-05-10', true, null],
  ['$1 value', 'Active', 'IT', 3, '2024-05-11', true, null],
  ['UPPER-case', 'Active', 'it', 4, '2024-05-12', true, null],   // "it" in lower case: text comparisons ignore case
];
const A_DECOM = [['dec-01', 'Active', 'IT', 1000, '2020-01-01', true, null], ['dec-02', 'Inactive', 'HR', 2000, '2020-02-02', false, null], ['dec-03', 'Active', null, 3000, null, null, null]];
const B_ROWS = [['dev-1', 'Active', '15', 'yes', 2024], ['dev-2', 'Active', 'abc', 'no', 5], ['dev-3', 'Retired', '20', 'true', null], ['dev-4', null, null, null, 7]];
const rowObj = (r) => ({ name: r[0], status: r[1], department: r[2], f_cost: r[3], f_bought: r[4], f_active: r[5], f_notes: r[6] });

test('setup: users, roles, three designed pages and their records', async () => {
  assert.ok(SUPER.email && SUPER.password, 'set TEST_EMAIL and TEST_PASSWORD');
  const l = await api('POST', '/auth/login', { body: SUPER }); assert.equal(l.status, 200); S.su = l.json.token;
  const admin = `rbadmin-${run}@example.com`; const viewer = `rbview-${run}@example.com`;
  assert.equal((await api('POST', '/users', { token: S.su, body: { email: admin, password: PW, role: 'admin' } })).status, 201);
  assert.equal((await api('POST', '/users', { token: S.su, body: { email: viewer, password: PW, role: 'viewer' } })).status, 201);
  S.admin = (await api('POST', '/auth/login', { body: { email: admin, password: PW } })).json.token;
  S.viewer = (await api('POST', '/auth/login', { body: { email: viewer, password: PW } })).json.token;
  S.slugA = `rbserv-${run}`; S.slugB = `rbdev-${run}`; S.slugC = `rbass-${run}`; S.slugX = `rbextra-${run}`;
  S.tA = `RB Servers ${run}`; S.tB = `RB Devices ${run}`; S.tC = `RB Assets ${run}`; S.tX = `RB Extra ${run}`;   // the run id keeps a second run on the same database apart
  for (const [slug, title, cfg] of [[S.slugA, S.tA, aConfig()], [S.slugB, S.tB, bConfig()], [S.slugC, S.tC, cConfig()], [S.slugX, S.tX, cConfig()]]) {
    const p = await api('POST', '/pages', { token: S.admin, body: { slug, title, kind: 'records', config: cfg } });
    assert.equal(p.status, 201, p.text); S['page_' + slug] = p.json;
  }
  S.kA = `page:${S.slugA}`; S.kB = `page:${S.slugB}`; S.kC = `page:${S.slugC}`; S.kX = `page:${S.slugX}`;
  // a custom role that holds the Report Builder and page A only, one with everything but the Report Builder
  const lim = await api('POST', '/roles', { token: S.admin, body: { name: `rb_lim_${run}`, pages: ['report-builder', S.kA, 'nessus-status', 'decommissioned', 'vmware'], can_write: false } });
  assert.equal(lim.status, 201, lim.text);
  const norb = await api('POST', '/roles', { token: S.admin, body: { name: `rb_none_${run}`, pages: ['dashboard', S.kA, S.kB, 'vmware', 'migration'], can_write: true } });
  assert.equal(norb.status, 201, norb.text);
  for (const [k, role] of [['lim', `rb_lim_${run}`], ['norb', `rb_none_${run}`]]) {
    const email = `rb${k}-${run}@example.com`;
    assert.equal((await api('POST', '/users', { token: S.admin, body: { email, password: PW, role } })).status, 201);
    S[k] = (await api('POST', '/auth/login', { body: { email, password: PW } })).json.token;
  }
  const me = (t) => api('GET', '/auth/me', { token: t });
  for (const t of [S.su, S.admin, S.viewer, S.lim]) assert.ok((await me(t)).json.pages.includes('report-builder'));
  assert.ok(!(await me(S.norb)).json.pages.includes('report-builder'));

  // page A: 20 current rows with a password in each, 3 decommissioned, 1 deleted
  const mk = async (slug, data) => { const r = await api('POST', `/p/${slug}/records`, { token: S.admin, body: { data } }); assert.equal(r.status, 201, r.text); return r.json.id; };
  A.ids = [];
  for (const r of A_ROWS) A.ids.push(await mk(S.slugA, { vm_name: r[0], ip: uip(), status: r[1], department: r[2], cost: r[3], bought: r[4], active: r[5], notes: r[6], root_pw: `${SENT}-pw`, vault: `${SENT}-vault` }));
  A.decomIds = [];
  for (const r of A_DECOM) {
    const id = await mk(S.slugA, { vm_name: r[0], ip: uip(), status: r[1], department: r[2], cost: r[3], bought: r[4], active: r[5], root_pw: `${SENT}-pw` });
    assert.equal((await api('POST', `/p/${S.slugA}/records/${id}/decommission`, { token: S.admin, body: { reason: `Retired ${run}` } })).status, 200);
    A.decomIds.push(id);
  }
  const delId = await mk(S.slugA, { vm_name: 'del-01', ip: uip(), status: 'Active', department: 'IT', cost: 99999 });
  assert.equal((await api('DELETE', `/p/${S.slugA}/records/${delId}`, { token: S.admin })).status, 200);
  A.delId = delId;
  A.cur = A_ROWS.map(rowObj); A.former = A_DECOM.map(rowObj);
  A.bIds = [];
  for (const r of B_ROWS) A.bIds.push(await mk(S.slugB, { device: r[0], address: uip(), state: r[1], cost: r[2], active: r[3], bought: r[4], only_b: `ob-${r[0]}` }));
  A.b = B_ROWS.map((r) => ({ name: r[0], status: r[1], f_cost: r[2], f_active: r[3], f_bought: r[4] }));
  A.cIds = [];
  for (const [n, e, w] of [['c1', '2024-03-01', 1], ['c2', '2024-03-15', 2], ['c3', '2025-01-01', 3], ['c4', null, null]]) A.cIds.push(await mk(S.slugC, { asset: n, expires: e, weight: w }));
});

test('database tier: the server runs on the throw-away database; planting discovery, security, migration and decommission rows', { skip: SKIP_DB }, async () => {
  const { Client } = require('pg');
  // The login of the database comes from the environment, as for the server; when it is not there the settings of backend/.env are read for the host, port, user and password ONLY
  // (never for the database name: that is TEST_DB_NAME, checked above and below).
  const env = { ...process.env };
  if (!env.DB_PASSWORD) { try { const f = require('path').join(__dirname, '..', '.env'); const cfg = require('dotenv').parse(require('fs').readFileSync(f)); for (const k of ['DB_HOST', 'DB_PORT', 'DB_USER', 'DB_PASSWORD']) if (env[k] === undefined && cfg[k] !== undefined) env[k] = cfg[k]; } catch { /* no .env: the defaults below */ } }
  const client = new Client({ host: env.DB_HOST || 'localhost', port: parseInt(env.DB_PORT, 10) || 5432, user: env.DB_USER || 'postgres', password: env.DB_PASSWORD || '', database: DBN });
  await client.connect();   // a failure stops here, and `pg` stays null: the tests that need it are then reported as failed at once instead of waiting for a connection that never comes
  pg = client;
  // the server and this test must see the same database: a page designed through the API has to be here
  const probe = await q1('SELECT count(*)::int AS n FROM inventory_records r JOIN inventory_pages p ON p.id = r.page_id WHERE p.slug = $1', [S.slugA]);
  assert.equal(probe.n, A_ROWS.length + A_DECOM.length + 1, 'the server is not running on TEST_DB_NAME: refusing to plant anything');
  assert.equal((await q1('SELECT current_database() AS d')).d, DBN);
  const ago = (min) => new Date(Date.now() - min * 60000);
  // an earlier run on the same database: its rows would be counted too
  await Q("DELETE FROM vmware_servers WHERE name LIKE 'rb-%'"); await Q("DELETE FROM proxmox_servers WHERE name LIKE 'rb-%'"); await Q("DELETE FROM hyperv_servers WHERE name LIKE 'rb-%'");
  await Q("DELETE FROM tenable_imports WHERE filename LIKE 'rb-%'"); await Q("DELETE FROM migration_projects WHERE name LIKE 'RB Proj%'");   // (the decommission log is append-only; the row planted below carries the id of the run)

  // --- VMware: current = seen in the last run (4), former = not seen (2)
  const vsrv = async (name, last) => (await q1('INSERT INTO vmware_servers (name, host, username, password_encrypted, last_discovery_at) VALUES ($1,$2,$3,$4,$5) RETURNING id', [name, `${SENT}-vhost`, `${SENT}-vuser`, `${SENT}-vpw`, last])).id;
  const v1 = await vsrv('rb-vc-a', ago(5)); const v2 = await vsrv('rb-vc-never', null);
  const vvm = async (sid, moid, name, power, host, seenAgo, extra = {}) => (await q1(`INSERT INTO vmware_vms (server_id, moid, name, power_state, ip_address, mac_addresses, guest_os, cpu_count, memory_mb, host_name, cluster, datacenter, folder, tools_status, snapshot_count, last_seen, guest_hostname, disk_gb, ip_source)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'DC1','/f','toolsOk',$12,$13,$14,100.5,$15) RETURNING id`,
    [sid, moid, name, power, extra.ip === undefined ? '10.0.0.1' : extra.ip, extra.macs || ['AA:BB:CC:DD:EE:01', 'AA:BB:CC:DD:EE:02'], extra.os || 'Windows Server 2019', extra.cpu || 4, 8192, host, extra.cluster || 'C1', extra.snaps || 0, ago(seenAgo), extra.gh || null, extra.ipsrc || null])).id;
  A.vm1 = await vvm(v1, 'm1', 'web01', 'POWERED_ON', 'esx1', 0, { snaps: 1, gh: 'web01.lab', cpu: 2 });
  await vvm(v1, 'm2', 'db01', 'POWERED_OFF', 'esx1', 0, { ip: null, ipsrc: 'mac_mapping', cpu: 8 }); await vvm(v1, 'm3', 'gone01', 'SUSPENDED', 'esx2', 60, { macs: [], cluster: 'C2' });
  await vvm(v1, 'm4', 'weird', 'WEIRD_STATE', null, 0, { cluster: 'C2' }); await vvm(v2, 'n1', 'never-seen', 'POWERED_ON', 'esx9', 600); await vvm(v2, 'n2', 'fresh', 'POWERED_ON', 'esx9', 0, { os: 'Ubuntu 22.04' });
  await Q("INSERT INTO vmware_snapshots (vm_id, name, description, created_at, size_mb) VALUES ($1,'snap1','before patch', now() - interval '10 days 3 hours', 2048), ($1,'snap-null',NULL,NULL,NULL)", [A.vm1]);
  await Q("INSERT INTO vmware_hosts (server_id, moid, name, cluster, datacenter, state, last_seen) VALUES ($1,'h1','esx1','C1','DC1','CONNECTED', now()), ($1,'h2','esx2','C1','DC1','DISCONNECTED', now() - interval '2 hours'), ($1,'h3','esx3-nostats','C1','DC1','CONNECTED', now())", [v1]);
  await Q("INSERT INTO vmware_host_stats (server_id, moid, cpu_mhz_total, cpu_mhz_used, mem_mb_total, mem_mb_used, datastores, ips, model, vendor, uptime_s) VALUES ($1,'h1',20000,5000,65536,32768,'[]','{10.1.1.1,10.1.1.2}','PowerEdge R430','Dell',864000), ($1,'h2',0,0,0,0,'[]','{}',NULL,NULL,NULL)", [v1]);
  A.vmware = { current: 4, former: 2, all: 6, hostsCurrent: 2, hostsFormer: 1, hostsAll: 3 };

  // --- Proxmox: current = seen and not a template (3), former = not seen (1); a seen template is in neither
  const psrv = (await q1("INSERT INTO proxmox_servers (name, host, port, token_id, token_secret_encrypted, username, realm, password_encrypted, last_discovery_at) VALUES ('rb-pve-a',$1,8006,$2,$3,$4,'pam',$5, now() - interval '5 minutes') RETURNING id", [`${SENT}-phost`, `${SENT}-tokid`, `${SENT}-toksecret`, `${SENT}-puser`, `${SENT}-ppw`])).id;
  const pvm = async (vmid, type, name, status, node, remote, tmpl, seenAgo) => (await q1(`INSERT INTO proxmox_vms (server_id, vmid, type, name, node, status, ip_address, mac_addresses, os_type, cpu_count, memory_mb, disk_gb, tags, is_template, snapshot_count, last_seen, remote, guest_hostname)
    VALUES ($1,$2,$3,$4,$5,$6,'10.0.1.1','{aa:bb:cc:dd:ee:ff}','l26',2,2048,32.5,'t1;t2',$7,1,$8,$9,'gh') RETURNING id`, [psrv, vmid, type, name, node, status, tmpl, ago(seenAgo), remote])).id;
  const pv1 = await pvm(100, 'qemu', 'px-web', 'running', 'pve1', '', false, 0); await pvm(101, 'lxc', 'px-ct', 'stopped', 'pve1', '', false, 0); await pvm(102, 'qemu', 'tmpl', 'stopped', 'pve1', '', true, 0);
  await pvm(103, 'qemu', 'px-old', 'paused', 'pve2', 'remote1', false, 90); await pvm(104, 'qemu', 'px-weird', 'weird', null, '', false, 0);
  await Q("INSERT INTO proxmox_snapshots (vm_id, name, description, created_at) VALUES ($1,'ps1','d', now() - interval '3 days')", [pv1]);
  await Q("INSERT INTO proxmox_nodes (server_id, remote, node, status, cpu_model, cpu_cores, cpu_used, mem_mb_total, mem_mb_used, storages, uptime_s) VALUES ($1,'','pve1','online','Xeon E5',16,4.5,65536,1000,'[]',172800), ($1,'remote1','pve2','online',NULL,0,0,0,0,'[]',NULL)", [psrv]);
  A.proxmox = { current: 3, former: 1, all: 5 };

  // --- Hyper-V
  const hsrv = async (name) => (await q1("INSERT INTO hyperv_servers (name, host, username, password_encrypted, last_discovery_at, last_via, last_error) VALUES ($1,$2,$3,$4, now() - interval '5 minutes','SSH 22',$5) RETURNING id", [name, `${SENT}-hhost`, `${SENT}-huser`, `${SENT}-hpw`, `${SENT}-err`])).id;
  const h1 = await hsrv('rb-hv-a'); const h2 = await hsrv('rb-hv-noinfo');
  await Q("INSERT INTO hyperv_host_info (server_id, host_name, manufacturer, model, cpu_pct, mem_mb_total, mem_mb_used, disk_gb_total, disk_gb_used, uptime_s) VALUES ($1,'HVHOST1','Dell Inc.','R740',12.5,65536,16384,1000,250,345600)", [h1]);
  const hvm = async (sid, guid, name, state, seenAgo) => (await q1("INSERT INTO hyperv_vms (server_id, vm_guid, name, state, ip_address, mac_addresses, guest_os, cpu_count, memory_mb, disk_gb, generation, snapshot_count, last_seen, guest_hostname) VALUES ($1,$2,$3,$4,'10.0.2.1','{00:15:5D:01:02:03}','Windows',2,4096,60.0,2,1,$5,'hvgh') RETURNING id", [sid, guid, name, state, ago(seenAgo)])).id;
  const hv1 = await hvm(h1, 'g1', 'hv-vm1', 'Running', 0); await hvm(h1, 'g2', 'hv-vm2', 'Off', 0); await hvm(h1, 'g3', 'hv-vm3', 'Saved', 0); await hvm(h1, 'g4', 'hv-old', 'Paused', 60); await hvm(h2, 'g5', 'hv-noinfo-vm', 'Running', 0);
  await Q("INSERT INTO hyperv_snapshots (vm_id, name, description, created_at) VALUES ($1,'cp1','d', now() - interval '1 day')", [hv1]);
  A.hyperv = { current: 4, former: 1, all: 5 };

  // --- Tenable (only the current import counts), migration (a negative "days left"), decommission log of a deleted page
  await Q('UPDATE tenable_imports SET is_current = FALSE');
  const imp1 = (await q1("INSERT INTO tenable_imports (filename, row_count, imported_by, is_current) VALUES ('rb-old.xlsx',1,$1,FALSE) RETURNING id", [`${SENT}-who@x`])).id;
  const imp2 = (await q1("INSERT INTO tenable_imports (filename, row_count, imported_by, is_current) VALUES ('rb-new.xlsx',2,$1,TRUE) RETURNING id", [`${SENT}-who@x`])).id;
  await Q("INSERT INTO tenable_assets (import_id, hostname, ip_address, mac_address, os, critical, high, medium, low, last_seen, raw) VALUES ($1,'old-host','1.1.1.1','m','os',9,9,9,9,now(),$3), ($2,'t-host1','10.9.9.1','aa','Windows',1,2,3,4,now(),$3), ($2,'t-host2',NULL,NULL,NULL,0,0,0,0,NULL,$3)", [imp1, imp2, JSON.stringify({ x: `${SENT}-raw` })]);
  const proj = (await q1("INSERT INTO migration_projects (name, description, tabs) VALUES ($1,'d',$2) RETURNING id", [`RB Proj ${run}`, JSON.stringify([{ key: 'bomgar', label: 'Bomgar VMs' }])])).id;
  A.proj = proj;
  await Q("INSERT INTO migration_vms (project_id, tab_key, vm_name, ip_address, os, cluster, datacenter, esxi_host, power_state, migration_status, notes, custom) VALUES ($1,'bomgar','mv1','10.5.5.5','Win','C','D','esx1','Powered On','Pending',$2,$3), ($1,'gone-tab','mv2',NULL,NULL,NULL,NULL,NULL,NULL,'Done',NULL,'{}')", [proj, `${SENT}-note`, JSON.stringify({ k: `${SENT}-custom` })]);
  await Q("INSERT INTO migration_hosts (project_id, host_name, datacenter, cluster, vcenter, idrac_ip, idrac_username, idrac_password_encrypted, license_expiry, notes, custom) VALUES ($1,'mh1','D','C','vc',$2::text,$2::text,$2::text, CURRENT_DATE - 5, $2::text, $3), ($1,'mh2',NULL,NULL,NULL,NULL,NULL,NULL,CURRENT_DATE + 30,NULL,'{}')", [proj, `${SENT}-idrac`, JSON.stringify({ k: `${SENT}-custom` })]);
  A.orphanSrc = `rb-deleted-page-${run}`;
  await Q("INSERT INTO decommission_log (source, asset_id, asset_name, asset_snapshot, asset_tag, ip_address, reason, decommissioned_by_email) VALUES ($2,3,'orphan',$1,NULL,NULL,'page was deleted','ops@x.local')", [JSON.stringify({ secret: `${SENT}-snapshot` }), A.orphanSrc]);

  // --- Nessus / ManageEngine agent rows: pages A, B and X; a deleted record, a decommissioned record, an orphan, an ESXi host, Photon and an appliance
  const rec = async (slug, name, os) => (await q1("INSERT INTO inventory_records (page_id, data, vm_name, os_type, server_status) SELECT id, '{}', $2, $3, 'Active' FROM inventory_pages WHERE slug = $1 RETURNING id", [slug, name, os])).id;
  const esx = await rec(S.slugX, 'rb-esx-host', 'VMware ESXi'); const photon = await rec(S.slugX, 'rb-photon', 'VMware Photon OS'); const appl = await rec(S.slugX, 'rb-vcsa', 'Linux Virtual Appliance');
  for (const [i, id] of A.ids.slice(0, 4).entries()) await Q("INSERT INTO nessus_status (source, asset_id, installed, version, last_checked_at, check_error, notes) VALUES ($1,$2,$3,$4,$5,$6,$7)", [S.slugA, id, i === 0, i === 0 ? '10.1' : null, i === 3 ? null : new Date(), i === 2 ? 'SSH failed' : null, `${SENT}-note`]);
  await Q("INSERT INTO nessus_status (source, asset_id, installed, last_checked_at) VALUES ($1,$2,TRUE,now()), ($1,$3,TRUE,now()), ($4,$5,TRUE,now()), ($6,$7,TRUE,now()), ($6,$8,FALSE,now()), ($9,99999,TRUE,now())",
    [S.slugA, A.decomIds[0], A.delId, S.slugB, A.bIds[0], S.slugX, photon, appl, `rb-ghost-${run}`]);
  await Q('INSERT INTO nessus_status (source, asset_id, installed, last_checked_at) VALUES ($1,$2,TRUE,now())', [S.slugX, esx]);
  await Q("INSERT INTO me_agent_status (source, asset_id, installed, last_checked_at) VALUES ($1,$2,TRUE,now()), ($3,$4,FALSE,now())", [S.slugA, A.ids[0], S.slugB, A.bIds[0]]);
  // current = the record is not decommissioned and not deleted: A 4, B 1, X 3 (the ESXi host, Photon, the appliance); former = the decommissioned record of A
  A.nessus = { cur: 8, former: 1, curA: 4, curB: 1 };
  await Q('DROP TABLE IF EXISTS rb_canary'); await Q('CREATE TABLE rb_canary AS SELECT 1 AS id');
});

// ------------------------------------------------------------------------------------------------ describe / available
test('describe: the source list per role; every source is gated by its own page', async () => {
  const su = (await RB(S.su, 'describe', { sources: [] })).json;
  assert.deepEqual(Object.keys(su).sort(), ['available', 'defaultColumns', 'fields', 'hasScope', 'sources']);
  assert.deepEqual(su.fields, []); assert.deepEqual(su.defaultColumns, []);
  const builtin = ['vmware-vms', 'vmware-hosts', 'vmware-snapshots', 'proxmox-vms', 'proxmox-nodes', 'proxmox-snapshots', 'hyperv-vms', 'hyperv-hosts', 'hyperv-snapshots', 'tenable-assets', 'nessus-status', 'me-agent-status', 'migration-vms', 'migration-hosts', 'decommissioned'];
  assert.deepEqual(keysOf(su).filter((k) => !k.startsWith('page:')), builtin, 'built-in sources in registry order');
  for (const k of [S.kA, S.kB, S.kC]) assert.ok(keysOf(su).includes(k), `${k} is a source`);
  const group = (k) => su.available.find((a) => a.key === k).group;
  assert.equal(group(S.kA), 'Inventory pages'); assert.equal(group('vmware-vms'), 'Discovery'); assert.equal(group('nessus-status'), 'Security & software');
  assert.ok(su.available.every((a) => a.key && a.label && a.group && typeof a.description === 'string' && typeof a.hasScope === 'boolean'));
  assert.equal(su.available.find((a) => a.key === S.kA).label, S.tA); assert.equal(su.available.find((a) => a.key === S.kA).hasScope, true);
  assert.equal(su.available.find((a) => a.key === 'tenable-assets').hasScope, false);
  const lastBuiltin = su.available.map((a) => a.group).lastIndexOf('Lifecycle'); const firstDyn = su.available.findIndex((a) => a.group === 'Inventory pages');
  assert.ok(lastBuiltin < firstDyn, 'the designed pages come after the built-in groups');
  // a viewer: the pages of a viewer (read-only), designed pages included, no agent status pages
  const v = keysOf((await RB(S.viewer, 'describe', { sources: [] })).json);
  for (const k of ['vmware-vms', 'proxmox-nodes', 'hyperv-snapshots', 'tenable-assets', 'migration-hosts', 'decommissioned', S.kA, S.kB, S.kC]) assert.ok(v.includes(k), `viewer sees ${k}`);
  for (const k of ['nessus-status', 'me-agent-status']) assert.ok(!v.includes(k), `viewer does not see ${k}`);
  // a custom role: only the pages it was given
  const lim = keysOf((await RB(S.lim, 'describe', { sources: [] })).json).sort();
  assert.deepEqual(lim, ['decommissioned', 'nessus-status', S.kA, 'vmware-hosts', 'vmware-snapshots', 'vmware-vms'].sort());
  // no Report Builder page: nothing, on every endpoint
  for (const ep of ['describe', 'run', 'values', 'export']) assert.equal((await RB(S.norb, ep, { sources: [S.kA] })).status, 403, ep);
  for (const ep of ['describe', 'run', 'values', 'export']) assert.equal((await api('POST', `/report-builder/${ep}`, { body: { sources: [] } })).status, 401, `${ep} without a token`);
  assert.equal((await api('GET', '/report-builder/describe', { token: S.su })).status, 404, 'POST only');
  // the fields of one designed page, from the page's own definition
  const d = (await RB(S.su, 'describe', { sources: [S.kA] })).json;
  const f = Object.fromEntries(d.fields.map((x) => [x.key, x]));
  assert.deepEqual(d.sources, [{ key: S.kA, label: S.tA }]);
  assert.deepEqual(Object.keys(f), ['name', 'ip', 'status', 'department', 'f_cost', 'f_bought', 'f_active', 'f_notes', 'f_me_agent_status', 'created_at', 'updated_at', 'record_state', '_source']);   // f_me_agent_status: the read-only ManageEngine Agent field every records page carries
  assert.equal(f.name.label, 'Machine Name'); assert.equal(f.f_cost.type, 'number'); assert.equal(f.f_bought.type, 'date'); assert.equal(f.f_active.type, 'boolean'); assert.equal(f.created_at.type, 'datetime');
  assert.ok(f.f_cost.aggregatable && f.f_bought.aggregatable && !f.name.aggregatable && f.created_at.aggregatable && !f.f_active.aggregatable);
  assert.ok(Object.values(f).every((x) => x.groupable === true && Array.isArray(x.inSources) && x.partial === false));
  assert.deepEqual(d.defaultColumns, ['name', 'ip', 'status', 'department', 'f_cost', 'f_bought']); assert.equal(d.hasScope, true);
  // several sources: one merged list, "Source" column first by default, partial fields flagged
  const m = (await RB(S.su, 'describe', { sources: [S.kA, S.kB] })).json; const mf = Object.fromEntries(m.fields.map((x) => [x.key, x]));
  assert.equal(m.defaultColumns[0], '_source'); assert.equal(mf.department.partial, true); assert.deepEqual(mf.department.inSources, [S.kA]); assert.equal(mf.f_only_b.partial, true); assert.equal(mf.name.partial, false);
  assert.equal(mf.f_cost.type, 'text', 'number + text = text'); assert.equal(mf.f_active.type, 'text', 'boolean + text = text'); assert.equal(mf.f_bought.type, 'text', 'date + number = text');
  assert.equal(mf.created_at.type, 'datetime'); assert.equal(mf._source.type, 'text');
  assert.equal(mf.f_cost.aggregatable, false);
});

test('a page designed in the Page Designer is a source at once, and is gone when deleted', async () => {
  const slug = `rbtmp-${run}`; const key = `page:${slug}`;
  const before = keysOf((await RB(S.su, 'describe', { sources: [] })).json);
  assert.ok(!before.includes(key));
  const cfg = { fields: [{ key: 'vm_name', label: 'Thing', type: 'text', role: 'name' }], form: { sections: [{ id: 's', title: 'a', columns: 1, items: [{ key: 'vm_name' }] }] }, table: { columns: [{ key: 'vm_name' }], filters: [], pageSize: 25 } };
  const p = await api('POST', '/pages', { token: S.admin, body: { slug, title: `RB Temp ${run}`, kind: 'records', config: cfg } }); assert.equal(p.status, 201, p.text);
  assert.ok(keysOf((await RB(S.su, 'describe', { sources: [] })).json).includes(key), 'appears at once (superadmin)');
  assert.ok(keysOf((await RB(S.viewer, 'describe', { sources: [] })).json).includes(key), 'appears at once (viewer: designed pages are open to the role)');
  assert.ok(!keysOf((await RB(S.lim, 'describe', { sources: [] })).json).includes(key), 'not for a custom role that was not given the page');
  assert.equal((await RB(S.lim, 'run', { sources: [key] })).status, 403);
  assert.equal((await api('POST', `/p/${slug}/records`, { token: S.admin, body: { data: { vm_name: 'one' } } })).status, 201);
  assert.equal((await okRun(S.viewer, { sources: [key] })).total, 1);
  // a field added later shows up in the next describe
  const cfg2 = JSON.parse(JSON.stringify(cfg)); cfg2.fields.push({ key: 'colour', label: 'Colour', type: 'text' }); cfg2.form.sections[0].items.push({ key: 'colour' });
  assert.equal((await api('PUT', `/pages/${p.json.id}`, { token: S.admin, body: { config: cfg2 } })).status, 200);
  assert.ok((await RB(S.su, 'describe', { sources: [key] })).json.fields.some((f) => f.key === 'f_colour' && f.label === 'Colour'));
  // a view page is not a source
  const vw = await api('POST', '/pages', { token: S.admin, body: { slug: `rbview-${run}`, title: 'RB View', kind: 'view', config: { sources: [S.slugA], columns: [{ id: 'name', label: 'Name', keys: ['vm_name'] }] } } });
  assert.equal(vw.status, 201, vw.text);
  assert.ok(!keysOf((await RB(S.su, 'describe', { sources: [] })).json).some((k) => k === `page:rbview-${run}`));
  assert.equal((await api('DELETE', `/pages/${vw.json.id}?confirm=rbview-${run}`, { token: S.admin })).status, 200);
  assert.equal((await api('DELETE', `/pages/${p.json.id}?confirm=${slug}`, { token: S.admin })).status, 200);
  assert.ok(!keysOf((await RB(S.su, 'describe', { sources: [] })).json).includes(key), 'gone after deletion');
  const gone = await RB(S.su, 'run', { sources: [key] }); assert.equal(gone.status, 400, 'a deleted page is an unknown source, not a server error'); assert.match(gone.json.error, /Unknown data source/);
});

test('sources: unknown 400, forbidden 403, at most 20, a key twice', async () => {
  for (const ep of ['describe', 'run', 'values', 'export']) {
    const b = { sources: ['no-such-source'], field: 'name' };
    assert.equal((await RB(S.su, ep, b)).status, 400, `${ep} unknown`);
    assert.equal((await RB(S.lim, ep, { sources: [S.kB], field: 'name' })).status, 403, `${ep} forbidden page source`);
    assert.equal((await RB(S.lim, ep, { sources: ['tenable-assets'], field: 'hostname' })).status, 403, `${ep} forbidden built-in`);
    assert.equal((await RB(S.lim, ep, { sources: [S.kA, 'proxmox-vms'], field: 'name' })).status, 403, `${ep}: one forbidden among allowed`);
  }
  const f = await RB(S.lim, 'run', { sources: [S.kB] }); assert.equal(f.status, 403); assert.ok(!/SELECT|FROM /i.test(f.text));
  const twenty = Array.from({ length: 20 }, (_, i) => (i % 2 ? S.kA : 'vmware-vms')); const dd = await RB(S.su, 'describe', { sources: twenty }); assert.equal(dd.status, 200, 'a key listed twice counts once'); assert.deepEqual(dd.json.sources.map((x) => x.key), ['vmware-vms', S.kA]);
  assert.equal((await RB(S.su, 'describe', { sources: [...twenty, 'proxmox-vms'] })).status, 400, '21 entries are too many even when most are the same');
  const builtinKeys = (await RB(S.su, 'describe', { sources: [] })).json.available.map((a) => a.key).filter((k) => !k.startsWith('page:'));
  const all = [...builtinKeys, S.kA, S.kB, S.kC, S.kX].slice(0, 20);
  assert.equal(all.length, 19, 'sanity: 15 built-in sources + 4 designed pages');
  assert.equal((await RB(S.su, 'describe', { sources: all })).status, 200, 'all of them (<= 20) at once');
  const many = [...all, 'page:nothing-here', 'page:nothing-two'];
  assert.equal((await RB(S.su, 'describe', { sources: many.slice(0, 21) })).status, 400, '21 sources');
  assert.match((await RB(S.su, 'describe', { sources: many.slice(0, 21) })).json.error, /at most 20/);
  assert.equal((await RB(S.su, 'describe', { sources: many.slice(0, 20) })).status, 400, '20 sources, the 20th does not exist: unknown, not a limit error');
  for (const bad of ['vmware-vms', 5, { a: 1 }, true]) assert.equal((await RB(S.su, 'describe', { sources: bad })).status, 400, `sources = ${JSON.stringify(bad)}`);
  for (const bad of [[1], [null], [{}], [['vmware-vms']], [''], ['x'.repeat(5000)], ['a\u0000b'], ['vmware-vms\n']]) assert.equal((await RB(S.su, 'run', { sources: bad })).status, 400, `sources = ${JSON.stringify(bad).slice(0, 40)}`);
  assert.equal((await RB(S.su, 'run', { sources: [] })).status, 400, 'run needs a source');
  assert.equal((await RB(S.su, 'describe', {})).status, 200); assert.equal((await api('POST', '/report-builder/describe', { token: S.su })).status, 200, 'no body at all');
  for (const raw of ['[]', '"x"', '5', 'null', 'true']) { const r = await api('POST', '/report-builder/run', { token: S.su, raw }); assert.equal(r.status, 400, `${raw} -> ${r.status}`); }
  assert.equal((await api('POST', '/report-builder/run', { token: S.su, raw: '{"sources":' })).status, 400, 'broken JSON is a 400');
});

// ------------------------------------------------------------------------------------------------ secrets
test('a password field is nowhere: not listed, not selectable, filterable, groupable, sortable or exportable', async () => {
  const d = (await RB(S.su, 'describe', { sources: [S.kA, S.kB, S.kC] })).json;
  assert.ok(!d.fields.some((f) => /root_pw|vault|suggest|password/i.test(f.key) || /password|suggested|vault/i.test(f.label)), 'no field for the password or the suggested-hostname field');
  for (const k of ['root_pw', 'f_root_pw', 'vault', 'f_vault', 'suggest', 'f_suggest', 'secrets', 'data', 'password']) {
    for (const body of [
      { sources: [S.kA], table: { columns: [k] } }, { sources: [S.kA], table: { columns: ['name'], sort: { field: k } } }, { sources: [S.kA], filters: [{ field: k, op: 'contains', value: SENT }] },
      { sources: [S.kA], viz: 'bar', chart: { groupBy: k } }, { sources: [S.kA], viz: 'bar', chart: { groupBy: 'name', series: k } }, { sources: [S.kA], viz: 'bar', chart: { groupBy: 'name', metric: { agg: 'count_distinct', field: k } } },
      { sources: [S.kA], viz: 'pivot', pivot: { rows: [k] } }, { sources: [S.kA], viz: 'pivot', pivot: { rows: ['name'], columns: k } },
    ]) {
      assert.equal((await RB(S.su, 'run', body)).status, 400, `${k}: ${JSON.stringify(body).slice(0, 120)}`);
    }
    assert.equal((await RB(S.su, 'values', { sources: [S.kA], field: k })).status, 400, `values ${k}`);
    assert.equal((await RB(S.su, 'export', { sources: [S.kA], table: { columns: [k] } })).status, 400, `export ${k}`);
  }
  // every column of every page, in the table and in both exports: the planted password never comes out
  const cols = (await RB(S.su, 'describe', { sources: [S.kA] })).json.fields.map((f) => f.key);
  for (const scope of ['current', 'former', 'all']) {
    const r = await RB(S.su, 'run', { sources: [S.kA, S.kB, S.kC], scope, table: { columns: (await RB(S.su, 'describe', { sources: [S.kA, S.kB, S.kC] })).json.fields.map((f) => f.key), pageSize: 500 } });
    assert.equal(r.status, 200); assert.ok(!r.text.includes(SENT), `scope ${scope}: no secret in the table`);
  }
  for (const format of ['csv', 'xlsx']) {
    const r = await RB(S.su, 'export', { sources: [S.kA], scope: 'all', format, table: { columns: cols } });
    assert.equal(r.status, 200); const text = format === 'csv' ? r.text : JSON.stringify((await readXlsx(r.buf)).rows);
    assert.ok(!text.includes(SENT), `${format}: no secret in the file`);
  }
  assert.ok(!(await api('POST', '/report-builder/describe', { token: S.su, body: { sources: [S.kA] } })).text.includes(SENT));
});

// ------------------------------------------------------------------------------------------------ injection
test('injection and malformed specs: every position gives 400 or is harmless', async () => {
  const before = (await okRun(S.su, { sources: [S.kA], scope: 'all' })).total;
  const base = { sources: [S.kA], viz: 'table', table: { columns: ['name'] } };
  const SQLI = ["name'; DROP TABLE inventory_records;--", 'name" OR 1=1 --', "name) UNION SELECT password_hash FROM users --", '1; SELECT pg_sleep(30)', '$1', '${x}', '../../etc/passwd', '__proto__', 'constructor', 'prototype', 'toString', 'hasOwnProperty', 'name\u0000', 'NAME', ' name', 'name '];
  const cases = [];
  for (const s of SQLI) {
    cases.push([{ ...base, sources: [`page:${s}`] }], [{ ...base, sources: [s] }]);
    cases.push([{ ...base, table: { columns: [s] } }], [{ ...base, table: { columns: ['name'], sort: { field: s } } }]);
    cases.push([{ ...base, filters: [{ field: s, op: 'eq', value: 'x' }] }]);
    cases.push([{ sources: [S.kA], viz: 'bar', chart: { groupBy: s } }], [{ sources: [S.kA], viz: 'bar', chart: { groupBy: 'name', series: s } }], [{ sources: [S.kA], viz: 'bar', chart: { groupBy: 'name', metric: { agg: 'max', field: s } } }]);
    cases.push([{ sources: [S.kA], viz: 'pivot', pivot: { rows: [s] } }], [{ sources: [S.kA], viz: 'pivot', pivot: { rows: ['name'], columns: s } }]);
    cases.push([{ ...base, filters: [{ field: 'name', op: s, value: 'x' }] }], [{ ...base, filters: [{ field: 'f_cost', op: s, value: 1 }] }]);
    cases.push([{ sources: [S.kA], viz: 'bar', chart: { groupBy: 'f_bought', bucket: s } }], [{ sources: [S.kA], viz: 'bar', chart: { groupBy: 'name', metric: { agg: s } } }]);
    cases.push([{ sources: [S.kA], viz: 'bar', chart: { groupBy: 'name', sort: s } }], [{ ...base, table: { columns: ['name'], sort: { field: 'name', order: s } } }]);
    cases.push([{ ...base, scope: s }], [{ ...base, viz: s }]);
    cases.push([{ ...base, filters: [{ field: 'f_cost', op: 'eq', value: s }] }], [{ ...base, filters: [{ field: 'f_bought', op: 'on', value: s }] }], [{ ...base, filters: [{ field: 'f_bought', op: 'last_days', value: s }] }]);
  }
  let n400 = 0; const odd = [];
  for (const [b] of cases) { const r = await RB(S.su, 'run', b); if (r.status === 400) n400++; else odd.push([r.status, JSON.stringify(b).slice(0, 160)]); }
  assert.deepEqual(odd, [], 'every one of these must be refused with 400');
  assert.ok(n400 >= 150, `${n400} injection attempts refused`);
  // a text VALUE may be anything: it matches literally (nothing), and nothing happens
  const VALUES = ["x' OR '1'='1", "'; DROP TABLE users; --", '%', '_', '\\', '$1', '$1::text', '${1}', 'a'.repeat(1000), '\n', "\\'", '%%', '\\%', 'é€\u{1F600}', "name' --"];
  for (const v of VALUES) for (const op of ['eq', 'contains', 'starts_with', 'neq', 'not_contains']) {
    const r = await RB(S.su, 'run', { ...base, filters: [{ field: 'f_notes', op, value: v }] });
    assert.equal(r.status, 200, `${op} ${JSON.stringify(v).slice(0, 30)} -> ${r.status} ${r.text.slice(0, 100)}`);
    const want = A.cur.filter((x) => { const t = (x.f_notes || '').toLowerCase(); const w = v.toLowerCase(); return op === 'eq' ? t === w && x.f_notes !== null : op === 'contains' ? x.f_notes !== null && t.includes(w) : op === 'starts_with' ? x.f_notes !== null && t.startsWith(w) : op === 'neq' ? t !== w || x.f_notes === null : x.f_notes === null || !t.includes(w); }).length;
    assert.equal(r.json.total, want, `${op} ${JSON.stringify(v).slice(0, 30)}`);
  }
  assert.equal((await RB(S.su, 'run', { ...base, filters: [{ field: 'name', op: 'in', value: ["x') OR 1=1 --", 'srv-01'] }] })).json.total, 1);
  assert.equal((await RB(S.su, 'run', { ...base, filters: [{ field: 'name', op: 'eq', value: 'a'.repeat(1001) }] })).status, 400, 'a value over 1000 characters');
  assert.equal((await RB(S.su, 'run', { ...base, filters: [{ field: 'name', op: 'eq', value: 'a\u0000b' }] })).status, 400, 'NUL');
  for (const v of [null, 5, true, {}, [], ['a']]) assert.equal((await RB(S.su, 'run', { ...base, filters: [{ field: 'name', op: 'eq', value: v }] })).status, 400, `eq ${JSON.stringify(v)}`);
  // shapes that are not what the API wants
  const shapes = [
    { sources: [S.kA], filters: 'x' }, { sources: [S.kA], filters: [1] }, { sources: [S.kA], filters: [null] }, { sources: [S.kA], filters: [[]] }, { sources: [S.kA], table: 'x' }, { sources: [S.kA], table: { columns: 'name' } },
    { sources: [S.kA], table: { columns: [1] } }, { sources: [S.kA], table: { columns: [['name']] } }, { sources: [S.kA], table: { sort: 'name' } }, { sources: [S.kA], table: { page: 0 } }, { sources: [S.kA], table: { page: -1 } },
    { sources: [S.kA], table: { page: 1.5 } }, { sources: [S.kA], table: { page: 'x' } }, { sources: [S.kA], table: { page: 1e12 } }, { sources: [S.kA], table: { pageSize: 0 } }, { sources: [S.kA], table: { pageSize: 501 } }, { sources: [S.kA], table: { pageSize: '10; DROP' } },
    { sources: [S.kA], viz: 'bar' }, { sources: [S.kA], viz: 'bar', chart: 'x' }, { sources: [S.kA], viz: 'bar', chart: {} }, { sources: [S.kA], viz: 'bar', chart: { groupBy: 5 } }, { sources: [S.kA], viz: 'bar', chart: { groupBy: 'name', limit: 0 } },
    { sources: [S.kA], viz: 'bar', chart: { groupBy: 'name', limit: 501 } }, { sources: [S.kA], viz: 'bar', chart: { groupBy: 'name', limit: -1 } }, { sources: [S.kA], viz: 'bar', chart: { groupBy: 'name', limit: 1.5 } }, { sources: [S.kA], viz: 'bar', chart: { groupBy: 'name', limit: '5; DROP' } },
    { sources: [S.kA], viz: 'bar', chart: { groupBy: 'name', metric: 'count' } }, { sources: [S.kA], viz: 'bar', chart: { groupBy: 'name', metric: { agg: 'sum' } } }, { sources: [S.kA], viz: 'bar', chart: { groupBy: 'name', metric: { agg: 'sum', field: 'name' } } },
    { sources: [S.kA], viz: 'bar', chart: { groupBy: 'name', metric: { agg: 'avg', field: 'f_bought' } } }, { sources: [S.kA], viz: 'bar', chart: { groupBy: 'name', metric: { agg: 'min', field: 'f_active' } } },
    { sources: [S.kA], viz: 'bar', chart: { groupBy: 'name', metric: { agg: 'SUM', field: 'f_cost' } } }, { sources: [S.kA], viz: 'bar', chart: { groupBy: 'f_bought', bucket: 'hour' } }, { sources: [S.kA], viz: 'bar', chart: { groupBy: 'f_bought', bucket: 'MONTH' } },
    { sources: [S.kA], viz: 'pivot' }, { sources: [S.kA], viz: 'pivot', pivot: { rows: [] } }, { sources: [S.kA], viz: 'pivot', pivot: { rows: ['name', 'status', 'department'] } }, { sources: [S.kA], viz: 'pivot', pivot: { rows: ['name', 'name'] } },
    { sources: [S.kA], viz: 'pivot', pivot: { rows: 'name' } }, { sources: [S.kA], viz: 'pivot', pivot: { rows: ['name'], columns: ['status', 'department'] } }, { sources: [S.kA], viz: 'pivot', pivot: { rows: ['name'], metric: { agg: 'median', field: 'f_cost' } } },
    { sources: [S.kA], filters: Array.from({ length: 21 }, () => ({ field: 'name', op: 'not_empty' })) }, { sources: [S.kA], filters: [{ field: 'name', op: 'in', value: 'x' }] }, { sources: [S.kA], filters: [{ field: 'name', op: 'in', value: [] }] },
    { sources: [S.kA], filters: [{ field: 'name', op: 'in', value: Array.from({ length: 201 }, (_, i) => `v${i}`) }] }, { sources: [S.kA], filters: [{ field: 'name', op: 'in', value: [1] }] },
    { sources: [S.kA], filters: [{ field: 'f_cost', op: 'between', value: [1] }] }, { sources: [S.kA], filters: [{ field: 'f_cost', op: 'between', value: 1 }] }, { sources: [S.kA], filters: [{ field: 'f_cost', op: 'eq', value: 'abc' }] }, { sources: [S.kA], filters: [{ field: 'f_cost', op: 'eq', value: '1e5' }] },
    { sources: [S.kA], filters: [{ field: 'f_cost', op: 'eq', value: 'NaN' }] }, { sources: [S.kA], filters: [{ field: 'f_cost', op: 'gt', value: 1e999 }] }, { sources: [S.kA], filters: [{ field: 'f_cost', op: 'contains', value: '1' }] },
    { sources: [S.kA], filters: [{ field: 'f_bought', op: 'on', value: '2024-02-30' }] }, { sources: [S.kA], filters: [{ field: 'f_bought', op: 'on', value: '2024-13-01' }] }, { sources: [S.kA], filters: [{ field: 'f_bought', op: 'on', value: '24-1-1' }] },
    { sources: [S.kA], filters: [{ field: 'f_bought', op: 'on', value: '2024-01-01T00:00:00Z' }] }, { sources: [S.kA], filters: [{ field: 'f_bought', op: 'last_days', value: -1 }] }, { sources: [S.kA], filters: [{ field: 'f_bought', op: 'last_days', value: 1e9 }] },
    { sources: [S.kA], filters: [{ field: 'f_bought', op: 'last_days', value: 1.5 }] }, { sources: [S.kA], filters: [{ field: 'f_active', op: 'eq', value: true }] }, { sources: [S.kA], filters: [{ field: 'f_active', op: 'contains', value: 'x' }] },
    { sources: [S.kA], filters: [{ field: 'name', op: 'is_true' }] }, { sources: [S.kA], filters: [{ op: 'eq', value: 'x' }] }, { sources: [S.kA], filters: [{ field: 'name', value: 'x' }] }, { sources: [S.kA], scope: 5 }, { sources: [S.kA], scope: ['current'] },
    { sources: [S.kA], viz: ['table'] }, { sources: [S.kA], viz: 5 }, { sources: [S.kA], viz: null, table: { columns: ['ghost'] } },
    { sources: [S.kA], table: { columns: Array.from({ length: 61 }, (_, i) => (i ? `ghost${i}` : 'name')) } },
  ];
  for (const b of shapes) { const r = await RB(S.su, 'run', b); assert.equal(r.status, 400, `${JSON.stringify(b).slice(0, 140)} -> ${r.status} ${r.text.slice(0, 120)}`); assert.ok(r.json && typeof r.json.error === 'string' && r.json.error.length > 5, 'a readable message'); assert.ok(!/\bSELECT\b|\bFROM [a-z_]+ [a-z]|\$\d|pg_|syntax error|at Object|node_modules/.test(r.json.error), `no SQL or stack in: ${r.json.error}`); }
  // 61 columns names unknown fields; 60 real ones are accepted
  const wide = (await RB(S.su, 'describe', { sources: [] })).json.available.map((x) => x.key).filter((k) => !k.startsWith('page:')).concat([S.kA, S.kB]);   // every built-in source and two pages: one UNION ALL of 17 branches
  const sixty = (await RB(S.su, 'describe', { sources: wide })).json.fields.map((f) => f.key);
  assert.ok(sixty.length > 60, `have ${sixty.length} fields`);
  assert.equal((await RB(S.su, 'run', { sources: wide, table: { columns: sixty.slice(0, 60) } })).status, 200, '60 columns of 17 sources');
  assert.equal((await RB(S.su, 'run', { sources: wide, table: { columns: sixty.slice(0, 61) } })).status, 400, '61 columns');
  // other endpoints
  const vb = { sources: [S.kA], field: 'name' };
  for (const [b, st] of [[{ ...vb, field: 'name; DROP' }, 400], [{ ...vb, field: 5 }, 400], [{ ...vb, field: 'f_cost' }, 400], [{ ...vb, field: 'f_bought' }, 400], [{ ...vb, scope: 'x' }, 400], [{ ...vb, q: 5 }, 400], [{ ...vb, q: 'a'.repeat(201) }, 400], [{ ...vb, q: 'a\u0000' }, 400],
    [{ ...vb, q: "'; DROP TABLE users;--" }, 200], [{ ...vb, q: '%' }, 200], [{ ...vb, q: '_' }, 200], [{ ...vb, q: '\\' }, 200], [{ ...vb, q: '$1' }, 200]]) {
    const r = await RB(S.su, 'values', b); assert.equal(r.status, st, `values ${JSON.stringify(b).slice(0, 80)} -> ${r.status} ${r.text.slice(0, 100)}`);
  }
  assert.deepEqual((await RB(S.su, 'values', { ...vb, q: '%' })).json.values, ['100%_done'], 'a % in q is a literal');
  assert.deepEqual((await RB(S.su, 'values', { ...vb, q: '_' })).json.values.sort(), ['100%_done', 'x_y'].sort(), 'a _ in q is a literal');
  for (const format of ['csv; DROP', 'pdf', 'XLSX', 5, ['csv'], '']) assert.equal((await RB(S.su, 'export', { sources: [S.kA], format })).status, 400, `format ${JSON.stringify(format)}`);
  // prototype pollution looking input changes nothing
  const pp = await api('POST', '/report-builder/run', { token: S.su, raw: '{"__proto__":{"viz":"pivot"},"constructor":{"prototype":{"viz":"bar"}},"sources":["' + S.kA + '"],"table":{"__proto__":{"columns":["f_root_pw"]},"columns":["name"]}}' });
  assert.equal(pp.status, 200, pp.text); assert.equal(pp.json.viz, 'table'); assert.deepEqual(pp.json.columns.map((c) => c.key), ['name']);
  assert.equal(({}).viz, undefined, 'Object.prototype is untouched'); assert.equal((await okRun(S.su, { sources: [S.kA], scope: 'all' })).total, before, 'no side effect');
  if (HAVE_DB) {
    assert.equal((await q1('SELECT count(*)::int AS n FROM rb_canary')).n, 1, 'canary table intact');
    assert.equal((await q1('SELECT count(*)::int AS n FROM users WHERE email = $1', [SUPER.email.toLowerCase()])).n, 1);
    assert.equal((await q1('SELECT count(*)::int AS n FROM inventory_records r JOIN inventory_pages p ON p.id = r.page_id WHERE p.slug = $1', [S.slugA])).n, A_ROWS.length + A_DECOM.length + 1 + (A.extraA || 0));
  }
});

// ------------------------------------------------------------------------------------------------ filters
test('every filter operator on every type matches an independent computation', async () => {
  const names = A.cur;
  const cnt = async (filters, scope = 'current', sources = [S.kA]) => (await okRun(S.su, { sources, scope, table: { columns: ['name'], pageSize: 1 }, filters })).total;
  const T = (f, ...args) => cnt([{ field: f, op: args[0], ...(args.length > 1 ? { value: args[1] } : {}) }]);
  const lc = (v) => (v === null || v === undefined ? null : String(v).toLowerCase());
  // text (department has nulls and "it" in lower case)
  const dep = (x) => x.department;
  assert.equal(await T('department', 'eq', 'it'), names.filter((x) => lc(dep(x)) === 'it').length);
  assert.equal(await T('department', 'eq', 'IT'), names.filter((x) => lc(dep(x)) === 'it').length, 'eq is case-insensitive');
  assert.equal(await T('department', 'neq', 'IT'), names.filter((x) => lc(dep(x)) !== 'it').length, 'neq keeps the empty ones');
  assert.equal(await T('department', 'contains', 'in'), names.filter((x) => (lc(dep(x)) || '').includes('in')).length);
  assert.equal(await T('department', 'not_contains', 'in'), names.filter((x) => !(lc(dep(x)) || '').includes('in')).length);
  assert.equal(await T('department', 'starts_with', 'f'), names.filter((x) => (lc(dep(x)) || '').startsWith('f')).length);
  assert.equal(await T('department', 'in', ['IT', 'hr', 'nope']), names.filter((x) => ['it', 'hr', 'nope'].includes(lc(dep(x)))).length);
  assert.equal(await T('department', 'not_in', ['IT', 'hr']), names.filter((x) => !['it', 'hr'].includes(lc(dep(x)))).length);
  assert.equal(await T('department', 'is_empty'), names.filter((x) => dep(x) === null).length);
  assert.equal(await T('department', 'not_empty'), names.filter((x) => dep(x) !== null).length);
  assert.equal(await T('status', 'is_empty'), names.filter((x) => x.status === null).length);
  // literal wildcards and quotes in names
  const litCount = (op, v) => names.filter((x) => { const t = x.name.toLowerCase(); const w = v.toLowerCase(); return op === 'contains' ? t.includes(w) : op === 'starts_with' ? t.startsWith(w) : t === w; }).length;
  for (const [op, v] of [['contains', '%'], ['contains', '_'], ['contains', '\\'], ['contains', "'"], ['contains', '$1'], ['starts_with', '100%'], ['starts_with', 'x_'], ['eq', '100%_done'], ['eq', "O'Brien"], ['contains', 'x_y'], ['contains', '=cmd|'], ['starts_with', '+'], ['starts_with', '-'], ['starts_with', '@']]) {
    assert.equal(await T('name', op, v), litCount(op, v), `${op} ${v}`);
  }
  assert.equal(await T('name', 'in', ['x_y', "o'brien", 'a\\b']), 3);
  // number (f_cost has nulls, zero and negatives)
  const c = (x) => x.f_cost;
  const costs = [['eq', 20, (v) => v === 20], ['eq', '20', (v) => v === 20], ['neq', 20, (v) => v !== 20], ['gt', 5.5, (v) => v !== null && v > 5.5], ['gte', 5.5, (v) => v !== null && v >= 5.5], ['lt', 0, (v) => v !== null && v < 0], ['lte', 0, (v) => v !== null && v <= 0], ['eq', 0, (v) => v === 0], ['eq', -3, (v) => v === -3], ['gt', -4.25, (v) => v !== null && v > -4.25]];
  for (const [op, val, f] of costs) assert.equal(await T('f_cost', op, val), names.filter((x) => f(c(x))).length, `f_cost ${op} ${val}`);
  assert.equal(await T('f_cost', 'between', [2.5, 10]), names.filter((x) => c(x) !== null && c(x) >= 2.5 && c(x) <= 10).length); assert.equal(await T('f_cost', 'between', [10, 2.5]), names.filter((x) => c(x) !== null && c(x) >= 2.5 && c(x) <= 10).length, 'reversed bounds');
  assert.equal(await T('f_cost', 'is_empty'), names.filter((x) => c(x) === null).length); assert.equal(await T('f_cost', 'not_empty'), names.filter((x) => c(x) !== null).length);
  // date (f_bought has nulls, a leap day and year ends)
  const b = (x) => x.f_bought; const dates = [['on', '2024-02-29', (v) => v === '2024-02-29'], ['before', '2024-02-29', (v) => v !== null && v < '2024-02-29'], ['after', '2024-02-29', (v) => v !== null && v > '2024-02-29'], ['on', '2023-12-31', (v) => v === '2023-12-31']];
  for (const [op, val, f] of dates) assert.equal(await T('f_bought', op, val), names.filter((x) => f(b(x))).length, `f_bought ${op} ${val}`);
  assert.equal(await T('f_bought', 'between', ['2024-01-31', '2024-04-01']), names.filter((x) => b(x) !== null && b(x) >= '2024-01-31' && b(x) <= '2024-04-01').length, 'between is inclusive');
  assert.equal(await T('f_bought', 'between', ['2024-04-01', '2024-01-31']), names.filter((x) => b(x) !== null && b(x) >= '2024-01-31' && b(x) <= '2024-04-01').length, 'reversed');
  assert.equal(await T('f_bought', 'is_empty'), names.filter((x) => b(x) === null).length); assert.equal(await T('f_bought', 'not_empty'), names.filter((x) => b(x) !== null).length);
  assert.equal(await T('f_bought', 'last_days', 36500), names.filter((x) => b(x) !== null && x.f_bought <= new Date().toISOString().slice(0, 10)).length, 'last 100 years: every past date');
  assert.equal(await T('f_bought', 'last_days', 0), 0);
  // boolean
  const a = (x) => x.f_active;
  assert.equal(await T('f_active', 'is_true'), names.filter((x) => a(x) === true).length); assert.equal(await T('f_active', 'is_false'), names.filter((x) => a(x) === false).length); assert.equal(await T('f_active', 'is_empty'), names.filter((x) => a(x) === null).length);
  // datetime (created_at: every record was created a moment ago)
  const dayOf = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10); const today = dayOf(0); const yesterday = dayOf(-1); const tomorrow = dayOf(1);   // a day is a day of the database session's time zone: stay a day clear of the edges
  const total = names.length;
  assert.equal(await T('created_at', 'last_days', 1), total); assert.equal(await T('created_at', 'after', dayOf(-2)), total); assert.equal(await T('created_at', 'before', dayOf(2)), total);
  assert.equal(await T('created_at', 'between', [dayOf(-2), dayOf(2)]), total); assert.equal(await T('created_at', 'before', dayOf(-2)), 0); assert.equal(await T('created_at', 'after', dayOf(2)), 0); assert.equal(await T('created_at', 'not_empty'), total); assert.equal(await T('created_at', 'is_empty'), 0);
  const on = (await cnt([{ field: 'created_at', op: 'on', value: today }])) + (await cnt([{ field: 'created_at', op: 'on', value: yesterday }])) + (await cnt([{ field: 'created_at', op: 'on', value: tomorrow }]));
  assert.equal(on, total, 'every record was created on exactly one of these days');
  // several filters are AND-ed; scope former
  assert.equal(await cnt([{ field: 'department', op: 'eq', value: 'IT' }, { field: 'f_active', op: 'is_true' }, { field: 'f_cost', op: 'gte', value: 3 }]), names.filter((x) => lc(dep(x)) === 'it' && a(x) === true && c(x) !== null && c(x) >= 3).length);
  assert.equal(await cnt([{ field: 'department', op: 'eq', value: 'IT' }], 'former'), A.former.filter((x) => x.department === 'IT').length);
  assert.equal(await cnt([], 'all'), A.cur.length + A.former.length, 'deleted rows are in no scope');
  assert.equal(await cnt([{ field: 'name', op: 'eq', value: 'del-01' }], 'all'), 0, 'a deleted record is never reported');
  // the empty text value after trimming never counts as a value
  assert.equal((await RB(S.su, 'run', { sources: [S.kA], filters: [{ field: 'name', op: 'eq', value: ' ' }] })).json.total, 0);
});

// ------------------------------------------------------------------------------------------------ viz
test('table: columns, sort, paging, totals, types and the stable order', async () => {
  const r = await okRun(S.su, { sources: [S.kA], scope: 'current', table: { columns: ['name', 'department', 'f_cost', 'f_bought', 'f_active', 'created_at', 'record_state', '_source'], sort: { field: 'name', order: 'asc' }, page: 1, pageSize: 50 } });
  assert.equal(r.viz, 'table'); assert.equal(r.total, A.cur.length); assert.equal(r.page, 1); assert.equal(r.pageSize, 50); assert.equal(r.scope, 'current'); assert.ok(!Number.isNaN(Date.parse(r.generatedAt)));
  assert.deepEqual(r.sources, [{ key: S.kA, label: S.tA }]);
  assert.deepEqual(r.columns, [{ key: 'name', label: 'Machine Name', type: 'text' }, { key: 'department', label: 'Department', type: 'text' }, { key: 'f_cost', label: 'Cost', type: 'number' }, { key: 'f_bought', label: 'Bought on', type: 'date' },
    { key: 'f_active', label: 'In service', type: 'boolean' }, { key: 'created_at', label: 'Created', type: 'datetime' }, { key: 'record_state', label: 'Record state', type: 'text' }, { key: '_source', label: 'Source', type: 'text' }]);
  assert.ok(r.rows.every((x) => Object.keys(x).join() === 'name,department,f_cost,f_bought,f_active,created_at,record_state,_source'));
  const row = (n) => r.rows.find((x) => x.name === n);
  assert.deepEqual([row('srv-01').f_cost, row('srv-01').f_bought, row('srv-01').f_active, row('srv-01').record_state, row('srv-01')._source], [10, '2024-01-15', true, 'Active', S.tA]);
  assert.deepEqual([row('srv-05').f_cost, row('srv-05').f_active, row('srv-07').department, row('srv-06').f_bought], [null, null, null, null], 'empty values are null');
  assert.equal(row('-2+3').f_cost, 2.5); assert.equal(row('+SUM(1)').f_cost, -4.25); assert.equal(typeof row('srv-01').f_cost, 'number');
  assert.match(row('srv-01').created_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/, 'datetimes are ISO UTC');
  // sort: NULLs last in both directions, every column, a stable order
  for (const col of ['f_cost', 'f_bought', 'department', 'f_active']) for (const order of ['asc', 'desc']) {
    const s = await okRun(S.su, { sources: [S.kA], table: { columns: ['name', col], sort: { field: col, order }, pageSize: 500 } });
    const vals = s.rows.map((x) => x[col]); const firstNull = vals.findIndex((v) => v === null);
    assert.ok(firstNull === -1 || vals.slice(firstNull).every((v) => v === null), `${col} ${order}: NULLs last`);
    const nn = vals.filter((v) => v !== null); const sorted = [...nn].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
    if (col !== 'department' && col !== 'f_active') assert.deepEqual(nn, order === 'asc' ? sorted : sorted.reverse(), `${col} ${order}`);
  }
  // default columns, an empty list, a column listed twice
  const dflt = await okRun(S.su, { sources: [S.kA] }); assert.deepEqual(dflt.columns.map((c) => c.key), ['name', 'ip', 'status', 'department', 'f_cost', 'f_bought']); assert.equal(dflt.pageSize, 50);
  assert.deepEqual((await okRun(S.su, { sources: [S.kA], table: { columns: [] } })).columns.length, 6); assert.deepEqual((await okRun(S.su, { sources: [S.kA], table: { columns: ['name', 'name', 'ip'] } })).columns.map((c) => c.key), ['name', 'ip']);
  // a sort by a field that is not shown works; paging: every page is the exact slice of the whole, and a page past the end keeps the total
  const whole = await okRun(S.su, { sources: [S.kA], scope: 'all', table: { columns: ['name'], sort: { field: 'department', order: 'asc' }, pageSize: 500 } });
  assert.equal(whole.total, A.cur.length + A.former.length);
  const pages = []; for (let p = 1; p <= 9; p++) { const x = await okRun(S.su, { sources: [S.kA], scope: 'all', table: { columns: ['name'], sort: { field: 'department', order: 'asc' }, page: p, pageSize: 3 } }); assert.equal(x.total, whole.total); pages.push(...x.rows.map((y) => y.name)); }
  assert.deepEqual(pages, whole.rows.map((y) => y.name), 'paging in threes equals one page of everything (ties on department resolved the same way every time)');
  assert.equal(new Set(pages).size, pages.length, 'no row twice');
  const past = await okRun(S.su, { sources: [S.kA], scope: 'all', table: { columns: ['name'], page: 99, pageSize: 50 } }); assert.deepEqual(past.rows, []); assert.equal(past.total, whole.total);
  for (let i = 0; i < 3; i++) assert.deepEqual((await okRun(S.su, { sources: [S.kA, S.kB], scope: 'all', table: { columns: ['_source', 'name'], sort: { field: 'status', order: 'asc' }, page: 2, pageSize: 7 } })).rows, (await okRun(S.su, { sources: [S.kA, S.kB], scope: 'all', table: { columns: ['_source', 'name'], sort: { field: 'status', order: 'asc' }, page: 2, pageSize: 7 } })).rows, 'repeatable');
  const m1 = []; for (let p = 1; p <= 10; p++) m1.push(...(await okRun(S.su, { sources: [S.kA, S.kB], scope: 'all', table: { columns: ['_source', 'name'], sort: { field: 'status', order: 'desc' }, page: p, pageSize: 4 } })).rows.map((y) => `${y._source}/${y.name}`));
  const m2 = (await okRun(S.su, { sources: [S.kA, S.kB], scope: 'all', table: { columns: ['_source', 'name'], sort: { field: 'status', order: 'desc' }, pageSize: 500 } })).rows.map((y) => `${y._source}/${y.name}`);
  assert.deepEqual(m1, m2, 'paging is stable over two sources'); assert.equal(new Set(m2).size, m2.length);
});

test('bar, pie, doughnut and line: groups, metrics, series, limits, sorts match an independent computation', async () => {
  const cur = A.cur;
  const ch = (chart, viz = 'bar', extra = {}) => okRun(S.su, { sources: [S.kA], viz, chart, ...extra });
  // count of rows per group; blank/NULL groups come back as null
  for (const viz of ['bar', 'pie', 'doughnut', 'line']) {
    const r = await ch({ groupBy: 'department', limit: 50 }, viz);
    assert.equal(r.viz, viz); assert.equal(r.groupBy.key, 'department'); assert.equal(r.groupBy.bucket, null); assert.equal(r.series, null); assert.deepEqual(r.metric, { agg: 'count', field: null, label: 'Count of rows', type: 'number' });
    assert.equal(r.truncated, false); assert.equal(r.seriesTruncated, false); assert.equal(r.additive, true); assert.equal(r.groupCount, r.rows.length);
    const exp = new Map(); for (const x of cur) { const k = x.department === null ? null : x.department; exp.set(k, (exp.get(k) || 0) + 1); }
    sameMap(asMap(r.rows), exp, `${viz} count by department`);
    assert.ok(r.rows.every((x) => !('s' in x) || x.s === undefined)); assert.equal(r.rows.reduce((a, x) => a + x.value, 0), cur.length);
  }
  // every metric on every sort of group
  for (const [agg, field] of [['count', null], ['count_distinct', 'name'], ['count_distinct', 'f_cost'], ['sum', 'f_cost'], ['avg', 'f_cost'], ['min', 'f_cost'], ['max', 'f_cost'], ['min', 'f_bought'], ['max', 'created_at']]) {
    const r = await ch({ groupBy: 'status', metric: { agg, field } });
    assert.equal(r.metric.agg, agg); assert.equal(r.metric.field, field);
    if (field === 'f_bought' || field === 'created_at') { assert.equal(r.metric.type, field === 'f_bought' ? 'date' : 'datetime'); assert.ok(r.rows.every((x) => x.value === null || (typeof x.value === 'string' && (field === 'f_bought' ? /^\d{4}-\d\d-\d\d$/ : /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/).test(x.value))), 'the Min / Max of a date is a date text, never milliseconds'); continue; }
    sameMap(asMap(r.rows), expectGroups(cur, 'status', agg, field), `${agg}(${field}) by status`);
  }
  assert.equal((await ch({ groupBy: 'status', metric: { agg: 'sum', field: 'f_cost' } })).metric.label, 'Sum of Cost');
  assert.equal((await ch({ groupBy: 'status', metric: { agg: 'sum', field: 'f_cost' } })).additive, true); assert.equal((await ch({ groupBy: 'status', metric: { agg: 'avg', field: 'f_cost' } })).additive, false);
  // sort and limit
  const vd = await ch({ groupBy: 'status', sort: 'value_desc' }); assert.deepEqual(vd.rows.map((x) => x.value), [...vd.rows.map((x) => x.value)].sort((a, b) => b - a));
  const va = await ch({ groupBy: 'status', sort: 'value_asc' }); assert.deepEqual(va.rows.map((x) => x.value), [...va.rows.map((x) => x.value)].sort((a, b) => a - b));
  const la = await ch({ groupBy: 'department', sort: 'label_asc' }); const lab = la.rows.map((x) => x.x).filter((x) => x !== null); assert.equal(la.rows[la.rows.length - 1].x, null, 'the blank group is last');
  const ld = await ch({ groupBy: 'department', sort: 'label_desc' }); assert.deepEqual(ld.rows.map((x) => x.x).filter((x) => x !== null), [...lab].reverse(), 'label_desc is label_asc reversed');
  const lim = await ch({ groupBy: 'name', limit: 5, metric: { agg: 'sum', field: 'f_cost' } }); assert.equal(lim.rows.length, 5); assert.equal(lim.truncated, true); assert.equal(lim.groupCount, cur.length);
  const top = [...cur].filter((x) => x.f_cost !== null).sort((a, b) => b.f_cost - a.f_cost).slice(0, 3).map((x) => x.f_cost); assert.deepEqual(lim.rows.map((x) => x.value).slice(0, 3), top, 'the five groups with the largest value, largest first');
  assert.equal((await ch({ groupBy: 'name', limit: 500 })).truncated, false);
  // two dimensions: series, folded "Everything else" (exact) for count / sum, dropped for avg
  const sr = await ch({ groupBy: 'department', series: 'status' }); assert.deepEqual(sr.series, { key: 'status', label: 'Status' });
  const cell = new Map(sr.rows.map((x) => [`${x.x}|${x.s}`, x.value])); const exp2 = new Map(); for (const x of cur) { const k = `${x.department}|${x.status}`; exp2.set(k, (exp2.get(k) || 0) + 1); }
  assert.deepEqual([...cell].sort(), [...exp2].sort(), 'every (group, series) cell'); assert.equal(sr.seriesTruncated, false);
  const fold = await ch({ groupBy: 'department', series: 'name', seriesLimit: 2 }); assert.equal(fold.seriesTruncated, false);
  const labels = new Set(fold.rows.map((x) => x.s)); assert.ok(labels.has('Everything else'), 'the rest is folded'); assert.equal(labels.size, 3);
  const perGroup = new Map(); for (const x of fold.rows) perGroup.set(x.x, (perGroup.get(x.x) || 0) + x.value); sameMap(perGroup, expectGroups(cur, 'department', 'count'), 'folding keeps the totals exact');
  const fsum = await ch({ groupBy: 'department', series: 'name', seriesLimit: 2, metric: { agg: 'sum', field: 'f_cost' } }); const ps = new Map(); for (const x of fsum.rows) ps.set(x.x, (ps.get(x.x) || 0) + x.value); sameMap(ps, expectGroups(cur, 'department', 'sum', 'f_cost'), 'folded sums stay exact');
  const favg = await ch({ groupBy: 'department', series: 'name', seriesLimit: 2, metric: { agg: 'avg', field: 'f_cost' } }); assert.equal(favg.seriesTruncated, true); assert.ok(!favg.rows.some((x) => x.s === 'Everything else'), 'a non-additive measure is not folded');
  // dates: buckets, chronological, as the first day of the bucket
  for (const bucket of ['day', 'week', 'month', 'quarter', 'year']) {
    const r = await ch({ groupBy: 'f_bought', bucket, limit: 500 }, 'line'); assert.equal(r.groupBy.bucket, bucket); assert.equal(r.groupBy.type, 'date');
    const exp = new Map(); for (const x of cur) { const k = x.f_bought === null ? null : bucketOf(x.f_bought, bucket); exp.set(k, (exp.get(k) || 0) + 1); }
    sameMap(asMap(r.rows), exp, `bucket ${bucket}`);
    const xs = r.rows.map((x) => x.x).filter((x) => x !== null); assert.deepEqual(xs, [...xs].sort(), `${bucket}: chronological`); assert.ok(xs.every((x) => /^\d{4}-\d\d-\d\d$/.test(x)));
    if (r.rows.some((x) => x.x === null)) assert.equal(r.rows[r.rows.length - 1].x, null, 'blank last');
  }
  assert.equal((await ch({ groupBy: 'f_bought' })).groupBy.bucket, 'month', 'the default bucket is the month'); assert.equal((await ch({ groupBy: 'name' })).groupBy.bucket, null);
  assert.equal((await ch({ groupBy: 'name', bucket: 'week' })).groupBy.bucket, null, 'a bucket on a text field is ignored');
  const ser = await ch({ groupBy: 'f_bought', bucket: 'year', series: 'status', limit: 50 }, 'line'); const tot = new Map(); for (const x of ser.rows) tot.set(x.x, (tot.get(x.x) || 0) + x.value);
  const expY = new Map(); for (const x of cur) { const k = x.f_bought === null ? null : bucketOf(x.f_bought, 'year'); expY.set(k, (expY.get(k) || 0) + 1); } sameMap(tot, expY, 'line with a series sums to the same totals');
  // a pie ignores a series; boolean and number groups; a former and an all scope
  const pie = await ch({ groupBy: 'f_active', series: 'status' }, 'pie'); assert.equal(pie.series, null); sameMap(asMap(pie.rows), expectGroups(cur, 'f_active', 'count'), 'pie by boolean');
  sameMap(asMap((await ch({ groupBy: 'f_cost', limit: 50 })).rows), expectGroups(cur, 'f_cost', 'count'), 'group by a number');
  sameMap(asMap((await okRun(S.su, { sources: [S.kA], scope: 'former', viz: 'bar', chart: { groupBy: 'department' } })).rows), expectGroups(A.former, 'department', 'count'), 'former');
  sameMap(asMap((await okRun(S.su, { sources: [S.kA], scope: 'all', viz: 'bar', chart: { groupBy: 'department' } })).rows), expectGroups([...cur, ...A.former], 'department', 'count'), 'all');
  const filtered = await okRun(S.su, { sources: [S.kA], viz: 'doughnut', filters: [{ field: 'f_active', op: 'is_true' }], chart: { groupBy: 'department' } }); sameMap(asMap(filtered.rows), expectGroups(cur.filter((x) => x.f_active === true), 'department', 'count'), 'a filter applies to a chart');
  const empty = await okRun(S.su, { sources: [S.kA], viz: 'bar', filters: [{ field: 'name', op: 'eq', value: 'nothing-like-this' }], chart: { groupBy: 'department', series: 'status' } }); assert.deepEqual(empty.rows, []); assert.equal(empty.groupCount, 0);
});

test('pivot: cells, row totals, column totals and the grand total are right for every aggregate', async () => {
  const cur = A.cur;
  const aggs = [['count', null], ['count_distinct', 'name'], ['count_distinct', 'f_cost'], ['sum', 'f_cost'], ['avg', 'f_cost'], ['min', 'f_cost'], ['max', 'f_cost']];
  for (const [how, field] of aggs) {
    const pv = (pivot, rows = cur, extra = {}) => RB(S.su, 'run', { sources: [S.kA], viz: 'pivot', pivot: { ...pivot, metric: { agg: how, field } }, ...extra });
    checkPivot(await pv({ rows: ['department', 'status'], columns: 'f_active' }), expectPivot(cur, ['department', 'status'], 'f_active', how, field), `${how}(${field}) rows dept+status x active`);
    checkPivot(await pv({ rows: ['department'], columns: 'status' }), expectPivot(cur, ['department'], 'status', how, field), `${how}(${field}) dept x status`);
    checkPivot(await pv({ rows: ['status'] }), expectPivot(cur, ['status'], null, how, field), `${how}(${field}) one column`);
    checkPivot(await pv({ rows: ['department'], columns: ['status'] }), expectPivot(cur, ['department'], 'status', how, field), `${how}(${field}) the column field as a list of one`);
    checkPivot(await pv({ rows: ['department'], columns: 'status' }, cur, { scope: 'all' }), expectPivot([...cur, ...A.former], ['department'], 'status', how, field), `${how}(${field}) scope all`);
    checkPivot(await pv({ rows: ['department'], columns: 'status' }, cur, { filters: [{ field: 'f_cost', op: 'gte', value: 2 }] }), expectPivot(cur.filter((x) => x.f_cost !== null && x.f_cost >= 2), ['department'], 'status', how, field), `${how}(${field}) filtered`);
  }
  const p = (await RB(S.su, 'run', { sources: [S.kA], viz: 'pivot', pivot: { rows: ['department', 'status'], columns: 'f_active', metric: { agg: 'sum', field: 'f_cost' } } })).json;
  assert.deepEqual(p.rowFields.map((f) => f.key), ['department', 'status']); assert.equal(p.columnField.key, 'f_active'); assert.equal(p.metric.label, 'Sum of Cost'); assert.deepEqual(p.truncated, { rows: false, columns: false });
  assert.ok(p.cells.every((c) => Array.isArray(c.r) && c.r.length === 2 && 'c' in c && 'value' in c));
  // totals are not the sum of their cells: a distinct count over two groups that share a value
  const dist = (await RB(S.su, 'run', { sources: [S.kA], viz: 'pivot', pivot: { rows: ['department'], columns: 'status', metric: { agg: 'count_distinct', field: 'f_cost' } } })).json;
  const cellSum = dist.cells.reduce((a, c) => a + c.value, 0); assert.ok(dist.grandTotal < cellSum, `the grand total (${dist.grandTotal}) counts a cost once, the cells (${cellSum}) count it per cell`);
  // two sources, other types
  checkPivot(await RB(S.su, 'run', { sources: [S.kA, S.kB], viz: 'pivot', pivot: { rows: ['_source'], columns: 'status', metric: { agg: 'count' } } }), expectPivot([...cur.map((x) => ({ ...x, _source: S.tA })), ...A.b.map((x) => ({ ...x, _source: S.tB }))], ['_source'], 'status', 'count'), 'two sources: count by source and status');
  // date row / column fields use the bucket
  const pd = (await RB(S.su, 'run', { sources: [S.kA], viz: 'pivot', pivot: { rows: ['f_bought'], bucket: 'year', columns: 'f_active' } })).json; assert.equal(pd.rowFields[0].type, 'date');
  checkPivot({ status: 200, json: pd, text: '' }, expectPivot(cur.map((x) => ({ ...x, f_bought: x.f_bought === null ? null : bucketOf(x.f_bought, 'year') })), ['f_bought'], 'f_active', 'count'), 'pivot by year');
  // more rows than the caps: 500 row groups, 30 column groups, the largest kept
  const big = (await RB(S.su, 'run', { sources: ['vmware-vms'], viz: 'pivot', pivot: { rows: ['ip'], columns: 'name' } }));
  assert.equal(big.status, 200);
});

// ------------------------------------------------------------------------------------------------ merged sources
test('several sources with conflicting types and partial fields', async () => {
  const both = [S.kA, S.kB];
  const t = await okRun(S.su, { sources: both, scope: 'current', table: { columns: ['_source', 'name', 'status', 'department', 'f_cost', 'f_active', 'f_bought', 'f_only_b'], pageSize: 500 } });
  assert.equal(t.total, A.cur.length + A.b.length); assert.deepEqual(t.columns.map((c) => c.type), ['text', 'text', 'text', 'text', 'text', 'text', 'text', 'text']);
  const r = (src, n) => t.rows.find((x) => x._source === src && x.name === n);
  assert.deepEqual([r(S.tA, 'srv-01').f_cost, r(S.tA, 'srv-01').f_active, r(S.tA, 'srv-01').f_bought, r(S.tA, 'srv-01').f_only_b], ['10', 'Yes', '2024-01-15', null], 'a number, a boolean and a date read as text; the field of the other page is empty');
  assert.deepEqual([r(S.tA, 'srv-04').f_cost, r(S.tA, '+SUM(1)').f_cost], ['5.5', '-4.25']);
  assert.deepEqual([r(S.tB, 'dev-1').f_cost, r(S.tB, 'dev-1').f_active, r(S.tB, 'dev-1').f_bought, r(S.tB, 'dev-1').f_only_b, r(S.tB, 'dev-1').department], ['15', 'yes', '2024', 'ob-dev-1', null]);
  const g = await okRun(S.su, { sources: both, viz: 'bar', chart: { groupBy: 'f_cost', limit: 100 } });
  const exp = new Map(); for (const x of [...A.cur, ...A.b]) { const k = x.f_cost === null ? null : String(x.f_cost); exp.set(k, (exp.get(k) || 0) + 1); } sameMap(asMap(g.rows), exp, 'group by a merged text field'); assert.equal(g.groupBy.type, 'text');
  const d = await okRun(S.su, { sources: both, viz: 'pie', chart: { groupBy: '_source' } }); sameMap(asMap(d.rows), new Map([[S.tA, A.cur.length], [S.tB, A.b.length]]), 'group by the source');
  const dep = await okRun(S.su, { sources: both, viz: 'bar', chart: { groupBy: 'department', limit: 50 } }); assert.equal(dep.rows.find((x) => x.x === null).value, A.cur.filter((x) => x.department === null).length + A.b.length, 'rows of a source without the field count as blank');
  // text filters on a merged number/text field, a number measure is refused on a merged field
  assert.equal((await okRun(S.su, { sources: both, table: { columns: ['name'] }, filters: [{ field: 'f_cost', op: 'eq', value: '20' }] })).total, A.cur.filter((x) => x.f_cost === 20).length + A.b.filter((x) => x.f_cost === '20').length);
  assert.equal((await RB(S.su, 'run', { sources: both, viz: 'bar', chart: { groupBy: 'name', metric: { agg: 'sum', field: 'f_cost' } } })).status, 400, 'f_cost is text when the sources disagree');
  assert.equal((await okRun(S.su, { sources: [S.kA], viz: 'bar', chart: { groupBy: 'name', metric: { agg: 'sum', field: 'f_cost' } } })).rows.length > 0, true);
  // scope applies to each source: current / former / all
  for (const scope of ['current', 'former', 'all']) assert.equal((await okRun(S.su, { sources: both, scope, table: { columns: ['name'] } })).total, { current: A.cur.length + A.b.length, former: A.former.length, all: A.cur.length + A.former.length + A.b.length }[scope], scope);
  // a built-in and a designed page together (types differ, fields line up by key)
  const mixed = await okRun(S.su, { sources: [S.kA, 'migration-vms'], scope: 'all', table: { columns: ['_source', 'name', 'ip', 'f_cost'], pageSize: 500 } }); assert.equal(mixed.total, A.cur.length + A.former.length + (await okRun(S.su, { sources: ['migration-vms'], table: { columns: ['name'], pageSize: 1 } })).total);
  // the merged pivot and a three-way merge, with nothing selected in common
  assert.equal((await RB(S.su, 'run', { sources: [S.kA, S.kB, S.kC], scope: 'all', viz: 'pivot', pivot: { rows: ['_source'], metric: { agg: 'count' } } })).json.grandTotal, A.cur.length + A.former.length + A.b.length + 4);
});

// ------------------------------------------------------------------------------------------------ malformed stored values
test('malformed values stored in a designed page give NULL and never abort a report', { skip: SKIP_DB }, async () => {
  const bad = ['2024-02-30', '2024-13-01', '2024-00-10', '2024-04-31', '2023-02-29', '0000-01-01', 'abc', '', '2024-01-05T10:00:00Z', ' 2024-01-05', '2024-01-05\n', '9999-12-31', '2000-02-29', 12345, true];
  const ids = [];
  for (const [i, v] of bad.entries()) {
    const id = (await q1("INSERT INTO inventory_records (page_id, data, vm_name) SELECT id, $2::jsonb, $3 FROM inventory_pages WHERE slug = $1 RETURNING id", [S.slugC, JSON.stringify({ asset: `bad-${i}`, expires: v, weight: ['abc', '1e5', '', '9'.repeat(35), '-3', '+3', '.5', 'NaN', 7, '0012', null, '  ', '1,5', '١٢', '12345678901234567890123456789'][i] }), `bad-${i}`])).id;
    ids.push(id);
  }
  const all = await okRun(S.su, { sources: [S.kC], scope: 'all', table: { columns: ['name', 'f_expires', 'f_weight'], pageSize: 500 } });
  assert.equal(all.total, 4 + bad.length);
  const by = Object.fromEntries(all.rows.map((x) => [x.name, x]));
  const expectDate = (v) => (typeof v === 'string' && /^\d{4}-\d\d-\d\d$/.test(v) && ['2024-02-30', '2024-13-01', '2024-00-10', '2024-04-31', '2023-02-29', '0000-01-01'].indexOf(v) === -1 ? v : null);
  bad.forEach((v, i) => assert.equal(by[`bad-${i}`].f_expires, expectDate(v), `date ${JSON.stringify(v)}`));
  const wexp = [null, null, null, null, -3, null, 0.5 === 0 ? 0 : null, null, 7, 12, null, null, null, null, null]; // numbers: only plain decimals up to 30 characters
  const wanted = ['abc', '1e5', '', '9'.repeat(35), '-3', '+3', '.5', 'NaN', 7, '0012', null, '  ', '1,5', '١٢', '12345678901234567890123456789'].map((v) => (typeof v === 'number' ? v : typeof v === 'string' && /^-?[0-9]+(\.[0-9]+)?$/.test(v) && v.length <= 30 ? Number(v) : null));
  wanted.forEach((v, i) => assert.ok(near(by[`bad-${i}`].f_weight, v), `weight ${i}: got ${by[`bad-${i}`].f_weight}, expected ${v}`));
  void wexp;
  for (const bucket of ['day', 'week', 'month', 'quarter', 'year']) assert.equal((await RB(S.su, 'run', { sources: [S.kC], scope: 'all', viz: 'bar', chart: { groupBy: 'f_expires', bucket, limit: 500 } })).status, 200, `bucket ${bucket} over bad dates`);
  for (const op of ['on', 'before', 'after']) assert.equal((await RB(S.su, 'run', { sources: [S.kC], scope: 'all', filters: [{ field: 'f_expires', op, value: '2024-03-01' }] })).status, 200);
  assert.equal((await RB(S.su, 'run', { sources: [S.kC], scope: 'all', viz: 'pivot', pivot: { rows: ['f_expires'], bucket: 'month', metric: { agg: 'sum', field: 'f_weight' } } })).status, 200);
  assert.equal((await RB(S.su, 'run', { sources: [S.kC], scope: 'all', viz: 'bar', chart: { groupBy: 'name', metric: { agg: 'avg', field: 'f_weight' } } })).status, 200);
  await Q('DELETE FROM inventory_records WHERE id = ANY($1::int[])', [ids]);
});

// ------------------------------------------------------------------------------------------------ the discovery and other built-in sources
test('every built-in source runs in every scope with every column and shows no secret', { skip: SKIP_DB }, async () => {
  const d = (await RB(S.su, 'describe', { sources: [] })).json;
  for (const a of d.available.filter((x) => !x.key.startsWith('page:'))) {
    const f = (await RB(S.su, 'describe', { sources: [a.key] })).json;
    assert.ok(!f.fields.some((x) => /password|secret|token|idrac|snapshot_json|asset_snapshot|credential|^raw$|^data$|^custom$/i.test(x.key)), `${a.key}: field names`);
    const cols = f.fields.map((x) => x.key).slice(0, 60);
    for (const scope of ['current', 'former', 'all']) {
      const r = await RB(S.su, 'run', { sources: [a.key], scope, table: { columns: cols, pageSize: 500 } });
      assert.equal(r.status, 200, `${a.key} ${scope}: ${r.text.slice(0, 200)}`); assert.ok(!r.text.includes(SENT), `${a.key} ${scope}: no planted secret`);
      assert.equal(r.json.rows.length, Math.min(r.json.total, 500));
      for (const viz of ['bar', 'pie']) { const g = f.fields.find((x) => x.type === 'text' && x.key !== '_source'); const c = await RB(S.su, 'run', { sources: [a.key], scope, viz, chart: { groupBy: g.key } }); assert.equal(c.status, 200, `${a.key} ${viz}: ${c.text.slice(0, 200)}`); }
      const pv = await RB(S.su, 'run', { sources: [a.key], scope, viz: 'pivot', pivot: { rows: [f.fields.find((x) => x.type === 'text').key], columns: f.fields.filter((x) => x.type === 'text')[1].key } }); assert.equal(pv.status, 200, `${a.key} pivot: ${pv.text.slice(0, 200)}`);
    }
    const ex = await RB(S.su, 'export', { sources: [a.key], scope: 'all', format: 'csv', table: { columns: f.fields.map((x) => x.key).slice(0, 60) } }); assert.equal(ex.status, 200, `${a.key} export`); assert.ok(!ex.text.includes(SENT));
  }
  // all sources in one report (UNION ALL of 18 sources with every kind of type)
  const everything = [...d.available.filter((a) => !a.key.startsWith('page:')).map((a) => a.key), S.kA, S.kB, S.kC, S.kX]; const m = (await RB(S.su, 'describe', { sources: everything })).json;
  const r = await RB(S.su, 'run', { sources: everything, scope: 'all', table: { columns: ['_source', ...m.fields.map((x) => x.key).filter((k) => k !== '_source').slice(0, 59)], pageSize: 500 } });
  assert.equal(r.status, 200, r.text.slice(0, 300)); assert.ok(!r.text.includes(SENT));
});

test('discovery: counts of current / former / all equal the data (the seen-in-last-run rule), templates, hosts, snapshots', { skip: SKIP_DB }, async () => {
  const tot = async (src, scope) => (await okRun(S.su, { sources: [src], scope, table: { columns: ['name'], pageSize: 1 } })).total;
  for (const [src, exp] of [['vmware-vms', A.vmware], ['proxmox-vms', A.proxmox], ['hyperv-vms', A.hyperv]]) for (const scope of ['current', 'former', 'all']) assert.equal(await tot(src, scope), exp[scope], `${src} ${scope}`);
  assert.equal(await tot('vmware-hosts', 'current'), A.vmware.hostsCurrent); assert.equal(await tot('vmware-hosts', 'former'), A.vmware.hostsFormer); assert.equal(await tot('vmware-hosts', 'all'), A.vmware.hostsAll);
  // the same numbers straight from the database with the rule written out here
  const sql = async (q) => (await q1(q)).n;
  assert.equal(await sql(`SELECT count(*)::int n FROM vmware_vms v JOIN vmware_servers s ON s.id = v.server_id WHERE s.name LIKE 'rb-%' AND v.last_seen >= COALESCE(s.last_discovery_at, now()) - interval '1 minute'`), A.vmware.current);
  assert.equal(await sql(`SELECT count(*)::int n FROM proxmox_vms v JOIN proxmox_servers s ON s.id = v.server_id WHERE s.name LIKE 'rb-%' AND NOT v.is_template AND v.last_seen >= COALESCE(s.last_discovery_at, now()) - interval '1 minute'`), A.proxmox.current);
  assert.equal(await sql(`SELECT count(*)::int n FROM hyperv_vms v JOIN hyperv_servers s ON s.id = v.server_id WHERE s.name LIKE 'rb-%' AND v.last_seen >= COALESCE(s.last_discovery_at, now()) - interval '1 minute'`), A.hyperv.current);
  // a seen Proxmox template is in no scope but "all"; it is a normal field
  const px = await okRun(S.su, { sources: ['proxmox-vms'], scope: 'all', table: { columns: ['name', 'is_template', 'seen_last_run', 'vm_type', 'power_state', 'host'], pageSize: 100 } }); const by = Object.fromEntries(px.rows.map((x) => [x.name, x]));
  assert.deepEqual([by.tmpl.is_template, by.tmpl.seen_last_run], [true, 'Yes']); assert.ok(!(await tableAll(S.su, ['proxmox-vms'], ['name'], { scope: 'current' })).some((x) => x.name === 'tmpl')); assert.ok(!(await tableAll(S.su, ['proxmox-vms'], ['name'], { scope: 'former' })).some((x) => x.name === 'tmpl'));
  assert.deepEqual([by['px-ct'].vm_type, by['px-web'].power_state, by['px-old'].host, by['px-old'].power_state], ['LXC (container)', 'Powered On', 'remote1 / pve2', 'Suspended']);
  // power state is one wording across the platforms; the raw state is kept
  const vm = Object.fromEntries((await tableAll(S.su, ['vmware-vms'], ['name', 'power_state', 'state_raw', 'ip', 'ip_from', 'mac', 'seen_last_run', 'cpu_count', 'platform', 'server'], { scope: 'all' })).map((x) => [x.name, x]));
  assert.deepEqual([vm.web01.power_state, vm.web01.state_raw, vm.db01.power_state, vm.gone01.power_state, vm.weird.power_state, vm.weird.state_raw], ['Powered On', 'POWERED_ON', 'Powered Off', 'Suspended', 'WEIRD_STATE', 'WEIRD_STATE']);
  assert.deepEqual([vm.db01.ip, vm.db01.ip_from, vm.web01.ip_from, vm.web01.mac, vm.gone01.seen_last_run, vm.web01.seen_last_run, vm.web01.platform, vm.web01.server], [null, 'MAC mapping', 'Discovery', 'AA:BB:CC:DD:EE:01, AA:BB:CC:DD:EE:02', 'No', 'Yes', 'VMware', 'rb-vc-a']);
  // the three platforms in one report line up by key
  const three = await okRun(S.su, { sources: ['vmware-vms', 'proxmox-vms', 'hyperv-vms'], viz: 'pivot', pivot: { rows: ['platform'], columns: 'power_state', metric: { agg: 'count' } } });
  const got = new Map(three.cells.map((c) => [`${c.r[0]}|${c.c}`, c.value]));
  assert.equal(got.get('VMware|Powered On'), 2); assert.equal(got.get('Proxmox|Powered On'), 1); assert.equal(got.get('Hyper-V|Powered On'), 2); assert.equal(got.get('Hyper-V|Saved'), 1); assert.equal(three.grandTotal, A.vmware.current + A.proxmox.current + A.hyperv.current);
  // cpu sum per platform (numbers)
  const cpu = await okRun(S.su, { sources: ['vmware-vms'], viz: 'bar', chart: { groupBy: 'cluster', metric: { agg: 'sum', field: 'cpu_count' } } }); sameMap(asMap(cpu.rows), new Map([['C1', 2 + 8 + 4], ['C2', 4]]), 'sum of CPUs by cluster, current');
  // hosts
  const hosts = Object.fromEntries((await tableAll(S.su, ['vmware-hosts'], ['name', 'cpu_used_pct', 'mem_used_pct', 'vm_count', 'model', 'uptime_days', 'ip'], { scope: 'all' })).map((x) => [x.name, x]));
  assert.deepEqual([hosts.esx1.cpu_used_pct, hosts.esx1.mem_used_pct, hosts.esx1.vm_count, hosts.esx1.model, hosts.esx1.uptime_days, hosts.esx1.ip], [25, 50, 2, 'PowerEdge R430', 10, '10.1.1.1, 10.1.1.2']);
  assert.deepEqual([hosts.esx2.cpu_used_pct, hosts['esx3-nostats'].cpu_used_pct, hosts['esx3-nostats'].model], [null, null, null], 'no capacity: empty, not 0');
  // the VM count of a host counts the VMs seen in the last run only (gone01 on esx2 was not), and is 0, never empty, for a host without VMs
  assert.deepEqual([hosts.esx2.vm_count, hosts['esx3-nostats'].vm_count], [0, 0], 'a host whose VMs were not seen has 0 VMs');
  // snapshots: age in days, scope follows the VM
  const snaps = await tableAll(S.su, ['vmware-snapshots'], ['vm_name', 'snapshot', 'age_days', 'created_at', 'size_mb'], { scope: 'all' }); assert.equal(snaps.length, 2);
  assert.deepEqual([snaps.find((x) => x.snapshot === 'snap1').age_days, snaps.find((x) => x.snapshot === 'snap1').size_mb, snaps.find((x) => x.snapshot === 'snap-null').age_days], [10, 2048, null]);
  assert.equal((await tableAll(S.su, ['proxmox-snapshots'], ['snapshot', 'age_days'], { scope: 'all' }))[0].age_days, 3); assert.equal((await tableAll(S.su, ['hyperv-snapshots'], ['snapshot', 'age_days'], { scope: 'all' }))[0].age_days, 1);
  // nodes, hyper-v hosts (no scope: the switch is ignored)
  assert.equal(await tot('proxmox-nodes', 'current'), 2); assert.equal(await tot('proxmox-nodes', 'former'), 2); assert.equal(await tot('hyperv-hosts', 'all'), 2);
  const pn = Object.fromEntries((await tableAll(S.su, ['proxmox-nodes'], ['name', 'vm_count', 'cpu_used_pct', 'model'])).map((x) => [x.name, x]));
  assert.deepEqual([pn.pve1.vm_count, pn['remote1 / pve2'].vm_count, pn.pve1.cpu_used_pct, pn.pve1.model], [2, 0, 28.1, 'Xeon E5'], 'a node counts its seen VMs, not the template, not the VM that was not seen; 0 for a node without VMs');
  // (the counts also work as a measure of a chart: the sum over the nodes is the number of current non-template VMs)
  assert.equal((await okRun(S.su, { sources: ['proxmox-nodes'], viz: 'pivot', pivot: { rows: ['platform'], metric: { agg: 'sum', field: 'vm_count' } } })).grandTotal, 2);
  const hh = Object.fromEntries((await tableAll(S.su, ['hyperv-hosts'], ['name', 'cpu_used_pct', 'mem_used_pct', 'disk_used_pct', 'vm_count', 'reached_via', 'model'])).map((x) => [x.name, x])); assert.deepEqual([hh.HVHOST1.cpu_used_pct, hh.HVHOST1.mem_used_pct, hh.HVHOST1.disk_used_pct, hh.HVHOST1.vm_count, hh.HVHOST1.reached_via, hh['rb-hv-noinfo'].model], [12.5, 25, 25, 3, 'SSH 22', null]);
  // tenable: only the current import, no raw
  const tn = await tableAll(S.su, ['tenable-assets'], ['hostname', 'critical', 'high', 'findings_total', 'ip']); assert.deepEqual(tn.map((x) => x.hostname).sort(), ['t-host1', 't-host2']); assert.equal(tn.find((x) => x.hostname === 't-host1').findings_total, 10);
  sameMap(asMap((await okRun(S.su, { sources: ['tenable-assets'], viz: 'bar', chart: { groupBy: 'hostname', metric: { agg: 'sum', field: 'critical' } } })).rows), new Map([['t-host1', 1], ['t-host2', 0]]), 'tenable critical');
  // migration: the tab label, the negative days left, no idrac
  const mv = Object.fromEntries((await tableAll(S.su, ['migration-vms'], ['name', 'project', 'tab', 'migration_status'])).map((x) => [x.name, x])); assert.deepEqual([mv.mv1.tab, mv.mv2.tab, mv.mv1.project], ['Bomgar VMs', 'gone-tab', `RB Proj ${run}`]);
  const mh = Object.fromEntries((await tableAll(S.su, ['migration-hosts'], ['name', 'license_expiry', 'license_days_left'])).map((x) => [x.name, x])); assert.deepEqual([mh.mh1.license_days_left, mh.mh2.license_days_left], [-5, 30]); assert.match(mh.mh1.license_expiry, /^\d{4}-\d\d-\d\d$/);
  // decommission log: the planted reasons, reactivation fields, the log of a page that no longer exists stays
  const dl = await tableAll(S.su, ['decommissioned'], ['page', 'name', 'reason', 'log_state', 'decommissioned_by', 'decommissioned_at'], {}); assert.ok(dl.some((x) => x.name === 'orphan' && x.page === A.orphanSrc && x.log_state === 'Decommissioned')); assert.equal(dl.filter((x) => x.page === S.tA).length, 3);
  assert.ok(dl.every((x) => x.decommissioned_by === null || /@/.test(x.decommissioned_by)));
});

test('the Nessus and ManageEngine status sources follow the page access of the user and the records', { skip: SKIP_DB }, async () => {
  const rows = async (t, src, scope) => (await tableAll(t, [src], ['name', 'page', 'agent_state', 'installed', ...(src === 'nessus-status' ? ['version'] : []), 'check_error', 'last_checked_at', 'os'], { scope })).filter((x) => String(x.page).endsWith(` ${run}`));   // the rows of this run's pages
  const su = await rows(S.su, 'nessus-status', 'all'); assert.ok(!su.some((x) => x.name === 'del-01'), 'the rows of a deleted record are never reported'); assert.ok(!(await tableAll(S.su, ['nessus-status'], ['name', 'page'], { scope: 'all' })).some((x) => String(x.page).includes(`rb-ghost-${run}`)), 'a status row whose page is gone is not reported');
  const cur = await rows(S.su, 'nessus-status', 'current'); const former = await rows(S.su, 'nessus-status', 'former');
  assert.equal(cur.length, A.nessus.cur, 'current = the record is not decommissioned'); assert.equal(former.length, A.nessus.former); assert.equal(su.length, cur.length + former.length);
  const by = Object.fromEntries(cur.map((x) => [x.name, x]));
  assert.deepEqual([by['srv-01'].agent_state, by['srv-01'].version, by['srv-02'].agent_state, by['srv-03'].agent_state, by['srv-03'].check_error, by['srv-04'].agent_state], ['Installed', '10.1', 'Not installed', 'Failed', 'SSH failed', 'Not checked']);
  assert.deepEqual([by['rb-esx-host'].agent_state, by['rb-vcsa'].agent_state, by['rb-photon'].agent_state], ['Not applicable', 'Not applicable', 'Installed'], 'ESXi hosts and appliances are not applicable; Photon counts as Linux');
  assert.equal(by['srv-01'].page, S.tA);
  // a user who holds page A only gets only its rows
  const lim = await rows(S.lim, 'nessus-status', 'current'); assert.equal(lim.length, A.nessus.curA); assert.ok(lim.every((x) => x.page === S.tA));
  const limd = await tableAll(S.lim, ['decommissioned'], ['page', 'name'], { scope: 'all' }); assert.ok(limd.every((x) => x.page === S.tA || String(x.page).startsWith('rb-deleted-page-')), 'the log of pages the user may not open is left out; the log of a deleted page stays'); assert.equal(limd.filter((x) => x.page === S.tA).length, 3);
  assert.equal(limd.some((x) => x.name === 'orphan'), true);
  // ManageEngine: its own page, and the access is its own
  const me = await rows(S.su, 'me-agent-status', 'all'); assert.equal(me.length, 2); assert.equal((await RB(S.viewer, 'run', { sources: ['me-agent-status'] })).status, 403);
  assert.ok(!('version' in me[0]), 'no agent version for ManageEngine'); assert.deepEqual(me.map((x) => x.agent_state).sort(), ['Installed', 'Not installed']);
  // a custom role with only Nessus + page B sees page B rows only, and a role without any page sees none
  const nessusViewer = await api('POST', '/roles', { token: S.admin, body: { name: `rb_b_${run}`, pages: ['report-builder', 'nessus-status', S.kB], can_write: false } }); assert.equal(nessusViewer.status, 201);
  const email = `rbb-${run}@example.com`; await api('POST', '/users', { token: S.admin, body: { email, password: PW, role: `rb_b_${run}` } }); const tb = (await api('POST', '/auth/login', { body: { email, password: PW } })).json.token;
  const rb = await rows(tb, 'nessus-status', 'current'); assert.equal(rb.length, A.nessus.curB); assert.ok(rb.every((x) => x.page === S.tB));
  const none = await api('POST', '/roles', { token: S.admin, body: { name: `rb_n_${run}`, pages: ['report-builder', 'nessus-status'], can_write: false } }); assert.equal(none.status, 201);
  const e2 = `rbn-${run}@example.com`; await api('POST', '/users', { token: S.admin, body: { email: e2, password: PW, role: `rb_n_${run}` } }); const tn = (await api('POST', '/auth/login', { body: { email: e2, password: PW } })).json.token;
  assert.equal((await rows(tn, 'nessus-status', 'all')).length, 0);
  // not the agent notes
  assert.ok(!JSON.stringify(su).includes(SENT));
});

// ------------------------------------------------------------------------------------------------ read-only users and exports
test('a read-only user can run, fetch values and export', async () => {
  const me = (await api('GET', '/auth/me', { token: S.viewer })).json; assert.ok(me.pages.includes('report-builder'));
  assert.equal((await api('PUT', `/p/${S.slugA}/records/${A.ids[0]}`, { token: S.viewer, body: { data: { cost: 1 } } })).status, 403, 'the viewer cannot write');
  assert.equal((await okRun(S.viewer, { sources: [S.kA] })).total, A.cur.length);
  assert.ok((await RB(S.viewer, 'values', { sources: [S.kA], field: 'department' })).json.values.includes('IT'));
  assert.equal((await okRun(S.viewer, { sources: [S.kA], viz: 'pivot', pivot: { rows: ['department'], columns: 'status' } })).viz, 'pivot');
  for (const format of ['csv', 'xlsx']) { const r = await RB(S.viewer, 'export', { sources: [S.kA], format }); assert.equal(r.status, 200, format); assert.ok(r.buf.length > 100); }
  assert.equal((await RB(S.viewer, 'run', { sources: [S.kA, 'nessus-status'] })).status, 403);
  const vm = await okRun(S.viewer, { sources: ['vmware-vms'], scope: 'all' }); if (HAVE_DB) assert.equal(vm.total, A.vmware.all, 'a viewer may open the VMware page, so its VMs');
});

test('export: csv and xlsx, formulas neutralised, numbers kept, audited with counts only', async () => {
  const cols = ['name', 'department', 'f_cost', 'f_bought', 'f_active', 'f_notes', 'created_at'];
  const csv = await RB(S.su, 'export', { sources: [S.kA], scope: 'current', format: 'csv', table: { columns: cols, sort: { field: 'name', order: 'asc' } } });
  assert.equal(csv.status, 200); assert.match(csv.headers.get('content-type'), /^text\/csv/); assert.match(csv.headers.get('content-disposition'), new RegExp(`^attachment; filename="report-${S.slugA}-\\d{4}-\\d\\d-\\d\\d\\.csv"$`));
  assert.match(csv.headers.get('access-control-expose-headers'), /Content-Disposition/); assert.match(csv.headers.get('access-control-expose-headers'), /X-Report-Truncated/); assert.equal(csv.headers.get('x-report-truncated'), null);
  const rows = parseCsv(csv.text); assert.deepEqual(rows[0], ['Machine Name', 'Department', 'Cost', 'Bought on', 'In service', 'Notes', 'Created']); assert.equal(rows.length, 1 + A.cur.length);
  const cell = (n, c) => rows.find((r) => r[0] === n || r[0] === `'${n}`)?.[cols.indexOf(c)];
  assert.ok(rows.some((r) => r[0] === "'=cmd|' /C calc'!A0"), 'a formula in a name gets a leading quote'); assert.ok(rows.some((r) => r[0] === "'+SUM(1)")); assert.ok(rows.some((r) => r[0] === "'-2+3")); assert.ok(rows.some((r) => r[0] === "'@name"));
  assert.equal(cell('srv-01', 'f_notes'), 'alpha'); assert.equal(cell('srv-01', 'f_bought'), '2024-01-15'); assert.equal(cell('srv-01', 'f_active'), 'Yes'); assert.equal(cell('srv-03', 'f_active'), 'No'); assert.equal(cell('srv-05', 'f_active'), '');
  assert.equal(cell('srv-04', 'f_cost'), '5.5'); assert.equal(cell('srv-05', 'f_cost'), ''); assert.equal(rows.find((r) => r[0] === "'=cmd|' /C calc'!A0")[5], "'+1+1", 'a formula in a note too');
  assert.equal(rows.find((r) => r[0] === "'=cmd|' /C calc'!A0")[2], '-3', 'a negative number is a number, not text with a quote in front');
  assert.equal(rows.find((r) => r[0] === "'+SUM(1)")[2], '-4.25');
  const xl = await RB(S.su, 'export', { sources: [S.kA], scope: 'current', format: 'xlsx', table: { columns: cols, sort: { field: 'name', order: 'asc' } } });
  assert.equal(xl.status, 200); assert.match(xl.headers.get('content-type'), /spreadsheetml\.sheet/); assert.match(xl.headers.get('content-disposition'), /filename="report-.+-\d{4}-\d\d-\d\d\.xlsx"/);
  const { ws, rows: xr } = await readXlsx(xl.buf); assert.equal(xr.length, 1 + A.cur.length); assert.deepEqual(xr[0], ['Machine Name', 'Department', 'Cost', 'Bought on', 'In service', 'Notes', 'Created']);
  const x = (n) => xr.find((r) => r[0] === n || r[0] === `'${n}`);
  assert.ok(xr.some((r) => r[0] === "'=cmd|' /C calc'!A0"), 'xlsx: the formula text is neutralised'); assert.ok(xr.some((r) => r[0] === "'+SUM(1)")); assert.ok(xr.some((r) => r[0] === "'@name")); assert.ok(!xr.some((r) => typeof r[0] === 'object' && r[0] && r[0].formula), 'no cell is a formula');
  assert.equal(typeof x('srv-01')[2], 'number'); assert.equal(x('srv-01')[2], 10); assert.ok(x('srv-01')[3] instanceof Date); assert.equal(x('srv-01')[3].toISOString().slice(0, 10), '2024-01-15'); assert.equal(x('srv-01')[4], 'Yes'); assert.ok(x('srv-01')[6] instanceof Date);
  assert.equal(x('srv-05')[2] ?? null, null); assert.equal(ws.getRow(1).font.bold, true, 'bold header'); assert.equal(ws.views[0].state, 'frozen'); assert.ok(ws.autoFilter, 'a filter on the header');
  // a chart and a pivot export as tables
  const chart = await RB(S.su, 'export', { sources: [S.kA], viz: 'bar', format: 'csv', chart: { groupBy: 'department', series: 'status', metric: { agg: 'sum', field: 'f_cost' } } });
  const cr = parseCsv(chart.text); assert.deepEqual(cr[0], ['Department', 'Status', 'Sum of Cost']); assert.ok(cr.some((r) => r[0] === '(blank)' || r[0] === ''), 'the blank group is exported');
  const cx = await readXlsx((await RB(S.su, 'export', { sources: [S.kA], viz: 'pie', format: 'xlsx', chart: { groupBy: 'status' } })).buf); assert.deepEqual(cx.rows[0], ['Status', 'Count of rows']); assert.equal(cx.rows.slice(1).reduce((a, r) => a + r[1], 0), A.cur.length);
  const pv = parseCsv((await RB(S.su, 'export', { sources: [S.kA], viz: 'pivot', format: 'csv', pivot: { rows: ['department'], columns: 'f_active', metric: { agg: 'sum', field: 'f_cost' } } })).text);
  assert.equal(pv[0][0], 'Department'); assert.equal(pv[0][pv[0].length - 1], 'Total'); assert.equal(pv[pv.length - 1][0], 'Total'); assert.equal(Number(pv[pv.length - 1][pv[0].length - 1]), expectPivot(A.cur, ['department'], 'f_active', 'sum', 'f_cost').grand);
  const px = await readXlsx((await RB(S.su, 'export', { sources: [S.kA], viz: 'pivot', format: 'xlsx', pivot: { rows: ['department'], metric: { agg: 'avg', field: 'f_cost' } } })).buf); assert.deepEqual(px.rows[0], ['Department', 'Average of Cost']); assert.equal(px.rows[px.rows.length - 1][0], 'Total');
  assert.equal(px.rows[px.rows.length - 1][1], aggOf(A.cur, 'f_cost', 'avg'), 'the total of an average is the average of all rows');
  // export with the scope, the sources and the filters of the screen
  assert.equal(parseCsv((await RB(S.su, 'export', { sources: [S.kA], scope: 'former', format: 'csv', table: { columns: ['name'] } })).text).length, 1 + A.former.length);
  assert.equal(parseCsv((await RB(S.su, 'export', { sources: [S.kA, S.kB], scope: 'current', format: 'csv', filters: [{ field: 'status', op: 'eq', value: 'Retired' }] })).text).length, 2, 'two sources, one filter: _source first');
  assert.equal(parseCsv((await RB(S.su, 'export', { sources: [S.kA, S.kB], format: 'csv' })).text)[0][0], 'Source');
  assert.equal((await RB(S.su, 'export', { sources: [S.kA, S.kB], format: 'csv' })).headers.get('content-disposition').includes('report-combined-'), true);
  assert.equal((await RB(S.su, 'export', { sources: [S.kA], format: 'xlsx', filters: [{ field: 'name', op: 'eq', value: 'srv-01' }] })).status, 200);
  assert.equal((await RB(S.su, 'export', { sources: [S.kA] })).headers.get('content-disposition').endsWith('.csv"'), true, 'csv is the default');
  // audit: one record per export, counts only
  await new Promise((r) => setTimeout(r, 400));
  const audit = (await api('GET', '/audit?action=export&entity=report-builder&pageSize=200', { token: S.su })).json.rows;
  assert.ok(audit.length >= 12, `exports are audited (${audit.length})`);
  const mine = audit.find((a) => a.details && a.details.viz === 'table' && a.details.format === 'xlsx' && a.details.rows === A.cur.length);
  assert.ok(mine, 'rows = the number of rows exported'); assert.deepEqual(Object.keys(mine.details).sort(), ['format', 'rows', 'sources', 'viz']); assert.deepEqual(mine.details.sources, [S.kA]);
  assert.ok(audit.every((a) => !JSON.stringify(a).includes('srv-01') && !JSON.stringify(a).includes('cmd|')), 'no row value in the audit trail'); assert.ok(audit.every((a) => a.user_email));
  assert.equal(audit.some((a) => a.details && JSON.stringify(a.details).includes(SENT)), false);
  // a failed export (bad spec) is not audited
  const n0 = (await api('GET', '/audit?action=export&entity=report-builder&pageSize=200', { token: S.su })).json.rows.length; assert.equal((await RB(S.su, 'export', { sources: [S.kA], table: { columns: ['ghost'] } })).status, 400); await new Promise((r) => setTimeout(r, 300));
  assert.equal((await api('GET', '/audit?action=export&entity=report-builder&pageSize=200', { token: S.su })).json.rows.length, n0, 'a refused export leaves no audit record');
});

test('a very long export is cut at 100 000 rows and says so', { skip: SKIP_DB }, async () => {
  await Q("INSERT INTO migration_vms (project_id, tab_key, vm_name, ip_address) SELECT $1, 'bulk', 'bulk-' || g, '10.250.' || (g / 250) % 250 || '.' || g % 250 FROM generate_series(1, 100500) g", [A.proj]);
  try {
    const r = await RB(S.su, 'export', { sources: ['migration-vms'], format: 'csv', table: { columns: ['name', 'ip'], sort: { field: 'name', order: 'asc' } } });
    assert.equal(r.status, 200); assert.equal(r.headers.get('x-report-truncated'), '1'); assert.equal(r.text.split('\r\n').length, 100001, 'header + 100 000 rows');
    const x = await RB(S.su, 'export', { sources: ['migration-vms'], format: 'xlsx', table: { columns: ['name'] } }); assert.equal(x.status, 200); assert.equal(x.headers.get('x-report-truncated'), '1'); assert.ok(x.buf.length > 100000);
    const small = await RB(S.su, 'export', { sources: ['migration-vms'], format: 'csv', filters: [{ field: 'name', op: 'eq', value: 'bulk-7' }], table: { columns: ['name'] } }); assert.equal(small.headers.get('x-report-truncated'), null); assert.equal(parseCsv(small.text).length, 2);
    const a = (await api('GET', '/audit?action=export&entity=report-builder&pageSize=200', { token: S.su })).json.rows.find((x2) => x2.details && x2.details.sources && x2.details.sources[0] === 'migration-vms' && x2.details.rows === 100000); assert.ok(a, 'the audit says how many rows were really exported');
    // a table run is still paged and counts everything
    const t = await okRun(S.su, { sources: ['migration-vms'], table: { columns: ['name'], page: 2008, pageSize: 50 } }); assert.equal(t.total, 100502); assert.equal(t.rows.length, 50);
    const big = await RB(S.su, 'run', { sources: ['migration-vms'], viz: 'pivot', pivot: { rows: ['name'], columns: 'ip' } }); assert.equal(big.status, 200);
    assert.equal(big.json.rowTotals.length, 500); assert.equal(big.json.truncated.rows, true); assert.equal(big.json.truncated.columns, true); assert.equal(big.json.colTotals.length, 30); assert.equal(big.json.grandTotal, 100502, 'the grand total counts every row, not the visible ones');
    const bar = await okRun(S.su, { sources: ['migration-vms'], viz: 'bar', chart: { groupBy: 'name', limit: 500 } }); assert.equal(bar.rows.length, 500); assert.equal(bar.truncated, true); assert.equal(bar.groupCount, 100502);
  } finally { await Q("DELETE FROM migration_vms WHERE tab_key = 'bulk'"); }
});

// ------------------------------------------------------------------------------------------------ values, limits, timeout
test('values: distinct non-blank values for the filter drop-downs', async () => {
  const v = async (b) => (await RB(S.su, 'values', { sources: [S.kA], ...b })).json;
  const dept = (await v({ field: 'department' })); assert.deepEqual([...dept.values].sort(), ['Finance', 'HR', 'IT', 'it']); assert.equal(dept.truncated, false);
  assert.deepEqual((await v({ field: 'department', q: 'FIN' })).values, ['Finance']); assert.deepEqual((await v({ field: 'department', q: 'zzz' })).values, []);
  assert.deepEqual((await v({ field: 'status' })).values.sort(), ['Active', 'Inactive', 'Under Maintenance']); assert.ok(!(await v({ field: 'department' })).values.includes(null));
  assert.deepEqual((await v({ field: 'department', scope: 'former' })).values.sort(), ['HR', 'IT']);
  assert.deepEqual((await v({ field: 'f_active' })).values.map(String).sort(), ['false', 'true']);
  assert.equal((await RB(S.su, 'values', { sources: [S.kA, S.kB], field: 'status' })).json.values.includes('Retired'), true);
  const many = (await RB(S.su, 'values', { sources: [S.kA], field: 'name', q: '' })).json; assert.ok(many.values.length <= 200);
  const limited = await RB(S.lim, 'values', { sources: [S.kB], field: 'name' }); assert.equal(limited.status, 403);
  assert.equal((await RB(S.su, 'values', { sources: [S.kA] })).status, 400); assert.equal((await RB(S.su, 'values', { sources: [S.kA], field: '_source' })).json.values[0], S.tA);
});

test('limits: 20 sources, 20 filters, 60 columns, 200 values in a list, page sizes', async () => {
  const f = (n) => Array.from({ length: n }, () => ({ field: 'name', op: 'not_empty' }));
  assert.equal((await RB(S.su, 'run', { sources: [S.kA], filters: f(20) })).status, 200); assert.equal((await RB(S.su, 'run', { sources: [S.kA], filters: f(21) })).status, 400);
  assert.equal((await RB(S.su, 'run', { sources: [S.kA], filters: [{ field: 'name', op: 'in', value: Array.from({ length: 200 }, (_, i) => `v${i}`) }] })).status, 200); assert.equal((await RB(S.su, 'run', { sources: [S.kA], filters: [{ field: 'name', op: 'in', value: Array.from({ length: 201 }, (_, i) => `v${i}`) }] })).status, 400);
  assert.equal((await RB(S.su, 'run', { sources: [S.kA], table: { pageSize: 500 } })).status, 200); assert.equal((await RB(S.su, 'run', { sources: [S.kA], table: { pageSize: 501 } })).status, 400); assert.equal((await RB(S.su, 'run', { sources: [S.kA], table: { pageSize: 1 } })).json.rows.length, 1);
  assert.equal((await RB(S.su, 'run', { sources: [S.kA], viz: 'bar', chart: { groupBy: 'name', limit: 500 } })).status, 200); assert.equal((await RB(S.su, 'run', { sources: [S.kA], viz: 'bar', chart: { groupBy: 'name', limit: 501 } })).status, 400);
  assert.equal((await RB(S.su, 'run', { sources: [S.kA], filters: [{ field: 'name', op: 'contains', value: 'a'.repeat(1000) }] })).status, 200); assert.equal((await RB(S.su, 'run', { sources: [S.kA], filters: [{ field: 'name', op: 'contains', value: 'a'.repeat(1001) }] })).status, 400);
  const huge = await api('POST', '/report-builder/run', { token: S.su, raw: JSON.stringify({ sources: [S.kA], filters: [{ field: 'name', op: 'contains', value: 'a'.repeat(1.2e6) }] }) }); assert.ok([400, 413].includes(huge.status), `a body over 1 MB: ${huge.status}`);
  assert.ok(!/SELECT|at \w+ \(/.test(huge.text));
});

test('series together with a group limit, and a date series', async () => {
  const cur = A.cur; const ch = (chart) => okRun(S.su, { sources: [S.kA], viz: 'bar', chart });
  // the five names with the largest cost, split by status: only those five groups, each with its own cell
  const r = await ch({ groupBy: 'name', series: 'status', limit: 5, metric: { agg: 'sum', field: 'f_cost' } });
  const top = [...cur].filter((x) => x.f_cost !== null).sort((a, b) => b.f_cost - a.f_cost).slice(0, 5);
  assert.equal(r.truncated, true); assert.deepEqual([...new Set(r.rows.map((x) => x.x))].sort(), top.map((x) => x.name).sort());
  for (const t of top) assert.equal(r.rows.find((x) => x.x === t.name && x.s === t.status).value, t.f_cost);
  assert.equal(r.rows.length, 5, 'one cell per kept group');
  // one series only: the rest of each kept group is folded into "Everything else" (the sums stay exact), the groups cut by the limit take no part
  const one = await ch({ groupBy: 'name', series: 'status', limit: 5, seriesLimit: 1, metric: { agg: 'sum', field: 'f_cost' } });
  assert.deepEqual(new Map(one.rows.map((x) => [`${x.x}|${x.s}`, x.value])), new Map([['srv-07|Active', 100], ['srv-02|Active', 20], ['srv-03|Everything else', 20], ['srv-01|Active', 10], ['srv-06|Everything else', 7]]));
  // the three latest months, split by status; a null status is a series of its own
  const m = await ch({ groupBy: 'f_bought', bucket: 'month', series: 'status', limit: 3 });
  const months = [...new Set(cur.filter((x) => x.f_bought !== null).map((x) => bucketOf(x.f_bought, 'month')))].sort().reverse().slice(0, 3).sort();
  assert.deepEqual([...new Set(m.rows.map((x) => x.x))].sort(), months); assert.equal(m.truncated, true);
  const exp = new Map(); for (const x of cur) { if (x.f_bought === null) continue; const b = bucketOf(x.f_bought, 'month'); if (!months.includes(b)) continue; const k = `${b}|${x.status}`; exp.set(k, (exp.get(k) || 0) + 1); }
  assert.deepEqual(new Map(m.rows.map((x) => [`${x.x}|${x.s}`, x.value])), exp);
  assert.deepEqual(m.rows.map((x) => x.x), [...m.rows.map((x) => x.x)].sort(), 'chronological');
  // a date as the series
  const s = await ch({ groupBy: 'status', series: 'f_bought', limit: 50, seriesLimit: 50 }); const expS = new Map();
  for (const x of cur) { if (x.f_bought === null) continue; const k = `${x.status}|${bucketOf(x.f_bought, 'month')}`; expS.set(k, (expS.get(k) || 0) + 1); }
  assert.deepEqual(new Map(s.rows.filter((x) => x.s !== null).map((x) => [`${x.x}|${x.s}`, x.value])), expS, 'a date series is bucketed by month');
  // the Min / Max of a date is a date text in the answer (the page formats it as a date, never as milliseconds), and a real date cell in an Excel file
  const mx = await ch({ groupBy: 'record_state', metric: { agg: 'max', field: 'f_bought' } }); assert.equal(mx.metric.type, 'date'); assert.equal(mx.rows[0].value, '2025-12-31');
  const mn = await ch({ groupBy: 'record_state', metric: { agg: 'min', field: 'f_bought' } }); assert.equal(mn.rows[0].value, '2023-12-31');
  const csv = parseCsv((await RB(S.su, 'export', { sources: [S.kA], viz: 'bar', format: 'csv', chart: { groupBy: 'record_state', metric: { agg: 'max', field: 'f_bought' } } })).text); assert.deepEqual(csv[1], ['Active', '2025-12-31']);
  const px = parseCsv((await RB(S.su, 'export', { sources: [S.kA], viz: 'pivot', format: 'csv', pivot: { rows: ['record_state'], metric: { agg: 'min', field: 'f_bought' } } })).text); assert.deepEqual(px[1], ['Active', '2023-12-31']);
  const xx = (await readXlsx((await RB(S.su, 'export', { sources: [S.kA], viz: 'pivot', format: 'xlsx', pivot: { rows: ['record_state'], metric: { agg: 'min', field: 'f_bought' } } })).buf)).rows;
  assert.ok(xx[1][1] instanceof Date, 'an Excel date cell'); assert.equal(xx[1][1].toISOString().slice(0, 10), '2023-12-31');
  const pv = await okRun(S.su, { sources: [S.kA], viz: 'pivot', pivot: { rows: ['record_state'], metric: { agg: 'max', field: 'f_bought' } } }); assert.equal(pv.metric.type, 'date');
  assert.ok(pv.cells.every((c) => c.value === null || /^\d{4}-\d\d-\d\d$/.test(c.value)) && /^\d{4}-\d\d-\d\d$/.test(pv.grandTotal) && pv.rowTotals.every((t) => t.value === null || /^\d{4}-/.test(t.value)), 'pivot cells, totals and the grand total are date texts');
});

test('datetime fields: filters and buckets on known timestamps', { skip: SKIP_DB }, async () => {
  const stamps = ['2024-03-10T12:00:00Z', '2024-03-20T12:00:00Z', '2025-01-05T12:00:00Z', '2025-01-06T12:00:00Z'];
  for (const [i, id] of A.cIds.entries()) await Q('UPDATE inventory_records SET created_at = $1 WHERE id = $2', [stamps[i], id]);
  const c5 = (await q1("INSERT INTO inventory_records (page_id, data, vm_name, created_at) SELECT id, '{\"asset\":\"c5\"}', 'c5', now() - interval '3 days' FROM inventory_pages WHERE slug = $1 RETURNING id", [S.slugC])).id;
  try {
    const cnt = async (filters) => (await okRun(S.su, { sources: [S.kC], table: { columns: ['name'], pageSize: 1 }, filters })).total; const F = (op, value) => [{ field: 'created_at', op, ...(value === undefined ? {} : { value }) }];
    assert.equal(await cnt(F('on', '2024-03-10')), 1); assert.equal(await cnt(F('on', '2024-03-11')), 0); assert.equal(await cnt(F('before', '2024-03-20')), 1, 'before the day'); assert.equal(await cnt(F('after', '2024-03-20')), 3, 'after the day: not that day itself (c3, c4, c5)');
    assert.equal(await cnt(F('between', ['2024-03-20', '2025-01-05'])), 2, 'between: both days included'); assert.equal(await cnt(F('between', ['2025-01-05', '2024-03-20'])), 2, 'reversed');
    assert.equal(await cnt(F('last_days', 1)), 0); assert.equal(await cnt(F('last_days', 5)), 1, 'a rolling window: c5 only'); assert.equal(await cnt(F('last_days', 36500)), 5);
    assert.equal(await cnt(F('is_empty')), 0); assert.equal(await cnt(F('not_empty')), 5);
    const old = [{ field: 'created_at', op: 'before', value: '2026-01-01' }];
    for (const bucket of ['day', 'week', 'month', 'quarter', 'year']) {
      const r = await okRun(S.su, { sources: [S.kC], viz: 'bar', filters: old, chart: { groupBy: 'created_at', bucket, limit: 50 } }); const exp = new Map();
      for (const s of stamps) { const k = bucketOf(s.slice(0, 10), bucket); exp.set(k, (exp.get(k) || 0) + 1); }
      assert.equal(r.groupBy.type, 'datetime'); sameMap(asMap(r.rows), exp, `datetime bucket ${bucket}`);
    }
    const mx = await okRun(S.su, { sources: [S.kC], viz: 'pie', filters: old, chart: { groupBy: 'record_state', metric: { agg: 'max', field: 'created_at' } } }); assert.equal(mx.metric.type, 'datetime'); assert.equal(mx.rows[0].value, stamps[3].replace('Z', '.000Z'));
    const mn = await okRun(S.su, { sources: [S.kC], viz: 'pie', filters: old, chart: { groupBy: 'record_state', metric: { agg: 'min', field: 'created_at' } } }); assert.equal(mn.rows[0].value, stamps[0].replace('Z', '.000Z'));
    const t = await okRun(S.su, { sources: [S.kC], filters: old, table: { columns: ['name', 'created_at'], sort: { field: 'created_at', order: 'desc' } } }); assert.deepEqual(t.rows.map((x) => x.created_at), [...stamps].reverse().map((s) => s.replace('Z', '.000Z')), 'datetimes: ISO UTC, sorted');
    const bx = parseCsv((await RB(S.su, 'export', { sources: [S.kC], viz: 'pie', format: 'csv', filters: old, chart: { groupBy: 'record_state', metric: { agg: 'max', field: 'created_at' } } })).text); assert.deepEqual(bx[1], ['Active', '2025-01-06T12:00:00.000Z']);
  } finally { await Q('DELETE FROM inventory_records WHERE id = $1', [c5]); }
});

test('labels and titles that look like formulas are neutralised in both file formats', async () => {
  const slug = `rbfx-${run}`; const title = `=RB Formula ${run}`;
  const cfg = { fields: [{ key: 'asset', label: '@asset', type: 'text', role: 'name' }, { key: 'danger', label: '+Danger', type: 'text' }, { key: 'minus', label: '-1+1', type: 'number' }],
    form: { sections: [{ id: 's', title: 'a', columns: 1, items: ['asset', 'danger', 'minus'].map((key) => ({ key })) }] }, table: { columns: [{ key: 'asset' }], filters: [], pageSize: 25 } };
  const p = await api('POST', '/pages', { token: S.admin, body: { slug, title, kind: 'records', config: cfg } }); assert.equal(p.status, 201, p.text);
  assert.equal((await api('POST', `/p/${slug}/records`, { token: S.admin, body: { data: { asset: '=1+1', danger: '-2', minus: -7 } } })).status, 201);
  const cols = ['_source', 'name', 'f_danger', 'f_minus'];
  const csv = parseCsv((await RB(S.su, 'export', { sources: [`page:${slug}`], format: 'csv', table: { columns: cols } })).text);
  assert.deepEqual(csv[0], ['Source', "'@asset", "'+Danger", "'-1+1"], 'header cells'); assert.deepEqual(csv[1], [`'=RB Formula ${run}`, "'=1+1", "'-2", '-7'], 'the title in _source, text, and a real negative number');
  const { rows } = await readXlsx((await RB(S.su, 'export', { sources: [`page:${slug}`], format: 'xlsx', table: { columns: cols } })).buf); assert.deepEqual(rows[0], ['Source', "'@asset", "'+Danger", "'-1+1"]); assert.deepEqual(rows[1], [`'=RB Formula ${run}`, "'=1+1", "'-2", -7]);
  const pv = parseCsv((await RB(S.su, 'export', { sources: [`page:${slug}`], viz: 'pivot', format: 'csv', pivot: { rows: ['name'], columns: 'f_danger' } })).text); assert.deepEqual(pv[0], ["'@asset", "'-2", 'Total']); assert.deepEqual(pv[1], ["'=1+1", '1', '1']);
  assert.equal((await api('DELETE', `/pages/${p.json.id}?confirm=${slug}`, { token: S.admin })).status, 200);
});

test('paging over built-in sources is stable too (ties on the sort column)', { skip: SKIP_DB }, async () => {
  const src = ['vmware-vms', 'proxmox-vms', 'hyperv-vms'];
  const whole = await okRun(S.su, { sources: src, scope: 'all', table: { columns: ['platform', 'name'], sort: { field: 'platform', order: 'asc' }, pageSize: 500 } });
  assert.equal(whole.total, A.vmware.all + A.proxmox.all + A.hyperv.all); const ids = whole.rows.map((x) => `${x.platform}/${x.name}`); assert.equal(new Set(ids).size, ids.length);
  for (const size of [1, 2, 3, 5]) { const got = []; for (let p = 1; p <= Math.ceil(whole.total / size); p++) got.push(...(await okRun(S.su, { sources: src, scope: 'all', table: { columns: ['platform', 'name'], sort: { field: 'platform', order: 'asc' }, page: p, pageSize: size } })).rows.map((x) => `${x.platform}/${x.name}`)); assert.deepEqual(got, ids, `pages of ${size}`); }
  const nodes = await okRun(S.su, { sources: ['proxmox-nodes', 'hyperv-hosts', 'vmware-hosts'], table: { columns: ['platform', 'name'], sort: { field: 'platform', order: 'desc' }, pageSize: 2 } }); assert.equal(nodes.rows.length, 2);
});

test('a negative number in a built-in source stays a number in the CSV (an expired license)', { skip: SKIP_DB }, async () => {
  const rows = parseCsv((await RB(S.su, 'export', { sources: ['migration-hosts'], format: 'csv', table: { columns: ['name', 'license_days_left', 'license_expiry'], sort: { field: 'name', order: 'asc' } } })).text);
  const mh1 = rows.find((r) => r[0] === 'mh1'); assert.equal(mh1[1], '-5'); assert.match(mh1[2], /^\d{4}-\d\d-\d\d$/);
  const x = (await readXlsx((await RB(S.su, 'export', { sources: ['migration-hosts'], format: 'xlsx', table: { columns: ['name', 'license_days_left'] } })).buf)).rows.find((r) => r[0] === 'mh1'); assert.equal(x[1], -5);
});

test('the statement timeout is a friendly 400, never pg text (the mapper)', async () => {
  const engine = require('../src/services/reportBuilder/engine');
  const e = engine.mapDbError(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }));
  assert.equal(e.status, 400); assert.equal(e.message, 'The report took too long. Add a filter or pick fewer sources.'); assert.equal(engine.TIMEOUT_MSG, e.message); assert.ok(!/statement|cancel/i.test(e.message));
  const other = Object.assign(new Error('boom'), { code: '42P01' }); assert.equal(engine.mapDbError(other), other, 'anything else is left alone (the error handler gives a generic 500)');
  const plain = new Error('x'); assert.equal(engine.mapDbError(plain), plain); assert.equal(engine.mapDbError(null), null);
  // the error handler turns it into JSON with that message
  const errorHandler = require('../src/middleware/errorHandler'); let out = {};
  errorHandler(e, { method: 'POST', originalUrl: '/api/report-builder/run' }, { status(s) { out.status = s; return this; }, json(b) { out.body = b; return this; }, headersSent: false }, () => {}); assert.equal(out.status, 400); assert.equal(out.body.error, e.message);
  // an unexpected error is a generic 500 that says nothing about the query
  const o2 = {}; const log = console.error; console.error = () => {}; try { errorHandler(Object.assign(new Error('relation "secret_table" does not exist'), { code: '42P01' }), { method: 'POST', originalUrl: '/x' }, { status(s) { o2.status = s; return this; }, json(b) { o2.body = b; return this; }, headersSent: false }, () => {}); } finally { console.error = log; }
  assert.equal(o2.status, 500); assert.ok(!/secret_table|relation/.test(JSON.stringify(o2.body)));
});
