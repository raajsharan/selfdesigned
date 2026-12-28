// ManageEngine and Nessus agents on a Linux asset, the way the reference project does it: one SSH login (linuxSsh.js), the setup files
// uploaded over SFTP, the installer run as root, and the agent's own binary and service read to verify. There is no Ansible and no
// Python on the asset, which is what made "The module interpreter '/usr/bin/python3.12' was not found" end a run on a host without it.
//
//   ManageEngine  verify   the binary and the dcservice service
//                 install  refuse a host still named localhost.localdomain, install tar when it is missing, copy UEMS_LinuxAgent.bin and
//                          serverinfo.json into the destination folder, run the installer there (always with -c: newer builds abort in a
//                          session without a terminal), wait for the service, verify
//   Nessus        verify   the nessuscli binary and the nessusagent service
//                 install  refuse CentOS (Tenable's installer does not support it), install curl when it is missing, run Tenable's one-line
//                          command as root (the linking key reaches curl through a 0600 file, never a command line), refresh the CA
//                          certificates and run it once more when curl cannot verify Tenable's certificate, verify
//
// Both return what runPlaybook returns: { kind: 'present' | 'missing' | 'login_failed' | 'unreachable' | 'failed', version, msg, detail, log },
// so the pages, the jobs and the state they save are untouched. AGENT_LINUX_TRANSPORT=ansible goes back to the Ansible plays.
const path = require('path');
const crypto = require('crypto');
const { bad } = require('../utils/httpError');
const { runTimeoutMs } = require('./ansibleRunner');
const ssh = require('./linuxSsh');

const { SshError, q } = ssh;
const internals = {
  nessusCli: '/opt/nessus_agent/sbin/nessuscli',
  nessusService: 'nessusagent.service',
  osRelease: '/etc/os-release',
  centosRelease: '/etc/centos-release',
  serviceWaits: 6,            // after an install the service is read up to this many times, this far apart (30 s in all, as the Ansible play did)
  serviceWaitMs: 5000,
};

/** ssh (the default) or ansible. */
const transport = () => (String(process.env.AGENT_LINUX_TRANSPORT || '').trim().toLowerCase() === 'ansible' ? 'ansible' : 'ssh');

/** A failure the page shows as written (the playbook's AGENT_ERROR). */
class AgentFail extends Error { constructor(msg) { super(msg); this.kind = 'failed'; } }

const markerLines = /^AGENT_[A-Z_]+(?:\|.*|=.*)?\r?$/;
/** What a script printed, without its own marker lines: the installer's and curl's words. */
const bodyOf = (out) => String(out || '').split('\n').filter((l) => !markerLines.test(l)).join('\n').trim();
const tail = (text, n = 200) => { const t = bodyOf(text).replace(/\s+/g, ' ').trim(); return t.slice(-n) || 'it printed nothing'; };
const marker = (out, name) => { const m = String(out || '').match(new RegExp(`^${name}[|=](.*?)\\r?$`, 'm')); return m ? m[1] : undefined; };
const rand = () => crypto.randomBytes(6).toString('hex');

/** The state word the playbooks report for a service, from `systemctl show -p LoadState -p ActiveState`. */
function serviceState(out) {
  const load = (String(out || '').match(/AGENT_SVC_LoadState=([a-z-]+)/) || [])[1] || 'not-found';
  const active = (String(out || '').match(/AGENT_SVC_ActiveState=([a-z-]+)/) || [])[1] || 'inactive';
  return { load, state: load === 'not-found' ? 'notfound' : active === 'active' ? 'running' : active === 'inactive' ? 'stopped' : active };
}

/** Run `script` (plain sh) as the login and return its output. */
const asLogin = (session, script, timeoutMs = 60000) => session.exec(`sh -c ${q(script)}`, { timeoutMs });

/**
 * One SSH login around `flow({ session, note, scrub })`. Whatever the flow throws becomes a result; the login is always closed. The log is
 * what the "Download log" button gives, with the password and any secret replaced.
 */
async function withAsset({ host, username, password, secrets = [] }, flow) {
  const log = [];
  const hide = [password, ...secrets].filter(Boolean);
  const scrub = (t) => hide.reduce((s, x) => s.split(x).join('***'), String(t || ''));
  const note = (t) => { log.push(scrub(t)); };
  let session = null;
  let cap = null;
  try {
    if (!/^[A-Za-z0-9.:_-]{1,253}$/.test(host)) throw bad('The asset address contains unsupported characters');
    if (!/^[A-Za-z0-9._@\\ -]{1,64}$/.test(String(username || '')) || String(username).startsWith('-')) throw bad('The saved username has characters that cannot be used for an SSH login (letters, digits and . _ @ \\ - only)');
    session = await ssh.connect({ host, username, password });
    note(`[ssh] logged in to ${host} as ${username}`);
    // The last resort, as for an Ansible run: a host that hangs fails its own step long before this.
    cap = setTimeout(() => session.destroy(), runTimeoutMs());
    const r = await flow({ session, note, scrub, password, username });
    return { ...r, log: log.join('\n') };
  } catch (e) {
    const msg = scrub(e && e.message).slice(0, 300);
    note(`[error] ${msg}`);
    return { kind: (e && e.kind) || 'failed', msg, log: log.join('\n') };
  } finally {
    clearTimeout(cap);
    if (session) session.close();
  }
}

