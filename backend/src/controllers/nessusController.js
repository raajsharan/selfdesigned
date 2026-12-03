const db = require('../config/db');
const { pageKey } = require('../config/pages');
const { unionSql } = require('../utils/inventoryUnion');
const { getSetting, setSetting } = require('../services/settingsService');
const { encrypt, decrypt } = require('../utils/crypto');
const { audit } = require('../services/auditService');
const { runAsset, CLOUD_HOST, CLOUD_PORT, DEFAULT_GROUP, ARGS, EXE_ARGS_MISSING } = require('../services/nessusAnsibleService');
const installer = require('../services/nessusInstallerService');
const { windowsDir } = require('../services/ansibleRunner');
const agentJobs = require('../services/agentJobs');
const { agentOs, pageTitles } = require('../utils/agentOs');
const { bad, notFound } = require('../utils/httpError');
const crypto = require('crypto');
const fs = require('fs');
const multer = require('multer');

// One set of install settings for every location. `login_*_fields` name the record fields that hold each asset's own login.
// Linux is installed with Tenable's one-line command (the linking key + group); Windows with the uploaded setup file, linked to the manager below
// (Tenable's cloud sensor when no manager is set). `linux_package_url` and `windows_msi_source` are older settings: no longer used / only used when no file is uploaded.
const DEFAULTS = {
  linux_package_url: '', windows_msi_source: '', windows_install_args: '', windows_dest_dir: 'C:\\Temp\\NessusAgent', manager_host: CLOUD_HOST, manager_port: CLOUD_PORT, groups: DEFAULT_GROUP, linking_key_enc: null,
  login_user_fields: 'ssh_username, username, login', login_pass_fields: 'ssh_password, password',
};
const merged = async () => ({ ...DEFAULTS, ...(await getSetting('nessus', DEFAULTS)) });

exports.list = async (req, res) => {
  const { rows } = await db.query(
    `SELECT u.*, COALESCE(n.installed, FALSE) AS agent_installed, n.version AS agent_version, n.last_checked_at, n.notes AS agent_notes, n.check_error,
            CASE WHEN n.last_checked_at IS NULL THEN 'not_checked' WHEN n.check_error IS NOT NULL THEN 'failed'
                 WHEN n.installed THEN 'installed' ELSE 'not_installed' END AS agent_state
     FROM (${unionSql('id, vm_name, hostname, ip_address, os_type, server_status, location', 'is_deleted = FALSE AND is_decommissioned = FALSE')}) u
     LEFT JOIN nessus_status n ON n.source = u.source AND n.asset_id = u.id ORDER BY u.source, u.id`);
  // VMware ESXi / Proxmox VE hosts and appliances take no agent: marked not applicable, and the page leaves them out of its figures.
  const titles = await pageTitles();
  res.json(rows.filter((r) => req.user.pages.has(pageKey(r.source))).map((r) => (agentOs(r.os_type, r.source, titles.get(r.source)) ? r : { ...r, agent_installed: false, agent_state: 'not_applicable' })));
};

exports.setStatus = async (req, res) => {
  const { rows } = await db.query(
    `SELECT 1 FROM inventory_records r JOIN inventory_pages p ON p.id = r.page_id WHERE p.slug = $1 AND r.id = $2 AND r.is_deleted = FALSE`, [req.params.source, req.params.id]);
  if (!rows[0] || !req.user.pages.has(pageKey(req.params.source))) throw notFound('Record not found');
  await db.query(
    `INSERT INTO nessus_status (source, asset_id, installed, version, notes, last_checked_at) VALUES ($1,$2,$3,$4,$5, now())
     ON CONFLICT (source, asset_id) DO UPDATE SET installed = EXCLUDED.installed, version = EXCLUDED.version, notes = EXCLUDED.notes, last_checked_at = now(), check_error = NULL`,
    [req.params.source, req.params.id, !!req.body.installed, req.body.version || null, req.body.notes || null]);
  audit(req, 'update', 'nessus_status', req.params.id, { source: req.params.source, installed: !!req.body.installed });
  res.json({ ok: true });
};

exports.getConfig = async (req, res) => {
  const { linking_key_enc, ...c } = await merged();
  const file = await installer.info();
  // Show what a run will use: no manager set means Tenable's cloud sensor (port 443), no group means Servers.
  res.json({ ...c, manager_host: c.manager_host || CLOUD_HOST, manager_port: c.manager_host ? c.manager_port : CLOUD_PORT, groups: c.groups || DEFAULT_GROUP,
    has_linking_key: !!linking_key_enc, windows_installer: file, windows_installer_legacy: !file && c.windows_msi_source ? c.windows_msi_source : null });
};

