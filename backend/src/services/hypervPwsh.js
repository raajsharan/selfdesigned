// Hyper-V over PowerShell remoting: this server runs pwsh and Invoke-Command's the collection script of the compatibility playbook (ansible/hyperv_discover_compat.ps1)
// against the host's WinRM service. No Ansible is involved, so "Ansible requires PowerShell v5.1" cannot happen: the host needs PowerShell 3.0 and the Hyper-V module.
// On Linux, pwsh needs the native WSMan library (PSWSMan) and, for a local (not domain) account, the gss-ntlmssp package; see the README.
// The password travels in the environment of the child process, never in its arguments, so it is not visible in a process list.
const { spawn } = require('child_process');
const path = require('path');

const SCRIPT = path.resolve(__dirname, '../../ansible/hyperv_discover_compat.ps1');   // the same collection as hyperv_discover.yml: change one, change the other
const timeoutMs = () => Math.max(60000, parseInt(process.env.HYPERV_PWSH_TIMEOUT_MS, 10) || 15 * 60 * 1000);
const pwshBin = () => process.env.HYPERV_PWSH || 'pwsh';
const psq = (s) => `'${String(s).replace(/'/g, "''")}'`;   // a PowerShell single-quoted string: only the quote itself needs escaping
// Only what pwsh needs is handed down: the secrets of this server (database password, signing keys ...) stay out of the child's environment.
const KEEP = /^(PATH|HOME|USER|LOGNAME|LANG|LC_.*|TMPDIR|TEMP|TMP|TZ|SYSTEMROOT|WINDIR|COMSPEC|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES.*|PSMODULEPATH|DOTNET_.*|XDG_.*|KRB5.*|GSS.*|SSL_CERT_.*)$/i;
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => KEEP.test(k)));
// pwsh's console host can still write terminal escape sequences when its output is a pipe: they are removed before the answer is read.
// eslint-disable-next-line no-control-regex
const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');

/** The PowerShell that runs on this server: connects to the host and runs the collection script there. */
function wrapper({ host, port, https, verifyCert }) {
  const opMs = timeoutMs() - 60000;   // the remote run may take as long as the whole allowance, less a minute for the session to open and close
  return `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  $pass = ConvertTo-SecureString $env:HYPERV_PASS -AsPlainText -Force
  $cred = New-Object System.Management.Automation.PSCredential($env:HYPERV_USER, $pass)
  $opt = New-PSSessionOption -OpenTimeout 30000 -OperationTimeout ${opMs}${https && !verifyCert ? ' -SkipCACheck -SkipCNCheck' : ''}
  $p = @{ ComputerName = ${psq(host)}; Port = ${parseInt(port, 10)}; Credential = $cred; SessionOption = $opt; FilePath = $env:HYPERV_PS1; ArgumentList = @([int]$env:HYPERV_LISTVMS); ErrorAction = 'Stop' }
  ${https ? '$p.UseSSL = $true' : ''}
  Invoke-Command @p | ForEach-Object { [string]$_ }
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
`;
}

/** What the collection script printed -> the document (host details and VMs). Throws the host's own message when it reported one. */
function parse(stdout) {
  const out = stripAnsi(stdout);
  const err = out.match(/AGENT_ERROR:\s*([^\r\n]*)/);
  if (err) throw new Error(err[1].trim() || 'the host reported an error');
  const m = out.match(/HYPERV_B64:([A-Za-z0-9+/=]+)/);
  if (!m) throw new Error(`The host did not return the VM data (${out.trim().replace(/\s+/g, ' ').slice(0, 200) || 'no output'})`);
  let doc;
  try { doc = JSON.parse(Buffer.from(m[1], 'base64').toString('utf8')); } catch { throw new Error('The answer of the host could not be read'); }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('The answer of the host could not be read');
  return doc;
}

/** A failed pwsh run said this on stderr: make it a sentence that says what to do. The password is never part of it. */
function explain(stderr, code, password) {
  let msg = stripAnsi(stderr).trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' ') || `pwsh stopped with exit code ${code}`;
  if (password && String(password).length >= 4) msg = msg.split(password).join('***');   // (a very short one would garble ordinary words)
  if (/no supported WSMan client library/i.test(msg)) {
    return `${msg} - pwsh on Linux needs the native WSMan library. Run once on this server: sudo pwsh -Command "Install-Module -Name PSWSMan -Scope AllUsers -Force; Install-WSMan"`;
  }
  if (/gss|ntlm|negotiate/i.test(msg) && /(auth|credential|denied|failed|unavailable)/i.test(msg)) {
    return `${msg} - a local (not domain) account needs NTLM support in the WSMan client of this server. Run once on this server: sudo apt install gss-ntlmssp (or: sudo dnf install gssntlmssp)`;
  }
  if (/access is denied|unauthorized|logon failure|the user name or password is incorrect|authentication failed/i.test(msg)) return `The username or password was rejected by the host: ${msg}`;
  return msg;
}

const internals = { spawn };   // the tests give another

/** Run the collection script on the host and resolve to its document. `cfg`: { host, port, https, verifyCert, username, password, listVms } */
function collect(cfg) {
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(wrapper(cfg), 'utf16le').toString('base64');   // -EncodedCommand: nothing of the script goes through a shell
    let child;
    try {
      child = internals.spawn(pwshBin(), ['-NonInteractive', '-NoProfile', '-EncodedCommand', encoded], {
        env: { ...cleanEnv(), TERM: 'dumb', HYPERV_USER: cfg.username || '', HYPERV_PASS: cfg.password || '', HYPERV_PS1: SCRIPT, HYPERV_LISTVMS: cfg.listVms ? '1' : '0' },
        stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      });
    } catch (e) { return reject(new Error(`Could not start PowerShell (${pwshBin()}): ${e.message}`)); }
    let out = ''; let err = ''; let done = false; let timedOut = false;
    const finish = (fn, v) => { if (!done) { done = true; clearTimeout(timer); fn(v); } };
    const timer = setTimeout(() => { timedOut = true; try { child.kill(); } catch { /* already gone */ } }, timeoutMs());
    child.stdout.on('data', (d) => { if (out.length < 8 * 1024 * 1024) out += d; });
    child.stderr.on('data', (d) => { if (err.length < 64 * 1024) err += d; });
    child.on('error', (e) => finish(reject, new Error(e.code === 'ENOENT'
      ? `PowerShell (${pwshBin()}) is not installed on this server. Install it (https://learn.microsoft.com/powershell/scripting/install/installing-powershell-on-linux), or set HYPERV_PWSH to its path, or use Ansible for this server.`
      : `Could not start PowerShell (${pwshBin()}): ${e.message}`)));
    child.on('close', (code) => {
      if (timedOut) return finish(reject, new Error(`PowerShell did not finish within ${Math.round(timeoutMs() / 60000)} minutes`));
      if (code !== 0) return finish(reject, new Error(explain(err, code, cfg.password)));
      try { finish(resolve, parse(out)); } catch (e) { finish(reject, e); }
    });
  });
}

module.exports = { collect, parse, wrapper, explain, internals, cleanEnv, SCRIPT };
