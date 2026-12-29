// End-to-end tests of the export WITH saved passwords: the "Export with passwords" Excel file of a records page (GET /api/p/:slug/records/export-with-passwords) and
// Administration > Export Passwords (/api/password-export), against a running server.
//   BASE_URL=http://localhost:4000 TEST_EMAIL=... TEST_PASSWORD=... TEST_DB_NAME=inv_pwx_test node --test --test-concurrency=1 test/password-export.test.js
// Use a THROW-AWAY database: the tests create pages, users, roles and records. Start the server on it (DB_NAME=inv_pwx_test) and give the same name as TEST_DB_NAME.
// The tests also connect to that database (DB_HOST, DB_PORT, DB_USER, DB_PASSWORD as for the server; when DB_PASSWORD is not in the environment they are read from backend/.env,
// never the database name) to look at the audit log. Without BASE_URL, TEST_EMAIL, TEST_PASSWORD and TEST_DB_NAME every test is skipped. The database name must start with "inv_" or "test".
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
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

// Every password typed in this file. None may ever be in the audit log, in a plain CSV export or in a JSON response.
const SECRETS = ['=1+1', '007', '+cmd|calc', 'Adm-1', 'pässwörd✓', 'Old-pw-9', 'B-secret-1', 'Late-pw-1'];

async function http(method, path, { token, body, form } = {}) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  let payload;
  if (form) payload = form; else if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const r = await fetch(BASE + '/api' + path, { method, headers, body: payload });
  const buf = Buffer.from(await r.arrayBuffer()); const text = buf.toString('utf8');
  let json = null; try { json = JSON.parse(text); } catch { /* a file */ }
  return { status: r.status, json, text, buf, headers: r.headers };
}
const sheets = async (buf) => { const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf); return wb; };
const rowsOf = (ws) => { const head = ws.getRow(1).values.slice(1).map((v) => String(v)); const out = []; for (let r = 2; r <= ws.rowCount; r++) { const o = {}; head.forEach((h, i) => { o[h] = ws.getRow(r).getCell(i + 1).value; }); out.push(o); } return out; };
const byName = (rows) => Object.fromEntries(rows.map((r) => [r['Server Name *'], r]));

let pg = null;
test.after(async () => { if (pg) await pg.end().catch(() => {}); });
const Q = async (sql, params) => (await pg.query(sql, params)).rows;

const cfgA = () => ({
  fields: [
    { key: 'name', label: 'Server Name', type: 'text', role: 'name', required: true },
    { key: 'status', label: 'Status', type: 'select', role: 'status', options: ['Active', 'Inactive'] },
    { key: 'cost', label: 'Cost', type: 'number' },
    { key: 'serial', label: 'Serial No', type: 'text' },
    { key: 'root_pw', label: 'Root Password', type: 'password' },
    { key: 'admin_pw', label: 'Admin Password', type: 'password' },
  ],
  form: { sections: [{ id: 's1', title: 'All', columns: 2, items: ['name', 'status', 'cost', 'serial', 'root_pw', 'admin_pw'].map((key) => ({ key })) }] },
  table: { columns: [{ key: 'name' }, { key: 'status' }], filters: [], pageSize: 25, sort: { key: 'name', order: 'asc' } },
});
const cfgB = () => ({
  fields: [{ key: 'name', label: 'Name', type: 'text', role: 'name' }, { key: 'secret', label: 'Login Secret', type: 'password' }],
  form: { sections: [{ id: 's1', title: 'All', columns: 1, items: ['name', 'secret'].map((key) => ({ key })) }] },
  table: { columns: [{ key: 'name' }], filters: [], pageSize: 25, sort: { key: 'name', order: 'asc' } },
});
const cfgN = () => ({
  fields: [{ key: 'name', label: 'Name', type: 'text', role: 'name' }, { key: 'note', label: 'Note', type: 'text' }],
  form: { sections: [{ id: 's1', title: 'All', columns: 1, items: ['name', 'note'].map((key) => ({ key })) }] },
  table: { columns: [{ key: 'name' }], filters: [], pageSize: 25, sort: { key: 'name', order: 'asc' } },
});
const exportAudit = async (entity) => Q("SELECT * FROM audit_logs WHERE action IN ('export_passwords') AND entity = $1 ORDER BY id", [entity]);

