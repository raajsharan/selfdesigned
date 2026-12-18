// The fields of the "Add to inventory" dialog (VMware / Proxmox Discovery -> Add): which ones it shows, in which order, under which label, and which are required.
// Administration > Add-to-Inventory Fields edits this. The catalog is what a discovered VM can supply; the setting only says which of it is used.
const { getSetting, setSetting } = require('./settingsService');
const db = require('../config/db');
const { bad } = require('../utils/httpError');
const { ROLE_LABELS, roleKeys } = require('./pageService');

const SETTING = 'add_inventory_fields';
const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

// role  = the page field that carries this role receives the value (Name, IP address, Department ...).
// names = a page field without a role whose label or key (letters and digits only, lower-case) matches receives it; `goes` says that in words.
// input = how the dialog asks for it: text | number | select (choices from the Dropdown Master category `options`, or the fixed list `choices`) | combo (OS version).
// sized = a size in GB, converted to the unit the page field's name asks for ("Total Disks (TB)").
const CATALOG = [
  { key: 'vm_name', label: 'Name', input: 'text', role: 'name', locked: true },
  { key: 'hostname', label: 'Hostname', input: 'text', role: 'hostname' },
  { key: 'ip_address', label: 'IP address', input: 'text', role: 'ip' },
  { key: 'mac_address', label: 'MAC address', input: 'text', role: 'mac' },
  { key: 'os_type', label: 'Operating system', input: 'select', options: 'os_type', role: 'os' },
  { key: 'os_version', label: 'OS version', input: 'combo', names: /^(os|operatingsystem)version$|^osver(sion)?$/, goes: 'OS Version' },
  { key: 'server_status', label: 'Status', input: 'select', options: 'server_status', role: 'status' },
  { key: 'power_state', label: 'VM power state', input: 'select', choices: ['Powered On', 'Powered Off', 'Suspended'], names: /^(vm)?power(state|status)?$/, goes: 'Power State, VM Power State or Power Status' },
  { key: 'host_name', label: 'Host (ESXi / node)', input: 'text', names: /^(host|hostedon|esxihost|hypervisor|parenthost|hostserver|vmhost|hostmachine)$/, goes: 'Host, Hosted On or ESXi Host' },
  { key: 'host_ip', label: 'Host IP address', input: 'text', names: /^(host|hosted|esxi|hypervisor|parent|vmhost)(ed)?(server)?ip(address)?$|^ipof(the)?(esxi)?host$|^hostipaddress$/, goes: 'Host IP Address or Hosted IP Address' },
  { key: 'cluster', label: 'Cluster', input: 'text', names: /^cluster$/, goes: 'Cluster' },
  { key: 'datacenter', label: 'Datacenter', input: 'text', names: /^datacenter$/, goes: 'Datacenter' },
  { key: 'cpu_count', label: 'vCPU', input: 'number', names: /^(vcpu|vcpus|cpu|cpus|cpucount|numcpu|numberofcpu|cpucores|cores)$/, goes: 'CPU, vCPU or CPU Cores' },
  { key: 'memory_gb', label: 'Memory (GB)', input: 'number', sized: true, names: /^(ram|memory|ramgb|ramtb|rammb|memorygb|memorymb|vmemory|totalram|totalmemory)$/, goes: 'RAM or Memory (GB, TB or MB as its name says)' },
  { key: 'disk_gb', label: 'Disk (GB)', input: 'number', sized: true, names: /^(disk|disks|diskgb|disktb|diskmb|disksize|disksizegb|totaldisk|totaldisks|totaldiskgb|totaldisktb|totaldiskstb|totaldisksgb|storage|storagegb|storagetb|totalstorage)$/, goes: 'Disk, Total Disks or Storage (GB, TB or MB as its name says)' },
  { key: 'assigned_user', label: 'Assigned user', input: 'text', role: 'owner' },
  { key: 'department', label: 'Department', input: 'select', options: 'department', role: 'department' },
  { key: 'location', label: 'Location', input: 'select', options: 'location', role: 'location' },
  { key: 'asset_tag', label: 'Asset tag', input: 'text', role: 'asset_tag' },
  // Available, but off until an admin turns them on.
  { key: 'vm_folder', label: 'VM folder', input: 'text', off: true, names: /^(vm)?folder$/, goes: 'Folder or VM Folder' },
  { key: 'discovery_server', label: 'Discovery server', input: 'text', off: true, names: /^(vcenter|vcenterserver|discoveryserver|managementserver|managedby)$/, goes: 'vCenter, Discovery Server or Managed By' },
  { key: 'vm_id', label: 'VM ID', input: 'text', off: true, names: /^(vmid|moid|moref|vmreference)$/, goes: 'VM ID, MoRef or MOID' },
  // More of what a discovered VM can supply, for a page that has a field of that name. Hyper-V gives all of them; VMware and Proxmox give the snapshot ones.
  { key: 'generation', label: 'Generation', input: 'number', off: true, names: /^(vm)?generation$/, goes: 'Generation' },
  { key: 'memory_type', label: 'Memory type', input: 'select', choices: ['Dynamic', 'Static'], off: true, names: /^(vm)?memorytype$|^dynamicmemory$/, goes: 'Memory Type' },
  { key: 'uptime', label: 'Uptime', input: 'text', off: true, names: /^(vm)?uptime$/, goes: 'Uptime' },
  { key: 'snapshot_count', label: 'Snapshots', input: 'number', off: true, names: /^(vm)?snapshots?(count)?$|^numberofsnapshots$/, goes: 'Snapshots or Snapshot Count' },
  { key: 'oldest_snapshot', label: 'Oldest snapshot', input: 'text', off: true, names: /^(oldest|first)snapshot(date)?$/, goes: 'Oldest Snapshot' },
  { key: 'guest_os', label: 'Guest OS name', input: 'text', off: true, names: /^(guestos|guestosname|osname|operatingsystemname|fullosname)$/, goes: 'Guest OS, OS Name or Guest OS Name' },
];
const BY_KEY = new Map(CATALOG.map((d) => [d.key, d]));

