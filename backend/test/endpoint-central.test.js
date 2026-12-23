// Endpoint Central: status mapping, custom group sync, throttle, staged computers and permissions, against a fake EC server.
//   npm run test:ec
// Needs PostgreSQL (backend/.env credentials). It creates a throw-away database, applies the schema there and drops it
// afterwards, so the real inventory database is never touched.
const path = require('path');
const http = require('http');
const test = require('node:test');
const assert = require('node:assert/strict');

const SCRATCH = `ec_test_${process.pid}_${Date.now().toString(36)}`;
process.env.DB_NAME = SCRATCH;                     // set first: dotenv never overrides a value that is already set
delete process.env.DATABASE_URL;
require('dotenv').config({ path: path.join(__dirname, '../.env') });
process.env.DB_NAME = SCRATCH;

const { Client } = require('pg');
const express = require('express');
const jwt = require('jsonwebtoken');

const dbConn = { host: process.env.DB_HOST || 'localhost', port: parseInt(process.env.DB_PORT, 10) || 5432, user: process.env.DB_USER, password: process.env.DB_PASSWORD };
const NOW = Date.UTC(2026, 9, 30, 11, 2, 0);

// ---- the fake Endpoint Central -------------------------------------------------------------------------------------
const COMPUTERS = [
  { resource_id: 101, full_name: 'WEB-01.corp.local', ip_address: '10.0.0.1', mac_address: 'AA-BB-CC-00-00-01', os_platform: 1, os_name: 'Windows Server 2022', live_status: 1, agent_install_status: 22, agent_version: '11.4.2', branch_office_name: 'HQ', agent_last_contact_time: String(NOW) },
  { resource_id: 102, computer_name: 'DB-01', ip_address: '10.0.0.2', mac_address: '--', os_platform: 3, computer_live_status: 3, agent_install_status: 29, agent_version: '--', branch_office_name: 'HQ', agent_last_contact_time: '--' },
  { resource_id: 103, full_name: 'LAP-07', ip_address: '10.0.1.7', os_platform: 1, live_status: 2, installation_status: 21, branch_office_name: 'Remote', agent_last_contact_time: NOW - 9 * 86400000 },
];
// computers EC keeps in its "Inactive State" (managed_status 68, the Staged Computers view), and a managed one (61) beside them
const INACTIVE = [
  { resource_id: 201, computer_name: 'INACT-01', ip_address: '10.2.0.1', mac_address: 'AA-BB-CC-00-02-01', os_platform: 1, os_name: 'Windows 10 Pro', live_status: 2, agent_install_status: 22, agent_version: '11.4.2528.01', branch_office_name: 'HQ', agent_last_contact_time: NOW - 5 * 86400000, managed_status: 68, domain_name: 'corp.local' },
  { resource_id: 202, computer_name: 'INACT-02', ip_address: '10.2.0.2', os_platform: 3, live_status: 3, agent_install_status: 22, managed_status: 68 },
  { resource_id: 203, computer_name: 'KEEP-03', ip_address: '10.2.0.3', os_platform: 1, live_status: 1, agent_install_status: 22, managed_status: 61 },
  { resource_id: 204, computer_name: 'INACT-04', ip_address: '10.2.0.4', os_platform: 1, live_status: 3, agent_install_status: 22, managed_status: '68' },   // a status sent as text still counts
  { resource_id: 205, computer_name: 'SDP-05', ip_address: '10.2.0.5', os_platform: 1, live_status: 1, agent_install_status: 22, managed_status: 65 },
  { resource_id: 206, computer_name: 'OFF-06', ip_address: '10.2.0.6', os_platform: 3, live_status: 3, agent_install_status: 23, managed_status: 62 },
];
const GROUPS = () => ([
  { cg_id: 1, cg_name: 'Servers', cg_type: 'Static', cg_category: 'Computer', domain_name: 'corp.local', created_on: 1000, modified_on: 2000 },
  { cg_id: 2, cg_name: 'Laptops', cg_type: 'Static Unique', cg_category: 'Computer', domain_name: 'corp.local', created_on: 1000, modified_on: 2000 },
  { cg_id: 3, cg_name: 'Windows boxes', cg_type: 'Dynamic', cg_category: 'Computer', domain_name: 'corp.local', created_on: 1000, modified_on: 2000 },
  { cg_id: 4, cg_name: 'Helpdesk users', cg_type: 'Users', cg_category: 'User', domain_name: 'corp.local', created_on: 1000, modified_on: 2000 },
]);
const MEMBERS = {
  Servers: [{ resourceId: 101, name: 'WEB-01', domainName: 'corp.local', osPlatform: 1 }, { resourceId: 102, name: 'DB-01', domainName: 'corp.local', osPlatform: 3 }],
  Laptops: [{ resourceId: 103, name: 'LAP-07', domainName: 'corp.local', osPlatform: 1 }],
};

const fake = { groups: GROUPS(), apd: [], apdStatus: 200, limit: null, stamps: [], calls: {}, headers: {}, noGroups: false, approvalShape: null, approvalRows: null, approvalCap: 0, stagedComputersStatus: 200, infoCap: 0, plainStatus: null, delay: 0, inactive: false, server: null, url: '' };
const count = (k) => { fake.calls[k] = (fake.calls[k] || 0) + 1; };
const resetCalls = () => { fake.calls = {}; fake.stamps = []; };
const send = (res, status, body, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(body === undefined ? '' : JSON.stringify(body)); };

function overLimit() {
  if (!fake.limit) return false;
  const now = Date.now(); fake.stamps = fake.stamps.filter((t) => now - t < fake.limit.windowMs);
  if (fake.stamps.length >= fake.limit.max) { count('429'); return true; }
  fake.stamps.push(now); return false;
}

