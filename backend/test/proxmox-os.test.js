// The operating system of a Proxmox guest in words: Proxmox's OS Type setting (win11, l26 ...) in its own wording, the QEMU guest agent's answer as one line, when the agent is asked,
// and the SQL the pages use for the same thing. Pure node:test: no database.
//   npm run test:proxmox-os
const test = require('node:test');
const assert = require('node:assert/strict');

// Nothing in this file may reach a real database: should something query by mistake, the connection is refused.
process.env.DB_NAME = 'inv_unit_test_never_connected'; delete process.env.DATABASE_URL;
process.env.DB_HOST = '127.0.0.1'; process.env.DB_PORT = '1'; process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'unused';

const { QEMU_OS, LXC_OS, settingOs, agentOs, agentEnabled, osText, proxmoxOsSql } = require('../src/utils/proxmoxOs');
const { _internals: P } = require('../src/services/proxmoxService');

test('settingOs: every OS Type Proxmox knows reads as words, "other" and nothing read as nothing, an unknown value is shown as it is', () => {
  assert.equal(settingOs('win11'), 'Windows 11/2022/2025');
  assert.equal(settingOs('win10'), 'Windows 10/2016/2019');
  assert.equal(settingOs('w2k8'), 'Windows Vista/2008');
  assert.equal(settingOs('l26'), 'Linux (2.6 - 6.x kernel)');
  assert.equal(settingOs('solaris'), 'Solaris');
  assert.equal(settingOs('ubuntu'), 'Ubuntu');      // a container
  assert.equal(settingOs('archlinux'), 'Arch Linux');
  assert.equal(settingOs(' WIN11 '), 'Windows 11/2022/2025');   // case and spaces do not matter
  for (const none of ['other', 'OTHER', '', '  ', null, undefined]) assert.equal(settingOs(none), null, String(none));
  assert.equal(settingOs('win12'), 'win12');   // a newer Proxmox: not hidden, not guessed
  for (const [k, v] of Object.entries({ ...QEMU_OS, ...LXC_OS })) { assert.match(v, /\S/, k); assert.notEqual(v, k, `${k} is in words`); }
  assert.equal(Object.keys(QEMU_OS).includes('other'), false);
});

test('agentOs: the pretty name, else name and version, from the answer or from its result', () => {
  assert.equal(agentOs({ result: { name: 'Ubuntu', version: '22.04.3 LTS (Jammy Jellyfish)', 'version-id': '22.04', 'pretty-name': 'Ubuntu 22.04.3 LTS' } }), 'Ubuntu 22.04.3 LTS');
  assert.equal(agentOs({ result: { name: 'Microsoft Windows', 'pretty-name': 'Windows Server 2019 Standard', version: 'Microsoft Windows Server 2019', 'version-id': '2019' } }), 'Windows Server 2019 Standard');
  assert.equal(agentOs({ result: { name: 'Ubuntu', 'version-id': '22.04' } }), 'Ubuntu 22.04');
  assert.equal(agentOs({ result: { name: 'CentOS Stream', version: '9' } }), 'CentOS Stream 9');
  assert.equal(agentOs({ result: { name: 'Windows Server 2016', version: 'Windows Server 2016' } }), 'Windows Server 2016');   // the version is part of the name already
  assert.equal(agentOs({ name: 'Debian GNU/Linux', 'pretty-name': 'Debian GNU/Linux 12 (bookworm)' }), 'Debian GNU/Linux 12 (bookworm)');   // the result itself
  assert.equal(agentOs({ result: { 'pretty-name': '  Alpine   Linux v3.19 ' } }), 'Alpine Linux v3.19');
  assert.equal(agentOs({ result: { 'pretty-name': 'x'.repeat(400) } }).length, 255);
  for (const none of [null, undefined, '', 'text', 5, {}, { result: {} }, { result: null }, { result: { name: '  ' } }, { result: { version: '9' } }]) assert.equal(agentOs(none), null, JSON.stringify(none));
});