/** Make a private scratch folder on the asset (0700, the login's own) and return its path. */
async function scratch(session) {
  const dir = `${ssh.internals.tmpDir}/.agent-${rand()}`;
  const r = await session.exec(`sh -c ${q(`umask 077; mkdir -p ${q(dir)}`)}`, { timeoutMs: 30000 });
  if (r.code !== 0) throw new AgentFail(`Could not create a scratch folder on the asset (${tail(r.out, 120)}).`);
  return dir;
}
const dropScratch = (session, dir) => session.exec(`sh -c ${q(`rm -rf ${q(dir)}`)}`, { timeoutMs: 30000 }).catch(() => {});

// ---- ManageEngine --------------------------------------------------------------------------------------------------------------------

const meProbeScript = (bin, svc) => `BIN=${q(bin)}; SVC=${q(svc)}
if [ -e "$BIN" ]; then echo AGENT_BINARY=found; else echo AGENT_BINARY=notfound; fi
systemctl show "$SVC" -p LoadState -p ActiveState 2>/dev/null | sed 's/^/AGENT_SVC_/'
exit 0`;

async function meProbe(session, vars) {
  const r = await asLogin(session, meProbeScript(vars.me_linux_binary, vars.me_linux_service), 45000);
  return { binary: marker(r.out, 'AGENT_BINARY') === 'found', service: serviceState(r.out).state };
}

/** Tokens of the installer's arguments, each one a safe shell word. */
const words = (s) => String(s || '').trim().split(/\s+/).filter(Boolean).map(q).join(' ');

function meInstallScript({ dest, src, installer, args }) {
  return `DEST=${q(dest)}; SRC=${q(src)}
# UEMS_LinuxAgent.bin unpacks itself with tar and fails deep in its own output on minimal images that do not ship it. Best effort: when tar
# cannot be installed either, the installer still runs and says so itself.
if command -v tar >/dev/null 2>&1; then echo "AGENT_TAR|present"
else
  if command -v apt-get >/dev/null 2>&1; then apt-get install -y tar
  elif command -v dnf >/dev/null 2>&1; then dnf install -y tar
  elif command -v yum >/dev/null 2>&1; then yum install -y tar
  elif command -v zypper >/dev/null 2>&1; then zypper --non-interactive install tar
  elif command -v apk >/dev/null 2>&1; then apk add tar
  else echo NO_SUPPORTED_PACKAGE_MANAGER_FOUND
  fi
  if command -v tar >/dev/null 2>&1; then echo "AGENT_TAR|installed"; else echo "AGENT_TAR|missing"; fi
fi
install -d -m 0755 "$DEST" || { echo "AGENT_FAIL|Could not create $DEST on the asset"; exit 0; }
for f in "$SRC"/*; do
  b=$(basename "$f")
  cp -f "$f" "$DEST/$b" || { echo "AGENT_FAIL|Could not copy $b into $DEST"; exit 0; }
  case "$(echo "$b" | tr 'A-Z' 'a-z')" in *.bin) chmod 0755 "$DEST/$b" ;; *) chmod 0644 "$DEST/$b" ;; esac
done
rm -rf "$SRC"
cd "$DEST" || { echo "AGENT_FAIL|Could not open $DEST on the asset"; exit 0; }
${q(`./${installer}`)}${args ? ` ${args}` : ''}
echo "AGENT_INSTALL_RC|$?"
exit 0`;
}

/**
 * ManageEngine agent on one Linux asset. `vars` are meAnsibleService.deployVars's: me_mode, me_linux_binary, me_linux_service and, for an
 * install, me_linux_files (the installer and serverinfo.json on this server), me_linux_dest_dir and me_linux_install_args.
 */
