// Registers a hypervisor for discovery when an inventory record says it is one: OS Type "VMware ESXi" / "VMware vCenter" goes to
// Migration & Discovery > VMware Discovery, "Proxmox" to Proxmox Discovery, and OS Type "Hyper-V" (or Windows with OS Version Hyper-V) to Windows Hypervisor,
// each with the username and password saved on the record. Runs after the record is saved; it never fails the save. A later change follows the OS Type: a record that stops being
// that kind (or is deleted / decommissioned) has its server switched off, and switched on again when it comes back.
const db = require('../config/db');
const { encrypt, decrypt } = require('../utils/crypto');
const { getSetting, setSetting } = require('./settingsService');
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

const NOUN = { vmware: 'VMware ESXi / vCenter host', proxmox: 'Proxmox host', hyperv: 'Windows Hyper-V host' };
const same = (a, b) => a !== null && a !== undefined && b !== null && b !== undefined && String(a) === String(b);

/** Why a server is switched off, worded for the "Last error" column of its Servers tab. `state` = 'deleted' | 'decommissioned'; otherwise the record is alive and its OS Type decides. */
const reasonFor = (state, os = '', now = null) => (kind) => {
  if (state === 'deleted') return 'The inventory record was deleted (it is in the Recycle Bin), so discovery was switched off. Restoring the record switches it on again.';
  if (state === 'decommissioned') return 'The inventory record was decommissioned, so discovery was switched off. Reactivating the record switches it on again.';
  const shown = String(os || '').slice(0, 60);
  return now ? `The record's OS Type is now "${shown}", so this host belongs to ${LABEL[now]} and discovery here was switched off. Setting the OS Type back switches it on again.`
    : `The record is no longer a ${NOUN[kind]} (${shown ? `its OS Type is now "${shown}"` : 'its OS Type or OS Version changed'}), so discovery was switched off. Setting it back switches it on again.`;
};

/**
 * Switches off every discovery server that was registered from these inventory records, except the one of `keep` (the kind a record still is), and detaches it: record_id is emptied,
 * so a later save never takes it for the record's own, and detached_record_id remembers the record, so that the record coming back (OS Type set back, restored from the Recycle Bin,
 * reactivated) switches the same entry on again instead of adding a second one. Resolves to the lines saying what was switched off. A server nobody registered from a record is never touched.
 */
async function detach(req, ids, keep, reason) {
  const out = [];
  for (const kind of Object.keys(TABLE)) {
    if (kind === keep) continue;
    const { rows } = await db.query(`UPDATE ${TABLE[kind]} SET enabled = FALSE, detached_record_id = record_id, record_id = NULL, last_error = $2 WHERE record_id = ANY($1::bigint[]) RETURNING id, name`,
      [ids, `${reason(kind)} Enable it here to keep this server as it is.`]);
    for (const s of rows) { audit(req, 'update', `${kind}_server`, s.id, { name: s.name, source: 'inventory record', switched_off: true }); out.push(`"${s.name}" in ${LABEL[kind]}`); }
  }
  return out;
}
const switchedOff = (off) => (off.length ? { kind: null, action: 'detached', off: off.length, message: `Discovery was switched off for ${off.join(', ')}: the record is no longer a hypervisor host.` } : null);

/**
 * `rec` = the saved inventory_records row; `typed` = the password values sent in this very save ({ fieldKey: text });
 * `before` = the record as it was before this save (an update), so a change made by THIS save (the address, the name, ESXi <-> vCenter) can be told from an old one.
 * Resolves to null (nothing to do) or { kind, action, id, message }.
 * The OS Type decides where a record lives: it is registered in the discovery page of its kind, and a server that was registered from it for another kind (or for none,
 * or while the record is deleted / decommissioned) is switched off and detached, then switched on again when the record is that kind again.
 * Who may register: a user with write access to that discovery page (the same people who can add a server there). The record's login is copied for a
 * user who may view passwords (as for renaming a host), or when the password was typed in this same save: the user knows it, so using it tells them
 * nothing. A stored login is never sent to a new address unless this very save brought either the password or the address change.
 */
