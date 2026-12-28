// Direct SSH to a Linux asset, the way the reference project does it: the ssh2 library, one connection, an upload and a command.
// Only a shell runs on the asset, so it needs no Python. Ansible's modules do, and "The module interpreter '/usr/bin/python3.12' was not
// found" is what a host answers when the Python Ansible picked is not there. Used by linuxAgents.js (ManageEngine and Nessus).
//
//   connect()      opens one login; the session it returns has exec(), put(), close() and destroy()
//   rootScript()   runs a shell script as root: directly when the login is root, else through `sudo -S` with the saved password
//
// A login with a sudo password is the normal case here, so the password goes to sudo on its standard input and never on a command line.
// The script is uploaded (0600) and run from the file, so it is not on a command line either. Host keys are remembered the way
// StrictHostKeyChecking=accept-new does: the first key a host shows is kept, a different one later is refused.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// `internals` is what the tests replace: the port, the folder scratch files go to, the wait between polls, and the ssh2 loader.
const internals = {
  port: 22,
  tmpDir: '/tmp',
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  loadSsh2: () => require('ssh2'),
};

/** A failure with a kind the pages understand: 'login_failed', 'unreachable' or 'failed'. */
class SshError extends Error { constructor(kind, msg) { super(msg); this.kind = kind; } }

const OUTPUT_CAP = 256 * 1024;
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;   // one shell word, whatever is in it

function ssh2() {
  try { return internals.loadSsh2(); } catch (e) {
    if (e instanceof SshError) throw e;
    throw new SshError('failed', 'The ssh2 package is not installed on this server. Run "npm ci" in the backend folder and restart the service, or set AGENT_LINUX_TRANSPORT=ansible to reach Linux assets with Ansible again.');
  }
}

// ---- host keys: the first one is kept, a different one later is refused -------------------------------------------------------------
const hostKeysFile = () => process.env.AGENT_SSH_HOSTKEYS_FILE || path.resolve(__dirname, '../../../var/agent_ssh_hostkeys.json');
let known = null;
let warnedHostKeys = false;
const hostKeysOn = () => String(process.env.AGENT_SSH_HOSTKEYS || '').trim().toLowerCase() !== 'off';
function knownKeys() {
  if (known) return known;
  try { known = JSON.parse(fs.readFileSync(hostKeysFile(), 'utf8')) || {}; } catch { known = {}; }
  return known;
}
function rememberKey(host, fingerprint) {
  knownKeys()[host] = fingerprint;
  try { fs.mkdirSync(path.dirname(hostKeysFile()), { recursive: true }); fs.writeFileSync(hostKeysFile(), JSON.stringify(known, null, 2), { mode: 0o600 }); }
  catch (e) {
    if (!warnedHostKeys) { warnedHostKeys = true; console.warn(`[linuxSsh] ${hostKeysFile()} cannot be written (${e.code || e.message}): SSH host keys are remembered until the service restarts only. Create that folder for the service user, or set AGENT_SSH_HOSTKEYS_FILE.`); }
  }
}
/** Test hook: forget what was read from the file. */
const resetHostKeys = () => { known = null; };