function startFake() {
  fake.server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x'); const p = u.pathname;
    if (p.endsWith('/desktop/authentication')) return send(res, 200, {});
    if (p === '/api/1.4/som/computers') {
      count('computers'); fake.headers.computers = req.headers.authorization;
      let list = fake.inactive ? [...COMPUTERS, ...INACTIVE] : COMPUTERS;
      if (fake.odd) list = [...list, { resource_id: 301, computer_name: 'ODD-01', ip_address: '10.3.0.1', os_platform: 9, live_status: 1, agent_install_status: 99, managed_status: 70 }];   // codes we have no word for
      if (fake.plainStatus !== null) list = list.map((c) => (c.managed_status === undefined ? { ...c, managed_status: fake.plainStatus } : c));   // a build that reports the status on every computer
      const reply = () => send(res, 200, { message_response: { computers: u.searchParams.get('page') === '1' ? list : [], total: list.length } });
      return fake.delay ? setTimeout(reply, fake.delay) : reply();
    }
    if (p === '/api/1.4/customgroup/getCGList') {
      if (overLimit()) return send(res, 429, { error: 'too many calls' });
      count('list');
      if (fake.noGroups) return send(res, 204);
      return send(res, 200, { message_response: { getcglist: { response: { result: { cg_list: fake.groups } } } } });
    }
    if (p === '/api/1.4/customgroup/getCGDetails') {
      if (overLimit()) return send(res, 429, { error: 'too many calls' });
      count('details'); const name = u.searchParams.get('cgName'); const g = fake.groups.find((x) => (x.cg_name || x.group_name) === name);
      if (!g || name === 'Ghost') return send(res, 500, {});
      const result = g.cg_type === 'Dynamic' ? { criteriaPattern: '1 and 2', criteriaList: [{ column: 'OS', value: 'Windows' }] } : { groupMembers: MEMBERS[name] || [] };
      return send(res, 200, { message_response: { getcgdetails: { response: { result } } } });
    }
    if (p === '/api/1.3/patch/apdTaskListdetails') {
      if (overLimit()) return send(res, 429, { error: 'too many calls' });
      count('apd');
      if (fake.apdStatus !== 200) return send(res, fake.apdStatus, { message: 'not found' });
      return send(res, 200, { message_response: { limit: 25, total: fake.apd.length, apdtasklistdetails: fake.apd } });
    }
    if (p === '/dcapi/som/approval/computers-info') {
      if (overLimit()) return send(res, 429, { error: 'too many calls' });
      count('staged'); fake.headers.staged = req.headers.accept; fake.headers.stagedStatus = u.searchParams.get('approvalStatus');
      if (fake.approvalRows) {   // rows of mixed status, one computer twice, and a total that is EC's own count
        const cap = fake.approvalCap || 1e9; const pg = Number(u.searchParams.get('page'));   // a build that caps the page size sends short pages
        return send(res, 200, { total: String(fake.approvalRows.total), page: String(pg), computerInfo: fake.approvalRows.rows.slice((pg - 1) * cap, pg * cap) });
      }
      if (fake.approvalShape === 'docs') {   // the shape in EC's API reference: total, page, computerInfo[] with camelCase keys, "--" for a missing value
        return send(res, 200, { total: '1', page: u.searchParams.get('page'), computerInfo: u.searchParams.get('page') === '1' ? [{ approvalStatus: '3', resourceID: '7001', computerName: 'CAMEL-PC', computerFullName: 'CORP\\CAMEL-PC', fqdn: '--', ipAddress: '10.5.5.5', macAddress: 'AA:BB:CC:00:00:05', osName: 'Windows 11 Enterprise', domainName: 'corp.local', remoteOfficeName: 'HQ', dbAddedTime: String(NOW), dbUpdatedTime: String(NOW + 1000) }] : [] });
      }
      return send(res, 200, { totalRecords: 1, computers: u.searchParams.get('page') === '1' ? [{ computer_name: 'NEW-PC', ip_address: '10.9.9.9', mac_address: '--', os_platform: 1, discovered_time: NOW }] : [] });
    }
    if (p === '/dcapi/som/computersInfo') {
      if (overLimit()) return send(res, 429, { error: 'too many calls' });
      count('stagedComputers'); fake.headers.stagedComputers = req.headers.accept; fake.headers.stagedQuery = u.search;
      if (fake.stagedComputersStatus !== 200) return send(res, fake.stagedComputersStatus, { error_description: 'no such API' });
      const all = [
        { managedStatus: 68, computerId: '8001', computerName: 'STAGED-01', computerFullName: 'STAGED-01', ipAddress: '10.7.7.1', macAddress: 'AA:BB:CC:00:07:01', osName: 'Windows 10 Pro', osPlatform: 'Windows', liveStatus: 'down', lastContactTime: String(NOW - 3 * 86400000), domainName: 'corp.local', remoteOfficeName: 'HQ', agentVersion: '11.4.2528.01.W', installationStatus: 'Installed Successfully', installationStatusCode: 22 },
        { managedStatus: 68, computerId: '8002', computerName: 'STAGED-02', ipAddress: '--', macAddress: '--', osPlatform: '3', liveStatus: 'unknown', lastContactTime: 'Feb 8, 2023 02:51 PM' },
        { managedStatus: 62, computerId: '8004', computerName: 'GONE-01', ipAddress: '10.7.7.4', liveStatus: 'unknown', installationStatus: 'Uninstalled Successfully' },   // not managed, but not staged either
        { managedStatus: 61, computerId: '8003', computerName: 'MANAGED-ONE', ipAddress: '10.7.7.3', liveStatus: 'up' },
      ];
      if (fake.odd) all.push({ managedStatus: 68, computerId: '8005', computerName: 'STAGED-TEXTCODE', installationStatus: '21' }, { managedStatus: 68, computerId: '8006', computerName: 'STAGED-ODDCODE', installationStatusCode: 77 }, { managedStatus: 70, computerId: '8007', computerName: 'WEIRD-70' });
      const order = ['MANAGED-ONE', 'GONE-01', 'STAGED-01', 'STAGED-02', 'STAGED-TEXTCODE', 'STAGED-ODDCODE', 'WEIRD-70']; all.sort((x, y) => order.indexOf(x.computerName) - order.indexOf(y.computerName));
      const cap = fake.infoCap || 1e9; const pg = Number(u.searchParams.get('page'));
      return send(res, 200, all.slice((pg - 1) * cap, pg * cap), { 'X-Total-Count': String(all.length) });
    }
    return send(res, 404, {});
  });
  return new Promise((r) => fake.server.listen(0, '127.0.0.1', () => { fake.url = `http://127.0.0.1:${fake.server.address().port}`; r(); }));
}

