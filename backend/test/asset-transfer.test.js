// End-to-end tests of Administration > Asset Transfer (/api/asset-transfer) against a running server.
//   BASE_URL=http://localhost:4000 TEST_EMAIL=... TEST_PASSWORD=... TEST_DB_NAME=inv_xfer_test node --test --test-concurrency=1 test/asset-transfer.test.js
// Use a THROW-AWAY database: the tests create pages, users, roles and records and MOVE records between pages. Start the server on it (DB_NAME=inv_xfer_test) and give the same name as
// TEST_DB_NAME. The tests also connect to that database (DB_HOST, DB_PORT, DB_USER, DB_PASSWORD as for the server; when DB_PASSWORD is not in the environment they are read from
// backend/.env, never the database name) to compare what is stored before and after a move (ciphertext, promoted columns, history, discovery links). Without TEST_DB_NAME every
// test is skipped. The database name must start with "inv_" or "test".
const test = require('node:test');
const assert = require('node:assert/strict');

const BASE = process.env.BASE_URL || '';   // never defaulted: the tests write pages, users and records into the server they are given
const SUPER = { email: process.env.TEST_EMAIL, password: process.env.TEST_PASSWORD };
const DBN = process.env.TEST_DB_NAME || '';
if (DBN && !/^(inv_|test)[a-z0-9_]*$/.test(DBN)) throw new Error(`TEST_DB_NAME "${DBN}" does not look like a throw-away database (it must start with inv_ or test)`);
const SKIP = BASE && DBN ? false : 'needs BASE_URL and TEST_DB_NAME (a throw-away database the server runs on)';
const run = Date.now().toString(36);
const PW = 'Passw0rdOK';
const SENT = `XFSENT${run}`;   // planted in every password: it must not turn up in any response or audit row

const PLANT = `172.${16 + (Math.floor(Date.now() / 1000) % 16)}`;   // the addresses of the planted rows differ from run to run (the test may be run again on the same database)
let ipCounter = 0;
const uip = () => { const t = (Date.now() & 0xffffff) + (ipCounter++); return `10.${(t >> 16) & 255}.${(t >> 8) & 255}.${t & 255}`; };

async function api(method, path, { token, body, raw } = {}) {
  const r = await fetch(BASE + '/api' + path, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined || raw !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: raw !== undefined ? raw : (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, json, text };
}
const S = {};   // shared state of the ordered tests
const A = {};   // the records of the source page
let pg = null;
test.after(async () => { if (pg) await pg.end().catch(() => {}); });   // an open connection would keep the test process alive
const Q = async (sql, params) => (await pg.query(sql, params)).rows;
const q1 = async (sql, params) => (await Q(sql, params))[0];

const AT = (token, path) => api('GET', `/asset-transfer${path}`, { token });
const PREVIEW = (token, body) => api('POST', '/asset-transfer/preview', { token, body });
const COMMIT = (token, body) => api('POST', '/asset-transfer/commit', { token, body });
const qs = (o) => '?' + new URLSearchParams(Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== ''))).toString();

// ------------------------------------------------------------------------------------------------ the designed pages
const form = (fields) => ({ sections: [{ id: 's1', title: 'All', columns: 2, items: fields.map((f) => ({ key: f.key })) }] });
const config = (fields) => ({ fields, form: form(fields), table: { columns: [{ key: fields[0].key }], filters: [], pageSize: 25, sort: { key: fields[0].key, order: 'asc' } } });
// "Ext. Inventory": the source
const A_FIELDS = [
  { key: 'vm_name', label: 'VM Name', type: 'text', role: 'name', required: true },
  { key: 'ip', label: 'IP Address', type: 'ip', role: 'ip' },
  { key: 'os', label: 'OS Type', type: 'select', role: 'os', options: ['Windows', 'Linux', 'VMware ESXi', 'Proxmox VE'] },
  { key: 'status', label: 'Server Status', type: 'select', role: 'status', options: ['Alive', 'Dead', 'Alive But Powered Off'] },
  { key: 'location', label: 'Location', type: 'select', role: 'location', options: ['Burlington', 'Boston', 'Dublin'] },
  { key: 'department', label: 'Department', type: 'text', role: 'department' },          // the target has no Department role
  { key: 'asset_type', label: 'Asset Type', type: 'select', options: ['VM', 'Physical'] },
  { key: 'cost', label: 'Cost', type: 'number' },                                         // same key, the target keeps it as text
  { key: 'bought', label: 'Bought on', type: 'date' },                                    // same key, a number on the target: no match, and the target uses the key
  { key: 'active', label: 'In service', type: 'boolean' },                                // nothing like it on the target
  { key: 'notes', label: 'Notes', type: 'text' },                                         // matched by label to a REQUIRED field of the target
  { key: 'units', label: 'Units', type: 'text' },                                         // a number on the target: "abc" cannot be converted
  { key: 'inv_no', label: 'Inventory No', type: 'text' },                                 // unique on the target
  { key: 'root_pw', label: 'Root Password', type: 'password' },                           // other key, same label as admin_pw
  { key: 'vault', label: 'Vault', type: 'password' },                                     // no password field of the target matches
];
// "Inventory": the target
const B_FIELDS = [
  { key: 'device', label: 'Machine Name', type: 'text', role: 'name', required: true },
  { key: 'address', label: 'Address', type: 'ip', role: 'ip' },
  { key: 'os_name', label: 'Operating System', type: 'select', role: 'os', options: ['Windows', 'Linux', 'ESXi'] },
  { key: 'state', label: 'State', type: 'text', role: 'status' },
  { key: 'site', label: 'Site', type: 'select', role: 'location', options: ['Burlington', 'Dublin'] },
  { key: 'asset_type', label: 'Asset Type', type: 'select', options: ['VM', 'Physical', 'Container'] },
  { key: 'cost', label: 'Cost', type: 'text' },
  { key: 'bought', label: 'Bought (number)', type: 'number' },
  { key: 'memo', label: 'Notes', type: 'text', required: true },
  { key: 'units', label: 'Units', type: 'number' },
  { key: 'inv_no', label: 'Inventory No', type: 'text', unique: true },
  { key: 'admin_pw', label: 'Root Password', type: 'password' },
  { key: 'extra_b', label: 'Only on B', type: 'text' },
];
const E_FIELDS = (extra = []) => [
  { key: 'hostname', label: 'Host Name', type: 'text', role: 'name', required: true },
  { key: 'ip', label: 'IP Address', type: 'ip', role: 'ip' },
  { key: 'os', label: 'OS Type', type: 'select', role: 'os', options: ['Windows', 'Hyper-V', 'Linux'] }, ...extra];