/** What a failed connect means, as a sentence for the page. */
function classify(err, state, host, port) {
  if (state.changed) return new SshError('failed', `The SSH host key of ${host} is not the one this server saw before. If the asset was rebuilt, remove its entry from ${hostKeysFile()} and try again; if it was not, do not continue: something else may be answering as this host.`);
  const m = String((err && err.message) || err);
  const code = err && err.code;
  if ((err && err.level === 'client-authentication') || /all configured authentication methods failed|authentication failed/i.test(m)) return new SshError('login_failed', 'The SSH login was refused.');
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return new SshError('unreachable', `The host name "${host}" could not be resolved. Check the asset's IP address or host name.`);
  if (code === 'ECONNREFUSED') return new SshError('unreachable', `Nothing accepts SSH on ${host}:${port} (connection refused). The SSH server may be stopped, or a firewall blocks it.`);
  if (code === 'ETIMEDOUT' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH' || code === 'ECONNRESET' || /timed out|timeout/i.test(m)) return new SshError('unreachable', `No answer from ${host}:${port} over SSH (${code || 'timed out'}). It may be off, unreachable from this server, or a firewall is dropping the connection.`);
  return new SshError('failed', `SSH to ${host} failed: ${m}`.slice(0, 300));
}

/**
 * Open one SSH login. Resolves a session { exec, put, close, destroy }; rejects with an SshError. Anything still waiting when the
 * connection ends (a timeout, the run's own cap, the host going away) is rejected with the reason, so nothing is left hanging.
 */
function connect({ host, port = internals.port, username, password, timeoutMs = 20000 }) {
  const { Client } = ssh2();
  return new Promise((resolve, reject) => {
    const conn = new Client();
    const state = { changed: null };
    const pending = new Set();
    let settled = false;
    let gone = null;
    const fail = (err) => {
      gone = gone || err;
      if (!settled) { settled = true; reject(gone); }
      for (const f of pending) f(gone);
      pending.clear();
    };
    /** Run `start(ok, no)` as one operation the connection ending can cancel. */
    const track = (start) => new Promise((res, rej) => {
      if (gone) return rej(gone);
      const cancel = (e) => rej(e);
      pending.add(cancel);
      start((v) => { pending.delete(cancel); res(v); }, (e) => { pending.delete(cancel); rej(e); });
    });

    // Many hosts (PAM-based sshd with PasswordAuthentication off, hardened images) accept the password only as keyboard-interactive.
    conn.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => finish(prompts.map(() => password)));
    conn.on('error', (e) => fail(classify(e, state, host, port)));
    conn.on('close', () => fail(state.changed ? classify(null, state, host, port) : new SshError('failed', 'The SSH connection closed before the run finished.')));

    const session = {
      /** Run one command (as the login). Resolves { code, out }: stdout and stderr together, the last 256 KB of it. */
      exec: (command, { stdin = null, timeoutMs: limit = 120000 } = {}) => track((ok, no) => {
        let timer = null;
        conn.exec(command, (err, stream) => {
          if (err) return no(new SshError('failed', `Could not start a command on the asset: ${err.message}`));
          let out = '';
          const add = (d) => { out += d; if (out.length > OUTPUT_CAP) out = out.slice(-OUTPUT_CAP); };
          stream.on('data', add);
          stream.stderr.on('data', add);
          stream.on('close', (code, signal) => { clearTimeout(timer); ok({ code: code === undefined || code === null ? (signal ? 128 : null) : code, out }); });
          timer = setTimeout(() => { no(new SshError('failed', `The command did not finish within ${Math.max(1, Math.round(limit / 60000))} minutes and was stopped.`)); conn.destroy(); }, limit);
          if (stdin) stream.write(stdin);
          stream.end();
        });
      }),

      /**
       * Write a file on the asset: `content` is text, a Buffer, or { localPath } for a file on this server. SFTP first, as the reference
       * project does; a host whose SFTP subsystem is off gets the same bytes through `cat` over a normal command.
       */
      put: async (remote, content, mode = 0o600) => {
        const base = path.basename(remote);
        const sftp = await track((ok, no) => conn.sftp((e, s) => (e ? no(e) : ok(s)))).catch((e) => (e instanceof SshError ? Promise.reject(e) : null));
        try {
          if (sftp) {
            await track((ok, no) => {
              const done = (e) => (e ? no(e) : ok());
              if (content && content.localPath) sftp.fastPut(content.localPath, remote, { mode }, done); else sftp.writeFile(remote, content, { mode }, done);
            });
            return;
          }
          await track((ok, no) => {
            const cmd = `sh -c ${q(`umask 077; cat > ${q(remote)} && chmod ${mode.toString(8)} ${q(remote)}`)}`;
            conn.exec(cmd, (err, stream) => {
              if (err) return no(err);
              let out = '';
              stream.on('data', (d) => { out += d; });
              stream.stderr.on('data', (d) => { out += d; });
              stream.on('close', (code) => (code === 0 ? ok() : no(new Error(`exit ${code}: ${out.trim().slice(-200)}`))));
              if (content && content.localPath) fs.createReadStream(content.localPath).on('error', no).pipe(stream); else stream.end(content);
            });
          });
        } catch (e) {
          throw e instanceof SshError ? e : new SshError('failed', `Could not copy ${base} to the asset: ${e.message}`.slice(0, 300));
        } finally { if (sftp) sftp.end(); }
      },

      close: () => { try { conn.end(); } catch { /* already gone */ } },
      destroy: () => { try { conn.destroy(); } catch { /* already gone */ } },
    };

    conn.on('ready', () => { if (!settled) { settled = true; resolve(session); } });
    const hostVerifier = (hex) => {
      if (!hostKeysOn()) return true;
      const seen = String(hex).toLowerCase();
      const was = knownKeys()[host];
      if (was && was !== seen) { state.changed = was; return false; }
      if (!was) rememberKey(host, seen);
      return true;
    };
    try { conn.connect({ host, port: Number(port), username, password, readyTimeout: timeoutMs, tryKeyboard: true, keepaliveInterval: 15000, keepaliveCountMax: 6, hostHash: 'sha256', hostVerifier }); }
    catch (e) { fail(classify(e, state, host, port)); }
  });
}

