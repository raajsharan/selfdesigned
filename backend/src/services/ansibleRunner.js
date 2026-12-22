// Shared by every agent deployment (Nessus, ManageEngine). Runs one playbook against one asset over SSH (Linux, and Windows
// through its OpenSSH Server), or, for a Windows asset whose OpenSSH Server is not there, over SMB when the caller passes `smb`:
// the play then runs on this server (connection: local) and reaches the host with scripts/win_deploy.py. windowsTransport.js picks
// which of the two answers. `winrm` stays for Hyper-V discovery (hypervService.js), a different feature that has no SMB path.
// Credentials and secrets travel in 0600 files (the extra-vars, and for SMB the asset's password on its own) inside this run's
// temp folder, which is deleted afterwards; never on a command line, and they are scrubbed from the returned log.
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { bad } = require('../utils/httpError');

const KNOWN_HOSTS = process.env.NESSUS_KNOWN_HOSTS || path.resolve(__dirname, '../../../var/nessus_known_hosts');
// 20 minutes, not 15: over SMB a healthy run copies the setup file through the admin share, runs a silent install that can take
// several minutes, then waits for the service to appear, and the runner was killing slow but healthy installs at 15 and
// reporting a timeout instead of the step that was still running. The plays bound every network operation themselves
// (--timeout=20), so a host that goes quiet fails its own step long before this cap; the cap is the last resort, and a run it
// kills says so in a sentence (see the "killed" branch below).
const TIMEOUT_MS = 20 * 60 * 1000;
let warnedKnownHosts = false;

/** How long the whole run may take, in milliseconds: TIMEOUT_MS, unless AGENT_RUN_TIMEOUT_MS sets another (1 minute to 2 hours). */
function runTimeoutMs() {
  const raw = String(process.env.AGENT_RUN_TIMEOUT_MS || '').trim();
  if (!raw) return TIMEOUT_MS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 60 * 1000 || n > 2 * 60 * 60 * 1000) throw bad('AGENT_RUN_TIMEOUT_MS on this server is not a number of milliseconds between 60000 (1 minute) and 7200000 (2 hours). Correct it, or remove it to use the standard 20 minutes.');
  return n;
}

/**
 * The file that remembers the SSH host keys. It is the shared one (NESSUS_KNOWN_HOSTS, default <app>/../var/nessus_known_hosts) when its folder exists or can be
 * created and written by the service user; otherwise a file inside this run's own temp folder, so a server whose folder cannot be written still works (host keys are
 * then accepted anew on every run). Never fails the run.
 */
async function knownHostsFor(runDir) {
  const folder = path.dirname(KNOWN_HOSTS);
  try {
    await fs.promises.mkdir(folder, { recursive: true });
    await fs.promises.access(folder, fs.constants.W_OK);
    return KNOWN_HOSTS;
  } catch (e) {
    if (!warnedKnownHosts) {
      warnedKnownHosts = true;
      console.warn(`[ansible] ${folder} cannot be used (${e.code || e.message}): SSH host keys are not remembered between runs. Create that folder for the service user (and allow it in the service's ReadWritePaths), or set NESSUS_KNOWN_HOSTS, to remember them.`);
    }
    return path.join(runDir, 'known_hosts');
  }
}
// Reaching a Windows host over SMB: the play runs here and calls this helper once per step, so Ansible has to be told where it is
// and which Python starts it. AGENT_PYTHON, else the one Hyper-V discovery already uses.
const WIN_DEPLOY_SCRIPT = path.resolve(__dirname, '../../scripts/win_deploy.py');
const winDeployPython = () => process.env.AGENT_PYTHON || process.env.HYPERV_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');

/** The TCP port the SMB helper connects to: 445, unless AGENT_SMB_PORT moves it (a host that answers SMB elsewhere, or a test server). */
function smbPort() {
  const raw = String(process.env.AGENT_SMB_PORT || '').trim();
  if (!raw) return 445;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw bad('AGENT_SMB_PORT on this server is not a port number between 1 and 65535. Correct it, or remove it to use the standard SMB port 445.');
  return n;
}