const mk = async (slug, data, token = S.su) => { const r = await api('POST', `/p/${slug}/records`, { token, body: { data } }); assert.equal(r.status, 201, r.text); return Number(r.json.id); };
// me_agent_status is the read-only ManageEngine Agent field: the automatic sync writes it into data at moments no test controls, so a before/after comparison leaves it out
const rowOf = async (id) => { const r = await q1('SELECT r.*, p.slug FROM inventory_records r JOIN inventory_pages p ON p.id = r.page_id WHERE r.id = $1', [id]); if (r && r.data && 'me_agent_status' in r.data) { const { me_agent_status: _sys, ...rest } = r.data; r.data = rest; } return r; };
const PROMOTED = ['vm_name', 'hostname', 'ip_address', 'mac_address', 'asset_tag', 'server_status', 'os_type', 'department', 'location', 'asset_owner', 'patching_type', 'last_patched_at'];
const leaks = (text, label) => { assert.ok(!text.includes(SENT), `${label}: a password value is in the answer`); assert.ok(!/"v1:[A-Za-z0-9+/=]{20,}/.test(text), `${label}: ciphertext is in the answer`); };

test('setup: users, roles, pages and records; the server runs on the throw-away database', { skip: SKIP }, async () => {
  assert.ok(SUPER.email && SUPER.password, 'set TEST_EMAIL and TEST_PASSWORD');
  const { Client } = require('pg');
  const env = { ...process.env };
  if (!env.DB_PASSWORD) { try { const f = require('path').join(__dirname, '..', '.env'); const cfg = require('dotenv').parse(require('fs').readFileSync(f)); for (const k of ['DB_HOST', 'DB_PORT', 'DB_USER', 'DB_PASSWORD']) if (env[k] === undefined && cfg[k] !== undefined) env[k] = cfg[k]; } catch { /* no .env */ } }
  const client = new Client({ host: env.DB_HOST || 'localhost', port: parseInt(env.DB_PORT, 10) || 5432, user: env.DB_USER || 'postgres', password: env.DB_PASSWORD || '', database: DBN });
  await client.connect(); pg = client;
  assert.equal((await q1('SELECT current_database() AS d')).d, DBN);

  const l = await api('POST', '/auth/login', { body: SUPER }); assert.equal(l.status, 200); S.su = l.json.token;
  S.sa = `xfa-${run}`; S.sb = `xfb-${run}`; S.sv = `xfv-${run}`; S.se1 = `xfe1-${run}`; S.se2 = `xfe2-${run}`;
  S.tA = `Ext. Inventory ${run}`; S.tB = `Inventory ${run}`; S.tE1 = `Virtual Env. East ${run}`; S.tE2 = `Virtual Env. West ${run}`;
  for (const [slug, title, cfg] of [[S.sa, S.tA, config(A_FIELDS)], [S.sb, S.tB, config(B_FIELDS)], [S.se1, S.tE1, config(E_FIELDS())], [S.se2, S.tE2, config(E_FIELDS())]]) {
    const p = await api('POST', '/pages', { token: S.su, body: { slug, title, kind: 'records', config: cfg } }); assert.equal(p.status, 201, p.text);
  }
  const v = await api('POST', '/pages', { token: S.su, body: { slug: S.sv, title: `View ${run}`, kind: 'view', config: { sources: [S.sa], columns: [{ id: 'c1', label: 'Name', keys: ['vm_name'] }], filters: [], pageSize: 25 } } });
  assert.equal(v.status, 201, v.text);
  const key = (s) => `page:${s}`;
  const roles = { ro: { pages: ['admin-asset-transfer', key(S.sa), key(S.sb)], write: false }, nokey: { pages: ['dashboard', key(S.sa), key(S.sb)], write: true },
    onlya: { pages: ['admin-asset-transfer', key(S.sa), key(S.sv)], write: true }, onlyb: { pages: ['admin-asset-transfer', key(S.sb)], write: true }, ok: { pages: ['admin-asset-transfer', key(S.sa), key(S.sb), key(S.sv)], write: true } };
  for (const [k, r] of Object.entries(roles)) {
    assert.equal((await api('POST', '/roles', { token: S.su, body: { name: `xf_${k}_${run}`, pages: r.pages, can_write: r.write } })).status, 201);
    const email = `xf${k}-${run}@example.com`;
    assert.equal((await api('POST', '/users', { token: S.su, body: { email, password: PW, role: `xf_${k}_${run}` } })).status, 201);
    S[k] = (await api('POST', '/auth/login', { body: { email, password: PW } })).json.token;
  }
  // records of the source page
  S.A = A;
  const base = (n, o = {}) => ({ vm_name: n, ip: uip(), os: 'Windows', status: 'Alive', location: 'Burlington', department: 'IT', asset_type: 'VM', cost: 12.5, bought: '2024-03-01', active: true, notes: `note ${n}`, units: '5', inv_no: `INV-${n}`, root_pw: `${SENT}-root-${n}`, vault: `${SENT}-vault-${n}`, ...o });
  A.ok1 = await mk(S.sa, base('xf-web-01'));
  A.esxi = await mk(S.sa, base('xf-esx-01', { os: 'VMware ESXi', location: 'Boston', status: 'Dead' }));        // select values the target does not offer: warnings; an ESXi host
  A.px = await mk(S.sa, base('xf-pve-01', { os: 'Proxmox VE', location: 'Dublin' }));                              // a Proxmox host
  A.badnum = await mk(S.sa, base('xf-badnum-01', { units: 'abc' }));                                               // "abc" is not a number on the target
  A.nonotes = await mk(S.sa, base('xf-nonotes-01', { notes: undefined }));                                         // the target requires Notes
  A.dup = await mk(S.sa, base('xf-dup-01', { inv_no: 'INV-TAKEN' }));                                              // unique on the target, already used there
  A.same1 = await mk(S.sa, base('xf-same-01', { inv_no: 'INV-SAME' })); A.same2 = await mk(S.sa, base('xf-same-02', { inv_no: 'INV-SAME' }));   // two of the selection with the same unique value
  A.plain = await mk(S.sa, { vm_name: 'xf-plain-01', ip: uip(), notes: 'plain' });                                // almost nothing filled in
  A.decom = await mk(S.sa, base('xf-decom-01'));
  assert.equal((await api('POST', `/p/${S.sa}/records/${A.decom}/decommission`, { token: S.su, body: { reason: 'xf test' } })).status, 200);
  A.del = await mk(S.sa, base('xf-del-01'));
  assert.equal((await api('DELETE', `/p/${S.sa}/records/${A.del}`, { token: S.su })).status, 200);
  S.B1 = await mk(S.sb, { device: 'xf-b-01', address: uip(), memo: 'taken', inv_no: 'INV-TAKEN' });
  A.all = [A.ok1, A.esxi, A.px, A.badnum, A.nonotes, A.dup, A.same1, A.same2, A.plain];
  A.snap = {}; for (const id of A.all) A.snap[id] = await rowOf(id);
  const probe = await q1('SELECT count(*)::int AS n FROM inventory_records r JOIN inventory_pages p ON p.id = r.page_id WHERE p.slug = $1', [S.sa]);
  assert.equal(probe.n, A.all.length + 2, 'the server is not running on TEST_DB_NAME: refusing to go on');
});

test('access: sign-in, the page key, write permission and the pages of the request', { skip: SKIP }, async () => {
  const ep = [['GET', '/pages'], ['GET', `/records${qs({ from: S.sa })}`], ['GET', `/select-all${qs({ from: S.sa })}`], ['GET', `/locations${qs({ from: S.sa })}`]];
  for (const [m, p] of ep) assert.equal((await api(m, `/asset-transfer${p}`)).status, 401, `${p} without a token`);
  assert.equal((await api('POST', '/asset-transfer/preview', { body: {} })).status, 401);
  // no page key: everything is 403, reads and writes
  for (const [, p] of ep) assert.equal((await AT(S.nokey, p)).status, 403, `${p} without the page key`);
  const body = { from: S.sa, to: S.sb, ids: [A.ok1] };
  assert.equal((await PREVIEW(S.nokey, body)).status, 403); assert.equal((await COMMIT(S.nokey, body)).status, 403);
  // read only: may look, may not preview or move
  assert.equal((await AT(S.ro, '/pages')).status, 200); assert.equal((await AT(S.ro, `/records${qs({ from: S.sa })}`)).status, 200);
  assert.equal((await PREVIEW(S.ro, body)).status, 403); assert.equal((await COMMIT(S.ro, body)).status, 403);
  assert.equal((await rowOf(A.ok1)).slug, S.sa, 'a refused request moved something');
  // a page the user cannot open: neither as From nor as To; unknown page 404; a view page and the same page twice 400
  assert.equal((await AT(S.onlya, `/records${qs({ from: S.sb })}`)).status, 403);
  assert.equal((await AT(S.onlyb, `/records${qs({ from: S.sa })}`)).status, 403);
  assert.equal((await PREVIEW(S.onlya, body)).status, 403); assert.equal((await COMMIT(S.onlya, body)).status, 403);
  assert.equal((await COMMIT(S.onlyb, { from: S.sb, to: S.sa, ids: [S.B1] })).status, 403);
  assert.equal((await AT(S.su, `/records${qs({ from: 'no-such-page' })}`)).status, 404);
  assert.equal((await PREVIEW(S.su, { from: S.sa, to: 'no-such-page', ids: [A.ok1] })).status, 404);
  assert.equal((await AT(S.su, `/records${qs({ from: S.sv })}`)).status, 400);
  assert.equal((await PREVIEW(S.su, { from: S.sa, to: S.sa, ids: [A.ok1] })).status, 400);
  assert.equal((await AT(S.su, '/records')).status, 400);
  // the ids: none, too many, not numbers
  for (const ids of [[], undefined, 'x', ['a'], [0], [-1], [1.5], Array.from({ length: 1001 }, (_, i) => i + 1)]) assert.equal((await COMMIT(S.su, { from: S.sa, to: S.sb, ids })).status, 400, `ids ${String(JSON.stringify(ids)).slice(0, 30)}`);
  assert.equal((await rowOf(A.ok1)).slug, S.sa);
});

test('pages: every records page the user may open, also one created after the server started', { skip: SKIP }, async () => {
  const r = await AT(S.su, '/pages'); assert.equal(r.status, 200);
  const slugs = r.json.map((p) => p.slug);
  for (const s of [S.sa, S.sb, S.se1, S.se2]) assert.ok(slugs.includes(s), `${s} listed`);
  assert.ok(!slugs.includes(S.sv), 'a view page is not offered');
  assert.equal(r.json.find((p) => p.slug === S.sa).title, S.tA);
  assert.equal(r.json.find((p) => p.slug === S.sa).records, 9, 'active records only (not the decommissioned or the deleted one)');
  const late = `xfl-${run}`;   // created now, while the server runs
  assert.equal((await api('POST', '/pages', { token: S.su, body: { slug: late, title: `Late ${run}`, kind: 'records', config: config(E_FIELDS()) } })).status, 201);
  assert.ok((await AT(S.su, '/pages')).json.some((p) => p.slug === late), 'a page created later appears by itself');
  assert.ok(!(await AT(S.onlya, '/pages')).json.some((p) => p.slug === late), 'a user without that page key does not see it');
  const only = (await AT(S.onlya, '/pages')).json.map((p) => p.slug).sort();
  assert.deepEqual(only, [S.sa], 'only the records pages the user may open');
  leaks(r.text, 'pages');
});

test('list: search, location filter, sorting, paging and no secrets', { skip: SKIP }, async () => {
  const L = (o) => AT(S.su, `/records${qs({ from: S.sa, ...o })}`);
  const all = await L({ pageSize: 100 }); assert.equal(all.status, 200);
  assert.equal(all.json.total, 9); assert.equal(all.json.rows.length, 9);
  assert.deepEqual(all.json.columns, { type: 'Asset Type', status: true, location: true });
  const ids = all.json.rows.map((r) => r.id);
  assert.ok(!ids.includes(A.decom) && !ids.includes(A.del), 'decommissioned and deleted records are not offered');
  const web = all.json.rows.find((r) => r.id === A.ok1);
  assert.deepEqual(Object.keys(web).sort(), ['id', 'ip', 'location', 'name', 'status', 'type']);
  assert.equal(web.name, 'xf-web-01'); assert.equal(web.type, 'VM'); assert.equal(web.status, 'Alive'); assert.equal(web.location, 'Burlington');
  leaks(all.text, 'list');
  assert.ok(!all.text.includes('secret') && !all.text.includes('root_pw') && !all.text.includes('vault'), 'no secret names either');
  // search: name, IP, tag-less record, any text value of the record
  assert.deepEqual((await L({ q: 'xf-web' })).json.rows.map((r) => r.id), [A.ok1]);
  assert.deepEqual((await L({ q: A.snap[A.px].ip_address })).json.rows.map((r) => r.id), [A.px]);
  assert.deepEqual((await L({ q: 'INV-TAKEN' })).json.rows.map((r) => r.id), [A.dup], 'a text value of the record');
  assert.equal((await L({ q: 'XF-WEB' })).json.total, 1, 'not case sensitive');
  assert.equal((await L({ q: '%' })).json.total, 0, 'a % is searched for, not a wildcard');
  assert.equal((await L({ q: 'xf-decom-01' })).json.total, 0);
  assert.equal((await L({ q: SENT })).json.total, 0, 'passwords are not searched');
  // location
  const loc = await AT(S.su, `/locations${qs({ from: S.sa })}`); assert.deepEqual(loc.json, { available: true, values: ['Boston', 'Burlington', 'Dublin'] });
  assert.deepEqual((await L({ location: 'Boston' })).json.rows.map((r) => r.id), [A.esxi]);
  assert.equal((await L({ location: 'Burlington', q: 'xf-web' })).json.total, 1, 'both filters together');
  assert.equal((await L({ location: 'Nowhere' })).json.total, 0);
  // sorting
  const names = (await L({ pageSize: 100, sort: 'name', order: 'asc' })).json.rows.map((r) => r.name);
  assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b))); assert.deepEqual((await L({ pageSize: 100, sort: 'name', order: 'desc' })).json.rows.map((r) => r.name), [...names].reverse());
  const ips = (await L({ pageSize: 100, sort: 'ip', order: 'asc' })).json.rows.map((r) => r.ip);
  const num = (s) => s.split('.').map(Number); const cmp = (a, b) => { for (let i = 0; i < 4; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; };
  assert.deepEqual(ips, [...ips].sort((a, b) => cmp(num(a), num(b))), 'addresses sort as numbers');
  assert.equal((await L({ sort: 'bogus', order: 'asc' })).status, 200, 'an unknown sort key falls back'); assert.equal((await L({ sort: 'status; DROP TABLE x', order: 'asc' })).status, 400, 'a long one is refused');
  // paging
  const p1 = await L({ pageSize: 10, page: 1 }); const p2 = await L({ pageSize: 10, page: 2 });
  assert.equal(p1.json.rows.length, 9); assert.equal(p2.json.rows.length, 0); assert.equal(p2.json.total, 9);
  // many records: 130 planted rows on a page of their own
  const big = `xfbig-${run}`; await api('POST', '/pages', { token: S.su, body: { slug: big, title: `Big ${run}`, kind: 'records', config: config(A_FIELDS.slice(0, 5)) } });
  const pid = (await q1('SELECT id FROM inventory_pages WHERE slug = $1', [big])).id;
  await pg.query(`INSERT INTO inventory_records (page_id, data, vm_name, ip_address, os_type, server_status, location)
                  SELECT $1, jsonb_build_object('vm_name', 'big-' || lpad(g::text, 3, '0')), 'big-' || lpad(g::text, 3, '0'), $2::text || '.' || (g / 250) || '.' || (g % 250 + 1), 'Linux', 'Alive', CASE WHEN g % 2 = 0 THEN 'Dublin' ELSE 'Boston' END FROM generate_series(1, 130) g`, [pid, PLANT]);
  const B = (o) => AT(S.su, `/records${qs({ from: big, ...o })}`);
  assert.equal((await B({})).json.rows.length, 25, 'default page size'); assert.equal((await B({})).json.total, 130);
  for (const n of [25, 50, 100]) assert.equal((await B({ pageSize: n })).json.rows.length, n);
  assert.equal((await B({ pageSize: 100, page: 2 })).json.rows.length, 30);
  assert.equal((await B({ pageSize: 7 })).json.pageSize, 25, 'only 25 / 50 / 100 (and 10)');
  const all130 = new Set(); for (let p = 1; p <= 3; p++) (await B({ pageSize: 50, page: p })).json.rows.forEach((r) => all130.add(r.id)); assert.equal(all130.size, 130, 'pages do not overlap or skip');
  // select all N matching: every id, never more than 1000
  const sa = await AT(S.su, `/select-all${qs({ from: big, location: 'Dublin' })}`); assert.equal(sa.json.total, 65); assert.equal(sa.json.ids.length, 65); assert.equal(sa.json.capped, false);
  await pg.query(`INSERT INTO inventory_records (page_id, data, vm_name, ip_address) SELECT $1, '{}'::jsonb, 'more-' || g, $2::text || '.' || (g / 250 + 10) || '.' || (g % 250 + 1) FROM generate_series(1, 1100) g`, [pid, PLANT]);
  const cap = await AT(S.su, `/select-all${qs({ from: big })}`); assert.equal(cap.json.total, 1230); assert.equal(cap.json.ids.length, 1000); assert.equal(cap.json.capped, true); assert.equal(cap.json.max_ids, 1000);
  assert.equal(new Set(cap.json.ids).size, 1000);
  assert.equal((await AT(S.onlyb, `/select-all${qs({ from: big })}`)).status, 403, 'select-all follows the page access');
  S.big = big;
});

