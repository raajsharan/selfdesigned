// End-to-end tests of Weekly Report > Weekly Status Report / Update Weekly Status (/api/reports/weekly-status/...) against a running server, plus the weekly scheduler called
// in-process with an injected clock.
//   BASE_URL=http://localhost:4000 TEST_EMAIL=... TEST_PASSWORD=... TEST_DB_NAME=inv_wstatus_test npm run test:weekly-status
// Use a THROW-AWAY database: the tests create pages, roles, users, records, a migration project, snapshots and sections. Start the server on it (DB_NAME=inv_wstatus_test, plus
// JWT_SECRET, ENCRYPTION_KEY, SUPERADMIN_EMAIL, SUPERADMIN_PASSWORD, NODE_ENV=development and, for the number of sign-ins, RATE_LIMIT_LOGIN=1000) and give the same name as TEST_DB_NAME.
// All four variables are needed, otherwise every test is skipped. The database name must start with "inv_" or "test". DB_HOST, DB_PORT, DB_USER and DB_PASSWORD are read from the
// environment, or from backend/.env (never the database name). The tests that call the scheduler run in this process and use the same database.
// The server shares the raw figures of the live report for 10 seconds (WEEKLY_STATUS_CACHE_MS, 0 = off); this suite plants its data before the first read, so either way works.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const net = require('net');

const BASE = process.env.BASE_URL || '';   // never defaulted: the tests write into the server they are given
const SUPER = { email: process.env.TEST_EMAIL, password: process.env.TEST_PASSWORD };
const DBN = process.env.TEST_DB_NAME || '';
if (DBN && !/^(inv_|test)[a-z0-9_]*$/.test(DBN)) throw new Error(`TEST_DB_NAME "${DBN}" does not look like a throw-away database (it must start with inv_ or test)`);
const SKIP = BASE && SUPER.email && SUPER.password && DBN ? false : 'needs BASE_URL, TEST_EMAIL, TEST_PASSWORD and TEST_DB_NAME (a throw-away database the server runs on)';
const run = Date.now().toString(36);
const PW = 'Passw0rdOK';
const SENT = `WSSENT${run}`;   // planted in section titles, section texts and "secrets": it must not turn up in the audit log or in a snapshot where it does not belong

