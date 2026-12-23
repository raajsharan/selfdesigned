// The ME / Nessus playbooks and the files a real run hands them. Ansible and a YAML parser are not available here, so the plays are
// read as text and the backend's side is driven for real, with child_process.execFile replaced. What this checks:
//   * each playbook has its Linux play and its Windows play (reached over WinRM, or over the asset's own OpenSSH Server);
//   * the INVENTORY file and the EXTRA-VARS file a run writes: the group the host is put in, and the WinRM / SSH connection settings;
//   * the Windows install runs elevated (become runas SYSTEM, as the reference project does it), and the installers are bounded (async);
//   * every variable a play reads is one the backend actually sends, or one the play defines or registers itself - this is what
//     catches a typo like me_windows_binarise;
//   * the report line the play prints still matches, whole, the regular expression the backend parses it with, and
//     meAnsibleService maps its binidx / svcidx back to the path and the service name the frontend reads;
//   * the install process itself: reboot-pending exit codes, waiting for the SERVICE, confirming the copy, refusing an unnamed
//     host, leaving the destination folder alone, the Tenable linking key kept out of logs, and the Linux steps of the reference project.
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
/** The service states a report line can carry (win_service_info's state names, with "start_pending" spelled the way PowerShell does), plus "not installed". */
const SERVICE_STATES = ['running', 'stopped', 'paused', 'start_pending', 'stop_pending', 'pause_pending', 'continue_pending', 'notfound'];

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
const windowsPlay = (text) => playFor(text, 'windows');
/** The Windows play of each playbook: [label, playText]. WinRM and SSH only differ in the inventory, so one play serves both. */
const WINDOWS_PLAYS = PLAYBOOKS.map(([name, text]) => [`${name} (Windows play)`, windowsPlay(text)]);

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
  // Nothing else reads this file, so the group could be renamed to one no play has and every other test would stay green while the
  // whole feature was dead. Each group here is the "hosts:" of a play that exists.
  const cases = [
    ['windows', { asset: WIN }],
    ['windows', { asset: WIN, winrm: { port: 5985, https: false } }],
    ['linux', { asset: LINUX }],
  ];
  for (const [group, opts] of cases) {
    const r = await run(opts);
    assert.equal(r.inventory, `[${group}]\ntarget ansible_host=${opts.asset.host}\n`, JSON.stringify(opts));
  }
  const hosts = PLAYBOOKS.flatMap(([, text]) => plays(text).map((p) => p.hosts));
  for (const group of ['windows', 'linux']) assert.ok(hosts.includes(group), `no play has "hosts: ${group}"`);
});

test('a WinRM run logs in as the asset over NTLM on the port it was given, and uses no SSH settings', async () => {
  let r = await run({ asset: WIN, winrm: { port: 5985, https: false } });
  assert.equal(r.vars.ansible_connection, 'winrm');
  assert.equal(r.vars.ansible_port, 5985);
  assert.equal(r.vars.ansible_winrm_scheme, 'http');
  assert.equal(r.vars.ansible_winrm_transport, 'ntlm');
  assert.equal(r.vars.ansible_user, WIN.username);
  assert.equal(r.vars.ansible_password, WIN.password);
  assert.equal('ansible_ssh_common_args' in r.vars, false, 'WinRM has no SSH arguments');
  assert.equal('ansible_shell_type' in r.vars, false);
  r = await run({ asset: WIN, winrm: { port: 5986, https: true } });
  assert.equal(r.vars.ansible_port, 5986);
  assert.equal(r.vars.ansible_winrm_scheme, 'https');
});

test('an SSH run still logs in as Ansible: a Windows asset with a PowerShell shell, a Linux one with become', async () => {
  for (const asset of [WIN, LINUX]) {
    const r = await run({ asset });
    assert.equal(r.vars.ansible_connection, 'ssh', asset.os);
    assert.equal(r.vars.ansible_user, asset.username, asset.os);
    assert.equal(r.vars.ansible_password, asset.password, asset.os);
    assert.equal(r.vars.ansible_port, 22, asset.os);
  }
  assert.equal((await run({ asset: WIN })).vars.ansible_shell_type, 'powershell');
  assert.equal((await run({ asset: LINUX })).vars.ansible_become, true);
});