// ---- setup ------------------------------------------------------------------------------------------------------------
const S = {};
const admin = async (sql) => { const c = new Client({ ...dbConn, database: 'postgres' }); await c.connect(); try { await c.query(sql); } finally { await c.end(); } };
const call = async (method, url, { token, body } = {}) => {
  const r = await fetch(S.base + '/api' + url, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let json = null; try { json = JSON.parse(t); } catch { /* empty */ } return { status: r.status, json, headers: r.headers };
};
const waitIdle = async () => { for (let i = 0; i < 200; i++) { if (!S.groups.progress().running) return; await new Promise((r) => setTimeout(r, 50)); } throw new Error('sync did not finish'); };

test.before(async () => {
  await admin(`CREATE DATABASE "${SCRATCH}"`);
  S.db = require('../src/config/db');
  await require('../src/bootstrap/ensureSchema')();
  S.svc = require('../src/services/endpointCentralService');
  S.groups = require('../src/services/ecGroupService');
  S.throttle = require('../src/services/ecThrottle');
  await startFake();
  await S.svc.saveConfig({ base_url: fake.url, auth_mode: 'apikey', api_key: 'secret-key-123', verify_ssl: false });

  await S.db.query("INSERT INTO roles (name, pages, can_write) VALUES ('ec_reader', '[\"endpoint-central\"]', FALSE)");
  const mk = async (email, role) => { const { rows } = await S.db.query('INSERT INTO users (email, full_name, password_hash, role) VALUES ($1,$1,$2,$3) RETURNING id', [email, 'x', role]); return jwt.sign({ sub: rows[0].id }, process.env.JWT_SECRET, { algorithm: 'HS256' }); };
  S.viewer = await mk('v@t', 'viewer'); S.reader = await mk('r@t', 'ec_reader'); S.manager = await mk('m@t', 'asset_manager');

  const app = express(); app.use(express.json()); app.use('/api', require('../src/routes')); app.use(require('../src/middleware/errorHandler'));
  S.http = http.createServer(app); await new Promise((r) => S.http.listen(0, '127.0.0.1', r)); S.base = `http://127.0.0.1:${S.http.address().port}`;
});

test.after(async () => {
  S.http?.close(); fake.server?.close(); fake.server?.closeAllConnections?.(); S.http?.closeAllConnections?.();
  if (S.db) await S.db.pool.end();
  await admin(`DROP DATABASE IF EXISTS "${SCRATCH}" WITH (FORCE)`);
});

const freshGroups = async () => { await S.db.query('DELETE FROM ec_custom_groups'); fake.groups = GROUPS(); fake.noGroups = false; fake.limit = null; resetCalls(); S.groups._setThrottle(S.throttle.createThrottle({ max: 1000, windowMs: 1000 })); };
const sync = async (opts) => S.groups.startSync(opts).finished;

// ---- tests ------------------------------------------------------------------------------------------------------------
test('status codes map exactly and "--" becomes null', () => {
  const [a, b, c] = COMPUTERS.map((x) => S.svc.mapComputer(x));
  assert.equal(b.status, 'Unknown'); assert.equal(b.live_status, 3);
  assert.equal(b.agent_install_text, 'Installation failed'); assert.equal(b.agent_install_status, 29);
  assert.equal(b.mac_address, null); assert.equal(b.agent_version, null); assert.equal(b.last_contact, null);
  assert.equal(a.status, 'Live'); assert.equal(a.agent_install_text, 'Installed'); assert.equal(a.os_platform, 'Windows'); assert.equal(a.last_contact, new Date(NOW).toISOString());
  assert.equal(c.status, 'Down'); assert.equal(c.agent_install_text, 'Yet to install'); assert.equal(S.svc.mapComputer({ os_platform: 3 }).os_platform, 'Linux');
  assert.equal(S.svc.mapComputer({ os_platform: 2 }).os_platform, 'Mac'); assert.equal(S.svc.mapComputer({ os_platform: 0 }).os_platform, 'Unknown');
  for (const [code, text] of [[21, 'Yet to install'], [22, 'Installed'], [23, 'Uninstalled'], [24, 'Yet to uninstall'], [29, 'Installation failed']]) assert.equal(S.svc.mapComputer({ agent_install_status: code }).agent_install_text, text);
});

test('first sync: one list call and one details call per computer group, Users groups skipped', async () => {
  await freshGroups();
  const r = await sync();
  assert.equal(fake.calls.list, 1); assert.equal(fake.calls.details, 3); assert.equal(r.calls, 4); assert.deepEqual(r.errors, []);
  const { rows } = await S.db.query('SELECT name, member_count, criteria, members_synced_at FROM ec_custom_groups ORDER BY group_id');
  assert.equal(rows.length, 4);
  assert.equal(rows[0].member_count, 2); assert.equal(rows[1].member_count, 1);
  assert.equal(rows[3].members_synced_at, null);                     // Users group: never fetched
});

test('a dynamic group keeps its rule and has no member count', async () => {
  const { rows } = await S.db.query("SELECT member_count, criteria FROM ec_custom_groups WHERE name = 'Windows boxes'");
  assert.equal(rows[0].member_count, null); assert.equal(rows[0].criteria.pattern, '1 and 2'); assert.equal(rows[0].criteria.list[0].column, 'OS');
  assert.equal((await S.db.query('SELECT COUNT(*)::int AS n FROM ec_group_members WHERE group_id = 3')).rows[0].n, 0);
});

test('second sync with nothing changed makes one call; one changed group two; forced all', async () => {
  resetCalls(); await sync();
  assert.equal(fake.calls.list, 1); assert.equal(fake.calls.details || 0, 0);
  fake.groups[0].modified_on = 9999; resetCalls(); await sync();
  assert.equal(fake.calls.list, 1); assert.equal(fake.calls.details, 1);
  resetCalls(); await sync({ force: true });
  assert.equal(fake.calls.list, 1); assert.equal(fake.calls.details, 3);
});

test('a group deleted in EC disappears with its members; HTTP 204 means no groups', async () => {
  fake.groups = fake.groups.filter((g) => g.cg_name !== 'Laptops'); await sync();
  assert.equal((await S.db.query("SELECT COUNT(*)::int AS n FROM ec_custom_groups WHERE name = 'Laptops'")).rows[0].n, 0);
  assert.equal((await S.db.query('SELECT COUNT(*)::int AS n FROM ec_group_members WHERE group_id = 2')).rows[0].n, 0);
  fake.noGroups = true; await sync();
  assert.equal((await S.db.query('SELECT COUNT(*)::int AS n FROM ec_custom_groups')).rows[0].n, 0);
});

test('with the throttle a 3-calls-per-1.5s EC never answers 429', async () => {
  await freshGroups();
  fake.limit = { max: 3, windowMs: 1500 }; S.groups._setThrottle(S.throttle.createThrottle({ max: 3, windowMs: 1600 }));
  const r = await sync();
  assert.equal(fake.calls['429'] || 0, 0); assert.equal(r.stopped, null); assert.deepEqual(r.errors, []); assert.equal(r.synced, 3);
});

test('without the throttle EC answers 429 and the sync stops with a clear message', async () => {
  await freshGroups();
  fake.limit = { max: 3, windowMs: 1500 };
  const r = await sync();
  assert.ok(fake.calls['429'] >= 1); assert.match(r.stopped, /rate limiting.*5 minutes/i); assert.ok(r.synced < 3);
});

test('a single failing group is recorded and the sync carries on', async () => {
  await freshGroups();
  fake.groups.push({ cg_id: 9, cg_name: 'Ghost', cg_type: 'Static', cg_category: 'Computer', modified_on: 1 });   // details answer 404
  const r = await sync();
  assert.equal(r.errors.length, 1); assert.equal(r.errors[0].group, 'Ghost'); assert.equal(r.synced, 3); assert.equal(r.stopped, null);
});

test('the staged call sends the vendor Accept header and the approval status', async () => {
  resetCalls();
  const r = await call('GET', '/endpoint-central/staged?status=3', { token: S.manager });
  assert.equal(r.status, 200); assert.equal(fake.headers.staged, 'application/approvalComputersRes.v1+json'); assert.equal(fake.headers.stagedStatus, '3');
  assert.equal(r.headers.get('x-ec-total'), null);                    // this answer carries no total: no header, so no warning in the tab
  assert.equal(r.json[0].name, 'NEW-PC'); assert.equal(r.json[0].mac_address, null); assert.equal(r.json[0].approval_status, 'Pending'); assert.equal(typeof r.json[0].in_inventory, 'boolean');
  await call('GET', '/endpoint-central/staged?status=3', { token: S.manager });
  assert.equal(fake.calls.staged, 1);                                 // the second request is served from the 60 s cache
  assert.equal((await call('GET', '/endpoint-central/staged?status=9', { token: S.manager })).status, 400);
});

test('the approval list reads the camelCase fields EC documents (total, computerInfo[], resourceID, computerName, ipAddress ...)', async () => {
  fake.approvalShape = 'docs';
  try {
    const r = await call('GET', '/endpoint-central/staged?status=3&refresh=1', { token: S.manager });
    assert.equal(r.status, 200); assert.equal(r.json.length, 1);
    const x = r.json[0];
    assert.equal(x.resource_id, 7001); assert.equal(x.name, 'CAMEL-PC'); assert.equal(x.ip_address, '10.5.5.5'); assert.equal(x.mac_address, 'AA:BB:CC:00:00:05');
    assert.equal(x.os, 'Windows 11 Enterprise'); assert.equal(x.domain, 'corp.local'); assert.equal(x.branch_office, 'HQ'); assert.equal(x.discovered_at, new Date(NOW).toISOString()); assert.equal(x.approval_status, 'Pending');
    assert.equal(r.headers.get('x-ec-total'), '1');                      // EC's own count for the filter travels with the list
  } finally { fake.approvalShape = null; await call('GET', '/endpoint-central/staged?status=3&refresh=1', { token: S.manager }); }
});

const approvalRow = (id, name, status, extra = {}) => ({ approvalStatus: status, resourceID: id === null ? undefined : String(id), computerName: name, ipAddress: '10.6.6.' + ((id || 0) % 200), macAddress: '--', ...extra });
const resetApproval = async () => { fake.approvalRows = null; fake.approvalCap = 0; for (const st of [3, 2]) await call('GET', `/endpoint-central/staged?status=${st}&refresh=1`, { token: S.manager }); };

test('the approval list keeps only what EC marks pending, shows a computer once, and reports EC\'s own total only when it is about this list', async () => {
  fake.approvalRows = { total: 16, rows: [approvalRow(1, 'P-01', '3'), approvalRow(2, 'P-02', '3'), approvalRow(2, 'P-02', '3'), approvalRow(3, 'APPROVED-03', '1'), approvalRow(4, 'DENIED-04', '2'), { resourceID: '5', computerName: 'NO-STATUS-05' }] };
  try {
    const r = await call('GET', '/endpoint-central/staged?status=3&refresh=1', { token: S.manager });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.map((x) => x.name), ['P-01', 'P-02', 'NO-STATUS-05']);   // the approved and the denied one are not waiting; P-02 came twice
    assert.equal(r.headers.get('x-ec-total'), null);                                  // rows of other statuses came too: EC ignored the filter, so its total says nothing about this list
    const denied = await call('GET', '/endpoint-central/staged?status=2&refresh=1', { token: S.manager });
    assert.deepEqual(denied.json.map((x) => x.name), ['DENIED-04', 'NO-STATUS-05']); assert.equal(denied.json[0].approval_status, 'Denied');
    fake.approvalRows = { total: 2, rows: [approvalRow(1, 'P-01', '3'), approvalRow(2, 'P-02', '3')] };   // an answer that honoured the filter: its total is shown
    const clean = await call('GET', '/endpoint-central/staged?status=3&refresh=1', { token: S.manager });
    assert.deepEqual(clean.json.map((x) => x.name), ['P-01', 'P-02']); assert.equal(clean.headers.get('x-ec-total'), '2');
  } finally { await resetApproval(); }
});

