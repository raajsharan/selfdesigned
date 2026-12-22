// The ME / Nessus playbooks and the files a real run hands them. Ansible and a YAML parser are not available here, so the plays are
// read as text and the backend's side is driven for real, with child_process.execFile replaced. What this checks:
//   * the three plays are all there (linux, windows over SSH, windows over SMB) and no play mentions WinRM;
//   * the INVENTORY file and the EXTRA-VARS file a run writes - the group the host is put in, and that an SMB run sends no Ansible
//     login and no password, only win_password_file pointing at a 0600 file this run owns;
//   * every variable the SMB play reads is one the backend actually sends, or one the play defines or registers itself - this is
//     what catches a typo like me_windows_binarise;
//   * each call of the SMB helper is followed by a guard that turns its "ok": false into an AGENT_ERROR sentence;
//   * the report line the play prints still matches, whole, the regular expression the backend parses it with, and
//     meAnsibleService maps its binidx / svcidx back to the path and the service name the frontend reads;
//   * no command carrying the Tenable linking key is ever a helper argument (it goes through a 0600 file, no_log);
//   * the install process itself: reboot-pending exit codes, waiting for the SERVICE, confirming the copy, refusing an unnamed
//     host, leaving the destination folder alone, and a step budget that fits inside the runner's whole-run cap.
// No database, no backend server, no Ansible.
//   npm run test:agent-playbooks
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// A real runPlaybook call is driven here: child_process.execFile is replaced before ansibleRunner is loaded (it destructures
// execFile once, at load), so the inventory and the extra-vars written for the run can be read instead of starting
// ansible-playbook. That way a rename in ansibleRunner shows up here as a playbook variable nobody supplies, and the inventory
// group - which nothing used to read - is checked against the plays that claim it.
const realExecFile = cp.execFile;
let capture = null;
let stubError = null;   // what the stubbed ansible-playbook hands its callback as the error, for the run-was-killed test
cp.execFile = (file, args, opts, cb) => {
  const at = args.find((a) => String(a).startsWith('@'));
  const inv = args[args.indexOf('-i') + 1];
  const vars = JSON.parse(fs.readFileSync(String(at).slice(1), 'utf8'));
  // The run's temp folder is removed as soon as ansible-playbook returns, so everything is read here, while it is still there.
  const pwPath = vars.win_password_file;
  const pw = pwPath && fs.existsSync(pwPath)
    ? { exists: true, text: fs.readFileSync(pwPath, 'utf8'), mode: fs.statSync(pwPath).mode & 0o777 }
    : { exists: false };
  capture = { file, args, opts, inventory: fs.readFileSync(inv, 'utf8'), vars, pw, runDir: path.dirname(inv) };
  cb(stubError, '', '');
};
const { runPlaybook, runTimeoutMs } = require('../src/services/ansibleRunner');
const me = require('../src/services/meAnsibleService');
const nessus = require('../src/services/nessusAnsibleService');
const wt = require('../src/services/windowsTransport');
cp.execFile = realExecFile;

const ANSIBLE = path.resolve(__dirname, '../ansible');
const read = (p) => fs.readFileSync(p, 'utf8');
const ME = read(path.join(ANSIBLE, 'me_agent.yml'));
const NESSUS = read(path.join(ANSIBLE, 'nessus_agent.yml'));
const RUNNER_SRC = read(path.resolve(__dirname, '../src/services/ansibleRunner.js'));
const DEPLOY_SRC = read(path.resolve(__dirname, '../scripts/win_deploy.py'));
const PLAYBOOKS = [['me_agent.yml', ME], ['nessus_agent.yml', NESSUS]];

// ---- the backend's own contract, read out of the backend rather than copied ------------------------------------------------