test('the whole-run cap is 20 minutes, reaches execFile, and AGENT_RUN_TIMEOUT_MS moves it', async () => {
  delete process.env.AGENT_RUN_TIMEOUT_MS;
  assert.equal(runTimeoutMs(), 20 * 60 * 1000);
  assert.equal((await run({ asset: WIN })).opts.timeout, 20 * 60 * 1000, 'the cap must be the one execFile is given');
  try {
    process.env.AGENT_RUN_TIMEOUT_MS = String(45 * 60 * 1000);
    assert.equal((await run({ asset: WIN })).opts.timeout, 45 * 60 * 1000);
    for (const bad of ['30000', String(3 * 60 * 60 * 1000), 'soon', '12.5']) {
      process.env.AGENT_RUN_TIMEOUT_MS = bad;
      capture = null;
      const r = await runPlaybook({ playbook: 'x.yml', marker: 'X', vars: {}, asset: WIN });
      assert.equal(r.kind, 'failed', bad);
      assert.match(r.msg, /AGENT_RUN_TIMEOUT_MS/, bad);
      assert.equal(capture, null, `ansible-playbook must not be started with a nonsense cap (${bad})`);
    }
  } finally { delete process.env.AGENT_RUN_TIMEOUT_MS; }
});

// ---- the plays ------------------------------------------------------------------------------------------------------------------

test('each playbook has a Linux play and a Windows play, and no play for any other transport', () => {
  for (const [name, text] of PLAYBOOKS) {
    assert.deepEqual(plays(text).map((p) => p.hosts), ['linux', 'windows'], `${name}: the plays, in order`);
  }
});

test('the Windows install runs elevated as SYSTEM, the way the reference project does it, and never on a Verify', () => {
  for (const [label, play] of WINDOWS_PLAYS) {
    const at = play.indexOf('become_user: SYSTEM');
    assert.ok(at > 0, `${label}: the install block is not elevated`);
    // The header of the task that owns the become: from its "- name:" down to its "block:".
    const head = play.slice(play.lastIndexOf('\n    - name:', at), play.indexOf('block:', at));
    assert.match(head, /become:\s*true/, label);
    assert.match(head, /become_method:\s*ansible\.builtin\.runas/, `${label}: runas, so the token is not the UAC-filtered one`);
    assert.match(head, /when:\s*(?:me|nessus)_mode == 'install'/, `${label}: a Verify must never enter the elevated block`);
    // Elevation is asked of Ansible, not of the command: a -Verb RunAs would start a second, unelevated-looking process.
    assert.doesNotMatch(play, /-Verb\s+RunAs/i, label);
    assert.equal((play.match(/become_user:/g) || []).length, 1, `${label}: only the install block is elevated`);
  }
});

test('the ManageEngine installers are bounded (async), and well inside the whole-run cap; the Nessus ones carry no async', () => {
  delete process.env.AGENT_RUN_TIMEOUT_MS;
  const cap = runTimeoutMs() / 1000;
  const meWin = tasks(windowsPlay(ME)).find((t) => nameOf(t) === 'Run the installer from the destination folder');
  const meLinux = tasks(playFor(ME, 'linux')).find((t) => /Run the installer/.test(nameOf(t) || ''));
  assert.ok(meWin && meLinux, 'the two ManageEngine installer tasks were not found');
  for (const [label, task] of [['Windows', meWin], ['Linux', meLinux]]) {
    const asyncS = Number((task.match(/async:\s*(\d+)/) || [])[1]);
    const poll = Number((task.match(/poll:\s*(\d+)/) || [])[1]);
    assert.ok(asyncS >= 60 && poll >= 1, `${label}: the installer has no time limit (async ${asyncS}, poll ${poll})`);
    // The installer may use its whole async, then the play still waits for the service (up to retries x delay) and does the rest.
    const waits = [...(label === 'Windows' ? windowsPlay(ME) : playFor(ME, 'linux')).matchAll(/retries:\s*(\d+)\s*\n\s*delay:\s*(\d+)/g)].map((m) => +m[1] * +m[2]).reduce((a, b) => a + b, 0);
    assert.ok(asyncS + waits + 120 <= cap, `${label}: async ${asyncS}s plus the waits (${waits}s) and the rest of the run must fit inside the ${cap}s cap`);
    assert.match(task, /failed_when:\s*false/, `${label}: a guard after it reads the exit code and says why`);
  }
  // Nessus: the command that links the agent carries the key and is no_log; Tenable's own command reads it from stdin. No async there.
  assert.equal(/\basync:/.test(NESSUS), false, 'nessus_agent.yml must not use async');
});

test('every variable a play reads is one the backend sends, or one the play defines, registers or gets from Ansible', () => {
  const builtin = (n) => PROVIDED.includes(n) || /^ansible_/.test(n) || n === 'inventory_hostname';
  for (const [name, text, sent] of [['me_agent.yml', ME, meVars()], ['nessus_agent.yml', NESSUS, nessusVars()]]) {
    for (const hosts of ['linux', 'windows']) {
      const play = playFor(text, hosts);
      const supplied = new Set([...sent, ...defined(play)]);
      const unknown = [...referenced(play)].filter((n) => !supplied.has(n) && !builtin(n));
      assert.deepEqual(unknown, [], `${name} (${hosts}) reads variables nobody sets: ${unknown.join(', ')}`);
    }
  }
});

