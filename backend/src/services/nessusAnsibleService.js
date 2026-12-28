// Nessus Agent: validates the install settings, then installs or checks the agent on one asset.
// A Linux asset is reached over direct SSH (linuxAgents.js: no Ansible and no Python on the asset, as the reference project does it);
// AGENT_LINUX_TRANSPORT=ansible goes back to the Linux play of backend/ansible/nessus_agent.yml. A Windows asset runs that file's Windows play.
//   Linux:   Tenable's one-line install command (curl is installed first when missing); it installs the agent and links it to Tenable.
//   Windows: the setup file (.msi or .exe) uploaded in Install settings is copied to the box, installed, then linked.
const path = require('path');
const { bad } = require('../utils/httpError');
const { windowsDir, serverFile } = require('./ansibleRunner');
const { runOnAsset } = require('./windowsTransport');
const linux = require('./linuxAgents');

const PLAYBOOK = path.resolve(__dirname, '../../ansible/nessus_agent.yml');
const CLOUD_HOST = 'sensor.cloud.tenable.com';
const CLOUD_PORT = 443;
const DEFAULT_GROUP = 'Servers';
const ARGS = /^[A-Za-z0-9 _./:=\\-]{0,100}$/;
const EXE_ARGS_MISSING = 'The Windows setup file is an .exe: set its silent-install arguments in Install settings (for example the switch that installs without asking).';

/** Settings the install needs, validated. `mode` is 'verify' or 'install'; verify needs none of them. `cfg.windows_installer_file` = the setup file's path on this server. */
function deployVars(cfg, mode, win) {
  if (mode !== 'install') return { nessus_mode: 'verify' };
  if (!/^[A-Za-z0-9]{16,128}$/.test(cfg.linking_key || '')) throw bad('Linking key is not set or invalid (Install settings)');
  const groups = String(cfg.groups || '').trim() || DEFAULT_GROUP;
  if (!/^[A-Za-z0-9 _.,-]{1,200}$/.test(groups)) throw bad('Agent groups contain unsupported characters');
  const v = { nessus_mode: 'install', nessus_linking_key: cfg.linking_key, nessus_groups: groups, nessus_groups_url: groups.replace(/ /g, '%20') };
  if (!win) return v;
  // Windows links to the manager set in Install settings, or to Tenable's cloud sensor when none is set.
  const own = String(cfg.manager_host || '').trim();
  if (own && !/^[A-Za-z0-9.-]{1,253}$/.test(own)) throw bad('Nessus manager host is invalid (Install settings)');
  const port = own ? +cfg.manager_port : CLOUD_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw bad('Nessus manager port is invalid');
  if (!cfg.windows_installer_file) throw bad('No Windows setup file has been uploaded (Install settings)');
  const setup = serverFile(cfg.windows_installer_file, /\.(msi|exe)$/i, 'The Windows setup file (Install settings)');
  // An .msi installs silently with the standard switches. An .exe has its own, so they are set in Install settings: without them it would wait for someone to click.
  const exe = /\.exe$/i.test(setup);
  const args = exe ? String(cfg.windows_install_args || '').trim() : '/qn /norestart';
  if (exe && !args) throw bad(EXE_ARGS_MISSING);
  if (!ARGS.test(args)) throw bad('Windows installer arguments contain unsupported characters');
  return { ...v, nessus_manager_host: own || CLOUD_HOST, nessus_manager_port: port, nessus_windows_setup_src: setup, nessus_windows_installer_args: args, nessus_windows_dest_dir: windowsDir(cfg.windows_dest_dir) };
}

/** `asset` = { host, os, username, password }. Resolves like runPlaybook; a Windows asset is reached over WinRM, or over SSH when WinRM does not answer. */
const runAsset = (asset, cfg, mode) => {
  try {
    const vars = deployVars(cfg, mode, asset.os === 'windows');
    if (asset.os !== 'windows' && linux.transport() === 'ssh') return linux.nessus({ host: asset.host, username: asset.username, password: asset.password, vars, secrets: [cfg.linking_key] });
    return runOnAsset({ playbook: PLAYBOOK, marker: 'NESSUS_RESULT', asset, vars, secrets: [cfg.linking_key] });
  }
  catch (e) { return Promise.resolve({ kind: 'failed', msg: e.message, log: '' }); }
};

module.exports = { runAsset, deployVars, CLOUD_HOST, CLOUD_PORT, DEFAULT_GROUP, ARGS, EXE_ARGS_MISSING };