function me({ host, username, password, vars }) {
  return withAsset({ host, username, password }, async ({ session, note, password: pw, username: login }) => {
    let state = await meProbe(session, vars);
    note(`[verify] binary ${vars.me_linux_binary}: ${state.binary ? 'found' : 'not found'}; service ${vars.me_linux_service}: ${state.service}`);
    if (vars.me_mode === 'install' && !state.binary) {
      // The agent enrolls under the machine's own name, so a host never renamed would be filed as localhost.localdomain. -f first: an
      // unnamed box answers "localhost" to a bare hostname but "localhost.localdomain" to the full name. The live name is what counts.
      const named = await asLogin(session, 'hostname -f 2>/dev/null || hostname', 20000);
      if (named.out.trim().toLowerCase() === 'localhost.localdomain') throw new AgentFail('This asset still calls itself localhost.localdomain. The ManageEngine agent enrolls under the machine\'s own name, so it would collide with every other host that was never renamed. Give the machine a real host name, then run this again.');
      const files = vars.me_linux_files;
      const installer = path.basename(files.find((f) => /\.bin$/i.test(f)));
      const dir = await scratch(session);
      try {
        for (const f of files) { note(`[sftp] uploading ${path.basename(f)}`); await session.put(`${dir}/${path.basename(f)}`, { localPath: f }, /\.bin$/i.test(f) ? 0o700 : 0o600); }
        note('[install] running the installer as root');
        const r = await ssh.rootScript(session, meInstallScript({ dest: vars.me_linux_dest_dir, src: dir, installer, args: words(vars.me_linux_install_args) }), { username: login, password: pw, timeoutMs: 12 * 60 * 1000 });
        note(`[install] ${bodyOf(r.out)}`);
        const failed = marker(r.out, 'AGENT_FAIL');
        if (failed) throw new AgentFail(failed);
        const tar = marker(r.out, 'AGENT_TAR');
        if (tar && tar !== 'present') note(`[install] tar was ${tar === 'installed' ? 'missing and was installed' : 'missing and could not be installed; the installer ran anyway'}`);
        const rc = marker(r.out, 'AGENT_INSTALL_RC');
        if (rc !== '0') throw new AgentFail(`The ManageEngine installer failed on the asset (exit code ${rc === undefined ? 'unknown' : rc}): ${tail(r.out)}`);
      } finally { await dropScratch(session, dir); }
      // An install starts the service itself, but a moment after the installer returns: it is read for up to half a minute until it is active.
      for (let i = 0; i < internals.serviceWaits; i += 1) {
        state = await meProbe(session, vars);
        if (state.service === 'running') break;
        if (i < internals.serviceWaits - 1) await ssh.internals.sleep(internals.serviceWaitMs);
      }
      note(`[verify] after the install: binary ${state.binary ? 'found' : 'not found'}; service ${vars.me_linux_service}: ${state.service}`);
    }
    return { kind: state.binary ? 'present' : 'missing', version: null, detail: { binary: state.binary ? 'found' : 'notfound', service: state.service } };
  });
}

// ---- Nessus Agent --------------------------------------------------------------------------------------------------------------------

const nessusProbeScript = () => `CLI=${q(internals.nessusCli)}; SVC=${q(internals.nessusService)}
if [ -x "$CLI" ]; then echo AGENT_BINARY=found; echo "AGENT_VERSION=$("$CLI" -v 2>/dev/null | grep -Eo '[0-9]+[.][0-9]+[.][0-9]+' | head -n1)"; else echo AGENT_BINARY=notfound; fi
systemctl show "$SVC" -p LoadState -p ActiveState 2>/dev/null | sed 's/^/AGENT_SVC_/'
exit 0`;

/** The agent is there when its binary is, or its service unit is known to systemd (a locked-down folder can hide the binary from this login). */
async function nessusProbe(session) {
  const r = await asLogin(session, nessusProbeScript(), 45000);
  const svc = serviceState(r.out);
  const binary = marker(r.out, 'AGENT_BINARY') === 'found';
  return { present: binary || svc.load !== 'not-found', binary, service: svc.state, version: (marker(r.out, 'AGENT_VERSION') || '').trim() || null };
}

