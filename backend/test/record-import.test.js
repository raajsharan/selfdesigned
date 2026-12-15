// End-to-end tests of Administration > Import Records (/api/record-import) against a running server.
//   BASE_URL=http://localhost:4000 TEST_EMAIL=... TEST_PASSWORD=... TEST_DB_NAME=inv_import_test node --test --test-concurrency=1 test/record-import.test.js
// Use a THROW-AWAY database: the tests create pages, users, roles and records. Start the server on it (DB_NAME=inv_import_test) and give the same name as TEST_DB_NAME.
// The tests also connect to that database (DB_HOST, DB_PORT, DB_USER, DB_PASSWORD as for the server; when DB_PASSWORD is not in the environment they are read from backend/.env,
// never the database name) to look at what was stored: the audit entry, and that a stored password was kept or set without ever being returned.
// Without BASE_URL, TEST_EMAIL, TEST_PASSWORD and TEST_DB_NAME every test is skipped. The database name must start with "inv_" or "test".
const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');

const BASE = process.env.BASE_URL || '';
const SUPER = { email: process.env.TEST_EMAIL, password: process.env.TEST_PASSWORD };
const DBN = process.env.TEST_DB_NAME || '';
if (DBN && !/^(inv_|test)[a-z0-9_]*$/.test(DBN)) throw new Error(`TEST_DB_NAME "${DBN}" does not look like a throw-away database (it must start with inv_ or test)`);
const SKIP = BASE && SUPER.email && SUPER.password && DBN ? false : 'needs BASE_URL, TEST_EMAIL, TEST_PASSWORD and TEST_DB_NAME (a throw-away database the server runs on)';
const PW = 'Passw0rdOK';
const run = Date.now().toString(36);
const S = {};
const SENT = ['Pw-new-1', 'PW-should-not-replace', 'Fresh-pw', 'OldPw1', 'late-pw-9'];   // plain-text passwords: none may ever be in a response
const bodies = [];                                                                       // the text of every response, checked at the end

let ipN = 0;
const base = parseInt(run, 36) % 60000;
const uip = () => `10.${20 + (base % 100)}.${(base >> 7) & 255}.${(ipN++ % 250) + 1}`;   // unique inside a run, and a second run on the same database gets other addresses

async function http(method, path, { token, body, form, rawFile } = {}) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  let payload;
  if (form) { payload = form; } else if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const r = await fetch(BASE + '/api' + path, { method, headers, body: payload });
  const buf = Buffer.from(await r.arrayBuffer()); const text = buf.toString('utf8');
  bodies.push(text);
  let json = null; try { json = JSON.parse(text); } catch { /* a file */ }
  return { status: r.status, json, text, buf, headers: r.headers };
}
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
function upload(path, token, buf, name, { mime, fields = {} } = {}) {
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: mime || (/\.xlsx$/i.test(name) ? XLSX_MIME : /\.csv$/i.test(name) ? 'text/csv' : 'application/octet-stream') }), name);
  for (const [k, v] of Object.entries(fields)) fd.append(k, typeof v === 'string' ? v : JSON.stringify(v));
  return http('POST', path, { token, form: fd });
}
const verify = (slug, token, buf, name, { compare = true, mapping, mime } = {}) =>
  upload(`/record-import/verify?slug=${slug}&compare=${compare ? 1 : 0}`, token, buf, name, { mime, fields: mapping ? { mapping } : {} });
const commit = (slug, token, buf, name, rows, { mapping } = {}) =>
  upload(`/record-import/commit?slug=${slug}`, token, buf, name, { fields: { rows, ...(mapping ? { mapping } : {}) } });