/** The Windows setup file (.msi or .exe), uploaded from the website. A new version replaces the old one. */
exports.installerUpload = multer({
  storage: multer.diskStorage({ destination: (req, file, cb) => fs.mkdir(installer.INCOMING, { recursive: true }, (e) => cb(e ? installer.friendly(e) : null, installer.INCOMING)), filename: (req, file, cb) => cb(null, `${crypto.randomUUID()}.part`) }),
  limits: { fileSize: installer.MAX_BYTES, files: 1 },
  fileFilter: (req, file, cb) => { try { installer.safeName(file.originalname); cb(null, true); } catch (e) { cb(e); } },
}).single('file');
exports.uploadInstaller = async (req, res) => {
  if (!req.file) throw bad('Choose the Nessus Agent Windows setup file (.msi or .exe) to upload');
  let meta;
  try { meta = await installer.accept(req.file.path, req.file.originalname, req.user); }
  catch (e) { throw installer.friendly(e); }
  finally { await fs.promises.rm(req.file.path, { force: true }).catch(() => {}); }
  audit(req, 'update', 'nessus_installer', null, { name: meta.name, size: meta.size, sha256: meta.sha256 });
  res.json(meta);
};
exports.removeInstaller = async (req, res) => {
  const old = await installer.remove();
  audit(req, 'delete', 'nessus_installer', null, { name: old ? old.name : null });
  res.json({ ok: true });
};

exports.putConfig = async (req, res) => {
  const cur = await merged();
  for (const k of ['linux_package_url', 'windows_msi_source', 'windows_dest_dir', 'manager_host', 'groups', 'login_user_fields', 'login_pass_fields']) if (req.body[k] !== undefined) cur[k] = String(req.body[k]).trim();
  if (req.body.windows_install_args !== undefined) {
    const a = String(req.body.windows_install_args).trim();
    if (!ARGS.test(a)) throw bad('Windows installer arguments contain unsupported characters (letters, digits, spaces and . _ / : = \\ - only)');
    cur.windows_install_args = a;
  }
  if (req.body.manager_port !== undefined) cur.manager_port = parseInt(req.body.manager_port, 10) || CLOUD_PORT;
  if (req.body.linking_key) {
    const key = String(req.body.linking_key).trim();
    if (!/^[A-Za-z0-9]{16,128}$/.test(key)) throw bad('The linking key must be letters and digits only (16 to 128 characters). Paste only the key, not the whole command.');
    cur.linking_key_enc = encrypt(key);
  }
  await setSetting('nessus', cur);
  audit(req, 'update', 'nessus_config');
  res.json({ ok: true });
};

const done = (r) => r.kind === 'present' || r.kind === 'missing';
const save = (t, r) => db.query(
  done(r)
    ? `INSERT INTO nessus_status (source, asset_id, installed, version, last_checked_at, check_error) VALUES ($1,$2,$3,$4, now(), NULL)
       ON CONFLICT (source, asset_id) DO UPDATE SET installed = EXCLUDED.installed, version = EXCLUDED.version, last_checked_at = now(), check_error = NULL`
    : `INSERT INTO nessus_status (source, asset_id, installed, last_checked_at, check_error) VALUES ($1,$2,FALSE, now(), $3)
       ON CONFLICT (source, asset_id) DO UPDATE SET last_checked_at = now(), check_error = EXCLUDED.check_error`,
  done(r) ? [t.source, t.id, r.kind === 'present', r.version] : [t.source, t.id, String(r.kind === 'login_failed' ? 'Login failed' : r.msg).slice(0, 300)]);

const jobs = agentJobs({
  kind: 'nessus',
  getCfg: async () => { const c = await merged(); const up = await installer.current(); return { ...c, linking_key: decrypt(c.linking_key_enc), windows_installer_file: up ? up.path : c.windows_msi_source || '' }; },
  applyOptions: (cfg, o) => { if (o.windows_dest_dir) cfg.windows_dest_dir = windowsDir(o.windows_dest_dir); },
  inputs: (cfg, targets) => (targets.some((t) => t.os === 'windows')
    ? [{ key: 'windows_dest_dir', label: 'Windows destination folder', value: cfg.windows_dest_dir, hint: 'The uploaded setup file is copied from the server into this folder (created if missing), then installed from there. The file is left in place.' }] : []),
  installBlock: (cfg, t) => (!cfg.linking_key ? 'The linking key is not set (Install settings).'
    : t.os === 'windows' && !cfg.windows_installer_file ? 'No Windows setup file has been uploaded (Install settings).'
    : t.os === 'windows' && /\.exe$/i.test(cfg.windows_installer_file) && !String(cfg.windows_install_args || '').trim() ? EXE_ARGS_MISSING : null),
  run: (t, cfg, mode, password) => runAsset({ host: t.host, os: t.os, username: t.username, password }, cfg, mode),
  save,
  messages: {
    verify: { running: 'Checking for the agent', present: (v) => `Agent ${v || ''} found`.replace('  ', ' '), missing: 'No agent found on this host' },
    install: { running: 'Installing the agent and linking it to Tenable', present: (v) => `Agent ${v || ''} found after install`.replace('  ', ' '), missing: 'The install ran but no agent was found afterwards' },
  },
});
Object.assign(exports, { preview: jobs.preview, startJob: jobs.startJob, getJob: jobs.getJob, jobLog: jobs.jobLog });
