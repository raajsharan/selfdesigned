const crypto = require('crypto');
const { isPoolWaitTimeout } = require('../config/db');

const prod = () => process.env.NODE_ENV !== 'development';   // only an explicit development run shows error detail
const DB_BLIP = 'The database connection failed for a moment. Please try again.';
const POOL_BUSY = 'The server is busy. Please try again in a moment.';
const WRITE_UNSURE = 'The connection to the database was lost while saving. The change may or may not have been saved: check before trying again.';

module.exports = (err, req, res, _next) => {
  if (res.headersSent) return;
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON body' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request body is too large' });
  if (err.status && err.status < 500) return res.status(err.status).json({ error: err.message, details: err.details });
  if (err.code === '23505' && /ip/.test(err.constraint || '')) return res.status(409).json({ error: 'That IP address is already used by another active record' });
  if (err.code === '23505') return res.status(409).json({ error: 'A record with the same unique value already exists' });
  if (err.code === '23503') return res.status(409).json({ error: 'Record is referenced by other data' });
  if (err.code === '23502') return res.status(400).json({ error: 'A required field is missing' });
  if (err.code === '22P02' || err.code === '22007' || err.code === '22008') return res.status(400).json({ error: 'Invalid value supplied' });
  if (err.code === '22001' || err.code === '22021' || err.code === '22P05') return res.status(400).json({ error: 'Invalid value supplied' });   // too long, a NUL or an unusable character
  if (err.name === 'MulterError') return res.status(400).json({ error: err.message });
  const who = `${req.method} ${req.originalUrl} user=${(req.user && req.user.id) || '-'}`;
  // Only an error that came out of the database layer (config/db.js tags it: err.dbConnection) is a database blip. The same socket codes (ECONNREFUSED, ETIMEDOUT ...) of a
  // webhook, vCenter or Proxmox call are not. A write or COMMIT whose answer was lost (err.dbOutcomeUnknown) may be saved already: no "try again", it goes to the 500 below.
  if (err.dbConnection && !err.dbOutcomeUnknown) {   // a lost, refused or timed-out database connection: nothing is wrong with the request, so say so and let the client try again
    console.error(`[error] ${who} : database connection failed (${err.code || err.name}): ${err.message}`);
    // Every connection of the pool was in use for the whole DB_CONNECT_TIMEOUT_MS: overload, not a blip. Retry-After 5 is longer than the screens repeat a read by themselves
    // (3 s), so they show the error with its Try again button at once instead of adding two more waiting requests each to a queue that is already too long.
    const busy = isPoolWaitTimeout(err);
    res.set('Retry-After', busy ? '5' : '2');
    return res.status(503).json({ error: busy ? POOL_BUSY : DB_BLIP, retryable: true });
  }
  const ref = crypto.randomBytes(3).toString('hex');   // shown to the user, printed in the log line: the way to find this error in the journal
  console.error(`[error] ref=${ref} ${who} : ${(err && err.stack) || err}${err && err.code ? ` [code=${err.code}]` : ''}${err && err.dbOutcomeUnknown ? ' [outcome unknown: the write may have been applied]' : ''}`);
  res.status(500).json({ error: err && err.dbOutcomeUnknown ? WRITE_UNSURE : 'Internal server error', ref, ...(prod() ? {} : { detail: err.message }) });
};