async function api(method, p, { token, body, raw } = {}) {
  const r = await fetch(BASE + '/api' + p, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined || raw !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: raw !== undefined ? raw : (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, json, text };
}
const WS = (token, method, ep, body) => api(method, `/reports/weekly-status${ep}`, { token, body });
const ok = (r, status, what) => { assert.equal(r.status, status, `${what || 'call'} -> ${r.status} ${r.text.slice(0, 400)}`); return r.json; };

const S = {};   // shared state of the ordered tests
let pg = null; let svc = null;
test.after(async () => { if (pg) await pg.end().catch(() => {}); try { require('../src/config/db').pool.end().catch(() => {}); } catch { /* never loaded */ } });
const Q = async (sql, params) => (await pg.query(sql, params)).rows;
const ready = (t) => { if (!S.su) { t.skip('the setup did not run'); return false; } return true; };
const pad = (n) => String(n).padStart(2, '0');
const localDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const at = (y, m, d, h = 0, min = 0) => new Date(y, m - 1, d, h, min, 0, 0);
/** The nth (0-based) date in 2031 or later that falls on weekday `day`, at hour:min local time (far from today, so the real clock never meets it). */
const slotOn = (day, n, hour, min = 0) => { const d = at(2031, 1, 1, hour, min); d.setDate(d.getDate() + ((day - d.getDay() + 7) % 7) + 7 * n); return d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lt = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// ------------------------------------------------------------------------------------------------ the data planted (and the expectations, worked out independently of the server)
const OS = [['Windows Server 2019', true], ['Ubuntu 22.04', true], ['VMware ESXi', false], ['Proxmox VE', false], ['Windows Server 2022', true], ['RHEL 9', true], ['Virtual Appliance', false], ['VMware Photon OS', true]];
const ST_A = ['Active', 'Active', 'Inactive', 'Active', 'NA', 'Not in Scope', 'Under Maintenance', 'Active'];
const ST_B = ['Active', 'Active', 'Inactive', 'NA', 'Active'];
const ST_C = ['Active', 'Active', 'Inactive', 'NA', 'Active', 'Not in Scope'];
const EXCLUDED = ['NA', 'Not in Scope'];
const NESSUS = (i) => [{ installed: true }, { installed: false }, { installed: true, error: 'ssh failed' }, null, { installed: true }, { installed: false, error: 'timeout' }][i % 6];
const ME = (i) => [{ installed: true, checked: true }, { installed: false, checked: true }, { installed: true, checked: true, error: 'unreachable' }, null, { installed: true, checked: false }][i % 5];
const mkA = (i) => ({ page: 'A', n: i, name: `wsa-${i}`, status: ST_A[i % 8], os: OS[(i * 7 + (i >> 3) * 3 + 2) % 8], loc: ['Hyderabad', 'Boston', '', 'Alpha-Only'][i % 4], dept: ['IT', 'Ops', null][i % 3],
  ptype: ['Automated', 'Manual', '', 'Vendor Managed'][(i * 3 + (i >> 2)) % 4], decom: i % 11 === 10, deleted: i % 13 === 12 && i % 11 !== 10, pw: i % 3 !== 0, host: i % 4 === 1 ? '' : i % 8 === 5 ? '   ' : `esx-${i}`, nessus: NESSUS(i), me: ME(i), mac: i === 20 ? 'AA:BB:CC:00:0A:14' : null });
const mkB = (j) => ({ page: 'B', n: j, name: `wsb-${j}`, status: ST_B[j % 5], os: OS[(j * 5 + 2) % 8], loc: ['Boston', 'Hyderabad', 'Bravo-Only'][j % 3], dept: ['IT', 'Security'][j % 2],
  ptype: ['Automated', 'Manual', 'Automated'][j % 3], decom: j % 9 === 8, deleted: j % 10 === 9 && j % 9 !== 8, pw: j % 2 === 0, host: null, nessus: NESSUS(j + 1), me: ME(j + 2), mac: j === 0 ? 'AA:BB:CC:00:00:01' : null });
const mkC = (k) => ({ page: 'C', n: k, name: `wsc-${k}`, status: ST_C[k], os: OS[0], loc: k % 2 ? 'Charlie-Only' : 'Hyderabad', dept: 'IT', ptype: 'Manual', decom: k === 4 && false, deleted: false, pw: false, host: null, nessus: NESSUS(k), me: ME(k), mac: null });
const RECS = [...Array.from({ length: 48 }, (_, i) => mkA(i)), ...Array.from({ length: 30 }, (_, j) => mkB(j)), ...Array.from({ length: 6 }, (_, k) => mkC(k))];
const ipOf = (r) => `10.${{ A: 71, B: 72, C: 73 }[r.page]}.${r.n >> 8}.${(r.n & 255) + 1}`;
const inScope = (r) => !r.deleted && !r.decom && !EXCLUDED.includes(r.status);
/** An agent applies: the OS says so, and the page is not an "appliances" page (page C is called "... Appliances"). */
const applicable = (r) => r.page !== 'C' && r.os[1];
const meState = (r) => { const m = r.me; if (!m) return 'not_checked'; if (m.error) return 'failed'; if (m.installed) return 'installed'; return 'not_installed'; };   // agent-checks only (no Endpoint Central here)
const managed = (r) => meState(r) === 'installed';
const blank = (v) => (v === null || v === undefined || String(v).trim() === '' ? 'Unspecified' : String(v).trim());

/** The figures the report must show for the pages `keys` (['A','B'...]), from the planted data alone. */
function expectFor(keys) {
  const recs = RECS.filter((r) => keys.includes(r.page) && inScope(r));
  const e = { scope: recs.length, active: recs.filter((r) => r.status === 'Active').length, decommissioned: RECS.filter((r) => keys.includes(r.page) && !r.deleted && r.decom).length };
  const loc = new Map(); for (const r of recs) loc.set(blank(r.loc), (loc.get(blank(r.loc)) || 0) + 1);
  e.by_location = [...loc].sort((a, b) => b[1] - a[1] || lt(a[0], b[0])).map(([name, count]) => ({ name, count }));
  e.no_password = recs.filter((r) => ['A', 'B'].includes(r.page) && !r.pw).length;
  e.has_password_pages = keys.some((k) => ['A', 'B'].includes(k)); e.has_host_page = keys.includes('A');
  e.missing_host = recs.filter((r) => r.page === 'A' && r.status === 'Active' && String(r.host).trim() === '').length;
  const app = recs.filter(applicable);
  e.nessus = { applicable: app.length, installed: app.filter((r) => r.nessus && r.nessus.installed && !r.nessus.error).length, not_applicable: recs.length - app.length, powered_off: app.filter((r) => r.status === 'Inactive').length };
  e.nessusBy = Object.fromEntries(keys.map((k) => { const a = app.filter((r) => r.page === k); return [k, { applicable: a.length, powered_off: a.filter((r) => r.status === 'Inactive').length, not_applicable: recs.filter((r) => r.page === k).length - a.length, total: recs.filter((r) => r.page === k).length }]; }));
  e.patching = { applicable: app.length, managed: app.filter(managed).length, waiting: app.filter((r) => meState(r) === 'not_checked').length };
  const table = (get) => {
    const rows = new Map(); const cols = new Map();
    for (const r of app) { const n = blank(get(r)); const t = blank(r.ptype); rows.set(n, rows.get(n) || new Map()); rows.get(n).set(t, (rows.get(n).get(t) || 0) + 1); cols.set(t, (cols.get(t) || 0) + 1); }
    const columns = [...cols].sort((a, b) => b[1] - a[1] || lt(a[0], b[0])).map(([t]) => t);
    const list = [...rows].map(([name, m]) => ({ name, counts: Object.fromEntries(columns.map((c) => [c, m.get(c) || 0])), total: [...m.values()].reduce((s, n) => s + n, 0) })).sort((a, b) => b.total - a.total || lt(a.name, b.name));
    return { columns, rows: list, totals: { ...Object.fromEntries(columns.map((c) => [c, cols.get(c)])), total: app.length } };
  };
  e.patching.by_location = table((r) => r.loc); e.patching.by_department = table((r) => r.dept);
  const bt = new Map(); for (const r of app) { const t = blank(r.ptype); const v = bt.get(t) || { yes: 0, no: 0 }; if (managed(r)) v.yes++; else v.no++; bt.set(t, v); }
  e.patching.by_type = [...bt].map(([type, v]) => ({ type, no: v.no, yes: v.yes, total: v.yes + v.no })).sort((a, b) => b.total - a.total || lt(a.type, b.type));
  return e;
}
const pct = (n, d) => (d > 0 ? Math.round((n / d) * 10000) / 100 : null);
const NAME_CONFLICTS = { A: 2, B: 1, C: 0 };

// the migration project planted: hosts (three steps each) and VMs per tab
const MIG_HOSTS = [['Completed', 'Completed', 'Completed'], ['Completed', 'Completed', 'Completed'], ['Completed', 'In Progress', 'Not Started'], ['In Progress', 'Not Started', 'Not Started'], ['Not Started', 'Not Started', 'Not Started'], ['Completed', 'Blocked', 'Not Started'], ['Not Started', 'Not Started', 'Not Started']];
const MIG_VMS = { bomgar: ['Migrated', 'Migrated', 'Migrated', 'Migrated', 'In Progress', 'In Progress', 'Blocked', 'Pending', 'Pending', 'Pending'], security: ['Migrated', 'Migrated', 'Pending'], orphan: ['Pending', 'Migrated'] };

const aConfig = () => ({
  fields: [
    { key: 'vm_name', label: 'Machine Name', type: 'text', role: 'name' }, { key: 'oshost', label: 'OS Hostname', type: 'text', role: 'hostname' },
    { key: 'ip', label: 'IP Address', type: 'ip', role: 'ip' }, { key: 'status', label: 'Status', type: 'text', role: 'status' },
    { key: 'location', label: 'Location', type: 'text', role: 'location' }, { key: 'department', label: 'Department', type: 'text', role: 'department' },
    { key: 'os', label: 'OS Type', type: 'text', role: 'os' }, { key: 'patch', label: 'Patching Type', type: 'text', role: 'patching_type' },
    { key: 'root_pw', label: 'Root Password', type: 'password' }, { key: 'hosted_on', label: 'Hosted On', type: 'text' },
  ],
  form: { sections: [{ id: 's1', title: 'All', columns: 2, items: ['vm_name', 'oshost', 'ip', 'status', 'location', 'department', 'os', 'patch', 'root_pw', 'hosted_on'].map((key) => ({ key })) }] },
  table: { columns: [{ key: 'vm_name' }, { key: 'ip' }], filters: [], pageSize: 25, sort: { key: 'vm_name', order: 'asc' } },
});
const bConfig = () => ({
  fields: [
    { key: 'device', label: 'Device', type: 'text', role: 'name' }, { key: 'address', label: 'Address', type: 'ip', role: 'ip' }, { key: 'state', label: 'State', type: 'text', role: 'status' },
    { key: 'site', label: 'Site', type: 'text', role: 'location' }, { key: 'dept', label: 'Dept', type: 'text', role: 'department' }, { key: 'os_t', label: 'OS', type: 'text', role: 'os' },
    { key: 'ptype', label: 'Patching', type: 'text', role: 'patching_type' }, { key: 'ssh_password', label: 'SSH Password', type: 'password' },
  ],
  form: { sections: [{ id: 's1', title: 'All', columns: 1, items: ['device', 'address', 'state', 'site', 'dept', 'os_t', 'ptype', 'ssh_password'].map((key) => ({ key })) }] },
  table: { columns: [{ key: 'device' }], filters: [], pageSize: 25, sort: { key: 'device', order: 'asc' } },
});
const cConfig = () => ({
  fields: [{ key: 'asset', label: 'Asset', type: 'text', role: 'name' }, { key: 'state', label: 'State', type: 'text', role: 'status' }, { key: 'site', label: 'Site', type: 'text', role: 'location' }],
  form: { sections: [{ id: 's1', title: 'All', columns: 1, items: ['asset', 'state', 'site'].map((key) => ({ key })) }] },
  table: { columns: [{ key: 'asset' }], filters: [], pageSize: 25, sort: { key: 'asset', order: 'asc' } },
});

/** The report of `token` for the three planted pages only (so a database that holds other pages does not matter). */
const reportOf = async (token, keys = ['A', 'B', 'C'], extra = '') => ok(await WS(token, 'GET', `/?pages=${keys.map((k) => S.slug[k]).join(',')}${extra}`), 200, 'report');
const sec = (rep, key) => rep.sections.find((s) => s.key === key);
const kpiOf = (rep, key) => rep.kpis.find((k) => k.key === key);
const dataOf = (rep, key) => sec(rep, key).data;

// ------------------------------------------------------------------------------------------------ setup
test('setup: users, roles, three designed pages, records, agent states, discovery VMs and a migration project', { skip: SKIP }, async () => {
  // this process talks to the throw-away database too (the scheduler tests)
  const env = { ...process.env };
  if (!env.DB_PASSWORD) { try { const f = path.join(__dirname, '..', '.env'); const cfg = require('dotenv').parse(fs.readFileSync(f)); for (const k of ['DB_HOST', 'DB_PORT', 'DB_USER', 'DB_PASSWORD']) if (env[k] === undefined && cfg[k] !== undefined) env[k] = cfg[k]; } catch { /* no .env: the defaults */ } }
  for (const k of ['DB_HOST', 'DB_PORT', 'DB_USER', 'DB_PASSWORD']) if (env[k] !== undefined) process.env[k] = env[k];
  process.env.DB_NAME = DBN; delete process.env.DATABASE_URL;
  const { Client } = require('pg');
  pg = new Client({ host: env.DB_HOST || 'localhost', port: parseInt(env.DB_PORT, 10) || 5432, user: env.DB_USER || 'postgres', password: env.DB_PASSWORD || '', database: DBN });
  await pg.connect();
  assert.equal((await Q('SELECT current_database() AS d'))[0].d, DBN);

  const l = await api('POST', '/auth/login', { body: SUPER }); assert.equal(l.status, 200, 'sign in as the superadmin'); S.su = l.json.token;
  const mkUser = async (key, role, name) => {
    const email = `ws${key}-${run}@example.com`;
    ok(await api('POST', '/users', { token: S.su, body: { email, password: PW, role, ...(name ? { full_name: name } : {}) } }), 201, `user ${key}`);
    S[key] = (await api('POST', '/auth/login', { body: { email, password: PW } })).json.token;
  };
  S.slug = { A: `wsa-${run}`, B: `wsb-${run}`, C: `wsc-${run}` };
  S.title = { A: `WS Alpha Servers ${run}`, B: `WS Bravo Servers ${run}`, C: `WS Charlie Appliances ${run}` };
  S.key = Object.fromEntries(Object.entries(S.slug).map(([k, s]) => [k, `page:${s}`]));
  await mkUser('admin', 'admin', 'WS Admin'); await mkUser('viewer', 'viewer'); await mkUser('writer', 'asset_manager', 'WS Writer'); await mkUser('writer2', 'asset_manager', 'WS Writer Two');
  for (const k of ['A', 'B', 'C']) {
    const cfg = { A: aConfig, B: bConfig, C: cConfig }[k]();
    const p = ok(await api('POST', '/pages', { token: S.admin, body: { slug: S.slug[k], title: S.title[k], kind: 'records', config: cfg } }), 201, `page ${k}`);
    S[`pid${k}`] = p.id;
  }
  S.roleId = {};
  const role = async (name, pages, canWrite) => { S.roleId[name] = ok(await api('POST', '/roles', { token: S.admin, body: { name: `ws_${name}_${run}`, pages, can_write: canWrite } }), 201, `role ${name}`).id; };
  // none: no Weekly Report. lim: Weekly Report + page A, read only (no nessus-status / software-status / migration). noa: Weekly Report + pages B and C (not A).
  // nonessus: everything but nessus-status. full: all of it, read only.
  await role('none', ['dashboard', S.key.A, S.key.B, S.key.C], true);
  await role('lim', ['weekly-report', S.key.A], false);
  await role('noa', ['weekly-report', S.key.B, S.key.C, 'nessus-status', 'software-status', 'migration'], true);
  await role('nonessus', ['weekly-report', S.key.A, S.key.B, S.key.C, 'software-status', 'migration'], false);
  await role('full', ['weekly-report', S.key.A, S.key.B, S.key.C, 'nessus-status', 'software-status', 'migration'], false);
  for (const [k, r] of [['none', 'none'], ['lim', 'lim'], ['noa', 'noa'], ['nonessus', 'nonessus'], ['full', 'full']]) await mkUser(k, `ws_${r}_${run}`);

  // the records: straight into the table (every promoted column set, exactly what the app would store), then the agent states
  const pidOf = { A: S.pidA, B: S.pidB, C: S.pidC };
  for (const r of RECS) {
    const data = r.page === 'A' ? { vm_name: r.name, oshost: r.name, ip: ipOf(r), status: r.status, location: r.loc, department: r.dept, os: r.os[0], patch: r.ptype, hosted_on: r.host }
      : r.page === 'B' ? { device: r.name, address: ipOf(r), state: r.status, site: r.loc, dept: r.dept, os_t: r.os[0], ptype: r.ptype } : { asset: r.name, state: r.status, site: r.loc };
    const secrets = r.pw ? { [r.page === 'A' ? 'root_pw' : 'ssh_password']: `v1:${SENT}` } : {};
    const [row] = await Q(`INSERT INTO inventory_records (page_id, data, secrets, vm_name, hostname, ip_address, mac_address, server_status, os_type, department, location, patching_type, is_deleted, is_decommissioned)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
    [pidOf[r.page], JSON.stringify(data), JSON.stringify(secrets), r.name, r.page === 'A' ? r.name : null, ipOf(r), r.mac, r.status, r.os[0], r.dept, r.loc, r.ptype, r.deleted, r.decom]);
    r.id = row.id;
    const slug = S.slug[r.page];
    if (r.nessus) await Q('INSERT INTO nessus_status (source, asset_id, installed, version, last_checked_at, check_error) VALUES ($1,$2,$3,$4,now(),$5)', [slug, r.id, r.nessus.installed, '10.4', r.nessus.error || null]);
    if (r.me) await Q('INSERT INTO me_agent_status (source, asset_id, installed, last_checked_at, check_error) VALUES ($1,$2,$3,$4,$5)', [slug, r.id, r.me.installed, r.me.checked ? new Date() : null, r.me.error || null]);
  }
  // discovery: VMs matched to records by IP or MAC; only the OS host name that is neither the record's name nor its hostname is a conflict
  const byName = (n) => RECS.find((r) => r.name === n);
  const [vs] = await Q("INSERT INTO vmware_servers (name, host, username, password_encrypted) VALUES ($1,'vc.example.com','u','x') RETURNING id", [`ws-vc-${run}`]);
  const [ps] = await Q("INSERT INTO proxmox_servers (name, host, token_id, token_secret_encrypted) VALUES ($1,'pve.example.com','u@pam!t','x') RETURNING id", [`ws-pve-${run}`]);
  let moid = 0;
  const vm = (name, ip, macs, guest) => Q('INSERT INTO vmware_vms (server_id, moid, name, ip_address, mac_addresses, guest_hostname) VALUES ($1,$2,$3,$4,$5,$6)', [vs.id, `vm-${++moid}`, name, ip, macs, guest]);
  const px = (name, ip, guest, tpl = false) => Q('INSERT INTO proxmox_vms (server_id, vmid, type, name, ip_address, guest_hostname, is_template) VALUES ($1,$2,$3,$4,$5,$6,$7)', [ps.id, ++moid, 'qemu', name, ip, guest, tpl]);
  await vm('vm-x-0', ipOf(byName('wsa-0')), [], 'other-host');                       // A: conflict
  await vm('vm-x-1', ipOf(byName('wsa-1')), [], 'WSA-1.corp.local');                 // A: same short name: no conflict
  await vm('vm-x-2', ipOf(byName('wsa-2')), [], 'wsa-2-renamed');                    // A: conflict ...
  await px('px-x-2', ipOf(byName('wsa-2')), 'another-name');                         // ... the same record again: counted once
  await vm('vm-x-3', ipOf(byName('wsa-3')), [], 'localhost.localdomain');            // the default name says nothing: no conflict
  await vm('vm-x-4', ipOf(byName('wsa-4')), [], 'out-of-scope-host');                // A: status NA, out of scope: not counted
  await px('px-x-6', ipOf(byName('wsa-6')), 'template-host', true);                  // a template is not an endpoint
  await vm('vm-y-0', '10.250.0.1', ['aa-bb-cc-00-00-01'], 'bravo-os-name');          // B: matched by MAC: conflict
  await vm('vm-z', '10.250.9.9', [], 'nobody-has-this-name');                        // matches no record
  await vm('vm-w', ipOf(byName('wsa-5')), [], '');                                   // no OS host name known: no conflict
  for (const n of ['wsa-0', 'wsa-2', 'wsa-1', 'wsb-0']) assert.ok(inScope(byName(n)), `${n} is in scope`);
  // a migration project with hosts and VMs (and an inactive one that must stay out)
  const tabs = [{ key: 'hosts', label: 'ESXi Hosts', type: 'hosts', enabled: true }, { key: 'bomgar', label: 'Bomgar VMs', type: 'bomgar', enabled: true }, { key: 'security', label: 'Security VMs', type: 'security', enabled: true },
    { key: 'standalone', label: 'Standalone ESXi', type: 'standalone', enabled: true }, { key: 'off', label: 'Off tab', type: 'custom', enabled: false }];
  S.migName = `WS Migration ${run}`;
  const [mp] = await Q('INSERT INTO migration_projects (name, tabs, is_active) VALUES ($1,$2,TRUE) RETURNING id', [S.migName, JSON.stringify(tabs)]);
  const [mi] = await Q('INSERT INTO migration_projects (name, tabs, is_active) VALUES ($1,$2,FALSE) RETURNING id', [`WS Inactive ${run}`, JSON.stringify(tabs)]);
  for (const [i, h] of MIG_HOSTS.entries()) await Q('INSERT INTO migration_hosts (project_id, host_name, vms_vacate_status, proxmox_install_status, vm_migration_back_status) VALUES ($1,$2,$3,$4,$5)', [mp.id, `esx-${i}`, ...h]);
  for (const [tab, list] of Object.entries(MIG_VMS)) for (const [i, st] of list.entries()) await Q('INSERT INTO migration_vms (project_id, tab_key, vm_name, migration_status) VALUES ($1,$2,$3,$4)', [mp.id, tab, `${tab}-vm-${i}`, st]);
  await Q("INSERT INTO migration_hosts (project_id, host_name) VALUES ($1,'inactive-host')", [mi.id]);
  await Q("INSERT INTO migration_vms (project_id, tab_key, vm_name, migration_status) VALUES ($1,'bomgar','inactive-vm','Migrated')", [mi.id]);
  // the weekly save is off while the suite runs (the server's own scheduler looks 30 seconds after the start): the scheduler tests switch it on for their own weekdays
  ok(await WS(S.su, 'PUT', '/settings', { enabled: false, day: 3, hour: 17 }), 200, 'disable the schedule');
  for (const s of (await WS(S.su, 'GET', '/snapshots')).json.snapshots) ok(await WS(S.su, 'DELETE', `/snapshots/${s.id}`), 200, 'clear old snapshots');
  await Q("DELETE FROM app_settings WHERE key = 'weekly_status_deleted_slots'");   // the clear-out above deleted automatic snapshots: forget those dates
  S.today = new Date();
});

test('database tier: this process and the server use the throw-away database', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  svc = require('../src/services/weeklyStatus');
  const { rows } = await require('../src/config/db').query('SELECT current_database() AS d, (SELECT COUNT(*)::int FROM inventory_pages WHERE slug = $1) AS n', [S.slug.A]);
  assert.equal(rows[0].d, DBN); assert.equal(rows[0].n, 1, 'the server is not running on TEST_DB_NAME: refusing to go on');
});

// ------------------------------------------------------------------------------------------------ access
test('access: no token is 401, no Weekly Report page is 403 on every endpoint', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const calls = [['GET', '/'], ['GET', '/?snapshot=1'], ['GET', '/snapshots'], ['POST', '/snapshots', {}], ['DELETE', '/snapshots/1'], ['GET', '/sections'], ['POST', '/sections', { title: 'x', kind: 'manual' }],
    ['PUT', '/sections/order', { ids: [] }], ['PUT', '/sections/1', { title: 'x' }], ['DELETE', '/sections/1'], ['GET', '/settings'], ['PUT', '/settings', { day: 1 }]];
  for (const [m, ep, body] of calls) {
    assert.equal((await WS(S.none, m, ep, body)).status, 403, `${m} ${ep} without the page`);
    assert.equal((await WS(undefined, m, ep, body)).status, 401, `${m} ${ep} without a token`);
  }
});

test('access: a read-only user can read everything but every write is 403 (and changes nothing)', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const before = ok(await WS(S.su, 'GET', '/sections'), 200).sections;
  for (const tok of [S.viewer, S.lim, S.full]) {
    for (const ep of ['/', '/snapshots', '/sections', '/settings']) assert.equal((await WS(tok, 'GET', ep)).status, 200, `read ${ep}`);
    const id = before[0].id;
    for (const [m, ep, body] of [['POST', '/snapshots', {}], ['POST', '/sections', { title: 'x', kind: 'manual' }], ['PUT', '/sections/order', { ids: before.map((s) => s.id) }], ['PUT', `/sections/${id}`, { title: 'hacked' }],
      ['DELETE', `/sections/${id}`], ['PUT', '/settings', { enabled: true }], ['DELETE', '/snapshots/1']]) {
      const r = await WS(tok, m, ep, body); assert.equal(r.status, 403, `${m} ${ep}: ${r.text}`);
    }
  }
  assert.deepEqual(ok(await WS(S.su, 'GET', '/sections'), 200).sections, before, 'nothing changed');
  assert.equal(ok(await WS(S.su, 'GET', '/settings'), 200).enabled, false);
  // a writer who is not an administrator cannot delete a snapshot either
  assert.equal((await WS(S.writer, 'DELETE', '/snapshots/1')).status, 403);
});

// ------------------------------------------------------------------------------------------------ sections
test('sections: a new installation has the 15 default sections, the manual ones empty', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const j = ok(await WS(S.writer, 'GET', '/sections'), 200);
  assert.equal(j.sections.length, 15);
  assert.deepEqual(j.sections.map((s) => s.title), [
    'Assets Inventory (MSL + Ext)', 'Patch Management Solution / ManageEngine Deployment', 'Dell iDRAC and Open Manage', 'Server Identity Management', 'Nessus Agent Install',
    'Server Management / BAU Activities', 'ESXi Patching / Escape Vulnerability', 'Define Approved Server Creation Process SOP', 'Ticketing Data', 'Queries / Challenges',
    'PROJECT WORK: VMware/Broadcom to Proxmox Migration', 'Migration Project - Scope, Progress & Challenges', 'Vulnerability Mitigation', 'EOL Project Tracker', 'Licenses']);
  assert.deepEqual(j.sections.map((s) => (s.kind === 'auto' ? s.auto_type : 'manual')), ['assets', 'patching', 'manual', 'manual', 'nessus', 'manual', 'manual', 'manual', 'manual', 'manual', 'migration', 'manual', 'manual', 'manual', 'manual']);
  assert.deepEqual(j.sections.map((s) => s.sort_order), Array.from({ length: 15 }, (_, i) => i + 1));
  for (const s of j.sections) {
    assert.equal(s.content, '', `${s.title} starts empty`); assert.deepEqual(Object.keys(s).sort(), ['auto_type', 'content', 'id', 'key', 'kind', 'sort_order', 'title', 'updated_at', 'updated_by']);
    if (s.kind === 'manual') assert.equal(s.auto_type, null);
  }
  assert.equal(new Set(j.sections.map((s) => s.key)).size, 15);
  assert.deepEqual(j.auto_types.map((t2) => t2.type), ['assets', 'patching', 'nessus', 'migration']);
  for (const a of j.auto_types) { assert.ok(a.label && a.description); }
  const flag = await Q("SELECT value FROM app_settings WHERE key = 'seeded_weekly_status_sections'");
  assert.deepEqual(flag[0].value, { done: true }, 'the seed flag is set');
});

test('sections: add, rename, edit the text, delete', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const m = ok(await WS(S.writer, 'POST', '/sections', { title: `  Manual ${SENT}  `, kind: 'manual' }), 201);
  assert.equal(m.title, `Manual ${SENT}`, 'trimmed'); assert.equal(m.kind, 'manual'); assert.equal(m.auto_type, null); assert.equal(m.content, ''); assert.equal(m.sort_order, 16, 'appended last');
  assert.equal(m.updated_by, 'WS Writer'); assert.match(m.key, /^s[0-9a-f]{12}$/); S.manualId = m.id; S.manualKey = m.key;
  const auto = ok(await WS(S.writer, 'POST', '/sections', { title: 'Second nessus view', kind: 'auto', auto_type: 'nessus', content: 'Notes under the figures' }), 201);
  assert.deepEqual([auto.kind, auto.auto_type, auto.content, auto.sort_order], ['auto', 'nessus', 'Notes under the figures', 17]); S.autoId = auto.id;
  for (const type of ['assets', 'patching', 'migration']) { const a = ok(await WS(S.writer, 'POST', '/sections', { title: `extra ${type}`, kind: 'auto', auto_type: type }), 201); ok(await WS(S.writer, 'DELETE', `/sections/${a.id}`), 200); }
  // validation
  const bad = async (body, re) => { const r = await WS(S.writer, 'POST', '/sections', body); assert.equal(r.status, 400, JSON.stringify(body).slice(0, 80) + ' -> ' + r.text); if (re) assert.match(r.json.error, re); };
  await bad({ kind: 'manual' }, /title/i); await bad({ title: '', kind: 'manual' }, /empty/); await bad({ title: '   ', kind: 'manual' }, /empty/); await bad({ title: 5, kind: 'manual' }, /text/);
  await bad({ title: 'x' }, /kind/); await bad({ title: 'x', kind: 'weird' }, /kind/); await bad({ title: 'x', kind: 'auto' }, /auto_type/); await bad({ title: 'x', kind: 'auto', auto_type: 'bogus' }, /auto_type/);
  await bad({ title: 'x', kind: 'auto', auto_type: 7 }, /auto_type/); await bad({ title: 'x'.repeat(201), kind: 'manual' }, /200/); await bad({ title: 'x', kind: 'manual', content: 'c'.repeat(20001) }, /20000/);
  await bad({ title: 'x', kind: 'manual', content: 5 }, /text/); await bad({ title: 'a\u0000b', kind: 'manual' });
  assert.equal((await WS(S.writer, 'POST', '/sections', { raw: 1 })).status, 400);
  assert.equal((await api('POST', '/reports/weekly-status/sections', { token: S.writer, raw: '[1,2]' })).status, 400, 'an array is not a section');
  assert.equal((await api('POST', '/reports/weekly-status/sections', { token: S.writer, raw: '{bad json' })).status, 400);
  assert.equal(ok(await WS(S.writer, 'POST', '/sections', { title: 'x'.repeat(200), kind: 'manual', content: 'c'.repeat(20000) }), 201).title.length, 200, 'exactly at the limits is fine');
  const edge = (await WS(S.writer, 'GET', '/sections')).json.sections.pop(); ok(await WS(S.writer, 'DELETE', `/sections/${edge.id}`), 200);
  // rename and text
  const text = `## Heading ${SENT}\r\n- one\r\n- two **bold** https://example.com\r\n\r\n1. first\r\n2) second`;
  const r1 = ok(await WS(S.writer2, 'PUT', `/sections/${m.id}`, { title: 'Renamed', content: text }), 200);
  assert.equal(r1.title, 'Renamed'); assert.equal(r1.content, text.replace(/\r\n/g, '\n'), 'line endings are LF, the rest is kept as typed'); assert.equal(r1.updated_by, 'WS Writer Two'); assert.ok(new Date(r1.updated_at) > new Date(m.updated_at));
  assert.equal(ok(await WS(S.writer, 'PUT', `/sections/${m.id}`, { title: '  Only the title   changed ' }), 200).content, r1.content, 'the text is kept when only the title is sent');
  assert.equal(ok(await WS(S.writer, 'PUT', `/sections/${m.id}`, { content: '' }), 200).title, 'Only the title changed', 'a title is kept when only the text is sent; empty text clears it');
  const u = async (id, body, status, re) => { const r = await WS(S.writer, 'PUT', `/sections/${id}`, body); assert.equal(r.status, status, JSON.stringify(body).slice(0, 80) + ' -> ' + r.text); if (re) assert.match(r.json.error, re); return r; };
  await u(m.id, {}, 400, /title and/); await u(m.id, { title: '' }, 400, /empty/); await u(m.id, { title: 'x'.repeat(201) }, 400, /200/); await u(m.id, { content: 'c'.repeat(20001) }, 400, /20000/);
  await u(m.id, { content: null }, 400); await u(m.id, { title: 9 }, 400); await u(m.id, { expected_updated_at: 'yesterday-ish', title: 'x' }, 400, /expected_updated_at/); await u(m.id, { expected_updated_at: 5, title: 'x' }, 400);
  await u(99999999, { title: 'x' }, 404); await u('abc', { title: 'x' }, 404); await u('0', { title: 'x' }, 404); await u('-3', { title: 'x' }, 404); await u('2147483648', { title: 'x' }, 404); await u('1.5', { title: 'x' }, 404);
  assert.equal((await WS(S.writer, 'DELETE', '/sections/abc')).status, 404); assert.equal((await WS(S.writer, 'DELETE', '/sections/99999999')).status, 404);
  const last = ok(await WS(S.writer, 'GET', '/sections'), 200).sections.find((s) => s.id === m.id); assert.equal(last.content, ''); assert.equal(last.title, 'Only the title changed');
});

test('sections: two people editing the same section (expected_updated_at)', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const cur = (await WS(S.writer, 'GET', '/sections')).json.sections.find((s) => s.id === S.manualId);
  // both loaded `cur`; the first saves
  const first = ok(await WS(S.writer, 'PUT', `/sections/${S.manualId}`, { content: 'writer one', expected_updated_at: cur.updated_at }), 200);
  assert.equal(first.content, 'writer one'); assert.notEqual(first.updated_at, cur.updated_at);
  // the second still holds the old time stamp: 409 with the section as it is now, nothing changed
  const stale = await WS(S.writer2, 'PUT', `/sections/${S.manualId}`, { content: 'writer two', title: 'Two', expected_updated_at: cur.updated_at });
  assert.equal(stale.status, 409, stale.text); assert.ok(stale.json.error); assert.deepEqual(stale.json.current, first, 'the current section comes back');
  assert.equal(stale.json.current.content, 'writer one');
  assert.equal((await WS(S.writer, 'GET', '/sections')).json.sections.find((s) => s.id === S.manualId).title, 'Only the title changed', 'the stale save changed nothing');
  // after reloading, the save goes through
  assert.equal(ok(await WS(S.writer2, 'PUT', `/sections/${S.manualId}`, { content: 'writer two', expected_updated_at: first.updated_at }), 200).content, 'writer two');
  // without expected_updated_at the last save simply wins
  assert.equal(ok(await WS(S.writer, 'PUT', `/sections/${S.manualId}`, { content: 'last wins' }), 200).content, 'last wins');
  // an explicit null is "no check" as well
  assert.equal(ok(await WS(S.writer, 'PUT', `/sections/${S.manualId}`, { content: 'null check', expected_updated_at: null }), 200).content, 'null check');
  // two saves at the very same time with the same stamp: exactly one wins
  const base = (await WS(S.writer, 'GET', '/sections')).json.sections.find((s) => s.id === S.manualId);
  const race = await Promise.all(Array.from({ length: 6 }, (_, i) => WS(i % 2 ? S.writer : S.writer2, 'PUT', `/sections/${S.manualId}`, { content: `race ${i}`, expected_updated_at: base.updated_at })));
  assert.equal(race.filter((r) => r.status === 200).length, 1, race.map((r) => r.status).join(','));
  assert.equal(race.filter((r) => r.status === 409).length, 5);
  // a section that was deleted meanwhile is a 404, not a conflict
  const tmp = ok(await WS(S.writer, 'POST', '/sections', { title: 'temp', kind: 'manual' }), 201); ok(await WS(S.writer, 'DELETE', `/sections/${tmp.id}`), 200);
  assert.equal((await WS(S.writer, 'PUT', `/sections/${tmp.id}`, { title: 'gone', expected_updated_at: tmp.updated_at })).status, 404);
});

test('sections: ordering must be a permutation of all the ids', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const list = () => WS(S.writer, 'GET', '/sections').then((r) => r.json.sections);
  const before = await list(); const ids = before.map((s) => s.id);
  const reversed = [...ids].reverse();
  ok(await WS(S.writer, 'PUT', '/sections/order', { ids: reversed }), 200);
  const after = await list();
  assert.deepEqual(after.map((s) => s.id), reversed); assert.deepEqual(after.map((s) => s.sort_order), after.map((_, i) => i + 1));
  const rep = ok(await WS(S.su, 'GET', '/'), 200);
  assert.deepEqual(rep.sections.map((s) => s.id), reversed, 'the report follows'); assert.deepEqual(rep.sections.map((s) => s.number), rep.sections.map((_, i) => i + 1), 'numbered by position');
  const bad = async (body, re) => { const r = await WS(S.writer, 'PUT', '/sections/order', body); assert.equal(r.status, 400, JSON.stringify(body).slice(0, 100) + ' -> ' + r.text); if (re) assert.match(r.json.error, re); };
  await bad({ ids: reversed.slice(1) }, /every section/); await bad({ ids: [...reversed, 99999999] }, /every section/); await bad({ ids: [...reversed.slice(1), reversed[1]] }, /twice/);
  await bad({ ids: [...reversed.slice(0, -1), 99999999] }, /every section/); await bad({ ids: [] }, /every section/); await bad({ ids: 'x' }); await bad({}); await bad({ ids: reversed.map(String) }, /whole number/);
  await bad({ ids: [...reversed.slice(0, -1), 1.5] }); await bad({ ids: [...reversed.slice(0, -1), null] }); await bad({ ids: Array.from({ length: 61 }, (_, i) => i + 1) });
  assert.deepEqual((await list()).map((s) => s.id), reversed, 'a bad request changes nothing');
  ok(await WS(S.writer, 'PUT', '/sections/order', { ids }), 200);
  assert.deepEqual((await list()).map((s) => s.id), ids);
  // dropping one id from the list (somebody added a section after you loaded it) is refused, not silently reordered
  const extra = ok(await WS(S.writer, 'POST', '/sections', { title: 'late', kind: 'manual' }), 201);
  await bad({ ids }, /every section/);
  ok(await WS(S.writer, 'DELETE', `/sections/${extra.id}`), 200);
  ok(await WS(S.writer, 'PUT', '/sections/order', { ids }), 200);
});

test('sections: at most 60', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const have = (await WS(S.writer, 'GET', '/sections')).json.sections.length; const made = [];
  for (let i = have; i < 60; i++) made.push(ok(await WS(S.writer, 'POST', '/sections', { title: `fill ${i}`, kind: 'manual' }), 201).id);
  assert.equal((await WS(S.writer, 'GET', '/sections')).json.sections.length, 60);
  const r = await WS(S.writer, 'POST', '/sections', { title: 'one too many', kind: 'manual' });
  assert.equal(r.status, 400); assert.match(r.json.error, /at most 60/);
  // at the same time: several creations at 59 sections never go past 60
  ok(await WS(S.writer, 'DELETE', `/sections/${made.pop()}`), 200);
  const race = await Promise.all(Array.from({ length: 5 }, (_, i) => WS(S.writer, 'POST', '/sections', { title: `race ${i}`, kind: 'manual' })));
  assert.equal(race.filter((x) => x.status === 201).length, 1, race.map((x) => x.status).join(','));
  assert.equal((await WS(S.writer, 'GET', '/sections')).json.sections.length, 60);
  for (const s of (await WS(S.writer, 'GET', '/sections')).json.sections.filter((x) => /^(fill|race) /.test(x.title))) ok(await WS(S.writer, 'DELETE', `/sections/${s.id}`), 200);
  assert.equal((await WS(S.writer, 'GET', '/sections')).json.sections.length, 17, 'the 15 defaults and the two added by the earlier tests');
});

// ------------------------------------------------------------------------------------------------ settings
test('settings: read, change, validate', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const cur = ok(await WS(S.viewer, 'GET', '/settings'), 200);
  assert.deepEqual(cur, { enabled: false, day: 3, hour: 17, report_title: 'Infrastructure & Compliance Snapshot', team_label: 'Server Team - Weekly Report' });
  const put = async (body) => WS(S.writer, 'PUT', '/settings', body);
  assert.deepEqual(ok(await put({ day: 5, hour: 8, report_title: '  Weekly Snapshot  ', team_label: ' Ops Team ' }), 200), { enabled: false, day: 5, hour: 8, report_title: 'Weekly Snapshot', team_label: 'Ops Team' });
  assert.deepEqual(ok(await WS(S.viewer, 'GET', '/settings'), 200), { enabled: false, day: 5, hour: 8, report_title: 'Weekly Snapshot', team_label: 'Ops Team' }, 'stored');
  assert.equal(ok(await put({ team_label: '' }), 200).team_label, '', 'the label can be blank'); assert.equal(ok(await put({}), 200).report_title, 'Weekly Snapshot', 'an empty body changes nothing');
  assert.deepEqual([ok(await put({ day: 0, hour: 0 }), 200).day, ok(await put({ day: 6, hour: 23 }), 200).hour], [0, 23], 'both ends');
  for (const body of [{ day: 7 }, { day: -1 }, { day: 1.5 }, { day: '3' }, { day: null }, { hour: 24 }, { hour: -1 }, { hour: '17' }, { hour: 0.5 }, { enabled: 'yes' }, { enabled: 1 }, { report_title: '' }, { report_title: '   ' }, { report_title: 7 },
    { report_title: 'x'.repeat(121) }, { team_label: 'x'.repeat(121) }, { team_label: 3 }, { report_title: 'a\u0000b' }]) {
    const r = await put(body); assert.equal(r.status, 400, `${JSON.stringify(body)} -> ${r.text}`); assert.ok(r.json.error);
  }
  assert.equal((await api('PUT', '/reports/weekly-status/settings', { token: S.writer, raw: '[]' })).status, 400);
  assert.deepEqual(ok(await WS(S.viewer, 'GET', '/settings'), 200), { enabled: false, day: 6, hour: 23, report_title: 'Weekly Snapshot', team_label: '' }, 'invalid requests changed nothing');
  ok(await put({ day: 3, hour: 17, report_title: 'Infrastructure & Compliance Snapshot', team_label: 'Server Team - Weekly Report' }), 200);
  // the report carries the title and the label
  const rep = ok(await WS(S.su, 'GET', '/'), 200); assert.equal(rep.title, 'Infrastructure & Compliance Snapshot'); assert.equal(rep.team_label, 'Server Team - Weekly Report');
});

