// Administration > Hyper-V Collect Test: read a Hyper-V host over WMI / DCOM with scripts/hyperv_collect.py (Python, impacket), with no WinRM and no SSH, and show what it found.
// Nothing is stored. The password goes to the script in its environment (never its arguments) and is not written to the audit log, the response or an error message.
const { spawn } = require('child_process');
const path = require('path');
const { HttpError } = require('../utils/httpError');
const { cleanEnv } = require('./hypervPwsh');

const SCRIPT = path.resolve(__dirname, '../../scripts/hyperv_collect.py');
const PYTHON = () => process.env.HYPERV_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const timeoutMs = () => Math.max(10000, parseInt(process.env.HYPERV_COLLECT_TIMEOUT_MS, 10) || 120000);
const internals = { spawn };   // the tests give another

/** What the script (or Python) said, as a sentence that says what to do. */
function explain(message) {
  const m = String(message || '').trim();
  if (/No module named '?impacket|ModuleNotFoundError/i.test(m)) return `${m} - install the collector's package on this server: pip install -r backend/scripts/requirements.txt`;
  if (/STATUS_LOGON_FAILURE|rpc_s_access_denied|access.?denied|logon.?failure|STATUS_ACCESS_DENIED/i.test(m)) return `The username or password was rejected by the host (or the account is not an administrator of it): ${m}`;
  if (/timed out|Connection refused|No route to host|Network is unreachable|WinError 1006\d|\[Errno 1[01]\d\]/i.test(m)) return `The host could not be reached on the RPC / DCOM port (TCP 135 and the dynamic RPC range must be open to this server): ${m}`;
  return m;
}

/** Collect from one host. `cfg`: { host, username, password, domain }. Resolves to the script's document; rejects with an HttpError. */
function collect(cfg) {
  return new Promise((resolve, reject) => {
    // --name=value, so a user name that starts with '-' is a value and never an option of the script
    const args = [SCRIPT, `--host=${cfg.host}`, `--user=${cfg.username}`, `--domain=${cfg.domain || ''}`];
    let child;
    try { child = internals.spawn(PYTHON(), args, { env: { ...cleanEnv(), PYTHONIOENCODING: 'utf-8', HYPERV_WIN_PASSWORD: cfg.password }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); }
    catch (e) { return reject(new HttpError(500, `Could not start ${PYTHON()}: ${e.message}`)); }
    let out = ''; let err = ''; let done = false; let timedOut = false;
    const redact = (t) => (cfg.password && String(cfg.password).length >= 4 ? String(t).split(cfg.password).join('***') : String(t));
    const finish = (fn, v) => { if (!done) { done = true; clearTimeout(timer); fn(v); } };
    const timer = setTimeout(() => { timedOut = true; try { child.kill(); } catch { /* already gone */ } }, timeoutMs());
    child.stdout.on('data', (d) => { if (out.length < 4 * 1024 * 1024) out += d; });
    child.stderr.on('data', (d) => { if (err.length < 64 * 1024) err += d; });
    child.on('error', (e) => finish(reject, new HttpError(500, e.code === 'ENOENT'
      ? `Python (${PYTHON()}) is not installed on this server. Install Python 3 and the collector's package (pip install -r backend/scripts/requirements.txt), or set HYPERV_PYTHON to its path.`
      : `Could not start ${PYTHON()}: ${e.message}`)));
    child.on('close', (code) => {
      if (timedOut) return finish(reject, new HttpError(504, `Timed out after ${Math.round(timeoutMs() / 1000)} s`));
      let parsed = null;
      try { parsed = JSON.parse(out); } catch { /* the script said nothing readable: its stderr says why */ }
      if (code === 0 && parsed && !parsed.error) return finish(resolve, parsed);
      const why = (parsed && parsed.error) || redact(err).trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' ') || `The collector stopped with exit code ${code}`;
      finish(reject, new HttpError(502, redact(explain(why))));
    });
  });
}

module.exports = { collect, explain, internals, SCRIPT };
