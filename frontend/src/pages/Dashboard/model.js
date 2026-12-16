// Pure helpers for the Home dashboard (no React, no icons), so they can be tested with:  node --test frontend/src/pages/Dashboard/model.test.mjs
// The page gets its figures from GET /api/dashboard and its menu from nav.js; everything that turns those into tiles, figures and filters lives here.

export const STALE_DAYS = 3;                  // a discovery that has not finished for this long is worth a look
export const DAY_MS = 24 * 60 * 60 * 1000;
export const PLATFORMS = [['vmware', 'VMware', '/vmware'], ['proxmox', 'Proxmox', '/proxmox'], ['hyperv', 'Windows Hypervisor', '/hyperv']];
/** Menu entries that are not places to go: the page itself, and the superadmin's "Rearrange menu" switch. */
export const NOT_TILES = new Set(['dashboard', 'admin-nav-order']);

/** One line under each built-in page. A page missing here simply has no line, so a new page never breaks the Home page. */
export const DESC = {
  decommissioned: 'Assets taken out of service, kept in an unchangeable log',
  'recycle-bin': 'Deleted records you can still restore',
  search: 'Find any record by name, IP, MAC or asset tag',
  migration: 'Track VMware to Proxmox migration projects',
  vmware: 'vCenter and ESXi discovery, drift and topology',
  proxmox: 'Proxmox VE discovery, drift and topology',
  hyperv: 'Hyper-V host and VM discovery',
  'esxi-utilization': 'CPU and memory use of the ESXi hosts',
  tenable: 'Vulnerability import matched to the inventory',
  'nessus-status': 'Which servers run the Nessus agent',
  'endpoint-central': 'ManageEngine Endpoint Central connection',
  'software-status': 'ManageEngine agent status per server',
  'weekly-report': 'Patching, pivot tables and the weekly status report',
  'report-builder': 'Build tables, charts and pivots from any source',
  'data-health': 'Missing IPs and tags, stale and duplicate records',
  reconcile: 'Discovered VMs compared with inventory records',
  'admin-mac-mapping': 'Map MAC address ranges to vendors and models',
  'admin-import-records': 'Fill a records page from an Excel or CSV file',
  'admin-asset-transfer': 'Move records from one page to another',
  'admin-hostname-pattern': 'Naming rules for suggested host names',
  'admin-field-library': 'Reusable fields for the pages you design',
  'admin-users': 'User accounts and sign-in',
  'admin-roles': 'Roles and what each one may open',
  'admin-user-page-control': 'Allow or block single pages for one user',
  'admin-pages': 'Design records pages and view pages',
  'admin-dropdowns': 'Shared drop-down lists and their values',
  'admin-tag-ranges': 'Asset tag ranges per department',
  'admin-server-models': 'Server model catalogue',
  'admin-add-fields': 'Fields asked when adding a discovered VM',
  'admin-compliance': 'Patch target and stale-record thresholds',
  'admin-migration-config': 'Settings for the migration tracker',
  'admin-teams': 'Microsoft Teams notifications',
  'admin-backup': 'Back up and restore the database',
  'admin-audit': 'Who changed what, and when',
  'admin-branding': 'Application name, logo and colours',
};

/** "Good morning" / "Good afternoon" / "Good evening" for the given local time. */
export function greeting(date = new Date()) {
  const h = date.getHours();
  return h >= 5 && h < 12 ? 'Good morning' : h >= 12 && h < 18 ? 'Good afternoon' : 'Good evening';
}