async function xlsx(rows, { sheet = 'Sheet1', rawRows } = {}) {
  const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet(sheet);
  for (const r of rows) ws.addRow(r);
  if (rawRows) rawRows(ws);
  return Buffer.from(await wb.xlsx.writeBuffer());
}
const csv = (rows, { sep = ',', bom = false, eol = '\r\n' } = {}) => {
  const q = (v) => { const s = v === null || v === undefined ? '' : String(v); return new RegExp(`[${sep}"\\r\\n]`).test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return Buffer.from((bom ? '\ufeff' : '') + rows.map((r) => r.map(q).join(sep)).join(eol) + eol, 'utf8');
};
const byRow = (j) => Object.fromEntries(j.rows.map((r) => [r.row, r]));

let pg = null;
test.after(async () => { if (pg) await pg.end().catch(() => {}); });
const Q = async (sql, params) => (await pg.query(sql, params)).rows;
const q1 = async (sql, params) => (await Q(sql, params))[0];

const configA = () => ({
  fields: [
    { key: 'name', label: 'Server Name', type: 'text', role: 'name', required: true },
    { key: 'ip', label: 'IP Address', type: 'ip', role: 'ip' },
    { key: 'status', label: 'Status', type: 'select', role: 'status', options: ['Active', 'Inactive'] },
    { key: 'tag', label: 'Asset Tag', type: 'text', role: 'asset_tag' },
    { key: 'owner', label: 'Owner', type: 'text', role: 'owner' },
    { key: 'location', label: 'Location', type: 'text', role: 'location' },
    { key: 'notes', label: 'Notes', type: 'text' },
    { key: 'cost', label: 'Cost', type: 'number' },
    { key: 'serial', label: 'Serial No', type: 'text', unique: true },
    { key: 'root_pw', label: 'Root Password', type: 'password' },
  ],
  form: { sections: [{ id: 's1', title: 'All', columns: 2, items: ['name', 'ip', 'status', 'tag', 'owner', 'location', 'notes', 'cost', 'serial', 'root_pw'].map((key) => ({ key })) }] },
  table: { columns: [{ key: 'name' }, { key: 'ip' }], filters: [], pageSize: 25, sort: { key: 'name', order: 'asc' } },
});
const configB = () => ({
  fields: [{ key: 'name', label: 'Name', type: 'text', role: 'name' }, { key: 'ip', label: 'Address', type: 'ip', role: 'ip' }, { key: 'tag', label: 'Tag', type: 'text', role: 'asset_tag' }],
  form: { sections: [{ id: 's1', title: 'All', columns: 1, items: ['name', 'ip', 'tag'].map((key) => ({ key })) }] },
  table: { columns: [{ key: 'name' }], filters: [], pageSize: 25, sort: { key: 'name', order: 'asc' } },
});
const configNoIp = () => ({
  fields: [{ key: 'name', label: 'Name', type: 'text', role: 'name' }, { key: 'note', label: 'Note', type: 'text' }],
  form: { sections: [{ id: 's1', title: 'All', columns: 1, items: ['name', 'note'].map((key) => ({ key })) }] },
  table: { columns: [{ key: 'name' }], filters: [], pageSize: 25, sort: { key: 'name', order: 'asc' } },
});
const HEAD = ['Server Name *', 'IP', 'Status', 'Asset Tag', 'Owner', 'Site', 'Notes', 'Cost', 'Serial Number', 'Root Password', 'Random Column'];

test('setup: users, roles, pages and the existing records', { skip: SKIP }, async () => {
  const l = await http('POST', '/auth/login', { body: SUPER }); assert.equal(l.status, 200, l.text); S.su = l.json.token;
  const mkUser = async (role, tag) => {
    const email = `imp${tag}-${run}@example.com`;
    assert.equal((await http('POST', '/users', { token: S.su, body: { email, password: PW, role } })).status, 201);
    return (await http('POST', '/auth/login', { body: { email, password: PW } })).json.token;
  };
  S.slugA = `impa-${run}`; S.slugB = `impb-${run}`; S.slugN = `impn-${run}`; S.slugV = `impv-${run}`; S.slugLate = `impl-${run}`;
  S.tA = `Imp Servers ${run}`; S.tB = `Imp Other ${run}`; S.tN = `Imp NoIp ${run}`;
  for (const [slug, title, cfg] of [[S.slugA, S.tA, configA()], [S.slugB, S.tB, configB()], [S.slugN, S.tN, configNoIp()]]) {
    const p = await http('POST', '/pages', { token: S.su, body: { slug, title, kind: 'records', config: cfg } }); assert.equal(p.status, 201, p.text);
  }
  assert.equal((await http('POST', '/pages', { token: S.su, body: { slug: S.slugV, title: `Imp View ${run}`, kind: 'view', config: { sources: [S.slugA], columns: [{ id: 'c1', label: 'Name', keys: ['name'] }] } } })).status, 201);
  const kA = `page:${S.slugA}`; const kB = `page:${S.slugB}`;
  const role = async (name, pages, can_write) => assert.equal((await http('POST', '/roles', { token: S.su, body: { name: `${name}_${run}`, pages, can_write } })).status, 201);
  await role('imp_ro', ['admin-import-records', kA], false);                 // may open the page, may not write
  await role('imp_nokey', ['dashboard', kA, kB], true);                      // writes, but does not hold the Import Records key
  await role('imp_onlya', ['admin-import-records', kA], true);               // holds the key and page A only
  const mk = async (name, tag, r) => { const email = `imp${tag}-${run}@example.com`; assert.equal((await http('POST', '/users', { token: S.su, body: { email, password: PW, role: `${name}_${run}` } })).status, 201); r.token = (await http('POST', '/auth/login', { body: { email, password: PW } })).json.token; return r.token; };
  S.ro = await mk('imp_ro', 'ro', {}); S.nokey = await mk('imp_nokey', 'nk', {}); S.onlyA = await mk('imp_onlya', 'oa', {});
  S.admin = await mkUser('admin', 'adm'); S.viewer = await mkUser('viewer', 'vw');
  const rec = async (slug, data) => { const r = await http('POST', `/p/${slug}/records`, { token: S.su, body: { data } }); assert.equal(r.status, 201, r.text); return r.json.id; };
  S.ip = { n1: uip(), x1: uip(), x2: uip(), x3: uip(), x9: uip(), y1: uip(), n7: uip(), n8: uip(), n9: uip(), n12: uip() };
  S.ids = {
    a1: await rec(S.slugA, { name: 'srv-a1', ip: S.ip.x1, status: 'Active', owner: 'alice', root_pw: 'OldPw1' }),
    a2: await rec(S.slugA, { name: 'srv-a2', ip: S.ip.x2, status: 'Active', owner: 'dave', location: 'Paris', notes: 'ok' }),
    a3: await rec(S.slugA, { name: 'srv-a3', ip: S.ip.x3, status: 'Active' }),
    b1: await rec(S.slugB, { name: 'other-b1', ip: S.ip.y1 }),
  };
  S.ids.d9 = await rec(S.slugA, { name: 'gone-9', ip: S.ip.x9 });
  assert.equal((await http('POST', `/p/${S.slugA}/records/${S.ids.d9}/decommission`, { token: S.su, body: { reason: 'test' } })).status, 200);
  const { Client } = require('pg');
  const env = { ...process.env };
  if (!env.DB_PASSWORD) { try { const f = require('path').join(__dirname, '..', '.env'); const cfg = require('dotenv').parse(require('fs').readFileSync(f)); for (const k of ['DB_HOST', 'DB_PORT', 'DB_USER', 'DB_PASSWORD']) if (env[k] === undefined && cfg[k] !== undefined) env[k] = cfg[k]; } catch { /* no .env */ } }
  pg = new Client({ host: env.DB_HOST || 'localhost', port: parseInt(env.DB_PORT, 10) || 5432, user: env.DB_USER || 'postgres', password: env.DB_PASSWORD || '', database: DBN });
  await pg.connect();
  assert.equal((await q1('SELECT current_database() AS d')).d, DBN);
  assert.ok(await q1('SELECT 1 FROM inventory_pages WHERE slug = $1', [S.slugA]), 'the server is not running on TEST_DB_NAME');
  S.secretA1 = (await q1('SELECT secrets FROM inventory_records WHERE id = $1', [S.ids.a1])).secrets.root_pw;
  assert.ok(S.secretA1.startsWith('v1:'));
});

// the rows of the main file (row 1 = headings)
const mainRows = () => [HEAD,
  ['new-1', S.ip.n1, 'Active', `T${run}1`, 'carol', 'Boston', 'fresh', '12.5', 'SN1', 'Pw-new-1', 'x'],                       // 2  NEW
  ['srv-a1', S.ip.x1, 'Inactive', '', 'bob', 'Boston', 'filled notes', '', '', 'PW-should-not-replace', ''],                   // 3  UPDATE: fills location + notes; owner and status differ; the password is kept
  ['srv-a2', S.ip.x2, 'Active', '', 'dave', 'Paris', 'ok', '', '', '', ''],                                                    // 4  up to date
  ['elsewhere-1', S.ip.y1, 'Active', '', '', '', '', '', '', '', ''],                                                          // 5  ELSEWHERE (page B)
  ['no-ip', '', 'Active', '', '', '', '', '', '', '', ''],                                                                     // 6  INVALID: no IP
  ['dup-1', S.ip.n1, 'Active', '', '', '', '', '', '', '', ''],                                                                // 7  INVALID: IP repeated
  ['decom-ip', S.ip.x9, 'Active', '', '', '', '', '', '', '', ''],                                                             // 8  NEW (the decommissioned record does not block it)
  ['', S.ip.n8, 'Active', '', '', '', '', '', '', '', ''],                                                                     // 9  INVALID: required name
  ['bad-cost', S.ip.n9, 'Active', '', '', '', '', 'abc', '', '', ''],                                                          // 10 INVALID: not a number
  ['srv-a3', S.ip.x3, '', '', '', 'Berlin', '', '', '', 'Fresh-pw', ''],                                                       // 11 UPDATE: location + a password (none stored)
  ['na-ip', 'N/A', 'Active', '', '', '', '', '', '', '', ''],                                                                  // 12 INVALID: "N/A" is no address
  ['spaced', ` ${S.ip.n12}\u200b `, 'Active', '', '', '', 'a\u0007b', '', '', '', ''],                                         // 13 NEW: spaces and an invisible character are stripped, so is the control character
];

test('targets: only the pages the user may use, read live (a page designed after the start is in the list)', { skip: SKIP }, async () => {
  const slugs = (j) => j.map((t) => t.slug);
  let r = await http('GET', '/record-import/targets', { token: S.su }); assert.equal(r.status, 200);
  for (const s of [S.slugA, S.slugB, S.slugN]) assert.ok(slugs(r.json).includes(s), `${s} is a target`);
  assert.ok(!slugs(r.json).includes(S.slugV), 'a view page is not a target');
  const a = r.json.find((t) => t.slug === S.slugA);
  assert.equal(a.title, S.tA); assert.equal(a.hasIp, true); assert.equal(a.ipField.key, 'ip');
  assert.deepEqual(a.fields.map((f) => f.key), ['name', 'ip', 'status', 'tag', 'owner', 'location', 'notes', 'cost', 'serial', 'root_pw']);
  assert.equal(r.json.find((t) => t.slug === S.slugN).hasIp, false);
  // a page designed now
  const late = await http('POST', '/pages', { token: S.su, body: { slug: S.slugLate, title: `Imp Late ${run}`, kind: 'records', config: configB() } }); assert.equal(late.status, 201, late.text);
  r = await http('GET', '/record-import/targets', { token: S.su }); assert.ok(slugs(r.json).includes(S.slugLate), 'the new page is listed without a restart');
  r = await http('GET', '/record-import/targets', { token: S.admin }); assert.ok(slugs(r.json).includes(S.slugLate), 'an admin gets every page');
  r = await http('GET', '/record-import/targets', { token: S.onlyA }); assert.deepEqual(slugs(r.json), [S.slugA], 'a user sees the pages they hold, no more');
  r = await http('GET', '/record-import/targets', { token: S.ro }); assert.equal(r.status, 200); assert.deepEqual(slugs(r.json), [S.slugA]);
  for (const t of [S.nokey, S.viewer]) assert.equal((await http('GET', '/record-import/targets', { token: t })).status, 403, 'no Import Records key');
  assert.equal((await http('GET', '/record-import/targets', {})).status, 401);
});

test('access: the key, write permission, and the target page', { skip: SKIP }, async () => {
  const file = await xlsx(mainRows());
  for (const t of [S.nokey, S.viewer]) {
    assert.equal((await verify(S.slugA, t, file, 'a.xlsx')).status, 403);
    assert.equal((await commit(S.slugA, t, file, 'a.xlsx', [2])).status, 403);
  }
  assert.equal((await verify(S.slugA, S.ro, file, 'a.xlsx')).status, 403, 'read-only: no verify');
  assert.equal((await commit(S.slugA, S.ro, file, 'a.xlsx', [2])).status, 403, 'read-only: no commit');
  assert.equal((await verify(S.slugA, undefined, file, 'a.xlsx')).status, 401);
  assert.equal((await verify(S.slugB, S.onlyA, file, 'a.xlsx')).status, 403, 'a page the user may not open');
  assert.equal((await commit(S.slugB, S.onlyA, file, 'a.xlsx', [2])).status, 403);
  assert.equal((await verify(`nope-${run}`, S.su, file, 'a.xlsx')).status, 404, 'unknown page');
  assert.equal((await verify(S.slugV, S.su, file, 'a.xlsx')).status, 400, 'a view page');
  assert.equal((await verify('Not A Slug!', S.su, file, 'a.xlsx')).status, 400);
  const noSlug = await upload('/record-import/verify', S.su, file, 'a.xlsx'); assert.equal(noSlug.status, 400);
  const noIp = await verify(S.slugN, S.su, file, 'a.xlsx'); assert.equal(noIp.status, 400); assert.match(noIp.json.error, /no IP address field/i);
  // nothing was written by any of the above
  assert.equal((await q1('SELECT count(*)::int AS n FROM inventory_records r JOIN inventory_pages p ON p.id = r.page_id WHERE p.slug = $1', [S.slugA])).n, 4);
});

test('files: .xls is refused with a clear message; type, content and size are checked', { skip: SKIP }, async () => {
  const good = await xlsx(mainRows());
  let r = await verify(S.slugA, S.su, Buffer.from('whatever'), 'old.xls'); assert.equal(r.status, 400); assert.match(r.json.error, /\.xls/); assert.match(r.json.error, /Save As/i);
  r = await verify(S.slugA, S.su, Buffer.from('x'), 'old.xls', { mime: 'application/vnd.ms-excel' }); assert.equal(r.status, 400); assert.match(r.json.error, /Save As/i);
  const ole = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(600)]);
  r = await verify(S.slugA, S.su, ole, 'disguised.xlsx'); assert.equal(r.status, 400); assert.match(r.json.error, /\.xls/);
  r = await verify(S.slugA, S.su, Buffer.from('a,b'), 'notes.txt'); assert.equal(r.status, 400); assert.match(r.json.error, /xlsx and \.csv/);
  r = await verify(S.slugA, S.su, Buffer.from('not a zip'), 'fake.xlsx'); assert.equal(r.status, 400);
  r = await verify(S.slugA, S.su, good, 'wrongmime.xlsx', { mime: 'image/png' }); assert.equal(r.status, 400);
  r = await verify(S.slugA, S.su, Buffer.alloc(0), 'empty.csv'); assert.equal(r.status, 400);
  r = await verify(S.slugA, S.su, Buffer.from([0, 1, 2, 3, 0, 0, 7]), 'bin.csv'); assert.equal(r.status, 400);
  const big = Buffer.alloc(10 * 1024 * 1024 + 2048, 97);
  r = await verify(S.slugA, S.su, big, 'big.csv'); assert.equal(r.status, 413); assert.match(r.json.error, /10 MB/);
  r = await http('POST', `/record-import/verify?slug=${S.slugA}`, { token: S.su, form: new FormData() }); assert.equal(r.status, 400, 'no file');
  const rows = [HEAD, ...Array.from({ length: 5001 }, (_, i) => [`m-${i}`, `10.200.${i >> 8}.${i & 255}`])];
  r = await verify(S.slugA, S.su, csv(rows), 'toomany.csv'); assert.equal(r.status, 400); assert.match(r.json.error, /5000/);
  const zipLie = await xlsx([HEAD]); // a workbook with headings only: no data rows
  r = await verify(S.slugA, S.su, zipLie, 'headonly.xlsx'); assert.equal(r.status, 200); assert.equal(r.json.summary.total, 0); assert.equal(r.json.file.rows, 0);
});

