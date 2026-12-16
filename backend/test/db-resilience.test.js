// Tests for the database-connection hardening: the pool settings, the "connection failed for a moment" error class, the retry of a plain read, the transaction helper that
// survives a dropped connection, the process guards, the error handler (503 with Retry-After, a reference on every 500), and the "Add to inventory" races.
//
//   npm run test:db                      the pure tests (no database, no server)
//   TEST_DB_NAME=inv_dbres_test BASE_URL=http://localhost:4000 TEST_EMAIL=... TEST_PASSWORD=... npm run test:db
//                                        plus the tests that use a REAL database (a connection is cut under a transaction) and a REAL server (add-to-inventory races, a server
//                                        that survives its connections being cut). Use a THROW-AWAY database: the server must run on TEST_DB_NAME (DB_NAME=...), whose name
//                                        must start with inv_ or test. Only connections of THIS database that this test or the server opened are ever terminated. DB_HOST, DB_PORT,
//                                        DB_USER and DB_PASSWORD are read from the environment, else from backend/.env (never the database name).
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'unit-test';   // db.js warns (or, in production, exits) without one; nothing connects in the pure tests
const dbPath = path.join(__dirname, '..', 'src', 'config', 'db.js');
const guardsPath = path.join(__dirname, '..', 'src', 'bootstrap', 'processGuards.js');
const handlerPath = path.join(__dirname, '..', 'src', 'middleware', 'errorHandler.js');
const db = require(dbPath);
const { isTransientDbError, isPlainRead, createDbHelpers } = db;
const errorHandler = require(handlerPath);

const run = Date.now().toString(36);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const err = (message, code, extra = {}) => Object.assign(new Error(message), code ? { code } : {}, extra);
const quiet = () => ({ warn() {}, error() {}, log() {} });
/** A node:test-free capture of what a helper logs. */
const capture = () => { const lines = []; return { lines, warn: (m) => lines.push(`warn ${m}`), error: (m) => lines.push(`error ${m}`), log: (m) => lines.push(`log ${m}`) }; };

// ------------------------------------------------------------------------------------------------------------------------------------------------------ fakes
/** A pg client that records what it was asked and fails on demand. `script`: sql -> () => result | throws. */
class FakeClient extends EventEmitter {
  constructor(script = {}) { super(); this.calls = []; this.script = script; this.releases = []; this.dead = false; }
  query(sql) {
    this.calls.push(sql);
    if (this.dead) return Promise.reject(err('Client has encountered a connection error and is not queryable'));
    const h = this.script[sql] || this.script['*'];
    try { return Promise.resolve(h ? h(this) : { rows: [] }); } catch (e) { return Promise.reject(e); }
  }
  release(e) { this.releases.push(e); }
}
/** A pool whose query/connect are scripted lists of outcomes (a function, an Error to throw, or a value). */
function fakePool({ queries = [], connects = [], extra = {} } = {}) {
  const pool = {
    queryCalls: [], connectCalls: 0, options: { max: 20 }, totalCount: 20, idleCount: 0, waitingCount: 0, ...extra,
    query(text, params) { pool.queryCalls.push({ text, params }); const o = queries.shift(); return step(o, { rows: [{ ok: true }] }); },
    connect() { pool.connectCalls++; const o = connects.shift(); return step(o, null); },
  };
  return pool;
}
const step = (o, dflt) => (o instanceof Error ? Promise.reject(o) : typeof o === 'function' ? Promise.resolve().then(o) : Promise.resolve(o === undefined ? dflt : o));
const helpers = (pool, opts = {}) => createDbHelpers(pool, { retryDelayMs: 1, rollbackWaitMs: 50, log: quiet(), ...opts });

// ------------------------------------------------------------------------------------------------------------------------------------------- isTransientDbError
test('isTransientDbError: the connection-class errors, and nothing else', () => {
  const yes = [
    err('read ECONNRESET', 'ECONNRESET'), err('connect ECONNREFUSED 127.0.0.1:5432', 'ECONNREFUSED'), err('write EPIPE', 'EPIPE'), err('connect ETIMEDOUT', 'ETIMEDOUT'),
    err('Connection terminated unexpectedly'), err('Connection terminated due to connection timeout'), err('timeout exceeded when trying to connect'),
    err('Client has encountered a connection error and is not queryable'), err('Client was closed and is not queryable'),
    err('terminating connection due to administrator command', '57P01'), err('terminating connection due to immediate shutdown', '57P02'), err('the database system is starting up', '57P03'),
    err('sorry, too many clients already', '53300'), err('connection exception', '08000'), err('connection failure', '08006'), err('sqlclient unable to establish', '08001'),
    Object.assign(new AggregateError([err('connect ECONNREFUSED ::1:5432', 'ECONNREFUSED'), err('connect ECONNREFUSED 127.0.0.1:5432', 'ECONNREFUSED')]), { code: 'ECONNREFUSED' }),
    Object.assign(new AggregateError([err('connect ECONNREFUSED 127.0.0.1:5432', 'ECONNREFUSED')]), { message: '' }),
  ];
  for (const e of yes) assert.equal(isTransientDbError(e), true, `${e.code || ''} ${e.message}`);
  const no = [
    err('deadlock detected', '40P01'), err('could not serialize access', '40001'), err('canceling statement due to statement timeout', '57014'),
    err('duplicate key value violates unique constraint', '23505'), err('relation "x" does not exist', '42P01'), err('invalid input syntax for type integer', '22P02'),
    err('syntax error', '42601'), err('permission denied', '42501'), err('Internal oops'), err('Asset tag 1 is already used', null, { status: 409 }),
    err('protocol violation', '08P01'), err('08', '08'), err('x', '0800'), new Error(''), {}, null, undefined, 'ECONNRESET', 42,
  ];
  for (const e of no) assert.equal(isTransientDbError(e), false, String(e && (e.code || e.message || e)));
});

test('isPlainRead: SELECT, SHOW and WITH without a write are reads; everything else is a write', () => {
  const reads = ['SELECT 1', '  select * from t', '\n\tSELECT\n1', 'SHOW max_connections', 'WITH a AS (SELECT 1) SELECT * FROM a', 'with recursive r as (select 1) select * from r',
    '-- a comment\nSELECT 1', '/* a */ /* b */ SELECT 1', "SELECT * FROM t WHERE x = 'a'", 'select updated_at, deleted_flag from t'];
  for (const s of reads) assert.equal(isPlainRead(s), true, s);
  const writes = ['INSERT INTO t VALUES (1)', 'UPDATE t SET a = 1', 'DELETE FROM t', 'WITH a AS (SELECT 1) INSERT INTO t SELECT * FROM a', 'WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d',
    'with u as (update t set a=1 returning *) select * from u', 'WITH m AS (MERGE INTO t USING s ON true WHEN MATCHED THEN DELETE RETURNING 1) SELECT * FROM m', '-- SELECT\nINSERT INTO t VALUES (1)',
    'BEGIN', 'COMMIT', 'ROLLBACK', 'CREATE TABLE x (a int)', 'ALTER TABLE x ADD b int', 'DROP TABLE x', 'TRUNCATE x', 'COPY x FROM stdin', 'SELECTED 1', 'explain analyze delete from t', '', '   ', null, undefined, { text: 'SELECT 1' }, 7];
  for (const s of writes) assert.equal(isPlainRead(s), false, String(s));
});