const WIN_DIR = /^[A-Za-z]:\\(?:[A-Za-z0-9 _.-]+\\?)*$/;
const POSIX_DIR = /^\/[A-Za-z0-9 _./-]{1,200}$/;

/** A destination folder on the Windows box: a drive path, no "..", no trailing separator. */
function windowsDir(d) {
  const v = String(d || '').trim().replace(/\\+$/, '');
  if (!WIN_DIR.test(v) || v.split('\\').includes('..') || v.length > 200) throw bad('Windows destination folder must be a path like C:\\Temp\\Agent');
  return v;
}
/** A destination folder on a Linux box: an absolute path, no "..". */
function linuxDir(d) {
  const v = String(d || '').trim().replace(/\/+$/, '');
  if (!POSIX_DIR.test(v) || v.split('/').includes('..')) throw bad('Linux destination folder must be an absolute path like /tmp/agent');
  return v;
}
/** A file on this (Linux) server that Ansible will copy out. Absolute path, expected extension, must exist. */
function serverFile(p, ext, label) {
  const v = String(p || '').trim();
  if (!path.isAbsolute(v) || v.split(/[\\/]/).includes('..') || (ext && !ext.test(v))) throw bad(`${label} must be an absolute path to a file on the server${ext ? ` ending ${ext.source.replace(/[\\$]/g, '')}` : ''}`);
  // The message ends up on the status pages that every user of the page can open: the file name, not the folder it is kept in.
  let st; try { st = fs.statSync(v); } catch { throw bad(`${label} was not found on the server (${path.basename(v)}). Upload it again in Install settings.`); }
  if (!st.isFile()) throw bad(`${label} is not a file (${path.basename(v)})`);
  return v;
}
function httpsUrl(u, label) {
  try { if (new URL(u).protocol !== 'https:') throw new Error(); } catch { throw bad(`${label} must be an https URL`); }
  return u;
}

/** Classify Ansible's failure text so the page can say "Login failed" rather than a raw error. */
function failure(text) {
  const flat = (text || 'Ansible failed').replace(/\s+/g, ' ').trim();
  // A playbook message that starts "AGENT_ERROR:" is shown as written (the playbook keeps it short): its wording (an HTTP code, "denied") must not be mistaken for a bad SSH login.
  const own = flat.match(/^AGENT_ERROR:\s*(.+)$/);
  if (own) return { kind: 'failed', msg: own[1].slice(0, 300) };
  const msg = flat.slice(0, 300);
  if (/permission denied|authentication (failed|failure)|auth(entication)? error|invalid credentials|credentials were rejected|rejected by the server|unauthorized|access is denied|logon failure|401|incorrect password|sudo: .*password|missing sudo password/i.test(msg)) return { kind: 'login_failed', msg };
  if (/unreachable|timed out|no route|connection (refused|reset|closed)|name or service not known|could not resolve/i.test(msg)) return { kind: 'unreachable', msg };
  return { kind: 'failed', msg };
}

/**
 * Run `playbook` on one asset. `vars` are the playbook's own variables; `marker` names the result line the playbook prints
 * ("<MARKER>|present|1.2.3"). Resolves to { kind: 'present' | 'missing' | 'login_failed' | 'unreachable' | 'failed', version, msg, log }.
 * `asset` = { host, os: 'linux' | 'windows', username, password, domain } (domain is read only when the host is reached over SMB).
 */