/** The regular expression runPlaybook parses the result line with, built from ansibleRunner's own source. */
function resultRe(marker) {
  const tail = [...RUNNER_SRC.matchAll(/new RegExp\(`\$\{marker\}([^`]*)`\)/g)].map((m) => m[1]).find((t) => t.includes('present|missing'));
  assert.ok(tail, 'ansibleRunner.js no longer builds the result-line regular expression the way this test reads it');
  return new RegExp(marker + tail.replace(/\\\\/g, '\\'));
}
/** The marker each service asks runPlaybook for ("ME_RESULT"), so a rename on either side is caught. */
function markerOf(service) {
  const m = read(path.resolve(__dirname, `../src/services/${service}`)).match(/marker:\s*'([A-Z_]+)'/);
  assert.ok(m, `${service} no longer passes a marker the way this test reads it`);
  return m[1];
}
/** The service states win_deploy.py can report, plus the "not installed" one. */
const SERVICE_STATES = (() => {
  const block = DEPLOY_SRC.match(/SERVICE_STATE_NAMES\s*=\s*\{([\s\S]*?)\n\}/);
  assert.ok(block, 'win_deploy.py no longer lists the service states the way this test reads them');
  return [...new Set([...block[1].matchAll(/"([a-z_]+)"/g)].map((m) => m[1]).concat('notfound'))];
})();

// ---- reading the playbooks --------------------------------------------------------------------------------------------------

/** The plays of a playbook, in file order: { hosts, text }. */
function plays(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (/^- name:/.test(line)) out.push([line]);
    else if (out.length) out[out.length - 1].push(line);
  }
  return out.map((lines) => {
    const body = lines.join('\n');
    const hosts = body.match(/^\s+hosts:\s*(\S+)/m);
    return { hosts: hosts && hosts[1], text: body };
  });
}
const playFor = (text, hosts) => {
  const p = plays(text).find((x) => x.hosts === hosts);
  assert.ok(p, `the playbook has no "hosts: ${hosts}" play`);
  return p.text;
};
const smbPlay = (text) => playFor(text, 'windows_smb');
const sshPlay = (text) => playFor(text, 'windows');
/** Both Windows plays of both playbooks: [label, playText]. An install must behave the same whichever way the asset is reached. */
const WINDOWS_PLAYS = PLAYBOOKS.flatMap(([name, text]) => [[`${name} over SSH`, sshPlay(text)], [`${name} over SMB`, smbPlay(text)]]);

/**
 * The tasks of a play, in file order, at any depth (a task inside a block counts). Comment lines are dropped: a comment sits
 * above the task it explains, so it would otherwise land at the end of the PREVIOUS task and answer for it.
 */
function tasks(playText) {
  const lines = playText.split('\n').filter((l) => !/^\s*#/.test(l));
  const starts = lines.map((l, i) => (/^\s+- name:/.test(l) ? i : -1)).filter((i) => i >= 0);
  return starts.map((start, n) => lines.slice(start, starts[n + 1] === undefined ? lines.length : starts[n + 1]).join('\n').trimEnd());
}
const nameOf = (task) => (task.match(/- name:\s*(.+)/) || [])[1];

const KEYWORDS = new Set(['if', 'else', 'for', 'in', 'not', 'and', 'or', 'is', 'true', 'false', 'none', 'True', 'False', 'None']);
// Ansible defines these itself inside the constructs that use them, so a play reading one is not reading a backend variable.
// "item" is the loop variable: a play that checks a list of candidates (two ME service names, two binary paths) reads it.
const PROVIDED = ['item'];
/** Every variable name an expression reads: not a filter (after "|"), not a test (after "is"), not an attribute, not a keyword. */
function namesIn(expr) {
  const bare = expr
    .replace(/'(?:[^'\\]|\\.)*'/g, "''").replace(/"(?:[^"\\]|\\.)*"/g, '""')   // string literals are data, not names
    .replace(/\bis\s+(not\s+)?[A-Za-z_][A-Za-z0-9_]*/g, ' ');                   // "is match(...)": a Jinja test
  const found = [];
  for (const m of bare.matchAll(/([.|]\s*)?\b([A-Za-z_][A-Za-z0-9_]*)\b(\s*=(?!=))?/g)) {
    if (m[1] || m[3] || KEYWORDS.has(m[2])) continue;   // an attribute, a filter, a keyword argument, a keyword
    found.push(m[2]);
  }
  return found;
}
/** Every variable the play reads: from {{ }} anywhere, and from the bare-Jinja keys (when, until, *_when). */
function referenced(playText) {
  const names = new Set();
  for (const m of playText.matchAll(/\{\{([\s\S]*?)\}\}/g)) namesIn(m[1]).forEach((n) => names.add(n));
  for (const m of playText.matchAll(/^\s+(?:when|until|changed_when|failed_when):\s*(.+)$/gm)) namesIn(m[1]).forEach((n) => names.add(n));
  return names;
}
/** Every name the play defines itself: the keys of any vars: block, and anything it registers. */
function defined(playText) {
  const names = new Set();
  for (const m of playText.matchAll(/register:\s*([A-Za-z_][A-Za-z0-9_]*)/g)) names.add(m[1]);
  const lines = playText.split('\n');
  const indent = (l) => l.length - l.trimStart().length;
  lines.forEach((line, i) => {
    const open = line.match(/^(\s+)vars:\s*$/);
    if (!open) return;
    for (let j = i + 1; j < lines.length; j++) {
      if (!lines[j].trim()) continue;                                  // a blank line does not end the block
      if (indent(lines[j]) <= open[1].length) break;                   // back out to the play or the next task
      const key = lines[j].match(/^(\s+)([A-Za-z_][A-Za-z0-9_]*):/);   // list items and comments sit inside it and are skipped
      if (key && key[1].length === open[1].length + 2) names.add(key[2]);
    }
  });
  return names;
}
/**
 * `root` and every play-level vars: key built from it, directly or through another key. The plays build a command once and
 * name it (remove_cmd, install_cmd_msi), so "does this task carry the linking key / the setup file's path?" cannot be answered
 * by looking for the original name alone.
 */
function varsFrom(playText, root) {
  const out = new Set([root]);
  const lines = playText.split('\n');
  for (let pass = 0; pass < 5; pass++) {
    const before = out.size;
    lines.forEach((line) => {
      const kv = line.match(/^\s{4}([A-Za-z_][A-Za-z0-9_]*):\s*(.+)$/);   // a play-level vars: key and its value, on one line
      if (kv && [...out].some((c) => kv[2].includes(c))) out.add(kv[1]);
    });
    if (out.size === before) break;
  }
  return out;
}
const secretCarriers = (playText) => varsFrom(playText, 'nessus_linking_key');

// ---- what the backend writes for a run ----------------------------------------------------------------------------------------

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-playbooks-'));
const file = (name) => { const p = path.join(tmp, name); fs.writeFileSync(p, 'setup file stand-in'); return p; };
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const WIN = { host: '192.168.30.191', os: 'windows', username: 'administrator', password: 'pw-secret', domain: 'CORP' };
const LINUX = { host: '10.20.30.40', os: 'linux', username: 'root', password: 'linux-secret' };

/**
 * Start one real runPlaybook and give back what it wrote: the inventory, the extra-vars, the password file, and the options
 * execFile was called with. fs.promises.writeFile is watched too, so the MODE each file was created with is observable on a
 * Windows dev machine, where the file system does not keep it.
 */
async function run(opts) {
  capture = null;
  const writes = [];
  const realWrite = fs.promises.writeFile;
  fs.promises.writeFile = (p, data, options) => { writes.push({ name: path.basename(String(p)), data: String(data), options }); return realWrite(p, data, options); };
  try { await runPlaybook({ playbook: 'x.yml', marker: 'X', vars: {}, ...opts }); }
  finally { fs.promises.writeFile = realWrite; }
  assert.ok(capture, 'ansible-playbook was never started');
  capture.writes = writes;
  return capture;
}
/** The variables runPlaybook itself adds for an SMB run (ansible_connection, win_target_*, win_deploy_*, win_smb_port). */
async function transportVars() {
  const r = await run({ smb: true, asset: WIN });
  assert.ok(r.vars.ansible_connection === 'local', 'runPlaybook did not write the extra-vars of an SMB run');
  return Object.keys(r.vars);
}

const meCfg = { locations: { Burlington: { windows_file: file('Burlington_Agent.exe'), linux_files: [file('UEMS_LinuxAgent.bin'), file('serverinfo.json')] } }, windows_dest_dir: 'C:\\Temp\\Agent', windows_install_args: '-s', linux_dest_dir: '/tmp/me-agent', linux_install_args: '-s' };
const nessusCfg = { linking_key: 'a'.repeat(32), groups: 'Servers', manager_host: '', manager_port: '', windows_installer_file: file('NessusAgent.msi'), windows_dest_dir: 'C:\\Temp\\Agent' };
/** Every variable name the service can send, verifying and installing, on either OS. */
const meVars = () => [
  me.deployVars(meCfg, 'verify', { os: 'windows', location: 'Burlington' }),
  me.deployVars(meCfg, 'install', { os: 'windows', location: 'Burlington' }),
  me.deployVars(meCfg, 'install', { os: 'linux', location: 'Burlington' }),
].flatMap((v) => Object.keys(v));
const nessusVars = () => [
  nessus.deployVars(nessusCfg, 'verify', true),
  nessus.deployVars(nessusCfg, 'install', true),
  nessus.deployVars(nessusCfg, 'install', false),
].flatMap((v) => Object.keys(v));

// ---- the inventory and the extra-vars a run writes -----------------------------------------------------------------------------

test('the inventory file puts the host in the group the play that must run claims', async () => {
  // Nothing used to read this file, so the group could be renamed to one no play has and every other test stayed green while
  // the whole SMB feature was dead. Each group here is the "hosts:" of a play that exists.
  const cases = [
    ['windows_smb', { smb: true, asset: WIN }],
    ['windows', { asset: WIN }],
    ['windows', { asset: WIN, winrm: { port: 5985, https: false } }],   // Hyper-V discovery: still SSH-style group, WinRM transport
    ['linux', { asset: LINUX }],
  ];
  for (const [group, opts] of cases) {
    const r = await run(opts);
    assert.equal(r.inventory, `[${group}]\ntarget ansible_host=${opts.asset.host}\n`, JSON.stringify(opts));
  }
  const hosts = PLAYBOOKS.flatMap(([, text]) => plays(text).map((p) => p.hosts));
  for (const group of ['windows_smb', 'windows', 'linux']) assert.ok(hosts.includes(group), `no play has "hosts: ${group}"`);
});

test('an SMB run sends no Ansible login and no password: only win_password_file, 0600, holding the password exactly', async () => {
  const r = await run({ smb: true, asset: WIN });
  for (const key of ['ansible_user', 'ansible_password', 'ansible_become_password', 'win_target_password']) {
    assert.equal(key in r.vars, false, `${key} must not be in the extra-vars of an SMB run`);
  }
  assert.equal(JSON.stringify(r.vars).includes(WIN.password), false, 'the password must not be in the extra-vars at all');
  assert.equal(typeof r.vars.win_password_file, 'string');
  assert.equal(path.dirname(r.vars.win_password_file), r.runDir, "the password file belongs in the run's own folder, which is deleted afterwards");
  assert.equal(r.pw.exists, true, 'the password file was never written');
  assert.equal(r.pw.text, WIN.password, 'the helper reads the file as it is, so a trailing newline would become part of the password');
  const written = r.writes.find((w) => w.name === path.basename(r.vars.win_password_file));
  assert.equal(written.options && written.options.mode, 0o600, 'the password file must be created 0600');
  assert.equal(r.writes.find((w) => w.name === 'vars.json').options.mode, 0o600);
  // The run folder is removed without being waited for, so give it a moment before saying the password outlived the run.
  for (let i = 0; i < 60 && fs.existsSync(r.vars.win_password_file); i++) await new Promise((done) => setTimeout(done, 50));
  assert.equal(fs.existsSync(r.vars.win_password_file), false, 'the run folder, password file and all, must be gone when the run ends');
});

test('an SSH run still logs in as Ansible, and writes no password file', async () => {
  for (const asset of [WIN, LINUX]) {
    const r = await run({ asset });
    assert.equal(r.vars.ansible_user, asset.username, asset.os);
    assert.equal(r.vars.ansible_password, asset.password, asset.os);
    assert.equal('win_password_file' in r.vars, false, asset.os);
    assert.equal(r.writes.some((w) => w.name === 'win_password'), false, asset.os);
  }
});

test("the asset's domain reaches the helper, and an empty one is sent as empty", async () => {
  assert.equal((await run({ smb: true, asset: WIN })).vars.win_target_domain, 'CORP');
  assert.equal((await run({ smb: true, asset: { ...WIN, domain: '' } })).vars.win_target_domain, '');
  assert.equal((await run({ smb: true, asset: { ...WIN, domain: undefined } })).vars.win_target_domain, '');
  const r = await run({ smb: true, asset: { ...WIN, host: '10.1.2.3', username: 'svc-install' } });
  assert.equal(r.vars.win_target_host, '10.1.2.3');
  assert.equal(r.vars.win_target_user, 'svc-install');
});

test('the whole-run cap is 20 minutes, reaches execFile, and AGENT_RUN_TIMEOUT_MS moves it', async () => {
  delete process.env.AGENT_RUN_TIMEOUT_MS;
  assert.equal(runTimeoutMs(), 20 * 60 * 1000);
  assert.equal((await run({ smb: true, asset: WIN })).opts.timeout, 20 * 60 * 1000, 'the cap must be the one execFile is given');
  try {
    process.env.AGENT_RUN_TIMEOUT_MS = String(45 * 60 * 1000);
    assert.equal((await run({ smb: true, asset: WIN })).opts.timeout, 45 * 60 * 1000);
    for (const bad of ['30000', String(3 * 60 * 60 * 1000), 'soon', '12.5']) {
      process.env.AGENT_RUN_TIMEOUT_MS = bad;
      capture = null;
      const r = await runPlaybook({ playbook: 'x.yml', marker: 'X', vars: {}, smb: true, asset: WIN });
      assert.equal(r.kind, 'failed', bad);
      assert.match(r.msg, /AGENT_RUN_TIMEOUT_MS/, bad);
      assert.equal(capture, null, `ansible-playbook must not be started with a nonsense cap (${bad})`);
    }
  } finally { delete process.env.AGENT_RUN_TIMEOUT_MS; }
});

// ---- the plays ------------------------------------------------------------------------------------------------------------------

test('each playbook still has its Linux and Windows-over-SSH plays, and has gained the Windows-over-SMB play', () => {
  for (const [name, text] of PLAYBOOKS) {
    const hosts = plays(text).map((p) => p.hosts);
    assert.deepEqual(hosts, ['linux', 'windows', 'windows_smb'], `${name}: the plays, in order`);
    const play = smbPlay(text);
    assert.match(play, /^\s+connection:\s*local$/m, `${name}: the SMB play runs on the Ansible controller`);
    assert.match(play, /^\s+gather_facts:\s*false$/m, `${name}: facts cannot be gathered over SMB`);
    assert.doesNotMatch(play, /^\s+cmd:\s/m, `${name}: every helper call uses argv, so nothing needs shell quoting`);
  }
});

test('the password reaches the helper in a file, never in the environment Ansible turns into a command-line prefix', () => {
  for (const [name, text] of PLAYBOOKS) {
    const play = smbPlay(text);
    assert.match(play, /- "--password-file=\{\{ win_password_file \}\}"/, `${name}: the helper is told where the password file is`);
    // Ansible implements a play's environment: as a shell env prefix on the module command line, so this server's whole
    // process list could read the password for as long as the run lasted.
    assert.doesNotMatch(text, /WIN_DEPLOY_PASSWORD/, `${name}: the password must not travel in the environment`);
    assert.doesNotMatch(text, /^\s+environment:/m, `${name}: no play may use environment: to carry a secret`);
    assert.doesNotMatch(text, /win_target_password/, `${name}: the password is not an extra-var any more`);
  }
});

test('neither playbook mentions WinRM any more', () => {
  assert.doesNotMatch(ME, /winrm/i, 'me_agent.yml');
  assert.doesNotMatch(NESSUS, /winrm/i, 'nessus_agent.yml');
});

test('every variable the ManageEngine SMB play reads is one the backend sends, or one the play defines', async () => {
  const supplied = new Set([...(await transportVars()), ...meVars(), ...PROVIDED, ...defined(smbPlay(ME))]);
  const unknown = [...referenced(smbPlay(ME))].filter((n) => !supplied.has(n));
  assert.deepEqual(unknown, [], `me_agent.yml reads variables nobody sets: ${unknown.join(', ')}`);
});

test('every variable the Nessus SMB play reads is one the backend sends, or one the play defines', async () => {
  const supplied = new Set([...(await transportVars()), ...nessusVars(), ...PROVIDED, ...defined(smbPlay(NESSUS))]);
  const unknown = [...referenced(smbPlay(NESSUS))].filter((n) => !supplied.has(n));
  assert.deepEqual(unknown, [], `nessus_agent.yml reads variables nobody sets: ${unknown.join(', ')}`);
});

test('a typo in a variable name would be caught, and named', async () => {
  const supplied = new Set([...(await transportVars()), ...meVars(), ...PROVIDED]);
  const broken = smbPlay(ME).replace(/me_windows_binaries/g, 'me_windows_binarise');
  const unknown = [...referenced(broken)].filter((n) => !supplied.has(n) && !defined(broken).has(n));
  assert.deepEqual(unknown, ['me_windows_binarise'], 'the check must notice a name nobody sets, and only that one');
});

test('each call of the SMB helper is guarded, so its "ok": false becomes an AGENT_ERROR sentence', () => {
  for (const [name, text] of PLAYBOOKS) {
    const play = smbPlay(text);
    const all = tasks(play);
    const helpers = all.filter((t) => /argv:\s*"\{\{ deploy \+/.test(t));
    assert.ok(helpers.length >= 4, `${name}: the folder, the copy, the install and the check are each a task of their own`);
    for (const task of helpers) {
      const label = `${name}: ${nameOf(task)}`;
      const reg = task.match(/register:\s*([A-Za-z_][A-Za-z0-9_]*)/);
      assert.ok(reg, `${label}: a helper call must register its result`);
      assert.match(task, /failed_when:\s*false/, `${label}: the helper's own exit code must not end the run - the guard reads its JSON`);
      // Two helper calls answer for themselves instead: the retry loop (its own task reads every result) and the version
      // read, whose result the report line defaults. Everything else must be followed by an AGENT_ERROR guard that reads it.
      if (/^\s+until:/m.test(task)) continue;
      if (new RegExp(`${reg[1]}\\.rc \\| default\\(`).test(play)) continue;
      const i = all.indexOf(task);
      // A looped helper call registers one result per candidate, so its guard loops over <register>.results instead of reading .rc.
      const reads = new RegExp(`${reg[1]}\\.(rc|results)\\b`);
      const guard = all.slice(i + 1, i + 3).find((t) => /ansible\.builtin\.fail/.test(t) && /AGENT_ERROR:/.test(t) && reads.test(t));
      assert.ok(guard, `${label}: no AGENT_ERROR guard reads ${reg[1]}`);
    }
  }
});

