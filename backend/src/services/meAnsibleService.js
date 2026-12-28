// ManageEngine agent: picks the setup files for an asset's location, validates them, then runs the install or the check on the asset.
// A Linux asset is reached over direct SSH (linuxAgents.js: no Ansible and no Python on the asset, as the reference project does it);
// AGENT_LINUX_TRANSPORT=ansible goes back to the Linux play of backend/ansible/me_agent.yml. A Windows asset runs that file's Windows play.
const path = require('path');
const { bad } = require('../utils/httpError');
const { windowsDir, linuxDir, serverFile } = require('./ansibleRunner');
const { runOnAsset } = require('./windowsTransport');
const linux = require('./linuxAgents');

const PLAYBOOK = path.resolve(__dirname, '../../ansible/me_agent.yml');
const ARGS = /^[A-Za-z0-9 _./:=\\-]{0,100}$/;
/**
 * The arguments UEMS_LinuxAgent.bin is run with. --silent when Install settings have none (a bare run of the installer waits for
 * answers nobody is there to give), and always -c: newer builds abort in a session without a terminal ("Non-interactive session
 * detected. Use -c to skip the Device Control Consent prompt") and an Ansible run has none. A saved -c is not added twice.
 */
const linuxInstallArgs = (raw) => {
  const args = String(raw || '').trim() || '--silent';
  return /(^|\s)-c(\s|$)/.test(args) ? args : `-c ${args}`;
};

// What verification looks at, on each OS: the agent binary and the agent service. The Windows agent has shipped under two
// names - the original build and the newer one register a different service and install to a different folder, and a host has
// one or the other - so every candidate is sent to the playbook, which checks each and says which one it found, as its
// position in these lists. The newer build's executable name is not fixed, so its path is a wildcard: PowerShell expands it
// through Test-Path.
const ME_DIR = 'C:\\Program Files (x86)\\ManageEngine\\UEMS_Agent';
const CHECK = {
  linux: { binaries: ['/usr/local/manageengine/uems_agent/bin/dcservice'], services: ['dcservice.service'] },
  windows: {
    binaries: [`${ME_DIR}\\bin\\dcagentservice.exe`, `${ME_DIR}\\DeviceControl\\bin\\ues*.exe`],
    services: ['ManageEngine UEMS - Agent', 'ManageEngine Unified Endpoint Security - Agent'],
  },
};
/** The candidate the playbook found, by its position in the list it was given; the first when it named none (Linux has one of each). */
const at = (list, idx) => list[Number(idx)] || list[0];
// A state can be spelled "startpending" or "start_pending": read both alike.
const STATE_TEXT = { running: 'running', stopped: 'stopped', failed: 'failed', notfound: 'not found', paused: 'paused', startpending: 'starting', stoppending: 'stopping', pausepending: 'pausing', continuepending: 'resuming' };
const stateText = (s) => STATE_TEXT[String(s || '').replace(/_/g, '').toLowerCase()] || s;

const norm = (s) => String(s || '').trim().toLowerCase();
/** The setup files configured for a location: { linux_files: [paths on this server], windows_file: path } or null. */
function profileFor(cfg, location) {
  const key = Object.keys(cfg.locations || {}).find((k) => norm(k) === norm(location));
  return key ? cfg.locations[key] : null;
}
/** Why this asset cannot be installed (no setup file for its location and OS), or null. Cheap: no file access. */
function installBlock(cfg, t) {
  // The setup files belong to a location: an asset without one is not installed (it can still be verified).
  if (t.no_location) return 'This asset has no Location, so there are no ME setup files for it. Set its Location on the record, then try again.';
  const p = profileFor(cfg, t.location);
  if (t.os === 'windows') return p && p.windows_file ? null : `No Windows setup file is set for ${t.location}. Upload it in Install settings.`;
  // Linux needs both files: the installer and the serverinfo.json that tells it which server to register with.
  const files = (p && p.linux_files) || [];
  const missing = [files.some((f) => /\.bin$/i.test(f)) ? null : 'UEMS_LinuxAgent.bin', files.some((f) => /\.json$/i.test(f)) ? null : 'serverinfo.json'].filter(Boolean);
  return missing.length ? `The Linux setup for ${t.location} is missing ${missing.join(' and ')}. Upload ${missing.length > 1 ? 'both' : 'it'} in Install settings.` : null;
}

/** Validated playbook variables. `mode` is 'verify' or 'install'; verify needs none of the file settings. */
function deployVars(cfg, mode, t) {
  const check = { me_linux_binary: CHECK.linux.binaries[0], me_linux_service: CHECK.linux.services[0], me_windows_binaries: CHECK.windows.binaries, me_windows_services: CHECK.windows.services };
  if (mode !== 'install') return { ...check, me_mode: 'verify' };
  const reason = installBlock(cfg, t); if (reason) throw bad(reason);
  const p = profileFor(cfg, t.location);
  if (t.os === 'windows') {
    if (!ARGS.test(cfg.windows_install_args || '')) throw bad('Windows installer arguments contain unsupported characters');
    return { ...check, me_mode: 'install', me_windows_file: serverFile(p.windows_file, /\.exe$/i, `The Windows setup file for ${t.location}`), me_windows_dest_dir: windowsDir(cfg.windows_dest_dir), me_windows_install_args: cfg.windows_install_args || '' };
  }
  if (!ARGS.test(cfg.linux_install_args || '')) throw bad('Linux installer arguments contain unsupported characters');
  const files = p.linux_files.map((f) => serverFile(f, null, `A Linux setup file for ${t.location}`));
  return { ...check, me_mode: 'install', me_linux_files: files, me_linux_dest_dir: linuxDir(cfg.linux_dest_dir), me_linux_install_args: linuxInstallArgs(cfg.linux_install_args) };
}

/**
 * `t` = { host, os, username, location }. Resolves like runPlaybook, plus `detail` = { binary: { path, found }, service: { name, state } },
 * the path and the name being whichever candidate the playbook found (binidx / svcidx in its result line), or the first when it found none.
 * An agent counts as present only when the binary exists AND the service is running; a binary with a service that is not running is a
 * failed check (the agent is there but not working), reported with the service state.
 */
async function runAsset(t, password, cfg, mode) {
  let vars;
  try { vars = deployVars(cfg, mode, t); } catch (e) { return { kind: 'failed', msg: e.message, log: '' }; }
  const r = t.os !== 'windows' && linux.transport() === 'ssh'
    ? await linux.me({ host: t.host, username: t.username, password, vars })
    : await runOnAsset({ playbook: PLAYBOOK, marker: 'ME_RESULT', asset: { host: t.host, os: t.os, username: t.username, password }, vars });
  if (!r.detail) return r;
  const c = CHECK[t.os];
  const detail = { binary: { path: at(c.binaries, r.detail.binidx), found: r.detail.binary === 'found' }, service: { name: at(c.services, r.detail.svcidx), state: r.detail.service } };
  if (r.kind === 'present' && r.detail.service !== 'running') return { ...r, kind: 'failed', msg: `The agent binary is there, but the service ${detail.service.name} is ${stateText(r.detail.service)}.`, detail };
  return { ...r, detail };
}

module.exports = { runAsset, installBlock, profileFor, stateText, deployVars, linuxInstallArgs };