// ------------------------------------------------------------------------------------------------------------------------------------------------ query(): retry once
test('query: a plain read that hits a connection error is repeated once and the second answer is used', async () => {
  for (const sql of ['SELECT 1', 'SHOW max_connections', 'WITH a AS (SELECT 1) SELECT * FROM a', '  -- note\n select 2']) {
    const pool = fakePool({ queries: [err('read ECONNRESET', 'ECONNRESET'), { rows: [{ n: 2 }] }] });
    const r = await helpers(pool).query(sql, [1]);
    assert.deepEqual(r.rows, [{ n: 2 }], sql);
    assert.equal(pool.queryCalls.length, 2, sql);
    assert.deepEqual(pool.queryCalls[1], { text: sql, params: [1] }, 'the same statement with the same parameters');
  }
  // a pg query config object is a read too
  const pool = fakePool({ queries: [err('Connection terminated unexpectedly'), { rows: [{ n: 3 }] }] });
  assert.deepEqual((await helpers(pool).query({ text: 'SELECT 3', values: [] })).rows, [{ n: 3 }]);
  assert.equal(pool.queryCalls.length, 2);
});

test('query: the pause before the second try is about retryDelayMs', async () => {
  const pool = fakePool({ queries: [err('x', '57P01'), { rows: [] }] });
  const t0 = Date.now();
  await createDbHelpers(pool, { retryDelayMs: 150, log: quiet() }).query('SELECT 1');
  const waited = Date.now() - t0;
  assert.ok(waited >= 130 && waited < 1500, `waited ${waited} ms`);
});

test('query: a second failure is surfaced as it is (no third try)', async () => {
  const first = err('read ECONNRESET', 'ECONNRESET'); const second = err('terminating connection due to administrator command', '57P01');
  const pool = fakePool({ queries: [first, second, { rows: [{ n: 'third' }] }] });
  await assert.rejects(helpers(pool).query('SELECT 1'), (e) => e === second);
  assert.equal(pool.queryCalls.length, 2);
});

test('query: the pool giving up on a busy pool is not repeated (it would wait the whole connect timeout again)', async () => {
  const busy = err('timeout exceeded when trying to connect');
  const pool = fakePool({ queries: [busy, { rows: [{ n: 1 }] }] });
  await assert.rejects(helpers(pool).query('SELECT 1'), (x) => x === busy);
  assert.equal(pool.queryCalls.length, 1);
  // a connection that merely timed out while being opened is still repeated
  const pool2 = fakePool({ queries: [err('Connection terminated due to connection timeout'), { rows: [{ n: 2 }] }] });
  assert.deepEqual((await helpers(pool2).query('SELECT 2')).rows, [{ n: 2 }]);
  assert.equal(pool2.queryCalls.length, 2);
});

test('query: a write is never repeated, whatever the error', async () => {
  const writes = ['INSERT INTO t (a) VALUES ($1)', 'UPDATE t SET a = 1', 'DELETE FROM t', 'WITH a AS (SELECT 1) INSERT INTO t SELECT * FROM a', 'WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d',
    'INSERT INTO t VALUES (1) RETURNING id', 'CREATE TABLE x (a int)', 'COMMIT', 'DO $$ BEGIN PERFORM 1; END $$', { text: 'UPDATE t SET a = 1' }];
  for (const sql of writes) {
    const boom = err('read ECONNRESET', 'ECONNRESET');
    const pool = fakePool({ queries: [boom, { rows: [{ applied: 'twice' }] }] });
    await assert.rejects(helpers(pool).query(sql, [1]), (e) => e === boom, String(sql.text || sql));
    assert.equal(pool.queryCalls.length, 1, `repeated a write: ${String(sql.text || sql)}`);
  }
});

test('query: an error that is not a connection error is not retried, a success is not repeated', async () => {
  for (const e of [err('relation "t" does not exist', '42P01'), err('deadlock detected', '40P01'), err('could not serialize', '40001'), err('canceling statement due to statement timeout', '57014'), new Error('boom')]) {
    const pool = fakePool({ queries: [e, { rows: [] }] });
    await assert.rejects(helpers(pool).query('SELECT 1'), (x) => x === e);
    assert.equal(pool.queryCalls.length, 1, e.message);
  }
  const ok = fakePool({ queries: [{ rows: [{ a: 1 }] }] });
  assert.deepEqual((await helpers(ok).query('SELECT 1')).rows, [{ a: 1 }]);
  assert.equal(ok.queryCalls.length, 1);
});

test('query: the retry is logged', async () => {
  const log = capture();
  await helpers(fakePool({ queries: [err('read ECONNRESET', 'ECONNRESET'), { rows: [] }] }), { log }).query('SELECT 1');
  assert.equal(log.lines.length, 1);
  assert.match(log.lines[0], /ECONNRESET.*trying once more/);
});

// ----------------------------------------------------------------------------------------------------------------------------------------------------------- withTx
test('withTx: BEGIN, the work, COMMIT; the client is released clean and its error listener is removed', async () => {
  const c = new FakeClient(); const pool = fakePool({ connects: [c] });
  let listenersInside = -1;
  const out = await helpers(pool).withTx(async (client) => { listenersInside = client.listenerCount('error'); await client.query('SELECT 1'); return 'done'; });
  assert.equal(out, 'done');
  assert.deepEqual(c.calls, ['BEGIN', 'SELECT 1', 'COMMIT']);
  assert.equal(listenersInside, 1, 'the client has an error listener for the whole transaction');
  assert.equal(c.listenerCount('error'), 0, 'the listener is removed afterwards');
  assert.equal(c.releases.length, 1); assert.equal(c.releases[0], undefined, 'a healthy client goes back to the pool');
});

test('withTx: an error of the work rolls back and releases the client clean', async () => {
  const c = new FakeClient(); const e = err('That IP is used', null, { status: 409 });
  await assert.rejects(helpers(fakePool({ connects: [c] })).withTx(async () => { throw e; }), (x) => x === e);
  assert.deepEqual(c.calls, ['BEGIN', 'ROLLBACK']);
  assert.equal(c.releases[0], undefined);
  assert.equal(c.listenerCount('error'), 0);
});

test('withTx: a connection that drops between two queries rejects the transaction (no unhandled error event) and the dead client is destroyed', async () => {
  const c = new FakeClient(); const dropped = err('terminating connection due to administrator command', '57P01');
  const log = capture();
  // like pg: the socket dies while the client is idle -> 'error' is emitted on the client, later queries say it is not queryable
  await assert.rejects(helpers(fakePool({ connects: [c] }), { log }).withTx(async (client) => {
    await client.query('SELECT 1');
    c.dead = true; client.emit('error', dropped);   // with no listener this would throw here, as an uncaught exception, and take the process down
    await client.query('INSERT INTO t VALUES (1)');
    assert.fail('the transaction went on after the connection was lost');
  }), (e) => isTransientDbError(e));
  assert.equal(c.releases.length, 1);
  assert.equal(c.releases[0], dropped, 'released WITH the error: the pool removes the client instead of reusing it');
  assert.equal(c.listenerCount('error'), 0);
  assert.ok(log.lines.some((l) => /transaction connection error.*57P01/.test(l)), log.lines.join('\n'));
  assert.ok(!c.calls.includes('COMMIT'));
});