test('verify: NEW / EXISTS / ELSEWHERE / INVALID, fill-only, differences, nothing written, no password in the answer', { skip: SKIP }, async () => {
  const before = await q1('SELECT count(*)::int AS n FROM inventory_records');
  const file = await xlsx(mainRows(), { rawRows: (ws) => { ws.getCell('G2').value = { formula: '1+1', result: 2 }; } });   // a formula counts by its saved result
  const r = await verify(S.slugA, S.su, file, 'servers.xlsx'); assert.equal(r.status, 200, r.text);
  const j = r.json; const R = byRow(j);
  assert.deepEqual(j.summary, { new: 3, update: 2, uptodate: 1, elsewhere: 1, invalid: 5, total: 12, blank: 0 });
  assert.equal(j.file.headerRow, 1); assert.equal(j.file.rows, 12); assert.equal(j.file.kind, 'xlsx'); assert.equal(j.ipField.key, 'ip'); assert.equal(j.needsKey, false);
  // the automatic mapping: label with "*", an alias (IP, Site), a label ("Serial Number" is not the label "Serial No": left out), the password column
  const map = Object.fromEntries(j.columns.map((c) => [c.heading, c.field]));
  assert.deepEqual(map, { 'Server Name *': 'name', IP: 'ip', Status: 'status', 'Asset Tag': 'tag', Owner: 'owner', Site: 'location', Notes: 'notes', Cost: 'cost', 'Serial Number': null, 'Root Password': 'root_pw', 'Random Column': null });
  assert.equal(j.columns.find((c) => c.heading === 'Root Password').sample, '', 'no sample of a password column');
  assert.equal(j.columns.find((c) => c.heading === 'Owner').sample, 'carol');
  assert.equal(R[2].state, 'new'); assert.equal(R[2].name, 'new-1');
  assert.equal(R[3].state, 'update'); assert.deepEqual(R[3].fill.sort(), ['location', 'notes']); assert.deepEqual(R[3].kept, ['root_pw']);
  assert.deepEqual(R[3].differ.map((d) => d.field).sort(), ['owner', 'status']);
  assert.deepEqual(R[3].differ.find((d) => d.field === 'owner'), { field: 'owner', stored: 'alice', file: 'bob' });
  assert.equal(R[3].fillPw, undefined, 'a stored password is not replaced');
  assert.equal(R[4].state, 'uptodate'); assert.equal(R[5].state, 'elsewhere'); assert.equal(R[5].elsewhere.slug, S.slugB); assert.equal(R[5].elsewhere.title, S.tB);
  assert.equal(R[6].state, 'invalid'); assert.match(R[6].error, /IP address is missing/);
  assert.equal(R[7].state, 'invalid'); assert.match(R[7].error, /Duplicate of row 2/);
  assert.equal(R[8].state, 'new'); assert.match(R[8].note, /decommissioned/i);
  assert.equal(R[9].state, 'invalid'); assert.match(R[9].error, /Server Name is required/);
  assert.equal(R[10].state, 'invalid'); assert.match(R[10].error, /Cost must be a number/);
  assert.equal(R[11].state, 'update'); assert.deepEqual(R[11].fill, ['location']); assert.deepEqual(R[11].fillPw, ['root_pw']);
  assert.equal(R[12].state, 'invalid'); assert.match(R[12].error, /IP address is missing/);
  assert.equal(R[13].state, 'new'); assert.equal(R[13].ip, S.ip.n12, 'spaces and the invisible character are stripped');
  // compare off: the same rows, nothing compared
  const off = (await verify(S.slugA, S.su, file, 'servers.xlsx', { compare: false })).json; const O = byRow(off);
  assert.equal(O[3].state, 'update'); assert.equal(O[3].differ, undefined); assert.deepEqual(off.summary, j.summary);
  // nothing was written
  assert.equal((await q1('SELECT count(*)::int AS n FROM inventory_records')).n, before.n);
  assert.equal((await q1('SELECT secrets FROM inventory_records WHERE id = $1', [S.ids.a1])).secrets.root_pw, S.secretA1);
});