test('preview: counts, mapping, warnings and the blockers, and it writes nothing', { skip: SKIP }, async () => {
  const before = await Q('SELECT id, page_id, data, secrets, updated_at, vm_name, ip_address, location FROM inventory_records WHERE id = ANY($1) ORDER BY id', [A.all]);
  const auditBefore = (await q1("SELECT count(*)::int AS n FROM audit_logs WHERE action = 'transfer'")).n;
  const r = await PREVIEW(S.su, { from: S.sa, to: S.sb, ids: [...A.all, A.decom, A.del, S.B1, 999999999] }); assert.equal(r.status, 200, r.text);
  const p = r.json;
  assert.deepEqual(p.from, { slug: S.sa, title: S.tA }); assert.deepEqual(p.to, { slug: S.sb, title: S.tB });
  // will move: web, esxi, px, plain? plain has notes -> yes ; blocked: badnum, nonotes, dup, same2, decom, del, the record of B, the unknown id
  assert.equal(p.counts.selected, A.all.length + 4);
  const blockedIds = new Set(p.blocked.map((b) => b.id));
  for (const id of [A.badnum, A.nonotes, A.dup, A.same2, A.decom, A.del, S.B1, 999999999]) assert.ok(blockedIds.has(id), `record ${id} is blocked`);
  for (const id of [A.ok1, A.esxi, A.px, A.same1, A.plain]) assert.ok(!blockedIds.has(id), `record ${id} can move`);
  assert.equal(p.counts.will_move, 5); assert.equal(p.counts.blocked, 8); assert.equal(p.blocked_total, 8);
  const why = (id) => p.blocked.find((b) => b.id === id).reasons.join(' | ');
  assert.match(why(A.badnum), /Units: "abc" is not a number/);
  assert.match(why(A.nonotes), /"Notes" is required on .* and the record has no value for it/);
  assert.match(why(A.dup), /Inventory No "INV-TAKEN" is already used on/);
  assert.match(why(A.same2), /Inventory No "INV-SAME" is also on another record in this transfer/);
  assert.match(why(A.decom), /decommissioned/); assert.match(why(A.del), /Recycle Bin/); assert.match(why(S.B1), /Already on/); assert.match(why(999999999), /no longer on this inventory/);
  assert.ok(p.blocked_summary.length > 0 && p.blocked_summary.every((s) => s.count >= 1));
  // the mapping: role, key, label; converted types; password to password only
  const m = (fromKey) => p.mapping.find((x) => x.from.key === fromKey);
  assert.deepEqual([m('vm_name').to.key, m('vm_name').via], ['device', 'role']); assert.deepEqual([m('ip').to.key, m('ip').via], ['address', 'role']);
  assert.deepEqual([m('status').to.key, m('status').via, m('status').converted], ['state', 'role', true]);
  assert.deepEqual([m('asset_type').to.key, m('asset_type').via], ['asset_type', 'key']);
  assert.deepEqual([m('cost').to.key, m('cost').via, m('cost').converted], ['cost', 'key', true]);
  assert.deepEqual([m('notes').to.key, m('notes').via], ['memo', 'label']); assert.deepEqual([m('units').to.key, m('units').converted], ['units', true]);
  assert.deepEqual([m('root_pw').to.key, m('root_pw').via], ['admin_pw', 'label']);
  assert.equal(m('bought'), undefined, 'a date does not match a number');
  const noMatch = Object.fromEntries(p.no_match.map((x) => [x.key, x]));
  for (const k of ['department', 'bought', 'active', 'vault']) assert.ok(noMatch[k], `${k} has no match`);
  assert.equal(noMatch.vault.type, 'password'); assert.ok(noMatch.vault.records >= 5, 'it says how many of the records hold a value');
  assert.ok(!noMatch.root_pw && !noMatch.vm_name);
  assert.deepEqual(p.target_only.map((x) => x.key), ['bought', 'extra_b'], 'fields of the target that nothing maps into');
  // warnings: a select value that the target does not offer
  const w = p.warnings.map((x) => x.message).join(' | ');
  assert.match(w, /"Operating System" value is not one of the options/); assert.match(w, /"Site" value is not one of the options/);
  // nothing was written
  const after = await Q('SELECT id, page_id, data, secrets, updated_at, vm_name, ip_address, location FROM inventory_records WHERE id = ANY($1) ORDER BY id', [A.all]);
  assert.deepEqual(after, before, 'preview changed a record');
  assert.equal((await q1("SELECT count(*)::int AS n FROM audit_logs WHERE action = 'transfer'")).n, auditBefore, 'preview wrote an audit row');
  leaks(r.text, 'preview');
  // a required field that nothing maps to blocks every record, and the answer says which field
  const rb = await PREVIEW(S.su, { from: S.sb, to: S.sa, ids: [S.B1] }); assert.equal(rb.status, 200);
  assert.equal(rb.json.counts.will_move, 1, 'B to A: the one record can go back (A requires only a name, which maps)');
  // no records ids twice
  const dup = await PREVIEW(S.su, { from: S.sa, to: S.sb, ids: [A.ok1, A.ok1, String(A.ok1)] }); assert.equal(dup.json.counts.selected, 1);
});