// ------------------------------------------------------------------------------------------------ the live report
test('report: shape, numbering and what a manual section carries', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const rep = await reportOf(S.su);
  assert.deepEqual(Object.keys(rep).sort(), ['generated_at', 'kpis', 'mode', 'pages', 'report_date', 'sections', 'selected', 'snapshot', 'team_label', 'title']);
  assert.equal(rep.mode, 'live'); assert.equal(rep.snapshot, null); assert.ok(Math.abs(new Date(rep.generated_at) - Date.now()) < 60000);
  const now = new Date(); assert.ok([localDate(S.today), localDate(now)].includes(rep.report_date), `report_date ${rep.report_date} is today (local)`);
  assert.deepEqual(rep.pages.filter((p) => Object.values(S.slug).includes(p.slug)).map((p) => p.slug), [S.slug.A, S.slug.B, S.slug.C], 'the pages the user may open, in the menu order');
  assert.deepEqual(rep.selected, [S.slug.A, S.slug.B, S.slug.C]);
  assert.deepEqual(rep.sections.map((s) => s.number), rep.sections.map((_, i) => i + 1));
  const manual = rep.sections.find((s) => s.key === 'dell-idrac-openmanage');
  assert.deepEqual(manual, { id: manual.id, number: 3, key: 'dell-idrac-openmanage', title: 'Dell iDRAC and Open Manage', kind: 'manual', auto_type: null, content: '', data: null, restricted: false });
  for (const s of rep.sections) assert.deepEqual(Object.keys(s).sort(), ['auto_type', 'content', 'data', 'id', 'key', 'kind', 'number', 'restricted', 'title']);
  for (const k of ['assets-inventory', 'patch-management', 'nessus-agent-install', 'migration-project-work']) assert.ok(sec(rep, k).data && sec(rep, k).restricted === false, k);
  assert.deepEqual(rep.kpis.map((k) => k.key), ['assets', 'nessus', 'me', 'migration']);
  for (const k of rep.kpis) assert.deepEqual(Object.keys(k).sort(), ['denominator', 'key', 'label', 'numerator', 'percent', 'unit']);
  assert.deepEqual(rep.kpis.map((k) => [k.label, k.unit]), [['Asset inventory', 'assets'], ['Nessus compliance', 'agents'], ['ME compliance', 'agents'], ['Migration progress', 'hosts']]);
});