test('the approval list tells one computer from another by id, then MAC, then name, and never merges computers that have none of them', async () => {
  fake.approvalRows = { total: 9, rows: [
    approvalRow(null, 'NOID-A', '3', { macAddress: 'AA:00:00:00:00:01' }), approvalRow(null, 'NOID-A-AGAIN', '3', { macAddress: 'AA:00:00:00:00:01' }),   // no id, same MAC: one computer
    approvalRow(null, 'NOID-B', '3'), approvalRow(null, 'NOID-B', '3'),                                                                              // no id, no MAC, same name: one computer
    approvalRow(11, 'TWIN', '3'), approvalRow(12, 'TWIN', '3'),                                                                                      // same name, different ids: two computers
    { approvalStatus: '3' }, { approvalStatus: '3' },                                                                                                // nothing to tell them apart: both stay
  ] };
  try {
    const r = await call('GET', '/endpoint-central/staged?status=3&refresh=1', { token: S.manager });
    assert.deepEqual(r.json.map((x) => x.name), ['NOID-A', 'NOID-B', 'TWIN', 'TWIN', null, null]);
  } finally { await resetApproval(); }
});

test('the approval list pages on until EC\'s own total is reached, also when EC sends short pages', async () => {
  fake.approvalCap = 2; fake.approvalRows = { total: 5, rows: [1, 2, 3, 4, 5].map((i) => approvalRow(i, 'P-0' + i, '3')) };
  try {
    resetCalls();
    const r = await call('GET', '/endpoint-central/staged?status=3&refresh=1', { token: S.manager });
    assert.deepEqual(r.json.map((x) => x.name), ['P-01', 'P-02', 'P-03', 'P-04', 'P-05']); assert.equal(fake.calls.staged, 3); assert.equal(r.headers.get('x-ec-total'), '5');
  } finally { await resetApproval(); }
});