test('commit: moves the same row with every value and the ciphertext of every password', { skip: SKIP }, async () => {
  const ids = [A.ok1, A.esxi, A.px, A.same1, A.plain, A.badnum, A.nonotes, A.dup, A.same2, A.decom, A.del];
  const o1 = A.snap[A.ok1];
  S.discBefore = { vm: await Q('SELECT id, record_id, enabled, host FROM vmware_servers WHERE record_id = $1', [A.esxi]), px: await Q('SELECT id, record_id, enabled, host FROM proxmox_servers WHERE record_id = $1', [A.px]) };
  assert.equal(S.discBefore.vm.length, 1, 'the ESXi record was registered for discovery when it was saved'); assert.equal(S.discBefore.px.length, 1, 'and the Proxmox record');
  const r = await COMMIT(S.su, { from: S.sa, to: S.sb, ids }); assert.equal(r.status, 200, r.text);
  leaks(r.text, 'commit');
  const num = (a, b) => a - b;
  assert.equal(r.json.moved, 5); assert.deepEqual([...r.json.moved_ids].sort(num), [A.ok1, A.esxi, A.px, A.same1, A.plain].sort(num));
  assert.equal(r.json.skipped.length, 6);
  const skip = Object.fromEntries(r.json.skipped.map((s) => [s.id, s.reason]));
  assert.match(skip[A.badnum], /Units: "abc" is not a number/); assert.match(skip[A.nonotes], /"Notes" is required/); assert.match(skip[A.dup], /already used on/);
  assert.match(skip[A.same2], /already used on/); assert.match(skip[A.decom], /decommissioned/); assert.match(skip[A.del], /Recycle Bin/);
  for (const s of r.json.skipped) assert.ok(s.name);
  // a skipped record is exactly as it was
  for (const id of [A.badnum, A.nonotes, A.dup, A.same2, A.decom]) { const a = await rowOf(id); assert.equal(a.slug, S.sa); }
  const sameBefore = A.snap[A.badnum]; const sameAfter = await rowOf(A.badnum); assert.deepEqual(sameAfter.data, sameBefore.data); assert.deepEqual(sameAfter.secrets, sameBefore.secrets); assert.equal(String(sameAfter.updated_at), String(sameBefore.updated_at));
  // the moved record: the same row
  const n1 = await rowOf(A.ok1);
  assert.equal(n1.slug, S.sb); assert.equal(String(n1.id), String(o1.id)); assert.equal(String(n1.created_at), String(o1.created_at)); assert.equal(n1.created_by, o1.created_by);
  assert.equal(await q1('SELECT count(*)::int AS n FROM inventory_records WHERE id = $1', [A.ok1]).then((x) => x.n), 1);
  // passwords: byte-identical ciphertext, under the key of the target field, and the unmatched one under its own key
  assert.equal(n1.secrets.admin_pw, o1.secrets.root_pw, 'root_pw travelled to admin_pw unchanged'); assert.equal(n1.secrets.vault, o1.secrets.vault, 'vault stays under its own key');
  assert.deepEqual(Object.keys(n1.secrets).sort(), ['admin_pw', 'vault']);
  // data: mapped values converted, the rest kept under the original keys
  assert.deepEqual(n1.data, { device: 'xf-web-01', address: o1.data.ip, os_name: 'Windows', state: 'Alive', site: 'Burlington', asset_type: 'VM', cost: '12.5', memo: 'note xf-web-01', units: 5, inv_no: 'INV-xf-web-01',
    department: 'IT', active: true, [`bought@${S.sa}`]: '2024-03-01', '@role:department': 'department' });   // the note says the key `department` came from a field with the role Department
  // promoted columns follow the roles of the target page
  assert.deepEqual([n1.vm_name, n1.ip_address, n1.os_type, n1.server_status, n1.location], ['xf-web-01', o1.ip_address, 'Windows', 'Alive', 'Burlington']);
  assert.equal(n1.department, null, 'the target has no Department role: the column is empty (the value is kept in data)');
  for (const c of PROMOTED) if (!['vm_name', 'ip_address', 'os_type', 'server_status', 'location'].includes(c)) assert.equal(n1[c], null, c);
  // a value that the target does not offer is carried over
  const nEsx = await rowOf(A.esxi); assert.equal(nEsx.data.os_name, 'VMware ESXi'); assert.equal(nEsx.data.site, 'Boston'); assert.equal(nEsx.location, 'Boston');
  // the listing: gone from A, on B; the global IP rule is untouched
  assert.ok(!(await AT(S.su, `/records${qs({ from: S.sa, pageSize: 100 })}`)).json.rows.some((x) => x.id === A.ok1));
  assert.ok((await AT(S.su, `/records${qs({ from: S.sb, pageSize: 100 })}`)).json.rows.some((x) => x.id === A.ok1));
  assert.equal((await api('GET', `/p/${S.sb}/records/${A.ok1}`, { token: S.su })).status, 200); assert.equal((await api('GET', `/p/${S.sa}/records/${A.ok1}`, { token: S.su })).status, 404);
  const dupIp = await api('POST', `/p/${S.sa}/records`, { token: S.su, body: { data: { vm_name: 'ip-clash', ip: o1.ip_address, notes: 'x' } } }); assert.equal(dupIp.status, 409, 'an address on the moved record is still taken: ' + dupIp.text);
  const reveal = await api('GET', `/p/${S.sb}/records/${A.ok1}/secrets/admin_pw`, { token: S.su }); assert.equal(reveal.status, 200, reveal.text); assert.equal(reveal.json.password, `${SENT}-root-xf-web-01`, 'the moved password still decrypts with the same key');
  assert.equal((await api('GET', `/p/${S.sb}/records/${A.ok1}/secrets/admin_pw`, { token: S.ok })).status, 403, 'a user who may not view passwords gets none');
  // discovery: the links are by record id and still valid, nothing registered twice
  const vm = await Q('SELECT id, record_id, enabled, host FROM vmware_servers WHERE record_id = $1', [A.esxi]); assert.deepEqual(vm, S.discBefore.vm);
  const px = await Q('SELECT id, record_id, enabled, host FROM proxmox_servers WHERE record_id = $1', [A.px]); assert.deepEqual(px, S.discBefore.px);
  assert.equal((await q1('SELECT count(*)::int AS n FROM vmware_servers WHERE lower(host) = lower($1)', [nEsx.ip_address])).n, 1);
  // audit: one entry for the transfer (ids, no values), one per record on its own history
  const sum = await Q("SELECT * FROM audit_logs WHERE action = 'transfer' AND entity = 'assets' ORDER BY id DESC LIMIT 1"); assert.equal(sum.length, 1);
  assert.deepEqual([sum[0].details.from, sum[0].details.to, sum[0].details.moved, sum[0].details.skipped, sum[0].details.requested], [S.sa, S.sb, 5, 6, 11]);
  assert.deepEqual([...sum[0].details.ids].sort(num), [...r.json.moved_ids].sort(num)); assert.equal(sum[0].user_email, `${process.env.TEST_EMAIL}`);
  const per = await Q("SELECT * FROM audit_logs WHERE action = 'transfer' AND entity = $1 AND entity_id = ANY($2) ORDER BY id", [`page:${S.sb}`, r.json.moved_ids.map(String)]); assert.equal(per.length, 5);
  assert.match(per.find((x) => x.entity_id === String(A.ok1)).details.reason, new RegExp(`Transferred from ${S.tA} to ${S.tB}`));
  const rows = await Q("SELECT COALESCE(details::text, '') AS d FROM audit_logs WHERE created_at > now() - interval '1 hour'"); for (const x of rows) assert.ok(!x.d.includes(SENT), 'a password value is in an audit row'); for (const x of rows) assert.ok(!/v1:[A-Za-z0-9+/=]{20,}/.test(x.d), 'ciphertext is in an audit row');
  // the history from before the move stays visible on the page the record lives on now, and the move itself is on it
  const act = await api('GET', `/p/${S.sb}/records/${A.ok1}/activity`, { token: S.su }); assert.equal(act.status, 200);
  const acts = act.json.map((x) => x.action); assert.ok(acts.includes('create'), 'the creation before the move is still on the Activity tab'); assert.ok(acts.indexOf('transfer') >= 0 && acts.indexOf('transfer') < acts.indexOf('create'), 'newest first: the move, then the creation');
  assert.match(act.json.find((x) => x.action === 'transfer').reason, /Transferred from/); leaks(act.text, 'activity');
  assert.equal((await api('GET', `/p/${S.sa}/records/${A.ok1}/activity`, { token: S.su })).status, 404, 'the old page does not have the record any more');
  // asking again: everything already moved is reported, nothing breaks
  const again = await COMMIT(S.su, { from: S.sa, to: S.sb, ids: [A.ok1, A.esxi] }); assert.equal(again.status, 200); assert.equal(again.json.moved, 0);
  assert.ok(again.json.skipped.every((s) => /Already moved to/.test(s.reason)), again.text);
  S.moved = r.json.moved_ids;
});

