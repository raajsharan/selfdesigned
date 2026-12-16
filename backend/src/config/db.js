const { Pool } = require('pg');

/**
 * Database settings come from separate variables so the password can be changed on its own line:
 *   DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD
 * Passing the password as a plain value means characters like @ : / # need no URL-encoding.
 * DATABASE_URL is still honoured if set (it overrides the separate variables).
 *
 * The connection pool is tuned with (all optional):
 *   DB_POOL_MAX            most connections this process opens (default 20; keep the sum over all clients below PostgreSQL's max_connections)
 *   DB_CONNECT_TIMEOUT_MS  how long a request waits for a free or a new connection before it fails with a clear error instead of hanging (default 10000, 0 = wait forever)
 *   DB_IDLE_TIMEOUT_MS     how long an unused connection is kept open (default 30000)
 */
function readConfig() {
  const e = process.env;
  if (e.DATABASE_URL) {
    const u = new URL(e.DATABASE_URL);
    return { host: u.hostname, port: parseInt(u.port, 10) || 5432, user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), database: u.pathname.slice(1) };
  }
  return { host: e.DB_HOST || 'localhost', port: parseInt(e.DB_PORT, 10) || 5432, user: e.DB_USER || 'postgres', password: e.DB_PASSWORD || '', database: e.DB_NAME || 'infrastructure_inventory' };
}
const dbConfig = readConfig();
if (!dbConfig.password && process.env.NODE_ENV === 'production') { console.error('[db] DB_PASSWORD is required in production'); process.exit(1); }
if (!dbConfig.password) console.warn('[db] DB_PASSWORD is empty - this only works if PostgreSQL trusts local connections');

/** A whole number from the environment, else the default: a typo must not silently turn a limit off. */
function envInt(name, dflt, min) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return dflt;
  const n = Number(raw);
  if (Number.isInteger(n) && n >= min) return n;
  console.warn(`[db] ignoring ${name}="${raw}" (must be a whole number >= ${min}); using ${dflt}`);
  return dflt;
}
const poolOptions = {
  max: envInt('DB_POOL_MAX', 20, 1),
  connectionTimeoutMillis: envInt('DB_CONNECT_TIMEOUT_MS', 10000, 0),
  idleTimeoutMillis: envInt('DB_IDLE_TIMEOUT_MS', 30000, 0),
  keepAlive: true, keepAliveInitialDelayMillis: 10000,   // a firewall or NAT that forgets an idle connection is noticed instead of hanging the next query
  application_name: 'inventory-backend',                 // shows in pg_stat_activity
};

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// What counts as "the connection failed for a moment": the socket was reset / refused / closed, the server is shutting down, restarting or full, or the pool could not
// hand out a connection in time. A retry of the same request normally works. 40001 / 40P01 (serialization failure, deadlock) and 57014 (query cancelled) are NOT
// connection errors: the statement ran and was refused, so they are left alone.
const TRANSIENT_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'ECONNABORTED', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN',
  '57P01', '57P02', '57P03', '53300']);   // admin shutdown, crash shutdown, cannot connect now (starting up), too many connections
const TRANSIENT_TEXT = /connection terminated|timeout exceeded when trying to connect|not queryable|connection ended unexpectedly|server closed the connection unexpectedly/i;

function isTransientDbError(err, depth = 0) {
  if (!err || typeof err !== 'object' || depth > 2) return false;
  const code = String(err.code || '');
  if (TRANSIENT_CODES.has(code) || (/^08[0-9A-Z]{3}$/.test(code) && code !== '08P01')) return true;   // 08xxx: connection exception. Not 08P01 (protocol violation): that is a bug in the statement (a wrong parameter count), not a lost connection
  if (TRANSIENT_TEXT.test(String(err.message || ''))) return true;
  return Array.isArray(err.errors) && err.errors.some((e) => isTransientDbError(e, depth + 1));   // AggregateError of a connect that tried several addresses
}

/**
 * The pool gave up waiting for a free connection: all of them are busy. The wait already lasted DB_CONNECT_TIMEOUT_MS, so a second try would only queue for as long again
 * (twice the wait for the same answer). It is still a 503 (isTransientDbError), but it is never repeated here. A connect that merely timed out while opening a new
 * connection reads 'Connection terminated due to connection timeout' instead and is retried.
 */
const isPoolWaitTimeout = (err) => !!err && /timeout exceeded when trying to connect/i.test(String(err.message || ''));

/** The error came before any byte of the statement reached the server (no free connection, a refused or unreachable server, too many clients): nothing can have been written. */
const NEVER_SENT_CODES = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', '57P03', '53300']);
const neverSent = (err) => !!err && (isPoolWaitTimeout(err) || /due to connection timeout/i.test(String(err.message || '')) || NEVER_SENT_CODES.has(String(err.code || ''))
  || (Array.isArray(err.errors) && err.errors.length > 0 && err.errors.every(neverSent)));

/**
 * Tags an error that came out of the database layer (the pool, or a client of a transaction) when it is a lost / refused / timed-out connection:
 *   err.dbConnection = true       the error handler may answer "the database connection failed for a moment" (503). Only tagged errors get that answer: a raw socket error of
 *                                 anything else (a webhook, vCenter, Proxmox) carries the same codes (ECONNREFUSED ...) and must not be blamed on the database.
 *   err.dbOutcomeUnknown = true   (sent: true) a write or a COMMIT was on its way when the connection broke, so it may have been applied. The handler must not tell the user to repeat it.
 */
function markDbError(err, { sent = false } = {}) {
  if (err && typeof err === 'object' && isTransientDbError(err)) {
    err.dbConnection = true;
    if (sent && !neverSent(err)) err.dbOutcomeUnknown = true;
  }
  return err;
}