test('Staged Computers are the ones in EC\'s Inactive State (managed_status 68) of the computer list; the Managed tab leaves them out and keeps 62 and 65', async () => {
  fake.inactive = true; resetCalls();
  try {
    const r = await call('GET', '/endpoint-central/staged-computers?refresh=1', { token: S.manager });
    assert.equal(r.status, 200); assert.equal(r.json.source, 'computers'); assert.equal(r.json.note, null); assert.equal(fake.calls.stagedComputers || 0, 0);     // the plain list had them: List Computers is not asked
    assert.deepEqual(r.json.rows.map((x) => x.name), ['INACT-01', 'INACT-02', 'INACT-04']);                                                                       // INACT-04's status came as the text "68"
    const a = r.json.rows[0];
    assert.equal(a.resource_id, 201); assert.equal(a.ip_address, '10.2.0.1'); assert.equal(a.mac_address, 'AA-BB-CC-00-02-01'); assert.equal(a.os, 'Windows 10 Pro'); assert.equal(a.domain, 'corp.local'); assert.equal(a.branch_office, 'HQ');
    assert.equal(a.status, 'Down'); assert.equal(a.managed_status, 68); assert.equal(a.managed_text, 'Inactive'); assert.equal(a.install_text, 'Installed'); assert.equal(typeof a.in_inventory, 'boolean');
    assert.equal(r.json.listed, 9);
    assert.deepEqual(r.json.by_status, [{ code: 61, label: 'Managed', count: 1 }, { code: 62, label: 'Not managed', count: 1 }, { code: 65, label: 'Managed by SDP', count: 1 }, { code: 68, label: 'Inactive', count: 3 }, { code: null, label: 'Not reported', count: 3 }]);
    const m = await call('GET', '/endpoint-central?refresh=1', { token: S.manager });                                            // Managed Computers: everything but the inactive three
    assert.deepEqual(m.json.rows.map((c) => c.name).sort(), ['DB-01', 'KEEP-03', 'LAP-07', 'OFF-06', 'SDP-05', 'WEB-01.corp.local']); assert.equal(m.json.summary.total, 6);
  } finally { fake.inactive = false; await call('GET', '/endpoint-central?refresh=1', { token: S.manager }); await call('GET', '/endpoint-central/staged-computers?refresh=1', { token: S.manager }); }
});

