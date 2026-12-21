// End-to-end tests of the Overview Dashboard (/api/overview/inventory and /api/overview/infrastructure) against a running server.
//   BASE_URL=http://localhost:4000 TEST_EMAIL=... TEST_PASSWORD=... TEST_DB_NAME=inv_overview_test npm run test:overview
// Use a THROW-AWAY database: the tests create pages, roles, users, records, agent checks and discovery servers. Start the server on it (DB_NAME=inv_overview_test, plus JWT_SECRET,
// ENCRYPTION_KEY, SUPERADMIN_EMAIL, SUPERADMIN_PASSWORD, NODE_ENV=development and RATE_LIMIT_LOGIN=1000) and give the same name as TEST_DB_NAME. All four variables are needed,
// otherwise every test is skipped. The database name must start with "inv_" or "test". DB_HOST, DB_PORT, DB_USER and DB_PASSWORD come from the environment or backend/.env.
// Every expectation is worked out from the planted data alone, with plain loops that share no code with the server.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const BASE = process.env.BASE_URL || '';
const SUPER = { email: process.env.TEST_EMAIL, password: process.env.TEST_PASSWORD };
const DBN = process.env.TEST_DB_NAME || '';
if (DBN && !/^(inv_|test)[a-z0-9_]*$/.test(DBN)) throw new Error(`TEST_DB_NAME "${DBN}" does not look like a throw-away database (it must start with inv_ or test)`);
const SKIP = BASE && SUPER.email && SUPER.password && DBN ? false : 'needs BASE_URL, TEST_EMAIL, TEST_PASSWORD and TEST_DB_NAME (a throw-away database the server runs on)';
const run = Date.now().toString(36);
const PW = 'Passw0rdOK';
const SENT = `OVSENT${run}`;   // planted where a credential would be (record secrets, server passwords): it must never be in an answer

async function api(method, p, { token, body } = {}) {
  const r = await fetch(BASE + '/api' + p, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, json, text };
}
const ok = (r, status, what) => { assert.equal(r.status, status, `${what || 'call'} -> ${r.status} ${r.text.slice(0, 300)}`); return r.json; };
const S = {}; let pg = null;
test.after(async () => { if (pg) await pg.end().catch(() => {}); });
const Q = async (sql, params) => (await pg.query(sql, params)).rows;
const ready = (t) => { if (!S.su) { t.skip('the setup did not run'); return false; } return true; };
const inv = (token) => api('GET', '/overview/inventory', { token });
const infra = (token) => api('GET', '/overview/infrastructure', { token });

// ------------------------------------------------------------------------------------------------ the data planted
const EXCL = ['NA', 'Not in Scope'];
const OS = ['Windows Server 2019', 'Ubuntu 22.04', 'VMware ESXi', 'RHEL 9', 'Windows Server 2022', 'Proxmox VE', 'VMware Photon OS', 'Virtual Appliance'];
const NESSUS = (i) => [{ installed: true }, { installed: false }, { installed: true, error: 'ssh failed' }, null, { installed: true }, { installed: false, error: 'timeout' }][i % 6];
const ME = (i) => [{ installed: true }, { installed: false }, { installed: true, error: 'unreachable' }, null, { installed: true }][i % 5];
const mk = (page, i, o) => ({ page, name: `ov${page.toLowerCase()}-${i}`, ...o });
const RECS = [
  ...Array.from({ length: 36 }, (_, i) => mk('A', i, {
    status: ['Active', 'Active', 'Inactive', 'Active', 'NA', 'Not in Scope'][i % 6], os: OS[(i * 3 + (i >> 3)) % 8], loc: ['Boston', 'Beijing', '', 'Toronto'][i % 4], dept: ['IT', 'Ops', null][i % 3],
    ptype: ['Automated', 'Manual', '', 'Vendor Managed'][(i + (i >> 2)) % 4], patchedAgo: i % 3 === 0 ? null : i % 5 === 0 ? 40 : 5, decom: i % 11 === 10, deleted: i % 13 === 12 && i % 11 !== 10, nessus: NESSUS(i), me: ME(i + 1) })),
  ...Array.from({ length: 18 }, (_, i) => mk('B', i, {
    status: ['Active', 'Inactive', 'NA', 'Active'][i % 4], os: OS[(i * 5 + 2) % 8], loc: ['Boston', 'Bravo-Only', 'Beijing'][i % 3], dept: ['IT', 'Security'][i % 2],
    ptype: ['Automated', 'Manual'][i % 2], patchedAgo: i % 2 ? 12 : 31, decom: i % 9 === 8, deleted: i % 10 === 9 && i % 9 !== 8, nessus: NESSUS(i + 2), me: ME(i) })),
  ...Array.from({ length: 8 }, (_, i) => mk('C', i, {
    status: ['Active', 'Inactive', 'Active', 'NA'][i % 4], os: OS[(i * 7) % 8], loc: i % 2 ? 'Charlie-Only' : 'Boston', dept: 'IT', ptype: 'Manual', patchedAgo: 3, decom: false, deleted: false, nessus: NESSUS(i), me: ME(i) })),
];
const nm = (v) => (v === null || v === undefined || String(v).trim() === '' ? 'Not set' : String(v).trim());
const live = (r) => !r.deleted && !r.decom;
const inScope = (r) => live(r) && !EXCL.includes(r.status);
const isHostOs = (os) => /esxi|proxmox/i.test(os);
/** an agent applies: in scope, not on the "appliances" page, not a hypervisor host, not an appliance (Photon OS is a Linux) */
const applicable = (r) => inScope(r) && r.page !== 'C' && !isHostOs(r.os) && !/appliance/i.test(r.os);
const nOk = (r) => !!(r.nessus && r.nessus.installed && !r.nessus.error);
const mOk = (r) => !!(r.me && r.me.installed && !r.me.error);
const pct1 = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);
const count = (list, key) => { const m = new Map(); for (const r of list) m.set(key(r), (m.get(key(r)) || 0) + 1); return m; };
const asObj = (arr, nameKey = 'name', nKey = 'n') => Object.fromEntries(arr.map((x) => [x[nameKey], x[nKey]]));
const mapObj = (m) => Object.fromEntries(m);