test('report: the assets figures match an independent count', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const e = expectFor(['A', 'B', 'C']); const rep = await reportOf(S.su); const a = dataOf(rep, 'assets-inventory');
  assert.deepEqual([a.scope_total, a.active, a.percent, a.decommissioned], [e.scope, e.active, pct(e.active, e.scope), e.decommissioned]);
  assert.deepEqual(a.by_location, e.by_location);
  assert.deepEqual(a.follow_ups, [
    { key: 'no_password', count: e.no_password, text: 'assets do not have password info' },
    { key: 'missing_host', count: e.missing_host, text: 'active assets are missing hosted/hypervisor details' },
    { key: 'name_conflicts', count: 3, text: 'endpoints currently have name conflicts from OS hostname' },
  ]);
  assert.ok(a.definitions.length >= 7);
  assert.deepEqual(Object.keys(a).sort(), ['active', 'by_location', 'decommissioned', 'definitions', 'follow_ups', 'percent', 'scope_total']);
  assert.deepEqual(kpiOf(rep, 'assets'), { key: 'assets', label: 'Asset inventory', percent: pct(e.active, e.scope), numerator: e.active, denominator: e.scope, unit: 'assets' });
  // the planted data really exercises the rules: a deleted record, a decommissioned one, NA / Not in Scope ones and a blank location exist
  assert.ok(RECS.some((r) => r.deleted) && RECS.some((r) => r.decom) && RECS.some((r) => r.status === 'NA') && RECS.some((r) => r.status === 'Not in Scope') && RECS.some((r) => r.loc === ''));
  assert.ok(e.by_location.some((l) => l.name === 'Unspecified'), 'a blank location is Unspecified');
  // per page: A has the password and the host line, B the password line only, C neither; name conflicts 2 / 1 / 0
  for (const [keys, want] of [[['A'], ['no_password', 'missing_host', 'name_conflicts']], [['B'], ['no_password', 'name_conflicts']], [['C'], ['name_conflicts']]]) {
    const r = dataOf(await reportOf(S.su, keys), 'assets-inventory'); const x = expectFor(keys);
    assert.deepEqual(r.follow_ups.map((f) => f.key), want, keys.join());
    assert.deepEqual([r.scope_total, r.active], [x.scope, x.active]);
    assert.equal(r.follow_ups.find((f) => f.key === 'name_conflicts').count, NAME_CONFLICTS[keys[0]], `name conflicts of ${keys[0]}`);
    if (keys[0] === 'A') { assert.equal(r.follow_ups[0].count, x.no_password); assert.equal(r.follow_ups[1].count, x.missing_host); }
  }
  assert.ok(expectFor(['A']).missing_host > 0 && expectFor(['A']).no_password > 0, 'the planted data has something to find');
});

test('report: patching: ManageEngine figures (our own checks), tables with the patching types of the data, by type', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const e = expectFor(['A', 'B', 'C']); const rep = await reportOf(S.su); const p = dataOf(rep, 'patch-management');
  assert.equal(p.source, 'agent-checks', 'Endpoint Central is not configured here');
  assert.deepEqual([p.applicable, p.managed, p.waiting, p.percent], [e.patching.applicable, e.patching.managed, e.patching.waiting, pct(e.patching.managed, e.patching.applicable)]);
  assert.deepEqual(p.by_location, e.patching.by_location); assert.deepEqual(p.by_department, e.patching.by_department); assert.deepEqual(p.by_type, e.patching.by_type);
  assert.deepEqual(p.by_location.columns, [...p.by_location.columns].sort((a, b) => p.by_location.totals[b] - p.by_location.totals[a] || lt(a, b)), 'columns: biggest first');
  assert.ok(p.by_location.columns.includes('Unspecified') && p.by_location.columns.includes('Vendor Managed'), 'the types are the ones in the data');
  assert.equal(p.by_location.totals.total, p.applicable); assert.equal(p.by_type.reduce((s, x) => s + x.yes, 0), p.managed);
  assert.deepEqual(kpiOf(rep, 'me'), { key: 'me', label: 'ME compliance', percent: pct(e.patching.managed, e.patching.applicable), numerator: e.patching.managed, denominator: e.patching.applicable, unit: 'agents' });
  assert.ok(e.patching.waiting > 0 && e.patching.managed > 0 && e.patching.managed < e.patching.applicable, 'the data has installed, failed, not installed and not checked agents');
  // page C is an "appliances" page: none of its records takes an agent
  assert.equal(expectFor(['C']).patching.applicable, 0);
  assert.equal(dataOf(await reportOf(S.su, ['C']), 'patch-management').percent, null, 'zero applicable: no percentage');
});

test('report: nessus: one column per inventory, the rows and the percentage', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const e = expectFor(['A', 'B', 'C']); const rep = await reportOf(S.su); const n = dataOf(rep, 'nessus-agent-install');
  assert.deepEqual(n.columns, [{ slug: S.slug.A, title: S.title.A }, { slug: S.slug.B, title: S.title.B }, { slug: S.slug.C, title: S.title.C }]);
  assert.deepEqual([n.applicable, n.installed, n.percent], [e.nessus.applicable, e.nessus.installed, pct(e.nessus.installed, e.nessus.applicable)]);
  assert.deepEqual(n.rows.map((r) => r.key), ['applicable', 'powered_off', 'not_applicable', 'total']);
  const row = (k) => n.rows.find((r) => r.key === k); const by = (f) => Object.fromEntries(['A', 'B', 'C'].map((k) => [S.slug[k], f(e.nessusBy[k])]));
  assert.deepEqual(row('applicable').values, by((x) => x.applicable)); assert.equal(row('applicable').total, e.nessus.applicable);
  assert.deepEqual(row('powered_off').values, by((x) => x.powered_off)); assert.equal(row('powered_off').sub, true); assert.equal(row('powered_off').label, 'of which: powered off');
  assert.deepEqual(row('not_applicable').values, by((x) => x.not_applicable));
  assert.deepEqual(row('total').values, by((x) => x.total)); assert.equal(row('total').total, e.scope, 'the powered off ones are not added to the total');
  assert.ok(e.nessus.powered_off > 0 && e.nessus.not_applicable > 0 && e.nessus.installed > 0 && e.nessus.installed < e.nessus.applicable);
  assert.deepEqual(kpiOf(rep, 'nessus'), { key: 'nessus', label: 'Nessus compliance', percent: pct(e.nessus.installed, e.nessus.applicable), numerator: e.nessus.installed, denominator: e.nessus.applicable, unit: 'agents' });
});

