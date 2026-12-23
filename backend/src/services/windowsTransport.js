// How an agent install (ManageEngine, Nessus) reaches a Windows asset: the way the reference project does it. Ansible's win_* modules over
// WinRM (pywinrm, NTLM, port 5985) first, and over the asset's own OpenSSH Server (port 22) when WinRM does not answer or cannot connect.
// Linux assets are not touched: they are always SSH. Both ports are tried at once with a plain TCP connect, so a host with nothing
// listening says so in a second instead of after a slow Ansible failure.
//   AGENT_WINDOWS_TRANSPORT  winrm (default) or ssh: ssh skips WinRM and uses the OpenSSH Server only
//   AGENT_WINRM_PORT         the WinRM port, 5985 unless the asset listens elsewhere (5986 is taken as HTTPS)
//   AGENT_WINRM_HTTPS        true to use HTTPS on a port other than 5986
//   HYPERV_PROBE_MS          the per-port wait of the probe
const net = require('net');
const { bad } = require('../utils/httpError');
const { runPlaybook } = require('./ansibleRunner');

const SSH_PORT = 22;
// pywinrm is the Python library Ansible's winrm connection needs on THIS server, so a missing one is this server's problem and must not
// read as an asset fault. Every alternative has to name winrm: this is tested against the whole Ansible log, and a bare ImportError
// anywhere in it (an Ansible plugin warning, the asset's own install log) would otherwise throw away the playbook's real AGENT_ERROR
// sentence and replace it with an instruction about the wrong machine.
const WINRM_MISSING = /winrm or requests is not installed|No module named '?winrm|pywinrm[\s\S]{0,120}(?:not installed|ImportError|ModuleNotFoundError)|(?:ImportError|ModuleNotFoundError)[\s\S]{0,120}pywinrm/i;
const probeMs = () => Math.max(1000, parseInt(process.env.HYPERV_PROBE_MS, 10) || 5000);

/** The transport to try first: winrm unless AGENT_WINDOWS_TRANSPORT says ssh. */
const preferred = () => (String(process.env.AGENT_WINDOWS_TRANSPORT || '').trim().toLowerCase() === 'ssh' ? 'ssh' : 'winrm');

/** { port, https } for WinRM, from AGENT_WINRM_PORT / AGENT_WINRM_HTTPS. Throws a sentence for a port that is not one. */
function winrmSettings() {
  const raw = String(process.env.AGENT_WINRM_PORT || '').trim();
  let port = 5985;
  if (raw) {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw bad('AGENT_WINRM_PORT on this server is not a port number between 1 and 65535. Correct it, or remove it to use the standard WinRM port 5985.');
    port = n;
  }
  return { port, https: port === 5986 || String(process.env.AGENT_WINRM_HTTPS || '').trim().toLowerCase() === 'true' };
}

// `internals` is what the tests replace: the port probe and the playbook runner.
const internals = {
  /** Resolves true when the port accepts a connection, else the reason: 'ENOTFOUND' (name does not resolve), 'ECONNREFUSED', 'timeout' ... */
  probe: (host, port, ms = probeMs()) => new Promise((resolve) => {
    const s = net.connect({ host, port }); let done = false;
    const end = (r) => { if (!done) { done = true; s.destroy(); resolve(r); } };
    s.setTimeout(ms); s.once('connect', () => end(true)); s.once('timeout', () => end('timeout')); s.once('error', (e) => end((e && e.code) || 'error'));
  }),
  runPlaybook,
};

/**
 * Resolves { name, winrm, ssh }: winrm is { port, https } when the run goes over WinRM and null when it goes over SSH, ssh says whether
 * the OpenSSH Server answered (the fallback if a WinRM run cannot connect). Or { error } with a sentence for the page when nothing answers.
 */
async function pickTransport(host) {
  const ws = winrmSettings();
  const only = preferred() === 'ssh';
  const [wr, ssh] = await Promise.all([only ? Promise.resolve('skipped') : internals.probe(host, ws.port), internals.probe(host, SSH_PORT)]);
  if (wr === true) return { name: `WinRM (port ${ws.port})`, winrm: ws, ssh: ssh === true };
  if (ssh === true) return { name: 'SSH', winrm: null, ssh: true };
  if (wr === 'ENOTFOUND' || wr === 'EAI_AGAIN' || ssh === 'ENOTFOUND' || ssh === 'EAI_AGAIN') return { error: `The host name "${host}" could not be resolved. Check the asset's IP address or host name.` };
  const slow = [wr, ssh].filter((t) => t !== 'skipped').every((t) => t === 'timeout');
  const lead = slow ? `No answer from ${host} (timed out). It may be off, unreachable from this server, or a firewall is dropping the connection` : `Nothing answers on ${host}`;
  const where = only ? `not on SSH (port ${SSH_PORT})` : `not on WinRM (port ${ws.port}) and not on SSH (port ${SSH_PORT})`;
  const fix = only
    ? 'Install OpenSSH Server on the asset, or remove AGENT_WINDOWS_TRANSPORT on this server to use WinRM.'
    : `Enable WinRM on the asset (run "Enable-PSRemoting -Force" in an elevated PowerShell and allow TCP ${ws.port} through its firewall), or install OpenSSH Server.`;
  return { error: `${lead}: ${where}. ${fix}` };
}

/**
 * runPlaybook for an agent install. A Windows asset is reached over WinRM when it answers, else over SSH; anything else runs as before.
 * Resolves like runPlaybook. When a WinRM run could not connect but OpenSSH answers, the same run is made once over SSH (a failed LOGIN is
 * not retried: a wrong password would be tried twice). A failure over WinRM says so, since the playbook's own text then reads like an SSH problem.
 */
async function runOnAsset(args) {
  if (!args.asset || args.asset.os !== 'windows') return internals.runPlaybook(args);
  let via;
  try { via = await pickTransport(args.asset.host); } catch (e) { return { kind: 'failed', msg: e.message, log: '' }; }
  if (via.error) return { kind: 'unreachable', msg: via.error, log: '' };
  const r = await internals.runPlaybook({ ...args, winrm: via.winrm });
  if (!via.winrm || r.kind === 'present' || r.kind === 'missing') return r;
  const text = `${r.msg || ''} ${r.log || ''}`;
  if (WINRM_MISSING.test(text)) return { kind: 'failed', msg: 'This asset has to be reached over WinRM, but the server that runs Ansible has no pywinrm. Install it there ("pip install -r backend/ansible/requirements.txt", in the Python that ansible-playbook uses), or turn on OpenSSH Server on the asset so it can be reached over SSH.', log: r.log };
  if (r.kind === 'unreachable' && via.ssh) {
    const again = await internals.runPlaybook({ ...args, winrm: null });
    if (again.kind === 'present' || again.kind === 'missing') return again;
  }
  return { ...r, msg: `${r.msg} (over ${via.name})` };
}

module.exports = { runOnAsset, pickTransport, winrmSettings, internals, SSH_PORT };