async function sync(req, page, rec, typed = {}, before = null) {
  const os = osTypeOf(page, rec);
  const kind = kindOf(os, osVersionOf(page, rec));
  const state = rec.is_deleted ? 'deleted' : rec.is_decommissioned ? 'decommissioned' : null;
  // No longer a hypervisor (or gone): every server registered from this record stops being discovered. (Detaching never needs the discovery page's write access: it only switches off.)
  if (!kind || state || (kind === 'hyperv' && !isVenvPage(page))) return switchedOff(rec.id ? await detach(req, [rec.id], null, reasonFor(state, kind === 'hyperv' ? '' : os)) : []);
  const off = rec.id ? await detach(req, [rec.id], kind, reasonFor(null, os, kind)) : [];   // registered for another kind before: that one is off now
  const x = await register(req, page, rec, typed, before, os, kind);
  return off.length ? { ...(x || { kind, action: 'detached' }), off: off.length, message: [x && x.message, `Switched off: ${off.join(', ')}.`].filter(Boolean).join(' ') } : x;
}

async function register(req, page, rec, typed, before, os, kind) {
  const table = TABLE[kind]; const host = ipOf(page, rec);
  if (!(req.user.canWrite && req.user.pages && req.user.pages.has(kind))) return { kind, action: 'skipped', message: `Not added to ${LABEL[kind]} yet: your role has no write access to that page. ${AUTO_MINUTES() ? 'It is added automatically within a few minutes (disabled, with no login, unless you may view passwords); or someone' : 'Someone'} who has can use "Add servers from existing records" there.` };
  if (!host) return { kind, action: 'skipped', message: `Not added to ${LABEL[kind]}: the record has no IP address.` };
  if (!validHost(host)) return { kind, action: 'skipped', message: `Not added to ${LABEL[kind]}: "${host.slice(0, 60)}" is not a usable host name or IP address (no loopback or link-local addresses).` };

  const cfg = await getSetting('hostname_pattern', {});
  const { user: uf, password: pf } = loginFields(page.config.fields || [], cfg);
  const username = uf ? String(rec.data[uf.key] || '').trim() : '';
  const enc = pf ? (rec.secrets || {})[pf.key] : null;
  const mayUse = !!(req.user.isSuper || req.user.can_view_passwords);
  const typedPw = pf && enc && typeof typed[pf.key] === 'string' ? typed[pf.key] : '';   // only when the password really was kept on the record (a "show if" rule can drop it)
  const password = typedPw || (enc && mayUse ? secretText(enc) : '');

  const found = (await db.query(`SELECT * FROM ${table} WHERE record_id = $1 OR detached_record_id = $1 OR lower(host) = lower($2) ORDER BY (record_id = $1) DESC NULLS LAST, (detached_record_id = $1) DESC NULLS LAST LIMIT 1`, [rec.id, host])).rows[0];
  // Switched off earlier because the record stopped being this kind (or was deleted / decommissioned) and now is one again: it is the record's entry once more.
  const orphan = !!found && found.record_id === null && found.detached_record_id !== null && !same(found.detached_record_id, rec.id) && String(found.host).toLowerCase() === host.toLowerCase();
  const revived = !!found && !same(found.record_id, rec.id) && (same(found.detached_record_id, rec.id) || orphan);
  if (revived) { await db.query(`UPDATE ${table} SET record_id = $2, detached_record_id = NULL WHERE id = $1`, [found.id, rec.id]); found.record_id = rec.id; found.detached_record_id = null; }
  if (found && !same(found.record_id, rec.id)) return { kind, action: 'exists', id: found.id, message: `Already in ${LABEL[kind]} as "${found.name}".` };

  const complete = !!(username && password);
  const why = complete ? null : !username ? `No username was found on the record (${uf ? `field "${uf.label || uf.key}" is empty` : 'the page has no username field'})`
    : !pf ? 'The page has no password field' : !enc ? 'No password is saved on the record' : 'Type the password when saving the record (a user without the "view passwords" permission can only use a password typed in that same save)';
  const discover = (id, name) => require(SERVICE[kind]).discover(id).catch((e) => console.warn(`[discovery] first run for ${name}: ${e.message}`));

  if (!found) {
    // One Proxmox server reads its whole cluster: a node that a registered server already lists is not registered again (each would list every VM).
    // Not for "pve", the installer's default node name: independent hosts all carry it, so it says nothing about a shared cluster (and would hide every other host named so).
    if (kind === 'proxmox') {
      const node = nameOf(page, rec);
      const covered = node && !/^pve$/i.test(String(node).split('.')[0]) && (await db.query('SELECT s.name FROM proxmox_servers s JOIN proxmox_vms v ON v.server_id = s.id WHERE lower(v.node) = lower($1) OR lower(v.node) = lower(split_part($1, \'.\', 1)) LIMIT 1', [node])).rows[0];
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

  // Registered earlier from this record: follow its IP address, its name and ESXi <-> vCenter, and finish a login that was missing.
  // The saved login only ever goes to the address it was saved with. A server whose login works is moved to the record's new address only
  // together with the login from the record, and only when somebody who may be trusted with it brought the change: the password was typed in this save, or the address was
  // changed in this save by a user who may view passwords, or (when it was changed earlier) the audit trail says a user who may view passwords changed it and the catch-up / the
  // button "Add servers from existing records" applies it (req.addressAuthority). A superadmin, who may read every login anyway, also moves a server that keeps its own login
  // (the record has none, or the server signs in with an API token). An address changed by anyone else never moves it.
  const sets = []; const v = [];
  const moved = String(found.host).toLowerCase() !== host.toLowerCase(); const incomplete = !found.enabled && loginMissing(found);
  const tokenLocked = !!(found.token_id && hasSecret(found.token_secret_encrypted));
  const addressChangedNow = !!before && ipOf(page, before).toLowerCase() !== host.toLowerCase();
  const vouch = req.addressAuthority || {};
  const trusted = (addressChangedNow && mayUse) || !!vouch.priv;                       // may the record's own login go to the new address?
  const trustedSuper = (addressChangedNow && !!req.user.isSuper) || !!vouch.sup;       // may the server's own login go there?
  const setHost = () => { v.push(host); sets.push(`host = $${v.length}`); };
  const setLogin = () => { v.push(username || found.username); sets.push(`username = $${v.length}`); v.push(encrypt(password)); sets.push(`password_encrypted = $${v.length}`); };
  let message;
  if (incomplete && complete) { if (moved) setHost(); setLogin(); sets.push('enabled = TRUE', 'last_error = NULL'); }
  else if (moved && password && !tokenLocked && (typedPw || addressChangedNow || trusted)) { setHost(); setLogin(); }
  else if (moved && incomplete) setHost();   // nothing secret to protect yet
  else if (moved && trustedSuper) setHost();   // the server keeps the login it has
  else if (typedPw && complete && !moved && !tokenLocked && !incomplete && (secretText(found.password_encrypted) !== typedPw || found.username !== username)) { setLogin(); sets.push('enabled = TRUE', 'last_error = NULL'); }   // the password was typed again: the server follows it
  // The entry that was switched off with the record comes on again with the login it had, when that still is a usable one.
  if (revived && !found.enabled && !sets.includes('enabled = TRUE') && !loginMissing(found)) sets.push('enabled = TRUE', 'last_error = NULL');
  // The name the record gave the server follows the record's name; a server somebody renamed by hand keeps its name.
  const wasName = before ? nameOf(page, before) : ''; const isName = nameOf(page, rec);
  if (wasName && isName && wasName.toLowerCase() !== isName.toLowerCase() && String(found.name).toLowerCase() === wasName.toLowerCase()) { v.push(await freeName(table, isName)); sets.push(`name = $${v.length}`); }
  // ESXi <-> vCenter: the OS Type of this very save says whether the server is a standalone host.
  if (kind === 'vmware' && ((before && /esxi/i.test(osTypeOf(page, before)) !== /esxi/i.test(os)) || revived) && found.is_standalone_esxi !== /esxi/i.test(os)) { v.push(/esxi/i.test(os)); sets.push(`is_standalone_esxi = $${v.length}`); }
  if (!sets.length) {
    if (moved) message = tokenLocked ? `The record's IP address changed, but "${found.name}" signs in with an API token, which is never sent to a new address on its own. Change its address in ${LABEL[kind]} > Servers and enter the token secret again, or let a superadmin save the record's address.`
      : `The record's IP address changed, but "${found.name}" keeps its old address: its saved login is only sent to a new address when the password is typed in the same save (or the address is changed by a user who may view passwords). Save the record again with the password typed in, or have someone who may view passwords press "Add servers from existing records" here, or change the server's address in ${LABEL[kind]} > Servers.`;
    else if (incomplete && !complete) message = `"${found.name}" is still disabled: ${why}.`;
    return { kind, action: revived ? 'updated' : 'unchanged', id: found.id, ...(revived && !message && !found.enabled ? { message: `${LABEL[kind]} entry "${found.name}" is the record's again, but it stays disabled: it has no usable login.` } : message ? { message } : {}) };
  }
  v.push(found.id); await db.query(`UPDATE ${table} SET ${sets.join(', ')} WHERE id = $${v.length}`, v);
  audit(req, 'update', `${kind}_server`, found.id, { name: found.name, source: 'inventory record' });
  // The page shows what the host says now: a new address, login or kind of host (or a server that was switched on) is read again at once, not at the next scheduled run.
  if (sets.some((s) => /^(host|username|password_encrypted|is_standalone_esxi|enabled) =/.test(s)) && (found.enabled || sets.includes('enabled = TRUE'))) discover(found.id, found.name);
  return { kind, action: 'updated', id: found.id, ...(moved && sets.some((s) => /^host =/.test(s)) ? { moved: true } : {}), message: `${LABEL[kind]} entry "${found.name}" ${revived && sets.includes('enabled = TRUE') ? 'switched on again' : moved && sets.some((s) => /^host =/.test(s)) ? `moved to ${host}, the record's address` : 'updated from the record'}.` };
}

/** After a delete or a decommission: the servers registered from these records are switched off. Never fails the caller. */
async function release(req, ids, state) {
  try { return ids.length ? switchedOff(await detach(req, ids, null, reasonFor(state))) : null; } catch (e) { console.warn(`[discovery] could not switch off the servers of ${ids.join(',')}: ${e.message}`); return null; }
}

/** After a restore or a reactivation: the record is looked up again (it was not edited, so there is no form to take it from) and registers like any saved record. Never fails the caller. */
async function syncById(req, id) {
  try {
    const rec = (await db.query('SELECT * FROM inventory_records WHERE id = $1', [id])).rows[0];
    const page = rec && (await db.query('SELECT id, slug, title, config FROM inventory_pages WHERE id = $1', [rec.page_id])).rows[0];
    return page ? await sync(req, page, rec) : null;
  } catch (e) { console.warn(`[discovery] could not register ${id}: ${e.message}`); return null; }
}

/** Never lets a problem here fail or slow the save: the record is already stored. */
async function safeSync(req, page, rec, typed, before) {
  try { return await sync(req, page, rec, typed || {}, before || null); } catch (e) { console.warn(`[discovery] could not register ${rec && rec.id}: ${e.message}`); return null; }
}

/**
 * Registers the hypervisors that already are in the inventory (saved before, or on a page whose fields had no roles). `only` = 'vmware' | 'proxmox' | 'hyperv'
 * limits it to one discovery page. The same rules as a save apply: the login is copied only when the caller may view passwords.
 */
async function syncExisting(req, only, opts = {}) {
  // "Add servers from existing records": a user who may view passwords vouches for the records' addresses, so a server that sits at another address than its record is moved to it.
  const actor = opts.applyAddresses && (req.user.isSuper || req.user.can_view_passwords) ? Object.assign(Object.create(req), { addressAuthority: { priv: true, sup: !!req.user.isSuper } }) : req;
  const pages = (await db.query("SELECT id, slug, title, config FROM inventory_pages WHERE kind = 'records' ORDER BY id")).rows.filter((p) => req.user.pages.has(`page:${p.slug}`));
  const out = { checked: 0, created: 0, updated: 0, unchanged: 0, exists: 0, skipped: 0, notes: [] };
  for (const page of pages) {
    // Records that mention a hypervisor anywhere are looked at; the exact test is kindOf.
    const { rows } = await db.query(`SELECT * FROM inventory_records WHERE page_id = $1 AND is_deleted = FALSE AND is_decommissioned = FALSE AND data::text ~* 'esx|vmware|vcenter|vsphere|proxmox|pve|hyper' ORDER BY id`, [page.id]);
    for (const r of rows) {
      const kind = kindOf(osTypeOf(page, r), osVersionOf(page, r));
      if (!kind || (only && kind !== only) || (kind === 'hyperv' && !isVenvPage(page))) continue;
      out.checked++;
      const x = await safeSync(actor, page, r); const who = nameOf(page, r) || ipOf(page, r) || r.id;
      if (!x) continue;
      if (x.action === 'unchanged') out.unchanged++; else if (x.action === 'created') out.created++; else if (x.action === 'updated') out.updated++; else if (x.action === 'exists') out.exists++; else if (x.action === 'skipped') out.skipped++;
      if (x.action === 'skipped' || (x.action === 'exists' && /already covered/.test(x.message || '')) || x.moved || (x.action === 'created' && /disabled/.test(x.message || '')) || (x.action === 'unchanged' && /keeps its old address|API token/.test(x.message || ''))) out.notes.push(`${who}: ${x.message}`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------- the automatic catch-up
// A save registers its record through that one request, with that user's rights, and never again. The catch-up goes over the records by itself (at start-up and every few
// minutes), so a host that was skipped (the editor had no write access to the discovery page), saved before this existed, or changed by an import / another tool is added to
// Migration & Discovery without anyone pressing anything. It has no rights of its own to lend: a stored password is copied only when the user who last SAVED the record in the
// form (the audit trail; not updated_by, which bulk actions also set) may view passwords; for any other record the server is added disabled and says why, and an administrator completes it with
// "Add servers from existing records". An address is never moved by it (that needs the save that changed it).
// The first pass looks at every hypervisor record; later ones only at the records edited since the previous pass, so a server somebody removed on purpose stays removed
// until its record is edited again (exactly as with a save). A server that sits at another address than its record is moved to it on every pass when the audit trail says a user who may
// view passwords changed that address (a superadmin also moves a server that keeps its own login); an address changed by anyone else waits for "Add servers from existing records". Servers whose record was deleted / decommissioned / is no longer a hypervisor are switched off on every pass.
const AUTO_KEY = 'discovery_autosync';
const AUTO_RULES = 2;   // raised whenever the rules of registration change in a way that frees records an earlier version skipped: the next pass then looks at every record once
const AUTO_MINUTES = () => { const n = parseInt(process.env.DISCOVERY_AUTOSYNC_MINUTES, 10); return Number.isFinite(n) ? Math.max(0, Math.min(1440, n)) : 10; };   // 0 = off
const SYSTEM = { id: null, email: 'system (automatic sync)', isSuper: false, canWrite: true, can_view_passwords: false, pages: new Set(Object.keys(TABLE)) };
let sweeping = false; let autoTimer = null;

/** What this user may be trusted with: priv = may view passwords (the "view passwords" permission, or superadmin), sup = superadmin. An inactive user may nothing. */
async function rightsOf(userId) {
  if (!userId) return { priv: false, sup: false };
  const { rows } = await db.query('SELECT can_view_passwords, role FROM users WHERE id = $1 AND is_active', [userId]);
  const u = rows[0]; if (!u) return { priv: false, sup: false };
  const sup = u.role === 'superadmin';
  return { priv: sup || !!u.can_view_passwords, sup };
}
const mayViewPasswords = async (userId) => (await rightsOf(userId)).priv;

/** The user who last saved this record through the form (create / update in the audit trail). updated_by is no substitute: a bulk status change or a tag assignment sets it without any registration. */
async function formEditor(page, rec) {
  const { rows } = await db.query(`SELECT user_id FROM audit_logs WHERE entity = $1 AND entity_id = $2 AND action IN ('create', 'update') ORDER BY id DESC LIMIT 1`, [`page:${page.slug}`, String(rec.id)]);
  return rows[0] ? rows[0].user_id : null;
}

/** The data keys of the page's IP fields: the audit trail of a record names the fields every save changed. */
const ipKeys = (page) => (page.config.fields || []).filter((x) => x.type !== 'password' && x.type !== 'hostname_suggest'
  && (x.role === 'ip' || x.type === 'ip' || /^(ip|ip[\s_-]*address|host[\s_-]*ip|server[\s_-]*ip|(mgmt|management)[\s_-]*ip)$/i.test(label(x)))).map((x) => x.key);

/**
 * Who last changed this record's address through the record form, and what that user may be trusted with ({ priv, sup }); null when nobody who may view passwords did.
 * A spreadsheet import after that change is not audited per record, so the address may be somebody else's since: no authority then.
 */
async function addressAuthority(page, rec) {
  const all = ipKeys(page);
  if (!all.length) return null;
  const ip = ipOf(page, rec).toLowerCase();
  const holding = all.filter((k) => String((rec.data || {})[k] ?? '').trim().toLowerCase() === ip);   // an edit of another IP-typed field (a BMC address ...) says nothing about this address
  const keys = holding.length ? holding : all;
  const { rows } = await db.query(`SELECT a.user_id FROM audit_logs a WHERE a.action = 'update' AND a.entity = $1 AND a.entity_id = $2 AND a.details->'changed' ?| $3::text[]
      AND NOT EXISTS (SELECT 1 FROM audit_logs b WHERE b.action = 'import' AND b.entity = a.entity AND b.id > a.id) ORDER BY a.id DESC LIMIT 1`, [`page:${page.slug}`, String(rec.id), keys]);
  if (!rows[0]) return null;
  const r = await rightsOf(rows[0].user_id);
  return r.priv ? r : null;
}

/** Map(record id -> [{ kind, host }]) of every discovery server that was registered from a record. */
async function linkedHosts() {
  const m = new Map();
  for (const [kind, t] of Object.entries(TABLE)) {
    for (const s of (await db.query(`SELECT record_id, host FROM ${t} WHERE record_id IS NOT NULL`)).rows) { const k = String(s.record_id); if (!m.has(k)) m.set(k, []); m.get(k).push({ kind, host: String(s.host || '') }); }
  }
  return m;
}

/**
 * One pass. `full` looks at every hypervisor record (default: the first pass ever, then only the records edited since the previous one).
 * Resolves to the counts, or null when a pass is already running.
 */
async function autoRegister(opts = {}) {
  if (sweeping) return null;
  sweeping = true;
  try {
    const began = (await db.query('SELECT now() AS t')).rows[0].t;
    const state = await getSetting(AUTO_KEY, {});
    const since = !opts.full && state.at && state.rules === AUTO_RULES ? new Date(new Date(state.at).getTime() - (Number.isFinite(opts.marginMs) ? opts.marginMs : 120000)) : null;   // two minutes of margin: updated_at is the time a (long) transaction BEGAN
    const pages = (await db.query("SELECT id, slug, title, config FROM inventory_pages WHERE kind = 'records' ORDER BY id")).rows;
    const byId = new Map(pages.map((p) => [String(p.id), p]));
    const editors = new Map();
    const actor = async (page, rec, authority) => {
      const id = rec.secrets && Object.keys(rec.secrets).length ? await formEditor(page, rec) : null;   // no password on the record: nothing to lend
      if (!editors.has(id)) editors.set(id, await mayViewPasswords(id));
      return { user: { ...SYSTEM, can_view_passwords: editors.get(id) }, ...(authority ? { addressAuthority: authority } : {}) };
    };
    const hosts = await linkedHosts();
    const out = { checked: 0, created: 0, updated: 0, detached: 0, full: !since, failed: [] };
    const retry = new Set((since && Array.isArray(state.retry) ? state.retry : []).map(String));   // the records that failed last time
    const count = (x) => { if (!x) return; if (x.action === 'created') out.created++; else if (x.action === 'updated') out.updated++; out.detached += x.off || 0; };
    out.notes = [];   // the records that are NOT reflected, and why (also written to the log)
    const note = (page, r, x) => { if (x && (x.action === 'skipped' || (x.action === 'exists' && /already covered/.test(x.message || '')) || (x.action === 'unchanged' && /keeps its old address|API token/.test(x.message || '')) || (x.action === 'created' && /disabled/.test(x.message || '')))) out.notes.push(`${nameOf(page, r) || r.id} (${ipOf(page, r) || 'no IP'}): ${x.message}`); };
    const attempt = async (page, r, authority) => {
      try { return await sync(await actor(page, r, authority), page, r, {}, null); }
      catch (e) { out.failed.push(String(r.id)); out.notes.push(`${nameOf(page, r) || r.id} (${ipOf(page, r) || 'no IP'}): could not be registered: ${String(e.message).slice(0, 200)}`); return null; }
    };
    const seen = new Set();
    for (const page of pages) {
      // Records that mention a hypervisor anywhere are looked at; the exact test is kindOf.
      const { rows } = await db.query(`SELECT * FROM inventory_records WHERE page_id = $1 AND is_deleted = FALSE AND is_decommissioned = FALSE AND data::text ~* 'esx|vmware|vcenter|vsphere|proxmox|pve|hyper' ORDER BY id`, [page.id]);
      for (const r of rows) {
        const kind = kindOf(osTypeOf(page, r), osVersionOf(page, r));
        if (!kind || (kind === 'hyperv' && !isVenvPage(page))) continue;
        seen.add(String(r.id));
        // Edited since the previous pass, or its server sits at another address than the record (the save that changed it could not move it): then the audit trail says who may vouch for it.
        const ip = ipOf(page, r).toLowerCase();
        const apart = !!ip && (hosts.get(String(r.id)) || []).some((s) => s.kind === kind && s.host.toLowerCase() !== ip);
        if (since && !apart && !retry.has(String(r.id)) && !(r.updated_at && new Date(r.updated_at) >= since)) continue;
        out.checked++;
        const x = await attempt(page, r, apart ? await addressAuthority(page, r) : null);
        count(x); note(page, r, x);
      }
    }
    // Servers whose record was deleted for good, decommissioned, or is no longer a hypervisor of their kind.
    const linked = new Set();
    for (const t of Object.values(TABLE)) for (const s of (await db.query(`SELECT DISTINCT record_id FROM ${t} WHERE record_id IS NOT NULL`)).rows) linked.add(String(s.record_id));
    for (const id of linked) {
      if (seen.has(id)) continue;
      const rec = (await db.query('SELECT * FROM inventory_records WHERE id = $1', [id])).rows[0];
      const page = rec && byId.get(String(rec.page_id));
      count(rec && page ? await safeSync(await actor(page, rec), page, rec) : await release({ user: SYSTEM }, [id], 'deleted'));
    }
    await setSetting(AUTO_KEY, { at: new Date(began).toISOString(), rules: AUTO_RULES, retry: out.failed.slice(0, 200) });
    for (const n of out.notes.slice(0, 10)) console.log(`[discovery] automatic sync, not reflected: ${n}`);
    if (out.created || out.updated || out.detached) console.log(`[discovery] automatic sync: ${out.created} added, ${out.updated} updated, ${out.detached} switched off (${out.checked} records looked at)`);
    return out;
  } finally { sweeping = false; }
}

/** Starts the catch-up: shortly after start-up, then every DISCOVERY_AUTOSYNC_MINUTES (default 10; 0 turns it off). */
function startAutoRegister() {
  const minutes = AUTO_MINUTES();
  if (!minutes || autoTimer) return;
  const run = () => autoRegister().catch((e) => console.error('[discovery] automatic sync failed:', e.message));
  setTimeout(run, 30000).unref();
  autoTimer = setInterval(run, minutes * 60000); autoTimer.unref();
}

module.exports = { autoRegister, startAutoRegister, sync: safeSync, release, syncById, kindOf, syncExisting, osTypeOf, osVersionOf, nameOf, ipOf, isVenvPage };
