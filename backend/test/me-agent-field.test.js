// The "ManageEngine Agent" field of every records page: the one state rule shared with ME Status, the read-only system field, and the sync that keeps it current.
//   npm run test:me-field
// Part 1 needs nothing (no database, no network). Part 2 starts the REAL backend (server.js) on a throw-away database, with a fake Endpoint Central on a local port, and drives
// the API; it creates and drops its own database (a name that starts with inv_), so the real inventory database is never touched, and it is skipped when PostgreSQL cannot be
// reached (credentials from backend/.env). Ports: free ones, or ME_FIELD_TEST_BACKEND_PORT / ME_FIELD_TEST_EC_PORT.
const path = require('path');
const fs = require('fs');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');
const test = require('node:test');
const assert = require('node:assert/strict');

const SCRATCH = `inv_mefield_${process.pid}_${Date.now().toString(36)}`;
process.env.DB_NAME = SCRATCH;                       // set first: dotenv never overrides a value that is already set
delete process.env.DATABASE_URL;
require('dotenv').config({ path: path.join(__dirname, '../.env') });
process.env.DB_NAME = SCRATCH;
process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');   // the same keys in this process and in the server it starts
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
const SUPER = { email: 'sa@example.com', password: 'Test1234Pass' };

const meState = require('../src/services/meAgentState');
const pageSvc = require('../src/services/pageService');
const weekly = require('../src/services/weeklyStatus/agents');

// ===================================================================================================================== Part 1: pure
const agent = (o) => ({ name: null, ip_address: null, mac_address: null, status: 'Live', agent_version: '11', last_contact: null, ...o });
const asset = (o) => ({ source: 'srv', os_type: 'Windows Server 2019', hostname: null, vm_name: null, ip_address: null, mac_address: null, local_installed: null, local_checked_at: null, local_error: null, ...o });
const TITLES = new Map([['srv', 'Servers'], ['appliances', 'Appliances'], ['boxes', 'Boxes']]);
const stateOf = (a, agents, error = null) => meState.agentStateOf(a, { index: meState.agentIndex(agents), error, titles: TITLES }).state;