test('setup: users, roles, pages, records and the audit connection', { skip: SKIP }, async () => {
  const l = await http('POST', '/auth/login', { body: SUPER }); assert.equal(l.status, 200, l.text); S.su = l.json.token;
  S.slugA = `pxa-${run}`; S.slugB = `pxb-${run}`; S.slugN = `pxn-${run}`; S.slugV = `pxv-${run}`; S.slugR = `pxr-${run}`; S.slugL = `pxl-${run}`;
  S.tA = `Px Servers ${run}`; S.tB = `Px ${run} / Other [B]`; S.tN = `Px NoPw ${run}`;
  for (const [slug, title, cfg] of [[S.slugA, S.tA, cfgA()], [S.slugB, S.tB, cfgB()], [S.slugN, S.tN, cfgN()], [S.slugR, `Px Round ${run}`, cfgA()]]) {
    const p = await http('POST', '/pages', { token: S.su, body: { slug, title, kind: 'records', config: cfg } }); assert.equal(p.status, 201, p.text);
  }
  assert.equal((await http('POST', '/pages', { token: S.su, body: { slug: S.slugV, title: `Px View ${run}`, kind: 'view', config: { sources: [S.slugA], columns: [{ id: 'c1', label: 'Name', keys: ['name'] }] } } })).status, 201);
  const kA = `page:${S.slugA}`; const kB = `page:${S.slugB}`;
  const role = async (name, pages, can_write) => assert.equal((await http('POST', '/roles', { token: S.su, body: { name: `${name}_${run}`, pages, can_write } })).status, 201);
  await role('px_mgr', ['admin-export-passwords', kA], false);        // holds the Export Passwords key and page A only
  await role('px_nokey', [kA, kB], false);                            // may open A and B, does not hold the Export Passwords key
  await role('px_nopage', ['dashboard'], false);                      // holds neither
  const mk = async (role, tag, can_view_passwords) => {
    const email = `px${tag}-${run}@example.com`;
    assert.equal((await http('POST', '/users', { token: S.su, body: { email, password: PW, role, can_view_passwords } })).status, 201);
    return (await http('POST', '/auth/login', { body: { email, password: PW } })).json.token;
  };
  S.adminNoPw = await mk('admin', 'an', false);            // every page, but may not view passwords
  S.adminPw = await mk('admin', 'ap', true);               // every page and may view passwords
  S.mgr = await mk(`px_mgr_${run}`, 'mg', true);
  S.nokey = await mk(`px_nokey_${run}`, 'nk', true);
  S.nopage = await mk(`px_nopage_${run}`, 'np', true);
  S.viewer = await mk('viewer', 'vw', true);              // a viewer can never hold the permission
  const rec = async (slug, data) => { const r = await http('POST', `/p/${slug}/records`, { token: S.su, body: { data } }); assert.equal(r.status, 201, r.text); return r.json.id; };
  S.ids = {
    a1: await rec(S.slugA, { name: 'srv-a1', status: 'Active', cost: '12.5', serial: 'S1', root_pw: '=1+1', admin_pw: 'Adm-1' }),
    a2: await rec(S.slugA, { name: 'srv-a2', status: 'Inactive', cost: '3', root_pw: '007' }),
    a3: await rec(S.slugA, { name: 'srv-a3', status: 'Active', root_pw: '+cmd|calc', admin_pw: 'pässwörd✓' }),
    a4: await rec(S.slugA, { name: 'srv-a4', status: 'Active' }),
    d9: await rec(S.slugA, { name: 'gone-9', status: 'Active', root_pw: 'Old-pw-9' }),
    b1: await rec(S.slugB, { name: 'other-b1', secret: 'B-secret-1' }),
    n1: await rec(S.slugN, { name: 'plain-n1', note: 'x' }),
  };
  assert.equal((await http('POST', `/p/${S.slugA}/records/${S.ids.d9}/decommission`, { token: S.su, body: { reason: 'test' } })).status, 200);
  const { Client } = require('pg');
  const env = { ...process.env };
  if (!env.DB_PASSWORD) { try { const f = require('path').join(__dirname, '..', '.env'); const cfg = require('dotenv').parse(require('fs').readFileSync(f)); for (const k of ['DB_HOST', 'DB_PORT', 'DB_USER', 'DB_PASSWORD']) if (env[k] === undefined && cfg[k] !== undefined) env[k] = cfg[k]; } catch { /* no .env */ } }
  pg = new Client({ host: env.DB_HOST || 'localhost', port: parseInt(env.DB_PORT, 10) || 5432, user: env.DB_USER || 'postgres', password: env.DB_PASSWORD || '', database: DBN });
  await pg.connect();
  assert.equal((await Q('SELECT current_database() AS d'))[0].d, DBN);
  assert.ok((await Q('SELECT 1 FROM inventory_pages WHERE slug = $1', [S.slugA]))[0], 'the server is not running on TEST_DB_NAME');
});

