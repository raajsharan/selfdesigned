// The Nessus Agent setup file for Windows: an .msi package or an .exe. An admin uploads it from the website (Nessus Agent Status > Install settings)
// and uploads a new one whenever Tenable releases a new version: the new file replaces the old one. It is the same file for every location. It is kept on
// this server, outside the web root, and copied to each Windows asset by the install playbook.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { getSetting, setSetting } = require('./settingsService');
const { bad } = require('../utils/httpError');

const KEY = 'nessus_installer';
const ROOT = process.env.AGENT_FILES_DIR || path.resolve(__dirname, '../../../var/agent-files');
const DIR = path.join(ROOT, 'nessus-windows');
const INCOMING = path.join(DIR, '.incoming');
const MAX_BYTES = 300 * 1024 * 1024;
const OLE_MAGIC = Buffer.from('d0cf11e0a1b11ae1', 'hex');   // every .msi is an OLE compound file
const SETUP = /\.(msi|exe)$/i;

const typeOf = (name) => (/\.exe$/i.test(name) ? 'exe' : 'msi');

/** A file name that is safe to keep on disk and to copy to a Windows box: letters, digits, dot, dash, underscore; ends .msi or .exe (lower-case). */
function safeName(original) {
  const base = path.basename(String(original || '').replace(/\\/g, '/'));
  const name = base.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._-]+/, '').replace(/\.[A-Za-z0-9]+$/, (e) => e.toLowerCase());
  if (!SETUP.test(name) || name.length < 5 || name.length > 100) throw bad('Upload the Nessus Agent Windows setup file: a file ending in .msi or .exe');
  return name;
}
const versionOf = (name) => (String(name).match(/(\d+\.\d+\.\d+(?:\.\d+)?)/) || [])[1] || null;

/** The stored setup file as { name, type, size, sha256, uploaded_at, uploaded_by, version, path }, or null when none is uploaded (or the file is gone). */
async function current() {
  const m = await getSetting(KEY, {});
  if (!m.name) return null;
  const file = path.join(DIR, m.name);
  try { if (!fs.statSync(file).isFile()) return null; } catch { return null; }
  return { ...m, type: typeOf(m.name), path: file };
}
const info = async () => { const c = await current(); if (!c) return null; const { path: _p, ...rest } = c; return rest; };

// The setting and the folder change one request at a time: a clean-up never meets another upload's file before it is named.
let lock = Promise.resolve();
const serial = (fn) => { const p = lock.then(fn); lock = p.catch(() => {}); return p; };

/** Take the uploaded temp file `tmp` (already on this volume, in INCOMING): check it really is a setup file of its type, then make it the current one. */
async function accept(tmp, originalName, user) {
  const name = safeName(originalName);
  const st = await fs.promises.stat(tmp);
  if (!st.size) throw bad('The file is empty');
  if (st.size > MAX_BYTES) throw bad(`The file is larger than ${MAX_BYTES / 1024 / 1024} MB`);
  const exe = typeOf(name) === 'exe';
  const fd = await fs.promises.open(tmp, 'r');
  try {
    const head = Buffer.alloc(8); await fd.read(head, 0, 8, 0);
    if (exe ? !(head[0] === 0x4d && head[1] === 0x5a) : !head.equals(OLE_MAGIC)) throw bad(exe ? 'That file is not a Windows setup program (.exe)' : 'That file is not a Windows Installer (.msi) package');
  } finally { await fd.close(); }
  const sha256 = await new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256'); fs.createReadStream(tmp).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
  return serial(async () => {
    await fs.promises.mkdir(DIR, { recursive: true });
    const old = await getSetting(KEY, {});
    await fs.promises.rename(tmp, path.join(DIR, name));   // atomic replace when the same name is uploaded again
    await fs.promises.chmod(path.join(DIR, name), 0o600).catch(() => {});
    // The new file becomes current first, then older ones go: the setting never names a file that is gone. The previous version stays until the
    // next upload, so an install batch that started with it can finish.
    const previous = old.name && old.name !== name ? old.name : (old.previous !== name ? old.previous : null) || null;
    const meta = { name, type: typeOf(name), previous, size: st.size, sha256, uploaded_at: new Date().toISOString(), uploaded_by: user.email || null, version: versionOf(name) };
    await setSetting(KEY, meta);
    const keep = new Set([name, meta.previous]);
    for (const f of await fs.promises.readdir(DIR)) if (!keep.has(f) && SETUP.test(f)) await fs.promises.rm(path.join(DIR, f), { force: true });
    return meta;
  });
}

/** Remove the setup file (and the kept previous version): Windows installs are blocked until a new one is uploaded. */
function remove() {
  return serial(async () => {
    const c = await current();
    await setSetting(KEY, { name: null, previous: null });
    if (await fs.promises.stat(DIR).catch(() => null)) for (const f of await fs.promises.readdir(DIR)) if (SETUP.test(f)) await fs.promises.rm(path.join(DIR, f), { force: true });
    return c;
  });
}

/** A file system error that an administrator can fix (read-only or missing folder, disk full) as a message, anything else unchanged. */
function friendly(e) {
  if (e && ['EROFS', 'EACCES', 'EPERM', 'ENOENT', 'ENOSPC'].includes(e.code)) return bad(`The server cannot save the file in ${DIR} (${e.code}). Make that folder writable for the inventory service (see deploy/inventory-backend.service), then try again.`);
  return e;
}

module.exports = { DIR, INCOMING, MAX_BYTES, SETUP, safeName, current, info, accept, remove, friendly };