test('the words are the ones ME Status shows, one per state', () => {
  const src = fs.readFileSync(path.join(__dirname, '../../frontend/src/pages/MEStatus/index.jsx'), 'utf8');
  const block = src.slice(src.indexOf('const STATES = {'), src.indexOf('};', src.indexOf('const STATES = {')));
  const page = Object.fromEntries([...block.matchAll(/^\s*(\w+): \{ label: '([^']+)'/gm)].map((m) => [m[1], m[2]]));
  assert.ok(Object.keys(page).length >= 6, 'read the labels of the ME Status page');
  for (const [state, label] of Object.entries(page)) {
    if (state === 'vulnerable') { assert.equal(meState.STATE_WORD[state], undefined, 'the server never produces "vulnerable"'); continue; }
    assert.equal(meState.STATE_WORD[state], label, `state ${state}`);
  }
  assert.deepEqual(Object.keys(meState.STATE_WORD).sort(), ['down', 'failed', 'healthy', 'installed', 'not_applicable', 'not_checked', 'not_installed']);
  assert.equal(meState.STATE_WORD.not_applicable, 'Not applicable');
  assert.equal(new Set(Object.values(meState.STATE_WORD)).size, 7, 'seven different words');
});

test('state rule: the table of cases', () => {
  const live = agent({ name: 'web1.corp.local', mac_address: 'AA-BB-CC-00-00-01', ip_address: '10.0.0.1' });
  const down = agent({ name: 'db1', ip_address: '10.0.0.2', status: 'Down' });
  const unk = agent({ name: 'unk1', ip_address: '10.0.0.3', status: 'Unknown' });
  const ec = [live, down, unk];
  const cases = [
    ['EC live, matched by MAC', asset({ mac_address: 'aa:bb:cc:00:00:01' }), ec, null, 'healthy'],
    ['EC live, matched by host name (FQDN of EC, short name here)', asset({ hostname: 'web1' }), ec, null, 'healthy'],
    ['EC live, matched by VM name', asset({ vm_name: 'WEB1' }), ec, null, 'healthy'],
    ['EC live, matched by IP', asset({ ip_address: '10.0.0.1' }), ec, null, 'healthy'],
    ['EC down', asset({ hostname: 'db1' }), ec, null, 'down'],
    ['EC live wins over a failed local check', asset({ hostname: 'web1', local_error: 'ssh failed' }), ec, null, 'healthy'],
    ['EC down wins over a local "installed"', asset({ hostname: 'db1', local_installed: true }), ec, null, 'down'],
    ['EC unknown + local installed', asset({ hostname: 'unk1', local_installed: true }), ec, null, 'installed'],
    ['EC unknown + local failed', asset({ hostname: 'unk1', local_error: 'timeout' }), ec, null, 'failed'],
    ['EC unknown + local error AND installed: the error wins', asset({ hostname: 'unk1', local_installed: true, local_error: 'x' }), ec, null, 'failed'],
    ['EC unknown + a local check that found nothing', asset({ hostname: 'unk1', local_checked_at: new Date() }), ec, null, 'not_installed'],
    ['EC unknown + no local check, EC answered', asset({ hostname: 'unk1' }), ec, null, 'not_installed'],
    ['not in EC + local installed', asset({ hostname: 'nobody', local_installed: true }), ec, null, 'installed'],
    ['not in EC + local failed', asset({ hostname: 'nobody', local_error: 'x' }), ec, null, 'failed'],
    ['not in EC, nothing stored, EC answered', asset({ hostname: 'nobody' }), ec, null, 'not_installed'],
    ['EC unreachable + nothing stored: not checked', asset({ hostname: 'web1' }), [], 'Endpoint Central returned HTTP 500', 'not_checked'],
    ['EC unreachable + a stored check that found nothing', asset({ hostname: 'web1', local_checked_at: new Date() }), [], 'down', 'not_installed'],
    ['EC unreachable + local installed', asset({ hostname: 'web1', local_installed: true }), [], 'down', 'installed'],
    ['EC unreachable + local failed', asset({ hostname: 'web1', local_error: 'x' }), [], 'down', 'failed'],
    ['EC not configured is the same as unreachable', asset({}), [], 'Endpoint Central is not configured or the session has expired', 'not_checked'],
    ['ESXi host: not applicable, whatever EC says', asset({ os_type: 'VMware ESXi', hostname: 'web1' }), ec, null, 'not_applicable'],
    ['Proxmox VE host', asset({ os_type: 'Proxmox VE 8', hostname: 'web1' }), ec, null, 'not_applicable'],
    ['appliance by OS type', asset({ os_type: 'Virtual Appliance', hostname: 'web1' }), ec, null, 'not_applicable'],
    ['appliance by page name', asset({ source: 'appliances', hostname: 'web1' }), ec, null, 'not_applicable'],
    ['not applicable even with a local check', asset({ os_type: 'ESXi 8.0', local_installed: true }), ec, null, 'not_applicable'],
    ['Photon OS is a Linux', asset({ os_type: 'VMware Photon OS', hostname: 'web1' }), ec, null, 'healthy'],
    ['Hyper-V host takes the agent', asset({ os_type: 'Hyper-V', hostname: 'web1' }), ec, null, 'healthy'],
    ['an unknown OS type counts as Linux', asset({ os_type: null, hostname: 'web1' }), ec, null, 'healthy'],
  ];
  for (const [what, a, agents, error, want] of cases) assert.equal(stateOf(a, agents, error), want, what);
});

test('matching: MAC, then host name, then VM name, then IP; blank keys never match', () => {
  const byMac = agent({ name: 'one', mac_address: '11:22:33:44:55:66', status: 'Down' });
  const byHost = agent({ name: 'two', status: 'Live' });
  const byVm = agent({ name: 'three', status: 'Unknown' });
  const byIp = agent({ name: 'four', ip_address: '10.1.1.4', status: 'Down' });
  const ec = [byMac, byHost, byVm, byIp];
  const idx = meState.agentIndex(ec);
  assert.equal(idx.find(asset({ mac_address: '11-22-33-44-55-66', hostname: 'two' })), byMac, 'MAC before host name');
  assert.equal(idx.find(asset({ hostname: 'two', vm_name: 'three', ip_address: '10.1.1.4' })), byHost, 'host name before VM name and IP');
  assert.equal(idx.find(asset({ vm_name: 'three', ip_address: '10.1.1.4' })), byVm, 'VM name before IP');
  assert.equal(idx.find(asset({ ip_address: '10.1.1.4' })), byIp, 'IP last');
  assert.equal(idx.find(asset({ hostname: 'nobody' })), null);
  // a computer with no name, MAC or IP of its own must not be "found" by a record that has none either (Weekly Status never matched on a blank key)
  const blank = meState.agentIndex([agent({ name: null, mac_address: '--:--', ip_address: null, status: 'Live' })]);
  assert.equal(blank.find(asset({})), null);
  assert.equal(blank.find(asset({ vm_name: 'x' })), null);
  // the later computer wins when two share a key, as before
  const dup = meState.agentIndex([agent({ name: 'twin', status: 'Down' }), agent({ name: 'TWIN.corp.local', status: 'Live' })]);
  assert.equal(dup.find(asset({ hostname: 'twin' })).status, 'Live');
});

test('the same answer as the Weekly Status copy of the rule, over a generated set of assets', () => {
  let seed = 12345; const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const NAMES = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', ''];
  const STATUS = ['Live', 'Down', 'Unknown'];
  const agents = []; for (let i = 0; i < 12; i++) agents.push(agent({ name: NAMES[rnd(7)] ? `${NAMES[rnd(6)]}${rnd(3) ? '.corp.local' : ''}` : null, ip_address: rnd(3) ? `10.0.0.${rnd(10)}` : null, mac_address: rnd(3) ? `AA:00:00:00:00:0${rnd(8)}` : null, status: STATUS[rnd(3)] }));
  let compared = 0;
  for (const ecUp of [true, false]) {
    const list = ecUp ? agents : [];
    const wIdx = weekly.agentIndex(list); const idx = meState.agentIndex(list);
    for (let i = 0; i < 400; i++) {
      const a = asset({ hostname: rnd(3) ? NAMES[rnd(7)] || null : null, vm_name: rnd(3) ? NAMES[rnd(7)] || null : null, ip_address: rnd(2) ? `10.0.0.${rnd(10)}` : null, mac_address: rnd(2) ? `AA:00:00:00:00:0${rnd(8)}` : null,
        local_installed: [null, true, false][rnd(3)], local_error: rnd(5) ? null : 'boom', local_checked_at: rnd(2) ? new Date() : null });
      const ours = meState.agentStateOf(a, { index: idx, error: ecUp ? null : 'down', titles: TITLES });
      const theirs = weekly.meState(wIdx.find(a), ecUp, { installed: !!a.local_installed, error: a.local_error, checked: a.local_checked_at });
      assert.equal(ours.state, theirs, JSON.stringify({ a, ecUp }));
      compared += 1;
    }
  }
  assert.equal(compared, 800);
});

test('what a run writes: only the words that differ, and "Unknown" never replaces a word that is there', () => {
  const ctx = { index: meState.agentIndex([agent({ name: 'live1' }), agent({ name: 'down1', status: 'Down' })]), error: null, titles: TITLES };
  const rows = [
    { ...asset({ hostname: 'live1' }), id: 1, stored: 'Healthy' },                   // already right
    { ...asset({ hostname: 'down1' }), id: 2, stored: 'Healthy' },                   // changed
    { ...asset({ hostname: 'live1' }), id: 3, stored: null },                        // never filled
    { ...asset({ hostname: 'live1' }), id: 4, stored: 'Not installed' },             // changed
    { ...asset({ os_type: 'VMware ESXi' }), id: 5, stored: 'Not applicable' },       // already right
  ];
  const p = meState.planChanges(rows, ctx);
  assert.deepEqual(p.changes, [[2, 'Down'], [3, 'Healthy'], [4, 'Healthy']]);
  assert.equal(p.checked, 5); assert.equal(p.kept, 0);
  // Endpoint Central cannot be asked: no check of ours -> keep the word; with a check of ours -> that word; nothing stored yet -> Unknown
  const out = { index: meState.agentIndex([]), error: 'Endpoint Central returned HTTP 500', titles: TITLES };
  const q = meState.planChanges([
    { ...asset({ hostname: 'live1' }), id: 1, stored: 'Healthy' }, { ...asset({ hostname: 'x' }), id: 2, stored: 'Down' }, { ...asset({ hostname: 'y' }), id: 3, stored: null },
    { ...asset({ hostname: 'z', local_installed: true }), id: 4, stored: 'Healthy' }, { ...asset({ hostname: 'w' }), id: 5, stored: 'Unknown' },
    { ...asset({ os_type: 'Proxmox VE' }), id: 6, stored: 'Healthy' },
  ], out);
  assert.deepEqual(q.changes, [[3, 'Unknown'], [4, 'Installed'], [6, 'Not applicable']]);
  assert.equal(q.kept, 2);
});

test('a load inside the minute is not lost: one trailing run is queued, and any number of calls share it', () => {
  let t = 1000; const timers = []; const runs = [];
  const trig = meState.createTrigger(60000, () => runs.push(t), { now: () => t, setTimer: (fn, ms) => { const h = { fn, ms, unref() {} }; timers.push(h); return h; } });
  assert.equal(trig(), 'ran'); assert.equal(runs.length, 1);
  t += 5000; assert.equal(trig(), 'queued'); assert.equal(timers.length, 1); assert.equal(timers[0].ms, 55000, 'it waits for the end of the window');
  t += 1000; assert.equal(trig(), 'dropped'); assert.equal(trig(), 'dropped'); assert.equal(timers.length, 1, 'later calls share the queued run');
  assert.equal(runs.length, 1, 'nothing runs early');
  t = 61000; timers[0].fn(); assert.equal(runs.length, 2, 'the queued run happened');
  t += 10; assert.equal(trig(), 'queued', 'and the window starts again from it'); assert.equal(timers.length, 2);
  t = 200000; assert.equal(meState.createTrigger(1, () => {}, { now: () => 1e12 })(), 'ran');
});

test('the gate opens at most once per period', () => {
  let t = 1000; const gate = meState.createGate(60000, () => t);
  assert.equal(gate(), true); assert.equal(gate(), false); t += 59999; assert.equal(gate(), false); t += 1; assert.equal(gate(), true); assert.equal(gate(), false);
});


test('the field definition: fixed shape, flag kept, no way to turn it into an editable field', () => {
  const sys = pageSvc.cleanFields([{ key: 'me_agent_status', label: 'Agent', type: 'password', role: 'name', required: true, unique: true, showIf: { key: 'x', value: 1 }, options: ['a'], optionsCategory: 'c' }]);
  assert.deepEqual(sys, [{ key: 'me_agent_status', label: 'Agent', type: 'text', system: true, hint: sys[0].hint }]);
  assert.match(sys[0].hint, /Read-only/);
  assert.deepEqual(pageSvc.cleanFields(sys), sys, 'the designer round trip (save what was loaded) changes nothing');
  assert.equal(pageSvc.cleanFields([{ key: 'me_agent_status' }])[0].label, 'ManageEngine Agent', 'the default label');
  assert.equal(pageSvc.cleanFields([{ key: 'me_agent_status', hint: '' }])[0].system, true, 'recognised by its key, flag or not');
  assert.equal(pageSvc.cleanFields([{ key: 'other', system: true }])[0].system, undefined, 'a flag on another key means nothing');
  assert.equal(pageSvc.isSystemField({ key: 'me_agent_status' }), true); assert.equal(pageSvc.isSystemField({ key: 'other', system: true }), false);
  assert.throws(() => pageSvc.cleanFields([{ key: 'me_agent_status' }, { key: 'me_agent_status' }]), /Duplicate/);
});

test('a page gets the field: field list, form section, table column, list filter; idempotent; never where an administrator removed it', async () => {
  const cfg = await pageSvc.cleanConfig('records', {
    fields: [{ key: 'name', label: 'Name', type: 'text', role: 'name' }, { key: 'ip', label: 'IP', type: 'ip', role: 'ip' }],
    form: { sections: [{ id: 's1', title: 'All', columns: 2, items: [{ key: 'name' }, { key: 'ip' }] }] },
    table: { columns: [{ key: 'name' }, { key: '_updated_at' }], filters: ['ip'], pageSize: 50, sort: { key: 'name', order: 'asc' } },
  });
  const w = pageSvc.withSystemFields(cfg);
  assert.deepEqual(w.fields.map((f) => f.key), ['name', 'ip', 'me_agent_status']);
  assert.equal(w.fields[2].system, true);
  assert.deepEqual(w.form.sections.map((s) => [s.id, s.items.map((i) => i.key)]), [['s1', ['name', 'ip']], ['sys-agents', ['me_agent_status']]]);
  assert.deepEqual(w.table.columns.map((c) => c.key), ['name', '_updated_at', 'me_agent_status'], 'appended after the page\'s own columns');
  assert.deepEqual(w.table.filters, ['ip', 'me_agent_status']);
  assert.equal(w.table.pageSize, 50); assert.equal(w.table.sort.key, 'name');
  assert.equal(pageSvc.withSystemFields(w), w, 'a second call adds nothing and returns the same object');
  assert.equal(pageSvc.withSystemFields(cfg, ['me_agent_status']), cfg, 'removed on purpose: not added back');
  const again = await pageSvc.cleanConfig('records', w);   // what the server accepts on the next save: it validates
  assert.deepEqual(again.fields, w.fields); assert.deepEqual(again.table.columns.map((c) => c.key), w.table.columns.map((c) => c.key));
  // a page whose table already has 8 filters keeps them (no room)
  const full = pageSvc.withSystemFields({ ...cfg, table: { ...cfg.table, filters: Array.from({ length: 8 }, (_, i) => `f${i}`) } });
  assert.equal(full.table.filters.length, 8); assert.ok(!full.table.filters.includes('me_agent_status'));
  // an empty page, and a page without a form or table
  const empty = pageSvc.withSystemFields({ fields: [], form: { sections: [] }, table: { columns: [] } });
  assert.equal(empty.fields.length, 1); assert.equal(empty.form.sections[0].id, 'sys-agents'); assert.deepEqual(empty.table.columns, [{ key: 'me_agent_status' }]);
  const bare = pageSvc.withSystemFields({ fields: [{ key: 'a', label: 'A', type: 'text' }] });
  assert.equal(bare.table.pageSize, 25); assert.deepEqual(bare.table.columns, [{ key: 'me_agent_status' }]);
  // a page that is already at the limit of fields is left as it is (the designer would refuse to save it otherwise)
  const big = { fields: Array.from({ length: 200 }, (_, i) => ({ key: `k${i}`, label: 'K', type: 'text' })) };
  assert.equal(pageSvc.withSystemFields(big), big);
});

test('removal is remembered by the server, from the stored page and the one being saved (a marker sent by a client counts for nothing)', () => {
  const had = { fields: [{ key: 'a' }, { key: 'me_agent_status', system: true }] };
  const without = { fields: [{ key: 'a' }] };
  assert.deepEqual(pageSvc.markRemovedSystemFields(had, without).removed_system_fields, ['me_agent_status'], 'there before, gone now');
  const kept = pageSvc.markRemovedSystemFields(had, { ...had }); assert.equal(kept.removed_system_fields, undefined, 'still there: no marker');
  const marked = pageSvc.markRemovedSystemFields(had, without);
  assert.deepEqual(pageSvc.markRemovedSystemFields(marked, without).removed_system_fields, ['me_agent_status'], 'the marker stays while it is gone');
  assert.equal(pageSvc.markRemovedSystemFields(marked, had).removed_system_fields, undefined, 'put back by hand: the marker goes');
  assert.equal(pageSvc.markRemovedSystemFields(without, without).removed_system_fields, undefined, 'never had it, not removed by this save');
  assert.equal(pageSvc.markRemovedSystemFields(without, { ...without, removed_system_fields: ['me_agent_status'] }).removed_system_fields, undefined, 'a client cannot set it');
  assert.equal(pageSvc.markRemovedSystemFields(had, { ...without, removed_system_fields: ['bogus'] }).removed_system_fields.join(), 'me_agent_status');
});

test('the record engine ignores the field on every input path, and the import knows no such column', () => {
  const { engine } = require('../src/controllers/recordController');
  const page = { id: 1, slug: 'x', config: { fields: [{ key: 'name', label: 'Name', type: 'text' }, { key: 'me_agent_status', label: 'Agent', type: 'text', system: true }, { key: 'note', label: 'Note', type: 'text' }] } };
  const picked = engine.pick(page, { name: 'a', me_agent_status: 'Healthy', note: 'n' });
  assert.deepEqual(picked.data, { name: 'a', note: 'n' }); assert.deepEqual(picked.secrets, {});
  assert.deepEqual(engine.pick(page, { me_agent_status: null }).data, {}, 'null does not clear it either');
  const flagless = { ...page, config: { fields: [{ key: 'me_agent_status', label: 'Agent', type: 'text' }] } };   // an old layout without the flag: recognised by the key
  assert.deepEqual(engine.pick(flagless, { me_agent_status: 'x' }).data, {});
  assert.deepEqual(engine.importFields(page).map((f) => f.key), ['name', 'note']);
});

// ===================================================================================================================== Part 2: the real backend
const BACK = path.join(__dirname, '..');
const dbConn = { host: process.env.DB_HOST || 'localhost', port: parseInt(process.env.DB_PORT, 10) || 5432, user: process.env.DB_USER, password: process.env.DB_PASSWORD };
const S = { up: false };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });
async function waitFor(fn, what, ms = 15000) {
  const t0 = Date.now(); let last;
  for (;;) { try { last = await fn(); if (last) return last; } catch (e) { last = e.message; } if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what} (last: ${JSON.stringify(last)})`); await sleep(100); }
}

// ---- the fake Endpoint Central
const EC = { computers: [], fail: false, calls: 0, server: null, url: '' };
const baseEc = () => [
  { resource_id: 1, full_name: 'ec-live.corp.local', ip_address: '10.9.1.1', mac_address: 'AA-BB-CC-01-00-01', os_platform: 1, live_status: 1, agent_install_status: 22, agent_version: '11.3' },
  { resource_id: 2, full_name: 'ec-down', ip_address: '10.9.1.2', mac_address: 'AA-BB-CC-01-00-02', os_platform: 3, live_status: 2, agent_install_status: 22 },
  { resource_id: 3, full_name: 'ec-unk', ip_address: '10.9.1.3', os_platform: 1, live_status: 3, agent_install_status: 21 },
  { resource_id: 4, ip_address: '10.9.1.99', os_platform: 1, live_status: 1, agent_install_status: 22 },   // a computer with no name at all
];
function startEc(port) {
  EC.server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x'); const send = (st, b) => { res.writeHead(st, { 'Content-Type': 'application/json' }); res.end(b === undefined ? '' : JSON.stringify(b)); };
    if (u.pathname.endsWith('/desktop/authentication')) return send(200, {});
    if (u.pathname === '/api/1.4/som/computers') {
      EC.calls += 1; if (EC.fail) return send(500, { message: 'boom' });
      return send(200, { message_response: { computers: u.searchParams.get('page') === '1' ? EC.computers : [], total: EC.computers.length } });
    }
    return send(404, {});
  });
  return new Promise((r) => EC.server.listen(port, '127.0.0.1', () => { EC.url = `http://127.0.0.1:${EC.server.address().port}`; r(); }));
}