test('report: migration: every active project, the VMs, the hosts and the sources', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const rep = await reportOf(S.su); const m = dataOf(rep, 'migration-project-work');
  const mine = m.projects.find((p) => p.name === S.migName); assert.ok(mine, 'the active project is there');
  assert.ok(!m.projects.some((p) => p.name.startsWith('WS Inactive')), 'an inactive project is left out');
  const vms = Object.values(MIG_VMS).flat(); const migrated = vms.filter((s) => s === 'Migrated').length;
  assert.deepEqual(mine.vms, { total: vms.length, migrated, remaining: vms.length - migrated, percent: pct(migrated, vms.length) });
  const fully = MIG_HOSTS.filter((h) => h.every((s) => s === 'Completed')).length;
  assert.deepEqual(mine.hosts, { total: MIG_HOSTS.length, fully_migrated: fully, pending_vacate: MIG_HOSTS.filter((h) => h[0] !== 'Completed').length, vms_to_migrate: vms.length - migrated });
  assert.deepEqual(mine.by_source.map((s) => s.key), ['bomgar', 'security', 'standalone', 'orphan'], 'the enabled VM tabs in order (not the hosts tab, not a disabled one), then a tab key nobody configured');
  assert.deepEqual(mine.by_source[0], { key: 'bomgar', label: 'Bomgar VMs', type: 'bomgar', total: 10, migrated: 4, percent: 40, not_started: 3, in_progress: 2, blocked: 1 });
  assert.deepEqual(mine.by_source[1], { key: 'security', label: 'Security VMs', type: 'security', total: 3, migrated: 2, percent: 66.67, not_started: 1, in_progress: 0, blocked: 0 });
  assert.deepEqual(mine.by_source[2], { key: 'standalone', label: 'Standalone ESXi', type: 'standalone', total: 0, migrated: 0, percent: null, not_started: 0, in_progress: 0, blocked: 0 });
  assert.deepEqual(mine.by_source[3], { key: 'orphan', label: 'orphan', type: 'custom', total: 2, migrated: 1, percent: 50, not_started: 1, in_progress: 0, blocked: 0 });
  assert.equal(typeof mine.id, 'number');
  const k = kpiOf(rep, 'migration');
  assert.deepEqual([k.unit, k.numerator, k.denominator, k.percent], ['hosts', m.projects.reduce((s, p) => s + p.hosts.fully_migrated, 0), m.projects.reduce((s, p) => s + p.hosts.total, 0), pct(m.projects.reduce((s, p) => s + p.hosts.fully_migrated, 0), m.projects.reduce((s, p) => s + p.hosts.total, 0))]);
  // the inventory filter does not touch it
  assert.deepEqual(dataOf(await reportOf(S.su, ['B']), 'migration-project-work'), m);
});

test('report: ?pages= filters assets, patching and nessus; unknown and not-allowed slugs are ignored, never an error', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const eB = expectFor(['B']); const rep = ok(await WS(S.su, 'GET', `/?pages=${S.slug.B}`), 200);
  assert.deepEqual(rep.selected, [S.slug.B]);
  const a = dataOf(rep, 'assets-inventory'); assert.deepEqual([a.scope_total, a.active, a.percent], [eB.scope, eB.active, pct(eB.active, eB.scope)]);
  assert.deepEqual(dataOf(rep, 'nessus-agent-install').columns, [{ slug: S.slug.B, title: S.title.B }]);
  assert.equal(dataOf(rep, 'patch-management').applicable, eB.patching.applicable);
  assert.deepEqual(dataOf(rep, 'patch-management').by_location, eB.patching.by_location);
  assert.equal(kpiOf(rep, 'assets').denominator, eB.scope);
  assert.equal(rep.pages.length >= 3, true, 'the list of pages is not filtered');
  // two pages, in any order and with spaces; repeated parameters
  const two = ok(await WS(S.su, 'GET', `/?pages=${S.slug.C}, ${S.slug.A}`), 200); assert.deepEqual(two.selected, [S.slug.A, S.slug.C], 'in the menu order');
  assert.equal(dataOf(two, 'assets-inventory').scope_total, expectFor(['A', 'C']).scope);
  const rep2 = ok(await api('GET', `/reports/weekly-status?pages=${S.slug.A}&pages=${S.slug.B}`, { token: S.su }), 200); assert.deepEqual(rep2.selected, [S.slug.A, S.slug.B]);
  // junk: unknown slugs, not-allowed slugs, an empty value, odd types: ignored
  for (const q of ['?pages=no-such-page', '?pages=', '?pages=,,,', `?pages=${'x'.repeat(300)}`, '?pages[a]=b', '?pages=__proto__,constructor', '?pages=%00']) {
    const r = await WS(S.su, 'GET', `/${q}`); assert.equal(r.status, 200, `${q} -> ${r.text.slice(0, 200)}`); assert.ok(r.json.selected.length === 0, `${q}: nothing selected = all`);
  }
  const mixed = ok(await WS(S.su, 'GET', `/?pages=bogus,${S.slug.B}`), 200); assert.deepEqual(mixed.selected, [S.slug.B]);
  // a slug of a page the user cannot open is ignored: the user sees what they are allowed to, selected = none
  const lim = ok(await WS(S.lim, 'GET', `/?pages=${S.slug.B}`), 200);
  assert.deepEqual(lim.selected, []); assert.deepEqual(lim.pages.map((p) => p.slug), [S.slug.A]);
  assert.equal(dataOf(lim, 'assets-inventory').scope_total, expectFor(['A']).scope, 'only A, whatever was asked for');
  const limMixed = ok(await WS(S.lim, 'GET', `/?pages=${S.slug.B},${S.slug.A}`), 200); assert.deepEqual(limMixed.selected, [S.slug.A]);
});

test('report: a user only sees what their pages allow: no leak of an inventory they cannot open', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const eA = expectFor(['A']);
  // lim: the Weekly Report and page A, nothing else
  const lim = ok(await WS(S.lim, 'GET', '/'), 200); const text = JSON.stringify(lim);
  assert.deepEqual(lim.pages.map((p) => p.slug), [S.slug.A]);
  assert.deepEqual([dataOf(lim, 'assets-inventory').scope_total, dataOf(lim, 'assets-inventory').active], [eA.scope, eA.active]);
  for (const leak of ['Bravo-Only', 'Charlie-Only', S.title.B, S.title.C, S.slug.B, S.slug.C]) assert.ok(!text.includes(leak), `"${leak}" leaked to a user who cannot open that page`);
  assert.ok(text.includes('Alpha-Only'));
  assert.deepEqual(lim.kpis.map((k) => k.key), ['assets'], 'no nessus, ME or migration KPI without those pages');
  const ns = sec(lim, 'nessus-agent-install'); assert.deepEqual([ns.data, ns.restricted], [null, true]);
  const mg = sec(lim, 'migration-project-work'); assert.deepEqual([mg.data, mg.restricted], [null, true]);
  const pt = dataOf(lim, 'patch-management');
  assert.deepEqual([pt.managed, pt.waiting, pt.percent, pt.source, pt.by_type], [null, null, null, null, []], 'the ManageEngine part is dropped without software-status');
  assert.equal(pt.applicable, eA.patching.applicable); assert.deepEqual(pt.by_location, eA.patching.by_location, 'the location and department tables stay');
  assert.ok(!lim.sections.some((s) => s.kind === 'manual' && s.restricted));
  // noa: pages B and C but not A
  const noa = ok(await WS(S.noa, 'GET', '/'), 200); const t2 = JSON.stringify(noa); const eBC = expectFor(['B', 'C']);
  assert.deepEqual(noa.pages.map((p) => p.slug), [S.slug.B, S.slug.C]); assert.equal(dataOf(noa, 'assets-inventory').scope_total, eBC.scope);
  for (const leak of ['Alpha-Only', S.title.A, S.slug.A]) assert.ok(!t2.includes(leak), `"${leak}" leaked`);
  assert.equal(kpiOf(noa, 'nessus').denominator, eBC.nessus.applicable);
  // nonessus: everything but the Nessus Status page
  const nn = ok(await WS(S.nonessus, 'GET', '/'), 200);
  assert.deepEqual(nn.kpis.map((k) => k.key), ['assets', 'me', 'migration'], 'no nessus KPI');
  const nns = sec(nn, 'nessus-agent-install'); assert.deepEqual([nns.data, nns.restricted], [null, true]);
  assert.equal(dataOf(nn, 'patch-management').source, 'agent-checks'); assert.ok(dataOf(nn, 'migration-project-work').projects.length >= 1);
  // full: everything
  assert.deepEqual(ok(await WS(S.full, 'GET', '/'), 200).kpis.map((k) => k.key), ['assets', 'nessus', 'me', 'migration']);
  // the viewer role has migration but not the Nessus / ME pages
  const v = ok(await WS(S.viewer, 'GET', '/'), 200);
  assert.equal(sec(v, 'nessus-agent-install').restricted, true); assert.equal(sec(v, 'migration-project-work').restricted, false); assert.equal(dataOf(v, 'patch-management').managed, null);
});

test('report: the planted secrets and long values never appear anywhere', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  for (const tok of [S.su, S.lim]) assert.ok(!(await WS(tok, 'GET', '/')).text.includes(`v1:${SENT}`), 'no stored secret in the report');
  const raw = JSON.stringify(ok(await WS(S.su, 'GET', '/'), 200));
  assert.ok(!raw.includes('v1:'), 'no ciphertext'); assert.ok(!/wsa-\d|10\.71\./.test(raw), 'no record names or addresses: only counts');
});

test('report: an unknown or malformed snapshot id is a 404', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  for (const id of ['99999999', 'abc', '0', '-1', '1.5', '2147483648', '1e3', "1;DROP TABLE x"]) assert.equal((await WS(S.su, 'GET', `/?snapshot=${encodeURIComponent(id)}`)).status, 404, id);
});

// ------------------------------------------------------------------------------------------------ snapshots (manual)
test('snapshots: save now is dated today; a second save is a 409 until replace is true', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const d0 = localDate(new Date());
  assert.deepEqual(ok(await WS(S.writer, 'GET', '/snapshots'), 200).snapshots, [], 'none yet');
  const r = await WS(S.writer, 'POST', '/snapshots', {}); const s = ok(r, 201);
  assert.deepEqual(Object.keys(s).sort(), ['id', 'saved_at', 'saved_by', 'source', 'week_date']);
  assert.ok([d0, localDate(new Date())].includes(s.week_date), `dated today: ${s.week_date}`); assert.equal(s.source, 'manual'); assert.equal(s.saved_by, 'WS Writer'); assert.ok(Math.abs(new Date(s.saved_at) - Date.now()) < 60000);
  S.snap1 = s;
  const dup = await WS(S.writer2, 'POST', '/snapshots', {}); assert.equal(dup.status, 409, dup.text);
  assert.equal(dup.json.exists, true); assert.deepEqual(dup.json.snapshot, s); assert.match(dup.json.error, /already exists/);
  assert.equal((await WS(S.writer2, 'POST', '/snapshots', { replace: false })).status, 409);
  assert.equal((await WS(S.writer2, 'POST', '/snapshots', { replace: 'yes' })).status, 400); assert.equal((await WS(S.writer2, 'POST', '/snapshots', { replace: 1 })).status, 400);
  assert.equal((await WS(S.writer2, 'POST', '/snapshots', { replace: null })).status, 400);
  assert.deepEqual(ok(await WS(S.writer, 'GET', '/snapshots'), 200).snapshots, [s], 'still the one');
  assert.equal(ok(await WS(S.writer, 'GET', '/snapshots'), 200).today, localDate(new Date()), 'the list carries the server\'s date today (the date a save now gets)');
  // replace removes a saved report, like a delete: only an administrator may. Anybody else gets a 403 and nothing is touched
  for (const tok of [S.writer, S.writer2, S.viewer, S.lim]) { const no = await WS(tok, 'POST', '/snapshots', { replace: true }); assert.equal(no.status, 403, no.text); }
  assert.match((await WS(S.writer2, 'POST', '/snapshots', { replace: true })).json.error, /administrator/);
  assert.deepEqual(ok(await WS(S.writer, 'GET', '/snapshots'), 200).snapshots, [s], 'a refused replace changed nothing');
  S.replacedId = s.id;
  // replace by an administrator: a new snapshot of today (new id, the new author), the old one gone
  const rep = ok(await WS(S.admin, 'POST', '/snapshots', { replace: true }), 201);
  assert.notEqual(rep.id, s.id); assert.equal(rep.week_date, s.week_date); assert.equal(rep.saved_by, 'WS Admin'); assert.equal(rep.source, 'manual');
  const list = ok(await WS(S.writer, 'GET', '/snapshots'), 200); assert.deepEqual(list.snapshots, [rep]);
  assert.equal((await WS(S.su, 'GET', `/?snapshot=${s.id}`)).status, 404, 'the replaced snapshot is gone');
  S.snap1 = rep;
  // replace with nothing to replace is just a save of a new date: not possible today (today has one), so check the other way: the body may be empty or absent
  assert.equal((await api('POST', '/reports/weekly-status/snapshots', { token: S.writer })).status, 409, 'no body at all is a save without replace');
});

test('snapshots: a saved week shows the figures, title and sections of that day; it is immutable', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const live = await reportOf(S.su); const snap = ok(await WS(S.su, 'GET', `/?snapshot=${S.snap1.id}&pages=${S.slug.A},${S.slug.B},${S.slug.C}`), 200);
  assert.equal(snap.mode, 'snapshot'); assert.deepEqual(snap.snapshot, S.snap1); assert.equal(snap.report_date, S.snap1.week_date); assert.equal(snap.title, live.title); assert.equal(snap.team_label, live.team_label);
  assert.ok(new Date(snap.generated_at) <= new Date(S.snap1.saved_at) && new Date(S.snap1.saved_at) - new Date(snap.generated_at) < 60000);
  assert.deepEqual(snap.sections.map((s) => [s.number, s.key, s.title, s.kind, s.auto_type, s.content]), live.sections.map((s) => [s.number, s.key, s.title, s.kind, s.auto_type, s.content]));
  assert.ok(snap.sections.every((s) => s.id === null), 'a saved section has no live id');
  for (const k of ['assets-inventory', 'patch-management', 'nessus-agent-install']) assert.deepEqual(dataOf(snap, k), dataOf(live, k), `${k} is the same as live`);
  assert.deepEqual(snap.kpis, live.kpis);
  const rows = await Q('SELECT payload FROM weekly_status_snapshots WHERE id = $1', [S.snap1.id]);
  const payload = rows[0].payload;
  assert.deepEqual(Object.keys(payload).sort(), ['generated_at', 'raw', 'sections', 'team_label', 'title']);
  assert.deepEqual(Object.keys(payload.sections[0]).sort(), ['auto_type', 'content', 'key', 'kind', 'title']);
  assert.equal(payload.raw.pages.length >= 3, true); assert.ok(!JSON.stringify(payload).includes('v1:'), 'no ciphertext in a snapshot');
  assert.ok(!/wsa-\d|10\.71\./.test(JSON.stringify(payload.raw)), 'the raw figures are counts, not records');
  // immutability: nothing in the API edits one, and the database refuses an UPDATE
  for (const m of ['PUT', 'PATCH', 'POST']) assert.ok([404, 405].includes((await WS(S.su, m, `/snapshots/${S.snap1.id}`, { title: 'x' })).status), `${m} on one snapshot`);
  await assert.rejects(() => pg.query("UPDATE weekly_status_snapshots SET payload = '{}' WHERE id = $1", [S.snap1.id]), /immutable/);
  await assert.rejects(() => pg.query("UPDATE weekly_status_snapshots SET week_date = '2000-01-01' WHERE id = $1", [S.snap1.id]), /immutable/);
});

