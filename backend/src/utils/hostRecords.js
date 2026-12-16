// Finds the inventory record of a host (an ESXi / Proxmox / Hyper-V host seen by a discovery) and reads its Department, Location, Owner and IP address.
// Shared by the discovery "Filled" tab and ESXi Utilization, so both agree. Only pages the user may open are looked at.
//
// Pages are often designed without field roles, so the record's promoted columns (hostname, ip_address, department, location, asset_owner) are empty
// even though the record has "IP Address", "Department", "Location" and "Assigned User" fields. Two things make such a page work:
//  * on the "Virtual Env. Records" page ANY text value of a record can be the host's name or IP (the page that lists the hypervisors);
//  * a detail is read from the field of the record's page that has the role, else from the field with that name ("Department", "Assigned User" ...).
// The host's record on the Virtual Env. page wins over a record of the same host on another page.
const db = require('../config/db');
const { pageKey } = require('../config/pages');
const short = require('./shortName');
const reg = require('../services/discoveryRegistrationService');

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const isVenv = (r) => /virtual[\s_-]*env/i.test(`${r.title} ${r.slug}`);
const text = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '');
const WORDS = {
  department: /^(department|dept|team)$/, location: /^(location|site|datacenter|dc)$/,
  owner: /^(assigneduser|assignedto|assigned|assetowner|owner|user|username|contact)$/, ip: /^(ip|ipaddress|ipaddr|hostip|serverip|mgmtip|managementip)$/,
};
const ROLE_COL = { department: 'department', location: 'location', owner: 'asset_owner', ip: 'ip_address' };
/** The name a host has until somebody sets one ("localhost", "localhost.localdomain"): it says nothing about WHICH host it is. */
const isDefaultName = (n) => /^localhost(\.|$)/i.test(String(n || '').trim());
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/** One value of a record: the promoted column, else the page's field with the role, else the field called that, else (for 'ip') an IP-type field. null when empty. */
function detail(r, kind) {
  if (r[ROLE_COL[kind]]) return r[ROLE_COL[kind]];
  const fields = (r.config && r.config.fields) || [];
  const f = fields.find((x) => x.role === kind || (!x.role && x.type !== 'password' && WORDS[kind].test(norm(x.label))) || (!x.role && WORDS[kind].test(norm(x.key))))
    || (kind === 'ip' ? fields.find((x) => !x.role && x.type === 'ip') : undefined);
  const v = f && r.data ? r.data[f.key] : null;
  return v === undefined || v === null || v === '' ? null : String(v).trim();
}

/**
 * The names a host can be recognised by, best first, all lower case: what identifies the host (its address, the addresses of its network interfaces) before
 * what it calls itself. A standalone server IS the host, so its address comes first; a default name ("localhost.localdomain") is never used, because every
 * host that was not renamed has it and it would match whichever record mentions it first.
 */
function hostKeys({ name, standalone = false, serverHost = null, ips = [] }) {
  const out = []; const add = (k) => { const t = String(k || '').trim().toLowerCase(); if (t && !out.includes(t)) out.push(t); };
  if (standalone && serverHost) add(String(serverHost).replace(/:\d+$/, ''));
  for (const ip of ips || []) add(ip);
  if (!isDefaultName(name)) { add(name); add(short(name)); }
  return out;
}

/** An ESXi host's record: OS Type (or OS Version) says ESXi, vCenter alone does not count. */
const isEsxiRecord = (r) => { const os = reg.osTypeOf(r, r); const ver = reg.osVersionOf(r, r); return (/esxi|\besx\b/i.test(os) || /esxi/i.test(ver)) && reg.kindOf(os, ver) === 'vmware'; };

/**
 * { find(keys), detail(record, kind), esxi, texts(record) }. `find` returns the record whose name, IP or any value is one of the lower-case `keys` (tried in
 * order) or null; `esxi` lists the ESXi records of the Virtual Env. Records page(s).
 */
async function loadHostRecords(user) {
  // The config of a page (every field with its options and hints, the form and table design) can be tens of kilobytes and is the same for all the records of the page:
  // it is read once per page and attached to each record here, instead of being repeated in the row of every record (3,000 records x 20 KB = 60 MB per call).
  const pages = (await db.query('SELECT id, slug, title, config FROM inventory_pages')).rows.filter((p) => user.pages.has(pageKey(p.slug)));
  const pageOf = new Map(pages.map((p) => [p.id, p]));
  const rows = pages.length ? (await db.query(`SELECT r.id, r.page_id, r.data, r.os_type, r.hostname, r.vm_name, r.ip_address, r.department, r.location, r.asset_owner FROM inventory_records r
    WHERE r.is_deleted = FALSE AND r.is_decommissioned = FALSE AND r.page_id = ANY($1) ORDER BY r.id`, [pages.map((p) => p.id)])).rows : [];
  const recs = rows.map(({ page_id: pageId, ...r }) => { const p = pageOf.get(pageId); return { id: r.id, slug: p.slug, title: p.title, config: p.config, ...r }; })
    .sort((a, b) => (isVenv(a) ? 1 : 0) - (isVenv(b) ? 1 : 0));   // the Virtual Env. ones last: they overwrite in the maps
  const index = () => ({ name: new Map(), short: new Map(), ip: new Map(), any: new Map() });
  const V = index(); const O = index();   // Virtual Env. Records / every other page
  for (const r of recs) {
    const I = isVenv(r) ? V : O;
    for (const n of [r.hostname, r.vm_name]) if (n && !isDefaultName(n)) { I.name.set(String(n).toLowerCase(), r); I.short.set(short(n), r); }
    if (r.ip_address) I.ip.set(r.ip_address, r);
    // On the Virtual Env. page a field without a role still counts: any text value of the record can be the host's name or IP.
    if (I === V) for (const val of Object.values(r.data || {})) { const t = text(val); if (t && t.length <= 255 && !isDefaultName(t)) { if (!I.any.has(t)) I.any.set(t, r); const sn = short(t); if (!I.any.has(sn)) I.any.set(sn, r); } }
  }
  const find = (keys) => {
    const look = (I) => { for (const k of keys) { const r = I.name.get(k) || I.short.get(k) || I.ip.get(k) || I.any.get(k); if (r) return r; } return null; };
    return look(V) || look(O);
  };
  const texts = (r) => new Set(Object.values(r.data || {}).map(text).filter(Boolean).concat([r.hostname, r.vm_name, r.ip_address].map(text).filter(Boolean)));
  const esxi = recs.filter((r) => isVenv(r) && isEsxiRecord(r)).map((r) => ({ rec: r, id: r.id, page: r.title, name: reg.nameOf(r, r) || null, ip: detail(r, 'ip') || reg.ipOf(r, r) || null }));
  return { find, detail, esxi, texts, isDefaultName };
}

module.exports = { loadHostRecords, detail, hostKeys, isDefaultName, IPV4 };