test('withTx: an error event while a query is in flight also destroys the client', async () => {
  const c = new FakeClient({ 'SELECT slow': () => new Promise((_, reject) => setTimeout(() => { const e = err('read ECONNRESET', 'ECONNRESET'); c.dead = true; c.emit('error', e); reject(e); }, 5)) });
  const p = helpers(fakePool({ connects: [c] })).withTx((client) => client.query('SELECT slow'));
  await assert.rejects(p, (e) => e.code === 'ECONNRESET');
  assert.ok(c.releases[0] instanceof Error);
});

test('withTx: a ROLLBACK that fails or hangs destroys the client and does not hold the request', async () => {
  const failing = new FakeClient({ ROLLBACK: () => { throw err('read ECONNRESET', 'ECONNRESET'); } });
  const boom = new Error('work failed');
  await assert.rejects(helpers(fakePool({ connects: [failing] })).withTx(async () => { throw boom; }), (x) => x === boom);
  assert.ok(failing.releases[0] instanceof Error, 'a failed ROLLBACK means the connection is not usable');
  const hanging = new FakeClient({ ROLLBACK: () => new Promise(() => {}) });
  const t0 = Date.now();
  await assert.rejects(helpers(fakePool({ connects: [hanging] }), { rollbackWaitMs: 40 }).withTx(async () => { throw boom; }), (x) => x === boom);
  assert.ok(Date.now() - t0 < 2000, 'did not wait for the hanging ROLLBACK');
  assert.ok(hanging.releases[0] instanceof Error);
});

test('withTx: a transient error thrown by the work destroys the client; a COMMIT that fails too', async () => {
  const c = new FakeClient(); const e = err('Connection terminated unexpectedly');
  await assert.rejects(helpers(fakePool({ connects: [c] })).withTx(async () => { throw e; }), (x) => x === e);
  assert.equal(c.releases[0], e);
  const c2 = new FakeClient({ COMMIT: () => { throw err('read ECONNRESET', 'ECONNRESET'); } });
  await assert.rejects(helpers(fakePool({ connects: [c2] })).withTx(async () => 1), (x) => x.code === 'ECONNRESET');
  assert.ok(c2.releases[0] instanceof Error);
  assert.deepEqual(c2.calls, ['BEGIN', 'COMMIT', 'ROLLBACK']);
});

test('withTx: inside a transaction nothing is retried (a read of the transaction that fails once fails)', async () => {
  const c = new FakeClient({ 'SELECT 1': () => { throw err('read ECONNRESET', 'ECONNRESET'); } });
  await assert.rejects(helpers(fakePool({ connects: [c] })).withTx((client) => client.query('SELECT 1')), (x) => x.code === 'ECONNRESET');
  assert.equal(c.calls.filter((s) => s === 'SELECT 1').length, 1);
});

test('withTx: a connect that fails with a connection error is tried once more; nothing was sent, so that is safe', async () => {
  const c = new FakeClient();
  const pool = fakePool({ connects: [err('connect ECONNREFUSED', 'ECONNREFUSED'), c] });
  assert.equal(await helpers(pool).withTx(async () => 'ok'), 'ok');
  assert.equal(pool.connectCalls, 2);
  const e1 = err('Connection terminated due to connection timeout'); const e2 = err('sorry, too many clients already', '53300');
  const pool2 = fakePool({ connects: [e1, e2] });
  await assert.rejects(helpers(pool2).withTx(async () => 'never'), (x) => x === e2);
  assert.equal(pool2.connectCalls, 2);
  // the pool giving up on a busy pool is not repeated: it would only wait the whole DB_CONNECT_TIMEOUT_MS again for the same answer
  const busy = err('timeout exceeded when trying to connect');
  const pool4 = fakePool({ connects: [busy, c] });
  await assert.rejects(helpers(pool4).withTx(async () => 'never'), (x) => x === busy);
  assert.equal(pool4.connectCalls, 1, 'a pool wait timeout is answered at once');
  const e3 = err('password authentication failed', '28P01');
  const pool3 = fakePool({ connects: [e3, c] });
  await assert.rejects(helpers(pool3).withTx(async () => 'never'), (x) => x === e3);
  assert.equal(pool3.connectCalls, 1, 'a bad password is not retried');
});

// ------------------------------------------------------------------------------------------------------------------------------------------- saturation log
test('pool saturation is logged, at most once per 30 s, with total / idle / waiting', async () => {
  let t = 1_000_000; const log = capture();
  const pool = fakePool({ extra: { totalCount: 20, idleCount: 0, waitingCount: 3 } });
  const h = helpers(pool, { log, now: () => t, satLogMs: 30000 });
  await h.query('SELECT 1'); await h.query('SELECT 2');
  assert.equal(log.lines.length, 1, log.lines.join('\n'));
  assert.match(log.lines[0], /pool saturated: total=20 idle=0 waiting=3/);
  t += 29_000; await h.query('SELECT 3'); assert.equal(log.lines.length, 1, 'still inside the 30 s window');
  t += 2_000; await h.query('SELECT 4'); assert.equal(log.lines.length, 2, 'a new line after 30 s');
  pool.waitingCount = 0; t += 60_000; await h.query('SELECT 5'); assert.equal(log.lines.length, 2, 'nobody waits: no line');
  pool.waitingCount = 2; pool.idleCount = 1; t += 60_000; await h.query('SELECT 6'); assert.equal(log.lines.length, 2, 'an idle connection is about to take the waiting request: not saturation');

  // a transaction that has to queue for a connection reports it too
  const log2 = capture(); const pool2 = fakePool({ connects: [new FakeClient()], extra: { totalCount: 20, idleCount: 0, waitingCount: 4 } });
  await helpers(pool2, { log: log2, now: () => 5 }).withTx(async () => {});
  assert.equal(log2.lines.length, 1); assert.match(log2.lines[0], /waiting=4/);
});