test('snapshots: the saved copy of the sections survives later edits and deletions; settings and pages too', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const before = ok(await WS(S.su, 'GET', `/?snapshot=${S.snap1.id}`), 200);
  const live0 = (await WS(S.su, 'GET', '/sections')).json.sections;
  const target = live0.find((s) => s.key === 'ticketing-data'); const gone = live0.find((s) => s.key === 'licenses');
  ok(await WS(S.writer, 'PUT', `/sections/${target.id}`, { title: 'Ticketing renamed', content: `- new text ${SENT}` }), 200);
  ok(await WS(S.writer, 'DELETE', `/sections/${gone.id}`), 200);
  const added = ok(await WS(S.writer, 'POST', '/sections', { title: 'Added later', kind: 'manual' }), 201);
  ok(await WS(S.writer, 'PUT', '/settings', { report_title: 'A different title', team_label: 'Another team' }), 200);
  const after = ok(await WS(S.su, 'GET', `/?snapshot=${S.snap1.id}`), 200);
  assert.deepEqual(after.sections, before.sections, 'the saved sections are exactly as saved');
  assert.deepEqual([after.title, after.team_label], [before.title, before.team_label], 'the saved title and label');
  assert.ok(after.sections.some((s) => s.title === 'Licenses') && !after.sections.some((s) => s.key === added.key));
  const liveNow = ok(await WS(S.su, 'GET', '/'), 200);
  assert.ok(!liveNow.sections.some((s) => s.title === 'Licenses') && liveNow.sections.some((s) => s.title === 'Ticketing renamed') && liveNow.sections.some((s) => s.title === 'Added later'), 'the live report has the changes');
  assert.equal(liveNow.title, 'A different title');
  // put the sections back for the tests that follow (the deleted one comes back as a new section at the end)
  ok(await WS(S.writer, 'PUT', `/sections/${target.id}`, { title: target.title, content: '' }), 200); ok(await WS(S.writer, 'DELETE', `/sections/${added.id}`), 200);
  ok(await WS(S.writer, 'POST', '/sections', { title: 'Licenses', kind: 'manual' }), 201);
  ok(await WS(S.writer, 'PUT', '/settings', { report_title: 'Infrastructure & Compliance Snapshot', team_label: 'Server Team - Weekly Report' }), 200);
});

test('snapshots: a saved week is filtered for the reader: a user who cannot open a page never sees it in a snapshot', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const all = ok(await WS(S.su, 'GET', `/?snapshot=${S.snap1.id}`), 200);
  assert.ok(JSON.stringify(all).includes('Alpha-Only') && JSON.stringify(all).includes('Bravo-Only'), 'the superadmin sees every page that is in it');
  // lim can open page A only; the snapshot holds A, B and C (taken by somebody who could open all of them)
  const lim = ok(await WS(S.lim, 'GET', `/?snapshot=${S.snap1.id}`), 200); const text = JSON.stringify(lim);
  assert.deepEqual(lim.pages.map((p) => p.slug), [S.slug.A]); assert.equal(dataOf(lim, 'assets-inventory').scope_total, expectFor(['A']).scope);
  for (const leak of ['Bravo-Only', 'Charlie-Only', S.title.B, S.title.C, S.slug.B, S.slug.C]) assert.ok(!text.includes(leak), `"${leak}" leaked from the snapshot`);
  assert.equal(sec(lim, 'nessus-agent-install').restricted, true); assert.deepEqual(lim.kpis.map((k) => k.key), ['assets']);
  // noa cannot open page A
  const noa = ok(await WS(S.noa, 'GET', `/?snapshot=${S.snap1.id}`), 200); const t2 = JSON.stringify(noa);
  assert.deepEqual(noa.pages.map((p) => p.slug), [S.slug.B, S.slug.C]); assert.equal(dataOf(noa, 'assets-inventory').scope_total, expectFor(['B', 'C']).scope);
  for (const leak of ['Alpha-Only', S.title.A, S.slug.A]) assert.ok(!t2.includes(leak), `"${leak}" leaked from the snapshot`);
  // a snapshot read with ?pages= works the same way as the live report
  const one = ok(await WS(S.su, 'GET', `/?snapshot=${S.snap1.id}&pages=${S.slug.C},nope`), 200); assert.deepEqual(one.selected, [S.slug.C]); assert.equal(dataOf(one, 'assets-inventory').scope_total, expectFor(['C']).scope);
  // the page is taken away from a user afterwards: the same snapshot shows less (the figures are computed at read time, from the reader's pages)
  ok(await api('PUT', `/roles/${S.roleId.noa}`, { token: S.admin, body: { pages: ['weekly-report', S.key.A, S.key.B], can_write: false } }), 200);
  const ab = ok(await WS(S.noa, 'GET', `/?snapshot=${S.snap1.id}`), 200);
  assert.deepEqual(ab.pages.map((p) => p.slug), [S.slug.A, S.slug.B], 'the role changed: the same snapshot, other pages');
  assert.equal(dataOf(ab, 'assets-inventory').scope_total, expectFor(['A', 'B']).scope);
  ok(await api('PUT', `/roles/${S.roleId.noa}`, { token: S.admin, body: { pages: ['weekly-report', S.key.B, S.key.C, 'nessus-status', 'software-status', 'migration'], can_write: true } }), 200);
});

test('snapshots: only an administrator can delete one', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  for (const tok of [S.viewer, S.writer, S.lim, S.full]) assert.equal((await WS(tok, 'DELETE', `/snapshots/${S.snap1.id}`)).status, 403);
  assert.equal((await WS(S.admin, 'DELETE', '/snapshots/99999999')).status, 404); assert.equal((await WS(S.admin, 'DELETE', '/snapshots/abc')).status, 404);
  assert.equal(ok(await WS(S.su, 'GET', `/?snapshot=${S.snap1.id}`), 200).mode, 'snapshot', 'still there');
  assert.deepEqual(ok(await WS(S.admin, 'DELETE', `/snapshots/${S.snap1.id}`), 200), { ok: true });
  assert.equal((await WS(S.admin, 'DELETE', `/snapshots/${S.snap1.id}`)).status, 404, 'a second delete');
  assert.equal((await WS(S.su, 'GET', `/?snapshot=${S.snap1.id}`)).status, 404);
  assert.deepEqual(ok(await WS(S.writer, 'GET', '/snapshots'), 200).snapshots, []);
  // after a delete today can be saved again (and the superadmin can delete too)
  const again = ok(await WS(S.writer, 'POST', '/snapshots', {}), 201); assert.deepEqual(ok(await WS(S.su, 'DELETE', `/snapshots/${again.id}`), 200), { ok: true });
});

// ------------------------------------------------------------------------------------------------ the weekly scheduler (in this process, with an injected clock)
test('scheduler: saves once, never twice, skips beyond 24 hours, never backdates, respects enabled = false', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const day = (new Date().getDay() + 3) % 7;   // a weekday whose slot (in the REAL week) is not due now, so the server's own scheduler stays quiet while the settings are on
  ok(await WS(S.writer, 'PUT', '/settings', { enabled: true, day, hour: 17 }), 200);
  const logs = []; const log = (m) => logs.push(m);
  try {
    const slot1 = slotOn(day, 0, 17); const d1 = localDate(slot1);
    // an injected clock 10 minutes after the slot: saved, by nobody, source auto
    const r1 = await svc.checkAndSave({ now: new Date(slot1.getTime() + 10 * 60000), log });
    assert.equal(r1.saved, true, JSON.stringify(r1)); assert.equal(r1.week_date, d1);
    assert.deepEqual([r1.snapshot.source, r1.snapshot.saved_by, r1.snapshot.week_date], ['auto', null, d1]);
    assert.deepEqual(logs, [`[weekly-status] saved snapshot for ${d1}`], 'one line');
    const list = ok(await WS(S.writer, 'GET', '/snapshots'), 200).snapshots; assert.deepEqual(list.find((s) => s.week_date === d1), { ...r1.snapshot, saved_at: list.find((s) => s.week_date === d1).saved_at });
    const stored = await Q('SELECT id, saved_at, payload FROM weekly_status_snapshots WHERE week_date = $1', [d1]); assert.equal(stored.length, 1);
    assert.ok(stored[0].payload.raw.pages.some((p) => p.slug === S.slug.A), 'the raw figures were collected');
    // checked again (same slot): nothing, not twice, the saved one is untouched
    for (const plus of [11 * 60000, 3 * 3600000, 23 * 3600000]) {
      const again = await svc.checkAndSave({ now: new Date(slot1.getTime() + plus), log });
      assert.deepEqual([again.saved, again.reason, again.week_date], [false, 'exists', d1], `+${plus}ms`);
    }
    assert.equal(logs.length, 1, 'no more lines');
    assert.deepEqual((await Q('SELECT id, saved_at FROM weekly_status_snapshots WHERE week_date = $1', [d1])).map((r) => [r.id, r.saved_at.getTime()]), [[stored[0].id, stored[0].saved_at.getTime()]], 'never overwritten');
    // the next week: a new snapshot; exactly 24 hours after the slot is still inside the window
    const slot2 = slotOn(day, 1, 17); const d2 = localDate(slot2);
    const r2 = await svc.checkAndSave({ now: new Date(slot2.getTime() + 24 * 3600000), log }); assert.equal(r2.saved, true, JSON.stringify(r2)); assert.equal(r2.week_date, d2);
    // 24 hours and a millisecond after the slot: beyond the window: never backdated
    const slot3 = slotOn(day, 2, 17); const d3 = localDate(slot3);
    const r3 = await svc.checkAndSave({ now: new Date(slot3.getTime() + 24 * 3600000 + 1), log }); assert.deepEqual([r3.saved, r3.reason, r3.week_date], [false, 'slot-too-old', d3]);
    assert.equal((await Q('SELECT 1 FROM weekly_status_snapshots WHERE week_date = $1', [d3])).length, 0, 'no snapshot was invented for a slot that was missed');
    const skipLines = logs.filter((l) => /skipped/.test(l)); assert.equal(skipLines.length, 1); assert.match(skipLines[0], new RegExp(`^\\[weekly-status\\] skipped the slot of ${d3}`));
    await svc.checkAndSave({ now: new Date(slot3.getTime() + 30 * 3600000), log }); assert.equal(logs.filter((l) => /skipped/.test(l)).length, 1, 'the skipped slot is logged once');
    // a fresh install in the middle of the week: nothing
    const midweek = new Date(slotOn(day, 3, 17).getTime() + 3 * 24 * 3600000);
    assert.equal((await svc.checkAndSave({ now: midweek, log })).saved, false); assert.equal((await Q('SELECT 1 FROM weekly_status_snapshots WHERE week_date = $1', [localDate(slotOn(day, 3, 17))])).length, 0);
    // before the slot of the week: still last week's slot, which is old: nothing
    assert.equal((await svc.checkAndSave({ now: new Date(slotOn(day, 4, 17).getTime() - 60000), log })).reason, 'slot-too-old');
    // enabled = false: nothing, however perfect the moment
    ok(await WS(S.writer, 'PUT', '/settings', { enabled: false }), 200);
    const slot5 = slotOn(day, 5, 17);
    assert.deepEqual(await svc.checkAndSave({ now: new Date(slot5.getTime() + 60000), log }), { saved: false, reason: 'disabled' });
    assert.equal((await Q('SELECT 1 FROM weekly_status_snapshots WHERE week_date = $1', [localDate(slot5)])).length, 0);
    ok(await WS(S.writer, 'PUT', '/settings', { enabled: true }), 200);
    // two checks at the same moment (two ticks, two servers): one snapshot
    const slot6 = slotOn(day, 6, 17); const now6 = new Date(slot6.getTime() + 5 * 60000);
    const race = await Promise.all(Array.from({ length: 6 }, () => svc.checkAndSave({ now: now6, log })));
    assert.equal(race.filter((r) => r.saved).length, 1, JSON.stringify(race.map((r) => r.reason || 'saved'))); assert.equal((await Q('SELECT 1 FROM weekly_status_snapshots WHERE week_date = $1', [localDate(slot6)])).length, 1);
    assert.equal(logs.filter((l) => l.includes(`saved snapshot for ${localDate(slot6)}`)).length, 1);
    // a different hour: the slot is the settings' hour
    ok(await WS(S.writer, 'PUT', '/settings', { hour: 9 }), 200);
    const slot7 = slotOn(day, 7, 9); assert.equal((await svc.checkAndSave({ now: new Date(slot7.getTime() - 60000), log })).saved, false, 'a minute before 09:00');
    assert.equal((await svc.checkAndSave({ now: slot7, log })).saved, true, 'exactly at 09:00');
    // the saved snapshots: newest week first, the real list of the API
    const dates = ok(await WS(S.writer, 'GET', '/snapshots'), 200).snapshots.map((s) => s.week_date);
    assert.deepEqual(dates, [...dates].sort().reverse()); assert.ok(dates.includes(d1) && dates.includes(d2) && !dates.includes(d3));
    // what the weekly snapshot shows is what the report shows for each reader
    const auto = (await WS(S.su, 'GET', '/snapshots')).json.snapshots.find((s) => s.week_date === d1);
    const rep = ok(await WS(S.lim, 'GET', `/?snapshot=${auto.id}`), 200); assert.equal(rep.snapshot.source, 'auto'); assert.equal(rep.snapshot.saved_by, null); assert.deepEqual(rep.pages.map((p) => p.slug), [S.slug.A]);
    assert.equal(dataOf(rep, 'assets-inventory').scope_total, expectFor(['A']).scope); assert.ok(!JSON.stringify(rep).includes('Bravo-Only'));
    // "next": the slot of the settings, in the future
    const nx = ok(await WS(S.writer, 'GET', '/snapshots'), 200).next; const nd = new Date(nx.at);
    assert.deepEqual([nx.enabled, nd.getDay(), nd.getHours(), nd.getMinutes()], [true, day, 9, 0]); assert.ok(nd > new Date() && nd - new Date() <= 7 * 24 * 3600000); assert.equal(nx.week_date, localDate(nd));
  } finally {
    ok(await WS(S.writer, 'PUT', '/settings', { enabled: false, day: 3, hour: 17 }), 200);
  }
  assert.deepEqual(ok(await WS(S.writer, 'GET', '/snapshots'), 200).next.at, null, 'switched off: no next time');
  assert.equal(ok(await WS(S.writer, 'GET', '/snapshots'), 200).next.enabled, false);
});

