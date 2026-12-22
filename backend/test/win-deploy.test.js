// backend/scripts/win_deploy.py, the helper the ME / Nessus playbooks call once per step when a Windows asset has no OpenSSH
// Server. Two ways in:
//   * against a REAL SMB server (impacket's own SimpleSMBServer, on the loopback address with a share named C$), so mkdir /
//     upload / stat are checked end to end, bytes included, and a second server with SMB2 turned off proves SMB1 is refused;
//   * in Python, with the helper imported and the SMB connection faked, so the parts a loopback share cannot reach - the batch
//     file exec writes, the clean-up report, the upload's read-back check, the service lookup by DISPLAY name - are driven for
//     real. Everything the fakes stand in for is the network, never the helper's own code.
//
// What still cannot be checked anywhere here: running an installer elevated through the SCM. impacket's server has no
// \pipe\svcctl, and there is no Windows host on this machine.
//
// The whole file is skipped, with a reason, when Python or impacket is missing: the suite still passes on a machine without them.
//   npm run test:win-deploy
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const SCRIPT = path.resolve(__dirname, '../scripts/win_deploy.py');
const SCRIPTS_DIR = path.dirname(SCRIPT);
const PASSWORD = 'pw-secret-never-printed';

// impacket's smbserver module has no command line of its own, so the test server is this program, run by the same Python.
const SERVER = `
import sys
from impacket.smbserver import SimpleSMBServer
port, root, smb2 = int(sys.argv[1]), sys.argv[2], sys.argv[3] == 'yes'
server = SimpleSMBServer(listenAddress='127.0.0.1', listenPort=port)
server.addShare('C$', root, 'admin share stand-in for the tests')
server.setSMB2Support(smb2)
server.start()
`;

