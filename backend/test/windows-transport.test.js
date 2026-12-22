// Agent installs (ManageEngine, Nessus) on Windows assets: SSH when OpenSSH Server answers on port 22, otherwise SMB on port 445,
// with a clear message when neither does. WinRM is not part of this path at all.
// Pure: the port probe and the playbook runner are replaced, so no Ansible, no SMB and no Windows host are needed.
//   npm run test:windows-transport
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const path = require('path');
const wt = require('../src/services/windowsTransport');

const real = { probe: wt.internals.probe, runPlaybook: wt.internals.runPlaybook };
let calls, probed;
// `open` maps a port to the probe result for it; a port not listed is refused.
function stub(open, run) {
  probed = [];
  wt.internals.probe = async (host, port) => { probed.push(`${host}:${port}`); return port in open ? open[port] : 'ECONNREFUSED'; };
  wt.internals.runPlaybook = async (args) => { calls.push(args); return typeof run === 'function' ? run(args) : (run || { kind: 'present', version: '1.0', log: '' }); };
}
const win = { host: '192.168.30.191', os: 'windows', username: 'administrator', password: 'pw-secret' };
const args = (asset = win) => ({ playbook: 'x.yml', marker: 'X', asset, vars: {} });

beforeEach(() => { calls = []; probed = []; delete process.env.AGENT_SMB_PORT; });
afterEach(() => { Object.assign(wt.internals, real); delete process.env.AGENT_SMB_PORT; });

test('SSH answers: the run goes over SSH, exactly as before', async () => {
  stub({ 22: true, 445: true });
  const r = await wt.runOnAsset(args());
  assert.equal(r.kind, 'present');
  assert.equal(calls.length, 1);
  assert.ok(!calls[0].smb, 'over SSH the playbook must not be asked for the SMB plays');
  assert.equal(calls[0].asset.host, '192.168.30.191');
});

test('the reported case: SSH refused, SMB answers -> the run goes over SMB', async () => {
  stub({ 22: 'ECONNREFUSED', 445: true });
  const r = await wt.runOnAsset(args());
  assert.equal(r.kind, 'present');
  assert.equal(calls[0].smb, true);
  assert.equal(calls[0].asset.host, '192.168.30.191');
});

test('only 22 and 445 are probed: WinRM is not tried at all', async () => {
  stub({ 445: true });
  await wt.runOnAsset(args());
  assert.deepEqual(probed.sort(), ['192.168.30.191:22', '192.168.30.191:445']);
});

test('both ports are probed at once: a slow port 22 does not hold up 445', async () => {
  let asked445;
  const seen445 = new Promise((r) => { asked445 = r; });
  wt.internals.probe = async (host, port) => {
    probed.push(port);
    if (port !== 22) { asked445(); return true; }
    await seen445;   // port 22 only answers once 445 has been asked: probing one after the other would hang here
    return 'ECONNREFUSED';
  };
  wt.internals.runPlaybook = async (a) => { calls.push(a); return { kind: 'present', version: '1.0', log: '' }; };
  const tooSlow = new Promise((_, reject) => setTimeout(() => reject(new Error('the two ports were probed one after the other')), 3000).unref());
  const r = await Promise.race([wt.runOnAsset(args()), tooSlow]);
  assert.equal(r.kind, 'present');
  assert.equal(calls[0].smb, true);
  assert.deepEqual(probed.sort(), [22, 445]);
});

test('neither port answers: an unreachable result that names both, and Ansible is never started', async () => {
  stub({});
  const r = await wt.runOnAsset(args());
  assert.equal(r.kind, 'unreachable');
  assert.equal(calls.length, 0, 'Ansible must not be started');
  assert.match(r.msg, /Nothing answers on 192\.168\.30\.191/);
  assert.match(r.msg, /SSH \(port 22\)/);
  assert.match(r.msg, /SMB \(port 445\)/);
  assert.match(r.msg, /Install OpenSSH Server on the asset/);
  assert.match(r.msg, /File and Printer Sharing \(TCP 445\)/);
  assert.doesNotMatch(r.msg, /winrm/i);
});