test('scheduler: a manual save is dated by the clock, never replaces an older week, and a replace never touches other dates', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const before = await Q('SELECT id, week_date::text AS d, saved_at FROM weekly_status_snapshots ORDER BY id');
  const now = at(2032, 5, 12, 10, 30); const user = { full_name: 'In Process', email: 'p@example.com', role: 'admin' };
  const a = await svc.saveSnapshotNow(user, { now }); assert.equal(a.snapshot.week_date, '2032-05-12'); assert.equal(a.snapshot.source, 'manual'); assert.equal(a.snapshot.saved_by, 'In Process'); assert.equal(a.replaced, false);
  const b = await svc.saveSnapshotNow(user, { now }); assert.equal(b.exists.id, a.snapshot.id, 'a second one the same day: it exists');
  // somebody who is not an administrator cannot replace it, however it is asked for: 403 and the snapshot is still there
  for (const u of [{ full_name: 'Writer', role: 'asset_manager' }, { full_name: 'No role' }, null]) await assert.rejects(() => svc.saveSnapshotNow(u, { now, replace: true }), (e) => e.status === 403);
  assert.equal((await Q("SELECT id FROM weekly_status_snapshots WHERE week_date = '2032-05-12'"))[0].id, a.snapshot.id, 'untouched by the refused replaces');
  const c = await svc.saveSnapshotNow(user, { now, replace: true }); assert.equal(c.replaced, true); assert.notEqual(c.snapshot.id, a.snapshot.id);
  assert.deepEqual([c.replaced_snapshot.id, c.replaced_snapshot.source, c.replaced_snapshot.saved_by], [a.snapshot.id, 'manual', 'In Process'], 'the report that was replaced is named');
  // the automatic path can never replace anything, even when asked to
  const d = await svc.saveSnapshot({ weekDate: '2032-05-12', source: 'auto', replace: true }); assert.equal(d.exists.id, c.snapshot.id);
  const after = await Q('SELECT id, week_date::text AS d, saved_at FROM weekly_status_snapshots ORDER BY id');
  assert.deepEqual(after.filter((r) => r.d !== '2032-05-12'), before, 'every other week is untouched');
  assert.equal(after.filter((r) => r.d === '2032-05-12').length, 1);
  await svc.deleteSnapshot(c.snapshot.id);
});

test('scheduler: the real thing starts, ticks and stops without error', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const h = svc.startScheduler({ firstMs: 20, everyMs: 50 }); await sleep(250); h.stop();   // the schedule is off: every tick returns at once
  await h.tick(); await sleep(60);
  assert.deepEqual(await svc.checkAndSave({ now: new Date(), log: () => {} }), { saved: false, reason: 'disabled' });
});

// ------------------------------------------------------------------------------------------------ the scheduler never re-creates or overwrites, and says so
test('scheduler: a deleted automatic report is not made again; a deleted manual one does not stop the automatic one; a manual one saved earlier that day makes the automatic one skip, visibly', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const day = (new Date().getDay() + 3) % 7;
  ok(await WS(S.writer, 'PUT', '/settings', { enabled: true, day, hour: 17 }), 200);
  const logs = []; const log = (m) => logs.push(m);
  try {
    // 1. the automatic report of a slot is deleted by an administrator: the next checks (within 24 hours) leave it deleted
    const slot = slotOn(day, 20, 17); const d = localDate(slot);
    const r1 = await svc.checkAndSave({ now: new Date(slot.getTime() + 10 * 60000), log }); assert.equal(r1.saved, true, JSON.stringify(r1));
    ok(await WS(S.admin, 'DELETE', `/snapshots/${r1.snapshot.id}`), 200);
    for (const plus of [20 * 60000, 3 * 3600000, 23 * 3600000]) { const r = await svc.checkAndSave({ now: new Date(slot.getTime() + plus), log }); assert.deepEqual([r.saved, r.reason, r.week_date], [false, 'deleted', d], `+${plus}ms`); }
    assert.equal((await Q('SELECT 1 FROM weekly_status_snapshots WHERE week_date = $1', [d])).length, 0, 'not made again');
    assert.equal(logs.filter((l) => l.includes(`skipped the slot of ${d}`) && /deleted/.test(l)).length, 1, 'said once');
    const l1 = await svc.listSnapshots(new Date(slot.getTime() - 3600000)); assert.equal(l1.next.week_date, d); assert.deepEqual(l1.next.skip, { reason: 'deleted' }, 'the list says the next save is skipped');
    // the next week is not affected
    const slotB = slotOn(day, 21, 17); const rB = await svc.checkAndSave({ now: new Date(slotB.getTime() + 60000), log }); assert.equal(rB.saved, true, 'the next week is saved as usual');
    await svc.deleteSnapshot(rB.snapshot.id);
    // 2. a manual report saved earlier on the slot day takes the date: the automatic one is skipped (never overwrites) and both the list and the log say so
    const slot2 = slotOn(day, 22, 17); const d2 = localDate(slot2);
    const m = await svc.saveSnapshotNow({ full_name: 'In Process', role: 'admin' }, { now: new Date(slot2.getTime() - 5 * 3600000) }); assert.equal(m.snapshot.week_date, d2);
    const l2 = await svc.listSnapshots(new Date(slot2.getTime() - 3600000));
    assert.equal(l2.next.week_date, d2); assert.deepEqual([l2.next.skip.reason, l2.next.skip.snapshot.id, l2.next.skip.snapshot.source], ['exists', m.snapshot.id, 'manual']);
    const r2 = await svc.checkAndSave({ now: new Date(slot2.getTime() + 5 * 60000), log }); assert.deepEqual([r2.saved, r2.reason], [false, 'exists']);
    await svc.checkAndSave({ now: new Date(slot2.getTime() + 35 * 60000), log });
    assert.equal(logs.filter((l) => l.includes(`skipped the slot of ${d2}`) && /saved by hand/.test(l)).length, 1, 'said once');
    assert.equal((await Q('SELECT id FROM weekly_status_snapshots WHERE week_date = $1', [d2]))[0].id, m.snapshot.id, 'the manual report is untouched');
    // 3. an automatic report is no "skip" in the list once it is made, and deleting the MANUAL report lets the automatic one happen
    ok(await WS(S.admin, 'DELETE', `/snapshots/${m.snapshot.id}`), 200);
    const r3 = await svc.checkAndSave({ now: new Date(slot2.getTime() + 40 * 60000), log }); assert.equal(r3.saved, true, 'a deleted manual report does not suppress the automatic one'); assert.equal(r3.snapshot.source, 'auto');
    await svc.deleteSnapshot(r3.snapshot.id);
  } finally {
    ok(await WS(S.writer, 'PUT', '/settings', { enabled: false, day: 3, hour: 17 }), 200);
    for (const row of await Q("SELECT id FROM weekly_status_snapshots WHERE week_date >= '2031-01-01'")) await svc.deleteSnapshot(row.id).catch(() => {});
  }
});

// ------------------------------------------------------------------------------------------------ conditionally shown fields (showIf)
test('report: a field shown only under a condition is counted only for the records it is shown for (the password and the host follow-ups)', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const slug = `wsv-${run}`;
  const fields = [
    { key: 'asset', label: 'Asset', type: 'text', role: 'name' }, { key: 'state', label: 'State', type: 'text', role: 'status' }, { key: 'kind', label: 'Kind', type: 'text' },
    { key: 'vault', label: 'Password managed in vault', type: 'boolean' },
    { key: 'root_pw', label: 'Root Password', type: 'password', showIf: { key: 'vault', value: false } },
    { key: 'hosted_on', label: 'Hosted On', type: 'text', showIf: { key: 'kind', value: 'VM' } },
  ];
  const cfg = { fields, form: { sections: [{ id: 's1', title: 'All', columns: 1, items: fields.map((x) => ({ key: x.key })) }] }, table: { columns: [{ key: 'asset' }], filters: [], pageSize: 25, sort: { key: 'asset', order: 'asc' } } };
  const p = ok(await api('POST', '/pages', { token: S.admin, body: { slug, title: `WS Visible ${run}`, kind: 'records', config: cfg } }), 201);
  try {
    const add = (name, status, data, secret) => Q(`INSERT INTO inventory_records (page_id, data, secrets, vm_name, ip_address, server_status, os_type, location) VALUES ($1,$2,$3,$4,$5,$6,'Ubuntu 22.04','Visible-Only')`,
      [p.id, JSON.stringify({ asset: name, state: status, ...data }), JSON.stringify(secret ? { root_pw: `v1:${SENT}` } : {}), name, `10.77.0.${++add.n}`, status]);
    add.n = 0;
    await add('v-phys-vault', 'Active', { kind: 'Physical', vault: true }, false);        // password hidden, host hidden: nothing is missing
    await add('v-phys-nopw', 'Active', { kind: 'Physical', vault: false }, false);        // password shown and missing: counted
    await add('v-phys-pw', 'Active', { kind: 'Physical', vault: false }, true);           // password saved: not counted
    await add('v-vm-nohost', 'Active', { kind: 'VM', vault: true, hosted_on: '' }, false); // host shown and empty: counted; password hidden
    await add('v-vm-host', 'Active', { kind: 'VM', vault: true, hosted_on: 'esx-9' }, false);
    await add('v-vm-unset', 'Active', { kind: 'VM' }, false);                             // vault never set: "false" applies, so the password is shown and missing; the host is empty: counted
    await add('v-vm-off', 'Inactive', { kind: 'VM', vault: true, hosted_on: '' }, false);   // not Active: the host is not counted
    await add('v-na', 'NA', { kind: 'Physical', vault: false }, false);                   // out of scope
    // counted in this process (the server may be sharing figures it counted a few seconds ago, before this page existed): the raw figures, then a saved week read through the API
    const { collect } = require('../src/services/weeklyStatus/collect');
    const mine = async () => (await collect()).pages.find((x) => x.slug === slug);
    const pg = await mine();
    assert.equal(pg.scope_total, 7); assert.deepEqual([pg.follow_ups.password, pg.follow_ups.host], [{ missing: 2 }, { missing: 2 }], JSON.stringify(pg.follow_ups));
    const saved = await svc.saveSnapshot({ weekDate: '2033-03-03', source: 'manual', user: { full_name: 'In Process', role: 'admin' } });
    try {
      const a = dataOf(ok(await WS(S.su, 'GET', `/?snapshot=${saved.snapshot.id}&pages=${slug}`), 200), 'assets-inventory');
      assert.deepEqual(a.follow_ups.filter((x) => x.key !== 'name_conflicts').map((x) => [x.key, x.count]), [['no_password', 2], ['missing_host', 2]], JSON.stringify(a.follow_ups));
      assert.ok(!JSON.stringify(a).includes(SENT) && !JSON.stringify(saved).includes('v1:'));
    } finally { await svc.deleteSnapshot(saved.snapshot.id); }
    // the condition is met by nobody (everything in the vault, nothing a VM): no password and no host applies to any record, so nothing is missing
    await Q("UPDATE inventory_records SET data = jsonb_set(jsonb_set(data, '{vault}', 'true'), '{kind}', '\"Physical\"'), secrets = '{}' WHERE page_id = $1", [p.id]);
    const none = await mine(); assert.deepEqual([none.follow_ups.password, none.follow_ups.host], [{ missing: 0 }, { missing: 0 }]);
  } finally {
    await Q('DELETE FROM inventory_records WHERE page_id = $1', [p.id]);
    ok(await api('DELETE', `/pages/${p.id}?confirm=${slug}`, { token: S.admin }), 200, 'delete the page');
  }
});

// ------------------------------------------------------------------------------------------------ the live figures are shared, never per user
test('report: the raw figures of the live report are shared for a few seconds and still filtered for each reader', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const cacheOn = process.env.WEEKLY_STATUS_CACHE_MS !== '0';
  // a restricted reader and a full reader, back to back and in the other order: each sees exactly their own pages, whichever of them filled the cache
  for (const order of [['lim', 'su'], ['su', 'lim'], ['noa', 'lim', 'su']]) {
    const out = {};
    for (const who of order) out[who] = ok(await WS(S[who], 'GET', '/'), 200);
    for (const who of order) {
      const text = JSON.stringify(out[who]);
      if (who === 'lim') { assert.deepEqual(out.lim.pages.map((x) => x.slug), [S.slug.A]); for (const leak of ['Bravo-Only', 'Charlie-Only', S.title.B, S.title.C]) assert.ok(!text.includes(leak), `"${leak}" leaked to the restricted reader`); }
      if (who === 'su') assert.ok(text.includes('Alpha-Only') && text.includes('Bravo-Only'), 'the full reader sees every page');
    }
  }
  // the figures themselves are the same as a count made now (the cache returns the same thing, not something else)
  const e = expectFor(['A', 'B', 'C']); const live = await reportOf(S.su); assert.equal(dataOf(live, 'assets-inventory').scope_total, e.scope);
  if (cacheOn) { const x = ok(await WS(S.su, 'GET', '/'), 200); const y = ok(await WS(S.admin, 'GET', '/'), 200); assert.equal(x.generated_at, y.generated_at, 'two readers within the time limit share one count'); }
});

