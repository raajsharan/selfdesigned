// Unit tests of the figures behind the Overview Dashboard (services/overviewDashboard): no database, no server.
//   npm run test:overview-pure
const test = require('node:test');
const assert = require('node:assert/strict');
const svc = require('../src/services/overviewDashboard');

const pages = new Map([[1, { slug: 'a', title: 'Alpha Servers' }], [2, { slug: 'c', title: 'Charlie Appliances' }]]);
// page_id, status, os, location, department, patching, n, patched, n_checked, n_installed, m_checked, m_installed, both
const row = (o) => ({ page_id: 1, status: 'Active', os: 'Windows Server 2019', location: 'Boston', department: 'IT', patching: 'Manual', n: 1, patched: 0, n_checked: 0, n_installed: 0, m_checked: 0, m_installed: 0, both: 0, ...o });

test('pct: one decimal, null when there is nothing to divide by', () => {
  assert.equal(svc.pct(1, 3), 33.3);
  assert.equal(svc.pct(2, 3), 66.7);
  assert.equal(svc.pct(0, 5), 0);
  assert.equal(svc.pct(5, 5), 100);
  assert.equal(svc.pct(0, 0), null);
  assert.equal(svc.pct(3, 0), null);
});

test('isHost: ESXi and Proxmox VE hosts are hypervisor hosts; Photon OS and appliances are not', () => {
  for (const os of ['VMware ESXi 7.0', 'ESXi', 'Proxmox VE 8', 'VMware vSphere']) assert.equal(svc.isHost(os), true, os);
  for (const os of ['VMware Photon OS', 'Virtual Appliance', 'VMware vCenter Server Appliance', 'Windows Server 2022', 'Ubuntu 22.04', '', null, undefined, 'Not set']) assert.equal(svc.isHost(os), false, String(os));
});

test('ranked: biggest first, ties by name, the rest folded into "Everything else"', () => {
  const m = new Map([['b', 5], ['a', 5], ['c', 1], ['d', 9], ['e', 2]]);
  assert.deepEqual(svc.ranked(m).map((r) => r.name), ['d', 'a', 'b', 'e', 'c']);
  const top = svc.ranked(m, 2);
  assert.deepEqual(top, [{ name: 'd', n: 9 }, { name: 'a', n: 5 }, { name: 'Everything else', n: 8 }]);
  assert.deepEqual(svc.ranked(m, 5).length, 5, 'no "Everything else" when nothing is left over');
  assert.deepEqual(svc.ranked(new Map()), []);
});

test('healthScore: weighted 40 / 40 / 20, a part without data is left out and the others are scaled', () => {
  assert.equal(svc.healthScore({ patching: 100, agents: 100, discovery: 100 }).score, 100);
  assert.equal(svc.healthScore({ patching: 0, agents: 0, discovery: 0 }).score, 0);
  assert.equal(svc.healthScore({ patching: 50, agents: 100, discovery: 0 }).score, Math.round((50 * 40 + 100 * 40 + 0 * 20) / 100));
  // no discovery servers: patching 50 and agents 100 weigh 40 each
  assert.equal(svc.healthScore({ patching: 50, agents: 100, discovery: null }).score, 75);
  // nothing at all: no score (never 0)
  const none = svc.healthScore({ patching: null, agents: null, discovery: null });
  assert.equal(none.score, null); assert.deepEqual(none.parts, []);
  // only one part: that part is the score
  assert.equal(svc.healthScore({ patching: 83.4, agents: null, discovery: null }).score, 83);
  const parts = svc.healthScore({ patching: 10, agents: 20, discovery: 30 }).parts;
  assert.deepEqual(parts.map((p) => [p.key, p.weight]), [['patching', 40], ['agents', 40], ['discovery', 20]]);
  assert.deepEqual(svc.HEALTH_WEIGHTS, { patching: 40, agents: 40, discovery: 20 });
});

test('states: on / off / saved / paused always add up to the total', () => {
  assert.deepEqual(svc.states({ total: 10, on: 6, off: 2, saved: 1 }), { total: 10, on: 6, off: 2, saved: 1, paused: 1 });
  assert.deepEqual(svc.states({ total: '4', on: '4', off: '0', saved: '0' }), { total: 4, on: 4, off: 0, saved: 0, paused: 0 });
  assert.equal(svc.states({ total: 0, on: 0, off: 0, saved: 0 }).paused, 0);
  assert.equal(svc.states({ total: 1, on: 2, off: 0, saved: 0 }).paused, 0, 'never negative');
});

