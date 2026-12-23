// Agent installs (ManageEngine, Nessus) on Windows assets: Ansible over WinRM first, the way the reference project does it, and over the
// asset's own OpenSSH Server when WinRM does not answer, with a clear message when neither does.
// Pure: the port probe and the playbook runner are replaced, so no Ansible, no WinRM and no Windows host are needed.
//   npm run test:windows-transport
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const path = require('path');
const wt = require('../src/services/windowsTransport');

const real = { probe: wt.internals.probe, runPlaybook: wt.internals.runPlaybook };
const ENV = ['AGENT_WINDOWS_TRANSPORT', 'AGENT_WINRM_PORT', 'AGENT_WINRM_HTTPS'];
let calls, probed;
// `open` maps a port to the probe result for it; a port not listed is refused. `run` is a result, or a function of the call (and its
// index) that returns one.
function stub(open, run) {
  probed = [];
  wt.internals.probe = async (host, port) => { probed.push(`${host}:${port}`); return port in open ? open[port] : 'ECONNREFUSED'; };
  wt.internals.runPlaybook = async (a) => {
    calls.push(a);
    return typeof run === 'function' ? run(a, calls.length - 1) : (run || { kind: 'present', version: '1.0', log: '' });
  };
}
const win = { host: '192.168.30.191', os: 'windows', username: 'administrator', password: 'pw-secret' };
const args = (asset = win) => ({ playbook: 'x.yml', marker: 'X', asset, vars: {} });
const clean = () => { for (const k of ENV) delete process.env[k]; };

beforeEach(() => { calls = []; probed = []; clean(); });
afterEach(() => { Object.assign(wt.internals, real); clean(); });

test('WinRM answers: the run goes over WinRM on port 5985 with plain HTTP', async () => {
  stub({ 5985: true, 22: true });
  const r = await wt.runOnAsset(args());
  assert.equal(r.kind, 'present');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].winrm, { port: 5985, https: false });
  assert.equal(calls[0].asset.host, '192.168.30.191');
});

test('WinRM refused, SSH answers: the run goes over SSH (no winrm option)', async () => {
  stub({ 22: true });
  const r = await wt.runOnAsset(args());
  assert.equal(r.kind, 'present');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].winrm, null);
});

test('only the WinRM port and 22 are probed, and never SMB', async () => {
  stub({ 5985: true });
  await wt.runOnAsset(args());
  assert.deepEqual(probed.sort(), ['192.168.30.191:22', '192.168.30.191:5985']);
});

test('both ports are probed at once: a slow WinRM probe does not hold up the SSH one', async () => {
  let asked22;
  const seen22 = new Promise((r) => { asked22 = r; });
  wt.internals.probe = async (host, port) => {
    probed.push(port);
    if (port === 22) { asked22(); return true; }
    await seen22;   // the WinRM port only answers once 22 has been asked: probing one after the other would hang here
    return 'ECONNREFUSED';
  };
  wt.internals.runPlaybook = async (a) => { calls.push(a); return { kind: 'present', version: '1.0', log: '' }; };
  const tooSlow = new Promise((_, reject) => setTimeout(() => reject(new Error('the two ports were probed one after the other')), 3000).unref());
  const r = await Promise.race([wt.runOnAsset(args()), tooSlow]);
  assert.equal(r.kind, 'present');
  assert.equal(calls[0].winrm, null);
  assert.deepEqual(probed.sort(), [22, 5985]);
});

test('neither port answers: an unreachable result that names both, and Ansible is never started', async () => {
  stub({});
  const r = await wt.runOnAsset(args());
  assert.equal(r.kind, 'unreachable');
  assert.equal(calls.length, 0, 'Ansible must not be started');
  assert.match(r.msg, /Nothing answers on 192\.168\.30\.191/);
  assert.match(r.msg, /WinRM \(port 5985\)/);
  assert.match(r.msg, /SSH \(port 22\)/);
  assert.match(r.msg, /Enable-PSRemoting -Force/);
  assert.match(r.msg, /install OpenSSH Server/);
  assert.doesNotMatch(r.msg, /SMB|445/);
});