test('Staged Computers: with no status on the plain list, List Computers is asked; only status 68 is staged, the tally says what EC listed, and long lists are paged by X-Total-Count', async () => {
  resetCalls();
  const r = await call('GET', '/endpoint-central/staged-computers?refresh=1', { token: S.manager });
  assert.equal(r.status, 200); assert.equal(fake.headers.stagedComputers, 'application/somComputersInfo.v1+json');
  assert.match(fake.headers.stagedQuery, /size=500/); assert.doesNotMatch(fake.headers.stagedQuery, /isManaged/);          // no filter: every computer, so the tally is the whole picture
  assert.equal(r.json.source, 'computersInfo'); assert.equal(r.json.note, null); assert.deepEqual(r.json.rows.map((x) => x.name), ['STAGED-01', 'STAGED-02']);   // GONE-01 (62) and MANAGED-ONE (61) are not staged
  assert.equal(r.json.listed, 4); assert.deepEqual(r.json.by_status, [{ code: 61, label: 'Managed', count: 1 }, { code: 62, label: 'Not managed', count: 1 }, { code: 68, label: 'Inactive', count: 2 }]);
  const a = r.json.rows[0];
  assert.equal(a.resource_id, 8001); assert.equal(a.ip_address, '10.7.7.1'); assert.equal(a.mac_address, 'AA:BB:CC:00:07:01'); assert.equal(a.os, 'Windows 10 Pro'); assert.equal(a.domain, 'corp.local');
  assert.equal(a.status, 'Down'); assert.equal(a.live_status, 2); assert.equal(a.last_contact, new Date(NOW - 3 * 86400000).toISOString()); assert.equal(a.branch_office, 'HQ');
  assert.equal(a.managed_status, 68); assert.equal(a.managed_text, 'Inactive'); assert.equal(a.agent_version, '11.4.2528.01.W'); assert.equal(a.install_text, 'Installed'); assert.equal(typeof a.in_inventory, 'boolean');   // install code 22 reads as on the Managed tab
  const b = r.json.rows[1];                                                                // "--" is a missing value; a platform code names the OS; text times are read too; no code: EC's own words
  assert.equal(b.ip_address, null); assert.equal(b.mac_address, null); assert.equal(b.os, 'Linux'); assert.equal(b.status, 'Unknown'); assert.equal(b.last_contact, new Date('Feb 8, 2023 02:51 PM').toISOString()); assert.equal(b.install_text, null);
  await call('GET', '/endpoint-central/staged-computers', { token: S.manager });
  assert.equal(fake.calls.stagedComputers, 1);                                              // the second request is served from the cache
  fake.infoCap = 2; resetCalls();                                                           // EC sends two a page; the staged ones are on the second page
  try {
    const p = await call('GET', '/endpoint-central/staged-computers?refresh=1', { token: S.manager });
    assert.deepEqual(p.json.rows.map((x) => x.name), ['STAGED-01', 'STAGED-02']); assert.equal(p.json.listed, 4); assert.equal(fake.calls.stagedComputers, 2);
  } finally { fake.infoCap = 0; await call('GET', '/endpoint-central/staged-computers?refresh=1', { token: S.manager }); }
});

test('Staged Computers: a plain list that reports statuses but none inactive stands when List Computers cannot be read, and the failure comes back as a note', async () => {
  fake.plainStatus = 61; fake.stagedComputersStatus = 404;
  try {
    const r = await call('GET', '/endpoint-central/staged-computers?refresh=1', { token: S.manager });
    assert.equal(r.status, 200); assert.deepEqual(r.json.rows, []); assert.equal(r.json.source, 'computers'); assert.equal(r.json.listed, 3);
    assert.deepEqual(r.json.by_status, [{ code: 61, label: 'Managed', count: 3 }]); assert.match(r.json.note, /11\.4\.2528\.01/);
  } finally { fake.plainStatus = null; fake.stagedComputersStatus = 200; await call('GET', '/endpoint-central?refresh=1', { token: S.manager }); await call('GET', '/endpoint-central/staged-computers?refresh=1', { token: S.manager }); }
});

test('Staged Computers: a plain list that reports statuses but none inactive is checked against List Computers, which may hold them', async () => {
  fake.plainStatus = 61;
  try {
    const r = await call('GET', '/endpoint-central/staged-computers?refresh=1', { token: S.manager });
    assert.equal(r.status, 200); assert.equal(r.json.source, 'computersInfo'); assert.equal(r.json.note, null); assert.deepEqual(r.json.rows.map((x) => x.name), ['STAGED-01', 'STAGED-02']);
  } finally { fake.plainStatus = null; await call('GET', '/endpoint-central?refresh=1', { token: S.manager }); await call('GET', '/endpoint-central/staged-computers?refresh=1', { token: S.manager }); }
});

test('every status Endpoint Central sends as a code reads as a word, also a code we have no word for', async () => {
  fake.odd = true; fake.plainStatus = 61;
  try {
    const m = await call('GET', '/endpoint-central?refresh=1', { token: S.manager });
    const odd = m.json.rows.find((c) => c.name === 'ODD-01');
    assert.equal(odd.agent_install_text, 'Unknown (99)'); assert.equal(odd.os_platform, 'Unknown');                       // an unknown agent code and an unknown OS platform are words, not numbers
    const s = await call('GET', '/endpoint-central/staged-computers?refresh=1', { token: S.manager });
    assert.equal(s.json.source, 'computersInfo');
    const byName = Object.fromEntries(s.json.rows.map((r) => [r.name, r]));
    assert.equal(byName['STAGED-TEXTCODE'].install_text, 'Yet to install');                                              // the code "21" sent as the text
    assert.equal(byName['STAGED-ODDCODE'].install_text, 'Unknown (77)');                                                 // a code EC sent that we do not know
    assert.equal(byName['STAGED-ODDCODE'].managed_text, 'Inactive');
    assert.deepEqual(s.json.by_status.map((x) => x.label), ['Managed', 'Not managed', 'Inactive', 'Unknown status (70)']);   // no label is a bare number
    for (const r of s.json.rows) for (const k of ['managed_text', 'install_text', 'os', 'status']) assert.ok(r[k] === null || !/^\d+$/.test(String(r[k])), `${r.name} ${k} is not a bare number`);
  } finally { fake.odd = false; fake.plainStatus = null; await call('GET', '/endpoint-central?refresh=1', { token: S.manager }); await call('GET', '/endpoint-central/staged-computers?refresh=1', { token: S.manager }); }
});