// ---- the result line ----------------------------------------------------------------------------------------------------------

test('the ManageEngine SMB play prints a result line the backend can parse, whatever the asset says', () => {
  const marker = markerOf('meAnsibleService.js');
  const re = resultRe(marker);
  const lines = renderings(smbPlay(ME), marker);
  assert.ok(lines.length >= 8, 'every combination of binary and service state is covered');
  for (const line of lines) {
    const m = line.match(re);
    assert.ok(m && m[0] === line, `the backend would not read all of "${line}"`);
    const detail = Object.fromEntries(m[3].split(';').map((x) => x.split('=')));
    assert.deepEqual(Object.keys(detail), ['binary', 'binidx', 'service', 'svcidx'], line);
    assert.ok(['found', 'notfound'].includes(detail.binary), line);
    assert.ok(SERVICE_STATES.includes(detail.service), line);
    assert.match(detail.binidx, /^[0-9]+$/, line);
    assert.match(detail.svcidx, /^[0-9]+$/, line);
  }
  // present/missing and binary=found/notfound are the same answer twice, so they have to be asked of the same thing.
  const [presence, binary] = [...reportTemplate(smbPlay(ME), marker).matchAll(/\{\{([\s\S]*?)\}\}/g)].slice(0, 2);
  assert.deepEqual(namesIn(presence[1]).sort(), namesIn(binary[1]).sort(), 'the report could say "present" with "binary=notfound"');
});

test('the Nessus SMB play prints a result line the backend can parse, version or no version', () => {
  const marker = markerOf('nessusAnsibleService.js');
  const re = resultRe(marker);
  const lines = renderings(smbPlay(NESSUS), marker);
  assert.ok(lines.length >= 4);
  for (const line of lines) {
    const m = line.match(re);
    assert.ok(m && m[0] === line, `the backend would not read all of "${line}"`);
    assert.ok(['present', 'missing'].includes(m[1]), line);
  }
  assert.ok(lines.includes('NESSUS_RESULT|present|10.8.3'), `the usual line is not among ${lines.join(' / ')}`);
});