/** Why a script that never started (sudo refused it) did not run, from what sudo printed. */
function sudoProblem(out, username) {
  const t = String(out || '');
  if (/is not in the sudoers file|not allowed to (?:run|execute)|may not run sudo/i.test(t)) return new SshError('failed', `The login "${username}" is not allowed to use sudo on this asset, so nothing was changed. Add it to sudoers, or save a root login on the record.`);
  if (/incorrect password|sorry, try again|a password is required|no password was provided|authentication failure/i.test(t)) return new SshError('login_failed', `sudo on the asset did not accept the saved password for "${username}".`);
  if (/must have a tty|requiretty/i.test(t)) return new SshError('failed', `sudo on this asset wants a terminal ("requiretty"). Remove that setting for "${username}" in sudoers, or save a root login on the record.`);
  if (/sudo: (?:command )?not found|sudo: not found/i.test(t)) return new SshError('failed', `The login "${username}" is not root and sudo is not installed on the asset. Install sudo, or save a root login on the record.`);
  return null;
}

/**
 * Run `script` as root. Resolves { code, out, root }: root says whether the login was root already. A root login runs it directly; any other
 * login runs it through `sudo -S` with the password on standard input. The script's first line of output must be AGENT_BEGIN: when it never
 * appears the script did not start, and the reason (sudo refusing) is thrown instead of being passed off as the script's own failure.
 */
async function rootScript(session, script, { shell = 'sh', username, password, timeoutMs = 10 * 60 * 1000, tmp = internals.tmpDir } = {}) {
  if (session.uid === undefined) {
    const r = await session.exec("sh -c 'id -u'", { timeoutMs: 20000 });
    session.uid = /^\d+$/.test(r.out.trim()) ? Number(r.out.trim()) : null;
  }
  const root = session.uid === 0;
  const file = `${tmp}/.agent-${crypto.randomBytes(6).toString('hex')}.sh`;
  await session.put(file, `echo AGENT_BEGIN\n${script}\n`, 0o600);
  const run = root ? `${shell} "$f"` : `sudo -S -p '' ${shell} "$f"`;
  const r = await session.exec(`sh -c ${q(`f=${q(file)}; ${run}; rc=$?; rm -f "$f"; exit $rc`)}`, { stdin: root ? null : `${password}\n`, timeoutMs });
  if (!/(^|\n)AGENT_BEGIN(\r?\n|$)/.test(r.out)) {
    const why = sudoProblem(r.out, username);
    if (why) throw why;
    throw new SshError('failed', `The script did not start on the asset (exit ${r.code}): ${r.out.trim().slice(-200) || 'no output'}`);
  }
  return { ...r, root };
}

module.exports = { connect, rootScript, sudoProblem, SshError, internals, q, resetHostKeys };