test('verify: mapping override, a missing IP column, a file that matches nothing', { skip: SKIP }, async () => {
  const file = await xlsx([['Machine', 'Where', 'Address', 'Who'], ['m-1', 'Rome', S.ip.n1, 'zed']]);
  let r = await verify(S.slugA, S.su, file, 'm.xlsx'); assert.equal(r.status, 200);
  assert.deepEqual(Object.fromEntries(r.json.columns.map((c) => [c.heading, c.field])), { Machine: null, Where: null, Address: 'ip', Who: null });   // "address" = the IP; the rest is left for the user
  assert.equal(byRow(r.json)[2].state, 'invalid');                                                                                                  // name is required and not mapped
  assert.ok(r.json.warnings.some((w) => /Server Name/.test(w)));
  const idx = Object.fromEntries(r.json.columns.map((c) => [c.heading, c.index]));
  r = await verify(S.slugA, S.su, file, 'm.xlsx', { mapping: { [idx.Machine]: 'name', [idx.Where]: 'location', [idx.Address]: 'ip', [idx.Who]: 'owner' } });
  assert.equal(r.status, 200); const row = byRow(r.json)[2]; assert.equal(row.state, 'new'); assert.equal(row.name, 'm-1');
  assert.deepEqual(r.json.columns.map((c) => c.field), ['name', 'location', 'ip', 'owner']);
  // IP unmapped by the user: asked to map it, nothing is classified
  r = await verify(S.slugA, S.su, file, 'm.xlsx', { mapping: { [idx.Machine]: 'name' } });
  assert.equal(r.status, 200); assert.equal(r.json.needsKey, true); assert.equal(r.json.rows.length, 0); assert.match(r.json.message, /IP Address/);
  // a mapping that is not valid
  assert.equal((await verify(S.slugA, S.su, file, 'm.xlsx', { mapping: { 0: 'name', 1: 'name' } })).status, 400, 'a field from two columns');
  assert.equal((await verify(S.slugA, S.su, file, 'm.xlsx', { mapping: { 0: 'nope' } })).status, 400);
  assert.equal((await verify(S.slugA, S.su, file, 'm.xlsx', { mapping: { 99: 'name' } })).status, 400);
  const bad = await upload(`/record-import/verify?slug=${S.slugA}`, S.su, file, 'm.xlsx', { fields: { mapping: '{not json' } }); assert.equal(bad.status, 400);
  // a title above the headings is skipped; a heading that says "ip addr" and a column without heading
  const titled = await xlsx([['Inventory export'], [], ['Name', 'ip addr', 'owner'], ['t-1', S.ip.n1, 'olga']]);
  r = await verify(S.slugA, S.su, titled, 't.xlsx'); assert.equal(r.status, 200); assert.equal(r.json.file.headerRow, 3); assert.equal(byRow(r.json)[4].state, 'new');
  assert.deepEqual(r.json.columns.map((c) => c.field), ['name', 'ip', 'owner']);
});