test('a typo in a variable name would be caught, and named', () => {
  const sent = new Set([...meVars(), ...PROVIDED]);
  const broken = windowsPlay(ME).replace(/me_windows_binaries/g, 'me_windows_binarise');
  const unknown = [...referenced(broken)].filter((n) => !sent.has(n) && !defined(broken).has(n));
  assert.deepEqual(unknown, ['me_windows_binarise'], 'the check must notice a name nobody sets, and only that one');
});

test('the Ansible requirements are listed: pywinrm for pip, the ansible.windows collection for ansible-galaxy', () => {
  const pip = read(path.join(ANSIBLE, 'requirements.txt'));
  assert.match(pip, /^pywinrm>=/m, 'pywinrm is what the winrm connection plugin imports');
  const galaxy = read(path.join(ANSIBLE, 'requirements.yml'));
  assert.match(galaxy, /name:\s*ansible\.windows/);
  const readme = read(path.resolve(__dirname, '../../README.md'));
  assert.match(readme, /requirements\.txt/);
  assert.match(readme, /ansible-galaxy collection install/);
  assert.match(readme, /Enable-PSRemoting/);
  // Every collection a task names has to be one the requirements file installs.
  for (const m of (ME + NESSUS).matchAll(/\b(?:ansible|community)\.(?!builtin)([a-z_]+)\.[a-z_]+/g)) {
    assert.match(galaxy, new RegExp(`name:\\s*${m[0].split('.').slice(0, 2).join('\\.')}`), `${m[0]} is not in requirements.yml`);
  }
});

// ---- the result line ----------------------------------------------------------------------------------------------------------

test('the ManageEngine Windows play prints a result line the backend can parse, whatever the asset says', () => {
  const marker = markerOf('meAnsibleService.js');
  const re = resultRe(marker);
  const lines = renderings(windowsPlay(ME), marker);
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
  const [presence, binary] = [...reportTemplate(windowsPlay(ME), marker).matchAll(/\{\{([\s\S]*?)\}\}/g)].slice(0, 2);
  assert.deepEqual(namesIn(presence[1]).sort(), namesIn(binary[1]).sort(), 'the report could say "present" with "binary=notfound"');
});