// ------------------------------------------------------------------------------------------------ the file of one page
test('page export: an Excel file with every record and its passwords exactly as saved, in the import template layout', { skip: SKIP }, async () => {
  const r = await http('GET', `/p/${S.slugA}/records/export-with-passwords`, { token: S.su });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.headers.get('content-type'), XLSX_MIME); assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.match(r.headers.get('content-disposition'), new RegExp(`^attachment; filename="${S.slugA}-with-passwords-\\d{4}-\\d{2}-\\d{2}\\.xlsx"$`));
  const wb = await sheets(r.buf);
  assert.deepEqual(wb.worksheets.map((w) => w.name), [S.tA, 'Notes'].map((n) => n.slice(0, 31)));
  const ws = wb.worksheets[0]; const rows = byName(rowsOf(ws));
  assert.deepEqual(Object.keys(rows).sort(), ['gone-9', 'srv-a1', 'srv-a2', 'srv-a3', 'srv-a4'], 'every record, the decommissioned one too (the default is all)');
  // the same header row as the import template, plus the state column
  const tpl = await http('GET', `/p/${S.slugA}/records/template`, { token: S.su }); assert.equal(tpl.status, 200);
  const tplHead = (await sheets(tpl.buf)).worksheets[0].getRow(1).values.slice(1);
  assert.deepEqual(ws.getRow(1).values.slice(1), [...tplHead, 'Decommissioned']);
  // exactness: =, + and leading zeros survive, as text cells with the text format
  assert.equal(rows['srv-a1']['Root Password'], '=1+1'); assert.equal(rows['srv-a2']['Root Password'], '007'); assert.equal(rows['srv-a3']['Root Password'], '+cmd|calc');
  assert.equal(rows['srv-a1']['Admin Password'], 'Adm-1'); assert.equal(rows['srv-a3']['Admin Password'], 'pässwörd✓'); assert.equal(rows['gone-9']['Root Password'], 'Old-pw-9');
  for (let i = 2; i <= ws.rowCount; i++) for (const c of [5, 6]) { const cell = ws.getRow(i).getCell(c); if (cell.value) { assert.equal(typeof cell.value, 'string'); assert.equal(cell.numFmt, '@'); } }
  assert.ok(!rows['srv-a4']['Root Password'] && !rows['srv-a4']['Admin Password'], 'a record with no saved password has empty cells');
  assert.equal(rows['srv-a1']['Cost'], 12.5, 'a number field holds a number'); assert.equal(rows['srv-a1']['Serial No'], 'S1');
  assert.equal(rows['gone-9']['Decommissioned'], 'Yes'); assert.ok(!rows['srv-a1']['Decommissioned']);
  const notes = wb.worksheets[1].getColumn(1).values.filter(Boolean).join('\n'); assert.match(notes, /plain text/); assert.match(notes, /5 record\(s\) and 6 password\(s\) on 1 sheet\(s\)/, 'six saved passwords: two each on a1 and a3, one each on a2 and the decommissioned record');
});

test('page export: the list filters decide which records are in the file', { skip: SKIP }, async () => {
  const names = async (qs) => { const r = await http('GET', `/p/${S.slugA}/records/export-with-passwords${qs}`, { token: S.su }); assert.equal(r.status, 200, r.text); return rowsOf((await sheets(r.buf)).worksheets[0]).map((x) => x['Server Name *']).sort(); };
  assert.deepEqual(await names('?show=active'), ['srv-a1', 'srv-a2', 'srv-a3', 'srv-a4']);
  assert.deepEqual(await names('?show=decommissioned'), ['gone-9']);
  assert.deepEqual(await names('?show=all&f_status=Inactive'), ['srv-a2']);
  assert.deepEqual(await names('?show=active&f_status=Active'), ['srv-a1', 'srv-a3', 'srv-a4']);
  assert.deepEqual(await names('?q=srv-a2'), ['srv-a2']);
  assert.deepEqual(await names('?f_root_pw=007'), ['gone-9', 'srv-a1', 'srv-a2', 'srv-a3', 'srv-a4'], 'a password field is not a filter: it is ignored, never searched');
});