test('csv: comma with a BOM, semicolon, tab, Excel "sep=" line, Windows-1252, quotes; xlsx gives the same plan', { skip: SKIP }, async () => {
  const rows = [['Server Name', 'IP Address', 'Owner', 'Notes'], ['c-1', S.ip.n1, 'Zoë', 'a, "quoted"; value'], ['c-2', S.ip.x1, 'carl', 'line1\nline2']];
  const ref = (await verify(S.slugA, S.su, await xlsx(rows), 'r.xlsx')).json;
  for (const [label, buf] of [['comma+BOM', csv(rows, { bom: true })], ['semicolon', csv(rows, { sep: ';' })], ['tab', csv(rows, { sep: '\t' })], ['LF only', csv(rows, { eol: '\n' })],
    ['sep line', Buffer.concat([Buffer.from('sep=;\r\n'), csv(rows, { sep: ';' })])]]) {
    const r = await verify(S.slugA, S.su, buf, 'f.csv'); assert.equal(r.status, 200, `${label}: ${r.text}`);
    assert.deepEqual(r.json.summary, ref.summary, label); assert.deepEqual(r.json.columns.map((c) => c.field), ref.columns.map((c) => c.field), label);
    assert.equal(r.json.columns.find((c) => c.heading === 'Notes').sample, 'a, "quoted"; value', label);
    const a1 = r.json.rows.find((x) => x.ip === S.ip.x1); assert.equal(a1.state, 'update', label); assert.deepEqual(a1.fill, ['notes'], `${label}: the stored owner is not filled again`);
  }
  const semi = (await verify(S.slugA, S.su, csv(rows, { sep: ';' }), 'f.csv')).json; assert.equal(semi.file.delimiter, ';'); assert.equal(semi.file.kind, 'csv');
  // Excel's ANSI "CSV (Comma delimited)": 0xE9 is "e" with an acute accent, not UTF-8
  const ansi = Buffer.concat([Buffer.from('Server Name,IP Address,Owner\r\n', 'latin1'), Buffer.from(`caf\xe9-1,${S.ip.n1},Jos\xe9\r\n`, 'latin1')]);
  const a = await verify(S.slugA, S.su, ansi, 'ansi.csv'); assert.equal(a.status, 200); assert.equal(byRow(a.json)[2].name, 'café-1'); assert.equal(a.json.columns.find((c) => c.heading === 'Owner').sample, 'José');
  // a CSV with no usable heading
  assert.equal((await verify(S.slugA, S.su, Buffer.from('\r\n\r\n'), 'blank.csv')).status, 400);
});