async function runPlaybook({ playbook, marker, asset, vars, secrets = [], payload = false, winrm = null, smb = false }) {   // winrm = { port, https }: Hyper-V discovery's transport. smb: reach a Windows host over SMB instead of SSH
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agent-'));
  const hide = [asset.password, ...secrets].filter(Boolean);
  const scrub = (t) => hide.reduce((s, x) => s.split(x).join('***'), String(t || ''));
  try {
    if (!/^[A-Za-z0-9.:_-]{1,253}$/.test(asset.host)) throw bad('The asset address contains unsupported characters');
    // Extra-vars are templated by Ansible: a username or password holding {{ }} / {% %} / {# #} would be evaluated as code.
    if (!/^[A-Za-z0-9._@\\ -]{1,64}$/.test(String(asset.username || '')) || String(asset.username).startsWith('-')) throw bad('The saved username has characters that cannot be used for an SSH login (letters, digits and . _ @ \\ - only)');
    if (/\{\{|\{%|\{#/.test(`${asset.username}${asset.password}${asset.domain || ''}`)) throw bad('The saved login contains "{{", "{%" or "{#", which Ansible would treat as a template. Change the password, or log in to this host another way.');
    // The domain is an extra-var like the others, and the plays put it into --domain=...; give it the same scrutiny.
    if (asset.domain && !/^[A-Za-z0-9._-]{1,64}$/.test(String(asset.domain))) throw bad('The domain of the saved login has characters that cannot be used (letters, digits and . _ - only)');
    const win = asset.os === 'windows';
    const overSmb = win && !!smb;   // the play runs on this server and talks SMB to the host, so no SSH or WinRM setting applies
    // The asset password for the SMB helper: a 0600 file in this run's own folder, which the finally removes. Not an extra-var
    // (one copy only, so nothing can template or print it) and not the play's `environment:`, which Ansible turns into a shell
    // env prefix on the module command line, where this server's whole process list could read it for as long as the run lasts.
    const pwFile = overSmb ? path.join(dir, 'win_password') : null;
    const sshArgs = winrm || overSmb ? '' : `-o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=${await knownHostsFor(dir)}`;
    const conn = overSmb
      ? { ansible_connection: 'local', win_target_host: asset.host, win_target_user: asset.username, win_target_domain: asset.domain || '', win_password_file: pwFile, win_deploy_script: WIN_DEPLOY_SCRIPT, win_deploy_python: winDeployPython(), win_smb_port: smbPort() }
      : win && winrm
      ? { ansible_connection: 'winrm', ansible_port: winrm.port, ansible_winrm_scheme: winrm.https ? 'https' : 'http', ansible_winrm_transport: 'ntlm', ansible_winrm_server_cert_validation: process.env.HYPERV_WINRM_VERIFY_CERT === 'true' ? 'validate' : 'ignore', ansible_winrm_operation_timeout_sec: 60, ansible_winrm_read_timeout_sec: 90 }
      : win
      ? { ansible_connection: 'ssh', ansible_port: 22, ansible_shell_type: 'powershell', ansible_ssh_common_args: sshArgs }
      : { ansible_connection: 'ssh', ansible_port: 22, ansible_become: true, ansible_become_password: asset.password, ansible_ssh_common_args: sshArgs };
    // Over SMB the login belongs to the helper, which reads the password from win_password_file: as an Ansible login it would describe the local connection and mean nothing.
    const all = overSmb ? { ...vars, ...conn } : { ...vars, ...conn, ansible_user: asset.username, ansible_password: asset.password };
    const inv = path.join(dir, 'inventory.ini'); const varsFile = path.join(dir, 'vars.json');
    await fs.promises.writeFile(inv, `[${overSmb ? 'windows_smb' : win ? 'windows' : 'linux'}]\ntarget ansible_host=${asset.host}\n`, { mode: 0o600 });
    await fs.promises.writeFile(varsFile, JSON.stringify(all), { mode: 0o600 });
    // No trailing newline: the helper uses the file's bytes as the password.
    if (pwFile) await fs.promises.writeFile(pwFile, String(asset.password || ''), { mode: 0o600 });
    // Ansible's own scratch folders live in this run's temp folder too: the service user may have no writable home (systemd ProtectHome / ProtectSystem).
    const local = path.join(dir, 'ansible-local'); const cp = path.join(dir, 'cp');
    await fs.promises.mkdir(local, { mode: 0o700 }); await fs.promises.mkdir(cp, { mode: 0o700 });

    const out = await new Promise((resolve) => execFile(process.env.ANSIBLE_PLAYBOOK || 'ansible-playbook', ['-i', inv, playbook, '-e', `@${varsFile}`, '--limit', 'target'], {
      timeout: runTimeoutMs(), maxBuffer: 8 * 1024 * 1024, env: { ...process.env, ANSIBLE_NOCOLOR: '1', ANSIBLE_RETRY_FILES_ENABLED: '0', ANSIBLE_LOCALHOST_WARNING: 'False', ANSIBLE_LOCAL_TEMP: local, ANSIBLE_SSH_CONTROL_PATH_DIR: cp },
    }, (err, stdout, stderr) => resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') })));
    const log = scrub(`${out.stdout}${out.stderr ? `\n${out.stderr}` : ''}`);

    if (out.err && out.err.code === 'ENOENT') return { kind: 'failed', msg: 'ansible-playbook is not installed on the server', log };
    // payload: the playbook prints "<MARKER>|<base64>" (a document too big for the detail field); it comes back decoded as `data`.
    if (payload) {
      const p = !out.err && out.stdout.match(new RegExp(`${marker}\\|([A-Za-z0-9+/=]+)`));
      if (p) { try { return { kind: 'present', data: JSON.parse(Buffer.from(p[1], 'base64').toString('utf8')), log }; } catch { return { kind: 'failed', msg: 'The host answered with something that is not JSON', log }; } }
    }
    const m = out.stdout.match(new RegExp(`${marker}\\|(present|missing)\\|([0-9.]*)(?:\\|([A-Za-z0-9=;_ -]*))?`));
    // An optional third field carries "key=value;key=value" detail, e.g. "binary=found;service=running".
    if (!out.err && m) return { kind: m[1], version: m[2] || null, detail: m[3] ? Object.fromEntries(m[3].split(';').map((x) => x.split('='))) : null, log };
    // execFile kills the run when it passes its time limit. Reporting that as the Command failed: ansible-playbook ... text it
    // carries sends nobody anywhere. A killed run also never got to print the helper's clean-up report, so say what may be left.
    if (out.err && out.err.killed && out.err.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      return { kind: 'failed', msg: `The run did not finish within ${Math.round(runTimeoutMs() / 60000)} minutes and was stopped, so the asset may still hold the setup file or a temporary Windows service that the run had not yet removed. If the host is only slow, raise AGENT_RUN_TIMEOUT_MS (in milliseconds) on this server.`, log };
    }
    const said = failureText(out.stdout);
    return { ...failure(scrub(said !== null ? said : out.stderr || (out.err && out.err.message))), log };
  } catch (e) { return { kind: 'failed', msg: e.message, log: '' }; }
  finally {
    // The folder holds the asset's password in a 0600 file. If it cannot be removed, say so where an operator will see it.
    fs.promises.rm(dir, { recursive: true, force: true }).catch((e) => console.warn(`[ansibleRunner] could not remove ${dir} (it may still hold a login): ${e.message}`));
  }
}

// The text of the failure in ansible-playbook's output. A plain task prints "fatal: [target]: FAILED! => {...}", but a task with a loop
// prints only "failed: [target] (item=...) => {...}" for each failing item, with no "fatal:" summary at all. Both forms are read.
// A playbook's own sentence ("AGENT_ERROR: ...") wins over any other "msg" text in the dump (the looped item can carry its own "msg").
function failureText(stdout) {
  const header = /(?:fatal|failed): \[target\](?:\s*\(item=[\s\S]*?\))?(?:: (?:UNREACHABLE|FAILED)! =>| =>)/g;
  const unescape = (t) => t.replace(/\\n/g, ' ').replace(/\\"/g, '"');
  let first = null;
  for (let h = header.exec(stdout); h; h = header.exec(stdout)) {
    const tail = stdout.slice(h.index + h[0].length);
    const next = tail.search(/(?:fatal|failed): \[target\]/);
    const body = next === -1 ? tail : tail.slice(0, next);
    const msg = /"msg": "((?:[^"\\]|\\.)*)"/g;
    for (let m = msg.exec(body); m; m = msg.exec(body)) {
      const text = unescape(m[1]);
      if (/^AGENT_ERROR:/.test(text.trim())) return text;
      if (first === null) first = text;
    }
  }
  return first;
}

module.exports = { runPlaybook, failureText, windowsDir, linuxDir, serverFile, httpsUrl, failure, smbPort, runTimeoutMs };