test('agentEnabled: the agent is on only when the guest config says so', () => {
  for (const on of ['1', 1, true, 'enabled=1', 'enabled=1,type=virtio', '1,fstrim_cloned_disks=1', 'type=virtio,enabled=1', 'enabled=true', 'ON']) assert.equal(agentEnabled(on), true, String(on));
  for (const off of [undefined, null, '', '0', 0, false, 'enabled=0', 'enabled=0,type=virtio', 'type=virtio', 'fstrim_cloned_disks=1', 'no']) assert.equal(agentEnabled(off), false, String(off));
});

test('osText: the agent first, then the setting in words, else nothing', () => {
  assert.equal(osText('win10', 'Windows Server 2019 Standard'), 'Windows Server 2019 Standard');
  assert.equal(osText('win10', null), 'Windows 10/2016/2019');
  assert.equal(osText('win10', '   '), 'Windows 10/2016/2019');
  assert.equal(osText('other', null), null);
  assert.equal(osText(null, null), null);
  assert.equal(osText(null, 'Ubuntu 22.04.3 LTS'), 'Ubuntu 22.04.3 LTS');
});

test('proxmoxOsSql: one expression over the two columns, with every label from the tables and nothing a caller could inject', () => {
  const sql = proxmoxOsSql('v.os_type', 'v.guest_os');
  assert.match(sql, /^COALESCE\(NULLIF\(btrim\(v\.guest_os\), ''\), CASE lower\(btrim\(COALESCE\(v\.os_type, ''\)\)\)/);
  for (const [k, v] of Object.entries({ ...QEMU_OS, ...LXC_OS })) assert.ok(sql.includes(`WHEN '${k}' THEN '${v}'`), k);
  assert.ok(sql.includes("WHEN 'other' THEN NULL") && sql.includes("WHEN '' THEN NULL"));
  assert.ok(sql.endsWith('ELSE btrim(v.os_type) END)'));
  assert.equal((sql.match(/\(/g) || []).length, (sql.match(/\)/g) || []).length, 'balanced');
});

// ------------------------------------------------------------------------------------------------ readGuestOs
const get = (answers, seen = []) => async (path) => { seen.push(path); const a = answers[path]; if (a instanceof Error) throw a; return a === undefined ? null : a; };
const OS = { result: { 'pretty-name': 'Ubuntu 22.04.3 LTS' } };

test('readGuestOs: asks the agent of a running QEMU guest whose agent is on, and only then', async () => {
  const seen = [];
  const g = get({ '/nodes/pve1/qemu/101/agent/get-osinfo': OS }, seen);
  assert.equal(await P.readGuestOs(g, 'qemu', 'running', { agent: '1' }, 'pve1', 101), 'Ubuntu 22.04.3 LTS');
  assert.deepEqual(seen, ['/nodes/pve1/qemu/101/agent/get-osinfo']);
  assert.equal(await P.readGuestOs(g, 'qemu', 'running', { agent: 'enabled=1,type=virtio' }, 'pve1', 101), 'Ubuntu 22.04.3 LTS');
  seen.length = 0;
  for (const [kind, status, cfg] of [['qemu', 'stopped', { agent: '1' }], ['qemu', 'running', {}], ['qemu', 'running', { agent: '0' }], ['qemu', 'running', null], ['lxc', 'running', { agent: '1' }], ['qemu', undefined, { agent: '1' }]]) {
    assert.equal(await P.readGuestOs(g, kind, status, cfg, 'pve1', 101), null, `${kind} ${status} ${JSON.stringify(cfg)}`);
  }
  assert.deepEqual(seen, [], 'no call was made where it could only fail');
});

test('readGuestOs: an agent that does not answer, answers nothing usable or breaks is not an error', async () => {
  const cfg = { agent: '1' };
  assert.equal(await P.readGuestOs(get({}), 'qemu', 'running', cfg, 'pve1', 101), null);                                          // a soft read that got HTTP 500: null
  assert.equal(await P.readGuestOs(get({ '/nodes/pve1/qemu/101/agent/get-osinfo': { result: {} } }), 'qemu', 'running', cfg, 'pve1', 101), null);
  assert.equal(await P.readGuestOs(get({ '/nodes/pve1/qemu/101/agent/get-osinfo': new Error('boom') }), 'qemu', 'running', cfg, 'pve1', 101), null);
});
