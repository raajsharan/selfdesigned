// A short shared cache for the raw figures of the LIVE report. The raw figures are the same for every user (what a user may see is worked out from them afterwards, see view.js), so one
// computation can serve everybody: counting every record takes about a second on 50,000 records, and without this every request, every change of the "Assets:" check boxes and every
// person who opens the report at the same moment would count them all again. Requests that arrive while a count is running wait for it instead of starting their own.
// Saving a snapshot never uses it: a saved week always holds figures counted at that moment. Nothing here knows about users or the database; the clock is injectable for tests.

/** makeCache({ ttlMs, now }) -> { get(load), clear() }. `load` returns a promise of the figures; ttlMs <= 0 turns the cache off (every get loads). A failed load is never kept. */
function makeCache({ ttlMs, now = Date.now } = {}) {
  let entry = null;     // { at, value } of the last good load
  let flight = null;    // the load in progress
  let generation = 0;   // clear() starts a new one: a load that started before it must not fill the cache afterwards
  return {
    get(load) {
      if (!(ttlMs > 0)) return Promise.resolve().then(load);
      if (entry && now() - entry.at < ttlMs) return Promise.resolve(entry.value);
      if (flight) return flight;
      const mine = generation;
      const p = Promise.resolve().then(load).then((value) => { if (mine === generation) entry = { at: now(), value }; return value; })
        .finally(() => { if (flight === p) flight = null; });
      flight = p;
      return p;
    },
    clear() { entry = null; flight = null; generation += 1; },
  };
}

/** The time to live from an environment value (milliseconds): a whole number of 0 or more, else the default. */
function ttlFromEnv(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

module.exports = { makeCache, ttlFromEnv };
