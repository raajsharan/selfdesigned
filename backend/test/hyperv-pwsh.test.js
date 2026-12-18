// Hyper-V over PowerShell remoting (services/hypervPwsh.js): the wrapper, the answer, the failures, the child's environment. Pure: no PowerShell, no database, no network.
//   npm run test:hyperv-pwsh
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const pwsh = require('../src/services/hypervPwsh');

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const DOC = { host: 'HV1', vms: [{ guid: 'g-1', name: 'web1' }] };
const base = { host: '10.0.0.5', port: 5986, https: true, verifyCert: false, username: 'CORP\\svc', password: 'S3cret-pw', listVms: true };

/** A child process that answers with what the test says. */
function fake({ out = '', err = '', code = 0, spawnError = null, hang = false } = {}) {
  const calls = [];
  const spawn = (bin, args, opts) => {
    calls.push({ bin, args, opts });
    if (spawnError) { const e = new EventEmitter(); e.stdout = new EventEmitter(); e.stderr = new EventEmitter(); e.kill = () => {}; process.nextTick(() => e.emit('error', spawnError)); return e; }
    const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.killed = false;
    c.kill = () => { c.killed = true; process.nextTick(() => c.emit('close', null)); };
    if (!hang) process.nextTick(() => { if (out) c.stdout.emit('data', out); if (err) c.stderr.emit('data', err); c.emit('close', code); });
    return c;
  };
  return { spawn, calls };
}
const withSpawn = async (f, fn) => { const real = pwsh.internals.spawn; pwsh.internals.spawn = f.spawn; try { return await fn(); } finally { pwsh.internals.spawn = real; } };

test('parse: the host\'s answer becomes the document', () => {
  assert.deepEqual(pwsh.parse(`HYPERV_B64:${b64(DOC)}\r\n`), DOC);
  assert.deepEqual(pwsh.parse(`banner\n\x1b[?1hHYPERV_B64:${b64(DOC)}\x1b[?1l\n`), DOC, 'noise and terminal escapes around it do not matter');
});

test('parse: what the host reports as an error, and what is not an answer', () => {
  assert.throws(() => pwsh.parse('AGENT_ERROR: the Hyper-V PowerShell module is not installed on this host\n'), (e) => e.message === 'the Hyper-V PowerShell module is not installed on this host');
  assert.throws(() => pwsh.parse(''), /did not return the VM data \(no output\)/);
  assert.throws(() => pwsh.parse('something else'), /did not return the VM data \(something else\)/);
  assert.throws(() => pwsh.parse(`HYPERV_B64:${Buffer.from('not json').toString('base64')}`), /could not be read/);
  assert.throws(() => pwsh.parse(`HYPERV_B64:${b64([1, 2])}`), /could not be read/, 'an array is not the document');
  assert.throws(() => pwsh.parse(`HYPERV_B64:${b64(null)}`), /could not be read/);
});

test('explain: a failed pwsh run becomes a sentence that says what to do, without the password', () => {
  assert.match(pwsh.explain('No supported WSMan client library was found', 1, 'x'), /PSWSMan/);
  assert.match(pwsh.explain('acquiring creds with username only failed: Unspecified GSS failure. Negotiate authentication failed', 1, 'x'), /gss-ntlmssp/);
  assert.match(pwsh.explain('Access is denied.', 1, 'x'), /^The username or password was rejected by the host: Access is denied/);
  assert.match(pwsh.explain('', 3, 'x'), /pwsh stopped with exit code 3/);
  const m = pwsh.explain('The WinRM client cannot process the request for S3cret-pw (host)', 1, 'S3cret-pw'); assert.ok(!m.includes('S3cret-pw') && m.includes('***'));
  assert.equal(pwsh.explain('line1\nline2\nline3\nline4\n', 1, ''), 'line2 line3 line4', 'the last three lines');
});

test('wrapper: HTTPS, the certificate check, the port, the host name', () => {
  const w = pwsh.wrapper(base);
  assert.match(w, /\$p\.UseSSL = \$true/); assert.match(w, /-SkipCACheck -SkipCNCheck/); assert.match(w, /Port = 5986/); assert.match(w, /ComputerName = '10\.0\.0\.5'/);
  assert.ok(!w.includes('S3cret-pw'), 'the password is not in the script'); assert.ok(!w.includes('CORP'), 'nor the user name: both come from the environment');
  const checked = pwsh.wrapper({ ...base, verifyCert: true }); assert.ok(!/SkipCACheck/.test(checked), 'a checked certificate is not skipped');
  const http = pwsh.wrapper({ ...base, https: false, port: 5985 }); assert.ok(!/UseSSL/.test(http) || !/\$p\.UseSSL = \$true/.test(http)); assert.ok(!/SkipCACheck/.test(http)); assert.match(http, /Port = 5985/);
  assert.match(pwsh.wrapper({ ...base, host: "o'brian" }), /ComputerName = 'o''brian'/, 'a quote in the host name is doubled, it cannot end the string');
  assert.match(pwsh.wrapper({ ...base, port: '5986; Remove-Item x' }), /Port = 5986;/, 'the port is a number whatever was sent');
});