/** What the Inventory view must show for a user who may open the records pages `keys` (['A','B','C']). */
function expectFor(keys, days = 30) {
  const mine = RECS.filter((r) => keys.includes(r.page));
  const L = mine.filter(live); const sc = mine.filter(inScope); const ap = mine.filter(applicable);
  const patched = sc.filter((r) => r.patchedAgo !== null && r.patchedAgo <= days).length;
  const e = {
    total: L.length, decommissioned: mine.filter((r) => !r.deleted && r.decom).length, scope: sc.length, patched, patchPct: pct1(patched, sc.length),
    active: L.filter((r) => r.status === 'Active').length, hosts: L.filter((r) => isHostOs(r.os)).length,
    byStatus: mapObj(count(L, (r) => nm(r.status))), byOs: mapObj(count(L, (r) => nm(r.os))), byLocation: mapObj(count(L, (r) => nm(r.loc))), byDept: mapObj(count(L, (r) => nm(r.dept))),
    byPatching: mapObj(count(L, (r) => nm(r.ptype))),
    applicable: ap.length, both: ap.filter((r) => nOk(r) && mOk(r)).length, nInstalled: ap.filter(nOk).length, mInstalled: ap.filter(mOk).length,
    nChecked: ap.filter((r) => r.nessus).length, mChecked: ap.filter((r) => r.me).length,
    locAll: mapObj(count(L, (r) => nm(r.loc))), locHosts: mapObj(count(L.filter((r) => isHostOs(r.os)), (r) => nm(r.loc))), locServers: mapObj(count(L.filter((r) => !isHostOs(r.os)), (r) => nm(r.loc))),
    agentLoc: {},
  };
  for (const l of new Set(ap.map((r) => nm(r.loc)))) {
    const a = ap.filter((r) => nm(r.loc) === l);
    e.agentLoc[l] = { total: a.length, n: a.filter(nOk).length, m: a.filter(mOk).length };
  }
  return e;
}

// Discovery: server rows, then VMs with the hours ago each was first seen.
const VC1 = Array.from({ length: 10 }, (_, i) => ({ name: `vm-a${i}`, state: i < 6 ? 'POWERED_ON' : i < 9 ? 'POWERED_OFF' : 'SUSPENDED', os: ['Windows Server 2019', 'Ubuntu', ''][i % 3], host: i % 2 ? 'esx-2' : 'esx-1', ago: i === 5 ? 24 : i === 9 ? 48 : i === 8 ? 240 : 1440 }));
const VC2 = [{ name: 'vm-b0', ago: 24 }, { name: 'vm-b1', ago: 24 - 0.33 }, { name: 'vm-b2', ago: 24 - 0.5 }].map((v) => ({ ...v, state: 'POWERED_ON', os: 'Ubuntu', host: 'esx-3' }));   // a server first discovered yesterday: none of its VMs is "new"
const PVE = [
  ...[0, 1, 2].map((i) => ({ name: `px-q${i}`, type: 'qemu', status: 'running', node: 'pve-a', os: 'l26', ago: 720 })),
  ...[3, 4].map((i) => ({ name: `px-q${i}`, type: 'qemu', status: 'stopped', node: i === 3 ? 'pve-a' : 'pve-b', os: 'win10', ago: i === 4 ? 72 : 720 })),
  ...[0, 1].map((i) => ({ name: `px-c${i}`, type: 'lxc', status: 'running', node: 'pve-b', os: 'l26', ago: 720 })), { name: 'px-c2', type: 'lxc', status: 'stopped', node: 'pve-b', os: 'l26', ago: 2 },
  { name: 'px-template', type: 'qemu', status: 'stopped', node: 'pve-a', os: 'l26', ago: 1, template: true },
];
const HV = [{ name: 'hv-0', state: 'Running', ago: 120 }, ...[1, 2, 3].map((i) => ({ name: `hv-${i}`, state: 'Running', ago: 480 })), { name: 'hv-4', state: 'Off', ago: 480 }, { name: 'hv-5', state: 'Off', ago: 480 }, { name: 'hv-6', state: 'Saved', ago: 480 }, { name: 'hv-7', state: 'Paused', ago: 480 }]
  .map((v) => ({ ...v, os: 'Windows Server 2019' }));