// The helper, imported and driven with the network faked. String.raw so the Windows paths below reach Python as written.
// Each case prints one JSON object; the Node side asserts on it. CLEANUP_RETRY_SECONDS is zeroed so the retry tests are quick.
const HARNESS = String.raw`
import contextlib, io, json, os, sys, tempfile
sys.path.insert(0, sys.argv[1])
import win_deploy as W
from impacket.smbconnection import SessionError
from impacket.dcerpc.v5 import scmr

W.CLEANUP_RETRY_SECONDS = 0
NOT_FOUND, DENIED = 0xC000000F, 0xC0000022

class Entry:
    def __init__(self, name, size, isdir=False): self._n, self._s, self._d = name, size, isdir
    def get_longname(self): return self._n
    def get_filesize(self): return self._s
    def is_directory(self): return self._d

class FakeConn:
    """An SMB share in memory. Only the wire is faked: every byte still goes through the helper's own code."""
    def __init__(self, fail=(), short_write=False, put_ok_times=None):
        self.files, self.fail, self.short_write = {}, set(fail), short_write
        self.put_ok_times, self.puts, self.calls = put_ok_times, [], []
    def _drain(self, cb):
        out = b''
        while True:
            c = cb(65535)
            if not c: break
            out += c
        return out
    def putFile(self, share, rel, cb):
        self.calls.append(('putFile', rel))
        data = self._drain(cb)
        self.puts.append([rel, data.decode('utf-8', 'replace')])
        if 'putFile' in self.fail or (self.put_ok_times is not None and len(self.puts) > self.put_ok_times):
            raise SessionError(DENIED)
        self.files[rel] = data[:-1] if self.short_write and len(data) > 1 else data
    def listPath(self, share, rel):
        self.calls.append(('listPath', rel))
        if rel in self.files: return [Entry(rel.rstrip('\\').split('\\')[-1], len(self.files[rel]))]
        raise SessionError(NOT_FOUND)
    def deleteFile(self, share, rel):
        self.calls.append(('deleteFile', rel))
        if 'deleteFile' in self.fail: raise SessionError(DENIED)
        if rel not in self.files: raise SessionError(NOT_FOUND)
        del self.files[rel]
    def getFile(self, share, rel, cb):
        if rel not in self.files: raise SessionError(NOT_FOUND)
        cb(self.files[rel])
    def close(self): pass

def caught(fn):
    try: return {'result': fn()}
    except W.Handled as e: return {'handled': str(e), 'extra': e.extra}
    except Exception as e: return {'raised': type(e).__name__, 'text': str(e)}

def no_scm(*a, **k):
    raise RuntimeError('no SCM on this stand-in')

case, out = sys.argv[2], {}

if case == 'upload':
    tmp = tempfile.mkdtemp()
    src = os.path.join(tmp, 'Burlington_Agent.exe')
    with open(src, 'wb') as fh: fh.write(b'MZ' + b'A' * 500)
    out['good'] = caught(lambda: W.do_upload(FakeConn(), 'C:\\Temp\\Agent', src))
    out['short'] = caught(lambda: W.do_upload(FakeConn(short_write=True), 'C:\\Temp\\Agent', src))
    out['missing'] = caught(lambda: W.do_upload(FakeConn(), 'C:\\Temp\\Agent', os.path.join(tmp, 'never-uploaded.exe')))
    out['local_size'] = os.path.getsize(src)

elif case == 'login':
    def seen(argv):
        a = W.parse_args(argv)
        return {'user': a.user, 'domain': a.domain}
    out['backslash'] = seen(['--host=h', '--user=CORP\\administrator', 'stat', '--path=C:\\x'])
    out['at'] = seen(['--host=h', '--user=admin@corp.local', 'stat', '--path=C:\\x'])
    out['explicit'] = seen(['--host=h', '--user=CORP\\administrator', '--domain=OTHER', 'stat', '--path=C:\\x'])
    out['plain'] = seen(['--host=h', '--user=administrator', 'stat', '--path=C:\\x'])

elif case == 'batch':
    conn = FakeConn()
    W.open_scm = no_scm
    out['run'] = caught(lambda: W.do_exec(conn, 'host', 445, 'setup.exe /silent', 'C:\\Temp\\Agent', 5))
    out['puts'] = conn.puts
    out['left'] = sorted(conn.files)

elif case == 'batch_put_fails':
    conn = FakeConn(fail=('putFile',))
    W.open_scm = no_scm
    out['run'] = caught(lambda: W.do_exec(conn, 'host', 445, 'setup.exe /silent', None, 5))
    out['deleted'] = [c[1] for c in conn.calls if c[0] == 'deleteFile']

elif case == 'exec_success':
    # run_exec stands in for the half that needs a real SCM, so what is driven here is do_exec's own reporting.
    def ran(conn_, host, port, cmd, chdir, wait, state):
        conn_.files[state['bat_rel']] = b'@echo off'
        state['batch_attempted'], state['batch_size'] = True, 9
        return {'ok': True, 'rc': 0, 'output': 'installed', 'truncated': False}
    W.run_exec = ran
    out['tidy'] = caught(lambda: W.do_exec(FakeConn(), 'the-host', 445, 'setup.exe', None, 5))
    out['left_behind'] = caught(lambda: W.do_exec(FakeConn(fail=('deleteFile',)), 'the-host', 445, 'setup.exe', None, 5))

elif case == 'service_left':
    # The temporary service is the worst thing to leave on a customer's server, so its removal answers for itself too.
    class DceStub:
        def disconnect(self): pass
    def made_a_service(conn_, host, port, cmd, chdir, wait, state):
        state['dce'], state['scm'], state['service'] = DceStub(), 'scm-handle', 'service-handle'
        return {'ok': True, 'rc': 0, 'output': '', 'truncated': False}
    W.run_exec = made_a_service
    W.scmr.hRCloseServiceHandle = lambda dce, handle: None
    def refuse(dce, svc): raise scmr.DCERPCSessionError(error_code=5)
    W.scmr.hRDeleteService = refuse
    out['run'] = caught(lambda: W.do_exec(FakeConn(), 'the-host', 445, 'setup.exe', None, 5))

elif case == 'cleanup_left':
    conn = FakeConn(fail=('deleteFile',))
    W.open_scm = no_scm
    out['delete_fails'] = caught(lambda: W.do_exec(conn, 'the-host', 445, 'setup.exe /silent', None, 5))
    conn2 = FakeConn(fail=('deleteFile',), put_ok_times=1)
    out['blank_fails_too'] = caught(lambda: W.do_exec(conn2, 'the-host', 445, 'setup.exe /silent', None, 5))

elif case == 'service_display_name':
    class FakeDce:
        def __init__(self): self.seen = []
        def request(self, req):
            n = type(req).__name__
            self.seen.append(n)
            if n == 'ROpenServiceW': raise scmr.DCERPCSessionError(error_code=W.ERROR_SERVICE_DOES_NOT_EXIST)
            if n == 'REnumServicesStatusW': raise RuntimeError('REACHED_ENUM_REQUEST')
            raise RuntimeError('unexpected request ' + n)
        def disconnect(self): pass
    fake = FakeDce()
    W.open_scm = lambda *a, **k: (fake, b'\x00' * 20)
    out['run'] = caught(lambda: W.do_service(None, 'host', 445, 'ManageEngine UEMS - Agent'))
    out['requests'] = fake.seen

elif case == 'service_removal_retried':
    tries = {'n': 0}
    def refuse(dce, svc):
        tries['n'] += 1
        raise scmr.DCERPCSessionError(error_code=5)
    W.scmr.hRDeleteService = refuse
    out['gone'] = W.remove_service(object(), 'handle')
    out['attempts'] = tries['n']
    out['configured'] = W.CLEANUP_ATTEMPTS

elif case == 'emit':
    scrub = W.make_scrubber('pw-secret', 'nessuscli --key=LINKKEY123')
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        W.emit({'ok': False, 'error': 'logon failed for pw-secret', 'output': 'ran nessuscli --key=LINKKEY123',
                'cleanup': 'pw-secret is still there', 'name': 'pw-secret', 'state': 'running', 'rc': 0}, scrub)
    out['emitted'] = json.loads(buf.getvalue())

elif case == 'cmd_file':
    d = tempfile.mkdtemp()
    pw = os.path.join(d, 'win_password')
    with open(pw, 'w') as fh: fh.write('pw-secret')
    secret = '"C:\\Program Files\\Tenable\\Nessus Agent\\nessuscli.exe" agent link --key=TOPSECRETLINKKEY'
    cf = os.path.join(d, 'agent_cmd')
    with open(cf, 'w') as fh: fh.write(secret)
    conn = FakeConn()
    W.connect = lambda args, password: conn
    # An installer that echoes its own arguments is how a linking key gets into a message; this stands in for one.
    W.open_scm = lambda *a, **k: (_ for _ in ()).throw(RuntimeError('SCM refused: ' + secret))
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        W.main(['--host=h', '--user=u', '--password-file=' + pw, 'exec', '--cmd-file=' + cf, '--timeout=5'])
    out['printed'] = buf.getvalue()
    out['emitted'] = json.loads(buf.getvalue())
    out['batch'] = conn.puts[0][1] if conn.puts else None
    out['secret'] = secret

elif case == 'scrub_key':
    # The KEY inside a command line is scrubbed on its own: an installer echoes it alone, not the whole command.
    msi = '"C:\\invt\\NessusAgent.msi" /qn NESSUS_KEY=TENABLE-LINKING-KEY-abc123'
    scrub = W.make_scrubber('pw-secret', msi)
    scrub2 = W.make_scrubber('pw-secret', 'nessuscli.exe agent link --key=OTHERLINKKEY9876 --host=h')
    out['msi_echo'] = scrub('MSI (s) (3C:24) Property(S): NESSUS_KEY = TENABLE-LINKING-KEY-abc123')
    out['bare_echo'] = scrub('nessuscli: failed to link with key TENABLE-LINKING-KEY-abc123')
    out['whole'] = scrub('ran ' + msi + ' ok')
    out['link_echo'] = scrub2('failed to link with key OTHERLINKKEY9876 on h')
    out['harmless'] = scrub('the key was not found, password hint: none')

elif case == 'service_two_names':
    class TwoDce:
        def disconnect(self): pass
    W.open_scm = lambda *a, **k: (TwoDce(), b'\x00' * 20)
    def not_exact(*a, **k): raise scmr.DCERPCSessionError(error_code=W.ERROR_SERVICE_DOES_NOT_EXIST)
    W.scmr.hROpenServiceW = not_exact
    W.scmr.hRCloseServiceHandle = lambda *a, **k: None
    records = [
        {'lpDisplayName': 'Some Other Service\x00', 'lpServiceName': 'other\x00', 'ServiceStatus': {'dwCurrentState': scmr.SERVICE_RUNNING}},
        {'lpDisplayName': 'ManageEngine Unified Endpoint Security - Agent\x00', 'lpServiceName': 'UEMSDeviceControl\x00', 'ServiceStatus': {'dwCurrentState': scmr.SERVICE_START_PENDING}},
    ]
    W.scmr.hREnumServicesStatusW = lambda dce, scm: records
    names = ['ManageEngine UEMS - Agent', 'ManageEngine Unified Endpoint Security - Agent']
    out['second'] = caught(lambda: W.do_service(None, 'h', 445, names))
    out['single'] = caught(lambda: W.do_service(None, 'h', 445, 'Some Other Service'))
    out['none'] = caught(lambda: W.do_service(None, 'h', 445, ['nope', 'nada']))
    out['first_wins'] = caught(lambda: W.do_service(None, 'h', 445, ['Some Other Service', names[1]]))

elif case == 'scm_errors':
    class Boom:
        def __init__(self, *a, **k): raise SessionError(NOT_FOUND)
    real_transport = W.transport.SMBTransport
    W.transport.SMBTransport = Boom
    out['pipe'] = caught(lambda: W.open_scm(None, 'the-host', 445))
    W.transport.SMBTransport = real_transport
    class ScmDce:
        def disconnect(self): pass
    W.open_scm = lambda *a, **k: (ScmDce(), b'\x00' * 20)
    W.scmr.hRCloseServiceHandle = lambda *a, **k: None
    def denied(*a, **k): raise scmr.DCERPCSessionError(error_code=5)
    W.scmr.hROpenServiceW = denied
    out['denied'] = caught(lambda: W.do_service(None, 'the-host', 445, 'x'))
    def other(*a, **k): raise scmr.DCERPCSessionError(error_code=1722)
    W.scmr.hROpenServiceW = other
    out['other'] = caught(lambda: W.do_service(None, 'the-host', 445, 'x'))

elif case == 'share_named':
    out['d'] = W.session_error_sentence(SessionError(0xC00000CC), 'the-host', 'D$')
    out['default'] = W.session_error_sentence(SessionError(0xC00000CC), 'the-host')
    class NoShare(FakeConn):
        def listPath(self, share, rel): raise SessionError(0xC00000CC)
    W.connect = lambda args, password: NoShare()
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        W.main(['--host=h', '--user=u', 'stat', '--path=D:\\Agents\\x.exe'])
    out['stat_d'] = json.loads(buf.getvalue())
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        W.main(['--host=h', '--user=u', 'stat', '--path=C:\\Agents\\x.exe'])
    out['stat_c'] = json.loads(buf.getvalue())

elif case == 'non_ascii':
    conn = FakeConn()
    W.open_scm = no_scm
    out['run'] = caught(lambda: W.do_exec(conn, 'host', 445, 'setup.exe /silent', 'C:\\Temp\\Ag\u00e9nts', 5))
    out['puts'] = conn.puts

elif case == 'out_read_fails':
    # The command finished and its exit code is known; only reading what it printed fails.
    class Conn(FakeConn):
        def putFile(self, share, rel, cb):
            FakeConn.putFile(self, share, rel, cb)
            if rel.endswith('.bat'):
                base = rel[:-4]
                self.files[base + '.rc'] = b'0 \r\n'
                self.files[base + '.out'] = b'installed'
        def getFile(self, share, rel, cb):
            if rel.endswith('.out'): raise SessionError(DENIED)
            FakeConn.getFile(self, share, rel, cb)
    class StubDce:
        def disconnect(self): pass
    W.open_scm = lambda *a, **k: (StubDce(), 'scm-handle')
    W.scmr.hRCreateServiceW = lambda *a, **k: {'lpServiceHandle': 'svc-handle'}
    W.scmr.hRStartServiceW = lambda *a, **k: None
    W.scmr.hRDeleteService = lambda *a, **k: None
    W.scmr.hRCloseServiceHandle = lambda *a, **k: None
    out['run'] = caught(lambda: W.do_exec(Conn(), 'the-host', 445, 'setup.exe /silent', None, 5))

elif case == 'unexpected':
    class Odd(FakeConn):
        def putFile(self, share, rel, cb): raise RuntimeError('simulated putFile failure half way')
    W.open_scm = no_scm
    out['run'] = caught(lambda: W.do_exec(Odd(), 'the-host', 445, 'setup.exe', None, 5))

elif case == 'defang':
    scrub = W.make_scrubber('pw-secret')
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        W.emit({'ok': True, 'rc': 0, 'state': 'running',
                'output': "x {{ lookup('pipe','id') }} y {%if 1%}z{%endif%} {#note#} C:\\{1A2B-3C4D}\\setup.exe {{{triple",
                'name': 'svc {{ evil }}', 'path': 'C:\\{{x}}\\f', 'error': 'bad {{ pw-secret }}'}, scrub)
    out['emitted'] = json.loads(buf.getvalue())

elif case == 'out_blanked':
    token = 'invtdeadbeef'
    def state_for():
        return {'dce': None, 'scm': None, 'service': None, 'token': token, 'batch_attempted': True, 'batch_size': 9,
                'bat_rel': 'Windows\\Temp\\' + token + '.bat', 'out_rel': 'Windows\\Temp\\' + token + '.out',
                'rc_rel': 'Windows\\Temp\\' + token + '.rc', 'bat_win': 'C:\\Windows\\Temp\\' + token + '.bat',
                'out_win': 'C:\\Windows\\Temp\\' + token + '.out', 'rc_win': 'C:\\Windows\\Temp\\' + token + '.rc'}
    echoed = b'linked with key TENABLE-KEY-abc123'
    st = state_for()
    conn = FakeConn(fail=('deleteFile',))
    conn.files[st['bat_rel']], conn.files[st['out_rel']], conn.files[st['rc_rel']] = b'@echo off', echoed, b'0 \r\n'
    out['blanked_report'] = W.exec_cleanup(conn, 'the-host', st)
    out['out_after'] = conn.files[st['out_rel']].decode()
    out['out_len'] = len(echoed)
    st2 = state_for()
    conn2 = FakeConn(fail=('deleteFile',), put_ok_times=1)
    conn2.files[st2['bat_rel']], conn2.files[st2['out_rel']], conn2.files[st2['rc_rel']] = b'@echo off', echoed, b'0 \r\n'
    out['unblanked_report'] = W.exec_cleanup(conn2, 'the-host', st2)
    out['unblanked_out'] = conn2.files[st2['out_rel']].decode()
    st3 = state_for()
    conn3 = FakeConn()
    conn3.files[st3['bat_rel']], conn3.files[st3['out_rel']], conn3.files[st3['rc_rel']] = b'@echo off', echoed, b'0 \r\n'
    out['clean_report'] = W.exec_cleanup(conn3, 'the-host', st3)
    out['clean_left'] = sorted(conn3.files)

else:
    raise SystemExit('unknown case ' + case)

print(json.dumps(out, default=str))
`;