test('commit: Import Selected writes exactly the chosen rows, fills only empty fields, never returns or replaces a password; one audit entry', { skip: SKIP }, async () => {
  const file = await xlsx(mainRows());
  const stamp = new Date();
  // rows 3 (update of a1) and 11 (update of a3)
  const r = await commit(S.slugA, S.su, file, 'servers.xlsx', [3, 11]); assert.equal(r.status, 200, r.text);
  assert.equal(r.json.created, 0); assert.equal(r.json.updated, 2); assert.equal(r.json.skipped, 0); assert.deepEqual(r.json.failures, []); assert.equal(r.json.requested, 2);
  const a1 = await q1('SELECT data, secrets, location, asset_owner, server_status FROM inventory_records WHERE id = $1', [S.ids.a1]);
  assert.equal(a1.data.owner, 'alice', 'a value that was there is never overwritten'); assert.equal(a1.data.status, 'Active');
  assert.equal(a1.data.location, 'Boston'); assert.equal(a1.data.notes, 'filled notes'); assert.equal(a1.location, 'Boston', 'the promoted column follows'); assert.equal(a1.asset_owner, 'alice');
  assert.equal(a1.secrets.root_pw, S.secretA1, 'the stored password is untouched');
  const a3 = await q1('SELECT data, secrets FROM inventory_records WHERE id = $1', [S.ids.a3]);
  assert.equal(a3.data.location, 'Berlin'); assert.ok(a3.secrets.root_pw && a3.secrets.root_pw.startsWith('v1:') && !a3.secrets.root_pw.includes('Fresh-pw'), 'a password is set where there was none, encrypted');
  const a2 = await q1('SELECT updated_at FROM inventory_records WHERE id = $1', [S.ids.a2]); assert.ok(new Date(a2.updated_at) < stamp, 'a row that was not chosen is untouched');
  // the new rows were not chosen
  assert.equal((await q1('SELECT count(*)::int AS n FROM inventory_records WHERE ip_address = ANY($1)', [[S.ip.n1, S.ip.n12]])).n, 0);
  // one audit entry, counts and the file name only
  let audit = null;
  for (let i = 0; i < 20 && !audit; i++) { audit = await q1("SELECT * FROM audit_logs WHERE action = 'import' AND entity = $1 ORDER BY id DESC LIMIT 1", [`page:${S.slugA}`]); if (!audit) await new Promise((x) => setTimeout(x, 100)); }
  assert.ok(audit, 'an audit entry'); assert.equal(audit.details.created, 0); assert.equal(audit.details.updated, 2); assert.equal(audit.details.skipped, 0); assert.equal(audit.details.file, 'servers.xlsx');
  const text = JSON.stringify(audit.details); for (const v of [...SENT, 'Boston', 'Berlin', 'alice', S.ip.x1]) assert.ok(!text.includes(v), `the audit entry holds no value (${v})`);
  assert.equal((await q1("SELECT count(*)::int AS n FROM audit_logs WHERE action = 'import' AND entity = $1", [`page:${S.slugA}`])).n, 1, 'one entry per import');
  // a second verify: those two are now up to date
  const v2 = (await verify(S.slugA, S.su, file, 'servers.xlsx')).json; assert.equal(byRow(v2)[3].state, 'uptodate'); assert.equal(byRow(v2)[11].state, 'uptodate');
  assert.deepEqual(v2.summary, { new: 3, update: 0, uptodate: 3, elsewhere: 1, invalid: 5, total: 12, blank: 0 });
});