// ------------------------------------------------------------------------------------------------------------------------------------------- the pool settings
const poolInfo = (env) => {
  const code = `const db = require(${JSON.stringify(dbPath)}); const o = db.pool.options;
    console.log(JSON.stringify({ max: o.max, connect: o.connectionTimeoutMillis, idle: o.idleTimeoutMillis, ka: o.keepAlive, kad: o.keepAliveInitialDelayMillis, app: o.application_name, db: typeof db.dbConfig, q: typeof db.query, tx: typeof db.withTx, pool: typeof db.pool.connect, t: typeof db.isTransientDbError }));`;
  const clean = { ...process.env }; for (const k of ['DB_POOL_MAX', 'DB_CONNECT_TIMEOUT_MS', 'DB_IDLE_TIMEOUT_MS', 'DATABASE_URL']) delete clean[k];
  const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', env: { ...clean, DB_PASSWORD: 'x', NODE_ENV: 'test', ...env }, timeout: 20000 });
  assert.equal(r.status, 0, r.stderr);
  return { info: JSON.parse(r.stdout.trim().split('\n').pop()), err: r.stderr };
};
test('pool settings: safe defaults, DB_POOL_MAX / DB_CONNECT_TIMEOUT_MS / DB_IDLE_TIMEOUT_MS from the environment, a bad value falls back', () => {
  const d = poolInfo({}).info;
  assert.deepEqual([d.max, d.connect, d.idle, d.ka, d.kad, d.app], [20, 10000, 30000, true, 10000, 'inventory-backend']);
  assert.deepEqual([d.db, d.q, d.tx, d.pool, d.t], ['object', 'function', 'function', 'function', 'function'], 'module.exports stays compatible');
  const c = poolInfo({ DB_POOL_MAX: '7', DB_CONNECT_TIMEOUT_MS: '2500', DB_IDLE_TIMEOUT_MS: '5000' }).info;
  assert.deepEqual([c.max, c.connect, c.idle], [7, 2500, 5000]);
  const z = poolInfo({ DB_CONNECT_TIMEOUT_MS: '0' }).info; assert.equal(z.connect, 0, '0 turns the wait limit off');
  const bad = poolInfo({ DB_POOL_MAX: 'lots', DB_CONNECT_TIMEOUT_MS: '-5', DB_IDLE_TIMEOUT_MS: '1.5' });
  assert.deepEqual([bad.info.max, bad.info.connect, bad.info.idle], [20, 10000, 30000]);
  assert.match(bad.err, /ignoring DB_POOL_MAX="lots"/);
  assert.equal(poolInfo({ DB_POOL_MAX: '0' }).info.max, 20, 'a pool of 0 connections would hang everything');
});

// ------------------------------------------------------------------------------------------------------------------------------------------------ process guards
const child = (code, opts = {}) => spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', timeout: 20000, ...opts });
const G = JSON.stringify(guardsPath);

test('processGuards: requiring it twice installs one handler of each kind', () => {
  const r = child(`const g = require(${G}); const before = [process.listenerCount('unhandledRejection'), process.listenerCount('uncaughtException')];
    delete require.cache[require.resolve(${G})]; const g2 = require(${G}); const again = g2.install(); g.install();
    console.log(JSON.stringify({ before, after: [process.listenerCount('unhandledRejection'), process.listenerCount('uncaughtException')], again }));`);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout.trim()), { before: [1, 1], after: [1, 1], again: false });
});

test('processGuards: an unhandled rejection is logged with its stack and the process keeps running', () => {
  const r = child(`require(${G});
    Promise.reject(new Error('guard-test-rejection'));
    Promise.reject('a plain string reason');
    Promise.reject({ code: 'X1', detail: 'an object reason' });
    setTimeout(() => { console.log('STILL-ALIVE'); }, 300);`);
  assert.equal(r.status, 0, `the process must not exit: ${r.stderr}`);
  assert.match(r.stdout, /STILL-ALIVE/);
  assert.match(r.stderr, /\[unhandledRejection\] Error: guard-test-rejection/);
  assert.match(r.stderr, /\n\s+at /, 'the stack is logged');
  assert.match(r.stderr, /a plain string reason/); assert.match(r.stderr, /an object reason/);
});

test('processGuards: an uncaught exception is logged with its stack, then the process exits with code 1', () => {
  const t0 = Date.now();
  const r = child(`require(${G}); setInterval(() => {}, 1000); setTimeout(() => { throw new Error('guard-test-uncaught'); }, 20);`);
  assert.equal(r.status, 1, `exit code (signal ${r.signal}): ${r.stderr}`);
  assert.match(r.stderr, /\[uncaughtException\] Error: guard-test-uncaught/);
  assert.match(r.stderr, /\n\s+at /);
  assert.match(r.stderr, /exiting with code 1/);
  assert.ok(Date.now() - t0 < 15000, 'it exited, it was not killed by the timeout');
  // an 'error' event nobody listens for (what a pg client emits when its connection drops) ends the same way
  const r2 = child(`require(${G}); const e = new (require('events'))(); setInterval(() => {}, 1000); setTimeout(() => e.emit('error', new Error('guard-test-event')), 20);`);
  assert.equal(r2.status, 1, r2.stderr); assert.match(r2.stderr, /guard-test-event/);
});

test('processGuards: install() on another process object (a fake): handlers log, the exit happens once after a flush delay', () => {
  const r = child(`const { EventEmitter } = require('events'); const { install } = require(${G});
    const fake = new EventEmitter(); const exits = []; fake.exit = (c) => exits.push(c);
    const logs = []; const log = { error: (m) => logs.push(m) };
    const first = install(fake, { exitDelayMs: 5, log }); const second = install(fake, { exitDelayMs: 5, log });
    fake.emit('unhandledRejection', new Error('r1'));
    fake.emit('uncaughtException', new Error('u1'), 'uncaughtException'); fake.emit('uncaughtException', new Error('u2'), 'uncaughtException');
    const exitedEarly = exits.length;
    setTimeout(() => console.log(JSON.stringify({ first, second, n: [fake.listenerCount('unhandledRejection'), fake.listenerCount('uncaughtException')], exitedEarly, exits, exitCode: fake.exitCode, logs })), 60);`);
  assert.equal(r.status, 0, r.stderr);
  const o = JSON.parse(r.stdout.trim());
  assert.deepEqual([o.first, o.second, o.n, o.exitedEarly, o.exits, o.exitCode], [true, false, [1, 1], 0, [1], 1]);
  assert.equal(o.logs.length, 3);
  assert.match(o.logs[0], /unhandledRejection.*r1/s); assert.match(o.logs[1], /uncaughtException.*u1/s);
});

