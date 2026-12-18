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
const { hostLookup, hostNote, pickHostIp } = require('./hostIp');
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
 * The index of the records and the finder over it. Pure: no database. `recs`: [{ id, title, slug, hostname, vm_name, ip_address, data }], the Virtual Env. Records ones are told by their page.
 * The maps keep, as before, the record indexed LAST under a name / short name / IP and the FIRST under an any-text value (find without the option answers from them, unchanged). Besides them every DISTINCT record is kept per
 * key, in three kinds of evidence: BY NAME (hostname / VM name and their short forms), BY ADDRESS (the promoted ip_address) and BY TEXT (Virtual Env. Records only: any field, a mention). One record that says "pve" in two
 * fields is one record, three records called "pve" are three.
 *
 * find(keys, { skipAmbiguousNames }): the record whose name, IP or any value is one of the lower-case `keys` (tried in order) or null; the Virtual Env. Records page first. Without the option (the default: VMware, Hyper-V, ESXi
 * Utilization) the first hit wins, as it always did. With it (Proxmox) nothing is picked by a key that more than one record carries, since that would give the host another host's department, location and owner:
 *   - a key is carried by the records with strong evidence (a hostname / VM name for a name, the ip_address for an address), else, when there is none, by those that only mention it in a field. A mention never competes with
 *     a record that has the key as its name or address: the host's record and a VM record that says "Host = pve1" are not "two records called pve1";
 *   - an IPv4 key is an address, any other key a name. A record that a name AND an address both lead to is the host (found by both, the strongest evidence; with the same host on two pages the Virtual Env. one);
 *   - else a name that leads to exactly one record picks it (the name decides: an address that some other record merely carries does not override it), else an address that leads to exactly one record;
 *   - a key that leads to more than one record on Virtual Env. Records, or on the other pages, picks none, and is not taken from the other page either (it could be any of those hosts); the next key is tried.
 * isAmbiguous(key): does the name (never an IPv4 address) lead to more than one record on Virtual Env. Records, or on the other pages?
 */
function makeHostFinder(recs) {
  const index = () => ({ name: new Map(), short: new Map(), ip: new Map(), any: new Map(), named: new Map(), addr: new Map(), text: new Map() });
  const V = index(); const O = index();   // Virtual Env. Records / every other page
  // The records are indexed one after the other, so a record that carries a key twice (a hostname and a field) is counted once by comparing with the last one added.
  const add = (m, key, r) => { const a = m.get(key); if (!a) m.set(key, [r]); else if (a[a.length - 1] !== r) a.push(r); };
  for (const r of recs || []) {
    const I = isVenv(r) ? V : O;
    for (const n of [r.hostname, r.vm_name]) if (n && !isDefaultName(n)) { const k = String(n).toLowerCase(); const sn = short(n); I.name.set(k, r); I.short.set(sn, r); add(I.named, k, r); add(I.named, sn, r); }
    if (r.ip_address) { I.ip.set(r.ip_address, r); add(I.addr, r.ip_address, r); }
    // On the Virtual Env. page a field without a role still counts: any text value of the record can be the host's name or IP.
    if (I === V) for (const val of Object.values(r.data || {})) { const t = text(val); if (t && t.length <= 255 && !isDefaultName(t)) { const sn = short(t); if (!I.any.has(t)) I.any.set(t, r); if (!I.any.has(sn)) I.any.set(sn, r); add(I.text, t, r); add(I.text, sn, r); } }
  }
  const plain = (keys) => {   // the first record that has a key as a name, short name, IP or (Virtual Env.) any text; Virtual Env. Records first
    const look = (I) => { for (const k of keys) { const r = I.name.get(k) || I.short.get(k) || I.ip.get(k) || I.any.get(k); if (r) return r; } return null; };
    return look(V) || look(O);
  };
  // The records a key leads to on one page: the ones with strong evidence (name or address), else the ones that only mention it.
  const strong = (I, k) => { const a = I.named.get(k) || []; const b = I.addr.get(k) || []; return a.length && b.length ? [...new Set([...a, ...b])] : a.length ? a : b; };
  const tier = (I, k) => { const s = strong(I, k); return s.length ? s : I.text.get(k) || []; };
  const candidates = (keys) => { const out = new Set(); for (const I of [V, O]) for (const k of keys) for (const r of tier(I, k)) out.add(r); return out; };
  const unique = (keys) => {   // the one record a key leads to, Virtual Env. Records first; a key that leads to several blocks the other page too
    const blocked = new Set();
    for (const I of [V, O]) for (const k of keys) { if (blocked.has(k)) continue; const t = tier(I, k); if (t.length === 1) return t[0]; if (t.length > 1) blocked.add(k); }
    return null;
  };
  const strict = (keys) => {
    const ks = [...new Set(keys)]; const names = ks.filter((k) => !IPV4.test(k)); const addrs = ks.filter((k) => IPV4.test(k));
    if (names.length && addrs.length) {   // found by a name and by an address
      const byAddress = candidates(addrs); const both = [...candidates(names)].filter((r) => byAddress.has(r));
      const group = [both.filter(isVenv), both.filter((r) => !isVenv(r))].find((g) => g.length);
      if (group) return group.length === 1 ? group[0] : null;
    }
    return unique(names) || unique(addrs);
  };
  const find = (keys, opts) => (opts && opts.skipAmbiguousNames ? strict(keys || []) : plain(keys));
  const isAmbiguous = (key) => { const k = String(key || '').trim().toLowerCase(); return !!k && !IPV4.test(k) && (tier(V, k).length > 1 || tier(O, k).length > 1); };
  return { find, isAmbiguous };
}