test('both ports time out: the message says so and blames the firewall or the host being off', async () => {
  stub({ 5985: 'timeout', 22: 'timeout' });
  const r = await wt.runOnAsset(args());
  assert.equal(r.kind, 'unreachable');
  assert.match(r.msg, /No answer from 192\.168\.30\.191 \(timed out\)/);
  assert.match(r.msg, /firewall/);
  assert.equal(calls.length, 0);
});

test('a name that does not resolve says so, whichever way it failed', async () => {
  for (const code of ['ENOTFOUND', 'EAI_AGAIN']) {
    stub({ 5985: code, 22: code });
    const r = await wt.runOnAsset(args({ ...win, host: 'no-such-host' }));
    assert.equal(r.kind, 'unreachable', code);
    assert.match(r.msg, /"no-such-host" could not be resolved/);
    assert.equal(calls.length, 0);
  }
});

test('a Linux asset is never probed and never gets a winrm option', async () => {
  stub({});
  const r = await wt.runOnAsset(args({ ...win, os: 'linux' }));
  assert.equal(r.kind, 'present');
  assert.equal(probed.length, 0);
  assert.equal('winrm' in calls[0], false);
  assert.equal(calls[0].playbook, 'x.yml');
});

test('AGENT_WINDOWS_TRANSPORT=ssh skips WinRM entirely', async () => {
  process.env.AGENT_WINDOWS_TRANSPORT = 'ssh';
  stub({ 5985: true, 22: true });
  const r = await wt.runOnAsset(args());
  assert.equal(r.kind, 'present');
  assert.deepEqual(probed, ['192.168.30.191:22'], 'the WinRM port is not even probed');
  assert.equal(calls[0].winrm, null);

  stub({});
  const none = await wt.runOnAsset(args());
  assert.equal(none.kind, 'unreachable');
  assert.match(none.msg, /not on SSH \(port 22\)/);
  assert.match(none.msg, /remove AGENT_WINDOWS_TRANSPORT/);
});

test('AGENT_WINRM_PORT moves the probe, 5986 and AGENT_WINRM_HTTPS turn on HTTPS, and the messages follow', async () => {
  process.env.AGENT_WINRM_PORT = '5986';
  stub({ 5986: true });
  await wt.runOnAsset(args());
  assert.deepEqual(calls[0].winrm, { port: 5986, https: true });

  process.env.AGENT_WINRM_PORT = '15985';
  process.env.AGENT_WINRM_HTTPS = 'true';
  stub({ 15985: true });
  await wt.runOnAsset(args());
  assert.deepEqual(calls[1].winrm, { port: 15985, https: true });

  stub({});
  assert.match((await wt.runOnAsset(args())).msg, /WinRM \(port 15985\)/);
});

test('a nonsense AGENT_WINRM_PORT is reported as a failed result naming the setting, and nothing is run', async () => {
  for (const v of ['yes-please', '0', '70000', '12.5']) {
    process.env.AGENT_WINRM_PORT = v;
    stub({ 5985: true, 22: true });
    const r = await wt.runOnAsset(args());
    assert.equal(r.kind, 'failed', v);
    assert.match(r.msg, /AGENT_WINRM_PORT/, v);
    assert.equal(calls.length, 0, v);
  }
});

test('WinRM cannot connect but SSH answers: the same run is made once more over SSH', async () => {
  stub({ 5985: true, 22: true }, (a) => (a.winrm ? { kind: 'unreachable', msg: 'winrm send_input timeout', log: 'l1' } : { kind: 'present', version: '2.0', log: 'l2' }));
  const r = await wt.runOnAsset(args());
  assert.equal(r.kind, 'present');
  assert.equal(r.version, '2.0');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].winrm, { port: 5985, https: false });
  assert.equal(calls[1].winrm, null);
});