// ------------------------------------------------------------------------------------------------------------------------------------------------- error handler
function respond(e, { env = 'development', user } = {}) {
  const prev = process.env.NODE_ENV; process.env.NODE_ENV = env;
  const logged = []; const orig = console.error; console.error = (...a) => logged.push(a.map((x) => (typeof x === 'string' ? x : String(x))).join(' '));
  const res = { headersSent: false, headers: {}, statusCode: null, body: null, set(k, v) { this.headers[k.toLowerCase()] = v; return this; }, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  try { errorHandler(e, { method: 'POST', originalUrl: '/api/vmware/vms/5/add-to-inventory?x=1', user }, res, () => {}); } finally { console.error = orig; if (prev === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prev; }
  return { res, logged };
}

test('error handler: a transient database error answers 503 with Retry-After and a retryable body', () => {
  for (const e of [err('read ECONNRESET', 'ECONNRESET'), err('Connection terminated unexpectedly'), err('Connection terminated due to connection timeout'), err('terminating connection due to administrator command', '57P01'),
    err('sorry, too many clients already', '53300'), err('connect ECONNREFUSED', 'ECONNREFUSED'), err('the database system is starting up', '57P03'), err('x', '08006')].map((x) => db.markDbError(x))) {   // the database layer tags what it raised
    for (const env of ['production', 'development']) {
      const { res, logged } = respond(e, { env, user: { id: 7 } });
      assert.equal(res.statusCode, 503, `${e.code || e.message} (${env})`);
      assert.deepEqual(res.body, { error: 'The database connection failed for a moment. Please try again.', retryable: true });
      assert.equal(res.headers['retry-after'], '2');
      assert.equal(logged.length, 1); assert.match(logged[0], /^\[error\] POST \/api\/vmware\/vms\/5\/add-to-inventory\?x=1 user=7 : database connection failed/);
    }
  }
});

test('error handler: a pool with no free connection answers 503 "busy" with Retry-After 5 (longer than the screens retry by themselves), not the blip wording', () => {
  for (const env of ['production', 'development']) {
    const { res, logged } = respond(db.markDbError(err('timeout exceeded when trying to connect')), { env, user: { id: 7 } });
    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.body, { error: 'The server is busy. Please try again in a moment.', retryable: true });
    assert.equal(res.headers['retry-after'], '5');
    assert.equal(logged.length, 1); assert.match(logged[0], /database connection failed/);
  }
  assert.equal(db.isPoolWaitTimeout(err('timeout exceeded when trying to connect')), true);
  assert.equal(db.isPoolWaitTimeout(err('Connection terminated due to connection timeout')), false);
  assert.equal(db.isPoolWaitTimeout(null), false);
});

test('error handler: every other 500 gets a short reference, in the body and in the log line, and production leaks no detail', () => {
  const secret = 'password=hunter2 at /srv/inventory/backend/src/x.js';
  const e = new Error(secret);
  const prod = respond(e, { env: 'production', user: { id: 42 } });
  assert.equal(prod.res.statusCode, 500);
  assert.deepEqual(Object.keys(prod.res.body).sort(), ['error', 'ref']);
  assert.equal(prod.res.body.error, 'Internal server error');
  assert.match(prod.res.body.ref, /^[0-9a-f]{6}$/);
  assert.ok(!JSON.stringify(prod.res.body).includes('hunter2'), 'no detail in production');
  assert.equal(prod.res.headers['retry-after'], undefined);
  assert.equal(prod.logged.length, 1);
  assert.ok(prod.logged[0].startsWith(`[error] ref=${prod.res.body.ref} POST /api/vmware/vms/5/add-to-inventory?x=1 user=42 : Error: ${secret}`), prod.logged[0]);
  assert.match(prod.logged[0], /\n\s+at /, 'the stack is in the log');
  // any NODE_ENV but development counts as production
  assert.equal(respond(e, { env: 'test' }).res.body.detail, undefined);
  // development shows the detail; no user: "-"
  const dev = respond(e, { env: 'development' });
  assert.equal(dev.res.body.detail, secret); assert.match(dev.res.body.ref, /^[0-9a-f]{6}$/);
  assert.match(dev.logged[0], /user=- : /);
  // the reference differs between errors
  const refs = new Set(Array.from({ length: 30 }, () => respond(new Error('x'), { env: 'production' }).res.body.ref));
  assert.ok(refs.size > 20, `${refs.size} different references in 30 errors`);
  // a pg error code is kept in the log, a deadlock and a serialization failure are plain 500s (they are not connection errors)
  for (const code of ['40P01', '40001', '57014']) { const r = respond(err('x', code), { env: 'production' }); assert.equal(r.res.statusCode, 500, code); assert.match(r.logged[0], new RegExp(`\\[code=${code}\\]`)); }
});

test('error handler: the existing mappings are unchanged', () => {
  const cases = [
    [{ type: 'entity.parse.failed' }, 400, { error: 'Invalid JSON body' }],
    [{ type: 'entity.too.large' }, 413, { error: 'Request body is too large' }],
    [Object.assign(new Error('Not found'), { status: 404, details: [1] }), 404, { error: 'Not found', details: [1] }],
    [Object.assign(new Error('Conflict'), { status: 409 }), 409, { error: 'Conflict', details: undefined }],
    [{ code: '23505', constraint: 'uq_records_active_ip' }, 409, { error: 'That IP address is already used by another active record' }],
    [{ code: '23505', constraint: 'users_email_key' }, 409, { error: 'A record with the same unique value already exists' }],
    [{ code: '23503' }, 409, { error: 'Record is referenced by other data' }],
    [{ code: '23502' }, 400, { error: 'A required field is missing' }],
    [{ code: '22P02' }, 400, { error: 'Invalid value supplied' }], [{ code: '22007' }, 400, { error: 'Invalid value supplied' }], [{ code: '22008' }, 400, { error: 'Invalid value supplied' }],
    [{ code: '22021' }, 400, { error: 'Invalid value supplied' }], [{ code: '22P05' }, 400, { error: 'Invalid value supplied' }], [{ code: '22001' }, 400, { error: 'Invalid value supplied' }],
    [{ name: 'MulterError', message: 'File too large' }, 400, { error: 'File too large' }],
  ];
  for (const [e, status, body] of cases) { const { res, logged } = respond(e, { env: 'production' }); assert.equal(res.statusCode, status, JSON.stringify(e)); assert.deepEqual(res.body, body); assert.equal(logged.length, 0, 'these are not logged as errors'); }
  const sent = { headersSent: true, status() { throw new Error('must not answer twice'); } };
  assert.equal(errorHandler(new Error('x'), { method: 'GET', originalUrl: '/' }, sent, () => {}), undefined);
});


// ------------------------------------------------------------------------------------------------------- tagging of database errors (confirmed review findings)
test('08P01 (protocol violation: a statement bug such as a wrong parameter count) is not a lost connection and is not retried', async () => {
  const bug = err('bind message supplies 2 parameters, but prepared statement "" requires 1', '08P01');
  assert.equal(isTransientDbError(bug), false);
  const pool = fakePool({ queries: [bug, { rows: [{ ok: 'second' }] }] });
  await assert.rejects(helpers(pool).query('SELECT $1::int', [1, 2]), (e) => e === bug && !e.dbConnection);
  assert.equal(pool.queryCalls.length, 1, 'the broken read was not repeated');
  assert.equal(respond(bug, { env: 'production' }).res.statusCode, 500, 'a plain 500 with a reference, not "database connection failed"');
  for (const c of ['08000', '08001', '08003', '08004', '08006', '08007']) assert.equal(isTransientDbError(err('x', c)), true, c);
});

test('error handler: a raw socket error that did not come from the database (a webhook, vCenter) is a plain 500, never "database connection failed"', () => {
  for (const e of [err('connect ECONNREFUSED 127.0.0.1:1', 'ECONNREFUSED'), err('read ECONNRESET', 'ECONNRESET'), err('write EPIPE', 'EPIPE'), err('connect ETIMEDOUT', 'ETIMEDOUT'), err('getaddrinfo EAI_AGAIN x', 'EAI_AGAIN')]) {
    const { res, logged } = respond(e, { env: 'production', user: { id: 3 } });
    assert.equal(res.statusCode, 500, e.code);
    assert.equal(res.body.error, 'Internal server error'); assert.match(res.body.ref, /^[0-9a-f]{6}$/); assert.equal(res.body.retryable, undefined);
    assert.equal(res.headers['retry-after'], undefined);
    assert.ok(!/database connection failed/.test(logged[0]), logged[0]); assert.match(logged[0], /\n\s+at /, 'the stack is logged');
  }
});

test('markDbError: tags a connection error, and says when a write may already have been applied', () => {
  const m = db.markDbError;
  const lost = m(err('Connection terminated unexpectedly'), { sent: true }); assert.equal(lost.dbConnection, true); assert.equal(lost.dbOutcomeUnknown, true);
  const read = m(err('read ECONNRESET', 'ECONNRESET')); assert.equal(read.dbConnection, true); assert.equal(read.dbOutcomeUnknown, undefined);
  for (const e of [err('connect ECONNREFUSED', 'ECONNREFUSED'), err('timeout exceeded when trying to connect'), err('Connection terminated due to connection timeout'), err('sorry, too many clients already', '53300'),
    err('the database system is starting up', '57P03'), Object.assign(new AggregateError([err('c', 'ECONNREFUSED'), err('c', 'ECONNREFUSED')]), { message: '' })]) {
    m(e, { sent: true }); assert.equal(e.dbConnection, true, e.message); assert.equal(e.dbOutcomeUnknown, undefined, `nothing was sent: ${e.code || e.message}`);
  }
  const other = m(err('duplicate key', '23505'), { sent: true }); assert.equal(other.dbConnection, undefined); assert.equal(other.dbOutcomeUnknown, undefined);
  assert.equal(m(null), null); assert.equal(m('x'), 'x');
});

test('query: a write whose answer was lost is tagged "outcome unknown"; a write that never left (refused, busy pool) and a lost read are not', async () => {
  const lostWrite = err('read ECONNRESET', 'ECONNRESET');
  await assert.rejects(helpers(fakePool({ queries: [lostWrite] })).query('INSERT INTO t VALUES (1)'), (e) => e === lostWrite && e.dbConnection === true && e.dbOutcomeUnknown === true);
  const refused = err('connect ECONNREFUSED', 'ECONNREFUSED');
  await assert.rejects(helpers(fakePool({ queries: [refused] })).query('INSERT INTO t VALUES (1)'), (e) => e.dbConnection === true && e.dbOutcomeUnknown === undefined);
  const busy = err('timeout exceeded when trying to connect');
  await assert.rejects(helpers(fakePool({ queries: [busy] })).query('UPDATE t SET a = 1'), (e) => e.dbConnection === true && e.dbOutcomeUnknown === undefined);
  const lostRead = err('read ECONNRESET', 'ECONNRESET'); const again = err('read ECONNRESET', 'ECONNRESET');
  await assert.rejects(helpers(fakePool({ queries: [lostRead, again] })).query('SELECT 1'), (e) => e === again && e.dbConnection === true && e.dbOutcomeUnknown === undefined, 'the second failure of a read is tagged too');
});

test('withTx: a COMMIT whose answer was lost is tagged "outcome unknown"; a connection lost before the COMMIT is a plain, safe-to-repeat blip', async () => {
  const c = new FakeClient({ COMMIT: () => { throw err('Connection terminated unexpectedly'); } });
  await assert.rejects(helpers(fakePool({ connects: [c] })).withTx(async (cl) => { await cl.query('INSERT INTO t VALUES (1)'); }), (e) => e.dbConnection === true && e.dbOutcomeUnknown === true);
  const c2 = new FakeClient({ 'INSERT INTO t VALUES (1)': () => { throw err('read ECONNRESET', 'ECONNRESET'); } });
  await assert.rejects(helpers(fakePool({ connects: [c2] })).withTx((cl) => cl.query('INSERT INTO t VALUES (1)')), (e) => e.dbConnection === true && e.dbOutcomeUnknown === undefined, 'the transaction was never committed');
  const c3 = new FakeClient({ COMMIT: () => { throw err('deferred constraint', '23505'); } });
  await assert.rejects(helpers(fakePool({ connects: [c3] })).withTx(async () => 1), (e) => e.dbConnection === undefined && e.dbOutcomeUnknown === undefined, 'a refused COMMIT is a known outcome');
  // a connect that fails: tagged, and nothing was sent
  const e1 = err('sorry, too many clients already', '53300'); const e2 = err('sorry, too many clients already', '53300');
  await assert.rejects(helpers(fakePool({ connects: [e1, e2] })).withTx(async () => 1), (e) => e === e2 && e.dbConnection === true && e.dbOutcomeUnknown === undefined);
});

test('withTx: an error that is not the database\'s (thrown by the work itself) is not tagged, whatever its code; the client\'s query is put back afterwards', async () => {
  const c = new FakeClient(); const proto = Object.getPrototypeOf(c).query;
  const notDb = err('connect ECONNREFUSED 127.0.0.1:1', 'ECONNREFUSED');
  await assert.rejects(helpers(fakePool({ connects: [c] })).withTx(async () => { throw notDb; }), (e) => e === notDb && e.dbConnection === undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(c, 'query'), false, 'no leftover own query on the client');
  assert.equal(c.query, proto);
  const own = new FakeClient(); const mine = function mine() { return Promise.resolve({ rows: [] }); }; own.query = mine;
  await helpers(fakePool({ connects: [own] })).withTx(async (cl) => { await cl.query('SELECT 1'); });
  assert.equal(own.query, mine, 'an own query function of the client is restored, not deleted');
  // the work gets a working client, and its result passes through
  const c2 = new FakeClient({ 'SELECT 7': () => ({ rows: [{ v: 7 }] }) });
  assert.equal(await helpers(fakePool({ connects: [c2] })).withTx(async (cl) => (await cl.query('SELECT 7')).rows[0].v), 7);
});

test('error handler: a write whose outcome is unknown is a 500 with a reference and the "may or may not have been saved" wording, never "try again"', () => {
  for (const e of [db.markDbError(err('Connection terminated unexpectedly'), { sent: true }), db.markDbError(err('read ECONNRESET', 'ECONNRESET'), { sent: true })]) {
    for (const env of ['production', 'development']) {
      const { res, logged } = respond(e, { env, user: { id: 9 } });
      assert.equal(res.statusCode, 500);
      assert.match(res.body.error, /may or may not have been saved/); assert.ok(!/try again/i.test(res.body.error), res.body.error);
      assert.match(res.body.ref, /^[0-9a-f]{6}$/); assert.equal(res.body.retryable, undefined); assert.equal(res.headers['retry-after'], undefined);
      assert.match(logged[0], /^\[error\] ref=[0-9a-f]{6} POST .* user=9 : /); assert.match(logged[0], /outcome unknown/); assert.match(logged[0], /\n\s+at /);
    }
  }
});

test('asset transfer: the tag check of a transfer uses the transaction\'s connection (a transaction must not wait for a second pool connection)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'assetTransferService.js'), 'utf8');
  assert.match(src, /async tagCheck\(department, tag, client\)/); assert.match(src, /validateTag\(department, tag, client\)/);
  assert.match(src, /ctx\.tagCheck\(cols\.department, cols\.asset_tag, client\)/); assert.match(src, /evaluate\(map, F, T, row, ctx, c\)/);
  assert.ok(!/validateTag\(department, tag\)/.test(src), 'validateTag without the client takes a second pool connection');
});