// ---- the real backend
function spawnBackend() {
  const env = { ...process.env, PORT: String(S.port), DB_NAME: SCRATCH, SUPERADMIN_EMAIL: SUPER.email, SUPERADMIN_PASSWORD: SUPER.password, NODE_ENV: 'development',
    RATE_LIMIT_LOGIN: '100000', RATE_LIMIT_API: '100000', RATE_LIMIT_STRICT: '100000' };
  delete env.DATABASE_URL;
  const p = spawn(process.execPath, ['server.js'], { cwd: BACK, env, stdio: ['ignore', 'pipe', 'pipe'] });
  S.log = ''; p.stdout.on('data', (d) => { S.log += d; }); p.stderr.on('data', (d) => { S.log += d; });
  S.proc = p; return p;
}
async function waitUp() { await waitFor(async () => { try { return (await fetch(`${S.base}/api/auth/login`, { method: 'POST' })).status > 0; } catch { return false; } }, 'the backend to answer', 40000); }
async function stopBackend() { if (!S.proc) return; const p = S.proc; S.proc = null; await new Promise((r) => { p.once('exit', r); p.kill(); setTimeout(r, 4000); }); }
const login = async () => { S.token = (await api('POST', '/auth/login', { body: SUPER, token: null })).json.token; };

async function api(method, p, { body, token = S.token, raw } = {}) {
  const headers = { ...(token ? { Authorization: `Bearer ${token}` } : {}) };
  let payload; if (raw) payload = raw; else if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const r = await fetch(`${S.base}/api${p}`, { method, headers, body: payload });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, json, text };
}
const ok = (r, status = 200, what = 'call') => { assert.equal(r.status, status, `${what} -> ${r.status} ${r.text.slice(0, 300)}`); return r.json; };
const Q = async (sql, params) => (await S.pg.query(sql, params)).rows;
const stored = async (id) => (await Q("SELECT data->>'me_agent_status' AS v FROM inventory_records WHERE id = $1", [id]))[0].v;
const ecChanged = async () => { await S.ecsvc.saveConfig({}); ok(await api('PUT', '/endpoint-central/config', { body: { base_url: EC.url, auth_mode: 'apikey', api_key: 'k', verify_ssl: false } }), 200, 'reset the EC cache of the server'); };
const ready = (t) => { if (!S.up) { t.skip('PostgreSQL is not reachable here: the end-to-end part did not run'); return false; } return true; };

