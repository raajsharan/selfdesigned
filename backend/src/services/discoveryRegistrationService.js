// Registers a hypervisor for discovery when an inventory record says it is one: OS Type "VMware ESXi" / "VMware vCenter" goes to
// Migration & Discovery > VMware Discovery, "Proxmox" to Proxmox Discovery, and OS Type "Hyper-V" (or Windows with OS Version Hyper-V) to Windows Hypervisor,
// each with the username and password saved on the record. Runs after the record is saved; it never fails the save.
const db = require('../config/db');
const { encrypt, decrypt } = require('../utils/crypto');
const { getSetting } = require('./settingsService');
const { loginFields } = require('./hostnameRenameService');
const { audit } = require('./auditService');
const { validHost } = require('../utils/hostName');

const NONE = '-';   // stored for a login that is not known yet (the column cannot be empty); the server stays disabled until it is replaced
const TABLE = { vmware: 'vmware_servers', proxmox: 'proxmox_servers', hyperv: 'hyperv_servers' };
const LABEL = { vmware: 'VMware Discovery', proxmox: 'Proxmox Discovery', hyperv: 'Windows Hypervisor' };
const SERVICE = { vmware: './vmwareService', proxmox: './proxmoxService', hyperv: './hypervService' };

/** Which discovery an OS Type value belongs to: 'vmware', 'proxmox', 'hyperv' (Windows whose OS Version says Hyper-V, or an OS Type that says Hyper-V itself) or null. */
const kindOf = (os, version) => {
  const o = String(os || ''); const v = String(version || '');
  if (/proxmox|\bpve\b/i.test(o)) return 'proxmox';
  if (/esxi|vmware|vcenter|vsphere|\besx\b/i.test(o)) return 'vmware';
  if (/\bhyper-?v\b/i.test(o)) return 'hyperv';
  return /windows/i.test(o) && /\bhyper-?v\b/i.test(v) ? 'hyperv' : null;
};

// Pages often give their fields no role, so the record's promoted columns (os_type, ip_address ...) are empty: find the value by the field's label then.
const label = (x) => String(x.label || x.key).trim();
// The first field that matches the tests in order of preference AND holds a value (an empty "Management IP" does not hide a filled "IP Address").
const valueOf = (page, rec, ...tests) => {
  const fields = (page.config.fields || []).filter((x) => x.type !== 'password' && x.type !== 'hostname_suggest');
  for (const test of tests) {
    for (const f of fields.filter(test)) { const v = String((rec.data || {})[f.key] ?? '').trim(); if (v) return v; }
  }
  return '';
};
const osTypeOf = (page, rec) => String(rec.os_type || '').trim()
  || valueOf(page, rec, (x) => /^os[\s_-]*type$/i.test(label(x)), (x) => /^operating[\s_-]*system[\s_-]*type$/i.test(label(x)), (x) => /^(os|operating[\s_-]*system)$/i.test(label(x)), (x) => /(^|[^a-z0-9])os[\s_-]*type/i.test(label(x)));   // "Platform" is not an OS Type
const ipOf = (page, rec) => String(rec.ip_address || '').trim()
  || valueOf(page, rec, (x) => /^(ip|ip[\s_-]*address)$/i.test(label(x)), (x) => /^(host[\s_-]*ip|server[\s_-]*ip|(mgmt|management)[\s_-]*ip)$/i.test(label(x)), (x) => x.type === 'ip');
const nameOf = (page, rec) => String(rec.hostname || rec.vm_name || '').trim()
  || valueOf(page, rec, (x) => /^(host[\s_-]*name|server[\s_-]*name|vm[\s_-]*name|name|esxi[\s_-]*name)$/i.test(label(x)));