test('both ports time out: the message says so and blames the firewall or the host being off', async () => {
  stub({ 22: 'timeout', 445: 'timeout' });
  const r = await wt.runOnAsset(args());
  assert.equal(r.kind, 'unreachable');
  assert.match(r.msg, /No answer from 192\.168\.30\.191 \(timed out\)/);
  assert.match(r.msg, /firewall/);
  assert.equal(calls.length, 0);
});

test('a name that does not resolve says so, whichever way it failed', async () => {
  for (const code of ['ENOTFOUND', 'EAI_AGAIN']) {
    stub({ 22: code, 445: code });
    const r = await wt.runOnAsset(args({ ...win, host: 'no-such-host' }));
    assert.equal(r.kind, 'unreachable', code);
    assert.match(r.msg, /"no-such-host" could not be resolved/);
    assert.equal(calls.length, 0);
  }
});

test('a Linux asset is never probed and never gets an smb flag', async () => {
  stub({});
  const r = await wt.runOnAsset(args({ ...win, os: 'linux' }));
  assert.equal(r.kind, 'present');
  assert.equal(probed.length, 0);
  assert.equal('smb' in calls[0], false);
  assert.equal(calls[0].playbook, 'x.yml');
});

test('a failure over SMB says how the host was reached; over SSH the text is left alone', async () => {
  stub({ 445: true }, { kind: 'failed', msg: 'The installer exited with code 1603', log: 'l' });
  let r = await wt.runOnAsset(args());
  assert.equal(r.kind, 'failed');
  assert.equal(r.msg, 'The installer exited with code 1603 (over SMB (port 445))');
  stub({ 22: true }, { kind: 'failed', msg: 'The installer exited with code 1603', log: 'l' });
  r = await wt.runOnAsset(args());
  assert.equal(r.msg, 'The installer exited with code 1603');
});

test('present / missing / login_failed keep their kind over SMB, and a result is not relabelled', async () => {
  for (const kind of ['present', 'missing', 'login_failed', 'unreachable']) {
    stub({ 445: true }, { kind, version: '2.0', msg: 'm', log: '' });
    assert.equal((await wt.runOnAsset(args())).kind, kind, kind);
  }
  stub({ 445: true }, { kind: 'present', version: '2.0', msg: 'the agent is there', log: '' });
  const r = await wt.runOnAsset(args());
  assert.equal(r.version, '2.0');
  assert.equal(r.msg, 'the agent is there', 'a successful check keeps its own wording');
});

test('impacket missing on this server gives the install hint, not a raw Python error', async () => {
  stub({ 445: true }, { kind: 'failed', msg: 'AGENT_ERROR: ModuleNotFoundError', log: "No module named 'impacket'" });
  const r = await wt.runOnAsset(args());
  assert.equal(r.kind, 'failed');
  assert.match(r.msg, /impacket/);
  assert.match(r.msg, /pip install -r backend\/scripts\/requirements\.txt/);
  assert.equal(r.log, "No module named 'impacket'");
});

test('impacket is recognised wherever the traceback puts the word, and the real log is kept', async () => {
  // A traceback names the module on its import line and the failure on the line under it, either way round, and Ansible's own
  // log carries the newlines escaped.
  const logs = [
    "ModuleNotFoundError: No module named 'impacket'",
    'Traceback (most recent call last):\n  File "/asset_invent/backend/scripts/win_deploy.py", line 33, in <module>\n    from impacket.smbconnection import SMBConnection\nImportError: cannot import name \'SMBConnection\'',
    'Traceback (most recent call last):\\n  File \\"/asset_invent/backend/scripts/win_deploy.py\\", line 34, in <module>\\n    from impacket.dcerpc.v5 import transport\\nModuleNotFoundError: No module named \'impacket.dcerpc\'',
    "ImportError: libffi.so.7: cannot open shared object file, needed by impacket's crypto",
  ];
  for (const log of logs) {
    stub({ 445: true }, { kind: 'failed', msg: 'AGENT_ERROR: the SMB helper stopped', log });
    const r = await wt.runOnAsset(args());
    assert.match(r.msg, /the server that runs Ansible has no impacket/, log.slice(0, 60));
    assert.match(r.msg, /pip install -r backend\/scripts\/requirements\.txt/, log.slice(0, 60));
    assert.equal(r.log, log, 'the raw log is still handed back for the run log');
  }
});