/** The first Python that can import impacket, or null with the reason why there is none. */
function findPython() {
  const tried = [process.env.AGENT_PYTHON, process.env.HYPERV_PYTHON, 'C:/Python314/python.exe', 'python3', 'python'].filter(Boolean);
  for (const py of tried) {
    const r = spawnSync(py, ['-c', 'import impacket'], { encoding: 'utf8' });
    if (!r.error && r.status === 0) return { py };
  }
  return { why: `no Python with impacket was found (tried ${tried.join(', ')}); run "pip install -r backend/scripts/requirements.txt"` };
}
const { py: PYTHON, why: NO_PYTHON } = findPython();
if (NO_PYTHON) console.log(`# win_deploy.py is not exercised: ${NO_PYTHON}`);

/** A TCP port nothing is listening on: bound by the operating system, read back, then released. */
const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.once('error', reject);
  srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
});

const waitFor = (port, ms) => new Promise((resolve, reject) => {
  const deadline = Date.now() + ms;
  const tryOnce = () => {
    const s = net.connect({ host: '127.0.0.1', port });
    s.once('connect', () => { s.destroy(); resolve(); });
    s.once('error', () => { s.destroy(); if (Date.now() > deadline) reject(new Error(`the test SMB server never came up on port ${port}`)); else setTimeout(tryOnce, 250); });
  };
  tryOnce();
});