// ------------------------------------------------------------------------------------------------ the figures from Endpoint Central (injected) and its time limit
test('endpoint central: ManageEngine figures from Endpoint Central (MAC, then name, then IP), our own checks for the rest', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const { collect } = require('../src/services/weeklyStatus/collect'); const { buildView } = require('../src/services/weeklyStatus/view');
  const appA = RECS.filter((r) => r.page === 'A' && inScope(r) && applicable(r));
  const [r0, r1, r2, r3, r4] = appA;
  // r0: matched on MAC (EC says Live), r1: on the host name (Down), r2: on the IP (Live), r3: matched but status Unknown (our check decides), r4: not in EC
  const agents = [
    { name: 'something-else', ip_address: '10.9.9.9', mac_address: 'aa:bb:cc:00:aa:00', status: 'Live' },
    { name: `${r1.name}.corp.local`, ip_address: null, mac_address: '', status: 'Down' },
    { name: 'nothing', ip_address: ipOf(r2), mac_address: null, status: 'Live' },
    { name: r3.name, ip_address: null, mac_address: null, status: 'Unknown' },
  ];
  await Q('UPDATE inventory_records SET mac_address = $2 WHERE id = $1', [r0.id, 'AA:BB:CC:00:AA:00']);
  try {
    const raw = await collect({ loadAgents: async () => agents });
    assert.equal(raw.me_source, 'endpoint-central');
    const base = await collect({ loadAgents: async () => null }); assert.equal(base.me_source, 'agent-checks');
    const pageRaw = (x) => x.pages.find((p) => p.slug === S.slug.A).patching;
    // what EC changes on page A: r0 healthy, r1 down, r2 healthy, r3 and r4 as our own check says; the other records, not known to EC, are "not installed" (EC answered) unless installed locally
    const exp = appA.reduce((acc, r) => {
      const ec = r === r0 ? 'healthy' : r === r1 ? 'down' : r === r2 ? 'healthy' : null; const local = r.me;
      const st = ec || (local && local.error ? 'failed' : local && local.installed ? 'installed' : 'not_installed');
      return { managed: acc.managed + (st === 'healthy' || st === 'installed' ? 1 : 0), waiting: acc.waiting };
    }, { managed: 0, waiting: 0 });
    assert.deepEqual([pageRaw(raw).managed, pageRaw(raw).waiting], [exp.managed, exp.waiting], 'EC answered: nobody is "waiting"');
    assert.ok(pageRaw(base).waiting > 0, 'our own checks alone: some are waiting');
    assert.equal(pageRaw(raw).applicable, pageRaw(base).applicable);
    const v = buildView(raw, { allowedSlugs: [S.slug.A], selectedSlugs: [], can: () => true });
    assert.equal(v.data.patching.source, 'endpoint-central');
  } finally { await Q('UPDATE inventory_records SET mac_address = NULL WHERE id = $1', [r0.id]); }
});

test('endpoint central: unconfigured or silent is "agent-checks" within the time limit, never an error', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const { loadEndpointCentralAgents } = require('../src/services/weeklyStatus/collect');
  assert.equal(await loadEndpointCentralAgents({ timeoutMs: 300 }), null, 'not configured');
  // configured, but the server never answers: after the time limit the answer is null
  const sockets = new Set(); const server = net.createServer((s) => { sockets.add(s); s.on('error', () => {}); }); await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || require('crypto').randomBytes(32).toString('hex');
  const { encrypt } = require('../src/utils/crypto');
  await Q(`INSERT INTO app_settings (key, value) VALUES ('endpoint_central', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [JSON.stringify({ base_url: `http://127.0.0.1:${server.address().port}`, auth_mode: 'apikey', api_key_enc: encrypt('k'), verify_ssl: true, api_prefix: '/api/1.4' })]);
  try {
    const t0 = Date.now(); const got = await loadEndpointCentralAgents({ timeoutMs: 600 }); const took = Date.now() - t0;
    assert.equal(got, null); assert.ok(took >= 500 && took < 5000, `gave up after ${took} ms`);
    const raw = await require('../src/services/weeklyStatus/collect').collect({ loadAgents: () => loadEndpointCentralAgents({ timeoutMs: 400 }) });
    assert.equal(raw.me_source, 'agent-checks', 'the report falls back silently');
  } finally {
    await Q("DELETE FROM app_settings WHERE key = 'endpoint_central'");
    for (const s of sockets) s.destroy(); await new Promise((r) => server.close(r));
  }
});

// ------------------------------------------------------------------------------------------------ the audit log
test('audit: every write is audited with ids and sizes; the text of a section is never logged', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  await sleep(600);   // the audit is written after the answer
  const rows = await Q("SELECT action, entity, entity_id, details FROM audit_logs WHERE entity LIKE 'weekly_status_%' ORDER BY id");
  const entities = new Set(rows.map((r) => r.entity)); for (const e of ['weekly_status_section', 'weekly_status_snapshot', 'weekly_status_settings']) assert.ok(entities.has(e), `${e} is audited`);
  const actions = new Set(rows.map((r) => `${r.entity}:${r.action}`));
  for (const a of ['weekly_status_section:create', 'weekly_status_section:update', 'weekly_status_section:delete', 'weekly_status_section:reorder', 'weekly_status_snapshot:create', 'weekly_status_snapshot:replace', 'weekly_status_snapshot:delete', 'weekly_status_settings:update']) assert.ok(actions.has(a), `${a} is audited`);
  const all = JSON.stringify(rows);
  assert.ok(!all.includes(SENT), 'the text of a section, its title and the planted secrets are not in the audit log');
  assert.ok(!/Heading|new text|Renamed|Ticketing renamed|Added later/.test(all), 'no title or text of any section');
  const upd = rows.find((r) => r.entity === 'weekly_status_section' && r.action === 'update'); assert.deepEqual(Object.keys(upd.details).sort(), ['changed', 'content_length', 'title_length']); assert.ok(upd.entity_id);
  const cre = rows.find((r) => r.entity === 'weekly_status_section' && r.action === 'create'); assert.deepEqual(Object.keys(cre.details).sort(), ['auto_type', 'content_length', 'kind', 'title_length']);
  const snap = rows.find((r) => r.entity === 'weekly_status_snapshot' && r.action === 'create' && r.details.source === 'manual'); assert.deepEqual(Object.keys(snap.details).sort(), ['replaced', 'sections', 'size_bytes', 'source', 'week_date']); assert.ok(snap.details.size_bytes > 100);
  const repl = rows.find((r) => r.entity === 'weekly_status_snapshot' && r.action === 'replace');
  assert.deepEqual(Object.keys(repl.details).sort(), ['replaced', 'replaced_snapshot', 'sections', 'size_bytes', 'source', 'week_date'], 'a replace says what it replaced');
  assert.deepEqual(Object.keys(repl.details.replaced_snapshot).sort(), ['id', 'saved_at', 'saved_by', 'source']);
  assert.deepEqual([repl.details.replaced_snapshot.id, repl.details.replaced_snapshot.source, repl.details.replaced_snapshot.saved_by], [S.replacedId, 'manual', 'WS Writer']);
  const auto = rows.find((r) => r.entity === 'weekly_status_snapshot' && r.details.source === 'auto'); assert.ok(auto, 'the automatic save is audited too'); assert.deepEqual(Object.keys(auto.details).sort(), ['sections', 'size_bytes', 'source', 'week_date']);
  const who = await Q("SELECT user_email FROM audit_logs WHERE entity = 'weekly_status_snapshot' AND action = 'delete' LIMIT 1"); assert.ok(who[0].user_email);
});

// ------------------------------------------------------------------------------------------------ a page that is deleted afterwards
test('snapshots: a snapshot never shows a page that has since been deleted, to anybody', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const slug = `wsd-${run}`;
  const p = ok(await api('POST', '/pages', { token: S.admin, body: { slug, title: `WS Delta ${run}`, kind: 'records', config: cConfig() } }), 201);
  await Q("INSERT INTO inventory_records (page_id, data, secrets, vm_name, ip_address, server_status, os_type, location) VALUES ($1,'{}','{}','wsd-1','10.74.0.1','Active','Ubuntu 22.04','Delta-Only')", [p.id]);
  const now = slotOn((new Date().getDay() + 3) % 7, 8, 17, 5);
  ok(await WS(S.writer, 'PUT', '/settings', { enabled: true, day: (new Date().getDay() + 3) % 7, hour: 17 }), 200);
  let snapId;
  try { const r = await svc.checkAndSave({ now, log: () => {} }); assert.equal(r.saved, true); snapId = r.snapshot.id; } finally { ok(await WS(S.writer, 'PUT', '/settings', { enabled: false, day: 3, hour: 17 }), 200); }
  const withIt = ok(await WS(S.su, 'GET', `/?snapshot=${snapId}`), 200); assert.ok(withIt.pages.some((x) => x.slug === slug) && JSON.stringify(withIt).includes('Delta-Only'), 'the superadmin sees it while the page exists');
  ok(await api('DELETE', `/pages/${p.id}?confirm=${slug}`, { token: S.admin }), 200);
  const without = ok(await WS(S.su, 'GET', `/?snapshot=${snapId}`), 200);
  assert.ok(!without.pages.some((x) => x.slug === slug) && !JSON.stringify(without).includes('Delta-Only') && !JSON.stringify(without).includes(`WS Delta`), 'nobody can open a deleted page: not even the superadmin sees it in a snapshot');
  assert.equal(dataOf(without, 'assets-inventory').scope_total, dataOf(withIt, 'assets-inventory').scope_total - 1, 'the rest of the snapshot is unchanged: only the deleted page\'s one record is gone (other suites may have left pages in this database)');
});

// ------------------------------------------------------------------------------------------------ the schema and the seed, applied again
test('restart: applying the schema again changes nothing, and sections the team deleted are not brought back', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const ensureSchema = require('../src/bootstrap/ensureSchema');
  const snaps = await Q('SELECT id FROM weekly_status_snapshots ORDER BY id'); const secs = await Q('SELECT id, key, title FROM weekly_status_sections ORDER BY sort_order, id');
  await ensureSchema(); await ensureSchema();
  assert.deepEqual(await Q('SELECT id FROM weekly_status_snapshots ORDER BY id'), snaps, 'snapshots are untouched'); assert.deepEqual(await Q('SELECT id, key, title FROM weekly_status_sections ORDER BY sort_order, id'), secs, 'sections too');
  assert.equal((await Q("SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'trg_weekly_status_snapshots_guard'"))[0].n, 1, 'one guard trigger');
  // the team deletes every section: a restart does not put the 15 back
  for (const s of (await WS(S.writer, 'GET', '/sections')).json.sections) ok(await WS(S.writer, 'DELETE', `/sections/${s.id}`), 200);
  assert.equal((await WS(S.writer, 'GET', '/sections')).json.sections.length, 0);
  await ensureSchema();
  assert.equal((await WS(S.writer, 'GET', '/sections')).json.sections.length, 0, 'still none after a restart');
  // the seed itself only ever fills an EMPTY table
  const one = ok(await WS(S.writer, 'POST', '/sections', { title: 'the only one', kind: 'manual' }), 201);
  assert.equal(await svc.seedDefaultSections(), 0, 'a table that has a section is never seeded');
  assert.equal((await WS(S.writer, 'GET', '/sections')).json.sections.length, 1);
  ok(await WS(S.writer, 'DELETE', `/sections/${one.id}`), 200);
});

// ------------------------------------------------------------------------------------------------ cleanup
test('cleanup: everything this suite planted is removed and the 15 default sections are back (the suite can run again on the same database)', { skip: SKIP }, async (t) => {
  if (!ready(t)) return;
  const slugs = Object.values(S.slug);
  await Q('DELETE FROM me_agent_status WHERE source = ANY($1)', [slugs]); await Q('DELETE FROM nessus_status WHERE source = ANY($1)', [slugs]);
  for (const k of ['A', 'B', 'C']) ok(await api('DELETE', `/pages/${S[`pid${k}`]}?confirm=${S.slug[k]}`, { token: S.admin }), 200, `delete page ${k}`);
  await Q('DELETE FROM vmware_servers WHERE name = $1', [`ws-vc-${run}`]); await Q('DELETE FROM proxmox_servers WHERE name = $1', [`ws-pve-${run}`]);
  await Q('DELETE FROM migration_projects WHERE name = ANY($1)', [[S.migName, `WS Inactive ${run}`]]);
  for (const s of (await WS(S.su, 'GET', '/snapshots')).json.snapshots) ok(await WS(S.su, 'DELETE', `/snapshots/${s.id}`), 200, 'delete snapshot');
  await Q("DELETE FROM app_settings WHERE key = 'weekly_status_deleted_slots'");   // (deleting automatic snapshots notes their dates)
  await Q('DELETE FROM users WHERE email LIKE $1', [`ws%-${run}@example.com`]);
  for (const id of Object.values(S.roleId)) ok(await api('DELETE', `/roles/${id}`, { token: S.su }), 200, 'delete role');
  assert.equal(await svc.seedDefaultSections(), 15, 'the empty table is filled with the defaults again');
  ok(await WS(S.su, 'PUT', '/settings', { enabled: true, day: 3, hour: 17, report_title: 'Infrastructure & Compliance Snapshot', team_label: 'Server Team - Weekly Report' }), 200, 'default settings');
  assert.equal((await Q("SELECT count(*)::int AS n FROM inventory_pages WHERE slug = ANY($1)", [slugs]))[0].n, 0);
  assert.equal((await Q('SELECT count(*)::int AS n FROM weekly_status_snapshots'))[0].n, 0);
  assert.equal((await WS(S.su, 'GET', '/sections')).json.sections.length, 15);
});