/** The record's OS Version: the page's field that is called that (pages rarely give it a role; "BIOS Version" is not it). A page without such a field has no OS Version. */
function osVersionOf(page, rec) {
  const fields = (page.config.fields || []).filter((x) => x.type !== 'password');
  const exact = (x) => /^(os[\s_-]*version|operating[\s_-]*system[\s_-]*version)$/i.test(label(x));
  const loose = (x) => /(^|[^a-z0-9])(os|operating[\s_-]*system)[\s_-]*version/i.test(`${x.label || ''}`) || /^(os[\s_-]*version|operating[\s_-]*system[\s_-]*version)$/i.test(String(x.key));
  const f = fields.find(exact) || fields.find(loose);
  return f ? String((rec.data || {})[f.key] ?? '') : '';
}
/** Windows hypervisors are taken from the "Virtual Env. Records" page only. */
const isVenvPage = (page) => /virtual[\s_-]*env/i.test(`${page.title || ''} ${page.slug || ''}`);

const secretText = (enc) => { try { return enc ? decrypt(enc) : ''; } catch { return ''; } };
const hasSecret = (enc) => { const v = secretText(enc); return !!v && v !== NONE; };
/** A saved login that is not usable yet (placeholder or empty): the server was registered without it. */
const loginMissing = (s) => !(s.token_id && hasSecret(s.token_secret_encrypted)) && (!String(s.username || '').trim() || s.username === NONE || !hasSecret(s.password_encrypted));

async function freeName(table, base) {
  const taken = new Set((await db.query(`SELECT lower(name) AS n FROM ${table}`)).rows.map((r) => r.n));
  let name = base.slice(0, 120); let i = 2;
  while (taken.has(name.toLowerCase())) name = `${base.slice(0, 110)} (${i++})`;
  return name;
}

/**
 * `rec` = the saved inventory_records row; `typed` = the password values sent in this very save ({ fieldKey: text });
 * `before` = the record as it was before this save (an update), so a change of address made by THIS save can be told from an old one.
 * Resolves to null (nothing to do) or { kind, action, id, message }.
 * Who may register: a user with write access to that discovery page (the same people who can add a server there). The record's login is copied for a
 * user who may view passwords (as for renaming a host), or when the password was typed in this same save: the user knows it, so using it tells them
 * nothing. A stored login is never sent to a new address unless this very save brought either the password or the address change.
 */