test('setup: users, roles, three designed pages, records, agent checks and discovery servers', { skip: SKIP }, async () => {
  const env = { ...process.env };
  if (!env.DB_PASSWORD) { try { const cfg = require('dotenv').parse(fs.readFileSync(path.join(__dirname, '..', '.env'))); for (const k of ['DB_HOST', 'DB_PORT', 'DB_USER', 'DB_PASSWORD']) if (env[k] === undefined && cfg[k] !== undefined) env[k] = cfg[k]; } catch { /* no .env */ } }
  const { Client } = require('pg');
  pg = new Client({ host: env.DB_HOST || 'localhost', port: parseInt(env.DB_PORT, 10) || 5432, user: env.DB_USER || 'postgres', password: env.DB_PASSWORD || '', database: DBN });
  await pg.connect();
  assert.equal((await Q('SELECT current_database() AS d'))[0].d, DBN);
  const l = await api('POST', '/auth/login', { body: SUPER }); assert.equal(l.status, 200, 'sign in as the superadmin'); S.su = l.json.token;
  const mkUser = async (key, role) => {
    const email = `ov${key}-${run}@example.com`;
    ok(await api('POST', '/users', { token: S.su, body: { email, password: PW, role } }), 201, `user ${key}`);
    S[key] = (await api('POST', '/auth/login', { body: { email, password: PW } })).json.token;
  };
  await mkUser('admin', 'admin'); await mkUser('viewer', 'viewer');
  S.slug = { A: `ova-${run}`, B: `ovb-${run}`, C: `ovc-${run}` };
  S.title = { A: `OV Alpha Servers ${run}`, B: `OV Bravo Servers ${run}`, C: `OV Charlie Appliances ${run}` };
  S.key = Object.fromEntries(Object.entries(S.slug).map(([k, s]) => [k, `page:${s}`]));
  const cfg = () => ({ fields: [{ key: 'vm_name', label: 'Name', type: 'text', role: 'name' }, { key: 'ip', label: 'IP', type: 'ip', role: 'ip' }],
    form: { sections: [{ id: 's1', title: 'All', columns: 1, items: [{ key: 'vm_name' }, { key: 'ip' }] }] }, table: { columns: [{ key: 'vm_name' }], filters: [], pageSize: 25, sort: { key: 'vm_name', order: 'asc' } } });
  S.pid = {}; S.cfg = cfg;
  for (const k of ['A', 'B', 'C']) S.pid[k] = ok(await api('POST', '/pages', { token: S.admin, body: { slug: S.slug[k], title: S.title[k], kind: 'records', config: cfg() } }), 201, `page ${k}`).id;
  const role = async (name, pages, canWrite) => ok(await api('POST', '/roles', { token: S.admin, body: { name: `ov_${name}_${run}`, pages, can_write: canWrite } }), 201, `role ${name}`);
  // The agent figures need the two agent pages ('nessus-status' for Nessus, 'software-status' for ManageEngine): lim and nodisc hold both, the three roles below test each case.
  await role('lim', ['overview', S.key.A, 'vmware', 'nessus-status', 'software-status'], false);          // page A and VMware only, read only
  await role('noov', ['dashboard', S.key.A, S.key.B, 'vmware', 'proxmox', 'hyperv'], true);   // everything but the Overview
  await role('bare', ['overview'], false);                            // the Overview and nothing it could show
  await role('nodisc', ['overview', S.key.A, S.key.B, S.key.C, 'weekly-report', 'nessus-status', 'software-status'], false);       // all records pages, no discovery page, with the Weekly Report
  await role('noag', ['overview', S.key.A, S.key.B], false);                                  // records pages, neither agent page (the built-in Viewer is in this position)
  await role('onlyn', ['overview', S.key.A, S.key.B, 'nessus-status'], false);                // Nessus only
  await role('onlym', ['overview', S.key.A, S.key.B, 'software-status'], false);              // ManageEngine only
  for (const k of ['lim', 'noov', 'bare', 'nodisc', 'noag', 'onlyn', 'onlym']) await mkUser(k, `ov_${k}_${run}`);

  for (const r of RECS) {
    const ip = `10.${{ A: 61, B: 62, C: 63 }[r.page]}.0.${RECS.filter((x) => x.page === r.page).indexOf(r) + 1}`;
    const data = { vm_name: r.name, ip, password_field: `${SENT}-data` };
    const [row] = await Q(`INSERT INTO inventory_records (page_id, data, secrets, vm_name, ip_address, server_status, os_type, department, location, patching_type, last_patched_at, is_deleted, is_decommissioned)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, CASE WHEN $11::int IS NULL THEN NULL ELSE current_date - $11::int END, $12, $13) RETURNING id`,
    [S.pid[r.page], JSON.stringify(data), JSON.stringify({ root_pw: `v1:${SENT}` }), r.name, ip, r.status, r.os, r.dept, r.loc, r.ptype, r.patchedAgo, r.deleted, r.decom]);
    r.id = row.id; const slug = S.slug[r.page];
    if (r.nessus) await Q('INSERT INTO nessus_status (source, asset_id, installed, version, last_checked_at, check_error) VALUES ($1,$2,$3,$4,now(),$5)', [slug, r.id, r.nessus.installed, '10.4', r.nessus.error || null]);
    if (r.me) await Q('INSERT INTO me_agent_status (source, asset_id, installed, last_checked_at, check_error) VALUES ($1,$2,$3,now(),$4)', [slug, r.id, r.me.installed, r.me.error || null]);
  }
  // discovery servers: one healthy and one failing vCenter, a switched-off one with an old error, a Proxmox and a Hyper-V host
  const vs = async (name, error, enabled = true) => (await Q("INSERT INTO vmware_servers (name, host, username, password_encrypted, enabled, last_error, last_discovery_at) VALUES ($1,$2,'u',$3,$4,$5,now()) RETURNING id", [name, `${name}.example.com`, `enc:${SENT}`, enabled, error]))[0].id;
  S.vc1 = await vs(`ov-vc1-${run}`, null); S.vc2 = await vs(`ov-vc2-${run}`, 'Login failed: invalid credentials (HTTP 401)'); await vs(`ov-vc3-${run}`, 'an old error on a switched-off server', false);
  const vmv = (sid, v, i) => Q("INSERT INTO vmware_vms (server_id, moid, name, power_state, guest_os, host_name, first_seen) VALUES ($1,$2,$3,$4,$5,$6, now() - make_interval(mins => $7::int))", [sid, `m-${sid}-${i}`, v.name, v.state, v.os, v.host, Math.round(v.ago * 60)]);
  for (const [i, v] of VC1.entries()) await vmv(S.vc1, v, i);
  for (const [i, v] of VC2.entries()) await vmv(S.vc2, v, i);
  S.pve = (await Q("INSERT INTO proxmox_servers (name, host, token_id, token_secret_encrypted, enabled) VALUES ($1,'pve.example.com','u@pam!t',$2,TRUE) RETURNING id", [`ov-pve-${run}`, `enc:${SENT}`]))[0].id;
  for (const [i, v] of PVE.entries()) await Q("INSERT INTO proxmox_vms (server_id, vmid, type, name, node, status, os_type, is_template, first_seen) VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now() - make_interval(mins => $9::int))", [S.pve, 100 + i, v.type, v.name, v.node, v.status, v.os, !!v.template, Math.round(v.ago * 60)]);
  S.hv = (await Q("INSERT INTO hyperv_servers (name, host, username, password_encrypted, enabled) VALUES ($1,'hv.example.com','u',$2,TRUE) RETURNING id", [`ov-hv-${run}`, `enc:${SENT}`]))[0].id;
  for (const [i, v] of HV.entries()) await Q("INSERT INTO hyperv_vms (server_id, vm_guid, name, state, guest_os, first_seen) VALUES ($1,$2,$3,$4,$5, now() - make_interval(mins => $6::int))", [S.hv, `g-${i}`, v.name, v.state, v.os, Math.round(v.ago * 60)]);
});