/**
 * True for a statement that only reads: SELECT, SHOW, or WITH without INSERT / UPDATE / DELETE / MERGE. Only such a statement is ever repeated after a connection error;
 * a write could have been applied before the connection broke. Anything this does not recognise counts as a write.
 */
function isPlainRead(sql) {
  if (typeof sql !== 'string') return false;
  const s = sql.replace(/^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/, '');   // leading blanks and comments
  const m = /^(select|show|with)\b/i.exec(s);
  if (!m) return false;
  return m[1].toLowerCase() !== 'with' || !/\b(insert|update|delete|merge)\b/i.test(s);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * { query, withTx } on top of a pg Pool (a parameter so the behaviour can be tested with a fake pool).
 *  - query(text, params): like pool.query, but a plain read that fails with a transient connection error is repeated ONCE after a short pause. A second failure is
 *    surfaced as it is. Writes are never repeated.
 *  - withTx(fn): runs fn(client) in a transaction. The checked-out client has an 'error' listener for the whole transaction: a dropped connection rejects the
 *    transaction instead of crashing the process with an unhandled 'error' event, and a broken client is destroyed instead of going back to the pool.
 * Logs (at most one line per `satLogMs`) when requests are queueing for a connection.
 */
function createDbHelpers(pool, { retryDelayMs = 150, satLogMs = 30000, rollbackWaitMs = 5000, log = console, now = Date.now } = {}) {
  let lastSatLog = -Infinity;
  const noteSaturation = () => {
    if (!(pool.waitingCount > 0) || pool.idleCount > 0) return;   // an idle connection is about to be handed to the waiting request: that is not saturation
    const t = now();
    if (t - lastSatLog < satLogMs) return;
    lastSatLog = t;
    log.warn(`[db] pool saturated: total=${pool.totalCount} idle=${pool.idleCount} waiting=${pool.waitingCount} max=${pool.options && pool.options.max}`);
  };
  const describe = (e) => `${e.code ? `${e.code} ` : ''}${e.message}`;

  async function runQuery(text, params) {
    const p = pool.query(text, params);
    noteSaturation();
    return p;
  }
  async function query(text, params) {
    const read = isPlainRead(typeof text === 'string' ? text : text && text.text);
    try { return await runQuery(text, params); } catch (err) {
      markDbError(err, { sent: !read });   // a write whose answer was lost may have been applied
      if (!isTransientDbError(err) || isPoolWaitTimeout(err) || !read) throw err;
      log.warn(`[db] read failed (${describe(err)}); trying once more`);
      await sleep(retryDelayMs);
      try { return await runQuery(text, params); } catch (e2) { throw markDbError(e2); }
    }
  }

  const rollback = (client) => new Promise((resolve) => {   // true when the transaction was rolled back; a dead or hanging connection must not hold the request
    const timer = setTimeout(() => resolve(false), rollbackWaitMs);
    Promise.resolve().then(() => client.query('ROLLBACK')).then(() => resolve(true), () => resolve(false)).then(() => clearTimeout(timer));
  });

  async function connect() {
    const p = pool.connect();
    noteSaturation();
    return p;
  }
  /** Run fn(client) inside a transaction. */
  async function withTx(fn) {
    let client;
    try { client = await connect(); } catch (err) {
      markDbError(err);
      if (!isTransientDbError(err) || isPoolWaitTimeout(err)) throw err;
      log.warn(`[db] connect failed (${describe(err)}); trying once more`);   // nothing was sent yet, so trying again cannot repeat a write
      await sleep(retryDelayMs);
      try { client = await connect(); } catch (e2) { throw markDbError(e2); }
    }
    let lost = null;   // set when the connection broke under this transaction
    const onError = (e) => { if (!lost) { lost = e; log.error(`[db] transaction connection error: ${describe(e)}`); } };
    client.on('error', onError);
    // Every failure of a statement of this transaction is tagged (markDbError) as coming from the database. Restored before the client goes back to the pool.
    const rawQuery = client.query; const ownQuery = Object.prototype.hasOwnProperty.call(client, 'query');
    client.query = function tagged(...args) {
      const r = rawQuery.apply(this, args);
      return r && typeof r.then === 'function' ? r.then(undefined, (e) => { throw markDbError(e); }) : r;
    };
    let destroy = null; let committing = false;
    try {
      await client.query('BEGIN');
      const out = await fn(client);
      committing = true;
      await client.query('COMMIT');
      return out;
    } catch (e) {
      if (committing) markDbError(e, { sent: true });   // a COMMIT whose answer was lost: the transaction may be committed
      if (!lost && !(await rollback(client))) destroy = e;   // a ROLLBACK that fails or hangs means the connection is not usable
      if (isTransientDbError(e)) destroy = destroy || e;
      throw e;
    } finally {
      client.removeListener('error', onError);
      if (ownQuery) client.query = rawQuery; else delete client.query;
      client.release(lost || destroy || undefined);   // an Error removes the client from the pool, so a dead connection is never handed out again
    }
  }
  return { query, withTx };
}

const pool = new Pool({ ...dbConfig, ...poolOptions });
pool.on('error', (err) => console.error('[db] idle client error:', err.message));
// A client that is checked out has no pool listener for 'error'. Every other user of the pool reports a lost connection through the failing query, so this is only a
// backstop: an 'error' event nobody listens for would end the process.
pool.on('connect', (client) => client.on('error', () => {}));
const helpers = createDbHelpers(pool);

module.exports = { pool, query: helpers.query, withTx: helpers.withTx, dbConfig, isTransientDbError, isPoolWaitTimeout, isPlainRead, markDbError, createDbHelpers };
