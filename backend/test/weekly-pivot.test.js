// End-to-end tests of Weekly Report > Pivot Table (/api/reports/weekly-pivot/...) against a running server.
//   BASE_URL=http://localhost:4000 TEST_EMAIL=... TEST_PASSWORD=... TEST_DB_NAME=inv_pivot_test npm run test:weekly-pivot
// Use a THROW-AWAY database: the tests create pages, users, roles, records and saved tables. Start the server on it (DB_NAME=inv_pivot_test) and give the same name as TEST_DB_NAME.
// Without TEST_EMAIL / TEST_PASSWORD every test is skipped. TEST_DB_NAME is optional: when it is set the tests also connect to that database (DB_HOST, DB_PORT, DB_USER, DB_PASSWORD
// as for the server; when DB_PASSWORD is not in the environment they are read from backend/.env, never the database name) to compare the pivots with plain SQL counts, to apply the
// schema file twice and to plant a table too large for the 500-row cap. Without it only the API part runs. The database name must start with "inv_" or "test".
// The tests sign in about seven times: raise RATE_LIMIT_LOGIN on the server if you run several test files in a row.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');

const BASE = process.env.BASE_URL || '';   // never defaulted: the tests write pages, users and records into the server they are given
const SUPER = { email: process.env.TEST_EMAIL, password: process.env.TEST_PASSWORD };
const DBN = process.env.TEST_DB_NAME || '';
if (DBN && !/^(inv_|test)[a-z0-9_]*$/.test(DBN)) throw new Error(`TEST_DB_NAME "${DBN}" does not look like a throw-away database (it must start with inv_ or test)`);
const SKIP_ALL = BASE && SUPER.email && SUPER.password && DBN ? false : 'needs BASE_URL, TEST_EMAIL, TEST_PASSWORD and TEST_DB_NAME (a throw-away database the server runs on)';
const SKIP_DB = SKIP_ALL || (DBN ? false : 'needs TEST_DB_NAME (a throw-away database the server runs on)');
const run = Date.now().toString(36);
const PW = 'Passw0rdOK';
const SENT = `PVSENT${run}`;   // planted in every secret: it must not turn up anywhere

let ipCounter = 0;
const uip = () => { const t = (Date.now() & 0xffffff) + (ipCounter++); return `10.${(t >> 16) & 255}.${(t >> 8) & 255}.${t & 255}`; };
const pad = (n) => String(n).padStart(2, '0');