/** Run one case of the harness above and give back the object it printed. */
function harness(caseName) {
  const r = spawnSync(PYTHON, ['-c', HARNESS, SCRIPTS_DIR, caseName], { encoding: 'utf8', timeout: 120000 });
  assert.equal(r.error, undefined, `${PYTHON} could not be started: ${r.error}`);
  assert.equal(r.status, 0, `the harness failed (${caseName}):\n${r.stderr}`);
  const lines = r.stdout.split(/\r?\n/).filter((l) => l.trim());
  return JSON.parse(lines[lines.length - 1]);
}

describe('win_deploy.py over a real SMB server', { skip: NO_PYTHON }, () => {
  let root, secrets, port, smb1Port, deadPort, server, smb1Server, serverLog = '';

  /** Run the helper. The password goes in the environment, or in a 0600 file the way the playbook sends it. */
  function deploy(args, { host = '127.0.0.1', smbPort = port, timeout = 20, password = PASSWORD, passwordFile = null } = {}) {
    const argv = [SCRIPT, `--host=${host}`, `--port=${smbPort}`, '--user=administrator', `--timeout=${timeout}`,
      ...(passwordFile ? [`--password-file=${passwordFile}`] : []), ...args];
    const r = spawnSync(PYTHON, argv, { encoding: 'utf8', timeout: 120000, env: { ...process.env, WIN_DEPLOY_PASSWORD: password } });
    assert.equal(r.error, undefined, `${PYTHON} could not be started: ${r.error}`);
    // The one rule that holds for every run, whatever it did: the password must not be anywhere in the output.
    assert.equal(`${r.stdout}${r.stderr}`.includes(password), false, 'the password must never be printed');
    return r;
  }
  /** Assert the run printed exactly one JSON object and nothing else, exited 0, and return the object. */
  function one(r) {
    assert.equal(r.status, 0, `exit code must be 0 for a handled failure; stderr: ${r.stderr}`);
    const lines = r.stdout.split(/\r?\n/).filter((l) => l.trim());
    assert.equal(lines.length, 1, `exactly one line of stdout, got: ${JSON.stringify(r.stdout)}`);
    assert.equal(r.stderr.trim(), '', `nothing may go to stderr: ${r.stderr}`);
    return JSON.parse(lines[0]);
  }
  const onDisk = (...parts) => path.join(root, ...parts);
  /** A 0600 file holding a secret, the way ansibleRunner and the Nessus play write one. */
  const secretFile = (name, text) => { const p = path.join(secrets, name); fs.writeFileSync(p, text, { mode: 0o600 }); return p; };

  before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'win-deploy-'));
    secrets = fs.mkdtempSync(path.join(os.tmpdir(), 'win-deploy-run-'));
    fs.mkdirSync(path.join(root, 'Windows', 'Temp'), { recursive: true });   // exec writes its batch file here, as it would on a real host
    port = await freePort();
    smb1Port = await freePort();
    const start = (p, smb2) => {
      const s = spawn(PYTHON, ['-c', SERVER, String(p), root, smb2], { stdio: ['ignore', 'pipe', 'pipe'] });
      s.stdout.on('data', (d) => { serverLog += d; });
      s.stderr.on('data', (d) => { serverLog += d; });
      s.on('error', (e) => { serverLog += `spawn failed: ${e.message}`; });
      return s;
    };
    server = start(port, 'yes');
    smb1Server = start(smb1Port, 'no');
    try { await waitFor(port, 30000); await waitFor(smb1Port, 30000); } catch (e) { throw new Error(`${e.message}\n${serverLog}`); }
    deadPort = await freePort();   // asked for once both test servers hold their own ports, so none of the three can be the same
  });

  after(() => {
    if (server) server.kill();
    if (smb1Server) smb1Server.kill();
    for (const d of [root, secrets]) if (d) fs.rmSync(d, { recursive: true, force: true });
  });

  test('mkdir creates every missing level, and says so only the first time', () => {
    const first = one(deploy(['mkdir', '--dir=C:\\Temp\\Agent\\Deep']));
    assert.deepEqual(first, { ok: true, path: 'C:\\Temp\\Agent\\Deep', created: true });
    assert.equal(fs.statSync(onDisk('Temp', 'Agent', 'Deep')).isDirectory(), true);

    const again = one(deploy(['mkdir', '--dir=C:\\Temp\\Agent\\Deep']));
    assert.deepEqual(again, { ok: true, path: 'C:\\Temp\\Agent\\Deep', created: false }, 'a folder that is already there is not an error');
  });

  test('mkdir handles the real ManageEngine path, spaces and brackets and all', () => {
    const dir = 'C:\\Program Files (x86)\\ManageEngine\\UEMS_Agent\\bin';
    assert.equal(one(deploy(['mkdir', `--dir=${dir}`])).created, true);
    assert.equal(fs.statSync(onDisk('Program Files (x86)', 'ManageEngine', 'UEMS_Agent', 'bin')).isDirectory(), true);
  });

  test('upload really writes the bytes and reports their number', () => {
    const src = path.join(root, 'Burlington_Agent.exe');
    const bytes = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(5000, 0x41), Buffer.from('\r\n\x00end')]);
    fs.writeFileSync(src, bytes);

    const r = one(deploy(['upload', '--dir=C:\\Temp\\Agent', `--src=${src}`]));
    assert.equal(r.ok, true);
    assert.equal(r.dest, 'C:\\Temp\\Agent\\Burlington_Agent.exe');
    assert.equal(r.size, bytes.length);
    assert.deepEqual(fs.readFileSync(onDisk('Temp', 'Agent', 'Burlington_Agent.exe')), bytes, 'the copy on the asset must be byte for byte the file on the server');

    // The playbook uploads again on a retry, so an existing file is overwritten, not appended to.
    fs.writeFileSync(src, Buffer.from('a shorter build'));
    assert.equal(one(deploy(['upload', '--dir=C:\\Temp\\Agent', `--src=${src}`])).size, 15);
    assert.equal(fs.readFileSync(onDisk('Temp', 'Agent', 'Burlington_Agent.exe'), 'utf8'), 'a shorter build');
  });

  test('upload says which file is missing on this server, and does not fail the run', () => {
    const r = one(deploy(['upload', '--dir=C:\\Temp\\Agent', `--src=${path.join(root, 'not-uploaded-yet.exe')}`]));
    assert.equal(r.ok, false);
    assert.match(r.error, /not-uploaded-yet\.exe/);
    assert.match(r.error, /was not found on this server/);
  });

  test('stat finds a file with its size, and a missing file is not an error', () => {
    fs.writeFileSync(onDisk('Temp', 'Agent', 'nessuscli.exe'), 'x'.repeat(42));
    assert.deepEqual(one(deploy(['stat', '--path=C:\\Temp\\Agent\\nessuscli.exe'])), { ok: true, exists: true, size: 42 });

    const missing = one(deploy(['stat', '--path=C:\\Temp\\Agent\\no-such-agent.exe']));
    assert.deepEqual(missing, { ok: true, exists: false, size: null }, 'the playbook reads exists to decide whether to install');
  });

  test('stat matches a wildcard on the host, which is how the newer ManageEngine build is found', () => {
    // The backend sends ...\UEMS_Agent\DeviceControl\bin\ues*.exe, because that build's executable name is not fixed.
    fs.mkdirSync(onDisk('Temp', 'Wild'), { recursive: true });
    assert.equal(one(deploy(['stat', '--path=C:\\Temp\\Wild\\ues*.exe'])).exists, false, 'an empty folder must read as "not installed"');
    fs.writeFileSync(onDisk('Temp', 'Wild', 'uesagent.exe'), 'xx');
    assert.deepEqual(one(deploy(['stat', '--path=C:\\Temp\\Wild\\ues*.exe'])), { ok: true, exists: true, size: 2 });
  });

  test('a path that is not a Windows drive path is refused in a sentence', () => {
    const r = one(deploy(['mkdir', '--dir=/tmp/agent']));
    assert.equal(r.ok, false);
    assert.match(r.error, /is not an absolute Windows path like C:\\Temp\\Agent/);
  });

  test('a DOMAIN\\user login is accepted: the domain is split off the user name', () => {
    assert.equal(one(deploy(['stat', '--path=C:\\Temp'])).ok, true);
    const argv = [SCRIPT, '--host=127.0.0.1', `--port=${port}`, '--user=CORP\\administrator', '--timeout=20', 'stat', '--path=C:\\Temp'];
    const r = spawnSync(PYTHON, argv, { encoding: 'utf8', timeout: 120000, env: { ...process.env, WIN_DEPLOY_PASSWORD: PASSWORD } });
    assert.equal(`${r.stdout}${r.stderr}`.includes(PASSWORD), false);
    assert.equal(one(r).ok, true);
  });

  // exec gets as far as it can here: the batch file really is written into C:\Windows\Temp over SMB, but the test server has no
  // \pipe\svcctl, so the service that would run it elevated cannot be created. What this proves is the contract the playbook
  // relies on - one JSON object, exit code 0, a sentence - and that the attempt leaves no invt* file behind on the asset.
  test('exec against a server with no SCM fails cleanly, tidies up, and says the clean-up worked', () => {
    const r = one(deploy(['exec', '--chdir=C:\\Temp\\Agent', '--timeout=10', '--cmd="C:\\Temp\\Agent\\Burlington_Agent.exe" /silent']));
    assert.equal(r.ok, false);
    assert.equal(typeof r.error, 'string');
    assert.ok(r.error.trim().length > 0, 'a failure must come with a sentence');
    assert.equal(r.error.includes('Burlington_Agent.exe'), false, 'the command line is never echoed back: it can carry a linking key');
    // A failure used to say nothing about what it left on the host; now every exec answers for its own clean-up.
    assert.equal(r.cleanup, 'ok', `the clean-up must report itself: ${JSON.stringify(r)}`);
    assert.deepEqual(fs.readdirSync(onDisk('Windows', 'Temp')), [], 'the temporary batch, output and exit-code files must all be gone');
  });

  test('service against a server with no SCM fails cleanly', () => {
    const r = one(deploy(['service', '--name=ManageEngine UEMS - Agent']));
    assert.equal(r.ok, false);
    assert.ok(r.error.trim().length > 0);
  });

  test('a host that speaks only SMB1 is refused, with the fix in the sentence', () => {
    // impacket's defaults offer "NT LM 0.12" and let the server choose it; the helper offers SMB2 dialects only.
    const r = one(deploy(['stat', '--path=C:\\Temp\\x.exe'], { smbPort: smb1Port, timeout: 10 }));
    assert.equal(r.ok, false);
    assert.match(r.error, /did not agree on SMB2 or later/);
    assert.match(r.error, /SMB1 is not used because it is obsolete and insecure/);
    assert.match(r.error, /Enable SMB2 on that host|install OpenSSH Server/);
    assert.match(r.error, new RegExp(`port ${smb1Port}`));
    // The same server with SMB2 on is talked to perfectly well, so this is the dialect list and nothing else.
    assert.equal(one(deploy(['stat', '--path=C:\\Temp'])).ok, true);
  });

  test('SMB1 is not even offered: the first packet on the wire names SMB2 dialects only', async () => {
    // Refusing an SMB1 session after agreeing one is not the same as never offering it - the server picks from the list it
    // is given, so the list is what has to be right. This reads the bytes the helper actually sends.
    const seen = [];
    const listener = net.createServer((s) => { s.once('data', (d) => { seen.push(d); s.destroy(); }); });
    await new Promise((done) => listener.listen(0, '127.0.0.1', done));
    const listenPort = listener.address().port;
    // spawn, not spawnSync: a synchronous child blocks this process's event loop, so the listener would never accept.
    let r;
    try {
      r = await new Promise((resolve) => {
        const argv = [SCRIPT, '--host=127.0.0.1', `--port=${listenPort}`, '--user=administrator', '--timeout=5', 'stat', '--path=C:\\Temp\\x.exe'];
        const child = spawn(PYTHON, argv, { env: { ...process.env, WIN_DEPLOY_PASSWORD: PASSWORD } });
        let stdout = '', stderr = '';
        child.stdout.on('data', (d) => { stdout += d; });
        child.stderr.on('data', (d) => { stderr += d; });
        child.on('close', (status) => resolve({ status, stdout, stderr }));
      });
    } finally { await new Promise((done) => listener.close(done)); }
    const dropped = one(r);
    assert.equal(dropped.ok, false, 'a server that hangs up mid-negotiation is still a handled failure');
    // impacket raises a bare Exception("No answer!") for it. Reporting that as an SMB1 host sent the admin to enable SMB2 on a
    // machine whose real problem was a firewall that accepts and then drops the connection.
    assert.match(dropped.error, /accepted the connection on port \d+ but gave no answer to the SMB negotiation/);
    assert.equal(/SMB1/.test(dropped.error), false, dropped.error);

    assert.ok(seen.length >= 1, 'the helper never sent a negotiation');
    for (const buf of seen) {   // a dropped connection is retried, so every attempt has to offer the same list
      const packet = buf.toString('latin1');
      assert.ok(packet.includes('SMB 2.002'), `SMB2 must be offered: ${JSON.stringify(packet)}`);
      assert.ok(packet.includes('SMB 2.???'), 'the wildcard lets the host pick its best SMB2 or SMB3 dialect');
      assert.equal(packet.includes('NT LM 0.12'), false, `SMB1 must never be on the list: ${JSON.stringify(packet)}`);
    }
  });

  test('a host that refuses port 445: ok false, a sentence naming the fix, and exit code 0', () => {
    for (const args of [['stat', '--path=C:\\Temp\\x.exe'], ['mkdir', '--dir=C:\\Temp'], ['exec', '--cmd=whoami', '--timeout=5'], ['service', '--name=Tenable Nessus Agent']]) {
      const r = one(deploy(args, { smbPort: deadPort, timeout: 5 }));
      assert.equal(r.ok, false, args[0]);
      assert.match(r.error, /refused the connection|No answer from|Could not reach/, args[0]);
      assert.match(r.error, new RegExp(`port ${deadPort}`), args[0]);
      assert.match(r.error, /File and Printer Sharing|firewall|OpenSSH Server/, args[0]);
    }
  });

  test('a name that does not resolve is reported the same way', () => {
    const r = one(deploy(['stat', '--path=C:\\Temp\\x.exe'], { host: 'no-such-host.invalid', timeout: 5 }));
    assert.equal(r.ok, false);
    assert.match(r.error, /"no-such-host\.invalid" could not be resolved/);
  });

  // --- the password file, and the scrubbing that depends on reading it exactly right ---------------------------------------
  // The password is proven to have been read by making it a string the helper would otherwise print: the host's own address.
  // When the file is used, the address comes back as "***"; when it is not, the address is there in plain sight.

  test('--password-file is read, wins over WIN_DEPLOY_PASSWORD, and its one trailing newline is not part of the password', () => {
    const base = { smbPort: deadPort, timeout: 5, password: 'the-environment-password' };
    const plain = one(deploy(['stat', '--path=C:\\Temp\\x.exe'], base));
    assert.match(plain.error, /^127\.0\.0\.1 refused the connection/, 'without a password file the address is printed as it is');

    for (const [label, text] of [['no newline', '127.0.0.1'], ['one newline', '127.0.0.1\n'], ['CRLF', '127.0.0.1\r\n']]) {
      const r = one(deploy(['stat', '--path=C:\\Temp\\x.exe'], { ...base, passwordFile: secretFile(`pw-${label.replace(/ /g, '-')}`, text) }));
      assert.equal(r.ok, false, label);
      assert.match(r.error, /^\*\*\* refused the connection/, `${label}: the password file was not read, or not stripped, or the output was not scrubbed`);
    }
  });

  test('a password file that cannot be read names neither its path nor its contents', () => {
    const missing = path.join(secrets, 'no-such-password-file');
    const r = one(deploy(['stat', '--path=C:\\Temp\\x.exe'], { smbPort: deadPort, timeout: 5, passwordFile: missing }));
    assert.equal(r.ok, false);
    assert.match(r.error, /password file for this run could not be read on this server/);
    assert.match(r.error, /Check that the backend can read its own temporary folder/);
    assert.equal(r.error.includes(missing), false, 'the path is not quoted back: everything printed here reaches the run log');
    assert.equal(r.error.includes('no-such-password-file'), false);
  });

  test('exec takes a command from a file, and takes exactly one of --cmd and --cmd-file', () => {
    const key = 'LINKKEY0123456789abcdef';
    const cmdFile = secretFile('agent_cmd', `"C:\\Program Files\\Tenable\\Nessus Agent\\nessuscli.exe" agent link --key=${key}`);
    const r = one(deploy(['exec', `--cmd-file=${cmdFile}`, '--timeout=5'], { smbPort: deadPort, timeout: 5 }));
    assert.equal(r.ok, false);
    assert.equal(JSON.stringify(r).includes(key), false, 'the linking key must not come back in the answer');
    assert.equal(JSON.stringify(r).includes(cmdFile), false, "the command file's path is not printed either");

    for (const args of [['exec', '--timeout=5'], ['exec', '--cmd=whoami', '--cmd-file=anything', '--timeout=5']]) {
      const bad = spawnSync(PYTHON, [SCRIPT, '--host=127.0.0.1', '--user=u', ...args], { encoding: 'utf8' });
      const answer = one(bad);   // a usage error is a handled failure too: one JSON object, exit 0, nothing on stderr
      assert.equal(answer.ok, false, args.join(' '));
      assert.match(answer.error, /exec step needs exactly one of a command and a command file/, args.join(' '));
    }
  });

  test('--help works; a bad subcommand, port or argument is a JSON failure that never echoes an argument value', () => {
    const help = spawnSync(PYTHON, [SCRIPT, '--help'], { encoding: 'utf8' });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /\{mkdir,upload,stat,exec,service\}/);
    assert.match(help.stdout, /--password-file/);

    for (const argv of [['--host=127.0.0.1', '--user=u', 'nosuchcommand'], ['--host=127.0.0.1', '--user=u', '--port=99999', 'stat', '--path=C:\\x'], ['--host=127.0.0.1', 'stat', '--path=C:\\x']]) {
      const r = spawnSync(PYTHON, [SCRIPT, ...argv], { encoding: 'utf8' });
      const answer = one(r);
      assert.equal(answer.ok, false, argv.join(' '));
      assert.match(answer.error, /\.$/, 'a full sentence');
    }

    // argparse's own "unrecognized arguments: ..." message prints the VALUES it did not understand. A value can be a linking
    // key, and the playbook shows this helper's output to the user, so none of it may come back, on stdout or on stderr.
    const key = 'TENABLE-LINKING-KEY-abc123';
    const typo = spawnSync(PYTHON, [SCRIPT, '--host=127.0.0.1', '--user=u', 'exec', '--cmdx', `setup.exe --key ${key}`], { encoding: 'utf8' });
    assert.equal(`${typo.stdout}${typo.stderr}`.includes(key), false, 'a mistyped option must not echo its value');
    const answer = one(typo);
    assert.equal(answer.ok, false);
    assert.match(answer.error, /called with arguments it does not accept/);
  });
});