test('a log that merely says ImportError keeps the playbook\'s own sentence, which names the asset', async () => {
  // Tested against the WHOLE Ansible log, so a bare ModuleNotFoundError anywhere in it - an Ansible plugin warning, the
  // asset's own installer log - used to throw away the playbook's AGENT_ERROR sentence and replace it with an instruction
  // aimed at the wrong machine. Every alternative now has to name impacket.
  const innocent = [
    '[WARNING]: Skipping plugin (/usr/lib/python3/dist-packages/ansible/plugins/callback/foo.py) as it seems to be invalid: ImportError: cannot import name \'display\'',
    'MSI (s) (A4:B8) [11:02:17:390]: agent bootstrap wrote: ModuleNotFoundError: No module named \'win32com\'',
    'ansible-core 2.16 deprecation: ImportError will be raised for collections built against an older base',
    'ModuleNotFoundError: No module named \'pywinrm\'',
  ];
  for (const log of innocent) {
    stub({ 445: true }, { kind: 'failed', msg: 'AGENT_ERROR: The ManageEngine installer failed on the asset (exit code 1603)', log });
    const r = await wt.runOnAsset(args());
    assert.equal(r.msg, 'AGENT_ERROR: The ManageEngine installer failed on the asset (exit code 1603) (over SMB (port 445))', log.slice(0, 60));
    assert.doesNotMatch(r.msg, /impacket/, log.slice(0, 60));
  }
});

test('no python3 on this server is named as this server\'s problem, with the fix', async () => {
  stub({ 445: true }, { kind: 'failed', msg: 'AGENT_ERROR: the SMB helper could not be started on this server', log: '' });
  const r = await wt.runOnAsset(args());
  assert.equal(r.kind, 'failed');
  assert.match(r.msg, /python3 is not installed on this server|AGENT_PYTHON/);
  assert.match(r.msg, /this server/);
});

test('the same words over SSH are not rewritten as an SMB problem', async () => {
  stub({ 22: true }, { kind: 'failed', msg: 'No module named impacket', log: '' });
  assert.equal((await wt.runOnAsset(args())).msg, 'No module named impacket');
});

test('AGENT_SMB_PORT moves the probe and is named in the messages', async () => {
  process.env.AGENT_SMB_PORT = '4445';
  stub({ 4445: true }, { kind: 'failed', msg: 'boom', log: '' });
  const r = await wt.runOnAsset(args());
  assert.deepEqual(probed.sort(), ['192.168.30.191:22', '192.168.30.191:4445']);
  assert.equal(calls[0].smb, true);
  assert.equal(r.msg, 'boom (over SMB (port 4445))');

  process.env.AGENT_SMB_PORT = '4445';
  stub({});
  assert.match((await wt.runOnAsset(args())).msg, /SMB \(port 4445\)/);
});

test('a nonsense AGENT_SMB_PORT does not break the probe: the standard port is tried', async () => {
  process.env.AGENT_SMB_PORT = 'yes-please';
  stub({ 445: true });
  const r = await wt.runOnAsset(args());
  assert.equal(r.kind, 'present');
  assert.deepEqual(probed.sort(), ['192.168.30.191:22', '192.168.30.191:445']);
});