// ----------------------------------------------------------------------------------------------------------------------------- the browser side (confirmed review findings)
test('frontend: only a 401 or 403 on the start-up GET /auth/me ends the session (a busy server or a database blip must not sign the user out)', async () => {
  const { keepsSession } = await import(require('node:url').pathToFileURL(path.join(__dirname, '..', '..', 'frontend', 'src', 'api', 'client.js')).href);
  const http = (status) => ({ response: { status } });
  for (const s of [401, 403]) assert.equal(keepsSession(http(s)), false, String(s));
  for (const s of [500, 502, 503, 504, 404, 429]) assert.equal(keepsSession(http(s)), true, String(s));
  assert.equal(keepsSession({ message: 'Network Error' }), true); assert.equal(keepsSession({ code: 'ECONNABORTED' }), true); assert.equal(keepsSession(undefined), true);
  const ctx = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'src', 'context', 'AuthContext.jsx'), 'utf8');
  assert.match(ctx, /keepsSession\(e\)/); assert.ok(!/\.catch\(\(\) => \{ localStorage\.removeItem\(TOKEN_KEY\)/.test(ctx), 'the catch-all sign-out is gone');
});

test('frontend: the Add-to-inventory dialog cannot save while its details failed to load, and a closed dialog drops a late tag-info answer too', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'src', 'components', 'AddToInventoryModal.jsx'), 'utf8');
  assert.match(src, /okButtonProps=\{\{ disabled: !targets\.length \|\| loading \|\| !!loadErr \}\}/);
  assert.match(src, /return \(\) => \{ defReq\.current \+= 1; tagReq\.current \+= 1; \};/);
});