test('a Nessus agent whose version could not be read is present with an empty version, not missing', () => {
  const marker = markerOf('nessusAnsibleService.js');
  for (const [label, play] of [['over SSH', sshPlay(NESSUS)], ['over SMB', smbPlay(NESSUS)]]) {
    const lines = renderings(play, marker);
    assert.ok(lines.includes('NESSUS_RESULT|present|'), `${label}: "installed, version unread" must still read as present, got ${lines.join(' / ')}`);
    // The stat just before it proved nessuscli.exe is there, so the version read must have no say in present / missing.
    const presence = reportTemplate(play, marker).match(/\{\{([\s\S]*?)\}\}/)[1];
    assert.match(presence, /cli_after/, `${label}: presence must be the answer the file check gave`);
    assert.doesNotMatch(presence, /ver_after|\bversion\b|\brc\b/, `${label}: the version must not decide whether the agent is there`);
  }
});

test('meAnsibleService turns the report line back into the path and service name the page shows', async () => {
  const sent = me.deployVars(meCfg, 'verify', { os: 'windows', location: 'Burlington' });
  const [firstBin, secondBin] = sent.me_windows_binaries;
  const [firstSvc, secondSvc] = sent.me_windows_services;
  assert.ok(secondBin && secondSvc, 'both ManageEngine builds must be sent to the playbook');

  // The newer build answered: index 1 of each list the backend itself sent.
  let r = await meDetail('windows', { binary: 'found', binidx: '1', service: 'running', svcidx: '1' });
  assert.equal(r.kind, 'present');
  assert.deepEqual(r.detail, { binary: { path: secondBin, found: true }, service: { name: secondSvc, state: 'running' } });
  // The original build answered.
  r = await meDetail('windows', { binary: 'found', binidx: '0', service: 'running', svcidx: '0' });
  assert.deepEqual(r.detail, { binary: { path: firstBin, found: true }, service: { name: firstSvc, state: 'running' } });
  // No index at all (the Linux play sends none): the first candidate is meant.
  r = await meDetail('windows', { binary: 'found', service: 'running' });
  assert.equal(r.detail.binary.path, firstBin);
  assert.equal(r.detail.service.name, firstSvc);
  // The shape the frontend reads must not change: one string each, not a list.
  assert.deepEqual(Object.keys(r.detail), ['binary', 'service']);
  assert.deepEqual(Object.keys(r.detail.binary), ['path', 'found']);
  assert.deepEqual(Object.keys(r.detail.service), ['name', 'state']);
  assert.equal(typeof r.detail.binary.path, 'string');
  assert.equal(typeof r.detail.service.name, 'string');
  // A binary with a service that is not running is a failed check, and the message names the candidate that was found.
  r = await meDetail('windows', { binary: 'found', binidx: '1', service: 'stopped', svcidx: '1' });
  assert.equal(r.kind, 'failed');
  assert.ok(r.msg.includes(secondSvc), `the message must name the service that answered: ${r.msg}`);
  assert.equal(r.detail.service.state, 'stopped');
});

/** Run meAnsibleService.runAsset against a stubbed transport, so only its handling of the playbook's detail is exercised. */
async function meDetail(osName, detail) {
  const real = { probe: wt.internals.probe, runPlaybook: wt.internals.runPlaybook };
  wt.internals.probe = async () => true;
  wt.internals.runPlaybook = async () => ({ kind: 'present', version: null, detail, log: '' });
  try { return await me.runAsset({ host: '10.0.0.9', os: osName, username: 'administrator', location: 'Burlington' }, 'pw', meCfg, 'verify'); }
  finally { Object.assign(wt.internals, real); }
}

// ---- the linking key ------------------------------------------------------------------------------------------------------------

test('no command carrying the Tenable linking key is ever an argument of the SMB helper', () => {
  const play = smbPlay(NESSUS);
  const carriers = secretCarriers(play);
  assert.ok(carriers.has('install_cmd_msi') && carriers.has('link_cmd'), `the two commands built from the key must be seen as carriers, got ${[...carriers].join(', ')}`);
  // Over SMB the helper is a process on THIS server, so anything in its argv is in this server's process list for the whole run.
  for (const m of play.matchAll(/^\s+argv:\s*(.+)$/gm)) {
    for (const c of carriers) assert.equal(m[1].includes(c), false, `${c} must not be in a helper argv: ${m[1].trim()}`);
  }
  assert.match(play, /'--cmd-file=' ~ cmd_file/, 'a command carrying the key is handed over in a file');
});

