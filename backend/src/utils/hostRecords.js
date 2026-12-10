// Finds the inventory record of a host (an ESXi / Proxmox / Hyper-V host seen by a discovery) and reads its Department, Location, Owner and IP address.
// Shared by the discovery "Filled" tab and ESXi Utilization, so both agree. Only pages the user may open are looked at.
//
// Pages are often designed without field roles, so the record's promoted columns (hostname, ip_address, department, location, asset_owner) are empty even
// though the record has "IP Address", "Department", "Location" and "Assigned User" fields. Two things make such a page work:
//  * on the "Virtual Env. Records" page ANY text value of a record can be the host's name or IP (the page that lists the hypervisors);
//  * a detail is read from the field of the record's page that has the role, else from the field with that name ("Department", "Assigned User" ...).
// The host's record on the Virtual Env. page wins over a record of the same host on another page.
const db = require('../config/db');
const { pageKey } = require('../config/pages');
const short = require('./shortName');

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const isVenv = (r) => /virtual[\s_-]*env/i.test(`${r.title} ${r.slug}`);
const text = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '');
const WORDS = {
  department: /^(department|dept|team)$/, location: /^(location|site|datacenter|dc)$/,
  owner: /^(assigneduser|assignedto|assigned|assetowner|owner|user|username|contact)$/, ip: /^(ip|ipaddress|ipaddr|hostip|serverip|mgmtip|managementip)$/,
};
const ROLE_COL = { department: 'department', location: 'location', owner: 'asset_owner', ip: 'ip_address' };

/** One value of a record: the promoted column, else the page's field with the role, else the field called that, else (for 'ip') an IP-type field. null when empty. */
function detail(r, kind) {
  if (r[ROLE_COL[kind]]) return r[ROLE_COL[kind]];
  const fields = (r.config && r.config.fields) || [];
  const f = fields.find((x) => x.role === kind || (!x.role && x.type !== 'password' && WORDS[kind].test(norm(x.label))) || (!x.role && WORDS[kind].test(norm(x.key))))
    || (kind === 'ip' ? fields.find((x) => !x.role && x.type === 'ip') : undefined);
  const v = f && r.data ? r.data[f.key] : null;
  return v === undefined || v === null || v === '' ? null : String(v).trim();
}

/** { find(keys), detail(record, kind) }: `keys` are lower-case names / IPs / short names of the host; find returns the record or null. */
async function loadHostRecords(user) {
  const recs = (await db.query(`SELECT p.slug, p.title, p.config, r.data, r.hostname, r.vm_name, r.ip_address, r.department, r.location, r.asset_owner FROM inventory_records r JOIN inventory_pages p ON p.id = r.page_id
    WHERE r.is_deleted = FALSE AND r.is_decommissioned = FALSE`)).rows.filter((r) => user.pages.has(pageKey(r.slug))).sort((a, b) => (isVenv(a) ? 1 : 0) - (isVenv(b) ? 1 : 0));   // the Virtual Env. ones last: they overwrite in the maps
  const index = () => ({ name: new Map(), short: new Map(), ip: new Map(), any: new Map() });
  const V = index(); const O = index();   // Virtual Env. Records / every other page
  for (const r of recs) {
    const I = isVenv(r) ? V : O;
    for (const n of [r.hostname, r.vm_name]) if (n) { I.name.set(String(n).toLowerCase(), r); I.short.set(short(n), r); }
    if (r.ip_address) I.ip.set(r.ip_address, r);
    // On the Virtual Env. page a field without a role still counts: any text value of the record can be the host's name or IP.
    if (I === V) for (const val of Object.values(r.data || {})) { const t = text(val); if (t && t.length <= 255) { if (!I.any.has(t)) I.any.set(t, r); const sn = short(t); if (!I.any.has(sn)) I.any.set(sn, r); } }
  }
  const find = (keys) => {
    const look = (I) => { for (const k of keys) { const r = I.name.get(k) || I.short.get(k) || I.ip.get(k) || I.any.get(k); if (r) return r; } return null; };
    return look(V) || look(O);
  };
  return { find, detail };
}

module.exports = { loadHostRecords, detail };