test('no fallback when OpenSSH does not answer: the WinRM failure is the result, labelled as such', async () => {
  stub({ 5985: true }, { kind: 'unreachable', msg: 'the connection was reset', log: '' });
  const r = await wt.runOnAsset(args());
  assert.equal(calls.length, 1);
  assert.equal(r.kind, 'unreachable');
  assert.equal(r.msg, 'the connection was reset (over WinRM (port 5985))');
});

test('a failed LOGIN over WinRM is not retried over SSH: a wrong password would be tried twice', async () => {
  stub({ 5985: true, 22: true }, { kind: 'login_failed', msg: 'the login was refused', log: '' });
  const r = await wt.runOnAsset(args());
  assert.equal(r.kind, 'login_failed');
  assert.equal(calls.length, 1);
});

test('a failed retry over SSH leaves the WinRM failure as the answer', async () => {
  stub({ 5985: true, 22: true }, (a) => (a.winrm ? { kind: 'unreachable', msg: 'winrm: no route', log: '' } : { kind: 'failed', msg: 'ssh: no shell', log: '' }));
  const r = await wt.runOnAsset(args());
  assert.equal(calls.length, 2);
  assert.equal(r.kind, 'unreachable');
  assert.equal(r.msg, 'winrm: no route (over WinRM (port 5985))');
});

test('a failure over WinRM says how the host was reached; over SSH the text is left alone', async () => {
  stub({ 5985: true }, { kind: 'failed', msg: 'The installer exited with code 1603', log: 'l' });
  let r = await wt.runOnAsset(args());
  assert.equal(r.kind, 'failed');
  assert.equal(r.msg, 'The installer exited with code 1603 (over WinRM (port 5985))');
  stub({ 22: true }, { kind: 'failed', msg: 'The installer exited with code 1603', log: 'l' });
  r = await wt.runOnAsset(args());
  assert.equal(r.msg, 'The installer exited with code 1603');
});

test('present / missing keep their kind and their wording over WinRM', async () => {
  for (const kind of ['present', 'missing']) {
    stub({ 5985: true }, { kind, version: '2.0', msg: 'the agent is there', log: '' });
    const r = await wt.runOnAsset(args());
    assert.equal(r.kind, kind);
    assert.equal(r.version, '2.0');
    assert.equal(r.msg, 'the agent is there', 'a successful check keeps its own wording');
  }
  stub({ 5985: true }, { kind: 'login_failed', msg: 'm', log: '' });
  assert.equal((await wt.runOnAsset(args())).kind, 'login_failed');
});

test('pywinrm missing on this server gives the install hint, wherever the traceback puts the word, and the raw log is kept', async () => {
  const logs = [
    "ModuleNotFoundError: No module named 'winrm'",
    'winrm or requests is not installed: No module named winrm',
    'Traceback (most recent call last):\n  File "x.py", line 3, in <module>\n    import pywinrm\nModuleNotFoundError: No module named \'pywinrm\'',
    'ImportError: something went wrong while importing pywinrm',
    'Traceback (most recent call last):\\n  File \\"x.py\\"\\nModuleNotFoundError: No module named \'winrm\'',
  ];
  for (const log of logs) {
    calls = [];
    stub({ 5985: true, 22: true }, { kind: 'failed', msg: 'AGENT_ERROR: the connection plugin stopped', log });
    const r = await wt.runOnAsset(args());
    assert.equal(r.kind, 'failed', log.slice(0, 50));
    assert.match(r.msg, /no pywinrm/, log.slice(0, 50));
    assert.match(r.msg, /pip install -r backend\/ansible\/requirements\.txt/, log.slice(0, 50));
    assert.equal(r.log, log, 'the raw log is still handed back for the run log');
    assert.equal(calls.length, 1, 'a missing library is not retried over SSH');
  }
});