test('commit: two at once move a record once, the second one says it was already moved', { skip: SKIP }, async () => {
  const mine = []; for (let i = 0; i < 6; i++) mine.push(await mk(S.sa, { vm_name: `xf-race-${i}`, ip: uip(), notes: 'race', root_pw: `${SENT}-race-${i}` }));
  const [r1, r2] = await Promise.all([COMMIT(S.su, { from: S.sa, to: S.sb, ids: mine }), COMMIT(S.su, { from: S.sa, to: S.sb, ids: mine })]);
  assert.equal(r1.status, 200); assert.equal(r2.status, 200);
  assert.equal(r1.json.moved + r2.json.moved, 6, `each record moved exactly once: ${r1.json.moved} + ${r2.json.moved}`);
  const all = [...r1.json.moved_ids, ...r2.json.moved_ids].sort(); assert.deepEqual(all, [...mine].sort(), 'no record moved twice');
  for (const s of [...r1.json.skipped, ...r2.json.skipped]) assert.match(s.reason, /Already moved to/);
  for (const id of mine) assert.equal((await rowOf(id)).slug, S.sb);
  // the history of one of them: no entry twice
  const hist = await Q("SELECT action, count(*)::int AS n FROM audit_logs WHERE entity = $1 AND entity_id = $2 GROUP BY action", [`page:${S.sb}`, String(mine[0])]);
  assert.deepEqual(Object.fromEntries(hist.map((h) => [h.action, h.n])), { create: 1, transfer: 1 });
});

