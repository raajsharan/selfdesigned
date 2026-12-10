// Registers a hypervisor for discovery when an inventory record says it is one: OS Type "VMware ESXi" / "VMware vCenter" goes to
// Migration & Discovery > VMware Discovery, "Proxmox" to Proxmox Discovery, and OS Type Windows with OS Version Hyper-V to Windows Hypervisor. Runs after the record is saved; it never fails the save.
const db = require('../config/db');
const { encrypt, decrypt } = require('../utils/crypto');
const { getSetting } = require('./settingsService');
const { loginFields } = require('./hostnameRenameService');
const { audit } = require('./auditService');
const { validHost } = require('../utils/hostName');

/** Which discovery an OS Type value belongs to: 'vmware', 'proxmox', 'hyperv' (Windows whose OS Version says Hyper-V) or null. */
const kindOf = (os, version) => (/proxmox/i.test(os || '') ? 'proxmox' : /esxi|vmware|vcenter|vsphere/i.test(os || '') ? 'vmware' : /windows/i.test(os || '') && /\bhyper-?v\b/i.test(version || '') ? 'hyperv' : null);
const TABLE = { vmware: 'vmware_servers', proxmox: 'proxmox_servers', hyperv: 'hyperv_servers' };
/** The record's OS Version: the page's field that is called that (pages rarely give it a role; "BIOS Version" is not it). A page without such a field has no OS Version. */
function osVersionOf(page, rec) {
  const fields = (page.config.fields || []).filter((x) => x.type !== 'password');
  const exact = (x) => /^(os[\s_-]*version|operating[\s_-]*system[\s_-]*version)$/i.test(String(x.label || x.key).trim());
  const loose = (x) => /(^|[^a-z0-9])(os|operating[\s_-]*system)[\s_-]*version/i.test(`${x.label || ''}`) || /^(os[\s_-]*version|operating[\s_-]*system[\s_-]*version)$/i.test(String(x.key));
  const f = fields.find(exact) || fields.find(loose);
  return f ? String((rec.data || {})[f.key] ?? '') : '';
}
/** Windows hypervisors are taken from the "Virtual Env. Records" page only. */
const isVenvPage = (page) => /virtual[\s_-]*env/i.test(`${page.title || ''} ${page.slug || ''}`);
/** A saved login that is not usable yet (placeholder or empty): the server was registered without it. */
function loginMissing(s) {
  if (!String(s.username || '').trim() || s.username === NONE) return true;
  try { return decrypt(s.password_encrypted) === NONE; } catch { return true; }
}
const NONE = '-';   // stored for a login that is not known yet (the column cannot be empty); the server stays disabled until it is replaced
const LABEL = { vmware: 'VMware Discovery', proxmox: 'Proxmox Discovery', hyperv: 'Windows Hypervisor' };

async function freeName(table, base) {
  const taken = new Set((await db.query(`SELECT lower(name) AS n FROM ${table}`)).rows.map((r) => r.n));
  let name = base.slice(0, 120); let i = 2;
  while (taken.has(name.toLowerCase())) name = `${base.slice(0, 110)} (${i++})`;
  return name;
}

/**
 * `rec` = the saved inventory_records row. Resolves to null (nothing to do) or { kind, action, id, message }.
 * The record's own login is copied only for users allowed to view passwords, exactly as for renaming a host.
 */