test('fold: totals, scope, patching, status, location split by kind, decommissioned left to the caller', () => {
  const rows = [
    row({ n: 10, patched: 6, location: 'Boston' }),
    row({ n: 4, status: 'NA', patched: 4, location: 'Boston' }),                                  // out of scope: counted in the total, never in compliance
    row({ n: 3, status: 'Not in Scope', location: 'Beijing' }),
    row({ n: 5, os: 'VMware ESXi', location: 'Beijing', status: 'Active', patched: 5 }),
    row({ n: 2, os: 'Ubuntu 22.04', location: '', status: 'Inactive', patched: 1 }),
    row({ n: 7, page_id: 99, location: 'Hidden' }),                                              // a page this user may not open is not in `pages`
  ];
  const f = svc.fold(rows, pages, 30);
  assert.equal(f.T.total, 10 + 4 + 3 + 5 + 2);
  assert.equal(f.T.scope, 10 + 5 + 2, 'NA and Not in Scope are out of scope');
  assert.equal(f.T.patched, 6 + 5 + 1);
  assert.equal(f.T.hosts, 5);
  assert.equal(f.T.active, 10 + 4 * 0 + 5);
  assert.equal(f.T.windows, 10 + 4 + 3);
  assert.equal(f.T.linux, 2);
  assert.deepEqual(svc.ranked(f.by.status).map((r) => [r.name, r.n]), [['Active', 15], ['NA', 4], ['Not in Scope', 3], ['Inactive', 2]].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
  assert.equal(f.by.location.get('Hidden'), undefined, 'a page that is not in `pages` is never read');
  assert.equal(f.loc.hosts.get('Beijing'), 5);
  assert.equal(f.loc.servers.get('Boston'), 14);
  assert.equal(f.loc.all.get('Beijing'), 8);
  assert.equal(f.by.page.get('a'), 24);
});

test('fold: agent coverage counts applicable servers only and keeps a per-location split', () => {
  const rows = [
    row({ n: 10, location: 'Boston', n_checked: 10, n_installed: 8, m_checked: 10, m_installed: 6, both: 5 }),
    row({ n: 4, location: 'Beijing', os: 'Ubuntu 22.04', n_checked: 2, n_installed: 2, m_checked: 0, m_installed: 0, both: 0 }),
    row({ n: 6, os: 'VMware ESXi', location: 'Boston', n_checked: 6, n_installed: 6 }),                      // a hypervisor host: no agent applies
    row({ n: 3, page_id: 2, location: 'Boston', n_checked: 3, n_installed: 3 }),                             // on an "Appliances" page: not applicable
    row({ n: 5, status: 'NA', location: 'Boston', n_checked: 5, n_installed: 5 }),                           // out of scope
    row({ n: 2, os: 'Not set', location: 'Boston' }),                                                         // no OS: counts as Linux, as agentOs always did
  ];
  const f = svc.fold(rows, pages, 30);
  assert.equal(f.A.applicable, 10 + 4 + 2);
  assert.equal(f.A.both, 5);
  assert.deepEqual([f.A.n.installed, f.A.n.checked, f.A.m.installed, f.A.m.checked], [10, 12, 6, 10]);
  assert.equal(f.anyChecked, true);
  const boston = f.agentLocations.find((l) => l.location === 'Boston');
  assert.equal(boston.total, 12);
  assert.equal(boston.nessus.installed, 8); assert.equal(boston.nessus.pct, 66.7);
  assert.equal(boston.me.installed, 6); assert.equal(boston.me.pct, 50);
  assert.equal(f.agentLocations[0].location, 'Boston', 'the biggest location first');
  const beijing = f.agentLocations.find((l) => l.location === 'Beijing');
  assert.equal(beijing.me.pct, 0, 'never checked in this location: 0, with checked = 0 so the page can say so');
  assert.equal(beijing.me.checked, 0);
});

test('fold: with no agent check anywhere, anyChecked is false (the page then shows "not checked", not 0 %)', () => {
  const f = svc.fold([row({ n: 5 }), row({ n: 3, os: 'Ubuntu 22.04' })], pages, 30);
  assert.equal(f.anyChecked, false);
  assert.equal(f.A.applicable, 8);
});

test('fold: no rows at all', () => {
  const f = svc.fold([], pages, 30);
  assert.equal(f.T.total, 0); assert.equal(f.A.applicable, 0); assert.deepEqual(f.agentLocations, []); assert.equal(f.by.os.size, 0);
});

test('the platform definitions never select a credential column', () => {
  for (const [key, P] of Object.entries(svc.PLATFORMS)) {
    const text = JSON.stringify(P);
    assert.ok(!/password|secret|token_id|encrypted/i.test(text), `${key} must not touch a credential column`);
  }
});

test('the figures are defined once: excluded statuses are the same two as the Weekly Report', () => {
  assert.deepEqual(svc.EXCLUDED_STATUSES, ['NA', 'Not in Scope']);
});

// ------------------------------------------------------------------------------------------------ agent figures follow the pages a user may open
const agentRows = () => [
  row({ n: 10, location: 'Boston', n_checked: 10, n_installed: 8, m_checked: 9, m_installed: 6, both: 5 }),
  row({ n: 4, location: 'Beijing', os: 'Ubuntu 22.04', n_checked: 2, n_installed: 2, m_checked: 1, m_installed: 1, both: 1 }),
];

test('fold: a user who may not open the Nessus page gets no Nessus figure; coverage is the ManageEngine one', () => {
  const f = svc.fold(agentRows(), pages, 30, { nessus: false, me: true });
  assert.deepEqual([f.A.n.installed, f.A.n.checked], [0, 0], 'nothing of Nessus is counted');
  assert.deepEqual([f.A.m.installed, f.A.m.checked], [7, 10]);
  assert.equal(f.A.both, 7, 'with one agent open, "both" is that agent\'s installs');
  assert.equal(f.anyChecked, true);
  for (const l of f.agentLocations) { assert.equal(l.nessus, null, `${l.location}: no Nessus block`); assert.ok(l.me && l.me.installed >= 1); }
  assert.deepEqual(f.access, { nessus: false, me: true });
});

test('fold: a user who may not open the Software status page gets no ManageEngine figure; coverage is the Nessus one', () => {
  const f = svc.fold(agentRows(), pages, 30, { nessus: true, me: false });
  assert.deepEqual([f.A.m.installed, f.A.m.checked], [0, 0]);
  assert.deepEqual([f.A.n.installed, f.A.n.checked], [10, 12]);
  assert.equal(f.A.both, 10);
  for (const l of f.agentLocations) { assert.equal(l.me, null); assert.ok(l.nessus); }
});

test('fold: with neither agent page open nothing of either agent is counted and nothing counts as checked', () => {
  const f = svc.fold(agentRows(), pages, 30, { nessus: false, me: false });
  assert.deepEqual([f.A.n.installed, f.A.n.checked, f.A.m.installed, f.A.m.checked, f.A.both], [0, 0, 0, 0, 0]);
  assert.equal(f.anyChecked, false);
  for (const l of f.agentLocations) { assert.equal(l.me, null); assert.equal(l.nessus, null); }
  assert.equal(f.A.applicable, 14, 'how many servers an agent could be installed on is not an agent figure');
});

test('fold: both agents open (the default) is unchanged: "both" is the servers with both installed', () => {
  const f = svc.fold(agentRows(), pages, 30);
  assert.equal(f.A.both, 6);
  assert.deepEqual(f.access, { nessus: true, me: true });
});

// ------------------------------------------------------------------------------------------------ the patching target, the score shares, the error wording
test('meetsTarget: from the exact share, as the Weekly Report does, not from the rounded percentage', () => {
  // 1979 of 2200 is 89.95 %: it rounds to 90 on the page but is below a target of 90
  assert.equal(svc.pct(1979, 2200), 90);
  assert.equal(svc.meetsTarget(1979, 2200, 90), false);
  assert.equal(svc.meetsTarget(1980, 2200, 90), true);
  assert.equal(svc.meetsTarget(9, 10, 90), true);
  assert.equal(svc.meetsTarget(8999, 10000, 90), false);
  assert.equal(svc.meetsTarget(9000, 10000, 90), true);
  assert.equal(svc.meetsTarget(0, 0, 90), null, 'nothing in scope: no verdict');
  assert.equal(svc.meetsTarget(5, 5, 100), true);
});

test('healthScore: every part carries its real share of the score once the missing parts are left out', () => {
  const all = svc.healthScore({ patching: 80, agents: 60, discovery: 100 });
  assert.deepEqual(all.parts.map((p) => [p.key, p.weight, p.share]), [['patching', 40, 40], ['agents', 40, 40], ['discovery', 20, 20]]);
  const two = svc.healthScore({ patching: 80, agents: null, discovery: 100 });
  assert.deepEqual(two.parts.map((p) => [p.key, p.weight, p.share]), [['patching', 40, 67], ['discovery', 20, 33]], 'weights are nominal, shares add up to 100');
  assert.equal(two.score, Math.round((80 * 40 + 100 * 20) / 60));
  const one = svc.healthScore({ patching: null, agents: null, discovery: 70 });
  assert.deepEqual(one.parts.map((p) => [p.key, p.share]), [['discovery', 100]]);
  assert.equal(one.score, 70);
  assert.deepEqual(svc.healthScore({ patching: null, agents: null, discovery: null }), { score: null, parts: [] });
});

test('isAuthError: a rejected login is a credential problem, a server or network failure is not', () => {
  for (const text of [
    'No login saved: enter the username and password (or an API token) for this server', 'Proxmox rejected the login (HTTP 401)', 'Proxmox rejected the API token (HTTP 403)',
    'Authentication failed (incorrect user name or password)', 'login -> HTTP 401', 'Login failed: invalid credentials (HTTP 401)', 'Access is denied.',
    'The specified credentials were rejected by the server', 'HTTP 403 Forbidden', 'The user is not authorized for this operation', 'permission denied for this role',
  ]) assert.equal(svc.isAuthError(text), true, text);
  for (const text of [
    'login -> HTTP 500', 'login -> HTTP 502', 'getaddrinfo ENOTFOUND esx-401.lab.local', 'Nothing answers on dc-403: not on SSH (22) or WinRM (5985, 5986)', 'login -> HTTP 503', 'connect ECONNREFUSED 10.0.0.1:8006', 'timed out after 15000 ms', 'getaddrinfo ENOTFOUND pve.example.com',
    'unable to verify the first certificate: unknown certificate authority', 'Cannot reach 192.168.85.121:8006: the connection was refused', '', null, undefined,
  ]) assert.equal(svc.isAuthError(text), false, String(text));
});
