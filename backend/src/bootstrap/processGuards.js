// Process-level safety nets, installed once at start-up (server.js).
//  * unhandledRejection: a promise nobody awaited (a background job, a fire-and-forget audit write) rejected. Node would end the whole process for it, taking every
//    request of every user with it. It is logged with its stack and the server keeps running.
//  * uncaughtException: something threw outside every try/catch. The process is in an unknown state, so it is NOT kept running: the error is logged with its stack,
//    the log is given a moment to flush, then the process exits with code 1 and systemd (Restart=on-failure) starts it again.
// Requiring this file installs them; installing twice (the module loaded twice, install() called twice) installs the handlers once.
const KEY = Symbol.for('inventory-backend.processGuards');

const describe = (x) => {
  if (x instanceof Error) return x.stack || `${x.name}: ${x.message}`;
  if (typeof x === 'string') return x;
  try { return JSON.stringify(x); } catch { return String(x); }
};

/** Install the handlers on `proc` (the real process by default; a parameter so a test can use a fake). Returns false when they were already there. */
function install(proc = process, { exitDelayMs = 200, log = console } = {}) {
  if (proc[KEY]) return false;
  proc[KEY] = true;
  let exiting = false;
  proc.on('unhandledRejection', (reason) => {
    log.error(`[unhandledRejection] ${describe(reason)}\n  (not fatal: the server keeps running)`);
  });
  proc.on('uncaughtException', (err, origin) => {
    log.error(`[uncaughtException] ${describe(err)}${origin ? `\n  (origin: ${origin})` : ''}\n  exiting with code 1 so that the service manager restarts the server`);
    if (exiting) return;
    exiting = true;
    proc.exitCode = 1;
    setTimeout(() => proc.exit(1), exitDelayMs);   // not unref'd: the process must reach exit() even when nothing else keeps it alive
  });
  return true;
}

install();
module.exports = { install };