async function sync(req, page, rec, typed = {}, before = null) {
  const os = osTypeOf(page, rec);
  const kind = kindOf(os, osVersionOf(page, rec));
  const gone = !kind || rec.is_decommissioned || rec.is_deleted;
  if (gone || (kind === 'hyperv' && !isVenvPage(page))) {
    // A record that was registered as a Hyper-V host and no longer is one: its server stops being discovered and is detached from the record (enable it again to keep it as a manual server).
    if (gone && rec.id) await db.query('UPDATE hyperv_servers SET enabled = FALSE, record_id = NULL, last_error = $2 WHERE record_id = $1', [rec.id, 'The record on Virtual Env. Records is no longer a Windows Hyper-V host (OS Type or OS Version changed), so discovery was switched off. Enable it here to keep this server.']);
    return null;
  }
  const table = TABLE[kind]; const host = ipOf(page, rec);
  if (!(req.user.canWrite && req.user.pages && req.user.pages.has(kind))) return { kind, action: 'skipped', message: `Not added to ${LABEL[kind]}: your role has no write access to that page. Someone who has can use "Add servers from existing records" there.` };
  if (!host) return { kind, action: 'skipped', message: `Not added to ${LABEL[kind]}: the record has no IP address.` };
  if (!validHost(host)) return { kind, action: 'skipped', message: `Not added to ${LABEL[kind]}: "${host.slice(0, 60)}" is not a usable host name or IP address (no loopback or link-local addresses).` };

  const cfg = await getSetting('hostname_pattern', {});
  const { user: uf, password: pf } = loginFields(page.config.fields || [], cfg);
  const username = uf ? String(rec.data[uf.key] || '').trim() : '';
  const enc = pf ? (rec.secrets || {})[pf.key] : null;
  const mayUse = !!(req.user.isSuper || req.user.can_view_passwords);
  const typedPw = pf && enc && typeof typed[pf.key] === 'string' ? typed[pf.key] : '';   // only when the password really was kept on the record (a "show if" rule can drop it)
  const password = typedPw || (enc && mayUse ? secretText(enc) : '');

  const found = (await db.query(`SELECT * FROM ${table} WHERE record_id = $1 OR lower(host) = lower($2) ORDER BY (record_id = $1) DESC NULLS LAST LIMIT 1`, [rec.id, host])).rows[0];
  if (found && found.record_id !== rec.id) return { kind, action: 'exists', id: found.id, message: `Already in ${LABEL[kind]} as "${found.name}".` };

  const complete = !!(username && password);
  const why = complete ? null : !username ? `No username was found on the record (${uf ? `field "${uf.label || uf.key}" is empty` : 'the page has no username field'})`
    : !pf ? 'The page has no password field' : !enc ? 'No password is saved on the record' : 'Type the password when saving the record (a user without the "view passwords" permission can only use a password typed in that same save)';
  const discover = (id, name) => require(SERVICE[kind]).discover(id).catch((e) => console.warn(`[discovery] first run for ${name}: ${e.message}`));

  if (!found) {
    // One Proxmox server reads its whole cluster: a node that a registered server already lists is not registered again (each would list every VM).
    if (kind === 'proxmox') {
      const node = nameOf(page, rec);
      const covered = node && (await db.query('SELECT s.name FROM proxmox_servers s JOIN proxmox_vms v ON v.server_id = s.id WHERE lower(v.node) = lower($1) OR lower(v.node) = lower(split_part($1, \'.\', 1)) LIMIT 1', [node])).rows[0];
      if (covered) return { kind, action: 'exists', message: `The node "${node}" is already covered by "${covered.name}" in ${LABEL[kind]} (one Proxmox server reads the whole cluster).` };
    }
    const name = await freeName(table, nameOf(page, rec) || host); const err = why && `Login missing: ${why}, then enable the server here.`; const pwEnc = encrypt(password || NONE);
    const { rows } = kind === 'hyperv'
      ? await db.query('INSERT INTO hyperv_servers (name, host, username, password_encrypted, enabled, last_error, record_id) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id', [name, host, username, pwEnc, complete, err, rec.id])
      : kind === 'vmware'
        ? await db.query(`INSERT INTO vmware_servers (name, host, username, password_encrypted, verify_ssl, is_standalone_esxi, enabled, last_error, record_id)
            VALUES ($1,$2,$3,$4,FALSE,$5,$6,$7,$8) RETURNING id`, [name, host, username, pwEnc, /esxi/i.test(os), complete, err, rec.id])
        : await db.query(`INSERT INTO proxmox_servers (name, host, port, username, realm, password_encrypted, token_id, token_secret_encrypted, verify_ssl, enabled, last_error, record_id)
            VALUES ($1,$2,8006,$3,'pam',$4,'',$5,FALSE,$6,$7,$8) RETURNING id`, [name, host, username, pwEnc, encrypt(NONE), complete, err, rec.id]);   // "user@realm" in the username picks another realm
    audit(req, 'create', `${kind}_server`, rows[0].id, { name, source: 'inventory record', record: rec.id });
    if (complete) discover(rows[0].id, name);
    return { kind, action: 'created', id: rows[0].id, message: complete ? `Added to ${LABEL[kind]} as "${name}" with the login from the record; the first discovery is running.` : `Added to ${LABEL[kind]} as "${name}" but disabled: ${why}.` };
  }

  // Registered earlier from this record: follow its IP address, and finish a login that was missing.
  // The saved login only ever goes to the address it was saved with. A server whose login works is moved to the record's new address only
  // together with the login from the record, and only when THIS save brought it: the password was typed in it, or the address was changed in it by
  // a user who may view passwords. An address that was changed earlier (by anyone) and a later save by someone else never move it. A Proxmox API token is never moved.
  const sets = []; const v = [];
  const moved = found.host !== host; const incomplete = !found.enabled && loginMissing(found);
  const tokenLocked = !!(found.token_id && hasSecret(found.token_secret_encrypted));
  const addressChangedNow = !!before && ipOf(page, before) !== host;
  const setHost = () => { v.push(host); sets.push(`host = $${v.length}`); };
  const setLogin = () => { v.push(username || found.username); sets.push(`username = $${v.length}`); v.push(encrypt(password)); sets.push(`password_encrypted = $${v.length}`); };
  let message;
  if (incomplete && complete) { if (moved) setHost(); setLogin(); sets.push('enabled = TRUE', 'last_error = NULL'); }
  else if (moved && password && !tokenLocked && (typedPw || addressChangedNow)) { setHost(); setLogin(); }
  else if (moved && incomplete) setHost();   // nothing secret to protect yet
  else if (typedPw && complete && !moved && !tokenLocked && !incomplete && (secretText(found.password_encrypted) !== typedPw || found.username !== username)) { setLogin(); sets.push('enabled = TRUE', 'last_error = NULL'); }   // the password was typed again: the server follows it
  if (!sets.length) {
    if (moved) message = tokenLocked ? `The record's IP address changed, but "${found.name}" signs in with an API token, which is never sent to a new address on its own. Change its address in ${LABEL[kind]} > Servers and enter the token secret again.`
      : `The record's IP address changed, but "${found.name}" keeps its old address: its saved login is only sent to a new address when the password is typed in the same save (or the address is changed by a user who may view passwords). Save the record again with the password typed in, or change the server's address in ${LABEL[kind]} > Servers.`;
    else if (incomplete && !complete) message = `"${found.name}" is still disabled: ${why}.`;
    return { kind, action: 'unchanged', id: found.id, ...(message ? { message } : {}) };
  }
  v.push(found.id); await db.query(`UPDATE ${table} SET ${sets.join(', ')} WHERE id = $${v.length}`, v);
  audit(req, 'update', `${kind}_server`, found.id, { name: found.name, source: 'inventory record' });
  if (sets.includes('enabled = TRUE')) discover(found.id, found.name);
  return { kind, action: 'updated', id: found.id, message: `${LABEL[kind]} entry "${found.name}" updated from the record.` };
}