/**
 * The host a VM runs on and its record in the inventory (Filled tab, Add to inventory): { ip, ip_from, ip_via, tried, note, department, location, owner, record_page } (the last four only when a record was found).
 * Pure: no database. `hostRecs` is { find, isAmbiguous, detail } (loadHostRecords, or makeHostFinder and detail). `host` is the host string of the view, `standalone` the server's address when the server IS the host,
 * `discovered` { ip, from } the address read from the node (Proxmox), `sharedNames` / `sharedIps` the node names / node addresses that more than one Proxmox host carries (hostIp.js: sharedHosts).
 * Proxmox: the node's name (not "remote / node") and its address find the record (see makeHostFinder), a name that several hosts or records carry picks none, and when no record is found for that reason `note` says so.
 * VMware and Hyper-V: the host as it is, the first record that has it (as ever), no note.
 */
function describeHost({ typeKey, host, standalone = null, discovered = null, sharedNames = null, sharedIps = null, ipNote = null, nodeKnown = false } = {}, hostRecs) {
  const none = { ip: null, ip_from: null, ip_via: null, tried: [], note: null };
  if (!host) return none;
  const proxmox = typeKey === 'proxmox'; const d = discovered || null;
  const L = hostLookup({ typeKey, host, collectedIp: d && d.ip, standaloneIp: standalone, sharedNames, sharedIps });
  if (!L.name) return none;   // "remote / " (a VM without a node)
  const keys = hostKeys({ name: L.keyName, standalone: !!standalone, serverHost: standalone, ips: L.ips });   // the server's address first for a standalone host, then the node's address, then the name (not a shared one); a default name (localhost.localdomain) never
  const r = proxmox ? hostRecs.find(keys, { skipAmbiguousNames: true }) : hostRecs.find(keys);
  // No record, and the node's name could not tell (shared by several hosts, or by several records, full name or short name): say so, with what could. Only the address identifies it then.
  const note = !r && proxmox && (L.shared || hostKeys({ name: L.name }).some((k) => hostRecs.isAmbiguous(k))) ? hostNote({ name: L.name, ip: d && d.ip, ipShared: L.ipShared, ipNote, canSet: !!nodeKnown }) : null;
  // The record's IP: its ip_address column; Proxmox: also the IPv4 in its IP field when the page has no field roles (the column is empty then; the department, location and owner are read from the fields in the same way)
  const fieldIp = r && !r.ip_address && proxmox ? hostRecs.detail(r, 'ip') : null;
  const recordIp = r && (r.ip_address || (fieldIp && IPV4.test(fieldIp) ? fieldIp : null));
  // host name, then the inventory record (it wins over the discovered address), then the address read from the node, then the server's own address
  const { ip, from, via } = pickHostIp({ host: L.name, recordIp, discoveredIp: d && d.ip, discoveredVia: d && d.from, standaloneIp: standalone });
  return { ip, ip_from: from, ip_via: via, tried: L.tried, note, ...(r ? { department: hostRecs.detail(r, 'department'), location: hostRecs.detail(r, 'location'), owner: hostRecs.detail(r, 'owner'), record_page: r.slug } : {}) };
}

/**
 * { find(keys, opts), isAmbiguous(key), detail(record, kind), esxi, texts(record) }: see makeHostFinder. `esxi` lists the ESXi records of the Virtual Env. Records page(s).
 */
async function loadHostRecords(user) {
  // The config of a page (every field with its options and hints, the form and table design) can be tens of kilobytes and is the same for all the records of the page:
  // it is read once per page and attached to each record here, instead of being repeated in the row of every record (3,000 records x 20 KB = 60 MB per call).
  const pages = (await db.query('SELECT id, slug, title, config FROM inventory_pages')).rows.filter((p) => user.pages.has(pageKey(p.slug)));
  const pageOf = new Map(pages.map((p) => [p.id, p]));
  const rows = pages.length ? (await db.query(`SELECT r.id, r.page_id, r.data, r.os_type, r.hostname, r.vm_name, r.ip_address, r.department, r.location, r.asset_owner FROM inventory_records r
    WHERE r.is_deleted = FALSE AND r.is_decommissioned = FALSE AND r.page_id = ANY($1) ORDER BY r.id`, [pages.map((p) => p.id)])).rows : [];
  const recs = rows.map(({ page_id: pageId, ...r }) => { const p = pageOf.get(pageId); return { id: r.id, slug: p.slug, title: p.title, config: p.config, ...r }; })
    .sort((a, b) => (isVenv(a) ? 1 : 0) - (isVenv(b) ? 1 : 0));   // the Virtual Env. ones last
  const { find, isAmbiguous } = makeHostFinder(recs);
  const texts = (r) => new Set(Object.values(r.data || {}).map(text).filter(Boolean).concat([r.hostname, r.vm_name, r.ip_address].map(text).filter(Boolean)));
  const esxi = recs.filter((r) => isVenv(r) && isEsxiRecord(r)).map((r) => ({ rec: r, id: r.id, page: r.title, name: reg.nameOf(r, r) || null, ip: detail(r, 'ip') || reg.ipOf(r, r) || null }));
  return { find, isAmbiguous, detail, esxi, texts, isDefaultName };
}

module.exports = { loadHostRecords, makeHostFinder, describeHost, detail, hostKeys, isDefaultName, IPV4 };