test('access: no token is 401; a role without the Overview page is 403 on both endpoints; the built-in viewer gets it by default', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  for (const ep of [inv, infra]) {
    assert.equal((await ep(undefined)).status, 401);
    assert.equal((await ep(S.noov)).status, 403);
    for (const tok of [S.su, S.admin, S.viewer, S.lim, S.bare, S.nodisc]) assert.equal((await ep(tok)).status, 200);
  }
  assert.ok((await api('GET', '/auth/me', { token: S.viewer })).json.pages.includes('overview'), 'viewers hold the page by default');
  assert.ok(!(await api('GET', '/auth/me', { token: S.noov })).json.pages.includes('overview'));
  // read only: a write method is not offered at all
  assert.ok([404, 405].includes((await api('POST', '/overview/inventory', { token: S.admin, body: {} })).status));
});

test('inventory: every headline figure of a user who may open all three pages', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const d = ok(await inv(S.admin), 200); const e = expectFor(['A', 'B', 'C']); const h = d.headline;
  assert.equal(h.total, e.total); assert.equal(h.decommissioned, e.decommissioned); assert.equal(h.pages, 3);
  assert.equal(h.patching.scope, e.scope); assert.equal(h.patching.patched, e.patched); assert.equal(h.patching.percent, e.patchPct);
  assert.equal(d.scope.patch_days, 30); assert.equal(d.scope.patch_target, 90);
  assert.equal(h.patching.meets_target, e.patchPct >= 90);
  assert.equal(h.agents.applicable, e.applicable); assert.equal(h.agents.both, e.both); assert.equal(h.agents.missing, e.applicable - e.both);
  assert.equal(h.agents.percent, pct1(e.both, e.applicable)); assert.equal(h.agents.checked, true);
  assert.deepEqual([h.agents.nessus.installed, h.agents.nessus.checked, h.agents.nessus.percent], [e.nInstalled, e.nChecked, pct1(e.nInstalled, e.applicable)]);
  assert.deepEqual([h.agents.me.installed, h.agents.me.checked, h.agents.me.percent], [e.mInstalled, e.mChecked, pct1(e.mInstalled, e.applicable)]);
  const a = d.assets;
  assert.equal(a.total, e.total); assert.equal(a.active, e.active); assert.equal(a.not_active, e.total - e.active); assert.equal(a.hosts, e.hosts); assert.equal(a.servers, e.total - e.hosts);
  assert.equal(a.patched, e.patched); assert.equal(a.not_patched, e.scope - e.patched); assert.equal(a.scope, e.scope);
  assert.equal(a.nessus_installed, e.nInstalled); assert.equal(a.me_installed, e.mInstalled);
  assert.deepEqual(asObj(a.by_status), e.byStatus);
  assert.deepEqual(asObj(a.by_patching), e.byPatching);
  assert.deepEqual(asObj(d.locations.all, 'location', 'count'), e.locAll);
  assert.deepEqual(asObj(d.locations.hosts, 'location', 'count'), e.locHosts);
  assert.deepEqual(asObj(d.locations.servers, 'location', 'count'), e.locServers);
  assert.equal(d.locations.all.reduce((s, x) => s + x.count, 0), e.total);
  // the OS / department / location charts fold the tail into "Everything else" but always add up
  for (const [list, exp] of [[a.by_os, e.byOs], [a.by_department, e.byDept]]) {
    assert.equal(list.reduce((s, x) => s + x.n, 0), e.total);
    for (const x of list) if (x.name !== 'Everything else') assert.equal(x.n, exp[x.name], x.name);
    assert.ok(list.length <= 9);
  }
  assert.equal(a.by_location.reduce((s, x) => s + x.n, 0), e.total);
  // per page, with the decommissioned ones
  const byPage = Object.fromEntries(a.by_page.map((p) => [p.slug, p]));
  for (const k of ['A', 'B', 'C']) { const x = expectFor([k]); assert.equal(byPage[S.slug[k]].n, x.total, k); assert.equal(byPage[S.slug[k]].decommissioned, x.decommissioned, k); assert.equal(byPage[S.slug[k]].title, S.title[k]); }
  // agents per location: only applicable servers, in scope
  assert.equal(d.agent_locations.length, Object.keys(e.agentLoc).length);
  for (const x of d.agent_locations) {
    const w = e.agentLoc[x.location]; assert.ok(w, `unexpected location ${x.location}`);
    assert.equal(x.total, w.total); assert.equal(x.nessus.installed, w.n); assert.equal(x.me.installed, w.m); assert.equal(x.nessus.pct, pct1(w.n, w.total)); assert.equal(x.me.pct, pct1(w.m, w.total));
  }
  for (let i = 1; i < d.agent_locations.length; i++) assert.ok(d.agent_locations[i - 1].total >= d.agent_locations[i].total, 'biggest location first');
  // no decommissioned or deleted record turns up in the recent list; the newest come first
  assert.ok(a.recent.length > 0 && a.recent.length <= 8);
  const bad = new Set(RECS.filter((r) => !live(r)).map((r) => r.name));
  for (const r of a.recent) assert.ok(!bad.has(r.name), `${r.name} is decommissioned or deleted`);
  for (let i = 1; i < a.recent.length; i++) assert.ok(new Date(a.recent[i - 1].created_at) >= new Date(a.recent[i].created_at));
});