// curl's error 60 ("unable to get local issuer certificate") means a stale or missing CA bundle, which is common on minimal Red Hat family
// images. The bundle is refreshed and Tenable's command run once more, instead of showing the raw curl failure.
function nessusInstallScript({ keyFile, groupsUrl }) {
  if (!/^[A-Za-z0-9%_.,-]{1,300}$/.test(String(groupsUrl || ''))) throw new AgentFail('Agent groups contain unsupported characters');
  return `set -o pipefail
KEYFILE=${q(keyFile)}
URL="https://sensor.cloud.tenable.com/install/agent?name=\${HOSTNAME}&groups=${groupsUrl}"
if ! command -v curl >/dev/null 2>&1; then
  echo "[NESSUS] curl not found, installing..."
  if command -v apt-get >/dev/null 2>&1; then apt-get update; apt-get install -y curl
  elif command -v dnf >/dev/null 2>&1; then dnf install -y curl
  elif command -v yum >/dev/null 2>&1; then yum install -y curl
  elif command -v zypper >/dev/null 2>&1; then zypper --non-interactive install curl
  elif command -v apk >/dev/null 2>&1; then apk add curl
  else echo "No package manager found to install curl"
  fi
  if ! command -v curl >/dev/null 2>&1; then echo "AGENT_FAIL|curl is not installed on this host and could not be installed. Install curl on it, then retry."; rm -f "$KEYFILE"; exit 0; fi
fi
LOG=$(mktemp) || { echo "AGENT_FAIL|Could not create a scratch file on the asset"; rm -f "$KEYFILE"; exit 0; }
run_tenable() { curl -fsS -K "$KEYFILE" "$URL" | bash; }
echo "[NESSUS] Running Tenable's install command..."
run_tenable > "$LOG" 2>&1; rc=$?
cat "$LOG"
if [ "$rc" -ne 0 ] && grep -Eqi "unable to get local issuer certificate|SSL certificate problem" "$LOG"; then
  echo "AGENT_NOTE|curl could not verify Tenable's certificate, so the ca-certificates package on the asset was refreshed and Tenable's command was run again."
  if command -v dnf >/dev/null 2>&1; then dnf reinstall -y ca-certificates; dnf update -y ca-certificates
  elif command -v yum >/dev/null 2>&1; then yum reinstall -y ca-certificates; yum update -y ca-certificates
  elif command -v apt-get >/dev/null 2>&1; then apt-get install --reinstall -y ca-certificates
  fi
  update-ca-trust extract 2>/dev/null || update-ca-certificates 2>/dev/null
  run_tenable > "$LOG" 2>&1; rc=$?
  cat "$LOG"
fi
rm -f "$LOG" "$KEYFILE"
echo "AGENT_INSTALL_RC|$rc"
exit 0`;
}

/** Nessus Agent on one Linux asset. `vars` are nessusAnsibleService.deployVars's: nessus_mode and, for an install, nessus_linking_key and nessus_groups_url. */
function nessus({ host, username, password, vars, secrets = [] }) {
  return withAsset({ host, username, password, secrets: [...secrets, vars.nessus_linking_key] }, async ({ session, note, password: pw, username: login }) => {
    let agent = await nessusProbe(session);
    note(`[verify] ${internals.nessusCli}: ${agent.binary ? 'found' : 'not found'}; service ${internals.nessusService}: ${agent.service}`);
    if (vars.nessus_mode === 'install' && !agent.present) {
      // Tenable's cloud installer only finds out that CentOS is not supported after it has downloaded and run its whole script ("Unknown or
      // unsupported OS", exit 1), so it is refused here, before anything is downloaded. ID is read from os-release; a box without one
      // (CentOS 6) is told by its release file.
      const os = await asLogin(session, `ID=$( . ${q(internals.osRelease)} 2>/dev/null; echo "$ID" ); if [ -z "$ID" ] && grep -qi '^centos' ${q(internals.centosRelease)} 2>/dev/null; then ID=centos; fi; echo "AGENT_OS=$ID"`, 20000);
      if ((marker(os.out, 'AGENT_OS') || '').trim().toLowerCase() === 'centos') throw new AgentFail('Tenable\'s agent installer does not support CentOS, so nothing was installed. Use a supported operating system (for example Rocky Linux or Red Hat), or install the agent by hand.');
      const dir = await scratch(session);
      try {
        // The key goes to curl on its standard input of -K, from a 0600 file: never in a command line or an environment variable, where sudo's
        // log and `ps` on the asset would show it for the whole install.
        await session.put(`${dir}/key.cfg`, `header = "X-Key: ${vars.nessus_linking_key}"\n`, 0o600);
        note('[install] running Tenable\'s install command as root');
        const r = await ssh.rootScript(session, nessusInstallScript({ keyFile: `${dir}/key.cfg`, groupsUrl: vars.nessus_groups_url }), { shell: 'bash', username: login, password: pw, timeoutMs: 15 * 60 * 1000 });
        note(`[install] ${bodyOf(r.out)}`);
        const failed = marker(r.out, 'AGENT_FAIL');
        if (failed) throw new AgentFail(failed);
        if (marker(r.out, 'AGENT_NOTE')) note(`[install] ${marker(r.out, 'AGENT_NOTE')}`);
        const rc = marker(r.out, 'AGENT_INSTALL_RC');
        if (rc !== '0') throw new AgentFail(`Tenable's install command failed (exit code ${rc === undefined ? 'unknown' : rc}): ${tail(r.out)}`);
      } finally { await dropScratch(session, dir); }
      agent = await nessusProbe(session);
      note(`[verify] after the install: ${agent.binary ? 'found' : 'not found'}; service ${internals.nessusService}: ${agent.service}`);
    }
    return { kind: agent.present ? 'present' : 'missing', version: agent.version, detail: null };
  });
}

module.exports = { me, nessus, transport, internals, serviceState, SshError };