async function sync(req, page, rec) {
  const kind = kindOf(rec.os_type, osVersionOf(page, rec));
  const gone = !kind || rec.is_decommissioned || rec.is_deleted;
  if (gone || (kind === 'hyperv' && !isVenvPage(page))) {
    // A record that was registered as a Hyper-V host and no longer is one: its server stops being discovered and is detached from the record (enable it again to keep it as a manual server).
    if (gone && rec.id) await db.query('UPDATE hyperv_servers SET enabled = FALSE, record_id = NULL, last_error = $2 WHERE record_id = $1', [rec.id, 'The record on Virtual Env. Records is no longer a Windows Hyper-V host (OS Type or OS Version changed), so discovery was switched off. Enable it here to keep this server.']);
    return null;
  }
  const table = TABLE[kind]; const host = String(rec.ip_address || '').trim();
  if (!host) return { kind, action: 'skipped', message: `Not added to ${LABEL[kind]}: the record has no IP address.` };
  if (!validHost(host)) return { kind, action: 'skipped', message: `Not added to ${LABEL[kind]}: "${host.slice(0, 60)}" is not a usable host name or IP address (no loopback or link-local addresses).` };

  const cfg = await getSetting('hostname_pattern', {});
  const { user: uf, password: pf } = loginFields(page.config.fields || [], cfg);
  const username = uf ? String(rec.data[uf.key] || '').trim() : '';
  const enc = pf ? rec.secrets[pf.key] : null;
  const mayUse = !!(req.user.isSuper || req.user.can_view_passwords);
  let password = ''; try { if (enc && mayUse) password = decrypt(enc); } catch { password = ''; }

  const found = (await db.query(`SELECT * FROM ${table} WHERE record_id = $1 OR lower(host) = lower($2) ORDER BY (record_id = $1) DESC NULLS LAST LIMIT 1`, [rec.id, host])).rows[0];
  if (found && found.record_id !== rec.id) return { kind, action: 'exists', id: found.id, message: `Already in ${LABEL[kind]} as "${found.name}".` };

  if (kind === 'vmware' || kind === 'hyperv') {
    const complete = !!(username && password);
    const why = !complete ? (mayUse ? 'Save a username and password on the record' : 'Needs a user who may view passwords') : null;
    if (!found) {
      const name = await freeName(table, rec.hostname || rec.vm_name || host);
      const { rows } = kind === 'hyperv'
        ? await db.query('INSERT INTO hyperv_servers (name, host, username, password_encrypted, enabled, last_error, record_id) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id',
          [name, host, username, encrypt(password || NONE), complete, why && `Login missing: ${why}, then enable the server here.`, rec.id])
        : await db.query(
          `INSERT INTO vmware_servers (name, host, username, password_encrypted, verify_ssl, is_standalone_esxi, enabled, last_error, record_id)
           VALUES ($1,$2,$3,$4,FALSE,$5,$6,$7,$8) RETURNING id`, [name, host, username, encrypt(password || NONE), /esxi/i.test(rec.os_type), complete, why && `Login missing: ${why}, then enable the server here.`, rec.id]);
      audit(req, 'create', `${kind}_server`, rows[0].id, { name, source: 'inventory record', record: rec.id });
      if (complete) require(kind === 'hyperv' ? './hypervService' : './vmwareService').discover(rows[0].id).catch((e) => console.warn(`[discovery] first run for ${name}: ${e.message}`));
      return { kind, action: 'created', id: rows[0].id, message: complete ? `Added to ${LABEL[kind]} as "${name}"; the first discovery is running.` : `Added to ${LABEL[kind]} as "${name}" but disabled: ${why}.` };
    }
    // Registered earlier from this record: follow its IP address, and finish a login that was missing.
    // The saved login only ever goes to the address it was saved with: a server whose login works is moved to the record's new address
    // only together with the login saved on the record (a user who may view passwords), never alone.
    const sets = []; const v = [];
    const moved = found.host !== host; const incomplete = !found.enabled && loginMissing(found);
    const setLogin = () => { v.push(username || found.username); sets.push(`username = $${v.length}`); v.push(encrypt(password)); sets.push(`password_encrypted = $${v.length}`); };
    if (incomplete && complete) { if (moved) { v.push(host); sets.push(`host = $${v.length}`); } setLogin(); sets.push('enabled = TRUE', 'last_error = NULL'); }
    else if (moved && password) { v.push(host); sets.push(`host = $${v.length}`); setLogin(); }
    else if (moved && incomplete) { v.push(host); sets.push(`host = $${v.length}`); }   // nothing secret to protect yet
    if (!sets.length) return moved ? { kind, action: 'unchanged', id: found.id, message: `The record's IP address changed, but "${found.name}" keeps its old address until a user who may view passwords saves the record (its login is never sent to a new address on its own).` } : { kind, action: 'unchanged', id: found.id };
    v.push(found.id); await db.query(`UPDATE ${table} SET ${sets.join(', ')} WHERE id = $${v.length}`, v);
    audit(req, 'update', `${kind}_server`, found.id, { name: found.name, source: 'inventory record' });
    if (incomplete && complete) require(kind === 'hyperv' ? './hypervService' : './vmwareService').discover(found.id).catch(() => {});
    return { kind, action: 'updated', id: found.id, message: `${LABEL[kind]} entry "${found.name}" updated from the record.` };
  }

  // Proxmox is reached with a username + realm + password (or an API token), which the record does not tell apart: register it disabled.
  if (found) {
    if (found.host === host) return { kind, action: 'unchanged', id: found.id };
    if (found.token_id || found.username) return { kind, action: 'unchanged', id: found.id };   // a working entry is never moved without its login being typed again
    await db.query('UPDATE proxmox_servers SET host = $1 WHERE id = $2', [host, found.id]);
    return { kind, action: 'updated', id: found.id, message: `${LABEL[kind]} entry "${found.name}" now uses ${host}.` };
  }
  const name = await freeName(table, rec.hostname || rec.vm_name || host);
  const { rows } = await db.query(
    `INSERT INTO proxmox_servers (name, host, port, token_id, token_secret_encrypted, verify_ssl, enabled, last_error, record_id)
     VALUES ($1,$2,8006,'',$3,FALSE,FALSE,$4,$5) RETURNING id`, [name, host, encrypt(NONE), 'Login needed: add the username and password (or an API token) here, then enable the server.', rec.id]);
  audit(req, 'create', 'proxmox_server', rows[0].id, { name, source: 'inventory record', record: rec.id });
  return { kind, action: 'created', id: rows[0].id, message: `Added to ${LABEL[kind]} as "${name}" but disabled: add the username and password there, then enable it.` };
}

