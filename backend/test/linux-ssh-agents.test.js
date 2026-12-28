// ManageEngine and Nessus on a Linux asset over direct SSH (linuxSsh.js + linuxAgents.js), as the reference project does it.
// A fake Linux host runs in this process on the ssh2 Server class: it accepts a password, answers `exec` by running the command in a local
// shell, and takes uploads over SFTP (or, in one test, has no SFTP at all). The shell steps are the real ones; only the system commands
// they call (sudo, systemctl, id, hostname, curl, dnf, update-ca-trust) are small stubs, so what is checked is what the scripts do, in the
// order they do it. What this checks:
//   * no Ansible and no Python are needed: a Linux asset never reaches ansible-playbook (AGENT_LINUX_TRANSPORT=ansible goes back to it);
//   * ManageEngine: verify (binary + service), install (hostname guard, tar, copy into the destination folder, installer run with the
//     saved arguments, wait for the service), a failing installer, a root login (no sudo), sudo refusing the password;
//   * Nessus: verify (binary or service unit), install (CentOS refused, Tenable's command run as root with the linking key in a 0600 file
//     and never on a command line, the CA-certificate retry, a failing command);
//   * the password and the linking key appear in no command, no result and no log;
//   * login refused, nothing listening, a changed host key, a missing ssh2 package, a host with SFTP switched off.
// No database, no backend server, no real Linux host.
//   npm run test:linux-ssh
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Server, utils } = require('ssh2');

const ssh = require('../src/services/linuxSsh');
const linux = require('../src/services/linuxAgents');
const me = require('../src/services/meAnsibleService');
const nessusSvc = require('../src/services/nessusAnsibleService');
const wt = require('../src/services/windowsTransport');

const USER = 'jack';
const PW = 'Pa55-w0rd-of-jack';
const KEY = 'abcdef0123456789abcdef0123456789';   // a Tenable linking key
const slash = (p) => p.replace(/\\/g, '/');
const SANDBOX = slash(fs.mkdtempSync(path.join(os.tmpdir(), 'lnx-')));
const BIN = `${SANDBOX}/bin`; const STATE = `${SANDBOX}/state`; const TMP = `${SANDBOX}/tmp`; const DEST = `${SANDBOX}/dest/ManageEngineAgent`;
const ME_BIN = `${SANDBOX}/dest/uems/bin/dcservice`; const NESSUS_CLI = `${SANDBOX}/opt/nessus_agent/sbin/nessuscli`;
for (const d of [BIN, STATE, TMP, `${SANDBOX}/files`]) fs.mkdirSync(d, { recursive: true });