test('the Nessus Windows play prints a result line the backend can parse, version or no version', () => {
  const marker = markerOf('nessusAnsibleService.js');
  const re = resultRe(marker);
  const lines = renderings(windowsPlay(NESSUS), marker);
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
  for (const [label, play] of [['Windows play', windowsPlay(NESSUS)]]) {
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

test('the Windows tasks that carry the linking key are no_log, and fail on the exit code alone', () => {
  const all = tasks(windowsPlay(NESSUS));
  const secret = all.filter((t) => t.includes('nessus_linking_key'));
  assert.equal(secret.length, 2, 'the msiexec install and the nessuscli link are the two tasks that carry the key');
  for (const task of secret) {
    const label = `nessus_agent.yml (Windows): ${nameOf(task)}`;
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

test('a reboot-pending installer is a success', () => {
  for (const [label, play] of WINDOWS_PLAYS) {
    // 1641 ("a reboot was started") and 3010 ("a reboot is needed") both mean the agent is installed.
    assert.match(play, /not in \[0, 1641, 3010\]/, `${label}: the installer check must treat 1641 and 3010 as successes`);
    for (const m of play.matchAll(/^\s+(?:when|changed_when|failed_when):\s*(.*\brc\b.*(?:1641|3010).*)$/gm)) {
      assert.ok(m[1].includes('0') && m[1].includes('1641') && m[1].includes('3010'), `${label}: an exit-code check lists only some of them: ${m[1].trim()}`);
    }
  }
});

test('a Windows install waits for the agent SERVICE, then sets it to automatic and starts it', () => {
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
    assert.match(play, /start_mode:\s*auto/, `${label}: the service is never set to start automatically`);
    assert.match(play, /state:\s*started/, `${label}: the service is never started`);
  }
});

test('a Windows install confirms the setup file really arrived before running it', () => {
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
  for (const [label, play] of [['me_agent.yml (Windows play)', windowsPlay(ME)]]) {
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
  for (const [label, play] of [['nessus_agent.yml (Windows play)', windowsPlay(NESSUS)]]) {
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

test('the Nessus Linux report decides "present" from nessuscli answering, as the Windows plays do', () => {
  const linux = playFor(NESSUS, 'linux');
  const report = tasks(linux).find((t) => /Report/.test(nameOf(t) || ''));
  assert.match(report, /'present' if agent_after\.rc == 0 else 'missing'/);
  assert.equal(/'present' if agent_after\.rc == 0 and/.test(report), false, 'a -v banner that does not parse is not a missing agent');
});

test('a run the runner had to kill says so in a sentence, and names what may be left on the asset', async () => {
  delete process.env.AGENT_RUN_TIMEOUT_MS;
  try {
    stubError = Object.assign(new Error('Command failed: ansible-playbook -i /tmp/x/inventory.ini x.yml -e @/tmp/x/vars.json'), { killed: true, signal: 'SIGTERM', code: null });
    const r = await runPlaybook({ playbook: 'x.yml', marker: 'X', vars: {}, asset: WIN });
    assert.equal(r.kind, 'failed');
    assert.match(r.msg, /The run did not finish within 20 minutes and was stopped/);
    assert.match(r.msg, /may still hold the setup file that the run had not yet removed/);
    assert.match(r.msg, /raise AGENT_RUN_TIMEOUT_MS/);
    assert.equal(/Command failed|ansible-playbook|vars\.json/.test(r.msg), false, 'no command line in the message');

    // Overflowing the output buffer also kills the child, but it is a different failure and keeps its own wording.
    stubError = Object.assign(new Error('stdout maxBuffer length exceeded'), { killed: true, code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
    const o = await runPlaybook({ playbook: 'x.yml', marker: 'X', vars: {}, asset: WIN });
    assert.equal(/did not finish within/.test(o.msg), false, o.msg);
  } finally { stubError = null; }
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

test('a service state is reported in the same words however it is spelled', () => {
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
  for (const pm of ['apt-get install -y tar', 'dnf install -y tar', 'yum install -y tar', 'zypper --non-interactive install tar', 'apk add tar']) assert.ok(all[tarInstall].includes(pm), pm);
  assert.match(all[tarInstall], /ansible\.builtin\.shell/, 'one shell chain over every package manager, because ansible.builtin.package cannot do zypper or apk');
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
  // Running out of retries marks a task failed whatever failed_when says: only ignore_errors keeps the play going to its Report.
  assert.match(read, /ignore_errors: true/, 'retries running out must not end the run before the report line');
});

test('the Linux ManageEngine installer is run silently, and with -c so a session without a terminal does not abort it', () => {
  const { linuxInstallArgs } = me;
  // -c goes first, as the reference project puts it ("-c --silent").
  assert.equal(linuxInstallArgs(''), '-c --silent');
  assert.equal(linuxInstallArgs('   '), '-c --silent');
  assert.equal(linuxInstallArgs('--silent'), '-c --silent');
  assert.equal(linuxInstallArgs('-s -v'), '-c -s -v');
  // -c is not added twice, and a word that merely ends in -c is not mistaken for it.
  assert.equal(linuxInstallArgs('--silent -c'), '--silent -c');
  assert.equal(linuxInstallArgs('-c --silent'), '-c --silent');
  assert.equal(linuxInstallArgs('x-c'), '-c x-c');
  assert.equal(linuxInstallArgs('--cc'), '-c --cc');
  // The playbook gets the arguments through the validated variable and puts them after the installer.
  const linux = { os: 'linux', location: 'Burlington' };
  assert.equal(me.deployVars({ ...meCfg, linux_install_args: '' }, 'install', linux).me_linux_install_args, '-c --silent');
  assert.equal(me.deployVars(meCfg, 'install', linux).me_linux_install_args, '-c -s', 'what Install settings hold is kept, with -c in front of it');
  assert.equal(me.deployVars({ ...meCfg, linux_install_args: '--silent' }, 'install', { os: 'linux', location: 'Burlington' }).me_linux_install_args, '-c --silent');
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
  assert.match(all[guard], /AGENT_ERROR: Tenable's agent installer does not support CentOS/);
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
  // The page is told the certificates were refreshed, so a success after a retry is not a mystery.
  const note = all.find((t) => nameOf(t) === 'Say that the CA certificates were refreshed');
  assert.ok(note, 'nothing says the CA certificates were refreshed');
  assert.match(note, /AGENT_NOTE:/);
  assert.match(note, /when: ca_refresh is defined and ca_refresh is not skipped/);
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

test('a Linux ManageEngine installer that fails says so, with the end of its own output, instead of "non-zero return code"', () => {
  const all = tasks(playFor(ME, 'linux'));
  const run = all.findIndex((t) => /Run the installer/.test(nameOf(t) || ''));
  const guard = all.findIndex((t) => nameOf(t) === 'Stop if the installer failed');
  assert.ok(run >= 0 && guard === run + 1, 'the guard must be the very next task after the installer');
  assert.match(all[run], /register: installed/);
  assert.match(all[run], /failed_when: false/, 'the installer task itself must not end the run: the guard explains it');
  assert.match(all[guard], /when: \(installed\.rc \| default\(1\)\) != 0/);
  assert.match(all[guard], /AGENT_ERROR: The ManageEngine installer failed on the asset \(exit code/);
  assert.match(all[guard], /out\[-200:\]/, 'the tail of the installer output, which is what says why it stopped');
});