const TARGET_SKIP = ['password', 'boolean', 'date', 'hostname_suggest'];
/** Where a field's value goes on a records page: the page's own field, or null when the page has none that means this. */
function targetField(page, def) {
  const fields = page.config.fields || [];
  if (def.role) { const k = roleKeys(page)[def.role]; return fields.find((f) => f.key === k) || null; }
  return fields.find((f) => !f.role && !TARGET_SKIP.includes(f.type) && (def.names.test(norm(f.label)) || def.names.test(norm(f.key)))) || null;
}

const text = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** Every catalog field with its saved settings, in the saved order (fields never saved come last, in catalog order). */
async function effective() {
  const saved = (await getSetting(SETTING, { fields: [] })).fields;
  const list = Array.isArray(saved) ? saved.filter((s) => s && BY_KEY.has(s.key)) : [];
  const seen = new Set(); const out = [];
  const push = (def, s) => {
    seen.add(def.key);
    out.push({ ...def, default_label: def.label, label: text(s?.label, 60) || def.label, enabled: def.locked ? true : s ? s.enabled !== false : !def.off, required: !!(s && s.required) });
  };
  for (const s of list) if (!seen.has(s.key)) push(BY_KEY.get(s.key), s);
  for (const def of CATALOG) if (!seen.has(def.key)) push(def, null);
  return out;
}

/** What the dialog needs: the fields to show, in order. */
async function forDialog() {
  return (await effective()).filter((f) => f.enabled).map((f) => ({ key: f.key, label: f.label, input: f.input, options: f.options || null, choices: f.choices || null, required: f.required }));
}

/** Validate and store the admin's choices: [{ key, label, enabled, required }] in the wanted order. */
async function save(items) {
  if (!Array.isArray(items) || !items.length) throw bad('Send the list of fields');
  const seen = new Set(); const fields = [];
  for (const it of items) {
    const def = BY_KEY.get(it?.key);
    if (!def) throw bad(`Unknown field "${it?.key}"`);
    if (seen.has(def.key)) throw bad(`${def.label} is listed twice`);
    seen.add(def.key);
    const label = text(it.label, 60);
    fields.push({ key: def.key, label: label && label !== def.label ? label : undefined, enabled: def.locked ? true : it.enabled !== false, required: def.locked ? false : !!it.required });
  }
  for (const def of CATALOG) if (!seen.has(def.key)) fields.push({ key: def.key, enabled: !def.off, required: false });   // a field missing from the request keeps its default
  if (!fields.some((f) => f.enabled)) throw bad('Show at least one field');
  await setSetting(SETTING, { fields });
  return effective();
}

async function reset() { await db.query('DELETE FROM app_settings WHERE key = $1', [SETTING]); return effective(); }

/** Where each field goes, for the admin page: in words, and on which records pages it finds a field. */
async function describe() {
  const pages = (await db.query("SELECT slug, title, config FROM inventory_pages WHERE kind = 'records' ORDER BY title")).rows;
  const fields = (await effective()).map((f) => ({
    key: f.key, label: f.label, default_label: f.default_label, enabled: f.enabled, required: f.required, locked: !!f.locked, input: f.input,
    goes_into: f.role ? `The page's field with the role “${ROLE_LABELS[f.role] || f.role}”` : `A page field named ${f.goes}`,
    pages: pages.filter((p) => targetField(p, f)).map((p) => ({ slug: p.slug, title: p.title })),
  }));
  return { fields, pages: pages.map((p) => ({ slug: p.slug, title: p.title })) };
}

module.exports = { CATALOG, effective, forDialog, save, reset, describe, targetField };