const FIELDS = [
  { key: 'vm_name', label: 'Name', type: 'text', role: 'name', required: true }, { key: 'hostname', label: 'Hostname', type: 'text', role: 'hostname' }, { key: 'ip', label: 'IP Address', type: 'ip', role: 'ip' },
  { key: 'mac', label: 'MAC', type: 'text', role: 'mac' }, { key: 'os', label: 'OS Type', type: 'text', role: 'os' }, { key: 'note', label: 'Note', type: 'text' },
];
const layout = (fields) => ({ fields, form: { sections: [{ id: 's1', title: 'All', columns: 2, items: fields.map((f) => ({ key: f.key })) }] },
  table: { columns: fields.slice(0, 3).map((f) => ({ key: f.key })), filters: [], pageSize: 25, sort: { key: 'vm_name', order: 'asc' } } });
let ipSeq = 0;
/** One record, inserted directly (so no refresh is triggered): { page: slug, name, hostname, mac, os, stored, decom, deleted, ip }. */
async function addRec(o) {
  const pid = (await Q('SELECT id FROM inventory_pages WHERE slug = $1', [o.page]))[0].id;
  const ip = o.ip === undefined ? `10.77.${Math.floor(++ipSeq / 250)}.${(ipSeq % 250) + 1}` : o.ip; const os = o.os || 'Windows Server 2019';
  const data = { vm_name: o.name, ip, os, ...(o.hostname ? { hostname: o.hostname } : {}), ...(o.mac ? { mac: o.mac } : {}), ...(o.stored ? { me_agent_status: o.stored } : {}) };
  return (await Q(`INSERT INTO inventory_records (page_id, data, vm_name, hostname, ip_address, mac_address, os_type, is_decommissioned, is_deleted) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [pid, JSON.stringify(data), o.name, o.hostname || null, ip, o.mac || null, os, !!o.decom, !!o.deleted]))[0].id;
}

test.before(async () => {
  try {
    const { Client } = require('pg');
    const c = new Client({ ...dbConn, database: 'postgres' }); await c.connect();
    try { await c.query(`CREATE DATABASE "${SCRATCH}"`); } finally { await c.end(); }
    S.created = true;
  } catch (e) { S.skipWhy = e.message; return; }
  S.port = parseInt(process.env.ME_FIELD_TEST_BACKEND_PORT, 10) || await freePort();
  S.base = `http://127.0.0.1:${S.port}`;
  EC.computers = baseEc(); await startEc(parseInt(process.env.ME_FIELD_TEST_EC_PORT, 10) || await freePort());
  spawnBackend(); await waitUp(); await login();
  const { Client } = require('pg'); S.pg = new Client({ ...dbConn, database: SCRATCH }); await S.pg.connect();
  S.db = require('../src/config/db'); S.ecsvc = require('../src/services/endpointCentralService'); S.deploy = require('../src/controllers/meDeployController');
  await S.ecsvc.saveConfig({ base_url: EC.url, auth_mode: 'apikey', api_key: 'secret-key', verify_ssl: false });
  // the server's own scheduler must not run during the tests (its first wake-up would change values under the assertions); the scheduler is tested on its own below
  await Q("INSERT INTO app_settings (key, value) VALUES ('me_agent_field_scheduler', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [JSON.stringify({ enabled: false, interval_minutes: 30, last_run: null })]);
  await sleep(6000);   // the one run the server makes by itself a few seconds after start-up is over
  S.up = true;
});
test.after(async () => {
  await stopBackend();
  try { if (S.db) await S.db.pool.end(); } catch { /* closed */ }
  try { if (S.pg) await S.pg.end(); } catch { /* closed */ }
  EC.server?.close(); EC.server?.closeAllConnections?.();
  if (S.created) { const { Client } = require('pg'); const c = new Client({ ...dbConn, database: 'postgres' }); await c.connect(); try { await c.query(`DROP DATABASE IF EXISTS "${SCRATCH}" WITH (FORCE)`); } finally { await c.end(); } }
});

test('a new page gets the field at once (field, form section, column, filter), and the designer round trip keeps it', async (t) => {
  if (!ready(t)) return;
  const page = ok(await api('POST', '/pages', { body: { slug: 'srv', title: 'Servers', kind: 'records', config: layout(FIELDS) } }), 201, 'create the page').config;
  const f = page.fields.find((x) => x.key === 'me_agent_status');
  assert.ok(f && f.system === true && f.type === 'text' && f.label === 'ManageEngine Agent', JSON.stringify(f));
  assert.deepEqual(page.form.sections.map((s) => s.id), ['s1', 'sys-agents']);
  assert.ok(page.table.columns.some((c) => c.key === 'me_agent_status')); assert.deepEqual(page.table.filters, ['me_agent_status']);
  // the designer saves what it loaded (minus UI-only keys): nothing changes
  const loaded = ok(await api('GET', '/pages/srv')); const saved = ok(await api('PUT', `/pages/${loaded.id}`, { body: { title: loaded.title, icon: loaded.icon, config: loaded.config } }));
  assert.deepEqual(saved.config, loaded.config);
  // a hand-made request cannot turn it into a normal field
  const hacked = JSON.parse(JSON.stringify(loaded.config));
  Object.assign(hacked.fields.find((x) => x.key === 'me_agent_status'), { type: 'password', role: 'name', required: true, unique: true, system: false, label: 'Agent state' });
  const after = ok(await api('PUT', `/pages/${loaded.id}`, { body: { title: loaded.title, icon: loaded.icon, config: hacked } })).config.fields.find((x) => x.key === 'me_agent_status');
  assert.deepEqual({ type: after.type, system: after.system, role: after.role, required: after.required, unique: after.unique, label: after.label }, { type: 'text', system: true, role: undefined, required: undefined, unique: undefined, label: 'Agent state' });
  ok(await api('PUT', `/pages/${loaded.id}`, { body: { title: loaded.title, icon: loaded.icon, config: loaded.config } }));   // label back to the default
  // a view page and an empty page
  assert.equal(ok(await api('POST', '/pages', { body: { slug: 'empty-new', title: 'Empty', kind: 'records', config: { fields: [], form: { sections: [] }, table: { columns: [] } } } }), 201).config.fields.length, 1);
  const view = ok(await api('POST', '/pages', { body: { slug: 'viewer', title: 'All', kind: 'view', config: { sources: ['srv'], columns: [{ id: 'c1', label: 'Name', keys: ['vm_name'] }, { id: 'c2', label: 'Agent', keys: ['me_agent_status'] }], filters: ['c2'] } } }), 201);
  assert.equal(view.config.fields, undefined, 'a view page has no fields and gets none');
  // the page where the admin deletes the field it was given
  ok(await api('POST', '/pages', { body: { slug: 'keeper', title: 'Keeper', kind: 'records', config: layout(FIELDS) } }), 201);
  ok(await api('POST', '/pages', { body: { slug: 'appliances', title: 'Appliances', kind: 'records', config: layout(FIELDS) } }), 201);
  ok(await api('POST', '/pages', { body: { slug: 'plain', title: 'Plain', kind: 'records', config: layout(FIELDS) } }), 201);
});

test('existing pages get the field once at start-up; a page where it was removed on purpose does not get it back', async (t) => {
  if (!ready(t)) return;
  // legacy pages, as they were before the field existed: written straight to the database, with no field and no marker
  const legacy = layout(FIELDS);
  await Q("INSERT INTO inventory_pages (slug, title, kind, config) VALUES ('legacy', 'Legacy', 'records', $1)", [JSON.stringify(legacy)]);
  await Q("INSERT INTO inventory_pages (slug, title, kind, config) VALUES ('legacy-marked', 'Legacy marked', 'records', $1)", [JSON.stringify({ ...legacy, removed_system_fields: ['me_agent_status'] })]);
  // the administrator removes the field from "plain" in the designer
  const plain = ok(await api('GET', '/pages/plain')); const cfg = JSON.parse(JSON.stringify(plain.config));
  cfg.fields = cfg.fields.filter((f) => f.key !== 'me_agent_status'); cfg.form.sections = cfg.form.sections.map((s) => ({ ...s, items: s.items.filter((i) => i.key !== 'me_agent_status') })).filter((s) => s.items.length);
  cfg.table.columns = cfg.table.columns.filter((c) => c.key !== 'me_agent_status'); cfg.table.filters = [];
  const saved = ok(await api('PUT', `/pages/${plain.id}`, { body: { title: plain.title, icon: plain.icon, config: { ...cfg, removed_system_fields: [] } } }));   // a client cannot clear the marker
  assert.deepEqual(saved.config.removed_system_fields, ['me_agent_status']); assert.ok(!saved.config.fields.some((f) => f.key === 'me_agent_status'));
  // the first start has already run on an empty database; a restart is the start-up step on pages that exist
  await stopBackend(); spawnBackend(); await waitUp(); await login();
  const get = async (slug) => (await Q('SELECT config FROM inventory_pages WHERE slug = $1', [slug]))[0].config;
  const l = await get('legacy');
  assert.ok(l.fields.some((f) => f.key === 'me_agent_status' && f.system === true), 'an existing page gets the field');
  assert.deepEqual(l.form.sections.map((s) => s.id), ['s1', 'sys-agents']); assert.ok(l.table.columns.some((c) => c.key === 'me_agent_status'));
  assert.ok(!(await get('legacy-marked')).fields.some((f) => f.key === 'me_agent_status'), 'a marked page is left alone');
  assert.ok(!(await get('plain')).fields.some((f) => f.key === 'me_agent_status'), 'removed in the designer: still removed after a restart');
  assert.ok((await get('srv')).fields.some((f) => f.key === 'me_agent_status'));
  const again = JSON.stringify(await get('legacy')); await stopBackend(); spawnBackend(); await waitUp(); await login();
  assert.equal(JSON.stringify(await get('legacy')), again, 'a second start changes nothing');
  // putting it back by hand (a field with that key) clears the marker, and the field is the system field whatever else was sent
  const p2 = ok(await api('GET', '/pages/plain')); const c2 = JSON.parse(JSON.stringify(p2.config)); c2.fields.push({ key: 'me_agent_status', label: 'ManageEngine Agent', type: 'text' });
  const back = ok(await api('PUT', `/pages/${p2.id}`, { body: { title: p2.title, icon: p2.icon, config: c2 } })).config;
  assert.equal(back.removed_system_fields, undefined); assert.equal(back.fields.find((f) => f.key === 'me_agent_status').system, true);
  // a duplicate of a page keeps the removal
  const dupSrc = ok(await api('GET', '/pages/legacy-marked'));
  const dup = ok(await api('POST', `/pages/${dupSrc.id}/duplicate`, { body: { slug: 'legacy-copy', title: 'Copy' } }), 201);
  assert.ok(!dup.config.fields.some((f) => f.key === 'me_agent_status')); assert.deepEqual(dup.config.removed_system_fields, ['me_agent_status']);
  await Q("DELETE FROM inventory_pages WHERE slug IN ('legacy', 'legacy-marked', 'legacy-copy')");
  // plain is a normal page again for the rest
  const c3 = ok(await api('GET', '/pages/plain')); const c4 = JSON.parse(JSON.stringify(c3.config)); c4.fields = c4.fields.filter((f) => f.key !== 'me_agent_status');
  ok(await api('PUT', `/pages/${c3.id}`, { body: { title: c3.title, icon: c3.icon, config: c4 } }));
  assert.deepEqual((await get('plain')).removed_system_fields, ['me_agent_status']);
});

// ---- the data set shared by the sync tests
const D = {};
test('set up a mixed data set and the checks of our own', async (t) => {
  if (!ready(t)) return;
  const rec = async (key, o) => { D[key] = await addRec({ page: 'srv', ...o }); };
  await rec('live', { name: 's-live', mac: 'AA:BB:CC:01:00:01' });
  await rec('down', { name: 's-down', hostname: 'ec-down', os: 'Ubuntu 22.04' });
  await rec('fqdn', { name: 's-fqdn', hostname: 'ec-live' });
  await rec('unk', { name: 's-unk', hostname: 'ec-unk' });                                  // EC says Unknown, no check of ours
  await rec('unkInst', { name: 's-unk-inst', hostname: 'ec-unk', ip: '10.77.9.1' });        // same computer, and a check of ours: still the EC answer? (Unknown) -> installed
  await rec('lonelyInst', { name: 's-l-inst' }); await rec('lonelyFail', { name: 's-l-fail' }); await rec('lonelyMiss', { name: 's-l-miss' }); await rec('lonelyNone', { name: 's-l-none' });
  await rec('orphan', { name: 's-orphan', os: 'RHEL 9' });                                  // no host name, MAC or IP that matches anything: must not meet the nameless EC computer
  await rec('esx', { name: 's-esx', hostname: 'ec-live', os: 'VMware ESXi' }); await rec('pve', { name: 's-pve', os: 'Proxmox VE 8' });
  await rec('decom', { name: 's-decom', hostname: 'ec-live', stored: 'Stale', decom: true }); await rec('gone', { name: 's-gone', hostname: 'ec-live', stored: 'Stale', deleted: true });
  D.fw = await addRec({ page: 'appliances', name: 'fw-1', hostname: 'ec-live' });
  D.plain = await addRec({ page: 'plain', name: 'p-1', hostname: 'ec-live', stored: 'Old value' });
  await Q("INSERT INTO me_agent_status (source, asset_id, installed, last_checked_at, check_error) VALUES ('srv',$1,TRUE,now(),NULL),('srv',$2,TRUE,now(),NULL),('srv',$3,FALSE,now(),'ssh failed'),('srv',$4,FALSE,now(),NULL)",
    [D.unkInst, D.lonelyInst, D.lonelyFail, D.lonelyMiss]);
  await ecChanged();
});

const WANT = () => ({ live: 'Healthy', down: 'Down', fqdn: 'Healthy', unk: 'Not installed', unkInst: 'Installed', lonelyInst: 'Installed', lonelyFail: 'Check failed', lonelyMiss: 'Not installed', lonelyNone: 'Not installed',
  orphan: 'Not installed', esx: 'Not applicable', pve: 'Not applicable', fw: 'Not applicable' });

test('the sync writes the very word ME Status shows, for every record of a mixed data set', async (t) => {
  if (!ready(t)) return;
  const before = await Q('SELECT id, updated_at::text AS u, updated_by FROM inventory_records ORDER BY id');
  const r = await meState.syncMeAgentStatus({ trigger: 'test' });
  assert.equal(r.ec_error, null); assert.ok(r.changed >= Object.keys(WANT()).length, JSON.stringify(r));
  const ss = ok(await api('GET', '/software-status')); const page = new Map(ss.rows.map((x) => [`${x.source}:${x.id}`, x]));
  const rows = await Q("SELECT r.id, p.slug, r.data->>'me_agent_status' AS v FROM inventory_records r JOIN inventory_pages p ON p.id = r.page_id");
  for (const [k, want] of Object.entries(WANT())) assert.equal(await stored(D[k]), want, `stored word of ${k}`);
  let compared = 0;
  for (const x of rows) {
    const row = page.get(`${x.slug}:${x.id}`); if (!row || x.slug === 'plain') continue;   // decommissioned and deleted records are not on the ME Status page; "plain" has no field
    assert.equal(x.v, meState.STATE_WORD[row.agent_state], `${x.slug}:${x.id} (${row.vm_name}) ME Status says ${row.agent_state}`); compared += 1;
  }
  assert.ok(compared >= 13, `compared ${compared} records`);
  assert.equal(page.get(`srv:${D.orphan}`).agent_state, 'not_installed', 'a record with nothing that matches does not meet the computer that has no name');
  // not touched: decommissioned, deleted, and the page whose field was removed
  assert.equal(await stored(D.decom), 'Stale'); assert.equal(await stored(D.gone), 'Stale'); assert.equal(await stored(D.plain), 'Old value');
  // a system write: updated_at and updated_by did not move
  const after = await Q('SELECT id, updated_at::text AS u, updated_by FROM inventory_records ORDER BY id');
  assert.deepEqual(after, before, 'Last updated and updated_by are as they were');
  await waitFor(async () => (await Q("SELECT 1 FROM audit_logs WHERE action = 'me_agent_status_sync' AND details->>'trigger' = 'test'")).length === 1, 'one audit entry for the run');
  const a = (await Q("SELECT user_id, details FROM audit_logs WHERE action = 'me_agent_status_sync' AND details->>'trigger' = 'test'"))[0];
  assert.equal(a.user_id, null); assert.deepEqual(Object.keys(a.details).sort(), ['changed', 'checked', 'ec', 'kept', 'trigger'], 'counts only');
});

test('a second run changes nothing and writes no audit entry; the activity log of the records is untouched', async (t) => {
  if (!ready(t)) return;
  const stamps = await Q('SELECT id, updated_at::text AS u FROM inventory_records ORDER BY id'); const audits = (await Q("SELECT COUNT(*)::int AS n FROM audit_logs WHERE action = 'me_agent_status_sync'"))[0].n;
  const r = await meState.syncMeAgentStatus({ trigger: 'test2' });
  assert.equal(r.changed, 0); assert.equal(r.kept, 0);
  assert.deepEqual(await Q('SELECT id, updated_at::text AS u FROM inventory_records ORDER BY id'), stamps);
  await sleep(300); assert.equal((await Q("SELECT COUNT(*)::int AS n FROM audit_logs WHERE action = 'me_agent_status_sync'"))[0].n, audits);
  assert.equal((await Q("SELECT COUNT(*)::int AS n FROM audit_logs WHERE entity LIKE 'page:%' AND action = 'update'"))[0].n, 0, 'no per-record activity entry was written');
  // a stale word is put right again by the next run
  await Q("UPDATE inventory_records SET data = jsonb_set(data, '{me_agent_status}', '\"Down\"') WHERE id = $1", [D.live]);
  assert.equal((await meState.syncMeAgentStatus({ trigger: 'test3' })).changed, 1); assert.equal(await stored(D.live), 'Healthy');
});

test('an Endpoint Central outage keeps what the records have; records with a check of ours follow it; empty ones read Unknown', async (t) => {
  if (!ready(t)) return;
  EC.fail = true; await ecChanged();   // both caches (this process and the server) are dropped: the next read of the computers fails
  await Q("UPDATE inventory_records SET data = data - 'me_agent_status' WHERE id = $1", [D.lonelyNone]);
  const r = await meState.syncMeAgentStatus({ trigger: 'outage' });
  assert.ok(r.ec_error, 'EC is reported unreachable'); assert.ok(r.kept >= 1, JSON.stringify(r));
  assert.equal(await stored(D.live), 'Healthy', 'kept: the computer is not asked, nothing of ours says otherwise');
  assert.equal(await stored(D.down), 'Down'); assert.equal(await stored(D.fqdn), 'Healthy');
  assert.equal(await stored(D.unkInst), 'Installed'); assert.equal(await stored(D.lonelyFail), 'Check failed'); assert.equal(await stored(D.lonelyMiss), 'Not installed', 'a check of ours that found nothing');
  assert.equal(await stored(D.lonelyNone), 'Unknown', 'never filled and EC cannot be asked: Unknown');
  assert.equal(await stored(D.esx), 'Not applicable');
  // what ME Status shows during the same outage, for the records that did change
  const ss = ok(await api('GET', '/software-status')); assert.equal(ss.configured, false); assert.match(ss.error, /HTTP 500/);
  const byId = new Map(ss.rows.map((x) => [x.id, x])); assert.equal(byId.get(D.live).agent_state, 'not_checked');   // the page itself says Unknown here; the records keep their word
  // Endpoint Central is back: everything is right again
  EC.fail = false; await ecChanged(); await Q("UPDATE inventory_records SET data = jsonb_set(data, '{me_agent_status}', '\"Down\"') WHERE id = $1", [D.live]);
  const back = await meState.syncMeAgentStatus({ trigger: 'back' }); assert.equal(back.ec_error, null);
  for (const [k, want] of Object.entries(WANT())) assert.equal(await stored(D[k]), want, `after the outage: ${k}`);
  // not configured at all is the same as unreachable
  const cfgRow = (await Q("SELECT value FROM app_settings WHERE key = 'endpoint_central'"))[0].value;
  await Q("UPDATE app_settings SET value = jsonb_set(value, '{api_key_enc}', 'null') WHERE key = 'endpoint_central'"); await S.ecsvc.saveConfig({});
  const none = await meState.syncMeAgentStatus({ trigger: 'unconfigured' }); assert.match(none.ec_error, /not configured/); assert.equal(await stored(D.live), 'Healthy');
  await Q("UPDATE app_settings SET value = $1 WHERE key = 'endpoint_central'", [JSON.stringify(cfgRow)]); await ecChanged();
});

test('read-only on the server: create, update with a stale value, bulk edit, import', async (t) => {
  if (!ready(t)) return;
  // create: a forged word is dropped (the true answer for this record, which Endpoint Central does not know, is Not installed)
  const c = ok(await api('POST', '/p/srv/records', { body: { data: { vm_name: 'forge-1', ip: '10.66.0.1', os: 'Ubuntu 22.04', me_agent_status: 'Healthy' } } }), 201);
  assert.equal(c.data.me_agent_status, undefined, 'not stored from the request');
  await waitFor(async () => (await stored(c.id)) === 'Not installed', 'the refresh after the create');
  // update: sending the field (a stale or forged word, or null) changes nothing
  for (const sent of ['Healthy', 'Down', null, '']) {
    const u = ok(await api('PUT', `/p/srv/records/${c.id}`, { body: { data: { note: `n-${sent}`, me_agent_status: sent } } }));
    assert.equal(u.data.me_agent_status, 'Not installed', `sent ${JSON.stringify(sent)}`); assert.equal(u.data.note, `n-${sent}`);
  }
  // the edit form opened BEFORE a refresh, saved AFTER it, must not put the old word back
  const opened = ok(await api('GET', `/p/srv/records/${D.live}`)).data;          // the form is opened with this
  await Q("UPDATE inventory_records SET data = jsonb_set(data, '{me_agent_status}', '\"Down\"') WHERE id = $1", [D.live]);   // a refresh writes a newer word meanwhile
  const saved = ok(await api('PUT', `/p/srv/records/${D.live}`, { body: { data: { ...opened, note: 'edited from an old form', me_agent_status: opened.me_agent_status } } }));
  assert.equal(saved.data.me_agent_status, 'Down', 'the newer word survived the save of an older form'); assert.equal(saved.data.note, 'edited from an old form');
  // the refresh that follows that save puts the true word on it
  await waitFor(async () => (await stored(D.live)) === 'Healthy', 'the refresh after the update');
  // bulk edit (on a page that has a Status field): the status of the records changes, the stored word does not, and a forged "value" is only ever a status
  ok(await api('POST', '/pages', { body: { slug: 'bulkpg', title: 'Bulk edit', kind: 'records', config: layout([...FIELDS, { key: 'state', label: 'Status', type: 'text', role: 'status' }]) } }), 201);
  const b1 = await addRec({ page: 'bulkpg', name: 'b-1', hostname: 'ec-live', stored: 'Healthy' }); const b2 = await addRec({ page: 'bulkpg', name: 'b-2', hostname: 'nobody', stored: 'Down' });
  const bulk = ok(await api('POST', '/p/bulkpg/records/bulk', { body: { ids: [b1, b2], action: 'status', value: 'Active' } })); assert.equal(bulk.affected, 2);
  assert.deepEqual(await Q("SELECT data->>'state' AS s, data->>'me_agent_status' AS v FROM inventory_records WHERE id = ANY($1::bigint[]) ORDER BY id", [[b1, b2]]), [{ s: 'Active', v: 'Healthy' }, { s: 'Active', v: 'Down' }]);
  // import (Excel): a column with the field's label or key is not a column of the import, whatever it holds
  const ExcelJS = require('exceljs'); const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('x');
  ws.addRow(['Name', 'IP Address', 'OS Type', 'ManageEngine Agent', 'me_agent_status']); ws.addRow(['imp-1', '10.66.0.2', 'Ubuntu 22.04', 'Healthy', 'Healthy']); ws.addRow(['imp-2', '10.66.0.3', 'RHEL 9', 'Down', 'Down']);
  const upload = async (mode) => { const fd = new FormData(); fd.append('file', new Blob([await wb.xlsx.writeBuffer()]), 'x.xlsx'); return api('POST', `/p/srv/records/import?mode=${mode}`, { raw: fd }); };
  const prev = ok(await upload('preview')); assert.equal(prev.summary.create, 2); assert.equal(prev.summary.error, 0);
  const done = ok(await upload('commit')); assert.equal(done.created, 2);
  const imp = await Q("SELECT id, data FROM inventory_records WHERE data->>'vm_name' LIKE 'imp-%' ORDER BY id");
  assert.equal(imp.length, 2); for (const x of imp) assert.notEqual(x.data.me_agent_status, 'Healthy', 'the imported word is not stored'), assert.notEqual(x.data.me_agent_status, 'Down');
  await waitFor(async () => (await Q("SELECT COUNT(*)::int AS n FROM inventory_records WHERE data->>'vm_name' LIKE 'imp-%' AND data->>'me_agent_status' = 'Not installed'"))[0].n === 2, 'the refresh after the import');
  // merge: a second file that updates the same records (matched by unique/mac) cannot rewrite it either; the template has no such column
  const tpl = await fetch(`${S.base}/api/p/srv/records/template`, { headers: { Authorization: `Bearer ${S.token}` } });
  const twb = new ExcelJS.Workbook(); await twb.xlsx.load(Buffer.from(await tpl.arrayBuffer()));
  const heads = []; twb.worksheets[0].getRow(1).eachCell((cell) => heads.push(String(cell.value))); assert.ok(!heads.some((h) => /agent/i.test(h)), `template columns: ${heads.join(', ')}`);
  // the Import Records tool (Administration) does not offer the field as a column to map to
  const targets = ok(await api('GET', '/record-import/targets')); const srv = (targets.pages || targets).find((p) => p.slug === 'srv');
  assert.ok(srv && !JSON.stringify(srv).includes('me_agent_status'), 'Import Records does not offer it');
});

test('asset transfer moves the record with its word and offers no mapping for the field', async (t) => {
  if (!ready(t)) return;
  await Q("UPDATE inventory_records SET data = jsonb_set(data, '{me_agent_status}', '\"Stale\"') WHERE id = $1", [D.lonelyInst]);
  const pv = ok(await api('POST', '/asset-transfer/preview', { body: { from: 'srv', to: 'keeper', ids: [D.lonelyInst] } }));
  assert.ok(!JSON.stringify([pv.mapping, pv.no_match, pv.target_only]).includes('me_agent_status'), 'a system field is not a mapping row');
  assert.equal(pv.counts.will_move, 1, JSON.stringify(pv.counts));
  const cm = ok(await api('POST', '/asset-transfer/commit', { body: { from: 'srv', to: 'keeper', ids: [D.lonelyInst] } })); assert.equal(cm.moved, 1, JSON.stringify(cm));
  const row = (await Q("SELECT p.slug, r.data->>'me_agent_status' AS v FROM inventory_records r JOIN inventory_pages p ON p.id = r.page_id WHERE r.id = $1", [D.lonelyInst]))[0];
  assert.equal(row.slug, 'keeper');
  await waitFor(async () => (await stored(D.lonelyInst)) === 'Installed', 'the refresh after a transfer (the word is worked out for the page the record is on now)');
  assert.equal((await Q("SELECT source FROM me_agent_status WHERE asset_id = $1", [D.lonelyInst]))[0].source, 'keeper', 'the check of ours follows the record');
  const back = ok(await api('POST', '/asset-transfer/commit', { body: { from: 'keeper', to: 'srv', ids: [D.lonelyInst] } })); assert.equal(back.moved, 1);
  assert.equal(await stored(D.lonelyInst), 'Installed');
});

test('list, filter, search, export and the record view carry the field', async (t) => {
  if (!ready(t)) return;
  await meState.syncMeAgentStatus({ trigger: 'list' });
  const list = ok(await api('GET', '/p/srv/records?pageSize=200'));
  const row = list.rows.find((r) => r.id === D.live); assert.equal(row.data.me_agent_status, 'Healthy');
  const filtered = ok(await api('GET', '/p/srv/records?pageSize=200&f_me_agent_status=Healthy'));
  assert.ok(filtered.rows.length >= 2 && filtered.rows.every((r) => r.data.me_agent_status === 'Healthy'));
  const opts = ok(await api('GET', '/p/srv/filter-options')); assert.ok(opts.me_agent_status.includes('Healthy') && opts.me_agent_status.includes('Not applicable'), JSON.stringify(opts));
  assert.ok(ok(await api('GET', '/p/srv/records?q=Check%20failed')).rows.some((r) => r.id === D.lonelyFail), 'search finds it');
  const sorted = ok(await api('GET', '/p/srv/records?pageSize=200&sort=me_agent_status&order=asc')); assert.ok(sorted.rows.length > 5);
  const csv = await fetch(`${S.base}/api/p/srv/records/export`, { headers: { Authorization: `Bearer ${S.token}` } }); const text = await csv.text();
  assert.match(text.split('\n')[0], /ManageEngine Agent/); assert.match(text, /Not applicable/);
  assert.equal(ok(await api('GET', `/p/srv/records/${D.live}`)).data.me_agent_status, 'Healthy', 'the record view reads it from the record');
  // the "All records" view combines columns by field key
  const v = ok(await api('GET', '/p/viewer/records?pageSize=200')); const vr = v.rows.find((r) => r.id === D.live); assert.equal(vr.data.me_agent_status, 'Healthy');
  const vf = ok(await api('GET', '/p/viewer/records?pageSize=200&f_c2=Down')); assert.ok(vf.rows.length >= 1 && vf.rows.every((r) => r.data.me_agent_status === 'Down'));
  assert.ok(ok(await api('GET', '/p/viewer/filter-options')).c2.includes('Healthy'));
  // a renamed label changes nothing in the data
  const pg = ok(await api('GET', '/pages/srv')); const cfg = JSON.parse(JSON.stringify(pg.config)); cfg.fields.find((f) => f.key === 'me_agent_status').label = 'ME agent';
  ok(await api('PUT', `/pages/${pg.id}`, { body: { title: pg.title, icon: pg.icon, config: cfg } }));
  await meState.syncMeAgentStatus({ trigger: 'renamed' }); assert.equal(await stored(D.live), 'Healthy');
  cfg.fields.find((f) => f.key === 'me_agent_status').label = 'ManageEngine Agent'; ok(await api('PUT', `/pages/${pg.id}`, { body: { title: pg.title, icon: pg.icon, config: cfg } }));
});

test('Weekly Status and the Overview still work', async (t) => {
  if (!ready(t)) return;
  const ov = await api('GET', '/overview/inventory'); assert.equal(ov.status, 200, ov.text.slice(0, 200));
  const wk = await api('GET', '/reports/weekly-status'); assert.equal(wk.status, 200, wk.text.slice(0, 200));
  assert.ok(ok(await api('GET', '/software-status')).rows.length >= 10);
});

test('the triggers: the scheduler, an ME Status page load, a stored install result, a record save', async (t) => {
  if (!ready(t)) return;
  const stale = (id, w = 'Stale') => Q("UPDATE inventory_records SET data = jsonb_set(data, '{me_agent_status}', to_jsonb($2::text)) WHERE id = $1", [id, w]);
  // (a) the scheduler is ON by default with a 30 minute interval, and its wake-up runs the sync
  await Q("DELETE FROM app_settings WHERE key = 'me_agent_field_scheduler'");
  const def = await meState.scheduler.getSettings(); assert.equal(def.enabled, true); assert.equal(def.interval_minutes, 30);
  await stale(D.down); await meState.scheduler.tick();
  assert.equal(await stored(D.down), 'Down', 'the scheduler tick ran the sync');
  const s1 = await meState.scheduler.getSettings(); assert.ok(s1.last_run, 'it records when it ran');
  await stale(D.down); await meState.scheduler.tick(); assert.equal(await stored(D.down), 'Stale', 'not due again within the interval');
  await meState.scheduler.saveSettings({ enabled: false, interval_minutes: 30 }); await Q("UPDATE app_settings SET value = jsonb_set(value, '{last_run}', 'null') WHERE key = 'me_agent_field_scheduler'");
  await meState.scheduler.tick(); assert.equal(await stored(D.down), 'Stale', 'an administrator can switch it off');
  await meState.scheduler.saveSettings({ enabled: true, interval_minutes: 1 }); assert.equal((await meState.scheduler.getSettings()).interval_minutes, 15, 'never more often than every 15 minutes');
  await Q("INSERT INTO app_settings (key, value) VALUES ('me_agent_field_scheduler', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [JSON.stringify({ enabled: false, interval_minutes: 30, last_run: null })]);   // off again for the server's own timer
  await stale(D.down, 'Down');
  // the server's own run a few seconds after start-up fills a stale word with no request at all
  await stale(D.fqdn); await stopBackend(); spawnBackend(); await waitUp(); await login();
  await waitFor(async () => (await stored(D.fqdn)) === 'Healthy', 'the run after start-up', 20000);
  await sleep(1500);
  // (b) a load of the ME Status page, at most once a minute (the first load of this server process)
  await stale(D.fqdn); ok(await api('GET', '/software-status'));
  await waitFor(async () => (await stored(D.fqdn)) === 'Healthy', 'the refresh after the ME Status load');
  await stale(D.fqdn); await meState.syncMeAgentStatus({ trigger: 'tidy' }); assert.equal(await stored(D.fqdn), 'Healthy');   // (a second load inside the minute queues one trailing run: see the pure trigger test)
  // (c) a stored install / verify result: Not installed -> Installed, with no run of anything else
  assert.equal(await stored(D.lonelyNone), 'Not installed');
  await S.deploy.saveResult({ source: 'srv', id: D.lonelyNone }, { kind: 'present' });
  await waitFor(async () => (await stored(D.lonelyNone)) === 'Installed', 'the refresh after an install result');
  await S.deploy.saveResult({ source: 'srv', id: D.lonelyNone }, { kind: 'unreachable', msg: 'no route to host' });
  await waitFor(async () => (await stored(D.lonelyNone)) === 'Check failed', 'the refresh after a failed check');
  await S.deploy.saveResult({ source: 'srv', id: D.lonelyNone }, { kind: 'missing' });
  await waitFor(async () => (await stored(D.lonelyNone)) === 'Not installed', 'the refresh after a verify that found nothing');
  // (d) a record save: the word follows the record's own data
  const mk = ok(await api('POST', '/p/srv/records', { body: { data: { vm_name: 'trig-1', hostname: 'ec-live', ip: '10.66.1.1' } } }), 201);
  await waitFor(async () => (await stored(mk.id)) === 'Healthy', 'the refresh after a create');
  ok(await api('PUT', `/p/srv/records/${mk.id}`, { body: { data: { hostname: 'ec-down' } } }));
  await waitFor(async () => (await stored(mk.id)) === 'Down', 'the refresh after an update');
  await sleep(500);
  assert.equal((await Q("SELECT COUNT(*)::int AS n FROM audit_logs WHERE action = 'me_agent_status_sync' AND details->>'trigger' = 'record-save'"))[0].n, 0, 'a record save changes its word without an audit row of its own');
  // restore from the recycle bin
  ok(await api('DELETE', `/p/srv/records/${mk.id}`)); await stale(mk.id);
  ok(await api('POST', `/recycle-bin/${mk.id}/restore`), 200, 'restore'); await waitFor(async () => (await stored(mk.id)) === 'Down', 'the refresh after a restore');
});

test('runs are serialised and shared; a save racing with a run keeps both', async (t) => {
  if (!ready(t)) return;
  const a = meState.syncMeAgentStatus(); const b = meState.syncMeAgentStatus(); assert.equal(a, b, 'a full run that is waiting is shared');
  const p1 = meState.syncMeAgentStatus({ pageSlug: 'srv', assetIds: [D.live] }); const p2 = meState.syncMeAgentStatus({ pageSlug: 'srv', assetIds: [D.down] }); assert.equal(p1, p2, 'runs for one page are merged');
  await Promise.all([a, p1]);
  assert.deepEqual(await meState.syncMeAgentStatus({ assetIds: [] }), { checked: 0, changed: 0, kept: 0, busy: 0, ec_error: null, trigger: 'manual' });
  // 30 rounds: the user saves a field while a run rewrites the word of the same record
  for (let i = 0; i < 30; i++) {
    await Q("UPDATE inventory_records SET data = jsonb_set(data, '{me_agent_status}', '\"Stale\"') WHERE id = $1", [D.live]);
    const run = meState.syncMeAgentStatus({ pageSlug: 'srv', assetIds: [D.live], trigger: 'race' });
    const save = api('PUT', `/p/srv/records/${D.live}`, { body: { data: { note: `race-${i}` } } });
    const [, res] = await Promise.all([run, save]); assert.equal(res.status, 200, res.text);
  }
  await meState.syncMeAgentStatus({ pageSlug: 'srv', assetIds: [D.live] });
  await waitFor(async () => { const d = (await Q('SELECT data FROM inventory_records WHERE id = $1', [D.live]))[0].data; return d.note === 'race-29' && d.me_agent_status === 'Healthy' && d.vm_name === 's-live'; }, 'the last save and the right word');
});

test('a large page: set-based, fast, and a user can still save while it runs', async (t) => {
  if (!ready(t)) return;
  ok(await api('POST', '/pages', { body: { slug: 'bulk', title: 'Bulk', kind: 'records', config: layout(FIELDS) } }), 201);
  const pid = (await Q("SELECT id FROM inventory_pages WHERE slug = 'bulk'"))[0].id;
  await Q(`INSERT INTO inventory_records (page_id, data, vm_name, hostname, os_type)
           SELECT $1, jsonb_build_object('vm_name', 'bulk-' || g, 'hostname', CASE WHEN g % 4 = 0 THEN 'ec-live' ELSE 'bulk-' || g END, 'os', 'Ubuntu 22.04'), 'bulk-' || g, CASE WHEN g % 4 = 0 THEN 'ec-live' ELSE 'bulk-' || g END, 'Ubuntu 22.04'
           FROM generate_series(1, 20000) g`, [pid]);
  const t0 = Date.now(); const run = meState.syncMeAgentStatus({ pageSlug: 'bulk', trigger: 'bulk' });
  const lat = []; for (let i = 0; i < 6; i++) { const s = Date.now(); const r = await api('PUT', `/p/srv/records/${D.live}`, { body: { data: { note: `during-${i}` } } }); lat.push(Date.now() - s); assert.equal(r.status, 200, r.text); }
  const res = await run; const ms = Date.now() - t0;
  assert.equal(res.checked, 20000); assert.equal(res.changed, 20000, JSON.stringify(res)); assert.ok(ms < 20000, `20,000 records took ${ms} ms`);
  assert.ok(Math.max(...lat) < 4000, `saves during the run took ${lat.join(', ')} ms`);
  const counts = await Q("SELECT data->>'me_agent_status' AS v, COUNT(*)::int AS n FROM inventory_records WHERE page_id = $1 GROUP BY 1 ORDER BY 1", [pid]);
  assert.deepEqual(counts, [{ v: 'Healthy', n: 5000 }, { v: 'Not installed', n: 15000 }]);
  const again = await meState.syncMeAgentStatus({ pageSlug: 'bulk', trigger: 'bulk2' }); assert.equal(again.changed, 0);
  console.log(`# 20,000 records: first run ${ms} ms, saves during it ${lat.join('/')} ms`);
});