describe('win_deploy.py driven in Python, with the wire faked', { skip: NO_PYTHON }, () => {
  test('the service lookup falls back to the DISPLAY name, and that branch really runs', () => {
    // "ManageEngine UEMS - Agent" is a display name, which ROpenServiceW does not accept, so every ME check takes this branch.
    // It used to call hREnumServicesStatusW without the SCM handle, which raised TypeError before any request went out.
    const r = harness('service_display_name');
    assert.deepEqual(r.requests.slice(0, 2), ['ROpenServiceW', 'REnumServicesStatusW'], 'the enumeration must be reached after the direct open fails');
    assert.equal(r.run.raised, 'RuntimeError', `the fallback must reach the wire, not fail on its own arguments: ${JSON.stringify(r.run)}`);
    assert.equal(r.run.text, 'REACHED_ENUM_REQUEST');
    assert.notEqual(r.run.raised, 'TypeError');
    assert.ok(r.requests.includes('RCloseServiceHandle'), 'the SCM handle is closed again');
  });

  test('upload reads the size back and refuses a copy that did not land whole', () => {
    const r = harness('upload');
    assert.equal(r.good.result.ok, true);
    assert.equal(r.good.result.size, r.local_size);
    assert.equal(r.good.result.dest, 'C:\\Temp\\Agent\\Burlington_Agent.exe');
    // Without the read-back a truncated copy would be reported as a success and the installer would run on half a file.
    assert.ok(r.short.handled, `a short write must be refused: ${JSON.stringify(r.short)}`);
    assert.match(r.short.handled, /did not complete/);
    assert.match(r.short.handled, new RegExp(`${r.local_size} bytes`), 'the sentence says how big the file should have been');
    assert.match(r.short.handled, new RegExp(`${r.local_size - 1} bytes`), 'and how big it is');
    assert.match(r.missing.handled, /never-uploaded\.exe/);
  });

  test('DOMAIN\\user and user@domain are split into the values the helper logs in with', () => {
    const r = harness('login');
    assert.deepEqual(r.backslash, { user: 'administrator', domain: 'CORP' });
    assert.deepEqual(r.at, { user: 'admin', domain: 'corp.local' });
    // An explicit --domain is the caller's decision and must not be second-guessed.
    assert.deepEqual(r.explicit, { user: 'CORP\\administrator', domain: 'OTHER' });
    assert.deepEqual(r.plain, { user: 'administrator', domain: '' });
  });

  test('the batch file deletes itself, after the exit code is safely written', () => {
    const r = harness('batch');
    const [rel, text] = r.puts[0];
    assert.match(rel, /^Windows\\Temp\\invt[0-9a-f]{8}\.bat$/, 'the batch goes to C:\\Windows\\Temp under a name of its own');
    const lines = text.split('\r\n').filter((l) => l);
    assert.equal(lines[0], '@echo off');
    assert.equal(lines[1], 'cd /d "C:\\Temp\\Agent"', '--chdir becomes a cd, so the installer runs from the destination folder');
    assert.equal(lines[2], 'setup.exe /silent');
    assert.match(lines[3], /^echo %ERRORLEVEL% > "C:\\Windows\\Temp\\invt[0-9a-f]{8}\.rc"$/);
    // Last, and after the exit code: the command line can carry a linking key, so it must not outlive the run, but cmd.exe
    // reads the file as it goes and cannot read on past its own deletion.
    assert.equal(lines[4], 'del "%~f0"');
    assert.equal(lines.length, 5);
    assert.equal(text.endsWith('\r\n'), true, 'a Windows batch file ends its last line');

    // Blanked before being deleted, with exactly as many bytes, so the command is gone even if the delete then fails.
    assert.equal(r.puts.length, 2);
    assert.equal(r.puts[1][0], rel);
    assert.match(r.puts[1][1], /^ +$/);
    assert.equal(r.puts[1][1].length, text.length);
    assert.deepEqual(r.left, [], 'nothing is left on the host');
    assert.equal(r.run.extra.cleanup, 'ok');
  });

  test('a batch file that could not be written whole is still cleaned up', () => {
    // The write used to sit outside the guarded region, so a putFile that failed half way left the batch on the asset for good.
    const r = harness('batch_put_fails');
    assert.ok(r.run.handled, JSON.stringify(r.run));
    assert.ok(r.deleted.some((rel) => /\.bat$/.test(rel)), `the failed batch must still be deleted: ${JSON.stringify(r.deleted)}`);
  });

  test('an exec that worked still says whether it tidied up after itself', () => {
    // A success used to say nothing about the host, so a temporary service or a batch holding a linking key could be left
    // on a customer's server by an install that reported itself as fine.
    const r = harness('exec_success');
    assert.equal(r.tidy.result.ok, true);
    assert.equal(r.tidy.result.rc, 0);
    assert.equal(r.tidy.result.cleanup, 'ok', `a successful exec must carry a clean-up report: ${JSON.stringify(r.tidy)}`);

    const left = r.left_behind.result;
    assert.equal(left.ok, true, 'a leftover file does not undo an install that worked');
    assert.notEqual(left.cleanup, 'ok');
    assert.match(left.cleanup, /Clean-up on the-host did not finish/);
    assert.match(left.cleanup, /C:\\Windows\\Temp\\invt[0-9a-f]{8}\.bat/);
  });

  test('a temporary service that could not be removed is named, not swallowed', () => {
    // The service is installed on the host to run the installer as LocalSystem. Removing it used to be best effort inside
    // "except Exception: pass", so a customer's server could keep it with nothing anywhere saying so.
    const r = harness('service_left').run.result;
    assert.equal(r.ok, true);
    assert.match(r.cleanup, /the temporary Windows service "invt[0-9a-f]{8}"/, `the service must be named: ${r.cleanup}`);
    assert.match(r.cleanup, /is still there/);
    assert.match(r.cleanup, /Remove it by hand/);
  });

  test('a clean-up that could not finish names what it left behind, instead of staying quiet', () => {
    const r = harness('cleanup_left');
    const left = r.delete_fails.extra.cleanup;
    assert.notEqual(left, 'ok');
    assert.match(left, /Clean-up on the-host did not finish/);
    assert.match(left, /C:\\Windows\\Temp\\invt[0-9a-f]{8}\.bat/, 'the batch is named with the path a sysadmin would type');
    assert.match(left, /Remove them by hand/);
    // Worse: the blanking failed too, so the command line is still in the file and the sentence has to say so.
    const worse = r.blank_fails_too.extra.cleanup;
    assert.match(worse, /\.bat \(it still holds the command it ran\)/);
  });

  test('the temporary service is removed with retries, not once and forgotten', () => {
    const r = harness('service_removal_retried');
    assert.equal(r.gone, false, 'a removal that never succeeds must report that it did not');
    assert.equal(r.attempts, r.configured);
    assert.ok(r.attempts >= 3, `one attempt is not enough to lose a race with the installer: ${r.attempts}`);
  });

  test('every message the helper prints is scrubbed, and the values the playbook compares are not', () => {
    const r = harness('emit').emitted;
    assert.equal(r.error, 'logon failed for ***');
    assert.equal(r.output, 'ran ***', 'an installer that echoes its own arguments must not leak a linking key through output');
    assert.equal(r.cleanup, '*** is still there');
    // Blanking part of a service name or a path would corrupt a match the playbook makes, so these are left byte for byte.
    assert.equal(r.name, 'pw-secret');
    assert.equal(r.state, 'running');
    assert.equal(r.rc, 0);
  });

  test('a linking key is scrubbed on its own, not only as part of the whole command line', () => {
    // The scrubber was handed the entire command line as its secret, so it removed only a byte-for-byte repeat of that line.
    // An installer echoes the KEY by itself ("Property(S): NESSUS_KEY = ..."), which went straight through.
    const r = harness('scrub_key');
    assert.equal(r.msi_echo, 'MSI (s) (3C:24) Property(S): NESSUS_KEY = ***');
    assert.equal(r.bare_echo, 'nessuscli: failed to link with key ***');
    assert.equal(r.whole, 'ran *** ok', 'the whole command line is still replaced as one piece');
    assert.equal(r.link_echo, 'failed to link with key *** on h', 'the nessuscli --key=<key> shape is found too');
    assert.equal(r.harmless, 'the key was not found, password hint: none', 'ordinary text that merely says "key" is left alone');
  });

  test('a service can be looked up under several names in one call, and the first that exists answers', () => {
    // The ManageEngine agent ships under two service names. Polling them one after the other split a minute between them.
    const r = harness('service_two_names');
    assert.deepEqual(r.second.result, { ok: true, state: 'start_pending', name: 'UEMSDeviceControl', index: 1 });
    assert.deepEqual(r.single.result, { ok: true, state: 'running', name: 'other' }, 'one name keeps the old answer exactly: no "index" key');
    assert.deepEqual(r.none.result, { ok: true, state: 'notfound', name: 'nope' });
    assert.equal(r.first_wins.result.index, 0, 'when both exist, the first name given is the one reported');
  });

  test('a failure reaching the Service Control Manager says so, instead of "path not found" or a raw exception', () => {
    const r = harness('scm_errors');
    assert.match(r.pipe.handled, /Service Control Manager on the-host could not be reached over SMB/);
    assert.equal(/path was not found/i.test(r.pipe.handled), false, 'a refused \\pipe\\svcctl is not a missing file');
    assert.match(r.denied.handled, /the-host denied the request to manage Windows services/);
    assert.match(r.denied.handled, /local administrator/);
    assert.equal(/DCERPCSessionError|SCMR SessionError/.test(r.denied.handled), false, 'no exception text reaches the sysadmin');
    assert.match(r.other.handled, /Service Control Manager on the-host answered with error 1722\./);
  });

  test('a missing admin share is named after the drive that was asked for, not always C$', () => {
    const r = harness('share_named');
    assert.match(r.d, /admin share D\$ is not available/);
    assert.equal(r.d.includes('C$'), false);
    assert.match(r.default, /admin share C\$ is not available/);
    assert.match(r.stat_d.error, /admin share D\$ is not available on h/, 'end to end: a D: path names D$');
    assert.match(r.stat_c.error, /admin share C\$ is not available on h/);
  });

  test('a name with characters a batch file cannot carry is refused before anything is written to the host', () => {
    // cmd.exe reads a .bat in the console's OEM code page, not UTF-8, so "Agénts" would reach it as mojibake and fail with a
    // path error nobody could trace. The sentence says what to change, and nothing is created on the asset to tidy up.
    const r = harness('non_ascii');
    assert.match(r.run.handled, /characters other than plain English letters, digits and punctuation/);
    assert.deepEqual(r.puts, [], 'no batch file may be written for a command that cannot be carried');
    assert.equal(r.run.extra.cleanup, 'ok');
  });

  test('failing to read what an installer printed does not turn a finished install into a failure', () => {
    const r = harness('out_read_fails');
    assert.equal(r.run.result.ok, true, JSON.stringify(r.run));
    assert.equal(r.run.result.rc, 0);
    assert.equal(r.run.result.output, '');
    assert.equal(r.run.result.cleanup, 'ok');
  });

  test('an error nobody planned for reaches the user as a sentence, with the clean-up report', () => {
    const r = harness('unexpected');
    assert.match(r.run.handled, /^The step stopped on the-host because of an unexpected error \(RuntimeError: simulated putFile failure half way\)\.$/);
    assert.ok(r.run.extra.cleanup);
  });

  test('text that came from the asset cannot reach a template: "{{", "{%" and "{#" are broken up in everything printed', () => {
    // The playbook reads the helper's JSON back into other expressions, and Ansible before 2.19 can evaluate such text as a
    // template on this server. An installer's output, or a service name the asset chose, is attacker-controlled text.
    const r = harness('defang').emitted;
    const everything = JSON.stringify(r);
    for (const opener of ['{{', '{%', '{#']) assert.equal(everything.includes(opener), false, `${opener} survived: ${everything}`);
    assert.equal(r.output, "x { { lookup('pipe','id') }} y { %if 1%}z{ %endif%} { #note#} C:\\{1A2B-3C4D}\\setup.exe { { {triple");
    assert.equal(r.name, 'svc { { evil }}');
    assert.equal(r.path, 'C:\\{ {x}}\\f');
    assert.equal(r.error, 'bad { { *** }}', 'the secret is still scrubbed, then the text defanged');
    // A single brace, a GUID folder and the plain values the play compares are left exactly as they were.
    assert.match(r.output, /C:\\\{1A2B-3C4D\}\\setup\.exe/);
    assert.equal(r.state, 'running');
    assert.equal(r.rc, 0);
    assert.equal(r.ok, true);
  });

  test('the output file is blanked before it is deleted, because nessuscli echoes the linking key into it', () => {
    const r = harness('out_blanked');
    // Deleting works: nothing is left, and the report says so.
    assert.equal(r.clean_report, 'ok');
    assert.deepEqual(r.clean_left, []);
    // The delete fails but the blanking worked: the content is gone, and the sentence names the path only.
    assert.equal(r.out_after.trim(), '', 'the key must not survive in a file that could not be deleted');
    assert.equal(r.out_after.length, r.out_len, 'blanked with exactly as many bytes as it held');
    assert.match(r.blanked_report, /invtdeadbeef\.out/);
    assert.equal(/credential/.test(r.blanked_report), false);
    // Neither worked: the file still holds the key, and the sentence says it is to be treated as a credential.
    assert.match(r.unblanked_out, /TENABLE-KEY-abc123/);
    assert.match(r.unblanked_report, /invtdeadbeef\.out \(it may still hold what the command printed, which can include a credential\)/);
  });

  test('a command read from --cmd-file is what gets run, and never reaches the output', () => {
    const r = harness('cmd_file');
    assert.ok(r.batch.includes(r.secret), `the command in the file must be the command in the batch:\n${r.batch}`);
    assert.equal(r.emitted.ok, false);
    assert.match(r.emitted.error, /\*\*\*/, 'the command is scrubbed out of the message that quoted it');
    assert.equal(r.printed.includes('TOPSECRETLINKKEY'), false, 'the linking key must not be anywhere in what the helper prints');
    assert.equal(r.printed.includes('pw-secret'), false, 'nor the password');
  });
});