async function api(method, p, { token, body, raw } = {}) {
  const r = await fetch(BASE + '/api' + p, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined || raw !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: raw !== undefined ? raw : (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const buf = Buffer.from(await r.arrayBuffer()); const text = buf.toString('utf8');
  let json = null; try { json = JSON.parse(text); } catch { /* a file */ }
  return { status: r.status, json, text, buf, headers: r.headers };
}
const PV = (token, method, ep, body) => api(method, `/reports/weekly-pivot${ep}`, { token, body });
const run_ = async (token, body) => { const r = await PV(token, 'POST', '/run', body); assert.equal(r.status, 200, `run ${JSON.stringify(body).slice(0, 300)} -> ${r.status} ${r.text.slice(0, 300)}`); return r.json; };

const S = {};   // shared state of the ordered tests
const D = {};   // the data planted
let pg = null;
test.after(async () => { if (pg) await pg.end().catch(() => {}); });
const Q = async (sql, params) => (await pg.query(sql, params)).rows;

// ------------------------------------------------------------------------------------------------ expectations computed independently of the server
const blank = (v) => (v === null || v === undefined || v === '' ? '(blank)' : String(v));
/** The pivot an independent computation gives for `list` (plain objects keyed like the merged fields). */
function expected(list, rowKey, colKey) {
  const rows = new Map(); const cols = new Map(); const cells = new Map();
  for (const r of list) {
    const rk = blank(r[rowKey]); const ck = colKey ? blank(r[colKey]) : null;
    rows.set(rk, (rows.get(rk) || 0) + 1);
    if (colKey) { cols.set(ck, (cols.get(ck) || 0) + 1); const k = `${rk}\u0001${ck}`; cells.set(k, (cells.get(k) || 0) + 1); }
  }
  return { rows, cols, cells, grand: list.length };
}
/** The answer of /run against `exp`: every heading, every cell (0 where nothing matches), every total. */
function checkPivot(res, exp, label) {
  assert.equal(res.grandTotal, exp.grand, `${label}: grand total`);
  assert.deepEqual([...res.rows.map((r) => r.label)].sort(), [...exp.rows.keys()].sort(), `${label}: row headings`);
  res.rows.forEach((r, i) => assert.equal(res.rowTotals[i], exp.rows.get(r.label), `${label}: total of row ${r.label}`));
  if (!res.columnField) {
    assert.deepEqual(res.columns, [], `${label}: no columns`);
    res.rows.forEach((r, i) => assert.equal(res.cells[i][0], exp.rows.get(r.label), `${label}: count of ${r.label}`));
  } else {
    assert.deepEqual([...res.columns.map((c) => c.label)].sort(), [...exp.cols.keys()].sort(), `${label}: column headings`);
    res.columns.forEach((c, j) => assert.equal(res.colTotals[j], exp.cols.get(c.label), `${label}: total of column ${c.label}`));
    res.rows.forEach((r, i) => res.columns.forEach((c, j) => assert.equal(res.cells[i][j], exp.cells.get(`${r.label}\u0001${c.label}`) || 0, `${label}: cell ${r.label} x ${c.label}`)));
  }
  assert.equal(res.rowTotals.reduce((a, b) => a + b, 0), exp.grand, `${label}: the row totals add up to the grand total`);
}
/** A small CSV reader (quotes, doubled quotes, CRLF, BOM) for the exports. */
function parseCsv(text) {
  const rows = []; let row = []; let cur = ''; let inQ = false; const s = text.replace(/^﻿/, '');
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
const ready = (t) => { if (!S.su) { t.skip('the setup did not run'); return false; } return true; };

// ------------------------------------------------------------------------------------------------ the designed pages
const aConfig = () => ({
  fields: [
    { key: 'vm_name', label: 'Machine Name', type: 'text', role: 'name' },
    { key: 'ip', label: 'IP Address', type: 'ip', role: 'ip' },
    { key: 'status', label: 'Status', type: 'select', role: 'status', options: ['Active', 'Inactive', 'Under Maintenance'] },
    { key: 'department', label: 'Department', type: 'select', role: 'department', options: ['IT', 'HR', 'Finance'] },
    { key: 'patch', label: 'Patching Type', type: 'select', role: 'patching_type', options: ['Auto', 'Manual'] },
    { key: 'patched', label: 'Last Patched', type: 'date', role: 'last_patched' },
    { key: 'cost', label: 'Cost', type: 'number' },
    { key: 'bought', label: 'Bought on', type: 'date' },
    { key: 'active', label: 'In service', type: 'boolean' },
    { key: 'env', label: 'Environment', type: 'text' },
    { key: 'notes', label: 'Notes', type: 'textarea' },
    { key: 'root_pw', label: 'Root Password', type: 'password' },
    { key: 'vault', label: 'Vault', type: 'password' },   // a password field that is not named like one
    { key: 'api_token', label: 'API token', type: 'text' },   // a text field named like a credential
    { key: 'suggest', label: 'Suggested hostname', type: 'hostname_suggest' },
  ],
  form: { sections: [{ id: 's1', title: 'All', columns: 2, items: ['vm_name', 'ip', 'status', 'department', 'patch', 'patched', 'cost', 'bought', 'active', 'env', 'notes', 'root_pw', 'vault', 'api_token'].map((key) => ({ key })) }] },
  table: { columns: [{ key: 'vm_name' }, { key: 'ip' }], filters: [], pageSize: 25, sort: { key: 'vm_name', order: 'asc' } },
});
// the same words with other types: Cost is text here (a conflict with the number of page A), Environment is text on both
const bConfig = () => ({
  fields: [
    { key: 'device', label: 'Device', type: 'text', role: 'name' },
    { key: 'address', label: 'Address', type: 'ip', role: 'ip' },
    { key: 'state', label: 'State', type: 'text', role: 'status' },
    { key: 'dept', label: 'Dept', type: 'text', role: 'department' },
    { key: 'cost', label: 'Cost (text)', type: 'text' },
    { key: 'env', label: 'Env', type: 'text' },
    { key: 'only_b', label: 'Only on B', type: 'text' },
  ],
  form: { sections: [{ id: 's1', title: 'All', columns: 1, items: ['device', 'address', 'state', 'dept', 'cost', 'env', 'only_b'].map((key) => ({ key })) }] },
  table: { columns: [{ key: 'device' }], filters: [], pageSize: 25, sort: { key: 'device', order: 'asc' } },
});
const cConfig = () => ({
  fields: [
    { key: 'asset', label: 'Asset', type: 'text', role: 'name' },
    { key: 'dept', label: 'Dept', type: 'text', role: 'department' },
    { key: 'expires', label: 'Expires', type: 'date' },
    { key: 'weight', label: 'Weight', type: 'number' },
  ],
  form: { sections: [{ id: 's1', title: 'All', columns: 1, items: ['asset', 'dept', 'expires', 'weight'].map((key) => ({ key })) }] },
  table: { columns: [{ key: 'asset' }], filters: [], pageSize: 25, sort: { key: 'asset', order: 'asc' } },
});

const ST = ['Active', 'Inactive', 'Under Maintenance']; const DP = ['IT', 'HR', 'Finance', null]; const PT = ['Auto', 'Manual', null]; const EV = ['Prod', 'Dev', null];
/** What each record is in the words of the merged fields (the expectation), and the data to post. */
function aRow(i) {
  return {
    name: i === 0 ? "=cmd|' /C calc'!A0" : i === 1 ? '+SUM(1)' : `a-${i}`, status: ST[i % 3], department: DP[i % 4], patching_type: PT[(i >> 1) % 3],
    last_patched: i % 6 === 5 ? null : `2025-${pad((i % 12) + 1)}-${pad((i % 28) + 1)}`, f_cost: i % 7 === 6 ? null : (i % 5) + (i === 8 ? 0.5 : 0), f_bought: `2024-${pad((i % 9) + 1)}-15`,
    f_active: i % 2 === 0 ? true : i % 5 === 0 ? null : false, f_env: i === 3 ? 'prod' : EV[i % 3],
  };
}
const A_CURRENT = Array.from({ length: 24 }, (_, i) => aRow(i));
const A_FORMER = [
  { name: 'dec-0', status: 'Active', department: 'IT', patching_type: 'Auto', last_patched: '2020-01-01', f_cost: 1000, f_bought: '2020-01-01', f_active: true, f_env: 'Prod' },
  { name: 'dec-1', status: 'Inactive', department: 'HR', patching_type: 'Manual', last_patched: '2020-02-02', f_cost: 2000, f_bought: '2020-02-02', f_active: false, f_env: 'Dev' },
  { name: 'dec-2', status: 'Active', department: null, patching_type: null, last_patched: null, f_cost: null, f_bought: '2020-03-03', f_active: null, f_env: null },
];
const B_ROWS = Array.from({ length: 8 }, (_, i) => ({ name: `b-${i}`, status: i % 2 ? 'Inactive' : 'Active', department: ['IT', 'HR', 'Sales'][i % 3], f_cost: ['10', 'abc', '5.5', null][i % 4], f_env: ['Prod', 'Lab'][i % 2], only_b: `ob-${i}` }));
const C_ROWS = [['c-0', 'IT', '2024-03-01', 1], ['c-1', 'Sales', '2024-03-15', 2], ['c-2', 'Sales', '2025-01-01', 3], ['c-3', null, null, null]].map(([name, department, expires, weight]) => ({ name, department, f_expires: expires, f_weight: weight }));
const C_FORMER = { name: 'c-dec', department: 'Sales', f_expires: '2019-01-01', f_weight: 9 };
// what the user sees for a value of a boolean / number field when the merged type is text (a number on one page, text on another)
const asText = (v) => (v === null || v === undefined ? null : v === true ? 'Yes' : v === false ? 'No' : String(v));
const exp = (inv, r, decom = false) => ({ inv, decom, name: r.name, status: r.status, department: r.department, patching_type: r.patching_type, last_patched: r.last_patched, f_cost: asText(r.f_cost), f_bought: r.f_bought, f_active: asText(r.f_active), f_env: r.f_env, f_expires: r.f_expires, f_weight: r.f_weight });
const live = () => [...A_CURRENT.map((r) => exp('A', r)), ...B_ROWS.map((r) => exp('B', r)), ...C_ROWS.map((r) => exp('C', r))];
const former = () => [...A_FORMER.map((r) => exp('A', r, true)), exp('C', C_FORMER, true)];
const everything = () => [...live(), ...former()];
const onlyA = (list) => list.filter((r) => r.inv === 'A');

// ------------------------------------------------------------------------------------------------ setup
test('setup: users, roles, three designed pages and their records', { skip: SKIP_ALL }, async () => {
  const l = await api('POST', '/auth/login', { body: SUPER }); assert.equal(l.status, 200, 'sign in as the superadmin'); S.su = l.json.token;
  const mkUser = async (key, role) => {
    const email = `pv${key}-${run}@example.com`;
    assert.equal((await api('POST', '/users', { token: S.su, body: { email, password: PW, role } })).status, 201);
    S[key] = (await api('POST', '/auth/login', { body: { email, password: PW } })).json.token;
  };
  S.slugA = `pva-${run}`; S.slugB = `pvb-${run}`; S.slugC = `pvc-${run}`; S.slugD = `pvd-${run}`;
  S.tA = `PV Servers ${run}`; S.tB = `PV Devices ${run}`; S.tC = `PV Assets ${run}`; S.tD = `PV Late ${run}`;
  S.kA = `page:${S.slugA}`; S.kB = `page:${S.slugB}`; S.kC = `page:${S.slugC}`; S.kD = `page:${S.slugD}`;
  await mkUser('admin', 'admin'); await mkUser('viewer', 'viewer'); await mkUser('w1', 'asset_manager'); await mkUser('w2', 'asset_manager');
  for (const [slug, title, cfg] of [[S.slugA, S.tA, aConfig()], [S.slugB, S.tB, bConfig()], [S.slugC, S.tC, cConfig()]]) {
    const p = await api('POST', '/pages', { token: S.admin, body: { slug, title, kind: 'records', config: cfg } });
    assert.equal(p.status, 201, p.text);
  }
  // a role without the Weekly Report, one with the Weekly Report and page A only (read only), one with the Weekly Report and A + B (can write)
  assert.equal((await api('POST', '/roles', { token: S.admin, body: { name: `pv_none_${run}`, pages: ['dashboard', S.kA, S.kB], can_write: true } })).status, 201);
  assert.equal((await api('POST', '/roles', { token: S.admin, body: { name: `pv_lim_${run}`, pages: ['weekly-report', S.kA], can_write: false } })).status, 201);
  assert.equal((await api('POST', '/roles', { token: S.admin, body: { name: `pv_ab_${run}`, pages: ['weekly-report', S.kA, S.kB], can_write: true } })).status, 201);
  await mkUser('none', `pv_none_${run}`); await mkUser('lim', `pv_lim_${run}`); await mkUser('ab', `pv_ab_${run}`);

  const mk = async (slug, data) => { const r = await api('POST', `/p/${slug}/records`, { token: S.admin, body: { data } }); assert.equal(r.status, 201, r.text); return r.json.id; };
  const decom = async (slug, id) => assert.equal((await api('POST', `/p/${slug}/records/${id}/decommission`, { token: S.admin, body: { reason: `Retired ${run}` } })).status, 200);
  const aData = (r) => ({ vm_name: r.name, ip: uip(), status: r.status, department: r.department, patch: r.patching_type, patched: r.last_patched, cost: r.f_cost, bought: r.f_bought, active: r.f_active, env: r.f_env, notes: `long text ${SENT}`, root_pw: `${SENT}-pw`, vault: `${SENT}-vault`, api_token: `${SENT}-token` });
  for (const r of A_CURRENT) await mk(S.slugA, aData(r));
  for (const r of A_FORMER) await decom(S.slugA, await mk(S.slugA, aData(r)));
  const del = await mk(S.slugA, { ...aData(aRow(2)), vm_name: 'deleted-one' });   // a deleted record is in no count
  assert.equal((await api('DELETE', `/p/${S.slugA}/records/${del}`, { token: S.admin })).status, 200);
  for (const r of B_ROWS) await mk(S.slugB, { device: r.name, address: uip(), state: r.status, dept: r.department, cost: r.f_cost, env: r.f_env, only_b: r.only_b });
  for (const r of C_ROWS) await mk(S.slugC, { asset: r.name, dept: r.department, expires: r.f_expires, weight: r.f_weight });
  await decom(S.slugC, await mk(S.slugC, { asset: C_FORMER.name, dept: C_FORMER.department, expires: C_FORMER.f_expires, weight: C_FORMER.f_weight }));
  S.created = [];   // ids of the saved tables to remove at the end
});

test('database tier: the server runs on the throw-away database', { skip: SKIP_DB }, async () => {
  const { Client } = require('pg');
  const env = { ...process.env };
  if (!env.DB_PASSWORD) { try { const f = path.join(__dirname, '..', '.env'); const cfg = require('dotenv').parse(fs.readFileSync(f)); for (const k of ['DB_HOST', 'DB_PORT', 'DB_USER', 'DB_PASSWORD']) if (env[k] === undefined && cfg[k] !== undefined) env[k] = cfg[k]; } catch { /* no .env: the defaults below */ } }
  const client = new Client({ host: env.DB_HOST || 'localhost', port: parseInt(env.DB_PORT, 10) || 5432, user: env.DB_USER || 'postgres', password: env.DB_PASSWORD || '', database: DBN });
  await client.connect();
  pg = client;
  assert.equal((await Q('SELECT current_database() AS d'))[0].d, DBN);
  const probe = await Q('SELECT count(*)::int AS n FROM inventory_records r JOIN inventory_pages p ON p.id = r.page_id WHERE p.slug = $1', [S.slugA]);
  assert.equal(probe[0].n, A_CURRENT.length + A_FORMER.length + 1, 'the server is not running on TEST_DB_NAME: refusing to go on');
});

// ------------------------------------------------------------------------------------------------ access
test('access: every endpoint needs the Weekly Report page; no token is 401', { skip: SKIP_ALL }, async (t) => {
  if (!ready(t)) return;
  const calls = [['GET', '/inventories'], ['POST', '/fields', {}], ['POST', '/values', { field: 'department' }], ['POST', '/run', { rows: 'department' }], ['POST', '/export', { rows: 'department' }],
    ['GET', '/tables'], ['POST', '/tables', { name: 'x', config: { rows: 'department' } }], ['PUT', '/tables/1', { name: 'x' }], ['DELETE', '/tables/1'], ['GET', '/tables/1/run'], ['GET', '/tables/1/export']];
  for (const [m, ep, body] of calls) {
    const none = await PV(S.none, m, ep, body); assert.equal(none.status, 403, `${m} ${ep} without the page: ${none.text}`);
    const anon = await PV(undefined, m, ep, body); assert.equal(anon.status, 401, `${m} ${ep} without a token`);
  }
});

test('inventories: the list follows the user\'s page access and is read live', { skip: SKIP_ALL }, async (t) => {
  if (!ready(t)) return;
  const keys = (j) => j.inventories.map((i) => i.key);
  const su = (await PV(S.su, 'GET', '/inventories')).json;
  for (const k of [S.kA, S.kB, S.kC]) assert.ok(keys(su).includes(k), `${k} is listed`);
  assert.deepEqual(Object.keys(su.inventories[0]).sort(), ['description', 'key', 'label', 'slug']);
  assert.equal(su.inventories.find((i) => i.key === S.kA).label, S.tA);
  const lim = (await PV(S.lim, 'GET', '/inventories')).json;
  assert.deepEqual(keys(lim), [S.kA], 'a user with page A only sees page A');
  const ab = (await PV(S.ab, 'GET', '/inventories')).json;
  assert.deepEqual(keys(ab).filter((k) => k.includes(run)), [S.kA, S.kB]);
  // a page created AFTER the server started (and after the lists above) shows up by itself, with no restart and no change anywhere
  assert.ok(!keys(su).includes(S.kD));
  const p = await api('POST', '/pages', { token: S.admin, body: { slug: S.slugD, title: S.tD, kind: 'records', config: cConfig() } });
  assert.equal(p.status, 201, p.text);
  assert.ok(keys((await PV(S.su, 'GET', '/inventories')).json).includes(S.kD), 'the new page is listed');
  assert.ok(keys((await PV(S.viewer, 'GET', '/inventories')).json).includes(S.kD), 'a role that gets every designed page gets it too');
  assert.ok(!keys((await PV(S.lim, 'GET', '/inventories')).json).includes(S.kD), 'a role with a fixed list does not');
  const r = await api('POST', `/p/${S.slugD}/records`, { token: S.admin, body: { data: { asset: 'late-1', dept: 'IT', expires: '2025-05-05', weight: 4 } } });
  assert.equal(r.status, 201, r.text);
  const all = await run_(S.su, { rows: '_source' });   // "all inventories" includes the new page at once
  assert.ok(all.rows.some((x) => x.label === S.tD && all.rowTotals[all.rows.indexOf(x)] === 1), 'its record is counted');
  D.lateRecord = r.json.id;
});

test('fields: merged by key with the first label, typed, never a password or a long text', { skip: SKIP_ALL }, async (t) => {
  if (!ready(t)) return;
  const f = await PV(S.su, 'POST', '/fields', { inventories: [S.kA, S.kB, S.kC] });
  assert.equal(f.status, 200, f.text);
  assert.deepEqual(f.json.inventories.map((i) => i.key), [S.kA, S.kB, S.kC]);
  const by = new Map(f.json.fields.map((x) => [x.key, x]));
  assert.equal(f.json.fields[0].key, '_source'); assert.equal(f.json.fields[0].label, 'Inventory'); assert.equal(by.get('_source').filterable, false);
  assert.deepEqual(f.json.fields.slice(1, 7).map((x) => x.key), ['name', 'ip', 'status', 'department', 'patching_type', 'last_patched'], 'the common fields come first, in the usual order');
  assert.equal(by.get('name').label, 'Machine Name', 'the label of the first page');
  assert.equal(by.get('department').label, 'Department'); assert.equal(by.get('department').inventories, 3); assert.equal(by.get('department').partial, false);
  assert.equal(by.get('patching_type').partial, true); assert.equal(by.get('patching_type').inventories, 1);
  assert.equal(by.get('last_patched').type, 'date'); assert.equal(by.get('f_bought').type, 'date'); assert.equal(by.get('f_active').type, 'boolean');
  assert.equal(by.get('f_cost').type, 'text', 'number on one page, text on another: text'); assert.equal(by.get('f_cost').label, 'Cost');
  assert.equal(by.get('f_env').label, 'Environment'); assert.equal(by.get('f_env').inventories, 2);
  assert.equal(by.get('f_weight').type, 'number'); assert.equal(by.get('f_only_b').inventories, 1);
  for (const gone of ['f_root_pw', 'f_vault', 'f_suggest', 'f_notes', 'f_api_token']) assert.ok(!by.has(gone), `${gone} is not offered`);
  assert.ok(!f.text.includes(SENT), 'no secret anywhere in the answer');
  for (const x of f.json.fields) assert.deepEqual(Object.keys(x).sort(), ['filterable', 'inventories', 'key', 'label', 'partial', 'type']);
  // one inventory only: its own fields
  const a = (await PV(S.su, 'POST', '/fields', { inventories: [S.kA] })).json;
  assert.ok(!a.fields.some((x) => x.key === 'f_only_b' || x.key === 'f_weight')); assert.equal(a.fields.find((x) => x.key === 'f_cost').type, 'number');
  assert.equal(a.fields.find((x) => x.key === 'department').partial, false);
  // no inventories named: all the user may open
  const lim = (await PV(S.lim, 'POST', '/fields', {})).json;
  assert.deepEqual(lim.inventories.map((i) => i.key), [S.kA]); assert.ok(!lim.fields.some((x) => x.key === 'f_only_b'), 'the fields of a page the user cannot open are not listed');
  // errors
  assert.equal((await PV(S.su, 'POST', '/fields', { inventories: 'x' })).status, 400);
  assert.equal((await PV(S.su, 'POST', '/fields', { inventories: ['nope'] })).status, 400);
  assert.equal((await PV(S.su, 'POST', '/fields', { inventories: ['page:no-such-page-xyz'] })).status, 400);
  assert.equal((await PV(S.lim, 'POST', '/fields', { inventories: [S.kB] })).status, 403, 'a page the user cannot open is refused');
});

// ------------------------------------------------------------------------------------------------ running
test('run: rows only, rows and columns, swapped; totals match an independent count', { skip: SKIP_ALL }, async (t) => {
  if (!ready(t)) return;
  const inv = [S.kA, S.kB, S.kC];
  const rowsOnly = await run_(S.su, { inventories: inv, rows: 'department' });
  assert.equal(rowsOnly.viz, 'pivot'); assert.equal(rowsOnly.columnField, null); assert.equal(rowsOnly.rowField.label, 'Department'); assert.equal(rowsOnly.mode, 'count');
  checkPivot(rowsOnly, expected(live(), 'department'), 'department');
  assert.deepEqual(rowsOnly.inventories.map((i) => i.key), inv); assert.deepEqual(rowsOnly.skipped, { hidden: 0, missing: 0 }); assert.equal(rowsOnly.pct, null);
  assert.equal(rowsOnly.rows[rowsOnly.rows.length - 1].label, '(blank)', 'the blank group is its own row, last');

  const both = await run_(S.su, { inventories: inv, rows: 'department', columns: 'status' });
  checkPivot(both, expected(live(), 'department', 'status'), 'department x status');
  const swapped = await run_(S.su, { inventories: inv, rows: 'status', columns: 'department' });
  checkPivot(swapped, expected(live(), 'status', 'department'), 'status x department');
  // a swap turns every cell around
  both.rows.forEach((r, i) => both.columns.forEach((c, j) => assert.equal(swapped.cells[swapped.rows.findIndex((x) => x.label === c.label)][swapped.columns.findIndex((x) => x.label === r.label)], both.cells[i][j])));
  assert.equal(swapped.grandTotal, both.grandTotal);

  // no inventories named = every inventory the user may open (A, B, C and the page made later)
  const all = await run_(S.su, { rows: 'department' });
  assert.ok(all.grandTotal >= live().length + 1);
  // a field only some pages have: the others count as blank
  checkPivot(await run_(S.su, { inventories: inv, rows: 'patching_type' }), expected(live(), 'patching_type'), 'patching type (only on page A)');
  // field types: boolean as Yes / No, number as text where the pages disagree, a date as its month
  checkPivot(await run_(S.su, { inventories: [S.kA], rows: 'f_active' }), (() => { const e = expected(onlyA(live()), 'f_active'); return e; })(), 'in service');
  const yn = await run_(S.su, { inventories: [S.kA], rows: 'f_active' });
  assert.deepEqual([...yn.rows.map((r) => r.label)].sort(), ['(blank)', 'No', 'Yes']);
  checkPivot(await run_(S.su, { inventories: inv, rows: 'f_cost' }), expected(live(), 'f_cost'), 'cost (number and text)');
  checkPivot(await run_(S.su, { inventories: inv, rows: '_source', columns: 'status' }), expected(live().map((r) => ({ ...r, _source: { A: S.tA, B: S.tB, C: S.tC }[r.inv] })), '_source', 'status'), 'inventory x status');
  // one big number: 1 + 1 + ... = the count of SQL
  assert.equal(rowsOnly.grandTotal, live().length);
});

test('run: the mode, % of all and the percentage column', { skip: SKIP_ALL }, async (t) => {
  if (!ready(t)) return;
  const base = { inventories: [S.kA], rows: 'department', columns: 'patching_type' };
  const counts = await run_(S.su, base);
  const pctMode = await run_(S.su, { ...base, mode: 'percent' });
  assert.equal(pctMode.mode, 'percent'); assert.deepEqual(pctMode.cells, counts.cells, 'the counts stay exact whatever the mode');
  const exp_ = expected(onlyA(live()), 'department', 'patching_type');
  checkPivot(pctMode, exp_, 'percent mode counts');
  // numerator / denominator math: Auto / (Auto + Manual) per row and for the total row
  const withPct = await run_(S.su, { ...base, percentage: { numerators: ['Auto'], denominators: ['Auto', 'Manual'] } });
  assert.equal(withPct.pct.label, '%'); assert.deepEqual(withPct.pct.missing, []);
  const cell = (r, c) => exp_.cells.get(`${r}\u0001${c}`) || 0;
  withPct.rows.forEach((r, i) => {
    const n = cell(r.label, 'Auto'); const d = n + cell(r.label, 'Manual');
    assert.equal(withPct.pct.rows[i], d > 0 ? Math.round((n * 1e8) / d) / 1e6 : null, `% of ${r.label}`);
  });
  const tn = exp_.cols.get('Auto'); const td = tn + exp_.cols.get('Manual');
  assert.equal(withPct.pct.total, Math.round((tn * 1e8) / td) / 1e6);
  // several columns on each side are added up; an empty denominator gives null (a dash on screen)
  const multi = await run_(S.su, { ...base, percentage: { numerators: ['Auto', '(blank)'], denominators: ['Manual'] } });
  multi.rows.forEach((r, i) => { const d = cell(r.label, 'Manual'); const n = cell(r.label, 'Auto') + cell(r.label, '(blank)'); assert.equal(multi.pct.rows[i], d > 0 ? Math.round((n * 1e8) / d) / 1e6 : null); });
  const none = await run_(S.su, { ...base, percentage: { numerators: ['Auto'], denominators: ['No such column'] } });
  assert.ok(none.pct.rows.every((v) => v === null) && none.pct.total === null, 'no denominator: nothing to divide by');
  assert.deepEqual(none.pct.missing, ['No such column']); assert.ok(none.notes.some((n) => n.includes('No such column')));
  // only one side given, or no column field: no extra column
  assert.equal((await run_(S.su, { ...base, percentage: { numerators: ['Auto'], denominators: [] } })).pct, null);
  assert.equal((await run_(S.su, { inventories: [S.kA], rows: 'department', percentage: { numerators: ['Auto'], denominators: ['Manual'] } })).pct, null);
});

test('run: filters (AND between fields, OR between the values of one), blanks, other field types', { skip: SKIP_ALL }, async (t) => {
  if (!ready(t)) return;
  const inv = [S.kA, S.kB, S.kC];
  const f = (field, values) => ({ field, values });
  const where = (list, preds) => list.filter((r) => preds.every((p) => p(r)));
  const isIn = (key, vals) => (r) => vals.map((v) => v.toLowerCase()).includes(blank(r[key]).toLowerCase());
  // OR within one field
  checkPivot(await run_(S.su, { inventories: inv, rows: 'department', filters: [f('status', ['Active', 'Inactive'])] }), expected(where(live(), [isIn('status', ['Active', 'Inactive'])]), 'department'), 'status in (Active, Inactive)');
  // AND across fields
  checkPivot(await run_(S.su, { inventories: inv, rows: 'department', columns: 'status', filters: [f('status', ['Active', 'Inactive']), f('department', ['IT', 'Sales'])] }),
    expected(where(live(), [isIn('status', ['Active', 'Inactive']), isIn('department', ['IT', 'Sales'])]), 'department', 'status'), 'status and department');
  // the blank value, alone and with others
  checkPivot(await run_(S.su, { inventories: inv, rows: 'status', filters: [f('department', ['(blank)'])] }), expected(where(live(), [isIn('department', ['(blank)'])]), 'status'), 'department is blank');
  checkPivot(await run_(S.su, { inventories: inv, rows: 'status', filters: [f('department', ['(blank)', 'HR'])] }), expected(where(live(), [isIn('department', ['(blank)', 'HR'])]), 'status'), 'department blank or HR');
  // a field the page does not have counts as blank on that page
  checkPivot(await run_(S.su, { inventories: inv, rows: '_source', filters: [f('patching_type', ['(blank)'])] }), expected(where(live(), [isIn('patching_type', ['(blank)'])]).map((r) => ({ ...r, _source: { A: S.tA, B: S.tB, C: S.tC }[r.inv] })), '_source'), 'patching type blank (pages without it)');
  // text compares ignore the letter case ("prod" and "Prod" are the same value of the filter)
  checkPivot(await run_(S.su, { inventories: inv, rows: 'status', filters: [f('f_env', ['PROD'])] }), expected(where(live(), [isIn('f_env', ['prod'])]), 'status'), 'environment is PROD');
  // other field types: boolean, number (as text where pages disagree), date
  checkPivot(await run_(S.su, { inventories: [S.kA], rows: 'department', filters: [f('f_active', ['Yes'])] }), expected(where(onlyA(live()), [isIn('f_active', ['Yes'])]), 'department'), 'in service = Yes');
  checkPivot(await run_(S.su, { inventories: [S.kA], rows: 'status', filters: [f('f_active', ['No', '(blank)'])] }), expected(where(onlyA(live()), [isIn('f_active', ['No', '(blank)'])]), 'status'), 'in service = No or blank');
  checkPivot(await run_(S.su, { inventories: inv, rows: 'status', filters: [f('f_cost', ['1', '3.5', 'abc'])] }), expected(where(live(), [isIn('f_cost', ['1', '3.5', 'abc'])]), 'status'), 'cost in (1, 3.5, abc)');
  checkPivot(await run_(S.su, { inventories: [S.kA], rows: 'status', filters: [f('f_cost', ['3'])] }), expected(where(onlyA(live()), [isIn('f_cost', ['3'])]), 'status'), 'cost = 3 (a number field)');
  checkPivot(await run_(S.su, { inventories: [S.kA], rows: 'status', filters: [f('last_patched', ['2025-03-03', '(blank)'])] }), expected(where(onlyA(live()), [isIn('last_patched', ['2025-03-03', '(blank)'])]), 'status'), 'last patched on a day, or blank');
  // a filter without a value restricts nothing; no match gives an empty table, not an error
  checkPivot(await run_(S.su, { inventories: inv, rows: 'department', filters: [f('status', [])] }), expected(live(), 'department'), 'an empty filter');
  const nothing = await run_(S.su, { inventories: inv, rows: 'department', filters: [f('status', ['No such status'])] });
  assert.equal(nothing.grandTotal, 0); assert.deepEqual(nothing.rows, []);
  // a value that looks like SQL or a pattern is only a value
  const weird = await run_(S.su, { inventories: inv, rows: 'department', filters: [f('name', ["x'); DROP TABLE users;--", '%', '_'])] });
  assert.equal(weird.grandTotal, 0);
  assert.ok((await PV(S.su, 'GET', '/tables')).status === 200, 'the database is fine');
});

test('run: include decommissioned', { skip: SKIP_ALL }, async (t) => {
  if (!ready(t)) return;
  const inv = [S.kA, S.kB, S.kC];
  const cur = await run_(S.su, { inventories: inv, rows: 'status' });
  const all = await run_(S.su, { inventories: inv, rows: 'status', includeDecommissioned: true });
  checkPivot(cur, expected(live(), 'status'), 'current only'); checkPivot(all, expected(everything(), 'status'), 'with the decommissioned');
  assert.equal(all.includeDecommissioned, true); assert.equal(all.grandTotal, cur.grandTotal + former().length);
  // the decommissioned ones can be told apart
  assert.ok(!(await run_(S.su, { inventories: inv, rows: 'department', filters: [{ field: 'name', values: ['dec-0'] }] })).grandTotal);
  assert.equal((await run_(S.su, { inventories: inv, rows: 'department', includeDecommissioned: true, filters: [{ field: 'name', values: ['dec-0'] }] })).grandTotal, 1);
  const state = await run_(S.su, { inventories: inv, rows: 'record_state', includeDecommissioned: true });
  assert.deepEqual(state.rows.map((r) => [r.label, state.rowTotals[state.rows.indexOf(r)]]).sort(), [['Active', live().length], ['Decommissioned', former().length]].sort());
  // a deleted record is never counted
  assert.ok(!(await run_(S.su, { inventories: inv, rows: 'name', includeDecommissioned: true, filters: [{ field: 'name', values: ['deleted-one'] }] })).grandTotal);
  // the filter values follow the setting too
  const vals = async (inc) => (await PV(S.su, 'POST', '/values', { inventories: inv, field: 'name', q: 'dec-', includeDecommissioned: inc })).json.values.map((v) => v.value);
  assert.deepEqual(await vals(false), []); assert.deepEqual((await vals(true)).sort(), ['dec-0', 'dec-1', 'dec-2']);
});

test('run: a date field groups by day, week, month (the default), quarter or year', { skip: SKIP_ALL }, async (t) => {
  if (!ready(t)) return;
  const A = onlyA(live());
  const bucketOf = (d, b) => {
    if (d === null) return '(blank)';
    const tt = new Date(`${d}T00:00:00Z`);
    if (b === 'week') { tt.setUTCDate(tt.getUTCDate() - ((tt.getUTCDay() + 6) % 7)); return tt.toISOString().slice(0, 10); }
    if (b === 'day') return d;
    if (b === 'month') return d.slice(0, 7);
    if (b === 'year') return d.slice(0, 4);
    return `${d.slice(0, 4)} Q${Math.floor((Number(d.slice(5, 7)) - 1) / 3) + 1}`;
  };
  const dflt = await run_(S.su, { inventories: [S.kA], rows: 'last_patched' });
  assert.equal(dflt.bucket, 'month', 'a date groups by month unless told otherwise'); assert.equal(dflt.rowField.type, 'date');
  for (const b of ['day', 'week', 'month', 'quarter', 'year']) {
    const res = await run_(S.su, { inventories: [S.kA], rows: 'last_patched', bucket: b });
    assert.equal(res.bucket, b);
    checkPivot(res, expected(A.map((r) => ({ ...r, last_patched: bucketOf(r.last_patched, b) })), 'last_patched'), `last patched by ${b}`);
  }
  // a date as the columns, with a text field as the rows
  const cols = await run_(S.su, { inventories: [S.kA], rows: 'status', columns: 'f_bought', bucket: 'quarter' });
  checkPivot(cols, expected(A.map((r) => ({ ...r, f_bought: bucketOf(r.f_bought, 'quarter') })), 'status', 'f_bought'), 'bought by quarter');
  assert.ok(cols.columns.every((c) => /^\d{4} Q[1-4]$/.test(c.label)));
  // the key of a date column is the first day of its period (what the percentage picks)
  assert.ok(cols.columns.every((c) => /^\d{4}-\d{2}-\d{2}$/.test(c.key)));
  // the bucket is ignored when no date is used
  assert.equal((await run_(S.su, { inventories: [S.kA], rows: 'status', bucket: 'year' })).bucket, null);
  // a datetime field works too
  const created = await run_(S.su, { inventories: [S.kA], rows: 'created_at', bucket: 'year' });
  assert.equal(created.grandTotal, A.length);
});

test('run: bad requests are refused with a clear 400 and the database is untouched', { skip: SKIP_ALL }, async (t) => {
  if (!ready(t)) return;
  const bad = async (body, re) => { const r = await PV(S.su, 'POST', '/run', body); assert.equal(r.status, 400, JSON.stringify(body).slice(0, 200) + ' -> ' + r.text.slice(0, 200)); if (re) assert.match(r.json.error, re); return r.json.error; };
  await bad({}, /Rows/); await bad({ rows: '' }, /Rows/); await bad({ rows: 5 }, /field key/); await bad({ rows: 'name; DROP TABLE users' }, /field key/);
  await bad({ rows: 'no_such_field' }, /not available/); await bad({ rows: 'department', columns: 'no_such_field' }, /not available/);
  await bad({ rows: 'department', columns: 'department' }, /different/); await bad({ rows: 'f_notes' }, /not available/); await bad({ rows: 'f_root_pw' }, /not available/);
  await bad({ rows: 'department', mode: 'pie' }, /mode/); await bad({ rows: 'department', bucket: 'decade' }, /grouping/); await bad({ rows: 'department', includeDecommissioned: 'yes' }, /true or false/);
  await bad({ rows: 'department', filters: 'x' }, /list/); await bad({ rows: 'department', filters: [{ field: 'status', values: 'Active' }] }, /list/); await bad({ rows: 'department', filters: [5] }, /object/);
  await bad({ rows: 'department', filters: [{ field: 'status', values: ['a'] }, { field: 'status', values: ['b'] }] }, /once/);
  await bad({ rows: 'department', filters: [{ field: '_source', values: ['x'] }] }, /not available/); await bad({ rows: 'department', filters: [{ field: 'nope', values: ['x'] }] }, /not available/);
  await bad({ rows: 'department', filters: [{ field: 'status', values: ['x'.repeat(501)] }] }, /too long/); await bad({ rows: 'department', filters: [{ field: 'status', values: Array.from({ length: 201 }, (_, i) => `v${i}`) }] }, /at most 200/);
  await bad({ rows: 'department', filters: Array.from({ length: 13 }, (_, i) => ({ field: i === 0 ? 'status' : `f_x${i}`, values: ['a'] })) }, /at most 12|not available|once/);
  await bad({ rows: 'department', percentage: 5 }, /object/); await bad({ rows: 'department', columns: 'status', percentage: { numerators: 'Auto' } }, /list/);
  await bad({ rows: 'department', inventories: 'x' }, /list/); await bad({ rows: 'department', inventories: ['nope'] }, /page key/); await bad({ rows: 'department', inventories: ['page:no-such-page-xyz'] }, /no inventory/i);
  await bad({ rows: 'department', inventories: Array.from({ length: 101 }, (_, i) => `page:p${i + 10}`) }, /at most 100/);
  assert.equal((await PV(S.su, 'POST', '/run', { rows: 'department', inventories: [S.kA, S.kA] })).status, 200, 'a page named twice counts once');
  const raw = await api('POST', '/reports/weekly-pivot/run', { token: S.su, raw: '[1,2]' }); assert.equal(raw.status, 400);
  const broken = await api('POST', '/reports/weekly-pivot/run', { token: S.su, raw: '{"rows":' }); assert.equal(broken.status, 400);
  assert.equal((await PV(S.su, 'POST', '/values', { field: 'no_such' })).status, 400); assert.equal((await PV(S.su, 'POST', '/values', { field: '_source' })).status, 400);
  assert.equal((await PV(S.su, 'POST', '/values', { field: 'status', includeDecommissioned: 'x' })).status, 400); assert.equal((await PV(S.su, 'POST', '/values', { field: 'status', q: 'x'.repeat(101) })).status, 400);
  assert.equal((await PV(S.su, 'POST', '/export', { rows: 'department', format: 'pdf' })).status, 400);
  assert.equal((await PV(S.su, 'GET', '/tables')).status, 200);
});

test('values: the values of a field for the chosen inventories, with counts and the blank first', { skip: SKIP_ALL }, async (t) => {
  if (!ready(t)) return;
  const inv = [S.kA, S.kB, S.kC];
  const v = async (body) => { const r = await PV(S.su, 'POST', '/values', body); assert.equal(r.status, 200, r.text); return r.json; };
  const counts = (list, key) => { const m = new Map(); for (const r of list) m.set(blank(r[key]), (m.get(blank(r[key])) || 0) + 1); return m; };
  const dept = await v({ inventories: inv, field: 'department' });
  const e = counts(live(), 'department');
  assert.deepEqual(dept.values.map((x) => x.value).sort(), [...e.keys()].sort()); for (const x of dept.values) assert.equal(x.count, e.get(x.value), `count of ${x.value}`);
  assert.equal(dept.values[0].value, '(blank)', 'blank first'); assert.equal(dept.truncated, false);
  // the values of the chosen inventories only
  assert.ok(!(await v({ inventories: [S.kA], field: 'department' })).values.some((x) => x.value === 'Sales'));
  assert.ok((await v({ inventories: [S.kC], field: 'department' })).values.some((x) => x.value === 'Sales'));
  // search narrows (a % or _ in it is plain text)
  assert.deepEqual((await v({ inventories: inv, field: 'status', q: 'maint' })).values.map((x) => x.value), ['Under Maintenance']);
  assert.deepEqual((await v({ inventories: inv, field: 'status', q: '%' })).values, []);
  // other types are listed as text: yes / no, numbers, dates
  assert.deepEqual((await v({ inventories: [S.kA], field: 'f_active' })).values.map((x) => x.value).sort(), ['(blank)', 'No', 'Yes']);
  assert.ok((await v({ inventories: [S.kA], field: 'f_cost' })).values.some((x) => x.value === '3.5'));
  assert.ok((await v({ inventories: [S.kA], field: 'last_patched' })).values.every((x) => x.value === '(blank)' || /^\d{4}-\d{2}-\d{2}$/.test(x.value)));
  // a field only some pages have: the others add a blank
  const only = await v({ inventories: [S.kA, S.kB], field: 'f_only_b' });
  assert.equal(only.values[0].value, '(blank)'); assert.equal(only.values[0].count, live().filter((r) => r.inv === 'A').length);
  // nothing listed for a user who has no such inventory, never a value of a page they cannot open
  assert.equal((await PV(S.lim, 'POST', '/values', { inventories: [S.kC], field: 'department' })).status, 403);
  const limDept = (await PV(S.lim, 'POST', '/values', { field: 'department' })).json.values.map((x) => x.value);
  assert.ok(!limDept.includes('Sales'), 'a value that exists on pages the user cannot open is not listed');
});

// ------------------------------------------------------------------------------------------------ export
test('export: CSV and XLSX carry the exact numbers; text that looks like a formula is made safe', { skip: SKIP_ALL }, async (t) => {
  if (!ready(t)) return;
  const inv = [S.kA];
  const body = { inventories: inv, rows: 'department', columns: 'patching_type', percentage: { numerators: ['Auto'], denominators: ['Auto', 'Manual'] } };
  const res = await run_(S.su, body);
  const csv = await PV(S.su, 'POST', '/export', { ...body, format: 'csv' });
  assert.equal(csv.status, 200); assert.match(csv.headers.get('content-type'), /text\/csv/); assert.match(csv.headers.get('content-disposition'), /attachment; filename="weekly-pivot-department-by-patching-type-\d{4}-\d{2}-\d{2}\.csv"/);
  assert.ok(csv.text.startsWith('﻿'), 'a byte order mark, so Excel reads UTF-8');
  const rows = parseCsv(csv.text);
  assert.deepEqual(rows[0], ['Department', ...res.columns.map((c) => c.label), 'Total', '%']);
  assert.equal(rows.length, res.rows.length + 2);
  res.rows.forEach((r, i) => { assert.deepEqual(rows[1 + i].slice(0, 1 + res.columns.length + 1), [r.label, ...res.cells[i].map(String), String(res.rowTotals[i])]); assert.equal(rows[1 + i][rows[1 + i].length - 1], res.pct.rows[i] === null ? '' : String(res.pct.rows[i])); });
  assert.deepEqual(rows[rows.length - 1], ['Total', ...res.colTotals.map(String), String(res.grandTotal), String(res.pct.total)]);
  // % of all: every number is a share of the grand total, not rounded to the one decimal of the screen
  const pc = await PV(S.su, 'POST', '/export', { ...body, mode: 'percent', format: 'csv' });
  const pr = parseCsv(pc.text);
  assert.equal(pr[0][0], 'Department (% of all)');
  res.rows.forEach((r, i) => res.columns.forEach((c, j) => assert.equal(Number(pr[1 + i][1 + j]), Math.round((res.cells[i][j] * 1e8) / res.grandTotal) / 1e6)));
  assert.equal(Number(pr[pr.length - 1][1 + res.columns.length]), 100);
  assert.ok(pr.slice(1).some((r) => r.slice(1).some((x) => /\.\d{3,}/.test(x))), 'the file keeps more than the one decimal of the screen');
  // rows only
  const one = parseCsv((await PV(S.su, 'POST', '/export', { inventories: inv, rows: 'status', format: 'csv' })).text);
  assert.deepEqual(one[0], ['Status', 'Count']); assert.deepEqual(one[one.length - 1], ['Total', String(onlyA(live()).length)]);
  // XLSX: numbers are numbers
  const x = await PV(S.su, 'POST', '/export', { ...body, format: 'xlsx' });
  assert.equal(x.status, 200); assert.match(x.headers.get('content-type'), /spreadsheetml/); assert.ok(x.buf.slice(0, 2).toString() === 'PK');
  const xl = await readXlsx(x.buf);
  assert.deepEqual(xl.rows[0], ['Department', ...res.columns.map((c) => c.label), 'Total', '%']);
  res.rows.forEach((r, i) => { const row = xl.rows[1 + i]; assert.equal(row[0], r.label); res.cells[i].forEach((n, j) => assert.strictEqual(row[1 + j], n)); assert.strictEqual(row[1 + res.columns.length], res.rowTotals[i]); });
  assert.strictEqual(xl.rows[xl.rows.length - 1][1 + res.columns.length], res.grandTotal);
  // text that starts like a formula is neutralised in both files (a record named =cmd|... and +SUM(1))
  const names = { inventories: [S.kA], rows: 'name' };
  const cn = await PV(S.su, 'POST', '/export', { ...names, format: 'csv' });
  assert.ok(cn.text.includes("'=cmd|' /C calc'!A0") && cn.text.includes("'+SUM(1)"), 'CSV: a leading quote');
  assert.ok(!/^=cmd|(^|\n)[=+@-]/.test(cn.text.replace(/^﻿/, '')), 'CSV: no line starts like a formula');
  const xn = await readXlsx((await PV(S.su, 'POST', '/export', { ...names, format: 'xlsx' })).buf);
  const col0 = xn.rows.map((r) => r[0]);
  assert.ok(col0.includes("'=cmd|' /C calc'!A0") && col0.includes("'+SUM(1)"), 'XLSX: a leading quote');
  assert.ok(xn.rows.every((r) => !(r[0] && typeof r[0] === 'object' && r[0].formula)), 'XLSX: no formula cell');
  assert.ok(!cn.text.includes(SENT));
});

// ------------------------------------------------------------------------------------------------ access to the data
test('access: a viewer without write permission can run, list and export; a user never sees an inventory they cannot open', { skip: SKIP_ALL }, async (t) => {
  if (!ready(t)) return;
  // read-only user: everything that only reads works
  for (const tok of [S.viewer, S.lim]) {
    assert.equal((await PV(tok, 'GET', '/inventories')).status, 200); assert.equal((await PV(tok, 'POST', '/fields', {})).status, 200);
    assert.equal((await PV(tok, 'POST', '/values', { field: 'status' })).status, 200); assert.equal((await PV(tok, 'POST', '/run', { rows: 'status' })).status, 200);
    assert.equal((await PV(tok, 'POST', '/export', { rows: 'status', format: 'csv' })).status, 200); assert.equal((await PV(tok, 'GET', '/tables')).status, 200);
  }
  // ... and nothing that writes
  assert.equal((await PV(S.viewer, 'POST', '/tables', { name: `x ${run}`, config: { rows: 'status' } })).status, 403);
  assert.equal((await PV(S.viewer, 'PUT', '/tables/1', { name: 'x' })).status, 403); assert.equal((await PV(S.viewer, 'DELETE', '/tables/1')).status, 403);
  // the limited user (page A only): a count of "all inventories" is the count of A
  const lim = await run_(S.lim, { rows: 'status' });
  checkPivot(lim, expected(onlyA(live()), 'status'), 'all inventories, as the user who can open page A only');
  assert.deepEqual(lim.inventories.map((i) => i.key), [S.kA]);
  const limAll = await run_(S.lim, { rows: 'status', includeDecommissioned: true });
  checkPivot(limAll, expected(onlyA(everything()), 'status'), 'with the decommissioned');
  for (const ex of [{ inventories: [S.kB] }, { inventories: [S.kA, S.kC] }]) {
    const r = await PV(S.lim, 'POST', '/run', { rows: 'status', ...ex }); assert.equal(r.status, 403, r.text);
    assert.ok(!/Sales|Devices|Assets/.test(r.text) && !r.text.includes(S.tB) && !r.text.includes(S.tC), 'the refusal does not name or describe the other pages');
    assert.equal((await PV(S.lim, 'POST', '/export', { rows: 'status', format: 'csv', ...ex })).status, 403);
  }
  const text = JSON.stringify([lim, limAll, (await PV(S.lim, 'POST', '/fields', {})).json, (await PV(S.lim, 'POST', '/values', { field: 'department' })).json, (await PV(S.lim, 'GET', '/inventories')).json]);
  assert.ok(!/ob-\d|"b-\d|"c-\d|f_only_b/.test(text), 'no value or field of B or C anywhere');
  assert.ok(!text.includes('Sales') && !text.includes(S.tB) && !text.includes(S.tC), 'neither a value nor a name of the pages the user cannot open');
  // the other filters work on the pages the user can open
  checkPivot(await run_(S.lim, { rows: 'department', filters: [{ field: 'status', values: ['Active'] }] }), expected(onlyA(live()).filter((r) => r.status === 'Active'), 'department'), 'filter as the limited user');
});

// ------------------------------------------------------------------------------------------------ saved tables
const SAVE = (inv, extra = {}) => ({ inventories: inv, rows: 'department', columns: 'status', mode: 'count', bucket: 'month', includeDecommissioned: false, filters: [{ field: 'status', values: ['Active', 'Inactive'] }], percentage: { numerators: [], denominators: [] }, ...extra });

test('saved tables: create, list, update, delete; the creator or an administrator only', { skip: SKIP_ALL }, async (t) => {
  if (!ready(t)) return;
  const nm = (s) => `${s} ${run}`;
  // a writer who is not an administrator creates one
  const c1 = await PV(S.w1, 'POST', '/tables', { name: `  ${nm('Dept by status')}  `, showOnReport: true, config: SAVE([S.kA, S.kB]) });
  assert.equal(c1.status, 201, c1.text);
  const t1 = c1.json; S.created.push(t1.id);
  assert.equal(t1.name, nm('Dept by status'), 'the name is trimmed'); assert.equal(t1.showOnReport, true); assert.equal(t1.canEdit, true);
  assert.deepEqual(t1.config, { inventories: [S.kA, S.kB], rows: 'department', columns: 'status', mode: 'count', bucket: 'month', includeDecommissioned: false, filters: [{ field: 'status', values: ['Active', 'Inactive'] }], percentage: { numerators: [], denominators: [] } });
  assert.equal(t1.skippedInventories, 0); assert.equal(t1.unavailable, false); assert.ok(t1.createdBy); assert.ok(t1.createdAt);
  // the list is shared: everybody with the page sees it; canEdit is true for the creator and an administrator only
  const list = async (tok) => (await PV(tok, 'GET', '/tables')).json;
  const ownIn = (j) => j.tables.find((x) => x.id === t1.id);
  assert.equal(ownIn(await list(S.w1)).canEdit, true); assert.equal(ownIn(await list(S.admin)).canEdit, true); assert.equal(ownIn(await list(S.su)).canEdit, true);
  assert.equal(ownIn(await list(S.w2)).canEdit, false); assert.equal(ownIn(await list(S.viewer)).canEdit, false); assert.ok(ownIn(await list(S.viewer)), 'a read-only user sees it');
  assert.equal((await list(S.viewer)).canWrite, false); assert.equal((await list(S.w2)).canWrite, true);
  // the name is unique whatever its case; names of other tables are fine
  const dup = await PV(S.w2, 'POST', '/tables', { name: nm('DEPT BY STATUS'), config: SAVE([S.kA]) }); assert.equal(dup.status, 409, dup.text); assert.match(dup.json.error, /already exists/);
  const c2 = await PV(S.w2, 'POST', '/tables', { name: nm('Other'), config: SAVE([S.kA], { filters: [], columns: null, rows: 'patching_type' }) }); assert.equal(c2.status, 201, c2.text); S.created.push(c2.json.id); const t2 = c2.json;
  assert.equal(t2.showOnReport, false, 'off unless asked');
  // another writer cannot change or delete it; the creator and an administrator can
  assert.equal((await PV(S.w2, 'PUT', `/tables/${t1.id}`, { name: nm('Mine now') })).status, 403);
  assert.equal((await PV(S.w2, 'DELETE', `/tables/${t1.id}`)).status, 403);
  assert.equal((await PV(S.w2, 'PUT', `/tables/${t1.id}`, { showOnReport: false })).status, 403);
  const up = await PV(S.w1, 'PUT', `/tables/${t1.id}`, { name: nm('Dept by status v2'), showOnReport: false, config: SAVE([S.kA, S.kB], { mode: 'percent' }) });
  assert.equal(up.status, 200, up.text); assert.equal(up.json.name, nm('Dept by status v2')); assert.equal(up.json.showOnReport, false); assert.equal(up.json.config.mode, 'percent');
  const up2 = await PV(S.admin, 'PUT', `/tables/${t1.id}`, { showOnReport: true }); assert.equal(up2.status, 200); assert.equal(up2.json.name, nm('Dept by status v2'), 'a partial update keeps the rest'); assert.equal(up2.json.config.mode, 'percent');
  const up3 = await PV(S.su, 'PUT', `/tables/${t2.id}`, { name: nm('Dept by status v2') }); assert.equal(up3.status, 409, 'renaming onto another name');
  assert.equal((await PV(S.w1, 'PUT', `/tables/${t1.id}`, { name: nm('DEPT BY STATUS V2') })).status, 200, 'the same name in another case is the same table: allowed for itself');
  // validation: the same parser as a run
  const badSave = async (body, re) => { const r = await PV(S.w1, 'POST', '/tables', body); assert.equal(r.status, 400, JSON.stringify(body).slice(0, 200) + ' -> ' + r.text); if (re) assert.match(r.json.error, re); };
  await badSave({ config: SAVE([S.kA]) }, /name/); await badSave({ name: '   ', config: SAVE([S.kA]) }, /name/); await badSave({ name: 'x'.repeat(81), config: SAVE([S.kA]) }, /at most 80/);
  await badSave({ name: 'a\u0001b', config: SAVE([S.kA]) }, /character/); await badSave({ name: 5, config: SAVE([S.kA]) }, /name/);
  await badSave({ name: nm('no rows') }, /JSON object/); await badSave({ name: nm('no rows'), config: { columns: 'status' } }, /Rows/); await badSave({ name: nm('x'), config: SAVE([S.kA], { rows: 'no_such' }) }, /not available/);
  await badSave({ name: nm('x'), config: SAVE([S.kA], { mode: 'x' }) }, /mode/); await badSave({ name: nm('x'), config: SAVE([S.kA]), showOnReport: 'yes' }, /true or false/);
  await badSave({ name: nm('x'), config: SAVE([S.kA], { filters: [{ field: 'f_only_b', values: ['a'] }] }) }, /not available/);   // a field page A does not have
  const forbidden = await PV(S.ab, 'POST', '/tables', { name: nm('hidden'), config: SAVE([S.kC]) }); assert.equal(forbidden.status, 403, 'a table of an inventory the user cannot open');
  assert.equal((await PV(S.su, 'PUT', '/tables/999999999', { name: 'x' })).status, 404); assert.equal((await PV(S.su, 'PUT', '/tables/abc', { name: 'x' })).status, 404);
  assert.equal((await PV(S.su, 'DELETE', '/tables/999999999')).status, 404); assert.equal((await PV(S.su, 'GET', '/tables/999999999/run')).status, 404);
  // delete: creator
  assert.equal((await PV(S.w2, 'DELETE', `/tables/${t2.id}`)).status, 200);
  assert.ok(!(await list(S.su)).tables.some((x) => x.id === t2.id)); S.created = S.created.filter((id) => id !== t2.id);
  assert.equal((await PV(S.w2, 'GET', `/tables/${t2.id}/run`)).status, 404);
  S.t1 = t1.id;
});

test('saved tables: at most 100', { skip: SKIP_ALL }, async (t) => {
  if (!ready(t)) return;
  const have = (await PV(S.su, 'GET', '/tables')).json.tables.length;
  const made = [];
  for (let i = have; i < 100; i++) {
    const r = await PV(S.su, 'POST', '/tables', { name: `PV bulk ${run} ${i}`, config: { inventories: [S.kA], rows: 'status' } });
    assert.equal(r.status, 201, `table ${i + 1}: ${r.text}`); made.push(r.json.id);
  }
  const over = await PV(S.su, 'POST', '/tables', { name: `PV bulk ${run} over`, config: { inventories: [S.kA], rows: 'status' } });
  assert.equal(over.status, 400); assert.match(over.json.error, /at most 100/);
  for (const id of made) assert.equal((await PV(S.su, 'DELETE', `/tables/${id}`)).status, 200);
  assert.equal((await PV(S.su, 'POST', '/tables', { name: `PV bulk ${run} again`, config: { inventories: [S.kA], rows: 'status' } })).status, 201, 'there is room again');
  const lst = (await PV(S.su, 'GET', '/tables')).json.tables; const again = lst.find((x) => x.name === `PV bulk ${run} again`); S.created.push(again.id);
});

test('saved tables: the live result, hidden inventories skipped with a note, the Report page endpoint', { skip: SKIP_ALL }, async (t) => {
  if (!ready(t)) return;
  const mk = async (name, config, show = true) => { const r = await PV(S.admin, 'POST', '/tables', { name, showOnReport: show, config }); assert.equal(r.status, 201, r.text); S.created.push(r.json.id); return r.json; };
  const tAB = await mk(`PV AB ${run}`, SAVE([S.kA, S.kB], { filters: [] }));
  const tB = await mk(`PV only B ${run}`, SAVE([S.kB], { filters: [] }));
  const tAll = await mk(`PV all ${run}`, SAVE([], { filters: [], columns: null }));
  // the table as its creator sees it
  const full = await PV(S.admin, 'GET', `/tables/${tAB.id}/run`);
  assert.equal(full.status, 200, full.text); assert.deepEqual(full.json.table, { id: tAB.id, name: tAB.name, showOnReport: true });
  checkPivot(full.json.result, expected(live().filter((r) => r.inv !== 'C'), 'department', 'status'), 'saved table, all of it'); assert.deepEqual(full.json.result.notes, []);
  // a viewer (can open A and B through their role, read only) gets the same figures
  const viewer = await PV(S.viewer, 'GET', `/tables/${tAB.id}/run`); assert.equal(viewer.status, 200); assert.equal(viewer.json.result.grandTotal, full.json.result.grandTotal);
  // the user who can open page A only: page B is skipped with a note, and the numbers are page A's
  const lim = await PV(S.lim, 'GET', `/tables/${tAB.id}/run`);
  assert.equal(lim.status, 200, lim.text);
  checkPivot(lim.json.result, expected(onlyA(live()), 'department', 'status'), 'saved table as the user of page A only');
  assert.deepEqual(lim.json.result.skipped, { hidden: 1, missing: 0 }); assert.ok(lim.json.result.notes.some((n) => /1 inventory .*do not have access/.test(n)), lim.text);
  assert.ok(!lim.text.includes(S.tB) && !lim.text.includes(S.kB), 'the hidden page is not named');
  const limList = (await PV(S.lim, 'GET', '/tables')).json.tables;
  const seen = limList.find((x) => x.id === tAB.id); assert.deepEqual(seen.config.inventories, [S.kA]); assert.equal(seen.skippedInventories, 1); assert.equal(seen.unavailable, false);
  const onlyBseen = limList.find((x) => x.id === tB.id); assert.deepEqual(onlyBseen.config.inventories, []); assert.equal(onlyBseen.unavailable, true, 'nothing of it can be opened: it must not read as "all inventories"');
  assert.ok(!JSON.stringify(limList).includes(S.kB), 'the key of a hidden page is not in the list');
  // a table whose inventories are all hidden: an empty answer, not the data of the user's other pages
  const gone = await PV(S.lim, 'GET', `/tables/${tB.id}/run`); assert.equal(gone.status, 200, gone.text);
  assert.equal(gone.json.result.empty, true); assert.equal(gone.json.result.grandTotal, 0); assert.deepEqual(gone.json.result.rows, []); assert.ok(gone.json.result.notes.length);
  // "all inventories" saved: every viewer gets what they may open
  const allLim = await PV(S.lim, 'GET', `/tables/${tAll.id}/run`); checkPivot(allLim.json.result, expected(onlyA(live()), 'department'), 'a table of all inventories, as the user of page A only');
  assert.equal(allLim.json.result.skipped.hidden, 0);
  // exports of a saved table
  const csv = await PV(S.lim, 'GET', `/tables/${tAB.id}/export?format=csv`); assert.equal(csv.status, 200); assert.match(csv.headers.get('content-disposition'), /weekly-pivot-pv-ab-/);
  const rows = parseCsv(csv.text); assert.equal(rows[rows.length - 1][rows[rows.length - 1].length - 1], String(onlyA(live()).length), 'only what the user may see is in the file');
  assert.ok(!csv.text.includes('Sales'));
  assert.equal((await PV(S.lim, 'GET', `/tables/${tB.id}/export?format=xlsx`)).status, 200);
  assert.equal((await PV(S.lim, 'GET', `/tables/${tAB.id}/export?format=pdf`)).status, 400);
  // a field the viewer's inventories do not have: that table says so by itself (a 400 for that table only)
  const odd = await mk(`PV odd ${run}`, SAVE([], { filters: [], rows: 'f_only_b', columns: null }));
  assert.equal((await PV(S.lim, 'GET', `/tables/${odd.id}/run`)).status, 400); assert.equal((await PV(S.admin, 'GET', `/tables/${odd.id}/run`)).status, 200);
  assert.equal((await PV(S.lim, 'GET', `/tables/${tAB.id}/run`)).status, 200, 'the others are not affected');
  // a deleted inventory is skipped too
  const gonePage = `pvx-${run}`;
  const gp = await api('POST', '/pages', { token: S.admin, body: { slug: gonePage, title: `PV X ${run}`, kind: 'records', config: cConfig() } });
  assert.equal(gp.status, 201, gp.text);
  const tX = await mk(`PV with deleted ${run}`, SAVE([S.kA, `page:${gonePage}`], { filters: [], columns: null }));
  assert.equal((await api('DELETE', `/pages/${gp.json.id}?confirm=${gonePage}`, { token: S.admin })).status, 200);
  const after = await PV(S.su, 'GET', `/tables/${tX.id}/run`); assert.equal(after.status, 200, after.text);
  assert.deepEqual(after.json.result.skipped, { hidden: 0, missing: 1 }); assert.ok(after.json.result.notes.some((n) => /no longer exist/.test(n)));
  assert.equal(after.json.result.grandTotal, onlyA(live()).length);
});

test('the pivot never lets a password or other secret out', { skip: SKIP_ALL }, async (t) => {
  if (!ready(t)) return;
  // asking for a secret field by its key is refused; nothing in any answer carries the planted secrets
  for (const key of ['f_root_pw', 'f_vault', 'secrets', 'data', 'f_suggest', 'f_api_token', 'f_notes']) assert.equal((await PV(S.su, 'POST', '/run', { inventories: [S.kA], rows: key })).status, 400, key);
  assert.equal((await PV(S.su, 'POST', '/values', { inventories: [S.kA], field: 'f_root_pw' })).status, 400);
  assert.equal((await PV(S.su, 'POST', '/run', { inventories: [S.kA], rows: 'status', filters: [{ field: 'f_vault', values: ['x'] }] })).status, 400);
  const dump = [await PV(S.su, 'POST', '/run', { inventories: [S.kA], rows: 'name', columns: 'status' }), await PV(S.su, 'POST', '/export', { inventories: [S.kA], rows: 'name', columns: 'status', format: 'csv' }),
    await PV(S.su, 'POST', '/fields', {}), await PV(S.su, 'GET', '/tables')];
  for (const r of dump) assert.ok(!r.text.includes(SENT), 'the planted secret is nowhere');
  assert.ok(!(await PV(S.su, 'POST', '/export', { inventories: [S.kA], rows: 'name', columns: 'status', format: 'xlsx' })).buf.includes(SENT));
});

// ------------------------------------------------------------------------------------------------ the database
test('database: pivots equal plain SQL counts; the schema applies twice; audit keeps names, not data; a table over the cap says so', { skip: SKIP_DB }, async (t) => {
  if (!ready(t) || !pg) { t.skip('no database connection'); return; }
  const slugs = [S.slugA, S.slugB, S.slugC];
  const sqlCount = async (col, inc) => {
    const rows = await Q(`SELECT COALESCE(NULLIF(btrim(r.${col}), ''), '(blank)') AS k, count(*)::int AS n FROM inventory_records r JOIN inventory_pages p ON p.id = r.page_id
      WHERE p.slug = ANY($1) AND NOT r.is_deleted ${inc ? '' : 'AND NOT r.is_decommissioned'} GROUP BY 1`, [slugs]);
    return new Map(rows.map((r) => [r.k, r.n]));
  };
  for (const [key, col] of [['department', 'department'], ['status', 'server_status'], ['name', 'vm_name']]) for (const inc of [false, true]) {
    const res = await run_(S.su, { inventories: [S.kA, S.kB, S.kC], rows: key, includeDecommissioned: inc });
    const sql = await sqlCount(col, inc);
    assert.deepEqual(new Map(res.rows.map((r, i) => [r.label, res.rowTotals[i]])), sql, `${key} (decommissioned ${inc}) equals SELECT count(*)`);
    assert.equal(res.grandTotal, [...sql.values()].reduce((a, b) => a + b, 0));
  }
  // schema: apply the file twice, nothing changes, nothing is lost
  const file = path.join(__dirname, '..', '..', 'db', 'weekly_pivot_schema.sql');
  const before = (await Q('SELECT count(*)::int AS n FROM weekly_pivot_tables'))[0].n;
  const sqlText = fs.readFileSync(file, 'utf8');
  await pg.query(sqlText); await pg.query(sqlText);
  assert.equal((await Q('SELECT count(*)::int AS n FROM weekly_pivot_tables'))[0].n, before);
  const idx = (await Q("SELECT indexname FROM pg_indexes WHERE tablename = 'weekly_pivot_tables'")).map((r) => r.indexname);
  assert.ok(idx.includes('uq_weekly_pivot_tables_name'), 'the case-insensitive unique name index');
  await assert.rejects(pg.query("INSERT INTO weekly_pivot_tables (name, config) SELECT upper(name), '{}' FROM weekly_pivot_tables LIMIT 1"), /uq_weekly_pivot_tables_name|duplicate key/);
  // audit: create / update / delete by name, no row values
  const audit = await Q("SELECT action, entity, details FROM audit_logs WHERE entity = 'weekly_pivot_table' AND details::text LIKE $1 ORDER BY id", [`%${run}%`]);
  assert.ok(audit.some((a) => a.action === 'create') && audit.some((a) => a.action === 'update') && audit.some((a) => a.action === 'delete'), 'create, update and delete are audited');
  for (const a of audit) { assert.ok(a.details.name, 'the name'); assert.ok(!JSON.stringify(a.details).includes(SENT)); assert.deepEqual(Object.keys(a.details).filter((k) => !['name', 'showOnReport'].includes(k)), []); }
  const exp_ = await Q("SELECT details FROM audit_logs WHERE entity = 'weekly_pivot' AND action = 'export' ORDER BY id DESC LIMIT 1");
  assert.ok(exp_[0] && typeof exp_[0].details.rows === 'number' && !JSON.stringify(exp_[0].details).includes(SENT), 'an export is audited with counts only');
  // a table whose creator is gone (the account was deleted) can only be changed by an administrator
  await pg.query('UPDATE weekly_pivot_tables SET created_by = NULL WHERE id = $1', [S.t1]);
  assert.equal((await PV(S.w1, 'PUT', `/tables/${S.t1}`, { showOnReport: true })).status, 403); assert.equal((await PV(S.w1, 'DELETE', `/tables/${S.t1}`)).status, 403);
  assert.equal((await PV(S.admin, 'PUT', `/tables/${S.t1}`, { showOnReport: true })).status, 200);
  // more than 500 distinct row values: the 500 largest are shown, the totals still count everything, and a note says so
  const pageC = (await Q('SELECT id FROM inventory_pages WHERE slug = $1', [S.slugC]))[0].id;
  await pg.query("INSERT INTO inventory_records (page_id, data, vm_name) SELECT $1, '{}'::jsonb, 'bulk-' || g FROM generate_series(1, 650) g", [pageC]);
  try {
    const big = await run_(S.su, { inventories: [S.kC], rows: 'name' });
    assert.equal(big.rows.length, 500); assert.equal(big.truncated.rows, true); assert.ok(big.notes.some((n) => /500 largest rows/.test(n)));
    assert.equal(big.grandTotal, C_ROWS.length + 650, 'the grand total counts every record');
    const csv = parseCsv((await PV(S.su, 'POST', '/export', { inventories: [S.kC], rows: 'name', format: 'csv' })).text);
    // the file says it was cut: one extra row holds the rest, so the rows add up to the Total
    assert.equal(csv.length, 500 + 3); assert.equal(csv[csv.length - 2][0], 'All other rows');
    const shown = csv.slice(1, 501).reduce((t, r) => t + Number(r[1]), 0);
    assert.equal(Number(csv[csv.length - 2][1]), C_ROWS.length + 650 - shown); assert.equal(csv[csv.length - 1][1], String(C_ROWS.length + 650));
    const wide = await run_(S.su, { inventories: [S.kC], rows: 'department', columns: 'name' });
    assert.equal(wide.columns.length, 30); assert.equal(wide.truncated.columns, true);
    const wcsv = parseCsv((await PV(S.su, 'POST', '/export', { inventories: [S.kC], rows: 'department', columns: 'name', format: 'csv' })).text);
    assert.deepEqual(wcsv[0].slice(-2), ['All other columns', 'Total']);
    for (const r of wcsv.slice(1)) assert.equal(r.slice(1, -1).reduce((t, x) => t + Number(x), 0), Number(r[r.length - 1]), `row "${r[0]}": the cells add up to the Total`);
  } finally { await pg.query("DELETE FROM inventory_records WHERE page_id = $1 AND vm_name LIKE 'bulk-%'", [pageC]); }
});

test('a long-text field on one page is not offered, nor counted as blank, when other pages have it as text', { skip: SKIP_ALL }, async (t) => {
  if (!ready(t)) return;
  const pt = `pvt-${run}`; const ps = `pvs-${run}`;
  const F = (type) => [{ key: 'vm_name', label: 'VM Name', type: 'text', role: 'name', required: true }, { key: 'memo', label: 'Memo', type: type }];
  const cfg = (fields) => ({ fields, form: { sections: [{ id: 's1', title: 'All', columns: 2, items: fields.map((x) => ({ key: x.key })) }] }, table: { columns: [{ key: 'vm_name' }], filters: [], pageSize: 25, sort: { key: 'vm_name', order: 'asc' } } });
  for (const [slug, type] of [[pt, 'textarea'], [ps, 'text']]) assert.equal((await api('POST', '/pages', { token: S.su, body: { slug, title: `PV Memo ${slug}`, kind: 'records', config: cfg(F(type)) } })).status, 201);
  for (const [slug, n] of [[pt, 'alpha'], [pt, 'beta'], [ps, 'gamma']]) assert.equal((await api('POST', `/p/${slug}/records`, { token: S.su, body: { data: { vm_name: `pv-${n}`, memo: n } } })).status, 201);
  const inv = [`page:${pt}`, `page:${ps}`];
  const fields = await PV(S.su, 'POST', '/fields', { inventories: inv }); assert.equal(fields.status, 200, fields.text);
  assert.ok(!fields.json.fields.some((x) => x.key === 'f_memo'), 'a field that is long text on any chosen page is not offered');
  assert.equal((await PV(S.su, 'POST', '/run', { inventories: inv, rows: 'f_memo' })).status, 400, 'and cannot be run: it would count the long-text page as (blank)');
  assert.equal((await PV(S.su, 'POST', '/run', { inventories: [`page:${ps}`], rows: 'f_memo' })).status, 200, 'on the text page alone it is fine');
});

test('cleanup: the saved tables made here are removed', { skip: SKIP_ALL }, async (t) => {
  if (!ready(t)) return;
  for (const id of S.created || []) await PV(S.su, 'DELETE', `/tables/${id}`);
  const left = (await PV(S.su, 'GET', '/tables')).json.tables.filter((x) => x.name.includes(run));
  assert.deepEqual(left.map((x) => x.name), [], 'none of this run is left');
});
