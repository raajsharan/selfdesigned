// ME Status page: install settings (per location) and the install / verify jobs for the ManageEngine agent.
const db = require('../config/db');
const { getSetting, setSetting } = require('../services/settingsService');
const { audit } = require('../services/auditService');
const { runAsset, installBlock, stateText } = require('../services/meAnsibleService');
const { windowsDir, linuxDir } = require('../services/ansibleRunner');
const agentJobs = require('../services/agentJobs');
const meState = require('../services/meAgentState');
const inst = require('../services/meInstallerService');
const { bad } = require('../utils/httpError');
const crypto = require('crypto');
const fs = require('fs');
const multer = require('multer');

// `locations`: { "<Location>": { linux_files: [absolute paths on this server], windows_file: absolute path } }
const DEFAULTS = {
  linux_dest_dir: '/tmp/ManageEngineAgent', windows_dest_dir: 'C:\\Temp\\ManageEngineAgent', linux_install_args: '', windows_install_args: '/silent',
  login_user_fields: 'ssh_username, username, login', login_pass_fields: 'ssh_password, password', locations: {},
};
const merged = async () => ({ ...DEFAULTS, ...(await getSetting('me_deploy', DEFAULTS)) });

/** Every location a profile can be set for: the Location dropdown plus whatever the records already use. */
async function knownLocations() {
  const { rows } = await db.query(
    `SELECT value AS v FROM dropdown_values WHERE category = 'location'
     UNION SELECT location FROM inventory_records WHERE location IS NOT NULL AND location <> '' AND is_deleted = FALSE ORDER BY 1`);
  return rows.map((r) => r.v);
}

exports.getConfig = async (req, res) => {
  const c = await merged(); const up = await inst.uploaded();
  // The locations of the dropdown and the records, plus any that only have setup files (a location renamed since).
  const names = []; const seen = new Set();
  for (const n of [...await knownLocations(), ...Object.keys(c.locations), ...Object.keys(up)]) { const k = String(n).trim().toLowerCase(); if (k && !seen.has(k)) { seen.add(k); names.push(n); } }
  res.json({ ...c, known_locations: names, installers: await inst.overview(c.locations, names) });
};

/** One setup file of one location, uploaded from the website: location + kind (linux_bin | linux_json | windows_exe) + file. A new upload replaces the current file. */
exports.installerUpload = multer({
  storage: multer.diskStorage({ destination: (req, file, cb) => fs.mkdir(inst.INCOMING, { recursive: true }, (e) => cb(e ? inst.friendly(e) : null, inst.INCOMING)), filename: (req, file, cb) => cb(null, `${crypto.randomUUID()}.part`) }),
  limits: { fileSize: inst.MAX_BYTES, files: 1, fields: 5 },
  fileFilter: (req, file, cb) => {
    if (!inst.EXT.test(file.originalname)) return cb(bad('Upload the setup file: UEMS_LinuxAgent.bin, serverinfo.json or the Windows .exe'));
    // The form sends location and kind before the file, so a wrong kind is refused before any of the file is written.
    const kind = req.body && req.body.kind;
    if (kind !== undefined) {
      if (!Object.hasOwn(inst.KINDS, String(kind))) return cb(bad('Unknown setup file type'));
      const spec = inst.KINDS[kind];
      if (!spec.ext.test(file.originalname)) return cb(bad(`${spec.label}: choose a file ending in ${spec.ext.source.replace(/[\\$]/g, '')}`));
    }
    return cb(null, true);
  },
}).single('file');
exports.uploadInstaller = async (req, res) => {
  if (!req.file) throw bad('Choose the setup file to upload');
  try {
    const meta = await inst.accept({ location: req.body.location, kind: req.body.kind, tmp: req.file.path, originalName: req.file.originalname, user: req.user });
    audit(req, 'update', 'me_installer', null, { location: String(req.body.location).trim(), kind: req.body.kind, name: meta.name, size: meta.size, sha256: meta.sha256 });
    res.json(meta);
  } catch (e) { throw inst.friendly(e); }
  finally { await fs.promises.rm(req.file.path, { force: true }).catch(() => {}); }
};
/** Remove a setup file: the uploaded one, and an older path of the same kind set before uploads existed. */
exports.removeInstaller = async (req, res) => {
  const { location, kind } = req.body;
  const old = await inst.remove(location, kind);
  const cur = await merged(); const key = Object.keys(cur.locations).find((k) => k.trim().toLowerCase() === String(location).trim().toLowerCase());
  if (key) {
    const p = { ...cur.locations[key] };
    if (kind === 'windows_exe') p.windows_file = '';
    else p.linux_files = (p.linux_files || []).filter((f) => !(kind === 'linux_bin' ? /\.bin$/i : /\.json$/i).test(f));
    if (!(p.linux_files || []).length && !p.windows_file) delete cur.locations[key]; else cur.locations[key] = p;
    await setSetting('me_deploy', cur);
  }
  audit(req, 'delete', 'me_installer', null, { location: String(location).trim(), kind, name: old ? old.name : null });
  res.json({ ok: true });
};