test('commit: Import to list (all new + update rows), rows that cannot be imported are reported, importing twice does not duplicate', { skip: SKIP }, async () => {
  const file = await xlsx(mainRows(), { rawRows: (ws) => { ws.getCell('G2').value = { formula: '1+1', result: 2 }; } });
  const plan = (await verify(S.slugA, S.su, file, 'servers.xlsx')).json;
  const importable = plan.rows.filter((x) => x.state === 'new' || x.state === 'update').map((x) => x.row);
  assert.deepEqual(importable, [2, 8, 13]);
  // ask for some rows that cannot be imported as well: they are skipped with their reason, the others are saved
  const r = await commit(S.slugA, S.su, file, 'servers.xlsx', [...importable, 5, 6, 4, 99]); assert.equal(r.status, 200, r.text);
  assert.equal(r.json.created, 3); assert.equal(r.json.updated, 0); assert.equal(r.json.skipped, 4);
  const why = Object.fromEntries(r.json.failures.map((f) => [f.row, f.reason]));
  assert.match(why[5], new RegExp(`"${S.tB}"`)); assert.match(why[5], /Asset Transfer/); assert.match(why[6], /IP address is missing/); assert.match(why[4], /up to date/i); assert.match(why[99], /not in the file/);
  const made = await Q('SELECT ip_address, vm_name, data, is_decommissioned FROM inventory_records WHERE ip_address = ANY($1) AND NOT is_decommissioned ORDER BY ip_address', [[S.ip.n1, S.ip.x9, S.ip.n12]]);
  assert.equal(made.length, 3);
  const n1 = made.find((m) => m.ip_address === S.ip.n1); assert.equal(n1.vm_name, 'new-1'); assert.equal(n1.data.cost, 12.5); assert.equal(n1.data.owner, 'carol'); assert.equal(n1.data.notes, '2', 'the saved result of a formula, not the formula');
  const n12 = made.find((m) => m.ip_address === S.ip.n12); assert.equal(n12.data.notes, 'ab', 'the control character is stripped');
  const sec = await q1('SELECT secrets FROM inventory_records WHERE ip_address = $1 AND NOT is_decommissioned', [S.ip.n1]); assert.ok(sec.secrets.root_pw.startsWith('v1:') && !sec.secrets.root_pw.includes('Pw-new-1'));
  assert.equal((await q1('SELECT is_decommissioned FROM inventory_records WHERE id = $1', [S.ids.d9])).is_decommissioned, true, 'the decommissioned record is still decommissioned, next to the new one');
  // the same file again: nothing new, nothing duplicated
  const again = await commit(S.slugA, S.su, file, 'servers.xlsx', importable); assert.equal(again.status, 200);
  assert.equal(again.json.created, 0); assert.equal(again.json.updated, 0); assert.equal(again.json.skipped, 3); assert.ok(again.json.failures.every((f) => /up to date/i.test(f.reason)));
  assert.equal((await q1('SELECT count(*)::int AS n FROM inventory_records WHERE ip_address = ANY($1) AND NOT is_decommissioned', [[S.ip.n1, S.ip.x9, S.ip.n12]])).n, 3);
  // commit input checks
  assert.equal((await commit(S.slugA, S.su, file, 'servers.xlsx', [])).status, 400);
  assert.equal((await commit(S.slugA, S.su, file, 'servers.xlsx', ['2'])).status, 400);
  assert.equal((await upload(`/record-import/commit?slug=${S.slugA}`, S.su, file, 'servers.xlsx', { fields: { rows: 'x' } })).status, 400);
});