test('moving back restores every value, the ciphertext, the promoted columns and the history', { skip: SKIP }, async () => {
  const ids = S.moved; const r = await COMMIT(S.su, { from: S.sb, to: S.sa, ids }); assert.equal(r.status, 200, r.text);
  assert.equal(r.json.moved, ids.length, JSON.stringify(r.json.skipped));
  for (const id of ids) {
    const o = A.snap[id]; const n = await rowOf(id);
    assert.equal(n.slug, S.sa); assert.deepEqual(n.data, o.data, `data of ${id} came back as it was`); assert.deepEqual(n.secrets, o.secrets, `secrets of ${id} came back as they were`);
    for (const c of PROMOTED) assert.equal(String(n[c]), String(o[c]), `${c} of ${id}`);
    assert.equal(String(n.created_at), String(o.created_at));
  }
  // discovery links are still the same rows
  assert.deepEqual(await Q('SELECT id, record_id, enabled, host FROM vmware_servers WHERE record_id = $1', [A.esxi]), S.discBefore.vm);
  // the history on A: the first creation (the original entry, not a copy) and both moves, once each
  const act = (await api('GET', `/p/${S.sa}/records/${A.ok1}/activity`, { token: S.su })).json;
  assert.equal(act.filter((x) => x.action === 'create').length, 1, 'the original creation is shown once');
  assert.equal(act.filter((x) => x.action === 'transfer').length, 2, 'both moves');
  assert.match(act[0].reason, new RegExp(`Transferred from ${S.tB} to ${S.tA}`));
  // and moving them there again works the same
  const twice = await COMMIT(S.su, { from: S.sa, to: S.sb, ids }); assert.equal(twice.json.moved, ids.length);
  const n = await rowOf(A.ok1); assert.equal(n.secrets.admin_pw, A.snap[A.ok1].secrets.root_pw);
  assert.equal((await Q("SELECT count(*)::int AS n FROM audit_logs WHERE entity = $1 AND entity_id = $2 AND action = 'create'", [`page:${S.sb}`, String(A.ok1)]))[0].n, 1, 'the creation is carried to a page once');
});

test('hypervisor records: the discovery link survives between Virtual Env. pages and is switched off by a page that does not recognise the host', { skip: SKIP }, async () => {
  const h = await mk(S.se1, { hostname: `xf-hv-${run}`, ip: uip(), os: 'Hyper-V' });
  const before = await Q('SELECT id, record_id, enabled FROM hyperv_servers WHERE record_id = $1', [h]); assert.equal(before.length, 1, 'registered when saved');
  // east -> west: both Virtual Env. pages with an OS Type: the same server, still linked, nothing added
  const pv = await PREVIEW(S.su, { from: S.se1, to: S.se2, ids: [h] }); assert.equal(pv.json.counts.will_move, 1); assert.equal(pv.json.warnings.length, 0, JSON.stringify(pv.json.warnings));
  const r = await COMMIT(S.su, { from: S.se1, to: S.se2, ids: [h] }); assert.equal(r.json.moved, 1, r.text);
  assert.deepEqual(await Q('SELECT id, record_id, enabled FROM hyperv_servers WHERE record_id = $1', [h]), before);
  assert.equal((await q1('SELECT count(*)::int AS n FROM hyperv_servers WHERE record_id = $1 OR detached_record_id = $1', [h])).n, 1);
  // west -> Ext. Inventory (not a Virtual Env. page; the OS Type maps): Hyper-V is only registered from Virtual Env. pages, so the preview says it is switched off
  const pv2 = await PREVIEW(S.su, { from: S.se2, to: S.sa, ids: [h] }); assert.equal(pv2.json.counts.will_move, 1);
  assert.match(pv2.json.warnings.map((x) => x.message).join('|'), /Discovery of a hypervisor host will be switched off/);
  const r2 = await COMMIT(S.su, { from: S.se2, to: S.sa, ids: [h] }); assert.equal(r2.json.moved, 1, r2.text);
  assert.ok(r2.json.discovery && r2.json.discovery.switched_off >= 1, JSON.stringify(r2.json.discovery));
  const off = await q1('SELECT record_id, detached_record_id, enabled FROM hyperv_servers WHERE detached_record_id = $1', [h]); assert.ok(off && off.enabled === false && off.record_id === null, 'switched off and detached, remembered for the way back');
  // and back to a Virtual Env. page: the same entry comes on again, still one
  const r3 = await COMMIT(S.su, { from: S.sa, to: S.se1, ids: [h] }); assert.equal(r3.json.moved, 1, r3.text);
  assert.equal((await q1('SELECT count(*)::int AS n FROM hyperv_servers WHERE record_id = $1 OR detached_record_id = $1', [h])).n, 1, 'never registered twice');
});

test('partial and refused moves leave records whole; a user who may not see passwords never gets one', { skip: SKIP }, async () => {
  // a record the target would refuse for its tag range is skipped, the others move
  const a = await mk(S.sa, { vm_name: 'xf-part-a', ip: uip(), notes: 'a', root_pw: `${SENT}-a` }); const b = await mk(S.sa, { vm_name: 'xf-part-b', ip: uip(), notes: undefined, root_pw: `${SENT}-b` });
  const snapB = await rowOf(b);
  const r = await COMMIT(S.ok, { from: S.sa, to: S.sb, ids: [b, a] }); assert.equal(r.status, 200, r.text); assert.equal(r.json.moved, 1); assert.equal(r.json.skipped.length, 1); assert.equal(r.json.skipped[0].id, b);
  const nb = await rowOf(b); assert.equal(nb.slug, S.sa); assert.deepEqual(nb.data, snapB.data); assert.deepEqual(nb.secrets, snapB.secrets);
  // that user may move records without being able to read a password: nothing of one comes back, in any answer
  assert.equal((await api('GET', `/p/${S.sb}/records/${a}/secrets/admin_pw`, { token: S.ok })).status, 403);
  for (const res of [r, await PREVIEW(S.ok, { from: S.sa, to: S.sb, ids: [b] }), await AT(S.ok, `/records${qs({ from: S.sb, q: 'xf-part-a' })}`)]) leaks(res.text, 'answer');
  const row = await rowOf(a); assert.equal(Object.keys(row.secrets).length, 1); assert.ok(row.secrets.admin_pw.startsWith('v1:'));
  // a mismatch of the page of the record: ids of another page are reported, nothing moves
  const wrong = await COMMIT(S.su, { from: S.sa, to: S.sb, ids: [S.B1] }); assert.equal(wrong.json.moved, 0); assert.match(wrong.json.skipped[0].reason, /Already moved to|no longer/);
  assert.equal((await rowOf(S.B1)).slug, S.sb);
});