test('the password reaches the runner untouched and never appears in a result', async () => {
  stub({});
  const r = await wt.runOnAsset(args());
  assert.equal(JSON.stringify(r).includes('pw-secret'), false);
  stub({ 445: true }, { kind: 'failed', msg: 'it went wrong', log: '' });
  const r2 = await wt.runOnAsset(args());
  assert.equal(calls[0].asset.password, 'pw-secret');
  assert.equal(JSON.stringify(r2).includes('pw-secret'), false);
});

test('the real probe: true for an open port, ECONNREFUSED for a closed one', async () => {
  const srv = net.createServer((s) => s.destroy());
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  try { assert.equal(await real.probe('127.0.0.1', port, 2000), true); } finally { await new Promise((r) => srv.close(r)); }
  assert.equal(await real.probe('127.0.0.1', port, 2000), 'ECONNREFUSED');
});

test('the Nessus and ManageEngine runs both go through the transport choice', async () => {
  const nessus = require('../src/services/nessusAnsibleService');
  stub({});   // nothing answers
  const cfg = { linking_key: 'k', manager_host: '', manager_port: '', windows_dest_dir: 'C:\\Temp', windows_setup_path: '', groups: '' };
  const r1 = await nessus.runAsset(win, cfg, 'verify');
  assert.equal(r1.kind, 'unreachable');
  assert.match(r1.msg, /Nothing answers on 192\.168\.30\.191/);
  assert.equal(calls.length, 0);
  assert.deepEqual(probed.sort(), ['192.168.30.191:22', '192.168.30.191:445']);

  const me = require('../src/services/meAnsibleService');
  probed = [];
  const r2 = await me.runAsset({ host: win.host, os: 'windows', username: 'administrator', location: 'Burlington' }, 'pw-secret', { windows_dest_dir: 'C:\\Temp' }, 'verify');
  assert.equal(r2.kind, 'unreachable');
  assert.match(r2.msg, /Nothing answers on 192\.168\.30\.191/);
  assert.deepEqual(probed.sort(), ['192.168.30.191:22', '192.168.30.191:445']);
});

test('the agent install transport has no WinRM left in its code', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../src/services/windowsTransport.js'), 'utf8');
  // Comments are allowed to say WinRM is not used here; the code itself must not probe a WinRM port or pass a winrm option.
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '');
  assert.doesNotMatch(code, /winrm/i, 'windowsTransport.js must not use WinRM');
  assert.doesNotMatch(code, /5985|5986/, 'the WinRM ports must not be probed any more');
});

test('the agent services tell the next reader which two transports a Windows asset gets', () => {
  // The page shows these sentences to nobody, but the next person to change this path reads them first, and "SSH or WinRM"
  // sent one straight to a transport this feature does not have.
  for (const name of ['nessusAnsibleService.js', 'meAnsibleService.js']) {
    const src = fs.readFileSync(path.resolve(__dirname, `../src/services/${name}`), 'utf8');
    assert.doesNotMatch(src, /winrm/i, `${name} must not mention WinRM: an agent install is SSH or SMB`);
  }
  const nessusSrc = fs.readFileSync(path.resolve(__dirname, '../src/services/nessusAnsibleService.js'), 'utf8');
  assert.match(nessusSrc, /over SSH or SMB, whichever answers/, 'the runAsset comment must say how a Windows asset is reached');
});

test('Hyper-V discovery still has its own WinRM path, untouched by any of this', () => {
  // A different feature that legitimately uses WinRM: the agent work must not have taken its transport away.
  const runner = fs.readFileSync(path.resolve(__dirname, '../src/services/ansibleRunner.js'), 'utf8');
  assert.match(runner, /ansible_connection: 'winrm'/, 'runPlaybook must still offer the winrm option');
  const hyperv = fs.readFileSync(path.resolve(__dirname, '../src/services/hypervService.js'), 'utf8');
  assert.match(hyperv, /winrm/i, 'hypervService.js is the feature that uses WinRM');
});