test('inventory: agrees with the Weekly Report on patching compliance (same threshold, same excluded statuses)', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const d = ok(await inv(S.nodisc), 200); const w = ok(await api('GET', '/reports/weekly', { token: S.nodisc }), 200);
  assert.equal(d.headline.patching.scope, w.totals.assets); assert.equal(d.headline.patching.patched, w.totals.patched); assert.equal(d.headline.patching.percent, w.totals.patched_percent);
  assert.equal(d.headline.decommissioned, w.totals.decommissioned);
  assert.equal(d.headline.total, RECS.filter(live).length);
});

test('inventory: the patch threshold of the Compliance Config is used', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const before = ok(await api('GET', '/compliance-config', { token: S.admin }), 200);
  ok(await api('PUT', '/compliance-config', { token: S.admin, body: { patch_threshold_days: 10, patch_target_percent: 50 } }), 200);
  try {
    const d = ok(await inv(S.admin), 200); const e = expectFor(['A', 'B', 'C'], 10);
    assert.equal(d.scope.patch_days, 10); assert.equal(d.scope.patch_target, 50);
    assert.equal(d.headline.patching.patched, e.patched); assert.equal(d.headline.patching.percent, e.patchPct);
    assert.equal(d.headline.patching.meets_target, e.patchPct >= 50);
    assert.ok(e.patched !== expectFor(['A', 'B', 'C'], 30).patched, 'the two thresholds must give different answers for this test to mean something');
  } finally {
    ok(await api('PUT', '/compliance-config', { token: S.admin, body: { patch_threshold_days: before.patch_threshold_days, patch_target_percent: before.patch_target_percent } }), 200);
  }
});

test('inventory: a user sees only the pages they may open (counts, locations, titles, everything)', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const r = await inv(S.lim); const d = ok(r, 200); const e = expectFor(['A']);
  assert.equal(d.headline.total, e.total); assert.equal(d.headline.pages, 1); assert.equal(d.headline.patching.patched, e.patched);
  assert.equal(d.headline.agents.applicable, e.applicable); assert.equal(d.headline.agents.both, e.both);
  assert.deepEqual(asObj(d.assets.by_status), e.byStatus);
  assert.deepEqual(asObj(d.locations.all, 'location', 'count'), e.locAll);
  assert.deepEqual(d.assets.by_page.map((p) => p.slug), [S.slug.A]);
  for (const leak of ['Bravo-Only', 'Charlie-Only', S.title.B, S.title.C, S.slug.B, S.slug.C, 'ovb-', 'ovc-']) assert.ok(!r.text.includes(leak), `must not mention ${leak}`);
  assert.ok(d.assets.recent.every((x) => x.page === S.slug.A));
  // a user with no page at all: nothing, and never an invented score
  const b = ok(await inv(S.bare), 200);
  assert.equal(b.headline.total, 0); assert.equal(b.headline.pages, 0); assert.equal(b.headline.patching.percent, null); assert.equal(b.headline.agents, null, 'no agent page: no agent block at all');
  assert.equal(b.headline.discovery.percent, null); assert.equal(b.headline.health.score, null); assert.deepEqual(b.headline.health.parts, []);
  assert.deepEqual(b.assets.by_os, []); assert.deepEqual(b.assets.recent, []); assert.deepEqual(b.agent_locations, []); assert.deepEqual(b.alerts, []);
});

test('inventory: agent figures only for a user who may open the page that shows them (Nessus status, Software status)', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const e = expectFor(['A', 'B']);
  // both agent pages: the block names its sources
  const full = ok(await inv(S.admin), 200).headline.agents;
  assert.deepEqual(full.sources, { nessus: true, me: true }); assert.ok(full.nessus && full.me);
  // neither (the built-in viewer is in this position): no agent figure of any kind
  for (const tok of [S.noag, S.viewer]) {
    const r = await inv(tok); const d = ok(r, 200);
    assert.equal(d.headline.agents, null); assert.deepEqual(d.agent_locations, []);
    assert.equal(d.assets.nessus_installed, null); assert.equal(d.assets.me_installed, null);
    assert.ok(!d.headline.health.parts.some((p) => p.key === 'agents'), 'no agent part in the score');
  }
  const none = ok(await inv(S.noag), 200);
  assert.equal(none.headline.total, e.total, 'the rest of the page is unaffected');
  assert.equal(none.headline.patching.percent, e.patchPct);
  assert.deepEqual(none.headline.health.parts.map((p) => [p.key, p.share]), [['patching', 100]], 'with no discovery page either, patching is the whole score');
  assert.equal(none.headline.health.score, Math.round(e.patchPct));
  // Nessus only
  const n = ok(await inv(S.onlyn), 200); const na = n.headline.agents;
  assert.deepEqual(na.sources, { nessus: true, me: false }); assert.equal(na.me, null);
  assert.equal(na.applicable, e.applicable); assert.equal(na.both, e.nInstalled, 'with one agent open, coverage is that agent\'s installs');
  assert.equal(na.percent, pct1(e.nInstalled, e.applicable)); assert.deepEqual([na.nessus.installed, na.nessus.checked], [e.nInstalled, e.nChecked]);
  assert.equal(na.checked, e.nChecked > 0);
  assert.equal(n.assets.nessus_installed, e.nInstalled); assert.equal(n.assets.me_installed, null);
  assert.ok(n.agent_locations.length > 0);
  for (const l of n.agent_locations) { assert.equal(l.me, null); assert.equal(l.nessus.installed, e.agentLoc[l.location].n); }
  assert.ok(n.headline.health.parts.some((p) => p.key === 'agents'));
  // ManageEngine only
  const m = ok(await inv(S.onlym), 200); const ma = m.headline.agents;
  assert.deepEqual(ma.sources, { nessus: false, me: true }); assert.equal(ma.nessus, null);
  assert.equal(ma.both, e.mInstalled); assert.equal(ma.percent, pct1(e.mInstalled, e.applicable)); assert.deepEqual([ma.me.installed, ma.me.checked], [e.mInstalled, e.mChecked]);
  assert.equal(m.assets.me_installed, e.mInstalled); assert.equal(m.assets.nessus_installed, null);
  for (const l of m.agent_locations) { assert.equal(l.nessus, null); assert.equal(l.me.installed, e.agentLoc[l.location].m); }
  // and nothing of a closed agent leaks through any other field of the answer
  for (const [tok, closed] of [[S.onlyn, 'me_installed'], [S.onlym, 'nessus_installed']]) {
    const d = ok(await inv(tok), 200); assert.equal(d.assets[closed], null, `${closed} is closed for this user`);
  }
});