// ---- the system commands the scripts call, as stubs ------------------------------------------------------------------------------
const stub = (name, body) => fs.writeFileSync(`${BIN}/${name}`, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
stub('id', 'echo "${FAKE_UID:-1000}"');
stub('hostname', 'echo "${FAKE_HOSTNAME:-asset01.corp.local}"');
// sudo -S -p '' CMD...: reads the password line like the real one, refuses a wrong one, and counts its uses.
stub('sudo', `echo used >> "$FAKE_STATE/sudo.used"
[ "$1" = -S ] && shift
[ "$1" = -p ] && shift 2
if [ "$FAKE_SUDO_MODE" = nosudoers ]; then echo "$FAKE_LOGIN is not in the sudoers file.  This incident will be reported." >&2; exit 1; fi
if [ -n "$FAKE_SUDO_PW" ]; then read -r pw; if [ "$pw" != "$FAKE_SUDO_PW" ]; then echo "Sorry, try again." >&2; echo "sudo: 1 incorrect password attempt" >&2; exit 1; fi; fi
exec "$@"`);
// systemctl show UNIT: the unit's state file holds "<LoadState> <ActiveState> [<ActiveState on the next read>]".
stub('systemctl', `[ "$1" = show ] || exit 1
f="$FAKE_STATE/unit.$2"
if [ ! -f "$f" ]; then echo LoadState=not-found; echo ActiveState=inactive; exit 0; fi
read load active next < "$f"
echo "LoadState=$load"; echo "ActiveState=$active"
if [ -n "$next" ]; then echo "$load $next" > "$f"; fi`);
// curl -fsS -K KEYFILE URL, printing the script Tenable's server would send.
stub('curl', `n=$(cat "$FAKE_STATE/curl.count" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$FAKE_STATE/curl.count"
echo "curl $*" >> "$FAKE_STATE/curl.log"
while [ $# -gt 0 ]; do case "$1" in -K) shift; KEY="$1" ;; http*) URL="$1" ;; esac; shift; done
[ -f "$KEY" ] || { echo "curl: no key file" >&2; exit 2; }
cat "$KEY" >> "$FAKE_STATE/curl.key"
if [ "$FAKE_CURL_MODE" = ssl ] && [ "$n" -eq 1 ]; then echo "curl: (60) SSL certificate problem: unable to get local issuer certificate" >&2; exit 60; fi
if [ "$FAKE_CURL_MODE" = fail ]; then echo "curl: (22) The requested URL returned error: 403 Forbidden" >&2; exit 22; fi
cat <<EOS
echo "installing the agent for $URL"
mkdir -p "$(dirname "$FAKE_NESSUS_CLI")"
printf '#!/bin/sh\\necho "nessuscli (Nessus Agent) 10.4.1 [build 20]"\\n' > "$FAKE_NESSUS_CLI"; chmod +x "$FAKE_NESSUS_CLI"
echo "loaded active" > "$FAKE_STATE/unit.nessusagent.service"
EOS`);
stub('dnf', 'echo "dnf $*" >> "$FAKE_STATE/pkg.log"');
stub('update-ca-trust', 'echo "update-ca-trust $*" >> "$FAKE_STATE/pkg.log"');
// The ManageEngine installer, uploaded as UEMS_LinuxAgent.bin: records how it was run and installs the "agent".
const INSTALLER = `#!/bin/sh
echo "$@" > "$FAKE_STATE/installer.args"
pwd > "$FAKE_STATE/installer.cwd"
[ -f serverinfo.json ] && echo present > "$FAKE_STATE/installer.json"
if [ -n "$FAKE_INSTALLER_EXIT" ]; then echo "UEMS: unpacking failed: tar: command not found"; exit "$FAKE_INSTALLER_EXIT"; fi
mkdir -p "$(dirname "$FAKE_ME_BIN")"; echo agent > "$FAKE_ME_BIN"
echo "loaded inactive active" > "$FAKE_STATE/unit.dcservice.service"
echo "Agent installed"`;
const LOCAL_BIN = `${SANDBOX}/files/UEMS_LinuxAgent.bin`; const LOCAL_JSON = `${SANDBOX}/files/serverinfo.json`;
fs.writeFileSync(LOCAL_BIN, INSTALLER); fs.writeFileSync(LOCAL_JSON, '{"server":"ec.corp.local"}');
const OS_RELEASE = `${SANDBOX}/os-release`; const CENTOS_RELEASE = `${SANDBOX}/centos-release`;

// ---- the fake host ----------------------------------------------------------------------------------------------------------------
const HOST_KEY = () => utils.generateKeyPairSync('ed25519').private;
/** `sftp: false` leaves the SFTP subsystem off. Resolves { port, env, commands, uploads, close }. */
function startHost({ sftp = true, hostKey = HOST_KEY() } = {}) {
  const commands = []; const uploads = [];
  const env = {};
  const server = new Server({ hostKeys: [hostKey] }, (client) => {
    client.on('authentication', (ctx) => { if (ctx.method === 'password' && ctx.username === USER && ctx.password === PW) return ctx.accept(); return ctx.reject(['password']); });
    client.on('error', () => {});
    client.on('ready', () => client.on('session', (accept) => {
      const session = accept();
      session.on('exec', (acceptExec, _reject, info) => {
        const stream = acceptExec();
        commands.push(info.command);
        const e = { ...process.env, FAKE_STATE: STATE, FAKE_LOGIN: USER, FAKE_ME_BIN: ME_BIN, FAKE_NESSUS_CLI: NESSUS_CLI, ...env };
        const pathKey = Object.keys(e).find((k) => k.toLowerCase() === 'path') || 'PATH';
        e[pathKey] = `${BIN}${path.delimiter}${e[pathKey]}`;
        const child = spawn('bash', ['-c', info.command], { env: e, cwd: SANDBOX });
        stream.pipe(child.stdin);
        child.stdin.on('error', () => {});
        child.stdout.pipe(stream, { end: false });
        child.stderr.pipe(stream.stderr, { end: false });
        child.on('close', (code) => { stream.exit(code === null ? 255 : code); stream.end(); });
      });
      if (sftp) session.on('sftp', (acceptSftp) => {
        const s = acceptSftp(); const open = new Map(); let n = 0;
        const { STATUS_CODE, flagsToString } = utils.sftp;
        s.on('OPEN', (id, file, flags, attrs) => {
          try {
            const fd = fs.openSync(file, flagsToString(flags) || 'w', 0o666); const h = Buffer.alloc(4); h.writeUInt32BE(++n);
            const up = { file, mode: attrs && attrs.mode !== undefined ? attrs.mode & 0o777 : null, via: 'sftp' };   // fastPut sets the mode after the copy, writeFile with the open
            open.set(n, { fd, file, up }); uploads.push(up); s.handle(id, h);
          } catch { s.status(id, STATUS_CODE.FAILURE); }
        });
        s.on('WRITE', (id, h, offset, data) => { const o = open.get(h.readUInt32BE(0)); try { fs.writeSync(o.fd, data, 0, data.length, offset); s.status(id, STATUS_CODE.OK); } catch { s.status(id, STATUS_CODE.FAILURE); } });
        s.on('FSTAT', (id, h) => { const o = open.get(h.readUInt32BE(0)); try { const st = fs.fstatSync(o.fd); s.attrs(id, { mode: st.mode, size: st.size, uid: 0, gid: 0, atime: 0, mtime: 0 }); } catch { s.status(id, STATUS_CODE.FAILURE); } });
        s.on('FSETSTAT', (id, h, attrs) => { const o = open.get(h.readUInt32BE(0)); if (o && attrs && attrs.mode !== undefined) o.up.mode = attrs.mode & 0o777; s.status(id, STATUS_CODE.OK); });
        s.on('SETSTAT', (id, file, attrs) => { const u = [...uploads].reverse().find((x) => x.file === file); if (u && attrs && attrs.mode !== undefined) u.mode = attrs.mode & 0o777; s.status(id, STATUS_CODE.OK); });
        s.on('CLOSE', (id, h) => { const o = open.get(h.readUInt32BE(0)); if (o) { try { fs.closeSync(o.fd); } catch { /* closed */ } open.delete(h.readUInt32BE(0)); } s.status(id, STATUS_CODE.OK); });
        for (const ev of ['STAT', 'LSTAT']) s.on(ev, (id, file) => { try { const st = fs.statSync(file); s.attrs(id, { mode: st.mode, size: st.size, uid: 0, gid: 0, atime: 0, mtime: 0 }); } catch { s.status(id, STATUS_CODE.NO_SUCH_FILE); } });
      });
    }));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, env, commands, uploads, close: () => new Promise((r) => server.close(r)) })));
}