test('a log that merely says ImportError keeps the playbook\'s own sentence, which names the asset', async () => {
  // Tested against the WHOLE Ansible log, so a bare ModuleNotFoundError anywhere in it (an Ansible plugin warning, the asset's own
  // installer log) must not throw away the playbook's AGENT_ERROR sentence for an instruction aimed at the wrong machine.
  const innocent = [
    '[WARNING]: Skipping plugin (/usr/lib/python3/dist-packages/ansible/plugins/callback/foo.py) as it seems to be invalid: ImportError: cannot import name \'display\'',
    'MSI (s) (A4:B8) [11:02:17:390]: agent bootstrap wrote: ModuleNotFoundError: No module named \'win32com\'',
    'ansible-core 2.16 deprecation: ImportError will be raised for collections built against an older base',
  ];
  for (const log of innocent) {
    stub({ 5985: true }, { kind: 'failed', msg: 'AGENT_ERROR: The ManageEngine installer failed on the asset (exit code 1603)', log });
    const r = await wt.runOnAsset(args());
    assert.equal(r.msg, 'AGENT_ERROR: The ManageEngine installer failed on the asset (exit code 1603) (over WinRM (port 5985))', log.slice(0, 60));
    assert.doesNotMatch(r.msg, /pywinrm/, log.slice(0, 60));
  }
});

test('the same words over SSH are not rewritten as a WinRM problem', async () => {
  stub({ 22: true }, { kind: 'failed', msg: 'No module named winrm', log: '' });
  assert.equal((await wt.runOnAsset(args())).msg, 'No module named winrm');
});

test('the password reaches the runner untouched and never appears in a result', async () => {
  stub({});
  const r = await wt.runOnAsset(args());
  assert.equal(JSON.stringify(r).includes('pw-secret'), false);
  stub({ 5985: true }, { kind: 'failed', msg: 'it went wrong', log: '' });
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
  assert.deepEqual(probed.sort(), ['192.168.30.191:22', '192.168.30.191:5985']);

  const me = require('../src/services/meAnsibleService');
  probed = [];
  const r2 = await me.runAsset({ host: win.host, os: 'windows', username: 'administrator', location: 'Burlington' }, 'pw-secret', { windows_dest_dir: 'C:\\Temp' }, 'verify');
  assert.equal(r2.kind, 'unreachable');
  assert.match(r2.msg, /Nothing answers on 192\.168\.30\.191/);
  assert.deepEqual(probed.sort(), ['192.168.30.191:22', '192.168.30.191:5985']);
});

test('no SMB path is left anywhere in the agent install code', () => {
  for (const f of ['src/services/windowsTransport.js', 'src/services/ansibleRunner.js', 'src/services/meAnsibleService.js', 'src/services/nessusAnsibleService.js', 'ansible/me_agent.yml', 'ansible/nessus_agent.yml']) {
    const src = fs.readFileSync(path.resolve(__dirname, '..', f), 'utf8');
    assert.doesNotMatch(src, /\bsmb\b|win_deploy|impacket|windows_smb/i, `${f} must not mention SMB, win_deploy or impacket`);
  }
  assert.equal(fs.existsSync(path.resolve(__dirname, '../scripts/win_deploy.py')), false, 'the SMB helper is gone');
});

test('the runner builds a WinRM connection for the winrm option, and SSH with a PowerShell shell without it', () => {
  const runner = fs.readFileSync(path.resolve(__dirname, '../src/services/ansibleRunner.js'), 'utf8');
  assert.match(runner, /ansible_connection: 'winrm'/, 'runPlaybook must offer the winrm option');
  assert.match(runner, /ansible_winrm_transport: 'ntlm'/, 'WinRM logs in with NTLM, as the reference project does');
  assert.match(runner, /ansible_shell_type: 'powershell'/, 'a Windows asset over SSH gets a PowerShell shell');
});

test('Hyper-V discovery still has its own WinRM path, untouched by any of this', () => {
  const hyperv = fs.readFileSync(path.resolve(__dirname, '../src/services/hypervService.js'), 'utf8');
  assert.match(hyperv, /winrm/i, 'hypervService.js is the feature that uses WinRM');
});