test('inventory: discovery health, alerts and the weighted score follow the platforms a user may open', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const full = ok(await inv(S.admin), 200); const lim = ok(await inv(S.lim), 200); const nod = ok(await inv(S.nodisc), 200);
  // all three platforms: vc1, vc2, pve and hv are on; vc2 failed; the switched-off vc3 counts for nothing
  assert.deepEqual([full.headline.discovery.enabled, full.headline.discovery.healthy, full.headline.discovery.percent], [4, 3, 75]);
  assert.deepEqual(full.alerts.map((a) => [a.platform, a.server, a.auth]), [['vmware', `ov-vc2-${run}`, true]]);
  assert.ok(full.alerts[0].error.length <= 300);
  assert.deepEqual([lim.headline.discovery.enabled, lim.headline.discovery.healthy, lim.headline.discovery.percent], [2, 1, 50]);
  assert.deepEqual(lim.discovery_platforms, ['vmware']);
  // no discovery page: no discovery part and no alert
  assert.equal(nod.headline.discovery.percent, null); assert.deepEqual(nod.alerts, []); assert.deepEqual(nod.discovery_platforms, []);
  // the score: 40 / 40 / 20, a missing part left out
  const score = (h) => { const parts = [['patching', h.patching.percent, 40], ['agents', h.agents.percent, 40], ['discovery', h.discovery.percent, 20]].filter((p) => p[1] !== null); return Math.round(parts.reduce((s, p) => s + p[1] * p[2], 0) / parts.reduce((s, p) => s + p[2], 0)); };
  for (const d of [full, lim, nod]) assert.equal(d.headline.health.score, score(d.headline));
  assert.deepEqual(nod.headline.health.parts.map((p) => p.key), ['patching', 'agents']);
  assert.deepEqual(full.headline.health.parts.map((p) => p.weight), [40, 40, 20]);
});

test('inventory: recent activity only for a user who may open the audit log', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const a = ok(await inv(S.admin), 200); const v = ok(await inv(S.viewer), 200);
  assert.ok(Array.isArray(a.recent_activity) && a.recent_activity.length > 0 && a.recent_activity.length <= 8);
  assert.deepEqual(Object.keys(a.recent_activity[0]).sort(), ['action', 'created_at', 'entity', 'entity_id', 'id', 'user_email']);
  assert.equal(v.recent_activity, null);
});

test('infrastructure: power states, hosts, operating systems and templates for each platform', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const d = ok(await infra(S.admin), 200);
  assert.deepEqual(Object.keys(d.platforms).sort(), ['hyperv', 'proxmox', 'vmware']);
  const stateOf = (list, on, off, saved) => { const total = list.length; const o = list.filter(on).length; const f = list.filter(off).length; const s = saved ? list.filter(saved).length : 0; return { total, on: o, off: f, saved: s, paused: total - o - f - s }; };
  const vm = [...VC1, ...VC2]; const v = d.platforms.vmware;
  assert.deepEqual({ total: v.total, on: v.on, off: v.off, saved: v.saved, paused: v.paused }, stateOf(vm, (x) => x.state === 'POWERED_ON', (x) => x.state === 'POWERED_OFF'));
  assert.deepEqual([v.total, v.on, v.off, v.paused], [13, 9, 3, 1]);
  const hostExp = {}; for (const x of vm) { hostExp[x.host] = hostExp[x.host] || []; hostExp[x.host].push(x); }
  assert.deepEqual(Object.fromEntries(v.by_host.map((h) => [h.name, [h.total, h.on, h.off, h.paused]])),
    Object.fromEntries(Object.entries(hostExp).map(([k, l]) => { const s = stateOf(l, (x) => x.state === 'POWERED_ON', (x) => x.state === 'POWERED_OFF'); return [k, [s.total, s.on, s.off, s.paused]]; })));
  assert.deepEqual(asObj(v.by_os, 'name', 'n'), mapObj(count(vm, (x) => nm(x.os).replace('Not set', 'Unknown'))));
  assert.deepEqual([v.servers.total, v.servers.enabled, v.servers.with_errors], [3, 2, 1]);
  const px = PVE.filter((x) => !x.template); const p = d.platforms.proxmox;
  assert.deepEqual({ total: p.total, on: p.on, off: p.off, paused: p.paused }, { total: px.length, ...(() => { const s = stateOf(px, (x) => x.status === 'running', (x) => x.status === 'stopped'); return { on: s.on, off: s.off, paused: s.paused }; })() });
  assert.deepEqual([p.total, p.qemu, p.lxc], [8, 5, 3], 'the template is not a VM');
  assert.deepEqual(Object.fromEntries(p.by_host.map((h) => [h.name, [h.total, h.qemu, h.lxc]])), { 'pve-a': [4, 4, 0], 'pve-b': [4, 1, 3] });
  const hv = d.platforms.hyperv; const hs = stateOf(HV, (x) => x.state === 'Running', (x) => x.state === 'Off', (x) => x.state === 'Saved');
  assert.deepEqual({ total: hv.total, on: hv.on, off: hv.off, saved: hv.saved, paused: hv.paused }, hs);
  assert.deepEqual([hv.total, hv.on, hv.off, hv.saved, hv.paused], [8, 4, 2, 1, 1]);
  assert.deepEqual(hv.by_host.map((h) => [h.name, h.total]), [[`ov-hv-${run}`, 8]]);
  // every list adds up to its platform's total
  for (const x of [v, p, hv]) {
    assert.equal(x.by_host.reduce((s, h) => s + h.total, 0), x.total);
    assert.equal(x.by_os.reduce((s, o) => s + o.n, 0) + x.by_os_other, x.total, 'the OS list and the rest add up to the total');
    assert.equal(x.by_os_other, 0, 'few operating systems: nothing is left out of the list');
  }
});