/** The first word of the full name, else the first part of the e-mail address ("jane.doe@x" -> "Jane"), else "". */
export function firstName(user) {
  const full = String((user && user.full_name) || '').trim();
  if (full) return full.split(/\s+/)[0];
  const local = String((user && user.email) || '').split('@')[0].split(/[._+-]/)[0];
  return local ? local.charAt(0).toUpperCase() + local.slice(1) : '';
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const plural = (n, one, many) => (n === 1 ? one : many);
function isStale(s, now) {
  if (!s || !s.enabled) return false;
  const t = s.last_discovery_at ? Date.parse(s.last_discovery_at) : NaN;
  return Number.isNaN(t) || now - t >= STALE_DAYS * DAY_MS;
}

/**
 * The headline figures of the whole estate, from the /dashboard payload.
 * `stale` lists the enabled discovery platforms whose last finished run is older than STALE_DAYS (or that never finished one).
 */
export function summarize(d, now = Date.now()) {
  const inventories = (d && d.inventories) || [];
  const disc = (d && d.discovery) || { servers: {} };
  const m = (d && d.migration) || {};
  const live = inventories.reduce((s, i) => s + num(i.active), 0);
  const decom = inventories.reduce((s, i) => s + num(i.decommissioned), 0);
  const platforms = PLATFORMS.map(([key, label, path]) => ({ key, label, path, vms: num(disc[key]), ...((disc.servers || {})[key] || {}) }));
  const discovered = platforms.reduce((s, p) => s + p.vms, 0);
  const serverTotal = platforms.reduce((s, p) => s + num(p.total), 0);
  const withErrors = platforms.reduce((s, p) => s + num(p.with_errors), 0);
  const disabled = platforms.reduce((s, p) => s + Math.max(0, num(p.total) - num(p.enabled)), 0);
  const stale = platforms.filter((p) => isStale(p, now));
  const migrationTotal = num(m.total); const migrated = num(m.migrated);
  return {
    inventoryPages: inventories.length, live, decom, platforms, discovered, serverTotal, withErrors, disabled, stale,
    migrationTotal, migrated, migrationLeft: Math.max(0, migrationTotal - migrated),
    // Only real problems count here; "decommissioned" and "migration left" are facts, shown on their tiles.
    attention: (withErrors > 0 ? 1 : 0) + (disabled > 0 ? 1 : 0) + (stale.length > 0 ? 1 : 0),
  };
}

/**
 * The live figure on a tile, or null when there is nothing worth showing.
 * Returns { value, unit, note?, tone? }; `value` is a number or a ready string ("42.5%"). tone 'warn' marks a tile that needs a look.
 */
export function metricFor(key, d, now = Date.now()) {
  const s = summarize(d, now);
  if (key.startsWith('page:')) {
    const inv = ((d && d.inventories) || []).find((i) => i.key === key.slice(5));
    return inv ? { value: num(inv.active), unit: plural(num(inv.active), 'record', 'records'), note: num(inv.decommissioned) ? `${num(inv.decommissioned)} decommissioned` : '' } : null;
  }
  const p = s.platforms.find((x) => x.key === key);
  if (p) {
    if (!p.vms && !num(p.total)) return null;
    const errors = num(p.with_errors); const behind = s.stale.includes(p);
    const note = errors ? `${errors} ${plural(errors, 'server', 'servers')} with errors` : behind ? 'Discovery is behind' : num(p.total) ? `${num(p.total)} ${plural(num(p.total), 'server', 'servers')}` : '';
    return { value: p.vms, unit: plural(p.vms, 'VM', 'VMs'), note, tone: errors || behind ? 'warn' : '' };
  }
  if (key === 'migration') {
    if (!s.migrationTotal) return null;
    const share = Math.round((1000 * s.migrated) / s.migrationTotal) / 10;
    return { value: `${share}%`, unit: 'migrated', note: `${s.migrated} of ${s.migrationTotal}` };
  }
  if (key === 'decommissioned') return s.decom ? { value: s.decom, unit: plural(s.decom, 'asset', 'assets'), note: '' } : null;
  if (key === 'tenable') return d && d.tenable ? { value: num(d.tenable.row_count), unit: 'assets imported', note: '' } : null;
  return null;
}

/**
 * The tile groups, in the order of the sidebar menu except that the designed pages (the user's own inventories) come first.
 *   groups   [{ group, items: [{ key, label, path, icon }] }]   what the user may open, already in menu order (nav.js orderedGroups)
 *   designed [{ slug, title, icon, kind, description }]         designed pages the user may open, already in menu order
 *   query    text typed in the filter box: a tile stays when its name, line or group contains it
 * Returns [{ id, title, tiles: [{ key, label, path, desc, Icon | iconName, metric, kind }] }]; a group with no tile left is dropped.
 */
export function buildGroups({ groups = [], designed = [], d = null, query = '', now = Date.now() }) {
  const out = [];
  if (designed.length) {
    out.push({
      id: 'inventories', title: 'Your inventories',
      tiles: designed.map((p) => ({
        key: `page:${p.slug}`, label: p.title, path: `/p/${p.slug}`, iconName: p.icon, kind: p.kind,
        desc: p.description || (p.kind === 'view' ? 'A table across several pages' : 'Records you manage'), metric: metricFor(`page:${p.slug}`, d, now),
      })),
    });
  }
  for (const g of groups) {
    const tiles = g.items.filter((i) => !NOT_TILES.has(i.key)).map((i) => ({ key: i.key, label: i.label, path: i.path, Icon: i.icon, desc: DESC[i.key] || '', metric: metricFor(i.key, d, now), kind: 'built-in' }));
    if (tiles.length) out.push({ id: g.group, title: g.group, tiles });
  }
  const q = String(query || '').trim().toLowerCase();
  if (!q) return out;
  return out
    .map((g) => ({ ...g, tiles: g.tiles.filter((t) => `${t.label} ${t.desc} ${g.title}`.toLowerCase().includes(q)) }))
    .filter((g) => g.tiles.length);
}

/** How many tiles a list of groups holds. */
export const tileCount = (groups) => groups.reduce((n, g) => n + g.tiles.length, 0);

/** A figure for the banner ribbon: whole numbers with thousands separators. */
export const fmt = (v) => (Number.isFinite(Number(v)) ? Number(v).toLocaleString('en-US') : '-');