test('commit: every row is checked again against the database; a row that fails alone is rolled back, the others are kept', { skip: SKIP }, async () => {
  const p = { r1: uip(), r2: uip(), r3: uip(), r4: uip() }; const tag = `RV${run}`;
  const file = await xlsx([['Server Name', 'IP Address', 'Owner', 'Asset Tag', 'Root Password'],
    ['rv-1', p.r1, 'o1', '', ''], ['rv-2', p.r2, 'o2', '', ''], ['rv-3', p.r3, 'o3', tag, 'late-pw-9'], ['rv-4', p.r4, 'o4', '', '']]);
  const v = (await verify(S.slugA, S.su, file, 'rv.xlsx')).json; assert.deepEqual(v.summary, { new: 4, update: 0, uptodate: 0, elsewhere: 0, invalid: 0, total: 4, blank: 0 });
  // after the verify: someone adds r1 on page B, r2 on page A (name only), and the asset tag of rv-3 is taken on page B
  assert.equal((await http('POST', `/p/${S.slugB}/records`, { token: S.su, body: { data: { name: 'late-b', ip: p.r1 } } })).status, 201);
  assert.equal((await http('POST', `/p/${S.slugA}/records`, { token: S.su, body: { data: { name: 'late-a', ip: p.r2 } } })).status, 201);
  assert.equal((await http('POST', `/p/${S.slugB}/records`, { token: S.su, body: { data: { name: 'tag-b', ip: uip(), tag } } })).status, 201);
  const r = await commit(S.slugA, S.su, file, 'rv.xlsx', [2, 3, 4, 5]); assert.equal(r.status, 200, r.text);
  assert.equal(r.json.created, 1, 'rv-4 only'); assert.equal(r.json.updated, 1, 'rv-2 became an update of the record that appeared'); assert.equal(r.json.skipped, 2);
  const why = Object.fromEntries(r.json.failures.map((f) => [f.row, f.reason]));
  assert.match(why[2], new RegExp(`"${S.tB}"`), 'rv-1 is now elsewhere: skipped, not failed hard');
  assert.match(why[4], /Asset tag/i, 'rv-3 fails at the save on its own');
  assert.equal((await q1('SELECT count(*)::int AS n FROM inventory_records WHERE ip_address = $1', [p.r3])).n, 0, 'no half-written record');
  assert.equal((await q1('SELECT count(*)::int AS n FROM inventory_records WHERE ip_address = $1 AND page_id = (SELECT id FROM inventory_pages WHERE slug = $2)', [p.r1, S.slugA])).n, 0);
  assert.equal((await q1('SELECT data FROM inventory_records WHERE ip_address = $1', [p.r2])).data.owner, 'o2');
  assert.equal((await q1('SELECT vm_name FROM inventory_records WHERE ip_address = $1', [p.r4])).vm_name, 'rv-4');
  assert.equal((await q1("SELECT count(*)::int AS n FROM inventory_records WHERE secrets::text LIKE '%v1:%' AND ip_address = $1", [p.r3])).n, 0);
});

test('a unique field: two rows of the file with the same value; and a value another record already has', { skip: SKIP }, async () => {
  const sn = `SN-${run}`; const a = uip(); const b = uip(); const c = uip();
  const file = await xlsx([['Server Name', 'IP Address', 'Serial No', 'Asset Tag'], ['u-1', a, sn, `U${run}1`], ['u-2', b, sn, `U${run}1`], ['u-3', c, `${sn}-3`, '']]);
  const v = (await verify(S.slugA, S.su, file, 'u.xlsx')).json; const R = byRow(v);
  assert.equal(R[2].state, 'new'); assert.equal(R[3].state, 'invalid'); assert.match(R[3].error, /also on row 2/); assert.equal(R[4].state, 'new');
  const r = await commit(S.slugA, S.su, file, 'u.xlsx', [2, 3, 4]); assert.equal(r.json.created, 2); assert.equal(r.json.skipped, 1);
  // the serial number is now used on this page
  const v2 = (await verify(S.slugA, S.su, await xlsx([['Server Name', 'IP Address', 'Serial No'], ['u-9', uip(), sn]]), 'u2.xlsx')).json; assert.equal(byRow(v2)[2].state, 'invalid'); assert.match(byRow(v2)[2].error, /already used on this page/);
});

test('the per-page importer still works as before', { skip: SKIP }, async () => {
  const ip = uip();
  const file = await xlsx([['Server Name *', 'IP Address', 'Owner'], ['old-1', ip, 'olaf']]);
  const prev = await upload(`/p/${S.slugA}/records/import?mode=preview`, S.su, file, 'old.xlsx'); assert.equal(prev.status, 200, prev.text); assert.equal(prev.json.summary.create, 1);
  const done = await upload(`/p/${S.slugA}/records/import?mode=commit&skip_errors=true`, S.su, file, 'old.xlsx'); assert.equal(done.status, 200, done.text); assert.equal(done.json.created, 1);
  assert.equal((await q1('SELECT data FROM inventory_records WHERE ip_address = $1', [ip])).data.owner, 'olaf');
  // and this tool sees that record
  const v = (await verify(S.slugA, S.su, file, 'old.xlsx')).json; assert.equal(byRow(v)[2].state, 'uptodate');
});

test('a larger file: 1500 rows verify in reasonable time', { skip: SKIP }, async () => {
  const rows = [['Server Name', 'IP Address', 'Owner']];
  for (let i = 0; i < 1500; i++) rows.push([`bulk-${i}`, `10.${160 + (i >> 16)}.${(i >> 8) & 255}.${i & 255}`, `own-${i}`]);
  const t0 = Date.now(); const r = await verify(S.slugA, S.su, csv(rows), 'bulk.csv'); const ms = Date.now() - t0;
  assert.equal(r.status, 200, r.text); assert.equal(r.json.summary.new + r.json.summary.elsewhere + r.json.summary.update + r.json.summary.uptodate, 1500);
  assert.ok(ms < 20000, `verify took ${ms} ms`);
});

test('no response ever holds a password', { skip: SKIP }, async () => {
  for (const pw of SENT) for (const b of bodies) assert.ok(!b.includes(pw), `a response holds the password ${pw}`);
});