test('infrastructure: "new" VMs are those first seen in the last 7 days, after the first discovery of their server', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const d = ok(await infra(S.admin), 200);
  assert.equal(d.new_vm_days, 7);
  // newest first: the container 2 h old, the VMware VMs 1 and 2 days old, the QEMU VM 3 days old, the Hyper-V VM 5 days old
  assert.deepEqual(d.new_vms.map((x) => x.name), ['px-c2', 'vm-a5', 'vm-a9', 'px-q4', 'hv-0']);
  assert.deepEqual(d.new_vms.map((x) => x.platform), ['proxmox', 'vmware', 'vmware', 'proxmox', 'hyperv']);
  for (let i = 1; i < d.new_vms.length; i++) assert.ok(new Date(d.new_vms[i - 1].first_seen) >= new Date(d.new_vms[i].first_seen));
  const names = d.new_vms.map((x) => x.name);
  for (const never of ['vm-b0', 'vm-b1', 'vm-b2']) assert.ok(!names.includes(never), `${never}: its server was first discovered yesterday, so none of its VMs is new`);
  assert.ok(!names.includes('px-template'), 'a template is not a VM');
  assert.ok(!names.includes('vm-a8'), 'first seen 10 days ago: older than a week');
  for (const x of d.new_vms) assert.deepEqual(Object.keys(x).sort(), ['first_seen', 'host', 'id', 'ip', 'label', 'name', 'os', 'platform', 'server']);
  // every row carries its id: the page keys its rows by platform + id (the same-name case is tested below)
  assert.ok(d.new_vms.every((x) => x.id !== null && x.id !== undefined && String(x.id) !== ''));
});

test('infrastructure: two VMs with the same name found in one discovery run come back as two rows with different ids', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const sid = (await Q("INSERT INTO vmware_servers (name, host, username, password_encrypted, enabled, last_discovery_at) VALUES ($1,'twin.example.com','u',$2,TRUE,now()) RETURNING id", [`ov-twin-${run}`, `enc:${SENT}`]))[0].id;
  try {
    await Q("INSERT INTO vmware_vms (server_id, moid, name, power_state, guest_os, host_name, first_seen) VALUES ($1,'tw-0','twin-old','POWERED_ON','Ubuntu','esx-twin', now() - interval '30 days')", [sid]);
    await Q("INSERT INTO vmware_vms (server_id, moid, name, power_state, guest_os, host_name, first_seen) VALUES ($1,'tw-1','twin-same','POWERED_ON','Ubuntu','esx-twin', now() - interval '5 minutes'), ($1,'tw-2','twin-same','POWERED_ON','Ubuntu','esx-twin', now() - interval '6 minutes')", [sid]);
    const rows = ok(await infra(S.admin), 200).new_vms.filter((x) => x.name === 'twin-same');
    assert.equal(rows.length, 2, 'both VMs are listed');
    assert.equal(new Set(rows.map((x) => `${x.platform}-${x.id}`)).size, 2, '(platform, id) tells them apart');
  } finally {
    await Q('DELETE FROM vmware_vms WHERE server_id = $1', [sid]); await Q('DELETE FROM vmware_servers WHERE id = $1', [sid]);
  }
});

test('infrastructure: only the platforms a user may open, and never a credential', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const lim = await infra(S.lim); const d = ok(lim, 200);
  assert.deepEqual(Object.keys(d.platforms), ['vmware']);
  assert.ok(d.new_vms.every((x) => x.platform === 'vmware'));
  for (const leak of ['px-q', 'px-c', 'hv-0', 'pve-a', `ov-pve-${run}`, `ov-hv-${run}`]) assert.ok(!lim.text.includes(leak), `must not mention ${leak}`);
  const none = ok(await infra(S.bare), 200);
  assert.deepEqual(none.platforms, {}); assert.deepEqual(none.new_vms, []);
  // nothing planted as a credential turns up in any answer, for any user
  for (const tok of [S.su, S.admin, S.viewer, S.lim, S.nodisc]) for (const ep of [inv, infra]) {
    const r = await ep(tok);
    assert.ok(!r.text.includes(SENT), 'a planted credential must never be in an answer');
    assert.ok(!/password_encrypted|token_secret|"secrets"|"data"/.test(r.text), 'no credential or raw column in an answer');
  }
});

test('the guard test knows the page: it is registered and not a report source', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const { PAGES, VIEWER_PAGES } = require('../src/config/pages');
  assert.ok(PAGES.includes('overview')); assert.ok(VIEWER_PAGES.includes('overview'));
  const { NOT_REPORTABLE } = require('../src/services/reportBuilder/registry');
  assert.ok(NOT_REPORTABLE.overview, 'the Overview is listed as not reportable, with its reason');
});