test('mapping rules: roles, keys and labels, conversions, parked keys and the way back (no records involved)', { skip: SKIP }, () => {
  process.env.DB_NAME = DBN;   // the service module only builds a lazy connection pool here; should anything query, it is the throw-away database
  const svc = require('../src/services/assetTransferService');
  const page = (slug, title, fields) => ({ slug, title, config: { fields } });
  const ctx = { options: (f) => (f.options ? new Set(f.options) : null) };
  const cv = (type, v, extra = {}) => svc.convertValue({ key: 'k', label: 'K', type, ...extra }, v, ctx);
  assert.deepEqual(cv('number', ' 12 '), { value: 12 }); assert.deepEqual(cv('number', '1e3'), { value: 1000 });
  for (const bad of ['abc', '12abc', '0x10', '1,5', true]) assert.ok(cv('number', bad).error, `not a number: ${bad}`);
  assert.deepEqual(cv('boolean', 'Yes'), { value: true }); assert.deepEqual(cv('boolean', 'no'), { value: false }); assert.ok(cv('boolean', 'maybe').error);
  assert.deepEqual(cv('date', '2024-02-29'), { value: '2024-02-29' }); assert.ok(cv('date', '2023-02-29').error); assert.ok(cv('date', '03/01/2024').error); assert.deepEqual(cv('date', '2024-03-01T10:00:00Z'), { value: '2024-03-01' });
  assert.deepEqual(cv('ip', ' 10.0.0.1 '), { value: '10.0.0.1' }); assert.ok(cv('ip', '10.0.0.1 10.0.0.2').error);
  assert.deepEqual(cv('mac', 'aa-bb-cc-dd-ee-ff'), { value: 'AA:BB:CC:DD:EE:FF' }); assert.ok(cv('mac', 'xyz').error);
  assert.deepEqual(cv('text', 5), { value: '5' }); assert.ok(cv('text', 'x'.repeat(256)).error); assert.equal(cv('textarea', 'x'.repeat(256)).value.length, 256);
  assert.ok(cv('select', 'Nope', { options: ['A', 'B'] }).warn, 'a value the target does not offer is carried with a warning'); assert.equal(cv('select', 'A', { options: ['A', 'B'] }).warn, undefined);
  for (const [a, b, ok] of [['text', 'number', true], ['number', 'text', true], ['number', 'date', false], ['boolean', 'number', false], ['select', 'text', true], ['password', 'text', false], ['password', 'password', true], ['number', 'number', true]]) assert.equal(svc.compatible(a, b), ok, `${a}/${b}`);
  // role, then key, then label; a password only to a password; one target is used once
  const S0 = page('s', 'S', [{ key: 'n', label: 'Name', type: 'text', role: 'name' }, { key: 'o', label: 'Owner', type: 'text', role: 'owner' }, { key: 'a', label: 'Alpha Beta', type: 'text' }, { key: 'pw', label: 'Pass', type: 'password' }, { key: 'x', label: 'X', type: 'number' }, { key: 'z', label: 'Z', type: 'text', role: 'department' }]);
  const T0 = page('t', 'T', [{ key: 'nm', label: 'Nm', type: 'text', role: 'name' }, { key: 'alpha_beta', label: 'alpha-beta', type: 'text' }, { key: 'pass', label: 'pass', type: 'password' }, { key: 'x', label: 'X', type: 'date' }, { key: 'z', label: 'Z', type: 'text', role: 'owner' }, { key: 'o', label: 'O', type: 'text', role: 'location' }, { key: 'dup', label: 'Pass', type: 'text' }]);
  const by = Object.fromEntries(svc.buildMapping(S0, T0).pairs.map((p) => [p.from.key, p.to ? `${p.to.key}:${p.via}` : null]));
  assert.deepEqual(by, { n: 'nm:role', o: 'z:role', a: 'alpha_beta:label', pw: 'pass:label', x: null, z: null });
  const two = svc.buildMapping(page('p', 'P', [{ key: 'a', label: 'Same', type: 'text' }, { key: 'b', label: 'Same', type: 'text' }]), page('q', 'Q', [{ key: 'c', label: 'Same', type: 'text' }]));
  assert.deepEqual(two.pairs.map((p) => p.to && p.to.key), ['c', null]);
  // what has no field on the target stays, under its own key; a key the target uses for something else is parked as key@page and comes back with the record
  const S2 = page('sa', 'SA', [{ key: 'bought', label: 'Bought', type: 'date' }, { key: 'act', label: 'Active', type: 'boolean' }, { key: 'n', label: 'N', type: 'text', role: 'name' }, { key: 'vault', label: 'Vault', type: 'password' }]);
  const T2 = page('sb', 'SB', [{ key: 'bought', label: 'Bought', type: 'number' }, { key: 'm', label: 'N', type: 'text', role: 'name' }]);
  const there = svc.transform(svc.buildMapping(S2, T2), S2, T2, { data: { bought: '2024-03-01', act: true, n: 'host', stray: 1 }, secrets: { vault: 'v1:xx' } }, ctx);
  assert.deepEqual(there.data, { m: 'host', act: true, stray: 1, 'bought@sa': '2024-03-01' }); assert.deepEqual(there.secrets, { vault: 'v1:xx' }); assert.equal(there.issues.length, 0);
  const back = svc.transform(svc.buildMapping(T2, S2), T2, S2, { data: there.data, secrets: there.secrets }, ctx);
  assert.deepEqual(back.data, { n: 'host', act: true, stray: 1, bought: '2024-03-01' }); assert.deepEqual(back.secrets, { vault: 'v1:xx' });
  // a value that cannot be converted is named, and a password never lands in a data field
  const U = page('p', 'P', [{ key: 'u', label: 'U', type: 'text' }]); const V = page('q', 'Q', [{ key: 'u', label: 'Units', type: 'number' }]);
  assert.deepEqual(svc.transform(svc.buildMapping(U, V), U, V, { data: { u: 'abc' }, secrets: {} }, ctx).issues, ['Units: "abc" is not a number']);
  const P1 = page('p', 'P', [{ key: 'a', label: 'Secret', type: 'password' }]); const P2 = page('q', 'Q', [{ key: 'a', label: 'Secret', type: 'text' }]);
  assert.equal(svc.buildMapping(P1, P2).pairs[0].to, null);
  const kept = svc.transform(svc.buildMapping(P1, P2), P1, P2, { data: {}, secrets: { a: 'v1:cc' } }, ctx); assert.deepEqual(kept.secrets, { a: 'v1:cc' }); assert.deepEqual(kept.data, {});
});

