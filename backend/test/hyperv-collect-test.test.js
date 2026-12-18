// Administration > Hyper-V Collect Test (services/hypervWmiCollect.js): the arguments, the environment, the document and the failures. Pure: no Python, no database, no network.
//   npm run test:hyperv-collect
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const wmi = require('../src/services/hypervWmiCollect');

const DOC = { CollectionTime: '2026-12-19T10:00:00', Host: { Hostname: 'HV1', IPAddress: '10.0.0.5', Disks: [] }, VMCount: 2, VMs: [{ VMName: 'web1', VMID: 'g-1', State: 2 }, { VMName: 'db1', VMID: 'g-2', State: 3 }] };
const base = { host: '10.0.0.5', username: 'CORP\\svc', password: 'S3cret-pw', domain: 'CORP' };

/** A child process that answers with what the test says. */
function fake({ out = '', err = '', code = 0, spawnError = null, throwOnSpawn = null, hang = false } = {}) {
  const calls = [];
  const spawn = (bin, args, opts) => {
    calls.push({ bin, args, opts });
    if (throwOnSpawn) throw throwOnSpawn;
    const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
    c.kill = () => { process.nextTick(() => c.emit('close', null)); };
    if (spawnError) { process.nextTick(() => c.emit('error', spawnError)); return c; }
    if (!hang) process.nextTick(() => { if (out) c.stdout.emit('data', out); if (err) c.stderr.emit('data', err); c.emit('close', code); });
    return c;
  };
  return { spawn, calls };
}
const withSpawn = async (f, fn) => { const real = wmi.internals.spawn; wmi.internals.spawn = f.spawn; try { return await fn(); } finally { wmi.internals.spawn = real; } };
const rejected = async (f, cfg = base) => { try { await withSpawn(f, () => wmi.collect(cfg)); } catch (e) { return e; } assert.fail('expected a rejection'); };

test('collect: the script gets the host as arguments and the password only in its environment', async () => {
  process.env.JWT_SECRET = 'j'.repeat(64); process.env.DB_PASSWORD = 'dbpw-should-not-leak';
  const f = fake({ out: JSON.stringify(DOC) });
  const r = await withSpawn(f, () => wmi.collect(base));
  assert.deepEqual(r, DOC);
  const { args, opts } = f.calls[0];
  assert.equal(args[0], wmi.SCRIPT); assert.deepEqual(args.slice(1), ['--host=10.0.0.5', '--user=CORP\\svc', '--domain=CORP']);
  assert.ok(!args.join(' ').includes('S3cret-pw'), 'the password is never an argument');
  assert.equal(opts.env.HYPERV_WIN_PASSWORD, 'S3cret-pw');
  assert.equal(opts.env.JWT_SECRET, undefined, 'the child does not get the server\'s secrets'); assert.equal(opts.env.DB_PASSWORD, undefined);
  assert.equal(opts.env.PYTHONIOENCODING, 'utf-8');
});

test('collect: a user name that starts with a dash is a value, not an option', async () => {
  const f = fake({ out: JSON.stringify(DOC) });
  await withSpawn(f, () => wmi.collect({ ...base, username: '-h', domain: '' }));
  assert.ok(f.calls[0].args.includes('--user=-h')); assert.ok(f.calls[0].args.includes('--domain='));
});

test('collect: the script\'s own error becomes a 502 with the hint, without the password', async () => {
  const e1 = await rejected(fake({ out: JSON.stringify({ error: 'rpc_s_access_denied' }), code: 1 }));
  assert.equal(e1.status, 502); assert.match(e1.message, /^The username or password was rejected by the host/);
  const e2 = await rejected(fake({ out: '', err: "Traceback...\nModuleNotFoundError: No module named 'impacket'\n", code: 1 }));
  assert.match(e2.message, /pip install -r backend\/scripts\/requirements\.txt/);
  const e3 = await rejected(fake({ out: JSON.stringify({ error: 'login failed for S3cret-pw on HV1' }), code: 1 }));
  assert.ok(!e3.message.includes('S3cret-pw'), 'the password is hidden in what the script said');
  const e4 = await rejected(fake({ out: '', err: '', code: 7 }));
  assert.match(e4.message, /exit code 7/);
  const e5 = await rejected(fake({ out: 'not json at all', err: '', code: 0 }));
  assert.equal(e5.status, 502, 'an unreadable answer is a failure, not a success');
  const e6 = await rejected(fake({ out: JSON.stringify({ error: 'timed out' }), code: 1 }));
  assert.match(e6.message, /could not be reached on the RPC/);
});

test('collect: Python missing, not startable, and the time limit', async () => {
  const enoent = Object.assign(new Error('spawn python ENOENT'), { code: 'ENOENT' });
  const e1 = await rejected(fake({ spawnError: enoent })); assert.equal(e1.status, 500); assert.match(e1.message, /Python .* is not installed/); assert.match(e1.message, /HYPERV_PYTHON/);
  const e2 = await rejected(fake({ throwOnSpawn: new Error('EACCES') })); assert.equal(e2.status, 500); assert.match(e2.message, /Could not start/);
  const realSet = global.setTimeout; const timers = [];
  global.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; };
  const real = global.clearTimeout; global.clearTimeout = () => {};
  try {
    process.env.HYPERV_COLLECT_TIMEOUT_MS = '1';   // the lowest allowed is 10 s
    const f = fake({ hang: true });
    const p = withSpawn(f, () => wmi.collect(base));
    const t = timers.find((x) => x.ms === 10000); assert.ok(t, 'the limit is at least 10 s, whatever is set');
    t.fn();
    await assert.rejects(p, (e) => e.status === 504 && /Timed out after 10 s/.test(e.message));
  } finally { global.setTimeout = realSet; global.clearTimeout = real; delete process.env.HYPERV_COLLECT_TIMEOUT_MS; }
});

test('explain: each known failure says what to do', () => {
  assert.match(wmi.explain('STATUS_LOGON_FAILURE'), /rejected by the host/);
  assert.match(wmi.explain('[Errno 111] Connection refused'), /RPC/);
  assert.match(wmi.explain("No module named 'impacket'"), /pip install/);
  assert.equal(wmi.explain('something else'), 'something else');
  assert.equal(wmi.explain(''), '');
});