exports.putConfig = async (req, res) => {
  const cur = await merged();
  for (const k of ['linux_install_args', 'windows_install_args', 'login_user_fields', 'login_pass_fields']) if (req.body[k] !== undefined) cur[k] = String(req.body[k]).trim();
  if (req.body.linux_dest_dir !== undefined) cur.linux_dest_dir = linuxDir(req.body.linux_dest_dir);
  if (req.body.windows_dest_dir !== undefined) cur.windows_dest_dir = windowsDir(req.body.windows_dest_dir);
  if (req.body.locations !== undefined) {
    const out = {};
    for (const [name, p] of Object.entries(req.body.locations || {})) {
      const linux = (Array.isArray(p.linux_files) ? p.linux_files : []).map((x) => String(x).trim()).filter(Boolean);
      const win = String(p.windows_file || '').trim();
      if (!linux.length && !win) continue;
      if (linux.length > 10) throw bad(`${name}: at most 10 Linux files`);
      for (const f of linux) if (!f.startsWith('/') || f.split('/').includes('..')) throw bad(`${name}: Linux file "${f}" must be an absolute path on this server`);
      if (linux.length && !linux.some((f) => /\.bin$/i.test(f))) throw bad(`${name}: the Linux files need the installer (.bin) as well as serverinfo.json`);
      if (win && (!/^(\/|[A-Za-z]:[\\/])/.test(win) || !/\.exe$/i.test(win) || win.split(/[\\/]/).includes('..'))) throw bad(`${name}: the Windows file must be an absolute path to an .exe on this server`);
      out[String(name).trim().slice(0, 128)] = { linux_files: linux, windows_file: win };
    }
    cur.locations = out;
  }
  await setSetting('me_deploy', cur);
  audit(req, 'update', 'me_deploy_config', null, { locations: Object.keys(cur.locations).length });
  res.json({ ok: true });
};

const done = (r) => r.kind === 'present' || r.kind === 'missing';
const storeCheck = (t, r) => db.query(
  done(r)
    ? `INSERT INTO me_agent_status (source, asset_id, installed, last_checked_at, check_error) VALUES ($1,$2,$3, now(), NULL)
       ON CONFLICT (source, asset_id) DO UPDATE SET installed = EXCLUDED.installed, last_checked_at = now(), check_error = NULL`
    : `INSERT INTO me_agent_status (source, asset_id, installed, last_checked_at, check_error) VALUES ($1,$2,FALSE, now(), $3)
       ON CONFLICT (source, asset_id) DO UPDATE SET last_checked_at = now(), check_error = EXCLUDED.check_error`,
  done(r) ? [t.source, t.id, r.kind === 'present'] : [t.source, t.id, String(r.kind === 'login_failed' ? 'Login failed' : r.msg).slice(0, 300)]);
/** Stores the install / verify result, then refreshes the "ManageEngine Agent" field of that one record (in the background: it never delays or fails the job). */
const save = async (t, r) => { await storeCheck(t, r); meState.refresh({ pageSlug: t.source, assetIds: [t.id], trigger: 'install-check' }); };

const jobs = agentJobs({
  kind: 'me',
  getCfg: async () => { const c = await merged(); return { ...c, locations: await inst.effectiveLocations(c.locations) }; },   // uploaded setup files take the place of older paths
  applyOptions: (cfg, o) => {
    if (o.windows_dest_dir) cfg.windows_dest_dir = windowsDir(o.windows_dest_dir);
    if (o.linux_dest_dir) cfg.linux_dest_dir = linuxDir(o.linux_dest_dir);
  },
  inputs: (cfg, targets) => [
    ...(targets.some((t) => t.os === 'linux') ? [{ key: 'linux_dest_dir', label: 'Linux destination folder', value: cfg.linux_dest_dir, hint: 'UEMS_LinuxAgent.bin and serverinfo.json are copied here (created if missing), then the installer runs from this folder.' }] : []),
    ...(targets.some((t) => t.os === 'windows') ? [{ key: 'windows_dest_dir', label: 'Windows destination folder', value: cfg.windows_dest_dir, hint: 'The location\'s setup .exe is copied here (created if missing), then run from this folder.' }] : []),
  ],
  installBlock,
  // The files are looked up again for each asset, so a batch that is running uses the newest upload, and never a file that has since been replaced or removed.
  run: async (t, cfg, mode, password) => runAsset(t, password, { ...cfg, locations: await inst.effectiveLocations((await merged()).locations) }, mode),
  save,
  messages: {
    verify: { running: 'Checking the agent binary and service', present: () => 'Binary found and service running', missing: (_, d) => (d ? `Binary not found; service ${stateText(d.service.state)}` : 'No agent found on this host') },
    install: { running: 'Copying the setup files, then installing the agent', present: () => 'Installed: binary found and service running', missing: (_, d) => (d ? `The installer ran but the binary was not found; service ${stateText(d.service.state)}` : 'The installer ran but no agent was found afterwards') },
  },
});
Object.assign(exports, { preview: jobs.preview, startJob: jobs.startJob, getJob: jobs.getJob, jobLog: jobs.jobLog, saveResult: save });