test('target page rules: show-if fields, a required password, a tag range; agent-status rows follow the record', { skip: SKIP }, async () => {
  const r1 = `xfr1-${run}`, r2 = `xfr2-${run}`; const dep = `XfDept${run}`;
  const R1 = [{ key: 'n', label: 'Name', type: 'text', role: 'name', required: true }, { key: 'dep', label: 'Department', type: 'text', role: 'department' }, { key: 'tag', label: 'Tag', type: 'text', role: 'asset_tag' },
    { key: 'kind', label: 'Kind', type: 'select', options: ['Server', 'Appliance'] }, { key: 'mgmt', label: 'Management', type: 'text' }, { key: 'pass', label: 'Access Password', type: 'password' }];
  const R2 = [{ key: 'nm', label: 'Name', type: 'text', role: 'name', required: true }, { key: 'dp', label: 'Department', type: 'text', role: 'department' }, { key: 'tg', label: 'Tag', type: 'text', role: 'asset_tag' },
    { key: 'kind', label: 'Kind', type: 'select', options: ['Server', 'Appliance'] }, { key: 'mgmt', label: 'Management', type: 'text', required: true, showIf: { key: 'kind', value: 'Appliance' } },
    { key: 'ap', label: 'Access Password', type: 'password', required: true }];
  for (const [slug, title, f] of [[r1, `Rules Source ${run}`, R1], [r2, `Rules Target ${run}`, R2]]) assert.equal((await api('POST', '/pages', { token: S.su, body: { slug, title, kind: 'records', config: config(f) } })).status, 201);
  const base = 1000000 + (Date.now() % 800000) * 10; const inR = String(base + 5).padStart(8, '0'); const outR = String(base + 500).padStart(8, '0');
  const rec = (o) => mk(r1, { ip: uip(), ...o });
  const ok = await rec({ n: 'xf-r-ok', kind: 'Server', pass: `${SENT}-1` });                              // mgmt is hidden for a Server: not demanded
  const hidden = await rec({ n: 'xf-r-hidden', kind: 'Server', mgmt: 'kept-value', pass: `${SENT}-2` });  // a value of a field the target hides stays in the data
  const app = await rec({ n: 'xf-r-app', kind: 'Appliance', pass: `${SENT}-3` });                         // Appliance: mgmt is required and missing
  const nopw = await rec({ n: 'xf-r-nopw', kind: 'Server' });                                              // the required password is missing
  const tagIn = await rec({ n: 'xf-r-tag-in', kind: 'Server', dep, tag: inR, pass: `${SENT}-4` });
  const tagOut = await rec({ n: 'xf-r-tag-out', kind: 'Server', dep, tag: outR, pass: `${SENT}-5` });
  await pg.query('INSERT INTO department_tag_ranges (department, range_start, range_end, pad) VALUES ($1, $2, $3, 8)', [dep, base, base + 99]);
  const ids = [ok, hidden, app, nopw, tagIn, tagOut];
  try {
    const pv = await PREVIEW(S.su, { from: r1, to: r2, ids }); assert.equal(pv.status, 200, pv.text); leaks(pv.text, 'preview');
    assert.deepEqual([pv.json.counts.will_move, pv.json.counts.blocked], [3, 3], JSON.stringify(pv.json.counts));
    const why = Object.fromEntries(pv.json.blocked.map((b) => [b.id, b.reasons.join(' | ')]));
    assert.match(why[app], /Management/); assert.match(why[nopw], /Access Password/); assert.match(why[tagOut], new RegExp(`Asset tag for ${dep} must be`));
    const r = await COMMIT(S.su, { from: r1, to: r2, ids }); assert.equal(r.status, 200, r.text); assert.equal(r.json.moved, 3, JSON.stringify(r.json.skipped)); leaks(r.text, 'commit');
    assert.deepEqual(r.json.skipped.map((s) => s.id).sort(), [app, nopw, tagOut].sort());
    for (const id of [app, nopw, tagOut]) assert.equal((await rowOf(id)).slug, r1, 'a refused record stays whole on its page');
    const h = await rowOf(hidden); assert.equal(h.slug, r2); assert.equal(h.data.mgmt, 'kept-value', 'a field the target hides keeps its value'); assert.ok(h.secrets.ap && h.secrets.ap.startsWith('v1:'));
    assert.equal((await rowOf(tagIn)).asset_tag, inR);
  } finally { await pg.query('DELETE FROM department_tag_ranges WHERE department = $1', [dep]); }
  // the status rows of the agent checks are looked up by page and record: they follow the record, there and back
  const ag = await rec({ n: 'xf-r-agent', kind: 'Server', pass: `${SENT}-6` });
  await pg.query('INSERT INTO nessus_status (source, asset_id, installed, version) VALUES ($1, $2, TRUE, $3)', [r1, ag, '10.1']); await pg.query('INSERT INTO me_agent_status (source, asset_id, installed) VALUES ($1, $2, TRUE)', [r1, ag]);
  assert.equal((await COMMIT(S.su, { from: r1, to: r2, ids: [ag] })).json.moved, 1);
  const cnt = async (tbl, src) => (await q1(`SELECT count(*)::int AS n FROM ${tbl} WHERE source = $1 AND asset_id = $2`, [src, ag])).n;
  assert.deepEqual([await cnt('nessus_status', r2), await cnt('nessus_status', r1), await cnt('me_agent_status', r2)], [1, 0, 1]);
  assert.equal((await COMMIT(S.su, { from: r2, to: r1, ids: [ag] })).json.moved, 1);
  assert.equal((await q1('SELECT version FROM nessus_status WHERE source = $1 AND asset_id = $2', [r1, ag])).version, '10.1', 'the way back takes them along');
});

test('a value kept without a field finds its field by role on a later page (A to B to C and back to A)', { skip: SKIP }, async () => {
  const pa = `xfh1-${run}`; const pb = `xfh2-${run}`; const pc = `xfh3-${run}`;
  const FA = [{ key: 'vm_name', label: 'VM Name', type: 'text', role: 'name', required: true }, { key: 'ip', label: 'IP Address', type: 'ip', role: 'ip' },
    { key: 'os', label: 'OS Type', type: 'select', role: 'os', options: ['Windows', 'Linux'] }, { key: 'location', label: 'Location', type: 'text', role: 'location' }];
  const FB = [{ key: 'vm_name', label: 'VM Name', type: 'text', role: 'name', required: true }, { key: 'ip', label: 'IP Address', type: 'ip', role: 'ip' },
    { key: 'os_type', label: 'Operating System', type: 'text', role: 'os' }, { key: 'loc', label: 'Site', type: 'text', role: 'location' }];
  const FC = [{ key: 'vm_name', label: 'VM Name', type: 'text', role: 'name', required: true }, { key: 'ip', label: 'IP Address', type: 'ip', role: 'ip' }];   // no OS, no Location
  for (const [slug, f2] of [[pa, FA], [pb, FB], [pc, FC]]) assert.equal((await api('POST', '/pages', { token: S.su, body: { slug, title: `Hop ${slug}`, kind: 'records', config: config(f2) } })).status, 201);
  const id = await mk(pa, { vm_name: 'xf-hop-01', ip: uip(), os: 'Windows', location: 'Berlin' });
  const hop = async (from, to) => { const r = await COMMIT(S.su, { from, to, ids: [id] }); assert.equal(r.status, 200, r.text); assert.equal(r.json.moved, 1, JSON.stringify(r.json.skipped)); return rowOf(id); };
  let r = await hop(pa, pb); assert.deepEqual([r.data.os_type, r.data.loc, r.os_type, r.location], ['Windows', 'Berlin', 'Windows', 'Berlin']);
  r = await hop(pb, pc); assert.equal(r.slug, pc); assert.equal(r.os_type, null); assert.equal(r.data.os_type, 'Windows', 'the value is not lost on a page with no field for it');
  r = await hop(pc, pa);
  assert.deepEqual([r.data.os, r.data.location, r.os_type, r.location], ['Windows', 'Berlin', 'Windows', 'Berlin'], 'back on the first page the values are in its fields again: ' + JSON.stringify(r.data));
  assert.ok(!Object.keys(r.data).some((k) => k.startsWith('@role:') || k === 'os_type' || k === 'loc'), 'nothing is left over once the values have a field: ' + JSON.stringify(r.data));
});

test('the list endpoints refuse odd query values cleanly instead of failing with a 500', { skip: SKIP }, async () => {
  for (const p of ['sort=constructor', 'sort=__proto__', 'sort=toString', 'q=%00', 'location=%00', 'page=99999999999999999999']) {
    assert.equal((await AT(S.su, `/records${qs({ from: S.sa })}&${p}`)).status, 200, `records?${p}`);
  }
  assert.equal((await AT(S.su, `/select-all${qs({ from: S.sa })}&q=%00&location=%00`)).status, 200);
});

test('preview: a password with no password field on the target is announced', { skip: SKIP }, async () => {
  const id = await mk(S.sa, { vm_name: 'xf-vault-01', ip: uip(), notes: 'n', vault: `${SENT}-vault-x` });   // a record of its own: the earlier tests move the others around
  const pv = await PREVIEW(S.su, { from: S.sa, to: S.sb, ids: [id] }); assert.equal(pv.status, 200, pv.text); leaks(pv.text, 'preview');
  assert.ok(pv.json.warnings.some((w) => /password "Vault".*cannot be viewed or changed/.test(w.message)), JSON.stringify(pv.json.warnings));
});