test('collect: the arguments, the environment and the document', async () => {
  const f = fake({ out: `HYPERV_B64:${b64(DOC)}\n` });
  process.env.JWT_SECRET = 'jwt-secret-value'; process.env.DB_PASSWORD = 'db-secret-value'; process.env.ENCRYPTION_KEY = 'enc-secret-value';
  const doc = await withSpawn(f, () => pwsh.collect(base));
  assert.deepEqual(doc, DOC);
  const c = f.calls[0];
  assert.equal(c.bin, process.env.HYPERV_PWSH || 'pwsh');
  assert.deepEqual(c.args.slice(0, 3), ['-NonInteractive', '-NoProfile', '-EncodedCommand']);
  assert.ok(!c.args.join(' ').includes('S3cret-pw') && !c.args.join(' ').includes('CORP'), 'no login in the command line');
  assert.equal(Buffer.from(c.args[3], 'base64').toString('utf16le'), pwsh.wrapper(base), 'the encoded command is the wrapper');
  assert.equal(c.opts.env.HYPERV_PASS, 'S3cret-pw'); assert.equal(c.opts.env.HYPERV_USER, 'CORP\\svc'); assert.equal(c.opts.env.HYPERV_LISTVMS, '1'); assert.equal(c.opts.env.HYPERV_PS1, pwsh.SCRIPT);
  assert.ok(/hyperv_discover_compat\.ps1$/.test(pwsh.SCRIPT));
  for (const k of ['JWT_SECRET', 'DB_PASSWORD', 'ENCRYPTION_KEY']) assert.equal(c.opts.env[k], undefined, `${k} is not handed to the child`);
  assert.ok(c.opts.env.PATH || c.opts.env.Path, 'PATH is'); assert.deepEqual(c.opts.stdio, ['ignore', 'pipe', 'pipe']);
  await withSpawn(f, () => pwsh.collect({ ...base, listVms: false })); assert.equal(f.calls[1].opts.env.HYPERV_LISTVMS, '0');
});

test('collect: failures', async () => {
  await assert.rejects(() => withSpawn(fake({ spawnError: Object.assign(new Error('spawn pwsh ENOENT'), { code: 'ENOENT' }) }), () => pwsh.collect(base)), /PowerShell \(pwsh\) is not installed on this server.*HYPERV_PWSH/);
  await assert.rejects(() => withSpawn(fake({ spawnError: Object.assign(new Error('EACCES'), { code: 'EACCES' }) }), () => pwsh.collect(base)), /Could not start PowerShell/);
  await assert.rejects(() => withSpawn(fake({ err: 'Access is denied.', code: 1 }), () => pwsh.collect(base)), /rejected by the host/);
  await assert.rejects(() => withSpawn(fake({ err: 'WinRM cannot process the request for S3cret-pw', code: 1 }), () => pwsh.collect(base)), (e) => !e.message.includes('S3cret-pw'));
  await assert.rejects(() => withSpawn(fake({ out: 'AGENT_ERROR: Access to the path is denied\n', code: 0 }), () => pwsh.collect(base)), (e) => e.message === 'Access to the path is denied');
  await assert.rejects(() => withSpawn(fake({ out: 'nothing useful', code: 0 }), () => pwsh.collect(base)), /did not return the VM data/);
  // a spawn that throws at once
  const real = pwsh.internals.spawn; pwsh.internals.spawn = () => { throw new Error('boom'); };
  try { await assert.rejects(() => pwsh.collect(base), /Could not start PowerShell \(pwsh\): boom/); } finally { pwsh.internals.spawn = real; }
});

test('collect: a run that does not finish is stopped', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fake({ hang: true });
  const p = withSpawn(f, () => pwsh.collect(base));
  t.mock.timers.tick(15 * 60 * 1000 + 1);
  await assert.rejects(p, /did not finish within 15 minutes/);
});