test('a Refresh that forces the Managed and the Staged tab at once reads the computer list from EC once', async () => {
  fake.delay = 300;
  try {
    resetCalls();
    const [a, b] = await Promise.all([call('GET', '/endpoint-central?refresh=1', { token: S.manager }), call('GET', '/endpoint-central/staged-computers?refresh=1', { token: S.manager })]);
    assert.equal(a.status, 200); assert.equal(b.status, 200); assert.equal(fake.calls.computers, 1);
    await call('GET', '/endpoint-central?refresh=1', { token: S.manager });                  // a later forced read is a new read
    assert.equal(fake.calls.computers, 2);
  } finally { fake.delay = 0; }
});

test('Staged Computers: an Endpoint Central without the API says which build is needed; access follows the Endpoint Central page', async () => {
  fake.stagedComputersStatus = 404;
  try {
    const r = await call('GET', '/endpoint-central/staged-computers?refresh=1', { token: S.manager });
    assert.equal(r.status, 400); assert.match(r.json.error || r.json.message || JSON.stringify(r.json), /11\.4\.2528\.01/);
  } finally { fake.stagedComputersStatus = 200; }
  assert.equal((await call('GET', '/endpoint-central/staged-computers', { token: S.viewer })).status, 403);   // no access to the Endpoint Central page
  assert.equal((await call('GET', '/endpoint-central/staged-computers')).status, 401);
  assert.equal((await call('GET', '/endpoint-central/staged-computers?refresh=1', { token: S.reader })).status, 200);
});

test('permissions: no page access is 403; syncing needs write access; non-numeric group ids are rejected', async () => {
  assert.equal((await call('GET', '/endpoint-central', { token: S.viewer })).status, 403);
  assert.equal((await call('GET', '/endpoint-central/groups', { token: S.viewer })).status, 403);
  assert.equal((await call('GET', '/endpoint-central/groups', { token: S.reader })).status, 200);
  assert.equal((await call('POST', '/endpoint-central/groups/sync', { token: S.reader, body: {} })).status, 403);
  assert.equal((await call('GET', '/endpoint-central/groups/abc/members', { token: S.reader })).status, 400);
  await freshGroups();
  const started = await call('POST', '/endpoint-central/groups/sync', { token: S.manager, body: {} });
  assert.equal(started.status, 202);
  await waitIdle();
  assert.equal(S.groups.progress().last.synced, 3);
});

test('a second sync request while one runs is 409', async () => {
  await freshGroups();
  fake.limit = { max: 3, windowMs: 1500 }; S.groups._setThrottle(S.throttle.createThrottle({ max: 1, windowMs: 400 }));
  assert.equal((await call('POST', '/endpoint-central/groups/sync', { token: S.manager, body: {} })).status, 202);
  assert.equal((await call('POST', '/endpoint-central/groups/sync', { token: S.manager, body: {} })).status, 409);
  await waitIdle();
});

test('computers carry their group names, filtering by group returns only members, and EC is asked once per 60 s', async () => {
  await freshGroups(); await sync(); resetCalls();
  const all = await call('GET', '/endpoint-central?refresh=1', { token: S.manager });   // one forced read; the requests below are served from its cache
  assert.equal(all.status, 200); assert.equal(all.json.total, 3); assert.equal(all.json.groups_synced, true);
  const byName = Object.fromEntries(all.json.rows.map((c) => [c.name, c.groups.map((g) => g.name)]));
  assert.deepEqual(byName['WEB-01.corp.local'], ['Servers']);       // matched by resource id
  assert.deepEqual(byName['DB-01'], ['Servers']); assert.deepEqual(byName['LAP-07'], []);   // Laptops is Static Unique, not Static: not shown
  assert.deepEqual(all.json.summary, { total: 3, live: 1, down: 1, unknown: 1, not_installed: 1, failed: 1 });
  assert.deepEqual(all.json.offices, ['HQ', 'Remote']);
  const servers = await call('GET', '/endpoint-central?group=1', { token: S.manager });
  assert.deepEqual(servers.json.rows.map((c) => c.name).sort(), ['DB-01', 'WEB-01.corp.local']);
  const none = await call('GET', '/endpoint-central?group=none', { token: S.manager });
  assert.deepEqual(none.json.rows.map((c) => c.name), ['LAP-07']);   // its only group, Laptops, is Static Unique and not shown
  assert.equal((await call('GET', '/endpoint-central?live=3', { token: S.manager })).json.rows[0].name, 'DB-01');
  assert.equal((await call('GET', '/endpoint-central?q=lap', { token: S.manager })).json.total, 1);
  assert.equal(fake.calls.computers, 1);
  assert.equal(fake.headers.computers, 'secret-key-123');
});