test('page export: needs the permission to view passwords, and the page', { skip: SKIP }, async () => {
  const url = `/p/${S.slugA}/records/export-with-passwords`;
  const before = (await exportAudit(`page:${S.slugA}`)).length;
  for (const [who, t] of [['an admin without the permission', S.adminNoPw], ['a viewer', S.viewer]]) {
    const r = await http('GET', url, { token: t }); assert.equal(r.status, 403, who); assert.match(r.json.error, /not allowed to view passwords/);
  }
  const np = await http('GET', url, { token: S.nopage }); assert.equal(np.status, 403, 'holds the permission but not the page'); assert.match(np.json.error, /do not have access to this page/);
  assert.equal((await http('GET', url, {})).status, 401);
  assert.equal((await exportAudit(`page:${S.slugA}`)).length, before, 'a refused export writes no export entry');
  for (const [who, t] of [['the permission and the page (a custom role, no Export Passwords key)', S.nokey], ['an admin with the permission', S.adminPw], ['the superadmin', S.su]]) {
    const r = await http('GET', url, { token: t }); assert.equal(r.status, 200, who); assert.equal(r.headers.get('content-type'), XLSX_MIME);
  }
});

test('page export: a page without a password field, a view page and an unknown page are refused', { skip: SKIP }, async () => {
  let r = await http('GET', `/p/${S.slugN}/records/export-with-passwords`, { token: S.su }); assert.equal(r.status, 400); assert.match(r.json.error, /no password field/);
  r = await http('GET', `/p/${S.slugV}/records/export-with-passwords`, { token: S.su }); assert.equal(r.status, 400); assert.match(r.json.error, /not available for this kind of page/);
  r = await http('GET', `/p/nope-${run}/records/export-with-passwords`, { token: S.su }); assert.equal(r.status, 404);
});

test('page export: every export is in the audit log (counts and filters, never a password), and the plain CSV export still leaves passwords out', { skip: SKIP }, async () => {
  const e = `page:${S.slugA}`; const rows = await exportAudit(e);
  assert.ok(rows.length >= 3, 'the successful exports above were recorded');
  const last = rows[rows.length - 1];
  assert.equal(last.entity_id, null); assert.ok(last.user_email.endsWith('@example.com') || last.user_email === SUPER.email); assert.ok(last.ip);
  assert.equal(last.details.records, 5); assert.equal(last.details.undecryptable, 0); assert.equal(last.details.pages[0].slug, S.slugA);
  assert.ok(rows.some((x) => x.details.filtered === true) && rows.some((x) => x.details.filtered === false), 'whether the list was filtered is recorded');
  const all = JSON.stringify(await Q("SELECT details FROM audit_logs WHERE action IN ('export_passwords')"));
  for (const s of SECRETS) assert.ok(!all.includes(s), `the audit log never holds "${s}"`);
  // the existing plain export is unchanged: no password column, no password text
  const csv = await http('GET', `/p/${S.slugA}/records/export`, { token: S.su }); assert.equal(csv.status, 200);
  assert.ok(!/password/i.test(csv.text.split('\n')[0]), 'no password column'); for (const s of SECRETS) assert.ok(!csv.text.includes(s), `the CSV never holds "${s}"`);
});

test('page export: the file can be imported back into a page of the same layout, with every password intact', { skip: SKIP }, async () => {
  const x = await http('GET', `/p/${S.slugA}/records/export-with-passwords`, { token: S.su }); assert.equal(x.status, 200);
  const fd = new FormData(); fd.append('file', new Blob([x.buf], { type: XLSX_MIME }), 'back.xlsx');
  const imp = await http('POST', `/p/${S.slugR}/records/import?mode=commit`, { token: S.su, form: fd }); assert.equal(imp.status, 200, imp.text);
  assert.equal(imp.json.created, 5); assert.equal(imp.json.skipped, 0); assert.equal(imp.json.passwords, 4);
  const list = await http('GET', `/p/${S.slugR}/records?pageSize=50&show=all`, { token: S.su }); assert.equal(list.status, 200);
  const id = (n) => list.json.rows.find((q) => q.data.name === n).id;
  const reveal = async (n, key) => (await http('GET', `/p/${S.slugR}/records/${id(n)}/secrets/${key}`, { token: S.su })).json.password;
  assert.equal(await reveal('srv-a1', 'root_pw'), '=1+1'); assert.equal(await reveal('srv-a2', 'root_pw'), '007'); assert.equal(await reveal('srv-a3', 'root_pw'), '+cmd|calc');
  assert.equal(await reveal('srv-a1', 'admin_pw'), 'Adm-1'); assert.equal(await reveal('srv-a3', 'admin_pw'), 'pässwörd✓'); assert.equal(await reveal('gone-9', 'root_pw'), 'Old-pw-9');
  assert.equal(list.json.rows.find((q) => q.id === id('srv-a4')).secret_keys.length, 0);
});

