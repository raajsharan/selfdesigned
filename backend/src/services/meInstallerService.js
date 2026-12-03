// ManageEngine agent setup files, one set per location, uploaded from the website (ME Status > Install settings) and replaced there when a new
// version is released. Linux takes two files (UEMS_LinuxAgent.bin + serverinfo.json), Windows one (the location's setup .exe). They are kept on this
// server, outside the web root, and copied to each asset by the install playbook, which then runs the installer from the copy.
//
// Layout: <AGENT_FILES_DIR>/me/<location>/<kind>/<id>/<file>. Every upload gets a new <id> folder, and the settings name the current one, so a file is never
// overwritten while an install batch is copying it. The previous version stays until the next upload.
// Older settings (absolute paths of files already on the server) keep working: an uploaded file of the same kind replaces the path.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { getSetting, setSetting } = require('./settingsService');
const { bad } = require('../utils/httpError');

const KEY = 'me_installers';
const ROOT = process.env.AGENT_FILES_DIR || path.resolve(__dirname, '../../../var/agent-files');
const DIR = path.join(ROOT, 'me');
const INCOMING = path.join(DIR, '.incoming');
const MB = 1024 * 1024;
const MAX_BYTES = 300 * MB;
// fixed = the name the file must have on the asset (the Linux installer looks for exactly serverinfo.json beside itself).
const KINDS = {
  linux_bin: { label: 'The Linux installer', ext: /\.bin$/i, max: MAX_BYTES },
  linux_json: { label: 'serverinfo.json', ext: /\.json$/i, max: MB, fixed: 'serverinfo.json' },
  windows_exe: { label: 'The Windows setup file', ext: /\.exe$/i, max: MAX_BYTES },
};
const EXT = /\.(bin|json|exe)$/i;

const norm = (s) => String(s || '').trim().toLowerCase();
const slugOf = (loc) => `${norm(loc).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'location'}-${crypto.createHash('sha1').update(norm(loc)).digest('hex').slice(0, 8)}`;

function cleanLocation(l) {
  const v = String(l || '').trim();
  if (!v || v.length > 128 || /[\u0000-\u001f]/.test(v)) throw bad('Choose the location these setup files are for');
  return v;
}
/** A file name that is safe to keep on disk and to copy to the asset: letters, digits, dot, dash, underscore, with the extension the kind needs. */
function safeName(original, ext, label) {
  const base = path.basename(String(original || '').replace(/\\/g, '/'));
  // The extension is kept lower-case: the install playbook recognises the installer by ".bin".
  const name = base.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._-]+/, '').replace(/\.[A-Za-z0-9]+$/, (e) => e.toLowerCase());
  if (!ext.test(name) || name.length < 5 || name.length > 100) throw bad(`${label}: choose a file ending in ${ext.source.replace(/[\\$]/g, '')}`);
  return name;
}
const versionOf = (name) => (String(name).match(/(\d+\.\d+\.\d+(?:\.\d+)?)/) || [])[1] || null;

/** Quick content checks, so a wrong or half-downloaded file is refused now and not when the install fails on an asset. */
async function check(kind, file, size) {
  if (kind === 'linux_json') {
    let doc; try { doc = JSON.parse(await fs.promises.readFile(file, 'utf8')); } catch { throw bad('serverinfo.json is not valid JSON. Download it again from Endpoint Central.'); }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw bad('serverinfo.json must hold a JSON object. Download it again from Endpoint Central.');
    return;
  }
  const fd = await fs.promises.open(file, 'r'); const head = Buffer.alloc(Math.min(size, 4096));
  try { await fd.read(head, 0, head.length, 0); } finally { await fd.close(); }
  const isExe = head[0] === 0x4d && head[1] === 0x5a;   // "MZ": a Windows program
  if (kind === 'windows_exe' && !isExe) throw bad('That file is not a Windows setup program (.exe)');
  if (kind === 'linux_bin') {
    if (isExe) throw bad('That is a Windows program. The Linux installer is the UEMS_LinuxAgent.bin file.');
    if (head.toString('utf8').trimStart().startsWith('<')) throw bad('That file is a web page, not the installer. Download it again while signed in to Endpoint Central.');
  }
}
const hashFile = (f) => new Promise((resolve, reject) => { const h = crypto.createHash('sha256'); fs.createReadStream(f).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject); });

// The settings hold the whole map, so updates run one at a time (a second upload must not overwrite the first one's entry).
let lock = Promise.resolve();
const serial = (fn) => { const p = lock.then(fn); lock = p.catch(() => {}); return p; };
const keyOf = (map, loc) => Object.keys(map).find((k) => norm(k) === norm(loc)) || loc;

const pathOf = (loc, kind, m) => path.join(DIR, slugOf(loc), kind, m.id, m.name);
const pub = ({ id: _i, previous: _p, ...m }) => m;

/** Everything uploaded: { <Location>: { <kind>: { name, size, sha256, version, uploaded_at, uploaded_by, path } } }, only files that are still on disk. */
async function uploaded() {
  const map = await getSetting(KEY, {}); const out = {};
  for (const [loc, slots] of Object.entries(map)) {
    for (const [kind, m] of Object.entries(slots || {})) {
      if (!Object.hasOwn(KINDS, kind) || !m || !m.id || !m.name) continue;
      const file = pathOf(loc, kind, m);
      if (!(await fs.promises.stat(file).then((s) => s.isFile(), () => false))) continue;
      (out[loc] = out[loc] || {})[kind] = { ...pub(m), path: file };
    }
  }
  return out;
}