test('every task that writes a command carrying the linking key is no_log and 0600, and deletes it again', () => {
  const play = smbPlay(NESSUS);
  const all = tasks(play);
  const carriers = secretCarriers(play);
  const writers = all.filter((t) => /ansible\.builtin\.copy/.test(t) && [...carriers].some((c) => t.includes(c)));
  assert.equal(writers.length, 2, 'the .msi install command and the .exe link command are each written to a file');
  for (const task of writers) {
    const label = `nessus_agent.yml: ${nameOf(task)}`;
    assert.match(task, /no_log:\s*true/, `${label}: a task holding the linking key must not be logged`);
    assert.match(task, /mode:\s*"0600"/, `${label}: only this server's service user may read it`);
    assert.match(task, /dest:\s*"\{\{ cmd_file \}\}"/, label);
  }
  // The file is removed by its own play, not only by the backend deleting the run folder.
  const removers = all.filter((t) => /state:\s*absent/.test(t) && t.includes('cmd_file'));
  assert.equal(removers.length, 2, 'each command file is removed again by the task after the one that uses it');
  assert.match(play, /cmd_file: "\{\{ win_password_file \| dirname \}\}\//, "the command file lives in the run's own 0700 folder");
});

test('the Windows-over-SSH tasks that carry the linking key are no_log, and fail on the exit code alone', () => {
  const all = tasks(sshPlay(NESSUS));
  const secret = all.filter((t) => t.includes('nessus_linking_key'));
  assert.equal(secret.length, 2, 'the msiexec install and the nessuscli link are the two tasks that carry the key');
  for (const task of secret) {
    const label = `nessus_agent.yml over SSH: ${nameOf(task)}`;
    assert.match(task, /no_log:\s*true/, label);
    // no_log hides the whole result, so the task cannot report its own failure; a later task reads the exit code, which is safe to print.
    assert.match(task, /failed_when:\s*false/, `${label}: a no_log task must not end the run with nothing to show`);
    const reg = task.match(/register:\s*([A-Za-z_][A-Za-z0-9_]*)/)[1];
    const guard = all.find((t) => /ansible\.builtin\.fail/.test(t) && t.includes(`${reg}.rc`));
    assert.ok(guard, `${label}: no later task fails on ${reg}.rc`);
    assert.equal(guard.includes('stdout') || guard.includes('stderr'), false, `${label}: the output of a no_log task cannot be quoted`);
  }
});

// ---- the install process, on both Windows paths -----------------------------------------------------------------------------------

test('a reboot-pending installer is a success on every Windows path', () => {
  for (const [label, play] of WINDOWS_PLAYS) {
    // 1641 ("a reboot was started") and 3010 ("a reboot is needed") both mean the agent is installed.
    assert.match(play, /not in \[0, 1641, 3010\]/, `${label}: the installer check must treat 1641 and 3010 as successes`);
    for (const m of play.matchAll(/^\s+(?:when|changed_when|failed_when):\s*(.*\brc\b.*(?:1641|3010).*)$/gm)) {
      assert.ok(m[1].includes('0') && m[1].includes('1641') && m[1].includes('3010'), `${label}: an exit-code check lists only some of them: ${m[1].trim()}`);
    }
  }
});

test('every Windows install waits for the agent SERVICE, then sets it to automatic and starts it', () => {
  for (const [label, play] of WINDOWS_PLAYS) {
    const all = tasks(play);
    const wait = all.find((t) => /Wait for the agent service to appear/.test(nameOf(t) || ''));
    assert.ok(wait, `${label}: an exit code of 0 does not prove the install worked - the service appearing does`);
    const retries = Number((wait.match(/retries:\s*(\d+)/) || [])[1]);
    const delay = Number((wait.match(/delay:\s*(\d+)/) || [])[1]);
    assert.ok(retries >= 1 && delay >= 1, `${label}: the service is read once, not waited for (retries ${retries}, delay ${delay})`);
    // A silent install takes its time registering the service, so the wait has to be worth having.
    assert.ok(retries * delay >= 30, `${label}: the wait is only ${retries * delay}s`);
    assert.match(wait, /ignore_errors:\s*true/, `${label}: running out of retries must be reported by the next task, not by Ansible's own wording`);
    const i = all.indexOf(wait);
    const after = all.slice(i + 1).find((t) => /ansible\.builtin\.fail/.test(t) && /AGENT_ERROR:/.test(t));
    assert.ok(after && /did not appear/.test(after), `${label}: nothing says the service never appeared`);
    // win_service over SSH, "sc.exe config <name> start= auto" over SMB - the latter is built in the play's vars block.
    assert.ok(/start_mode:\s*auto/.test(play) || /start= auto/.test(play), `${label}: the service is never set to start automatically`);
    assert.ok(/state:\s*started/.test(play) || /sc\.exe start/.test(play), `${label}: the service is never started`);
  }
});

test('every Windows install confirms the setup file really arrived before running it', () => {
  for (const [label, play] of WINDOWS_PLAYS) {
    const all = tasks(play);
    const confirm = all.findIndex((t) => /Confirm the setup file arrived/.test(nameOf(t) || ''));
    assert.ok(confirm >= 0, `${label}: nothing checks that the copy landed`);
    const copy = all.findIndex((t) => /Copy the setup file|Copy the setup files/.test(nameOf(t) || ''));
    assert.ok(copy >= 0 && copy < confirm, `${label}: the check must come after the copy`);
    const guard = all[confirm + 1];
    assert.match(guard, /ansible\.builtin\.fail/, `${label}: the check must be able to stop the install`);
    assert.match(guard, /AGENT_ERROR: The setup file was not copied to \{\{ setup_path \}\}/, label);
    const install = all.findIndex((t) => /Install|Run the installer/.test(nameOf(t) || ''));
    assert.ok(install > confirm, `${label}: the installer must not run before the file is known to be there`);
  }
});

test('ManageEngine refuses to install on a host that still calls itself localhost.localdomain', () => {
  for (const [label, play] of [['me_agent.yml over SSH', sshPlay(ME)], ['me_agent.yml over SMB', smbPlay(ME)]]) {
    const all = tasks(play);
    const ask = all.findIndex((t) => /Read the name the asset calls itself/.test(nameOf(t) || ''));
    assert.ok(ask >= 0, `${label}: the live name is what counts, not the one on the asset record`);
    const stop = all.find((t) => /ansible\.builtin\.fail/.test(t) && /msg:[^\n]*localhost\.localdomain/.test(t));
    assert.ok(stop, `${label}: nothing stops an install on an unnamed host`);
    // The agent enrolls under the machine's own name, so every unnamed host would collide. The condition itself has to be
    // the comparison - a task that still carries the sentence but can no longer fire is the bug this guards against.
    const when = stop.match(/^\s+when:\s*(.+)$/m);
    assert.ok(when, `${label}: the stop has no condition at all`);
    assert.ok(when[1].includes('localhost.localdomain'), `${label}: the condition must read the name the host just gave, not "${when[1].trim()}"`);
    assert.ok(when[1].includes('asset_name'), `${label}: it must be the live name, not something else`);
    assert.ok(all.indexOf(stop) > ask, `${label}: the name must be read before it is judged`);
    const install = all.findIndex((t) => /Run the installer|Install/.test(nameOf(t) || ''));
    assert.ok(install > all.indexOf(stop), `${label}: the installer must not have run already`);
  }
});

test('an install removes only the setup file it copied in, and never the destination folder', () => {
  for (const [label, play] of WINDOWS_PLAYS) {
    const all = tasks(play);
    const remove = all.filter((t) => /Remove the setup file from the asset/.test(nameOf(t) || ''));
    assert.equal(remove.length, 1, `${label}: the setup file is removed exactly once`);
    // Over SSH the task names setup_path; over SMB it runs remove_cmd, which the play builds from setup_path.
    const fromSetupPath = [...varsFrom(play, 'setup_path')];
    assert.ok(fromSetupPath.some((v) => remove[0].includes(v)), `${label}: only the file this run copied in: ${remove[0]}`);
    // The folder is the one set in Install settings and may well hold other things, so nothing may delete it.
    for (const t of all.filter((x) => /state:\s*absent|remove_cmd|del \/f|rmdir|rd \/s/.test(x))) {
      assert.doesNotMatch(t, /dest_dir/, `${label}: ${nameOf(t)} must not delete the destination folder`);
    }
    assert.doesNotMatch(play, /rmdir|rd \/s|state:\s*directory[\s\S]{0,40}absent/, `${label}: nothing may remove the destination folder`);
    // A failed install deliberately leaves the installer behind to look at, so the removal comes after every guard.
    const idx = all.indexOf(remove[0]);
    assert.ok(all.slice(0, idx).some((t) => /AGENT_ERROR:/.test(t) && /installer/.test(t)), `${label}: the installer's own guard must come first`);
    assert.ok(all.slice(0, idx).some((t) => /AGENT_ERROR:/.test(t) && /service/.test(t)), `${label}: the service guard must come first too`);
  }
});

test('a Windows Installer package installs and links in one call; a setup program is linked with nessuscli', () => {
  for (const [label, play] of [['nessus_agent.yml over SSH', sshPlay(NESSUS)], ['nessus_agent.yml over SMB', smbPlay(NESSUS)]]) {
    const found = play.match(/msiexec\.exe \/i[^\n]*/);
    assert.ok(found, `${label}: no msiexec call`);
    const msi = found[0].replace(/\\"/g, '"');   // the command sits inside a YAML double-quoted scalar
    for (const prop of ['NESSUS_GROUPS="{{ nessus_groups }}"', 'NESSUS_SERVER=', 'NESSUS_KEY="{{ nessus_linking_key }}"', '/qn', '/norestart']) {
      assert.ok(msi.includes(prop), `${label}: msiexec is missing ${prop}: ${msi}`);
    }
    assert.ok(msi.includes('{{ nessus_manager_host }}:{{ nessus_manager_port }}'), `${label}: the manager is not named: ${msi}`);
    // A setup program is its own installer and knows nothing of Tenable, so it is linked afterwards with nessuscli.
    const link = play.split('\n').find((l) => /nessus_cli/.test(l) && /\bagent\b/.test(l) && /\blink\b/.test(l));
    assert.ok(link, `${label}: a setup program still has to be linked afterwards`);
    for (const part of ['nessus_linking_key', 'nessus_manager_host', 'nessus_manager_port', 'nessus_groups']) {
      assert.ok(link.includes(part), `${label}: the link command does not pass ${part}: ${link.trim()}`);
    }
    // Linking inside the msiexec call means the key is never written on the asset, so an .msi must not reach the link step.
    const linkTasks = tasks(play).filter((t) => /^Link the agent/.test(nameOf(t) || ''));
    assert.ok(linkTasks.length >= 1, `${label}: no task links the agent`);
    assert.ok(linkTasks.some((t) => /when:\s*not \(is_msi \| bool\)/.test(t)), `${label}: linking must be skipped for a Windows Installer package`);
    assert.equal(linkTasks.some((t) => /when:\s*is_msi \| bool/.test(t)), false, `${label}: an .msi must not be linked a second time`);
  }
});

test('the README warns that the folder an installer is run from must not be writable by anyone', () => {
  // The setup file is run as LocalSystem out of a folder whoever configures this chose. Nothing here can set an ACL on a
  // remote host, so the only mitigation is saying so where the person choosing the folder will read it - which makes the
  // sentence part of the fix, and worth a test.
  const readme = fs.readFileSync(path.resolve(__dirname, '../../README.md'), 'utf8');
  const section = readme.split('\n').find((l) => /\*\*Nessus install\*\*/.test(l));
  assert.ok(section, 'the README no longer has the Nessus install section this reads');
  assert.match(section, /destination folder[\s\S]{0,160}not be writable by non-administrators/i, 'the README must warn about the staging folder');
  assert.match(section, /LocalSystem/, 'and say why: that is the account the installer runs as');
  // The whole-run cap and its override are what a sysadmin reaches for when a slow install is cut short.
  assert.match(section, /AGENT_RUN_TIMEOUT_MS/, 'the README must name the environment variable that moves the cap');
  assert.match(section, new RegExp(`${runTimeoutMs() / 60000}-minute cap`), 'and the default it replaces');
});

test('the SMB plays fit inside the whole-run cap, and no step runs without one', () => {
  delete process.env.AGENT_RUN_TIMEOUT_MS;
  const cap = runTimeoutMs() / 1000;
  for (const [name, text] of PLAYBOOKS) {
    const play = smbPlay(text);
    for (const task of tasks(play).filter((t) => /'exec'/.test(t))) {
      assert.match(task, /'--timeout=\d+'/, `${name}: ${nameOf(task)} runs a command with no time limit`);
    }
    const steps = [...play.matchAll(/'--timeout=(\d+)'/g)].map((m) => +m[1]);
    assert.ok(steps.length >= 4, `${name}: the SMB play has only ${steps.length} timed steps`);
    const waits = [...play.matchAll(/retries:\s*(\d+)\s*\n\s*delay:\s*(\d+)/g)].map((m) => +m[1] * +m[2]);
    // Every step is counted, the mutually exclusive .msi and .exe branches included, so this over-states any single run:
    // passing it is strictly stronger than the real worst case fitting.
    const budget = [...steps, ...waits].reduce((a, b) => a + b, 0);
    assert.ok(budget <= cap, `${name}: its steps add up to ${budget}s, more than the ${cap}s the runner allows - raise AGENT_RUN_TIMEOUT_MS's default or shorten a step`);
    assert.ok(Math.max(...steps) < cap, `${name}: one step alone may not use the whole cap`);
    // The arithmetic is written above the play, so the next person to change a step can redo it.
    assert.match(text, /Step budget\./, `${name}: the SMB play must say how its steps add up`);
  }
});

test('every network operation of the SMB helper is bounded, so a host that goes quiet fails its own step', () => {
  // win_deploy.py's own default is 120s per operation. Left alone, a host that accepts the connection and then stops answering
  // holds every step of the play for minutes, and the whole run ends in the runner's kill instead of a sentence.
  for (const [name, text] of PLAYBOOKS) {
    const deployList = smbPlay(text).match(/^\s+deploy:\n((?:\s+(?:- .*|#.*)\n)+)/m);
    assert.ok(deployList, name + ': the deploy list was not found');
    const m = deployList[1].match(/- "--timeout=(\d+)"/);
    assert.ok(m, name + ': the helper is called without --timeout');
    assert.ok(Number(m[1]) <= 30, name + ': --timeout=' + m[1] + ' is too long to bound a step');
  }
});

test('ManageEngine over SMB asks for BOTH service names in one call, so neither is watched for less than the whole minute', () => {
  // Ansible retries a loop one item at a time: the first name was polled for 30s and the second only after that, so an agent
  // registering under the first name at second 40 was reported as never having appeared.
  const play = smbPlay(ME);
  const wait = tasks(play).find((t) => /Wait for the agent service to appear/.test(nameOf(t) || ''));
  assert.ok(wait);
  assert.equal(/^\s+loop:/m.test(wait), false, 'a loop polls one name at a time');
  assert.match(wait, /'service'\] \+ \(me_windows_services \| map\('regex_replace', '\^', '--name='\) \| list\)/, 'every name is given to the helper at once');
  assert.ok(Number(wait.match(/retries:\s*(\d+)/)[1]) * Number(wait.match(/delay:\s*(\d+)/)[1]) >= 60, 'a whole minute, as over SSH');
  // The guard that follows tells a helper that could not run apart from a service that is really absent.
  const guard = tasks(play).find((t) => /Stop if the agent service did not appear/.test(nameOf(t) || ''));
  assert.match(guard, /svc_wait\.rc != 0 or not \(svc_wait\.stdout \| from_json\)\.ok or \(svc_wait\.stdout \| from_json\)\.state == 'notfound'/);
  assert.match(guard, /could not be read on the asset: ' ~ why/, 'a helper that could not run is not blamed on the asset');
  assert.match(guard, /no agent service appeared on the asset within a minute/);
});

test('ManageEngine over SMB checks that sc.exe started the service, then waits for it to be Running', () => {
  const play = smbPlay(ME);
  const all = tasks(play);
  const refused = all.find((t) => /Stop if the agent service refused to start/.test(nameOf(t) || ''));
  assert.ok(refused, 'the Nessus play already checks sc.exe\'s exit code; the ManageEngine play did not');
  assert.match(refused, /\(svc_started\.stdout \| from_json\)\.rc not in \[0, 1056\]/);
  const running = all.find((t) => /Wait for the agent service to be running/.test(nameOf(t) || ''));
  assert.ok(running, 'sc.exe start returns at START_PENDING, so a good install was reported as start_pending');
  assert.match(running, /\(svc_running\.stdout \| from_json\)\.state == 'running'/);
  assert.ok(all.indexOf(running) > all.indexOf(refused));
});

test('what a step could not clean up on the asset is printed whether the run went on or stopped', () => {
  // The helper puts it in a "cleanup" field. No task read it, so a temporary Windows service left on a customer's server
  // came back to nobody. An always section runs after a failing guard as well as after the last step.
  for (const [name, text] of PLAYBOOKS) {
    const play = smbPlay(text);
    assert.match(play, /^\s+always:\s*$/m, name + ': no always section');
    const note = tasks(play).find((t) => /Say what could not be cleaned up on the asset/.test(nameOf(t) || ''));
    assert.ok(note, name + ': nothing says what was left behind');
    assert.match(note, /selectattr\('cleanup', 'defined'\)/);
    assert.match(note, /rejectattr\('cleanup', 'equalto', 'ok'\)/);
    assert.match(note, /AGENT_CLEANUP: \{\{ left \| join\(' '\) \}\}/);
    assert.match(note, /when: left \| length > 0/);
    // Only results that were really registered are read: a step that never ran has no stdout, and ansible's undefined is strict.
    assert.match(note, /default\(\{\}\)/);
    assert.match(note, /selectattr\('stdout', 'defined'\) \| selectattr\('rc', 'equalto', 0\)/);
    // Every exec of the play is among the results it reads.
    const registered = [...play.matchAll(/argv: "\{\{ deploy \+ \['exec'[^\n]*\n\s+register: (\w+)/g)].map((m) => m[1]).filter((r) => !['ver_after'].includes(r));
    assert.ok(registered.length >= 3, name + ': found only ' + registered.join(','));
    for (const r of registered) assert.ok(note.includes(r + ' | default({})'), name + ': the clean-up report of ' + r + ' is never read');
  }
});

test('the Nessus Linux report decides "present" from nessuscli answering, as the Windows plays do', () => {
  const linux = playFor(NESSUS, 'linux');
  const report = tasks(linux).find((t) => /Report/.test(nameOf(t) || ''));
  assert.match(report, /'present' if agent_after\.rc == 0 else 'missing'/);
  assert.equal(/'present' if agent_after\.rc == 0 and/.test(report), false, 'a -v banner that does not parse is not a missing agent');
});

test('removing a command file from this server cannot abort the play before the guard that explains the failure', () => {
  const play = smbPlay(NESSUS);
  for (const title of ['Remove the install command from this server', 'Remove the link command from this server']) {
    const t = tasks(play).find((x) => nameOf(x) === title);
    assert.ok(t, title);
    assert.match(t, /failed_when: false/, title);
  }
});

test('a run the runner had to kill says so in a sentence, and names what may be left on the asset', async () => {
  delete process.env.AGENT_RUN_TIMEOUT_MS;
  try {
    stubError = Object.assign(new Error('Command failed: ansible-playbook -i /tmp/x/inventory.ini x.yml -e @/tmp/x/vars.json'), { killed: true, signal: 'SIGTERM', code: null });
    const r = await runPlaybook({ playbook: 'x.yml', marker: 'X', vars: {}, smb: true, asset: WIN });
    assert.equal(r.kind, 'failed');
    assert.match(r.msg, /The run did not finish within 20 minutes and was stopped/);
    assert.match(r.msg, /may still hold the setup file or a temporary Windows service/);
    assert.match(r.msg, /raise AGENT_RUN_TIMEOUT_MS/);
    assert.equal(/Command failed|ansible-playbook|vars\.json/.test(r.msg), false, 'no command line in the message');

    // Overflowing the output buffer also kills the child, but it is a different failure and keeps its own wording.
    stubError = Object.assign(new Error('stdout maxBuffer length exceeded'), { killed: true, code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
    const o = await runPlaybook({ playbook: 'x.yml', marker: 'X', vars: {}, smb: true, asset: WIN });
    assert.equal(/did not finish within/.test(o.msg), false, o.msg);
  } finally { stubError = null; }
});

test('a folder the run creates is locked to administrators before the installer is copied into it', () => {
  // A new folder under C:\ inherits "Authenticated Users: Modify", and the installer is run from it as LocalSystem.
  for (const [name, text] of PLAYBOOKS) {
    const all = tasks(smbPlay(text));
    const lock = all.find((t) => nameOf(t) === 'Lock the new destination folder to administrators');
    assert.ok(lock, name + ': nothing locks the new destination folder');
    assert.match(lock, /icacls/);
    assert.match(lock, /\/inheritance:r/, 'inherited permissions are removed, not added to');
    assert.match(lock, /\*S-1-5-32-544:\(OI\)\(CI\)F/, 'administrators, by SID so it works in any language');
    assert.match(lock, /\*S-1-5-18:\(OI\)\(CI\)F/, 'and SYSTEM, which runs the installer');
    assert.match(lock, /when: \(dest_dir\.stdout \| from_json\)\.created/, 'only a folder THIS run created: an existing one is the administrator\'s to secure');
    assert.match(lock, /'--timeout=\d+'/);
    const create = all.findIndex((t) => /Create the destination folder/.test(nameOf(t) || ''));
    const copy = all.findIndex((t) => /Copy the setup file from/.test(nameOf(t) || ''));   // not the block of the same start, which comes first
    const at = all.indexOf(lock);
    assert.ok(create < at && at < copy, name + ': the folder is locked after it is made and before the setup file goes in');
    const say = all.find((t) => nameOf(t) === 'Say so if the new destination folder could not be locked down');
    assert.ok(say, name + ': a failed lock-down is passed over in silence');
    assert.match(say, /AGENT_NOTE:/);
    assert.match(say, /dest_locked is not skipped and/, 'a skipped lock-down has no result to read');
  }
});

test('a domain is held to the same rules as the username and password, because the plays put it into --domain=', async () => {
  for (const domain of ["{{ lookup('pipe','id') }}", '{%x%}', 'CORP; whoami', 'a b', 'x'.repeat(65)]) {
    capture = null;
    const r = await runPlaybook({ playbook: 'x.yml', marker: 'X', vars: {}, smb: true, asset: { ...WIN, domain } });
    assert.equal(r.kind, 'failed', domain);
    assert.equal(capture, null, 'ansible-playbook must not be started with this domain: ' + domain);
  }
  assert.equal((await run({ smb: true, asset: { ...WIN, domain: 'corp.local' } })).vars.win_target_domain, 'corp.local');
  assert.equal((await run({ smb: true, asset: { ...WIN, domain: '' } })).vars.win_target_domain, '');
});

test('the README no longer claims the linking key is never written on the asset', () => {
  const readme = fs.readFileSync(path.resolve(__dirname, '../../README.md'), 'utf8');
  assert.equal(/never written on the asset at all/.test(readme), false, 'over SMB the key is in the batch file the helper writes into C:\\Windows\\Temp');
  assert.match(readme, /AGENT_CLEANUP/, 'the clean-up report is said to be in the run log, under the name the play prints');
  assert.match(readme, /--timeout=20/);
});

// ---- rendering the report line ---------------------------------------------------------------------------------------------------

/** The msg: of the play's report task, Jinja and all. */
function reportTemplate(playText, marker) {
  const task = tasks(playText).find((t) => t.includes(`${marker}|`));
  assert.ok(task, `the play has no task printing ${marker}`);
  const template = task.match(/msg:\s*"(.*)"\s*$/m);
  assert.ok(template, `the ${marker} line is not a plain msg: "..." any more`);
  return template[1];
}
/** Every line the play's report task can print: each {{ }} replaced by each value it can produce. */
function renderings(playText, marker) {
  const template = reportTemplate(playText, marker);
  let lines = [template];
  for (const m of template.matchAll(/\{\{([\s\S]*?)\}\}/g)) {
    const values = valuesOf(m[1]);
    assert.ok(values, `this test cannot tell what "${m[1].trim()}" prints: extend valuesOf()`);
    lines = lines.flatMap((line) => values.map((v) => line.replace(m[0], v)));
  }
  return lines;
}
/** What one expression of the report line can come out as. */
function valuesOf(expr) {
  const literals = [...new Set([...expr.matchAll(/'((?:[^'\\]|\\.)*)'/g)].map((m) => m[1]).filter((s) => !/^[0-9.]*$/.test(s) || s === ''))];
  if (literals.length) return literals;
  if (/_idx\b/.test(expr)) return ['0', '1'];                        // which candidate answered, as its position in the list
  if (/\.state\b|\bsvc_state\b/.test(expr)) return SERVICE_STATES;   // straight from the helper's service query
  if (/\bversion\b/.test(expr)) return ['10.8.3', ''];               // nessuscli -v, or nothing when it could not be read
  return null;
}

test('a failure of a LOOPED task is read too: the playbook\'s own sentence reaches the page, not the raw ansible-playbook command line', () => {
  // A task with a loop prints "failed: [target] (item=...) => {...}" for each failing item and never a "fatal:" summary line.
  const { failureText, failure } = require('../src/services/ansibleRunner');
  const looped = 'TASK [Stop if the asset could not be read]\n'
    + 'failed: [target] (item=C:\\\\Program Files (x86)\\\\ManageEngine\\\\UEMS_Agent\\\\bin\\\\dcagentservice.exe) => {"ansible_loop_var": "item", "changed": false, '
    + '"item": {"msg": "inner text of the item"}, "msg": "AGENT_ERROR: 192.168.30.191 rejected the credentials for \\"administrator\\"."}\n';
  assert.equal(failureText(looped), 'AGENT_ERROR: 192.168.30.191 rejected the credentials for "administrator".');
  assert.equal(failure(failureText(looped)).msg, '192.168.30.191 rejected the credentials for "administrator".');
  // The plain form still works, and a line that is not a failure says nothing.
  assert.equal(failureText('fatal: [target]: FAILED! => {"changed": false, "msg": "plain failure"}\n'), 'plain failure');
  assert.equal(failureText('fatal: [target]: UNREACHABLE! => {"msg": "ssh: connect to host 10.0.0.1 port 22: Connection refused", "unreachable": true}\n'), 'ssh: connect to host 10.0.0.1 port 22: Connection refused');
  assert.equal(failureText('ok: [target] => {"msg": "AGENT_CLEANUP: ok"}\n'), null);
  // The playbook's sentence wins over an earlier message of some other task in the same dump.
  assert.equal(failureText('fatal: [target]: FAILED! => {"msg": "first"}\nfailed: [target] (item=x) => {"msg": "AGENT_ERROR: second"}\n'), 'AGENT_ERROR: second');
});

test('a Verify never runs an elevated command on the asset: the Nessus version is read only by an install', () => {
  // The read creates a temporary Windows service (a PsExec-style start) - noise on every asset of a Verify, and nothing a read needs.
  const play = smbPlay(NESSUS);
  const read = tasks(play).find((t) => nameOf(t) === 'Read the agent version');
  assert.ok(read, 'the version read is gone');
  assert.match(read, /when: nessus_mode == 'install' and \(cli_after\.stdout \| from_json\)\.exists/);
  // What the read could not clean up is still reported.
  const note = tasks(play).find((t) => nameOf(t) === 'Say what could not be cleaned up after reading the version');
  assert.ok(note, 'nothing reports what the version read left behind');
  assert.match(note, /AGENT_CLEANUP: \{\{ left \}\}/);
  assert.match(note, /\(ver_after\.rc \| default\(1\)\) == 0/);
  // ManageEngine's Verify has no exec at all: every exec of its play sits inside the block that only an install enters.
  const me = smbPlay(ME);
  const open = me.search(/when: me_mode == 'install' and not \(bin_before_found \| bool\)\n\s+block:/);
  const close = me.search(/^\s+always:\s*$/m);
  assert.ok(open >= 0 && close > open, 'the install block of the ManageEngine SMB play was not found');
  const execs = [...me.matchAll(/argv: "\{\{ deploy \+ \['exec'/g)].map((m) => m.index);
  assert.ok(execs.length >= 5, 'found only ' + execs.length + ' exec calls');
  for (const at of execs) assert.ok(at > open && at < close, 'an ME exec outside the install block, which a Verify could reach');
});

test('the two Windows paths report a service in the same words, whichever of them reached the asset', () => {
  const { stateText } = require('../src/services/meAnsibleService');
  for (const [sshWord, smbWord, text] of [['startpending', 'start_pending', 'starting'], ['stoppending', 'stop_pending', 'stopping'], ['pausepending', 'pause_pending', 'pausing'], ['continuepending', 'continue_pending', 'resuming']]) {
    assert.equal(stateText(sshWord), text);
    assert.equal(stateText(smbWord), text);
  }
  assert.equal(stateText('running'), 'running');
  assert.equal(stateText('notfound'), 'not found');
  assert.equal(stateText('something_new'), 'something_new', 'an unknown state is shown as it came');
});

// ---- the Linux install steps of the reference project -----------------------------------------------------------------------

test('a Linux ManageEngine install refuses a host called localhost.localdomain and installs tar first, before the setup files are copied', () => {
  const linux = playFor(ME, 'linux');
  const all = tasks(linux);
  const idx = (title) => all.findIndex((t) => nameOf(t) === title);
  const nameRead = idx('Read the name the asset calls itself'), refuse = idx('Stop if the asset has no name of its own');
  const tarLook = idx('Look for tar'), tarInstall = idx('Install tar when it is missing');
  const folder = idx('Create the destination folder'), copy = idx('Copy the setup files from the shared path on the server');
  for (const [label, i] of [['name read', nameRead], ['name guard', refuse], ['tar look', tarLook], ['tar install', tarInstall], ['folder', folder], ['copy', copy]]) assert.ok(i >= 0, `${label}: task missing`);
  assert.ok(nameRead < refuse && refuse < tarLook && tarLook < tarInstall && tarInstall < folder && folder < copy, 'the checks must come before anything is written on the asset');
  assert.match(all[nameRead], /hostname -f 2>\/dev\/null \|\| hostname/);
  assert.match(all[nameRead], /failed_when: false/);
  assert.match(all[refuse], /AGENT_ERROR: This asset still calls itself localhost\.localdomain/);
  assert.match(all[refuse], /\| trim \| lower\) == 'localhost\.localdomain'/);
  // The same sentence as the two Windows plays, so an unnamed host reads alike on every transport.
  const sentence = (t) => (t.match(/msg: "(AGENT_ERROR: This asset still calls itself[^"]*)"/) || [])[1];
  for (const [label, play] of WINDOWS_PLAYS.filter(([l]) => l.startsWith('me_agent'))) {
    const g = tasks(play).find((t) => nameOf(t) === 'Stop if the asset has no name of its own');
    assert.ok(g, label + ': guard missing');
    assert.equal(sentence(g), sentence(all[refuse]), label);
  }
  // tar is best effort: failing to install it must not stop an install the installer may still manage.
  assert.match(all[tarInstall], /ansible\.builtin\.package/);
  assert.match(all[tarInstall], /failed_when: false/);
  assert.match(all[tarInstall], /when: tar_before\.rc != 0/);
});

test('after a Linux ManageEngine install the service is read until it is active, and a Verify reads it once', () => {
  const linux = playFor(ME, 'linux');
  const read = tasks(linux).find((t) => nameOf(t) === 'Read the agent service');
  assert.ok(read, 'the service read is gone');
  assert.match(read, /retries: 6/);
  assert.match(read, /delay: 5/);
  // until is true at once for a Verify and for an asset that already had the agent, so only a fresh install waits.
  assert.match(read, /until: me_mode != 'install' or bin_before\.stat\.exists or \(svc\.stdout \| default\(''\)\) is search\('ActiveState=active'\)/);
  assert.match(read, /failed_when: false/, 'a service that never becomes active must be reported, not abort the play');
});

test('the Linux ManageEngine installer is run silently, and with -c so a session without a terminal does not abort it', () => {
  const { linuxInstallArgs } = me;
  assert.equal(linuxInstallArgs(''), '--silent -c');
  assert.equal(linuxInstallArgs('   '), '--silent -c');
  assert.equal(linuxInstallArgs('--silent'), '--silent -c');
  assert.equal(linuxInstallArgs('-s -v'), '-s -v -c');
  // -c is not added twice, and a word that merely ends in -c is not mistaken for it.
  assert.equal(linuxInstallArgs('--silent -c'), '--silent -c');
  assert.equal(linuxInstallArgs('-c --silent'), '-c --silent');
  assert.equal(linuxInstallArgs('x-c'), 'x-c -c');
  assert.equal(linuxInstallArgs('--cc'), '--cc -c');
  // The playbook gets the arguments through the validated variable and puts them after the installer.
  const linux = { os: 'linux', location: 'Burlington' };
  assert.equal(me.deployVars({ ...meCfg, linux_install_args: '' }, 'install', linux).me_linux_install_args, '--silent -c');
  assert.equal(me.deployVars(meCfg, 'install', linux).me_linux_install_args, '-s -c', 'what Install settings hold is kept, with -c after it');
  assert.equal(me.deployVars({ ...meCfg, linux_install_args: '--silent' }, 'install', { os: 'linux', location: 'Burlington' }).me_linux_install_args, '--silent -c');
  assert.equal(me.deployVars({ ...meCfg, linux_install_args: '-c' }, 'install', { os: 'linux', location: 'Burlington' }).me_linux_install_args, '-c');
  // What is saved is still checked first: an unsafe character never reaches the play, whatever is added to it.
  assert.throws(() => me.deployVars({ ...meCfg, linux_install_args: '--silent; reboot' }, 'install', { os: 'linux', location: 'Burlington' }), /unsupported characters/);
  assert.match(playFor(ME, 'linux'), /\{\{ me_linux_install_args \}\}/);
  // A Verify and the Windows install do not carry it.
  assert.equal('me_linux_install_args' in me.deployVars(meCfg, 'verify', { os: 'linux', location: 'Burlington' }), false);
  assert.equal('me_linux_install_args' in me.deployVars(meCfg, 'install', { os: 'windows', location: 'Burlington' }), false);
});

test('a Linux Nessus install refuses CentOS before anything is downloaded', () => {
  const all = tasks(playFor(NESSUS, 'linux'));
  const guard = all.findIndex((t) => nameOf(t) === 'Stop when the asset runs CentOS');
  const curl = all.findIndex((t) => nameOf(t) === 'Look for curl');
  const run = all.findIndex((t) => nameOf(t) === "Run Tenable's install command");
  assert.ok(guard >= 0 && curl > guard && run > curl, 'the CentOS guard must come before curl is looked for and before Tenable runs');
  assert.match(all[guard], /AGENT_ERROR: CentOS is not a supported system for the Nessus Agent/);
  assert.match(all[guard], /when: \(ansible_distribution \| default\(''\) \| lower\) == 'centos'/);
  assert.match(playFor(NESSUS, 'linux'), /gather_facts: true/, 'the guard reads ansible_distribution, which needs the facts');
});

test('a Linux Nessus install that fails on curl error 60 refreshes the CA certificates and runs Tenable\'s command once more', () => {
  const all = tasks(playFor(NESSUS, 'linux'));
  const at = (title) => all.findIndex((t) => nameOf(t) === title);
  const first = at("Run Tenable's install command"), refresh = at("Refresh the CA certificates when curl could not verify Tenable's certificate");
  const again = at("Run Tenable's install command again"), stop = at("Stop when Tenable's command failed");
  assert.ok(first >= 0 && refresh > first && again > refresh && stop > again, 'the order must be: run, refresh, run again, then decide');
  // Only that one failure triggers it, and only after the first run really failed.
  assert.match(all[refresh], /\(tenable\.rc \| default\(1\)\) != 0/);
  assert.match(all[refresh], /unable to get local issuer certificate\|SSL certificate problem/);
  assert.match(all[refresh], /ignorecase=true/);
  for (const pm of ['dnf reinstall -y ca-certificates', 'yum reinstall -y ca-certificates', 'apt-get install --reinstall -y ca-certificates', 'update-ca-trust extract', 'update-ca-certificates']) assert.ok(all[refresh].includes(pm), pm);
  assert.match(all[refresh], /failed_when: false/);
  // The second run is the first one again, including how it keeps the key off the command line and out of the log.
  const body = (t) => t.replace(/^\s*- name:.*$/m, '').replace(/register: \w+\n/, '').replace(/\n\s*when:.*$/m, '');
  assert.equal(body(all[again]), body(all[first]), 'the second run must be identical to the first apart from its name, register and when');
  assert.match(all[again], /no_log:\s*true/);
  assert.match(all[again], /stdin: 'header = "X-Key: \{\{ nessus_linking_key \}\}"'/);
  assert.match(all[again], /when: ca_refresh is defined and ca_refresh is not skipped/);
  // The key is never an argument of either run.
  for (const i of [first, again]) assert.equal(/--key|NESSUS_KEY|-H /.test(all[i]), false);
  // The decision uses the second run when there was one.
  assert.match(all[stop], /last: "\{\{ tenable_retry if \(tenable_retry is defined and tenable_retry is not skipped\) else tenable \}\}"/);
  assert.match(all[stop], /when: \(last\.rc \| default\(1\)\) != 0/);
});

test('the README describes the Linux steps taken from the reference project', () => {
  const readme = read(path.resolve(__dirname, '../../README.md'));
  for (const phrase of ['localhost.localdomain', 'tar', '--silent', 'CentOS', 'ca-certificates']) assert.ok(readme.includes(phrase), 'README does not mention ' + phrase);
  assert.match(readme, /Linux ManageEngine install/);
  assert.match(readme, /Linux Nessus install/);
});