// ------------------------------------------------------------------------------------------------ Administration > Export Passwords
test('targets: the records pages with a password field the user may open, with counts, read live', { skip: SKIP }, async () => {
  let r = await http('GET', '/password-export/targets', { token: S.su }); assert.equal(r.status, 200, r.text); assert.equal(r.headers.get('cache-control'), 'no-store');
  const by = Object.fromEntries(r.json.map((t) => [t.slug, t]));
  assert.ok(by[S.slugA] && by[S.slugB] && by[S.slugR], 'the pages with a password field');
  assert.ok(!by[S.slugN], 'no password field: not listed'); assert.ok(!by[S.slugV], 'a view page: not listed');
  assert.equal(by[S.slugA].title, S.tA); assert.deepEqual(by[S.slugA].passwordFields, [{ key: 'root_pw', label: 'Root Password' }, { key: 'admin_pw', label: 'Admin Password' }]);
  assert.equal(by[S.slugA].records, 5); assert.equal(by[S.slugA].decommissioned, 1); assert.equal(by[S.slugA].withPassword, 4);
  assert.equal(by[S.slugB].records, 1); assert.equal(by[S.slugB].decommissioned, 0); assert.equal(by[S.slugB].withPassword, 1);
  assert.ok(!JSON.stringify(r.json).includes('B-secret-1'), 'the list holds no password');
  // a page designed now is listed without a restart
  const late = await http('POST', '/pages', { token: S.su, body: { slug: S.slugL, title: `Px Late ${run}`, kind: 'records', config: cfgB() } }); assert.equal(late.status, 201, late.text);
  await http('POST', `/p/${S.slugL}/records`, { token: S.su, body: { data: { name: 'late-1', secret: 'Late-pw-1' } } });
  r = await http('GET', '/password-export/targets', { token: S.adminPw }); assert.ok(r.json.some((t) => t.slug === S.slugL), 'the new page is listed (an admin gets every page)');
  // a user sees the pages they hold, no more
  r = await http('GET', '/password-export/targets', { token: S.mgr }); assert.equal(r.status, 200); assert.deepEqual(r.json.map((t) => t.slug), [S.slugA]);
});

test('targets and download: need the Export Passwords key AND the permission to view passwords', { skip: SKIP }, async () => {
  const dl = `/password-export/download?slugs=${S.slugA}`;
  for (const [who, t, re] of [['admin without the permission', S.adminNoPw, /not allowed to view passwords/], ['viewer', S.viewer, null], ['a role without the key', S.nokey, null], ['a role with neither', S.nopage, null]]) {
    for (const path of ['/password-export/targets', dl]) { const r = await http('GET', path, { token: t }); assert.equal(r.status, 403, `${who}: ${path}`); if (re) assert.match(r.json.error, re); }
  }
  for (const path of ['/password-export/targets', dl]) assert.equal((await http('GET', path, {})).status, 401);
  assert.equal((await http('GET', dl, { token: S.mgr })).status, 200, 'the key and the permission: allowed');
});