/** Never lets a problem here fail or slow the save: the record is already stored. */
async function safeSync(req, page, rec) {
  try { return await sync(req, page, rec); } catch (e) { console.warn(`[discovery] could not register ${rec && rec.id}: ${e.message}`); return null; }
}

/**
 * Registers the Windows hypervisors that already are on the "Virtual Env. Records" page (saved before this page existed).
 * The same rules as a save apply: the login is copied only when the caller may view passwords.
 */
async function syncExisting(req) {
  const { rows } = await db.query(`SELECT r.*, p.slug, p.title, p.config FROM inventory_records r JOIN inventory_pages p ON p.id = r.page_id
    WHERE r.is_deleted = FALSE AND r.is_decommissioned = FALSE AND p.kind = 'records' AND r.os_type ILIKE '%windows%'`);
  const out = { checked: 0, created: 0, updated: 0, unchanged: 0, exists: 0, skipped: 0, notes: [] };
  for (const r of rows) {
    const page = { slug: r.slug, title: r.title, config: r.config };
    if (!req.user.pages.has(`page:${r.slug}`) || !isVenvPage(page) || kindOf(r.os_type, osVersionOf(page, r)) !== 'hyperv') continue;
    out.checked++;
    const x = await safeSync(req, page, r); const who = r.hostname || r.vm_name || r.ip_address || r.id;
    if (!x) continue;
    if (x.action === 'unchanged') out.unchanged++; else if (x.action === 'created') out.created++; else if (x.action === 'updated') out.updated++; else if (x.action === 'exists') out.exists++; else if (x.action === 'skipped') out.skipped++;
    if (x.action === 'skipped' || (x.action === 'created' && /disabled/.test(x.message || ''))) out.notes.push(`${who}: ${x.message}`);
  }
  return out;
}

module.exports = { sync: safeSync, kindOf, syncExisting };
