// How an agent install (ManageEngine, Nessus) reaches a Windows asset. SSH when OpenSSH Server answers on port 22, otherwise SMB
// (TCP 445): the files go through the C$ admin share and the installer runs elevated through a temporary service, which is what
// backend/scripts/win_deploy.py does for the playbook. WinRM is not used here. Linux assets are not touched: they are always SSH.
// Both ports are tried at once with a plain TCP connect, so a host with nothing listening says so in a second instead of after a
// slow Ansible failure. AGENT_SMB_PORT probes an SMB port other than 445; HYPERV_PROBE_MS sets the per-port wait.
const net = require('net');
const { runPlaybook, smbPort } = require('./ansibleRunner');

const PORTS = { ssh: 22, smb: 445 };
// The SMB helper runs on this server, so a missing Python or impacket is this server's problem and must not read as an asset fault.
// Every alternative has to name impacket: this is tested against the whole Ansible log, and a bare ModuleNotFoundError or
// ImportError anywhere in it (an Ansible plugin warning, the asset's own install log) would otherwise throw away the playbook's
// real AGENT_ERROR sentence and replace it with an instruction about the wrong machine. The 200 characters are the gap between the
// import line of a traceback and the error line under it, whether the log carries real newlines or Ansible's escaped ones.
const IMPACKET_MISSING = /No module named '?impacket|impacket[\s\S]{0,200}(?:ModuleNotFoundError|ImportError)|(?:ModuleNotFoundError|ImportError)[\s\S]{0,200}impacket/i;
const PYTHON_MISSING = /python[^\n]{0,60}(?:not found|is not recognized|No such file or directory)|No such file or directory: b?'?python|could not be started on this server/i;
const probeMs = () => Math.max(1000, parseInt(process.env.HYPERV_PROBE_MS, 10) || 5000);
// A bad AGENT_SMB_PORT is reported by the run itself, in one sentence; the probe just falls back to the standard port.
const smbPortOr445 = () => { try { return smbPort(); } catch { return PORTS.smb; } };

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

/** Resolves { name, smb } (smb false = SSH), or { error } with a sentence for the page when nothing answers. */
async function pickTransport(host) {
  const port = smbPortOr445();
  const [ssh, smb] = await Promise.all([PORTS.ssh, port].map((p) => internals.probe(host, p)));
  if (ssh === true) return { name: 'SSH', smb: false };
  if (smb === true) return { name: `SMB (port ${port})`, smb: true };
  if (ssh === 'ENOTFOUND' || ssh === 'EAI_AGAIN') return { error: `The host name "${host}" could not be resolved. Check the asset's IP address or host name.` };
  const slow = [ssh, smb].every((t) => t === 'timeout');
  const lead = slow ? `No answer from ${host} (timed out). It may be off, unreachable from this server, or a firewall is dropping the connection` : `Nothing answers on ${host}`;
  return { error: `${lead}: not on SSH (port ${PORTS.ssh}) and not on SMB (port ${port}). Install OpenSSH Server on the asset, or allow File and Printer Sharing (TCP ${port}) through its firewall so the agent can be installed over SMB.` };
}

/**
 * runPlaybook for an agent install. A Windows asset is reached over whichever of SSH / SMB answers; anything else runs as before.
 * Resolves like runPlaybook. A failure over SMB says so, since the playbook's own text then reads like an SSH problem.
 */
async function runOnAsset(args) {
  if (!args.asset || args.asset.os !== 'windows') return internals.runPlaybook(args);
  const via = await pickTransport(args.asset.host);
  if (via.error) return { kind: 'unreachable', msg: via.error, log: '' };
  const r = await internals.runPlaybook({ ...args, smb: via.smb });
  if (!via.smb || r.kind === 'present' || r.kind === 'missing') return r;
  const text = `${r.msg || ''} ${r.log || ''}`;
  if (IMPACKET_MISSING.test(text)) return { kind: 'failed', msg: 'This asset has to be reached over SMB, but the server that runs Ansible has no impacket. Install it there ("pip install -r backend/scripts/requirements.txt"), or start OpenSSH Server on the asset.', log: r.log };
  if (PYTHON_MISSING.test(text)) return { kind: 'failed', msg: 'This asset has to be reached over SMB, but python3 is not installed on this server, which is what runs the SMB helper. Install Python 3 and its packages there ("pip install -r backend/scripts/requirements.txt"), or set AGENT_PYTHON to the path of a Python 3.', log: r.log };
  return { ...r, msg: `${r.msg} (over ${via.name})` };
}

module.exports = { runOnAsset, pickTransport, internals, PORTS };