test('download: one sheet per page in the order asked, names safe for Excel, passwords exact, then the notes sheet', { skip: SKIP }, async () => {
  const r = await http('GET', `/password-export/download?slugs=${S.slugB},${S.slugA}`, { token: S.su });
  assert.equal(r.status, 200, r.text); assert.equal(r.headers.get('content-type'), XLSX_MIME); assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.match(r.headers.get('content-disposition'), /^attachment; filename="inventory-passwords-\d{4}-\d{2}-\d{2}\.xlsx"$/);
  const wb = await sheets(r.buf); const safe = (t) => t.replace(/[\\/*?:[\]]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 31);
  assert.deepEqual(wb.worksheets.map((w) => w.name), [safe(S.tB), safe(S.tA), 'Notes'], 'a "/" and "[ ]" in a page title cannot break the workbook');
  const b = rowsOf(wb.worksheets[0]); assert.equal(b.length, 1); assert.equal(b[0]['Login Secret'], 'B-secret-1');
  const a = byName(rowsOf(wb.worksheets[1])); assert.equal(Object.keys(a).length, 5); assert.equal(a['srv-a1']['Root Password'], '=1+1'); assert.equal(a['srv-a2']['Root Password'], '007'); assert.equal(a['gone-9']['Decommissioned'], 'Yes');
  // the same page named twice, and the repeated-parameter form, give the same sheets
  let r2 = await http('GET', `/password-export/download?slugs=${S.slugA},${S.slugA}`, { token: S.su }); assert.equal((await sheets(r2.buf)).worksheets.length, 2, 'a page named twice is exported once');
  r2 = await http('GET', `/password-export/download?slugs=${S.slugA}&slugs=${S.slugB}`, { token: S.su }); assert.deepEqual((await sheets(r2.buf)).worksheets.map((w) => w.name), [safe(S.tA), safe(S.tB), 'Notes']);
});

test('download: show=active leaves the decommissioned records out', { skip: SKIP }, async () => {
  const r = await http('GET', `/password-export/download?slugs=${S.slugA}&show=active`, { token: S.su }); assert.equal(r.status, 200);
  assert.deepEqual(rowsOf((await sheets(r.buf)).worksheets[0]).map((x) => x['Server Name *']).sort(), ['srv-a1', 'srv-a2', 'srv-a3', 'srv-a4']);
  const all = await http('GET', `/password-export/download?slugs=${S.slugA}&show=bogus`, { token: S.su }); assert.equal(rowsOf((await sheets(all.buf)).worksheets[0]).length, 5, 'an unknown value means all');
});

test('download: only pages the user may open, only records pages with a password field, and sensible limits', { skip: SKIP }, async () => {
  const get = (qs, t = S.su) => http('GET', `/password-export/download${qs}`, { token: t });
  let r = await get(`?slugs=${S.slugA},${S.slugB}`, S.mgr); assert.equal(r.status, 403); assert.match(r.json.error, /do not have access to/);
  r = await get(`?slugs=${S.slugN}`); assert.equal(r.status, 400); assert.match(r.json.error, /has no password field/);
  r = await get(`?slugs=${S.slugV}`); assert.equal(r.status, 400); assert.match(r.json.error, /is not a records page/);
  r = await get(`?slugs=nope-${run}`); assert.equal(r.status, 404);
  r = await get('?slugs=Bad%20Slug!'); assert.equal(r.status, 400);
  r = await get(''); assert.equal(r.status, 400); assert.match(r.json.error, /at least one list/);
  r = await get('?slugs=,,'); assert.equal(r.status, 400);
  r = await get(`?slugs=${Array.from({ length: 101 }, (_, i) => `pg-${i}x`).join(',')}`); assert.equal(r.status, 400); assert.match(r.json.error, /at most 100/);
});

test('download: every export is in the audit log (the pages asked for and counts, never a password)', { skip: SKIP }, async () => {
  const rows = await exportAudit('password_export'); assert.ok(rows.length >= 4);
  const one = rows.find((x) => x.details.requested.join() === `${S.slugB},${S.slugA}`); assert.ok(one, 'the two-page export');
  assert.equal(one.details.records, 6); assert.equal(one.details.show, 'all'); assert.deepEqual(one.details.pages.map((p) => p.slug), [S.slugB, S.slugA]); assert.equal(one.details.passwords, 7, 'six on page A and one on page B: every saved password counts, not every record');
  assert.ok(rows.some((x) => x.details.show === 'active'));
  const all = JSON.stringify(await Q("SELECT details FROM audit_logs WHERE action IN ('export_passwords')"));
  for (const s of SECRETS) assert.ok(!all.includes(s), `the audit log never holds "${s}"`);
  const seen = await Q("SELECT DISTINCT action FROM audit_logs WHERE action = 'export_passwords'"); assert.equal(seen.length, 1);
  assert.equal((await Q("SELECT 1 FROM audit_logs WHERE action = 'export_passwords' AND entity = 'password_export' AND user_email LIKE 'pxan-%'")).length, 0, 'a refused request is not recorded as an export');
});
