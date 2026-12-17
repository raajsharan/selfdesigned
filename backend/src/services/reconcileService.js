const db = require('../config/db');

const macKey = (m) => String(m || '').toUpperCase().replace(/[^0-9A-F]/g, '');
const nameKey = require('../utils/shortName');

const IPV4_IN_TEXT = /(?<![\d.])(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}(?!\d|\.\d)/g;
const MAC_IN_TEXT = /(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}|[0-9a-f]{4}\.[0-9a-f]{4}\.[0-9a-f]{4}|(?<![0-9a-f])[0-9a-f]{12}(?![0-9a-f])/gi;
/** The IP addresses written in a text: "10.0.0.1, 10.0.0.2" -> both. Not 999.1.1.1, not "1.2.3.4.5", not the placeholder 0.0.0.0. */
const ipsIn = (text) => (String(text || '').match(IPV4_IN_TEXT) || []).filter((ip) => ip !== '0.0.0.0');
/** 00:00:00:00:00:00 and ff:ff:ff:ff:ff:ff: what an adapter that was never assigned a MAC reports. They say nothing about WHICH machine it is. */
const isPlaceholderMac = (m) => /^(?:0+|f+)$/i.test(macKey(m));
/** The MAC addresses written in a text, without the placeholders. */
const macsIn = (text) => (String(text || '').match(MAC_IN_TEXT) || []).filter((m) => !isPlaceholderMac(m));
/** The name an unconfigured host has ("localhost", "localhost.localdomain"): it says nothing about WHICH machine it is. */
const isDefaultName = (n) => /^localhost(\.|\s|\(|$)/i.test(String(n || '').trim());
/** A name without its notes (round brackets, nested ones too): "R82-Cluster-FW1-33.146 for MDS 33.141   (cluster ip 33.150)" -> "R82-Cluster-FW1-33.146 for MDS 33.141". */
function stripNotes(n) {
  let s = String(n || ''); let prev;
  do { prev = s; s = s.replace(/\([^()]*\)/g, ' '); } while (s !== prev);
  return s.replace(/\s+/g, ' ').trim();
}
/**
 * The keys a name can be matched by. `full`: the name without its domain. `bare`: the same without its notes, only when that is different.
 * Both are empty for a default name ("localhost.localdomain": every unconfigured host has it).
 * A note on ONE side is ignored ("R80.30-MDS-Mgmt-33.192(33.193 & 33.194)" is "R80.30-MDS-Mgmt-33.192"), but a note on both sides is a difference
 * ("sql (prod)" and "sql (dev)" are two machines), so a bare key is only ever compared with a full key.
 */
function nameKeys(names) {
  const out = { full: [], bare: [] };
  for (const n of names || []) {
    const s = String(n || '').trim();
    if (!s || s.length > 255 || isDefaultName(s)) continue;
    const full = nameKey(s);
    const t = stripNotes(s);
    const bare = t && t !== s && !isDefaultName(t) ? nameKey(t) : '';
    if (full && !out.full.includes(full)) out.full.push(full);
    if (bare && bare !== full && !out.bare.includes(bare)) out.bare.push(bare);
  }
  return out;
}

// ---- pages designed without field roles --------------------------------------------------------------------------------------------------------------------
// The promoted columns (vm_name, hostname, ip_address, mac_address) are filled from the fields that have a role. A page designed without roles has the same
// "VM Name", "OS Hostname", "IP Address" and "MAC Address" fields, but its records have nothing in those columns, so nothing could ever match them. For such
// records the values are read from the fields themselves, found by their type or their label.
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const WORDS = {
  mac: /^(mac|macs|macaddress|macaddresses|macaddr|macaddress\d+|mac\d+|primarymac|primarymacaddress|secondarymac|secondarymacaddress|physicaladdress)$/,
  ip: /^(ip|ips|ipaddress|ipaddresses|ipaddr|ipv4|ipv4address|primaryip|primaryipaddress|mgmtip|mgmtipaddress|managementip|managementipaddress|serverip|vmip)$/,
  name: /^(vmname|vm|virtualmachine|virtualmachinename|name|servername|hostname|oshostname|fqdn|dnsname|computername|devicename|machinename|nodename|assetname)$/,
};
/** An IP-typed field that is NOT the address of the record's own machine: a gateway, a DNS server, a BMC, the host it runs on, a virtual or public address. */
const NOT_OWN_ADDRESS = /gateway|dns|netmask|subnet|mask|vlan|bmc|ilo|idrac|ipmi|vip|virtual|nat|public|vpn|host|esxi|cluster|broadcast|network/;
/**
 * { name, ip, mac }: the keys of the fields of a page that can hold a name, an IP address or a MAC address.
 *  - IP: the fields labelled like the machine's own address ("IP Address", "Management IP"); when none is, the first IP-typed one. Never a gateway, a DNS server,
 *    a BMC or the host the VM runs on: a VM at the gateway's address is not the record.
 *  - A page without any IP or MAC field is not a host inventory (an applications list with a "Name" column): it contributes nothing.
 */
function fallbackFields(fields) {
  const out = { name: [], ip: [], mac: [] };
  const ipLabelled = []; const ipTyped = [];
  for (const f of Array.isArray(fields) ? fields : []) {
    if (!f || typeof f.key !== 'string' || f.type === 'password' || f.type === 'hostname_suggest') continue;
    const is = (kind) => WORDS[kind].test(norm(f.label)) || WORDS[kind].test(norm(f.key));
    if (f.type === 'mac' || is('mac')) out.mac.push(f.key);
    else if (f.type === 'ip' || is('ip')) {
      if (NOT_OWN_ADDRESS.test(norm(f.label)) || NOT_OWN_ADDRESS.test(norm(f.key))) continue;
      (is('ip') ? ipLabelled : ipTyped).push(f.key);
    } else if (f.role === 'name' || f.role === 'hostname' || is('name')) out.name.push(f.key);
  }
  out.ip = ipLabelled.length ? ipLabelled : ipTyped.slice(0, 1);
  if (!out.ip.length && !out.mac.length) out.name = [];
  return out;
}

/**
 * The index of live inventory records, from the rows of inventory_records (promoted columns + `data` when something was missing) and the fields of each page
 * (`fieldsByPage`: page id -> fields). Pure: no database. A row keeps its promoted values; an empty one is filled from the record's own fields.
 * First wins when two records have the same MAC, IP or name (the rows come ordered by id, so the older record).
 * `sharedGuest`: the name keys that more than one discovered VM reports as its guest host name (see loadSharedGuestNames); without it every guest host name
 * counts as shared, which is the cautious reading.
 */
function buildInventoryIndex(rows, fieldsByPage, sharedGuest) {
  // byName: the full name keys of the records; byBare: their keys without notes; ipsOf: every IP address of a record (a record can list several)
  // allByName / allByBare: every record of a key, oldest first (byName / byBare keep only the first); macsOf: every MAC of a record, as keys
  const idx = { rows: [], byMac: new Map(), byIp: new Map(), byName: new Map(), byBare: new Map(), allByName: new Map(), allByBare: new Map(), ipsOf: new WeakMap(), macsOf: new WeakMap(), sharedGuest };
  const fb = new Map();
  const first = (map, key, r) => { if (key && !map.has(key)) map.set(key, r); };
  const all = (map, key, r) => { if (!key) return; if (!map.has(key)) map.set(key, []); map.get(key).push(r); };
  for (const raw of rows) {
    const { data, page_id: pageId, ...r } = raw;
    const macs = []; const ips = []; const names = [r.vm_name, r.hostname];
    if (r.mac_address) { const own = macsIn(r.mac_address); macs.push(...(own.length ? own : (isPlaceholderMac(r.mac_address) ? [] : [r.mac_address]))); }
    if (r.ip_address) { const own = ipsIn(r.ip_address); ips.push(...(own.length ? own : [r.ip_address])); }
    if (data && typeof data === 'object') {
      if (!fb.has(pageId)) fb.set(pageId, fallbackFields(fieldsByPage.get(pageId)));
      const f = fb.get(pageId);
      const texts = (keys) => keys.map((k) => data[k]).filter((v) => typeof v === 'string' && v.trim());
      // a field only fills what the promoted column lacks: the gateway of a record that has an IP role is not its address
      if (!r.mac_address) for (const v of texts(f.mac)) macs.push(...macsIn(v));
      if (!r.ip_address) for (const v of texts(f.ip)) ips.push(...ipsIn(v));
      for (const v of texts(f.name)) names.push(v.trim());
      if (!r.mac_address && macs.length) r.mac_address = macs[0];
      if (!r.ip_address && ips.length) r.ip_address = ips[0];
      if (!r.vm_name && !r.hostname) { const n = names.find((x) => x && !isDefaultName(x)); if (n) r.vm_name = n; }
    }
    idx.rows.push(r);
    idx.ipsOf.set(r, ips);
    idx.macsOf.set(r, [...new Set(macs.map(macKey).filter(Boolean))]);
    for (const m of macs) first(idx.byMac, macKey(m), r);
    for (const ip of ips) first(idx.byIp, ip, r);
    const keys = nameKeys(names);
    for (const k of keys.full) { first(idx.byName, k, r); all(idx.allByName, k, r); }
    for (const k of keys.bare) { first(idx.byBare, k, r); all(idx.allByBare, k, r); }
  }
  return idx;
}

/**
 * The name keys of the guest host names that more than one discovered VM reports (VMware, Proxmox and Hyper-V together). Every clone of a template keeps the
 * template's host name, so such a name says nothing about WHICH machine a VM is; a name that only one VM reports does.
 */
async function loadSharedGuestNames(q = db) {
  const { rows } = await q.query(`SELECT lower(btrim(h)) AS h FROM (
      SELECT guest_hostname AS h FROM vmware_vms
      UNION ALL SELECT guest_hostname FROM proxmox_vms WHERE NOT is_template
      UNION ALL SELECT guest_hostname FROM hyperv_vms) t
    WHERE COALESCE(btrim(h), '') <> '' GROUP BY 1 HAVING COUNT(*) > 1`);
  const out = new Set();
  for (const r of rows) { const k = nameKeys([r.h]); for (const x of [...k.full, ...k.bare]) out.add(x); }
  return out;
}

/** Index of live (non-deleted, non-decommissioned) inventory assets for matching discovered VMs. `q`: the transaction client when called inside one. */
async function loadInventoryIndex(q = db) {
  const pages = (await q.query("SELECT id, config->'fields' AS fields FROM inventory_pages WHERE kind = 'records'")).rows;
  // only the keys of the fields that can hold a name, an IP or a MAC leave the database: a record can hold kilobytes of other data
  const keys = new Set();
  for (const p of pages) { const f = fallbackFields(p.fields); for (const k of [...f.name, ...f.ip, ...f.mac]) keys.add(k); }
  const ks = [...keys];
  const parts = [];   // jsonb_build_object takes at most 100 arguments: 40 keys at a time
  for (let i = 0; i < ks.length; i += 40) parts.push(`jsonb_build_object(${ks.slice(i, i + 40).map((_, j) => `$${i + j + 1}::text, r.data->$${i + j + 1}::text`).join(', ')})`);
  const { rows } = await q.query(`SELECT (SELECT p.slug FROM inventory_pages p WHERE p.id = r.page_id) AS source, r.page_id, r.id, r.vm_name, r.hostname, r.ip_address, r.mac_address, r.os_type, r.asset_tag, r.department,
      CASE WHEN COALESCE(r.vm_name, '') = '' OR COALESCE(r.hostname, '') = '' OR COALESCE(r.ip_address, '') = '' OR COALESCE(r.mac_address, '') = '' THEN ${parts.length ? parts.join(' || ') : "'{}'::jsonb"} END AS data
    FROM inventory_records r WHERE r.is_deleted = FALSE AND r.is_decommissioned = FALSE ORDER BY r.id`, ks);
  return buildInventoryIndex(rows, new Map(pages.map((p) => [p.id, p.fields])), await loadSharedGuestNames(q));
}

/** True when the VM and the record both have MAC addresses and share none: two different machines, whatever else they have in common. */
function macsContradict(vm, rec, idx) {
  const theirs = (idx.macsOf && idx.macsOf.get(rec)) || [];
  const ours = (vm.macs || []).filter((m) => !isPlaceholderMac(m)).map(macKey).filter(Boolean);
  return ours.length > 0 && theirs.length > 0 && !ours.some((m) => theirs.includes(m));
}

/**
 * Match a discovered VM ({name, hostname?, ip, macs[]}) to an inventory asset: MAC first, then IP, then name.
 *
 * Name: the VM's own name is what the team called the machine, so it matches the record of that name (a different MAC is then reported as a difference). The
 * guest host name (hostname) is only the name the operating system has, and every VM cloned from one template keeps the template's. A host name that only this VM
 * reports names this machine, so it matches (a different MAC is reported as a difference). A host name that several VMs report matches a record only when nothing says
 * they are two machines, i.e. when the VM and the record do not both have MAC addresses that share none. Without that rule, the record added for one clone
 * ("Add to inventory" stores the guest host name as the record's Hostname) made every other clone of the template "in inventory".
 */
function matchVm(vm, idx) {
  for (const m of vm.macs || []) { const hit = idx.byMac.get(macKey(m)); if (hit) return { asset: hit, by: 'mac' }; }
  if (vm.ip && idx.byIp.has(vm.ip)) return { asset: idx.byIp.get(vm.ip), by: 'ip' };
  // the VM's full name against the record's full name, then against the record's name without notes; the VM's name without notes against the record's full name
  const own = nameKeys([vm.name]);
  for (const k of own.full) { const hit = idx.byName.get(k) || (idx.byBare && idx.byBare.get(k)); if (hit) return { asset: hit, by: 'name' }; }
  for (const k of own.bare) { const hit = idx.byName.get(k); if (hit) return { asset: hit, by: 'name' }; }
  // the guest host name: the same order, but the first record that is not a different machine
  const guest = nameKeys([vm.hostname]);
  const shared = !idx.sharedGuest || [...guest.full, ...guest.bare].some((k) => idx.sharedGuest.has(k));
  const ok = (r) => !shared || !macsContradict(vm, r, idx);
  for (const k of guest.full) { const hit = [...((idx.allByName && idx.allByName.get(k)) || []), ...((idx.allByBare && idx.allByBare.get(k)) || [])].find(ok); if (hit) return { asset: hit, by: 'name' }; }
  for (const k of guest.bare) { const hit = ((idx.allByName && idx.allByName.get(k)) || []).find(ok); if (hit) return { asset: hit, by: 'name' }; }
  return null;
}

/** Classify a discovered VM against inventory. */
function classify(vm, idx) {
  const hit = matchVm(vm, idx);
  if (!hit) return { status: 'not_in_inventory' };
  const issues = [];
  const own = (idx.ipsOf && idx.ipsOf.get(hit.asset)) || [hit.asset.ip_address];
  if (vm.ip && hit.asset.ip_address && !own.includes(vm.ip)) issues.push(`IP differs (discovered ${vm.ip}, inventory ${hit.asset.ip_address})`);
  if (hit.by !== 'mac' && (vm.macs || []).length && hit.asset.mac_address) issues.push('MAC differs');
  return { status: issues.length ? 'drift' : 'in_sync', matched_by: hit.by, asset: { source: hit.asset.source, id: hit.asset.id, tag: hit.asset.asset_tag, name: hit.asset.vm_name || hit.asset.hostname || null, ip: hit.asset.ip_address || null }, issues };
}

/**
 * Hide details of a matched asset on a page the user may not open. The status is kept (so counts stay right)
 * but the page, id, tag, name, IP and the inventory values quoted in `issues` are not disclosed.
 */
function redact(c, user) {
  if (!c.asset || user.pages.has(`page:${c.asset.source}`)) return c;
  return { ...c, asset: { source: null, id: null, tag: null, name: null, ip: null, restricted: true }, matched_by: null,
    issues: c.issues.length ? ['Differs from an inventory record on a page you cannot open'] : [] };
}

module.exports = { loadInventoryIndex, loadSharedGuestNames, buildInventoryIndex, matchVm, classify, redact, macKey, nameKeys };