test('the Groups column shows only static groups, whichever field EC puts the word Static in', async () => {
  const two = [{ resourceId: 101, name: 'WEB-01', domainName: 'corp.local', osPlatform: 1 }, { resourceId: 102, name: 'DB-01', domainName: 'corp.local', osPlatform: 3 }];
  Object.assign(MEMBERS, { 'Static A': [two[0]], 'Dynamic B': [two[0]], 'Unique C': two, 'Static users': [two[0]] });
  try {
    await freshGroups();
    // the shape in EC's API reference: group_type is "Computers" or "Users", group_category is the Static / Dynamic column of EC's own list
    fake.groups = [
      { group_id: 11, group_name: 'Static A', group_type: 'Computers', group_category: 'Static', domain_name: 'corp.local', modified_on: 1 },
      { group_id: 12, group_name: 'Dynamic B', group_type: 'Computers', group_category: 'Dynamic', domain_name: 'corp.local', modified_on: 1 },
      { group_id: 13, group_name: 'Unique C', group_type: 'Computers', group_category: 'Static Unique', domain_name: 'corp.local', modified_on: 1 },
      { group_id: 14, group_name: 'Static users', group_type: 'Users', group_category: 'Static', domain_name: 'corp.local', modified_on: 1 },
    ];
    await sync();
    const names = Object.fromEntries((await call('GET', '/endpoint-central', { token: S.manager })).json.rows.map((c) => [c.name, c.groups.map((g) => g.name)]));
    assert.deepEqual(names['WEB-01.corp.local'], ['Static A']);   // also a member of Dynamic B, Unique C and a users group: none of those show
    assert.deepEqual(names['DB-01'], []);                          // only in Unique C
    const flags = Object.fromEntries((await call('GET', '/endpoint-central/groups', { token: S.reader })).json.groups.map((g) => [g.name, g.static]));
    assert.deepEqual(flags, { 'Static A': true, 'Dynamic B': false, 'Unique C': false, 'Static users': false });
    assert.equal((await call('GET', '/endpoint-central?group=11', { token: S.manager })).json.total, 1);
    assert.equal((await call('GET', '/endpoint-central?group=12', { token: S.manager })).json.total, 0);
    assert.equal((await call('GET', '/endpoint-central?group=none', { token: S.manager })).json.total, 2);   // DB-01 and LAP-07 have no static group

    // the older field names, with the word Static in the type field
    await freshGroups(); await sync();
    const old = Object.fromEntries((await call('GET', '/endpoint-central/groups', { token: S.reader })).json.groups.map((g) => [g.name, g.static]));
    assert.deepEqual(old, { Servers: true, Laptops: false, 'Windows boxes': false, 'Helpdesk users': false });
    const rows = (await call('GET', '/endpoint-central', { token: S.manager })).json.rows;
    assert.deepEqual(rows.filter((c) => c.groups.length).map((c) => c.name).sort(), ['DB-01', 'WEB-01.corp.local']);
  } finally {
    for (const k of ['Static A', 'Dynamic B', 'Unique C', 'Static users']) delete MEMBERS[k];
  }
});

test('the Groups column also shows the APD jobs that apply through a computer\'s static groups, and a failing APD list never breaks the tab', async () => {
  const apd = require('../src/utils/ecApd');
  // pure matching: the task's own name or a name in a target field, comma lists and { name } objects, a task with no name is dropped
  assert.equal(apd.mapTask({ total_target: 3 }), null);
  assert.deepEqual(apd.mapTask({ task_name: ' Patch A ', task_id: 5, target_names: 'Servers, Laptops', targets: [{ name: 'Edge' }] }).targets.sort(), ['edge', 'laptops', 'servers']);
  const ix = apd.indexTasks([apd.mapTask({ task_name: 'Servers', task_id: 1 }), apd.mapTask({ task_name: 'Monthly', task_id: 2, target: 'servers' }), apd.mapTask({ task_name: 'Other', task_id: 3 })]);
  assert.deepEqual(apd.jobsFor(ix, [{ name: 'SERVERS ' }]).map((j) => j.name), ['Monthly', 'Servers']);
  assert.deepEqual(apd.jobsFor(ix, [{ name: 'Nothing' }]), []);

  try {
    await freshGroups(); await sync();
    fake.apd = [
      { task_name: 'Servers', task_id: 7, collection_status: 'Completed', total_target: 2 },        // named like the group
      { task_name: 'Monthly patch', task_id: 8, target_names: ['Servers'] },                       // names the group as its target
      { task_name: 'Unrelated', task_id: 9, total_target: '--' },
      { task_name: 'Windows boxes', task_id: 10 },                                                   // a dynamic group: not shown, so neither is its job
      { task_name: 'Laptops', task_id: 11 },                                                         // Static Unique group: not shown either
    ];
    fake.apdStatus = 200;
    const r = await call('GET', '/endpoint-central?refresh=1', { token: S.manager });
    const jobs = Object.fromEntries(r.json.rows.map((c) => [c.name, c.apd_jobs.map((j) => j.name)]));
    assert.deepEqual(jobs['WEB-01.corp.local'], ['Monthly patch', 'Servers']);
    assert.deepEqual(jobs['DB-01'], ['Monthly patch', 'Servers']);
    assert.deepEqual(jobs['LAP-07'], []);
    assert.deepEqual(r.json.apd, { tasks: 5, matched: 2, error: null });
    assert.equal(r.json.rows.find((c) => c.name === 'DB-01').groups.map((g) => g.name).join(), 'Servers');

    // EC without the APD list (cloud) or a failing call: no jobs, an explanation, and the computers still list
    fake.apdStatus = 404;
    const gone = await call('GET', '/endpoint-central?refresh=1', { token: S.manager });
    assert.equal(gone.status, 200); assert.equal(gone.json.total, 3);
    assert.ok(/does not offer/.test(gone.json.apd.error)); assert.equal(gone.json.apd.tasks, 0);
    assert.deepEqual(gone.json.rows.map((c) => c.apd_jobs.length), [0, 0, 0]);
    fake.apdStatus = 500;
    const broken = await call('GET', '/endpoint-central?refresh=1', { token: S.manager });
    assert.equal(broken.status, 200); assert.equal(broken.json.total, 3); assert.ok(broken.json.apd.error);
  } finally { fake.apd = []; fake.apdStatus = 200; }
});

test('the API key is never returned to the browser', async () => {
  const cfg = await S.svc.getConfig();
  assert.equal(JSON.stringify(cfg).includes('secret-key-123'), false); assert.equal(cfg.has_api_key, true);
  const { rows } = await S.db.query("SELECT value::text AS v FROM app_settings WHERE key = 'endpoint_central'");
  assert.equal(rows[0].v.includes('secret-key-123'), false);
});