const legacyOf = (leg, kind) => {
  const files = (leg && leg.linux_files) || [];
  return kind === 'linux_bin' ? files.find((f) => /\.bin$/i.test(f)) : kind === 'linux_json' ? files.find((f) => /\.json$/i.test(f)) : (leg && leg.windows_file) || undefined;
};

/** The settings as the install uses them: older absolute paths, with an uploaded file of the same kind taking the place of its path. */
async function effectiveLocations(legacy = {}) {
  const up = await uploaded(); const by = new Map();
  const slot = (name) => { const k = norm(name); if (!by.has(k)) by.set(k, { name, leg: null, up: {} }); return by.get(k); };
  for (const [n, p] of Object.entries(legacy || {})) slot(n).leg = p;
  for (const [n, u] of Object.entries(up)) slot(n).up = u;
  const out = {};
  for (const { name, leg, up: u } of by.values()) {
    const files = (leg && leg.linux_files) || [];
    const extra = files.filter((f) => !/\.(bin|json)$/i.test(f));
    out[name] = {
      linux_files: [(u.linux_bin && u.linux_bin.path) || legacyOf(leg, 'linux_bin'), (u.linux_json && u.linux_json.path) || legacyOf(leg, 'linux_json'), ...extra].filter(Boolean),
      windows_file: (u.windows_exe && u.windows_exe.path) || legacyOf(leg, 'windows_exe') || '',
    };
  }
  return out;
}

/** For the settings screen: per location and kind, the uploaded file or the older path, or null. */
async function overview(legacy, names) {
  const up = await uploaded(); const upBy = new Map(Object.entries(up).map(([k, v]) => [norm(k), v]));
  const legBy = new Map(Object.entries(legacy || {}).map(([k, v]) => [norm(k), v]));
  return Object.fromEntries(names.map((n) => {
    const u = upBy.get(norm(n)) || {}; const l = legBy.get(norm(n));
    return [n, Object.fromEntries(Object.keys(KINDS).map((kind) => {
      const { path: _p, ...m } = u[kind] || {};
      return [kind, u[kind] ? m : legacyOf(l, kind) ? { legacy_path: legacyOf(l, kind) } : null];
    }))];
  }));
}

/** Take the uploaded temp file `tmp` (on this volume, in INCOMING) as the new current file of `kind` for `location`. */
async function accept({ location, kind, tmp, originalName, user }) {
  if (!Object.hasOwn(KINDS, String(kind))) throw bad('Unknown setup file type');
  const spec = KINDS[kind];
  const loc = cleanLocation(location);
  const name = spec.fixed || safeName(originalName, spec.ext, spec.label);
  const st = await fs.promises.stat(tmp);
  if (!st.size) throw bad('The file is empty');
  if (st.size > spec.max) throw bad(`${spec.label} is larger than ${spec.max / MB} MB`);
  await check(kind, tmp, st.size);
  const sha256 = await hashFile(tmp);
  const id = crypto.randomBytes(6).toString('hex');
  const dir = path.join(DIR, slugOf(loc), kind, id);
  // Everything that touches the folders and the settings runs one request at a time: a folder is never on disk without being named, while another upload's
  // clean-up or a remove is looking at the slot.
  return serial(async () => {
    let meta;
    try {
      await fs.promises.mkdir(dir, { recursive: true });
      await fs.promises.rename(tmp, path.join(dir, name));
      await fs.promises.chmod(path.join(dir, name), 0o600).catch(() => {});
      const map = await getSetting(KEY, {}); const key = keyOf(map, loc); const slots = { ...(map[key] || {}) };
      const old = slots[kind];
      meta = { id, name, size: st.size, sha256, version: versionOf(name), uploaded_at: new Date().toISOString(), uploaded_by: (user && user.email) || null, previous: old ? old.id : null };
      slots[kind] = meta; map[key] = slots;
      await setSetting(KEY, map);   // the new file is current before the old ones go
    } catch (e) { await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {}); throw e; }
    const keep = new Set([id, meta.previous]); const kd = path.join(DIR, slugOf(loc), kind);
    try { for (const d of await fs.promises.readdir(kd)) if (!keep.has(d)) await fs.promises.rm(path.join(kd, d), { recursive: true, force: true }); } catch { /* the upload itself worked; old folders go on the next one */ }
    return pub(meta);
  });
}

/** Remove the uploaded file of `kind` for `location` (and the kept previous version). Resolves to what was removed, or null. */
function remove(location, kind) {
  if (!Object.hasOwn(KINDS, String(kind))) throw bad('Unknown setup file type');
  const loc = cleanLocation(location);
  return serial(async () => {
    const map = await getSetting(KEY, {}); const key = keyOf(map, loc); const old = map[key] && map[key][kind];
    if (old) { const slots = { ...map[key] }; delete slots[kind]; if (Object.keys(slots).length) map[key] = slots; else delete map[key]; await setSetting(KEY, map); }
    await fs.promises.rm(path.join(DIR, slugOf(loc), kind), { recursive: true, force: true });
    return old ? pub(old) : null;
  });
}

/** A file system error an administrator can fix (read-only or missing folder, disk full) as a message, anything else unchanged. */
function friendly(e) {
  if (e && ['EROFS', 'EACCES', 'EPERM', 'ENOENT', 'ENOSPC'].includes(e.code)) return bad(`The server cannot save the file in ${DIR} (${e.code}). Make that folder writable for the inventory service (see deploy/inventory-backend.service), then try again.`);
  return e;
}

module.exports = { DIR, INCOMING, MAX_BYTES, KINDS, EXT, safeName, slugOf, uploaded, effectiveLocations, overview, accept, remove, friendly, legacyOf };