/** Never lets a problem here fail or slow the save: the record is already stored. */
async function safeSync(req, page, rec, typed, before) {
  try { return await sync(req, page, rec, typed || {}, before || null); } catch (e) { console.warn(`[discovery] could not register ${rec && rec.id}: ${e.message}`); return null; }
}

/**
 * Registers the hypervisors that already are in the inventory (saved before, or on a page whose fields had no roles). `only` = 'vmware' | 'proxmox' | 'hyperv'
 * limits it to one discovery page. The same rules as a save apply: the login is copied only when the caller may view passwords.
 */
async function syncExisting(req, only) {
  const pages = (await db.query("SELECT id, slug, title, config FROM inventory_pages WHERE kind = 'records' ORDER BY id")).rows.filter((p) => req.user.pages.has(`page:${p.slug}`));
  const out = { checked: 0, created: 0, updated: 0, unchanged: 0, exists: 0, skipped: 0, notes: [] };
  for (const page of pages) {
    // Records that mention a hypervisor anywhere are looked at; the exact test is kindOf.
    const { rows } = await db.query(`SELECT * FROM inventory_records WHERE page_id = $1 AND is_deleted = FALSE AND is_decommissioned = FALSE AND data::text ~* 'esx|vmware|vcenter|vsphere|proxmox|pve|hyper' ORDER BY id`, [page.id]);
    for (const r of rows) {
      const kind = kindOf(osTypeOf(page, r), osVersionOf(page, r));
      if (!kind || (only && kind !== only) || (kind === 'hyperv' && !isVenvPage(page))) continue;
      out.checked++;
      const x = await safeSync(req, page, r); const who = nameOf(page, r) || ipOf(page, r) || r.id;
      if (!x) continue;
      if (x.action === 'unchanged') out.unchanged++; else if (x.action === 'created') out.created++; else if (x.action === 'updated') out.updated++; else if (x.action === 'exists') out.exists++; else if (x.action === 'skipped') out.skipped++;
      if (x.action === 'skipped' || (x.action === 'created' && /disabled/.test(x.message || ''))) out.notes.push(`${who}: ${x.message}`);
    }
  }
  return out;
}

module.exports = { sync: safeSync, kindOf, syncExisting, osTypeOf, osVersionOf, nameOf, ipOf, isVenvPage };