// ------------------------------------------------------------------------------------------------ larger data, each test removes what it planted
test('inventory: the patching target is met from the exact share, as the Weekly Report says (not from the rounded percentage)', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  // 1,979 of 2,200 records patched is 89.95 %: the page shows 90 %, which is still below a target of 90
  const slug = `ovd-${run}`; const key = `page:${slug}`;
  const page = ok(await api('POST', '/pages', { token: S.admin, body: { slug, title: `OV Delta ${run}`, kind: 'records', config: S.cfg() } }), 201, 'page D');
  try {
    await Q(`INSERT INTO inventory_records (page_id, vm_name, ip_address, server_status, os_type, last_patched_at)
             SELECT $1, 'ovd-' || g, '10.99.' || (g / 250) || '.' || (g % 250 + 1), 'Active', 'Ubuntu 22.04', CASE WHEN g <= 1979 THEN current_date - 5 ELSE NULL END FROM generate_series(1, 2200) g`, [page.id]);
    const roleName = `ov_delta_${run}`; const email = `ovdelta-${run}@example.com`;
    ok(await api('POST', '/roles', { token: S.admin, body: { name: roleName, pages: ['overview', 'weekly-report', key], can_write: false } }), 201, 'role delta');
    ok(await api('POST', '/users', { token: S.su, body: { email, password: PW, role: roleName } }), 201, 'user delta');
    const tok = (await api('POST', '/auth/login', { body: { email, password: PW } })).json.token;
    const d = ok(await inv(tok), 200); const w = ok(await api('GET', '/reports/weekly', { token: tok }), 200);
    assert.deepEqual([d.headline.patching.scope, d.headline.patching.patched], [2200, 1979]);
    assert.equal(d.headline.patching.percent, 90, 'rounded to one decimal it reads 90');
    assert.equal(d.headline.patching.meets_target, false, 'but 89.95 is below the target of 90');
    assert.equal(w.totals.meets_target, false, 'the Weekly Report says the same');
    assert.equal(d.headline.patching.meets_target, w.totals.meets_target);
  } finally {
    await Q('DELETE FROM inventory_records WHERE page_id = $1', [page.id]); await Q('DELETE FROM inventory_pages WHERE id = $1', [page.id]);
  }
});

test('infrastructure: thousands of VMs added this week do not slow the "new VMs" list down, and the fresh ones are still found', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const name = `ov-bulk-${run}`;
  const sid = (await Q("INSERT INTO vmware_servers (name, host, username, password_encrypted, enabled, last_discovery_at) VALUES ($1,'bulk.example.com','u',$2,TRUE,now()) RETURNING id", [name, `enc:${SENT}`]))[0].id;
  try {
    // every VM is a candidate (seen 3 days ago, within the week) but all within an hour of the first one: the first discovery of a server is not "new"
    await Q(`INSERT INTO vmware_vms (server_id, moid, name, power_state, guest_os, host_name, first_seen)
             SELECT $1, 'bulk-' || g, 'bulk' || g, 'POWERED_ON', 'Ubuntu', 'esx-bulk', now() - interval '3 days' - make_interval(secs => g % 3000) FROM generate_series(1, 8000) g`, [sid]);
    await Q(`INSERT INTO vmware_vms (server_id, moid, name, power_state, guest_os, host_name, first_seen)
             SELECT $1, 'fresh-' || g, 'fresh' || g, 'POWERED_ON', 'Ubuntu', 'esx-bulk', now() - make_interval(mins => g) FROM generate_series(1, 5) g`, [sid]);
    const t0 = Date.now(); const d = ok(await infra(S.admin), 200); const ms = Date.now() - t0;
    assert.ok(ms < 3000, `the Infrastructure answer took ${ms} ms with 8,005 new-looking VMs on one server (the per-VM lookup of the server's first VM made it grow with the square of the VM count)`);
    const mine = d.new_vms.filter((x) => x.server === name).map((x) => x.name).sort();
    assert.deepEqual(mine, ['fresh1', 'fresh2', 'fresh3', 'fresh4', 'fresh5']);
    assert.equal(d.platforms.vmware.total, 13 + 8005);
  } finally {
    await Q('DELETE FROM vmware_vms WHERE server_id = $1', [sid]); await Q('DELETE FROM vmware_servers WHERE id = $1', [sid]);
  }
});

test('infrastructure: more than 30 operating systems: the list and "the rest" always add up to the VM total', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const before = ok(await infra(S.admin), 200).platforms.vmware; const baseline = before.by_os.length;
  const sid = (await Q("INSERT INTO vmware_servers (name, host, username, password_encrypted, enabled, last_discovery_at) VALUES ($1,'os.example.com','u',$2,TRUE,now()) RETURNING id", [`ov-os-${run}`, `enc:${SENT}`]))[0].id;
  try {
    await Q(`INSERT INTO vmware_vms (server_id, moid, name, power_state, guest_os, host_name, first_seen)
             SELECT $1, 'os-' || g, 'osvm' || g, 'POWERED_ON', 'OS Flavour ' || lpad(g::text, 2, '0'), 'esx-os', now() - interval '30 days' FROM generate_series(1, 35) g`, [sid]);
    const v = ok(await infra(S.admin), 200).platforms.vmware;
    assert.equal(v.total, before.total + 35);
    assert.equal(v.by_os.length, 30, 'the list is the 30 largest');
    assert.equal(v.by_os_other, baseline + 35 - 30, 'the VMs of the operating systems beyond the 30 are counted, one each here');
    assert.equal(v.by_os.reduce((s, o) => s + o.n, 0) + v.by_os_other, v.total);
  } finally {
    await Q('DELETE FROM vmware_vms WHERE server_id = $1', [sid]); await Q('DELETE FROM vmware_servers WHERE id = $1', [sid]);
  }
});

test('inventory: only a rejected login is a "credential error"; a server or network failure is not', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const mk = async (suffix, error) => (await Q("INSERT INTO vmware_servers (name, host, username, password_encrypted, enabled, last_error, last_discovery_at) VALUES ($1,$2,'u',$3,TRUE,$4,now()) RETURNING id", [`ov-err-${suffix}-${run}`, `${suffix}.example.com`, `enc:${SENT}`, error]))[0].id;
  const ids = [await mk('proxy', 'login -> HTTP 502'), await mk('denied', 'Proxmox rejected the login (HTTP 401)'), await mk('down', 'connect ECONNREFUSED 10.0.0.1:8006')];
  try {
    const alerts = ok(await inv(S.admin), 200).alerts; const by = (s) => alerts.find((a) => a.server === `ov-err-${s}-${run}`);
    assert.equal(by('proxy').auth, false, 'a proxy answering 502 to the login is not a wrong password');
    assert.equal(by('denied').auth, true);
    assert.equal(by('down').auth, false);
  } finally {
    await Q('DELETE FROM vmware_servers WHERE id = ANY($1::int[])', [ids]);
  }
});