let host;
const resetState = () => {
  for (const d of [STATE, TMP, `${SANDBOX}/dest`, `${SANDBOX}/opt`]) { fs.rmSync(d, { recursive: true, force: true }); }
  for (const d of [STATE, TMP]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(OS_RELEASE, 'NAME="Rocky Linux"\nID="rocky"\nID_LIKE="rhel centos fedora"\n');
  fs.rmSync(CENTOS_RELEASE, { force: true });
  host.commands.length = 0; host.uploads.length = 0;
  for (const k of Object.keys(host.env)) delete host.env[k];
  ssh.internals.port = host.port; ssh.internals.tmpDir = TMP; ssh.internals.sleep = async () => {}; ssh.internals.loadSsh2 = () => require('ssh2');
  linux.internals.nessusCli = NESSUS_CLI; linux.internals.osRelease = OS_RELEASE; linux.internals.centosRelease = CENTOS_RELEASE;
  linux.internals.serviceWaits = 6; linux.internals.serviceWaitMs = 0;
  process.env.AGENT_SSH_HOSTKEYS_FILE = `${SANDBOX}/hostkeys.json`; fs.rmSync(`${SANDBOX}/hostkeys.json`, { force: true }); ssh.resetHostKeys();
  delete process.env.AGENT_SSH_HOSTKEYS; delete process.env.AGENT_LINUX_TRANSPORT;
  host.env.FAKE_SUDO_PW = PW;
};
const state = (name) => { try { return fs.readFileSync(`${STATE}/${name}`, 'utf8').trim(); } catch { return null; } };
const seeUnit = (unit, text) => fs.writeFileSync(`${STATE}/unit.${unit}`, `${text}\n`);

test.before(async () => { host = await startHost(); });
test.after(async () => { await host.close(); fs.rmSync(SANDBOX, { recursive: true, force: true }); });
test.beforeEach(() => resetState());

const A = () => ({ host: '127.0.0.1', username: USER, password: PW });
const meVars = (mode, extra = {}) => ({ me_mode: mode, me_linux_binary: ME_BIN, me_linux_service: 'dcservice.service', me_linux_files: [LOCAL_BIN, LOCAL_JSON], me_linux_dest_dir: DEST, me_linux_install_args: '-c --silent', ...extra });
const nVars = (mode) => ({ nessus_mode: mode, nessus_linking_key: KEY, nessus_groups: 'Servers', nessus_groups_url: 'Servers' });
/** Nothing the run sent or returned may hold a secret. */
const clean = (r, secrets = [PW]) => {
  const all = JSON.stringify([host.commands, r, host.uploads]);
  for (const s of secrets) assert.equal(all.includes(s), false, `a secret (${s.slice(0, 4)}...) shows up in a command, a result or the log`);
};

// ---- ManageEngine -----------------------------------------------------------------------------------------------------------------

test('ManageEngine verify: the binary and the service are read, nothing is changed', async () => {
  fs.mkdirSync(path.dirname(ME_BIN), { recursive: true }); fs.writeFileSync(ME_BIN, 'agent'); seeUnit('dcservice.service', 'loaded active');
  const r = await linux.me({ ...A(), vars: meVars('verify') });
  assert.equal(r.kind, 'present'); assert.deepEqual(r.detail, { binary: 'found', service: 'running' });
  assert.deepEqual(host.uploads, []);                                   // a verify copies nothing
  assert.equal(state('sudo.used'), null);                               // and needs no root
  clean(r);
});

test('ManageEngine verify: no binary and no service unit is "missing" with the words the page reads', async () => {
  const r = await linux.me({ ...A(), vars: meVars('verify') });
  assert.equal(r.kind, 'missing'); assert.deepEqual(r.detail, { binary: 'notfound', service: 'notfound' });
  seeUnit('dcservice.service', 'loaded inactive');
  fs.mkdirSync(path.dirname(ME_BIN), { recursive: true }); fs.writeFileSync(ME_BIN, 'agent');
  const stopped = await linux.me({ ...A(), vars: meVars('verify') });
  assert.equal(stopped.kind, 'present'); assert.equal(stopped.detail.service, 'stopped');    // meAnsibleService turns this into "the service is stopped"
});

test('ManageEngine install: copies both files into the destination folder, runs the installer there with -c, waits for the service', async () => {
  const slept = []; ssh.internals.sleep = async (ms) => { slept.push(ms); };
  const r = await linux.me({ ...A(), vars: meVars('install') });
  assert.equal(r.kind, 'present', r.msg); assert.deepEqual(r.detail, { binary: 'found', service: 'running' });
  assert.equal(state('installer.args'), '-c --silent'); assert.equal(state('installer.json'), 'present');       // serverinfo.json was next to the installer
  assert.ok(state('installer.cwd').endsWith('/dest/ManageEngineAgent'), `the installer ran in ${state('installer.cwd')}`);
  assert.ok(fs.existsSync(`${DEST}/UEMS_LinuxAgent.bin`) && fs.existsSync(`${DEST}/serverinfo.json`), 'the setup files are in the destination folder');
  assert.ok(slept.length >= 1, 'the service was not running on the first read after the install, so the run waited and read it again');
  const mine = host.uploads.filter((u) => /\.bin$|\.json$/.test(u.file));
  assert.deepEqual(mine.map((u) => [path.basename(u.file), u.mode]), [['UEMS_LinuxAgent.bin', 0o700], ['serverinfo.json', 0o600]]);   // private while they sit in the scratch folder
  assert.deepEqual(fs.readdirSync(TMP), [], 'the scratch folder and the script were removed');
  assert.match(r.log, /uploading UEMS_LinuxAgent\.bin/);
  clean(r);
});

test('ManageEngine install: an asset that already has the agent is left alone', async () => {
  fs.mkdirSync(path.dirname(ME_BIN), { recursive: true }); fs.writeFileSync(ME_BIN, 'agent'); seeUnit('dcservice.service', 'loaded active');
  const r = await linux.me({ ...A(), vars: meVars('install') });
  assert.equal(r.kind, 'present'); assert.deepEqual(host.uploads, []); assert.equal(state('installer.args'), null);
});

test('ManageEngine install: a host still called localhost.localdomain is refused before anything is copied', async () => {
  host.env.FAKE_HOSTNAME = 'localhost.localdomain';
  const r = await linux.me({ ...A(), vars: meVars('install') });
  assert.equal(r.kind, 'failed'); assert.match(r.msg, /localhost\.localdomain/); assert.deepEqual(host.uploads, []); assert.equal(state('installer.args'), null);
});

test('ManageEngine install: the installer\'s own words explain a failure', async () => {
  host.env.FAKE_INSTALLER_EXIT = '3';
  const r = await linux.me({ ...A(), vars: meVars('install') });
  assert.equal(r.kind, 'failed'); assert.match(r.msg, /installer failed on the asset \(exit code 3\)/); assert.match(r.msg, /tar: command not found/);
  assert.ok(r.msg.length <= 300);
  assert.deepEqual(fs.readdirSync(TMP), [], 'a failed install leaves no scratch folder behind');
});

test('ManageEngine install: the arguments saved in Install settings are passed, each as one safe word', async () => {
  const r = await linux.me({ ...A(), vars: meVars('install', { me_linux_install_args: '-c -s --dir=/opt/me' }) });
  assert.equal(r.kind, 'present'); assert.equal(state('installer.args'), '-c -s --dir=/opt/me');
});

test('a root login runs the script directly: no sudo, and no password is sent', async () => {
  host.env.FAKE_UID = '0'; host.env.FAKE_SUDO_PW = 'not-the-password';
  const r = await linux.me({ ...A(), vars: meVars('install') });
  assert.equal(r.kind, 'present', r.msg); assert.equal(state('sudo.used'), null);
});

test('sudo refusing the saved password is a login failure, and says so', async () => {
  host.env.FAKE_SUDO_PW = 'a-different-password';
  const r = await linux.me({ ...A(), vars: meVars('install') });
  assert.equal(r.kind, 'login_failed'); assert.match(r.msg, /sudo on the asset did not accept the saved password/); assert.equal(state('installer.args'), null);
  assert.deepEqual(fs.readdirSync(TMP), []);
});

test('a login that is not allowed to use sudo is told so, not blamed on the password', async () => {
  host.env.FAKE_SUDO_MODE = 'nosudoers';
  const r = await linux.me({ ...A(), vars: meVars('install') });
  assert.equal(r.kind, 'failed'); assert.match(r.msg, /not allowed to use sudo/);
});

// ---- Nessus -----------------------------------------------------------------------------------------------------------------------

test('Nessus verify: the binary gives the version; a service unit alone also counts; neither is "missing"', async () => {
  let r = await linux.nessus({ ...A(), vars: nVars('verify') });
  assert.equal(r.kind, 'missing'); assert.equal(r.version, null);
  fs.mkdirSync(path.dirname(NESSUS_CLI), { recursive: true }); fs.writeFileSync(NESSUS_CLI, '#!/bin/sh\necho "nessuscli (Nessus Agent) 10.6.2 [build 9]"\n', { mode: 0o755 });
  r = await linux.nessus({ ...A(), vars: nVars('verify') });
  assert.equal(r.kind, 'present'); assert.equal(r.version, '10.6.2');
  fs.rmSync(path.dirname(NESSUS_CLI), { recursive: true }); seeUnit('nessusagent.service', 'loaded active');     // a folder this login cannot read, the unit is still known
  r = await linux.nessus({ ...A(), vars: nVars('verify') });
  assert.equal(r.kind, 'present'); assert.equal(r.version, null);
});

test('Nessus install: Tenable\'s command runs as root, the linking key goes in a 0600 file and never on a command line', async () => {
  const r = await linux.nessus({ ...A(), vars: nVars('install'), secrets: [KEY] });
  assert.equal(r.kind, 'present', r.msg); assert.equal(r.version, '10.4.1');
  assert.equal(state('curl.count'), '1');
  const call = state('curl.log'); assert.match(call, /-K \S+key\.cfg/); assert.match(call, /sensor\.cloud\.tenable\.com\/install\/agent\?name=\S+&groups=Servers/);
  assert.equal(state('curl.key'), `header = "X-Key: ${KEY}"`);                 // curl received the key from the file
  const keyFile = host.uploads.find((u) => /key\.cfg$/.test(u.file)); assert.equal(keyFile.mode, 0o600);
  assert.ok(state('sudo.used'), 'the install ran through sudo for a login that is not root');
  assert.deepEqual(fs.readdirSync(TMP), [], 'the key file, its folder and the script were removed');
  clean(r, [PW, KEY]);
});

test('Nessus install: curl\'s certificate error refreshes the CA bundle and runs Tenable\'s command once more', async () => {
  host.env.FAKE_CURL_MODE = 'ssl';
  const r = await linux.nessus({ ...A(), vars: nVars('install'), secrets: [KEY] });
  assert.equal(r.kind, 'present', r.msg); assert.equal(state('curl.count'), '2');
  assert.match(state('pkg.log'), /dnf reinstall -y ca-certificates/); assert.match(state('pkg.log'), /update-ca-trust extract/);
  assert.match(r.log, /ca-certificates package on the asset was refreshed/);
  clean(r, [PW, KEY]);
});

test('Nessus install: a failing command says why, with the end of its output', async () => {
  host.env.FAKE_CURL_MODE = 'fail';
  const r = await linux.nessus({ ...A(), vars: nVars('install'), secrets: [KEY] });
  assert.equal(r.kind, 'failed'); assert.match(r.msg, /Tenable's install command failed \(exit code [1-9]\d*\)/); assert.match(r.msg, /403 Forbidden/); assert.equal(state('curl.count'), '1');   // not a certificate error: no retry
  assert.ok(r.msg.length <= 300); assert.deepEqual(fs.readdirSync(TMP), []);
  clean(r, [PW, KEY]);
});

test('Nessus install: CentOS is refused before anything is downloaded; Rocky, whose os-release also says "centos" in ID_LIKE, is not', async () => {
  fs.writeFileSync(OS_RELEASE, 'NAME="CentOS Linux"\nID="centos"\nID_LIKE="rhel fedora"\n');
  let r = await linux.nessus({ ...A(), vars: nVars('install'), secrets: [KEY] });
  assert.equal(r.kind, 'failed'); assert.match(r.msg, /does not support CentOS/); assert.deepEqual(host.uploads, []); assert.equal(state('curl.count'), null);
  fs.rmSync(OS_RELEASE); fs.writeFileSync(CENTOS_RELEASE, 'CentOS release 6.10 (Final)\n');                       // no os-release at all: the release file tells
  r = await linux.nessus({ ...A(), vars: nVars('install'), secrets: [KEY] });
  assert.equal(r.kind, 'failed'); assert.match(r.msg, /does not support CentOS/);
  fs.writeFileSync(OS_RELEASE, 'NAME="Rocky Linux"\nID="rocky"\nID_LIKE="rhel centos fedora"\n');
  r = await linux.nessus({ ...A(), vars: nVars('install'), secrets: [KEY] });
  assert.equal(r.kind, 'present', r.msg);
});

test('Nessus install: an asset that already has the agent is left alone', async () => {
  seeUnit('nessusagent.service', 'loaded active');
  const r = await linux.nessus({ ...A(), vars: nVars('install'), secrets: [KEY] });
  assert.equal(r.kind, 'present'); assert.deepEqual(host.uploads, []); assert.equal(state('curl.count'), null);
});

test('Nessus install: odd characters in the groups cannot reach the script', async () => {
  const r = await linux.nessus({ ...A(), vars: { ...nVars('install'), nessus_groups_url: 'x"; reboot; "' }, secrets: [KEY] });
  assert.equal(r.kind, 'failed'); assert.match(r.msg, /unsupported characters/); assert.equal(state('curl.count'), null);
});

// ---- the connection ---------------------------------------------------------------------------------------------------------------

test('a refused login is "login_failed"; nothing listening is "unreachable"; both say what to look at', async () => {
  let r = await linux.me({ host: '127.0.0.1', username: USER, password: 'wrong', vars: meVars('verify') });
  assert.equal(r.kind, 'login_failed');
  ssh.internals.port = 1;                                                // nothing listens there
  r = await linux.me({ ...A(), vars: meVars('verify') });
  assert.equal(r.kind, 'unreachable'); assert.match(r.msg, /127\.0\.0\.1:1/);
  r = await linux.nessus({ host: 'bad host!', username: USER, password: PW, vars: nVars('verify') });
  assert.equal(r.kind, 'failed'); assert.match(r.msg, /unsupported characters/);
  r = await linux.nessus({ host: '127.0.0.1', username: '-oProxyCommand=x', password: PW, vars: nVars('verify') });
  assert.equal(r.kind, 'failed'); assert.match(r.msg, /cannot be used for an SSH login/);
});

test('without the ssh2 package the page is told to run npm ci, not left with a stack trace', async () => {
  ssh.internals.loadSsh2 = () => { throw new Error("Cannot find module 'ssh2'"); };
  const r = await linux.me({ ...A(), vars: meVars('verify') });
  assert.equal(r.kind, 'failed'); assert.match(r.msg, /npm ci/); assert.match(r.msg, /AGENT_LINUX_TRANSPORT=ansible/);
});

test('a host that shows another key than the one it showed first is refused', async () => {
  let r = await linux.me({ ...A(), vars: meVars('verify') });
  assert.equal(r.kind, 'missing');
  const keys = JSON.parse(fs.readFileSync(`${SANDBOX}/hostkeys.json`, 'utf8')); assert.equal(Object.keys(keys).length, 1);   // the first key was remembered
  const other = await startHost();                                       // same address, another key: what a rebuilt (or impersonated) host looks like
  try {
    ssh.internals.port = other.port;
    r = await linux.me({ ...A(), vars: meVars('verify') });
    assert.equal(r.kind, 'failed'); assert.match(r.msg, /host key of 127\.0\.0\.1 is not the one this server saw before/); assert.match(r.msg, /hostkeys\.json/);
    process.env.AGENT_SSH_HOSTKEYS = 'off';                              // the switch for an estate that rebuilds hosts all the time
    r = await linux.me({ ...A(), vars: meVars('verify') });
    assert.equal(r.kind, 'missing');
  } finally { await other.close(); }
});

test('a host with SFTP switched off still gets the files, through cat over a normal command', async () => {
  const bare = await startHost({ sftp: false });
  try {
    ssh.internals.port = bare.port; bare.env.FAKE_SUDO_PW = PW;
    const r = await linux.me({ ...A(), vars: meVars('install') });
    assert.equal(r.kind, 'present', r.msg); assert.equal(state('installer.json'), 'present');
    assert.ok(bare.commands.some((c) => /cat > /.test(c)), 'the upload went through cat');
    assert.equal(bare.uploads.length, 0);
  } finally { await bare.close(); }
});

// ---- the services -----------------------------------------------------------------------------------------------------------------

test('a Linux asset goes over SSH and never reaches ansible-playbook; AGENT_LINUX_TRANSPORT=ansible sends it back to the play', async () => {
  const real = { probe: wt.internals.probe, runPlaybook: wt.internals.runPlaybook };
  let played = 0;
  wt.internals.runPlaybook = async () => { played += 1; return { kind: 'present', version: null, detail: { binary: 'found', service: 'running' }, log: '' }; };
  const cfg = { locations: {}, linux_dest_dir: '/tmp/ManageEngineAgent', windows_dest_dir: 'C:\\Temp\\ManageEngineAgent' };
  try {
    const t = { host: '127.0.0.1', os: 'linux', username: USER, location: 'Burlington' };
    const viaSsh = await me.runAsset(t, PW, cfg, 'verify');
    assert.equal(played, 0, 'the default path never starts Ansible');
    assert.equal(viaSsh.kind, 'missing'); assert.deepEqual(viaSsh.detail.binary, { path: '/usr/local/manageengine/uems_agent/bin/dcservice', found: false });   // meAnsibleService maps the detail as before
    const n = await nessusSvc.runAsset({ host: '127.0.0.1', os: 'linux', username: USER, password: PW }, { linking_key: KEY }, 'verify');
    assert.equal(played, 0); assert.equal(n.kind, 'missing');
    process.env.AGENT_LINUX_TRANSPORT = 'ansible';
    const viaAnsible = await me.runAsset(t, PW, cfg, 'verify');
    assert.equal(played, 1); assert.equal(viaAnsible.kind, 'present');
    await nessusSvc.runAsset({ host: '127.0.0.1', os: 'linux', username: USER, password: PW }, { linking_key: KEY }, 'verify');
    assert.equal(played, 2);
  } finally { Object.assign(wt.internals, real); }
});

test('a Windows asset is untouched: it still goes through the Windows transport', async () => {
  const real = { probe: wt.internals.probe, runPlaybook: wt.internals.runPlaybook };
  let args = null;
  wt.internals.probe = async () => true;
  wt.internals.runPlaybook = async (a) => { args = a; return { kind: 'present', version: null, detail: { binary: 'found', binidx: '0', service: 'running', svcidx: '0' }, log: '' }; };
  try {
    const r = await me.runAsset({ host: '10.0.0.9', os: 'windows', username: 'administrator', location: 'Burlington' }, 'pw', { locations: {} }, 'verify');
    assert.equal(r.kind, 'present'); assert.ok(args && args.asset.os === 'windows');
  } finally { Object.assign(wt.internals, real); }
});