// ------------------------------------------------------------------------------------------------------------------------- real database: a connection is cut
const DBN = process.env.TEST_DB_NAME || '';
if (DBN && !/^(inv_|test)[a-z0-9_]*$/.test(DBN)) throw new Error(`TEST_DB_NAME "${DBN}" does not look like a throw-away database (it must start with inv_ or test)`);
const SKIP_DB = DBN ? false : 'needs TEST_DB_NAME (a throw-away database)';
const BASE = process.env.BASE_URL || '';
const SKIP_HTTP = DBN && BASE && process.env.TEST_EMAIL && process.env.TEST_PASSWORD ? false : 'needs TEST_DB_NAME, BASE_URL, TEST_EMAIL and TEST_PASSWORD (a server running on that throw-away database)';
const { Client, Pool } = require('pg');
function creds() {
  const env = { ...process.env };
  if (!env.DB_PASSWORD || env.DB_PASSWORD === 'unit-test') { try { const cfg = require('dotenv').parse(fs.readFileSync(path.join(__dirname, '..', '.env'))); for (const k of ['DB_HOST', 'DB_PORT', 'DB_USER', 'DB_PASSWORD']) if (cfg[k] !== undefined && (env[k] === undefined || k === 'DB_PASSWORD')) env[k] = cfg[k]; } catch { /* no .env */ } }
  return { host: env.DB_HOST || 'localhost', port: parseInt(env.DB_PORT, 10) || 5432, user: env.DB_USER || 'postgres', password: env.DB_PASSWORD || '' };
}
/** Terminates the backends of the throw-away database that were opened with this application_name, and nothing else. */
async function cut(appName) {
  const admin = new Client({ ...creds(), database: 'postgres' }); await admin.connect();
  try { return (await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND application_name = $2 AND pid <> pg_backend_pid()', [DBN, appName])).rowCount; } finally { await admin.end(); }
}

test('real database: a transaction whose connection is cut rejects, the test process survives, and the pool works again', { skip: SKIP_DB }, async () => {
  const app = `dbres-test-${run}`;
  const pool = new Pool({ ...creds(), database: DBN, max: 3, application_name: app, connectionTimeoutMillis: 5000 });
  pool.on('error', () => {});
  const h = createDbHelpers(pool, { retryDelayMs: 20, log: quiet() });
  try {
    for (let i = 0; i < 5; i++) {
      await assert.rejects(h.withTx(async (client) => {
        await client.query('SELECT 1');
        assert.ok((await cut(app)) >= 1, 'a connection of this test was terminated');
        await sleep(60);   // the client is idle between two queries: the 'error' event of a dead connection arrives now
        await client.query('SELECT 2');
        assert.fail('the transaction went on after its connection was terminated');
      }), (e) => isTransientDbError(e), `round ${i}`);
    }
    assert.equal((await h.query('SELECT current_database() AS d')).rows[0].d, DBN, 'the pool hands out a working connection again');
    assert.equal(await h.withTx(async (c) => (await c.query('SELECT 5 AS n')).rows[0].n), 5);
  } finally { await pool.end(); }
});

test('real database: a read whose connection is cut in flight succeeds on the retry; a write is not repeated', { skip: SKIP_DB }, async () => {
  const app = `dbres-test-r-${run}`;
  const pool = new Pool({ ...creds(), database: DBN, max: 3, application_name: app });
  pool.on('error', () => {});
  const h = createDbHelpers(pool, { retryDelayMs: 50, log: quiet() });
  try {
    const read = h.query('SELECT pg_sleep(0.8), 1 AS one');
    await sleep(250); assert.ok((await cut(app)) >= 1);
    assert.equal((await read).rows[0].one, 1, 'the read was repeated on a new connection');
  } finally { await pool.end(); }
  // a write whose connection is cut is surfaced, not repeated: a repeat would have inserted the row (the first try is killed before it can)
  const admin = new Client({ ...creds(), database: DBN }); await admin.connect();
  const table = `dbres_write_probe_${run}`;
  const pool2 = new Pool({ ...creds(), database: DBN, max: 3, application_name: app });
  pool2.on('error', () => {});
  try {
    await admin.query(`CREATE TABLE ${table} (id serial PRIMARY KEY, note text)`);
    const write = createDbHelpers(pool2, { retryDelayMs: 20, log: quiet() }).query(`INSERT INTO ${table} (note) SELECT 'x' FROM (SELECT pg_sleep(0.8)) s`);
    const settled = write.then(() => null, (e) => e);
    await sleep(250); assert.ok((await cut(app)) >= 1);
    const e = await settled;
    assert.ok(e && isTransientDbError(e), 'the write failed with the connection error');
    await sleep(1200);   // long enough for a (wrong) repeat to have finished
    assert.equal(Number((await admin.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n), 0, 'the write was not repeated');
  } finally { await pool2.end(); await admin.query(`DROP TABLE IF EXISTS ${table}`).catch(() => {}); await admin.end(); }
});

// ---------------------------------------------------------------------------------------------------------------------------- real server: add to inventory
const api = async (method, p, { token, body } = {}) => {
  try {
    const r = await fetch(BASE + '/api' + p, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, json, text, headers: r.headers };
  } catch (e) { return { status: 0, error: `${e.cause && e.cause.code ? e.cause.code : e.message}` }; }   // the server did not answer: it is gone
};
const S = {}; let pg = null;
const form = (fields) => ({ sections: [{ id: 's1', title: 'All', columns: 2, items: fields.map((f) => ({ key: f.key })) }] });
const FIELDS = [
  { key: 'vm_name', label: 'VM Name', type: 'text', role: 'name', required: true }, { key: 'hostname', label: 'Hostname', type: 'text', role: 'hostname' },
  { key: 'ip', label: 'IP Address', type: 'ip', role: 'ip' }, { key: 'mac', label: 'MAC Address', type: 'mac', role: 'mac' }, { key: 'tag', label: 'Asset Tag', type: 'text', role: 'asset_tag' },
];
let seq = 0; const mac = () => { const n = (Date.now() & 0xffffff) + (seq++); return `02:db:${((n >> 16) & 255).toString(16).padStart(2, '0')}:${((n >> 8) & 255).toString(16).padStart(2, '0')}:${(n & 255).toString(16).padStart(2, '0')}:${(seq & 255).toString(16).padStart(2, '0')}`; };
/** A discovered VMware VM without an IP address (the case no unique index protects). */
async function vm(label) {
  const n = `dbres-${run}-${label}-${seq}`;
  const r = await pg.query("INSERT INTO vmware_vms (server_id, moid, name, power_state, mac_addresses, guest_os, host_name) VALUES ($1,$2,$3,'POWERED_ON',$4,'Ubuntu Linux (64-bit)','esx-dbres.lab.local') RETURNING id", [S.server, `m-${n}`, n, [mac()]]);
  return { id: r.rows[0].id, name: n };
}
const countOnPage = async (where, params) => Number((await pg.query(`SELECT count(*)::int AS n FROM inventory_records r JOIN inventory_pages p ON p.id = r.page_id WHERE p.slug = $1 AND NOT r.is_deleted AND NOT r.is_decommissioned AND ${where}`, [S.slug, ...params])).rows[0].n);

test('add to inventory: setup (a records page, a discovery server)', { skip: SKIP_HTTP }, async () => {
  pg = new Client({ ...creds(), database: DBN }); await pg.connect();
  assert.equal((await pg.query('SELECT current_database() AS d')).rows[0].d, DBN);
  const l = await api('POST', '/auth/login', { body: { email: process.env.TEST_EMAIL, password: process.env.TEST_PASSWORD } }); assert.equal(l.status, 200, l.text); S.token = l.json.token;
  S.slug = `dbres-${run}`;
  const p = await api('POST', '/pages', { token: S.token, body: { slug: S.slug, title: `DB Resilience ${run}`, kind: 'records', config: { fields: FIELDS, form: form(FIELDS), table: { columns: [{ key: 'vm_name' }], filters: [], pageSize: 25, sort: { key: 'vm_name', order: 'asc' } } } } });
  assert.equal(p.status, 201, p.text);
  S.server = (await pg.query("INSERT INTO vmware_servers (name, host, username, password_encrypted, enabled) VALUES ($1,$2,'u','x:y:z',FALSE) RETURNING id", [`dbres-vc-${run}`, `dbres-vc-${run}.lab.local`])).rows[0].id;
  const probe = await api('GET', '/vmware/vms/999999999/inventory-defaults', { token: S.token }); assert.equal(probe.status, 404, 'the server is up and routes to the VMware endpoints');
});

test('add to inventory: the dialog data of a VM comes back (the path the user reported)', { skip: SKIP_HTTP }, async () => {
  const v = await vm('defaults');
  const r = await api('GET', `/vmware/vms/${v.id}/inventory-defaults`, { token: S.token });
  assert.equal(r.status, 200, r.text); assert.equal(r.json.name, v.name); assert.ok(Array.isArray(r.json.fields) && r.json.fields.length > 0);
});

test('add to inventory: two simultaneous requests for the same VM (no IP address) create ONE record, the other answers 409', { skip: SKIP_HTTP }, async () => {
  for (let i = 0; i < 6; i++) {
    const v = await vm(`dup${i}`);
    const rs = await Promise.all([api('POST', `/vmware/vms/${v.id}/add-to-inventory`, { token: S.token, body: { page: S.slug } }), api('POST', `/vmware/vms/${v.id}/add-to-inventory`, { token: S.token, body: { page: S.slug } })]);
    assert.deepEqual(rs.map((r) => r.status).sort(), [201, 409], `round ${i}: ${rs.map((r) => r.text).join(' | ')}`);
    assert.match(rs.find((r) => r.status === 409).json.error, /Already in inventory/);
    assert.equal(await countOnPage('r.vm_name = $2', [v.name]), 1, `round ${i}: exactly one record`);
  }
});

test('add to inventory: two users taking the same asset tag at once: one record, the other answers a clean 409', { skip: SKIP_HTTP }, async () => {
  for (let i = 0; i < 6; i++) {
    const tag = `DBRES-${run}-${i}`; const a = await vm(`tagA${i}`); const b = await vm(`tagB${i}`);
    const rs = await Promise.all([api('POST', `/vmware/vms/${a.id}/add-to-inventory`, { token: S.token, body: { page: S.slug, asset_tag: tag } }), api('POST', `/vmware/vms/${b.id}/add-to-inventory`, { token: S.token, body: { page: S.slug, asset_tag: tag } })]);
    assert.deepEqual(rs.map((r) => r.status).sort(), [201, 409], `round ${i}: ${rs.map((r) => r.text).join(' | ')}`);
    assert.match(rs.find((r) => r.status === 409).json.error, /Asset tag .* is already used/);
    assert.equal(await countOnPage('r.asset_tag = $2', [tag]), 1, `round ${i}: the tag is on one record`);
  }
});

test('add to inventory: a server whose database connections are cut keeps running and answers 200, 201 or a retryable 503, never a 500', { skip: SKIP_HTTP }, async () => {
  const bad = []; let created = 0, busy = 0;
  for (let i = 0; i < 30; i++) {
    const v = await vm(`cut${i}`);
    const post = api('POST', `/vmware/vms/${v.id}/add-to-inventory`, { token: S.token, body: { page: S.slug } });
    await sleep(i % 12); await cut('inventory-backend');   // the server names its connections inventory-backend
    const r = await post;
    if (r.status === 201) created++;
    else if (r.status === 503) { busy++; if (!(r.json && r.json.retryable === true && r.headers.get('retry-after') === '2')) bad.push(`${i}: 503 without retryable/Retry-After: ${r.text}`); }
    else if (r.status === 500 && r.json && /may or may not have been saved/.test(r.json.error) && r.json.ref) busy++;   // the cut came while the COMMIT was on its way: honest about it, with a reference
    else bad.push(`${i}: ${r.status || 'NO ANSWER'} ${r.error || r.text}`);
    const g = await api('GET', '/dropdowns', { token: S.token });   // right after a cut: the read is retried, so this works
    if (g.status !== 200 && !(g.status === 503 && g.json && g.json.retryable)) bad.push(`${i}: GET /dropdowns ${g.status || 'NO ANSWER'} ${g.error || g.text}`);
  }
  assert.deepEqual(bad, [], `${created} created, ${busy} answered 503`);
  assert.equal((await api('GET', '/dropdowns', { token: S.token })).status, 200, 'the server still answers');
});

test.after(async () => { if (pg) await pg.end().catch(() => {}); });   // an open connection would keep the test process alive
