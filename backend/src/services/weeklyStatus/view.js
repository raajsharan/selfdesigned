// The Weekly Status Report figures, computed from the RAW figures for whoever is looking. Pure: no database, no clock, no request.
//
// The raw figures (collect.js) are the same for every user and are what a snapshot stores. Every number a user sees is computed here, at read time, from the raw figures and what THAT
// user may open, so a snapshot saved while an inventory page existed never shows that page to somebody who cannot open it. The shape of `raw`:
//   { version, generated_at, me_source: 'endpoint-central' | 'agent-checks',
//     pages: [{ slug, title,
//               scope_total, active, decommissioned, by_location: { name: n },
//               follow_ups: { password: null | { missing }, host: null | { missing }, name_conflicts },      // null = the page has no such field
//               nessus: { applicable, installed, not_applicable, powered_off },
//               patching: { applicable, managed, waiting, by_location: { name: { type: n } }, by_department: { name: { type: n } }, by_type: { type: { yes, no } } } }],
//     migration: { projects: [{ id, name, vms: { total, migrated }, hosts: { total, fully_migrated, pending_vacate }, by_source: [{ key, label, type, total, migrated, in_progress, blocked }] }] } }
// Names that come from the data (a location, a patching type) are only ever used as Map keys and put into objects with Object.fromEntries, never as `obj[name] = ...`, so a value such as
// "__proto__" is just a name.
const { AUTO_TYPE_KEYS } = require('./constants');

const KPI_LABELS = { assets: 'Asset inventory', nessus: 'Nessus compliance', me: 'ME compliance', migration: 'Migration progress' };
const KPI_UNITS = { assets: 'assets', nessus: 'agents', me: 'agents', migration: 'hosts' };

/** A non-negative whole number from whatever the raw figures hold (anything else is 0). */
const cnt = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
const obj = (v) => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v : {});
const arr = (v) => (Array.isArray(v) ? v : []);
const byCountThenName = (a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);

/** numerator / denominator as a percentage rounded to 2 decimals (80.6, 50.44); null when there is nothing to divide by. */
function percent(numerator, denominator) {
  const n = cnt(numerator); const d = cnt(denominator);
  return d > 0 ? Math.round((n / d) * 10000) / 100 : null;
}

const toSet = (v) => (v instanceof Set ? v : new Set(arr(v)));

// ------------------------------------------------------------------------------------------------ definitions (shown under each section so nobody has to guess what a figure means)
const DEF_SCOPE = 'Assets in scope: records that are not deleted and not decommissioned, whose status is not NA and not Not in Scope.';
const DEF_APPLICABLE = 'Applicable: assets in scope that an agent can be installed on: Windows and Linux servers. VMware ESXi and Proxmox VE hosts and appliances are not applicable.';
const FOLLOW_UP_DEFINITIONS = {
  no_password: 'Do not have password info: assets in scope, on a page that has a password field, with no password saved in any of the page\'s password fields. An asset for which every password field is hidden (a field that is only shown depending on another field) is not counted.',
  missing_host: 'Missing hosted/hypervisor details: Active assets in scope, on a page that has a Host, Hosted On or ESXi Host field (the field the discovery "Add to inventory" dialog fills), where that field is shown for the asset and is empty. Pages without such a field are not counted.',
  name_conflicts: 'Name conflicts from OS hostname: assets in scope that VMware or Proxmox discovery matched (by MAC address, IP address or name) whose OS host name, as reported by the guest, differs from both the name and the OS hostname of the inventory record. A record counts once.',
};
const DEFINITIONS = {
  assets: [
    DEF_SCOPE,
    'Active: assets in scope whose status is Active. The percentage is Active divided by assets in scope.',
    'Decommissioned: records that were decommissioned and not deleted (they are not in scope).',
    'By location: assets in scope by their location (a blank location is shown as Unspecified).',
    FOLLOW_UP_DEFINITIONS.no_password, FOLLOW_UP_DEFINITIONS.missing_host, FOLLOW_UP_DEFINITIONS.name_conflicts,
  ],
  patching: [
    DEF_APPLICABLE,
    'Managed: applicable assets whose ManageEngine agent is installed or healthy. The state comes from Endpoint Central (matched on MAC address, then name, then IP address) when it is configured and answers in time, and from our own agent checks otherwise.',
    'Waiting: applicable assets whose agent has not been checked yet. The percentage is Managed divided by Applicable.',
    'By location and by department: applicable assets by their patching type (a blank value is shown as Unspecified). By patching type, "yes" is managed and "no" is not managed (including waiting).',
  ],
  nessus: [
    DEF_APPLICABLE,
    'Installed: applicable assets whose last Nessus check found the agent and had no error. The percentage is Installed divided by Applicable.',
    'Not applicable: assets in scope that take no agent. Total: applicable and not applicable together, which is every asset in scope.',
    'Of which powered off: applicable assets whose status is Inactive. They are already counted in Applicable and are not added to the total.',
  ],
  migration: [
    'Every active migration project is shown.',
    'VMs: migrated are the VMs with the status Migrated; remaining is total minus migrated.',
    'Hosts: fully migrated are the hosts whose three steps (VMs vacate, Proxmox install, VMs migrated back) are all Completed; pending vacate are the hosts whose VMs vacate step is not Completed; VMs to migrate are the VMs that are not migrated yet.',
    'Sources: the VM tabs of the project; not started are the VMs that are Pending.',
  ],
};

// ------------------------------------------------------------------------------------------------ the pieces
/** { name: { type: n } } of several pages -> { columns, rows: [{ name, counts, total }], totals } with the columns and the rows biggest first. */
function nestedTable(perPage) {
  const rows = new Map(); const colTotals = new Map();
  for (const source of perPage) {
    for (const [name, counts] of Object.entries(obj(source))) {
      let row = rows.get(name); if (!row) { row = new Map(); rows.set(name, row); }
      for (const [type, n] of Object.entries(obj(counts))) {
        const c = cnt(n); if (!c) continue;
        row.set(type, (row.get(type) || 0) + c); colTotals.set(type, (colTotals.get(type) || 0) + c);
      }
    }
  }
  const columns = [...colTotals].sort(byCountThenName).map(([type]) => type);
  const out = [...rows].map(([name, m]) => {
    const counts = Object.fromEntries(columns.map((c) => [c, m.get(c) || 0]));
    return { name, counts, total: columns.reduce((s, c) => s + (m.get(c) || 0), 0) };
  }).filter((r) => r.total > 0).sort((a, b) => b.total - a.total || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  // `total` comes last, so a patching type that is itself called "total" never hides the grand total (its own column stays in every row's counts)
  const totals = Object.fromEntries([...columns.map((c) => [c, colTotals.get(c)]), ['total', columns.reduce((s, c) => s + colTotals.get(c), 0)]]);
  return { columns, rows: out, totals };
}

function sumMaps(perPage) {
  const m = new Map();
  for (const source of perPage) for (const [name, n] of Object.entries(obj(source))) { const c = cnt(n); if (c) m.set(name, (m.get(name) || 0) + c); }
  return m;
}

const plural = (n, one, many) => (n === 1 ? one : many);

function assetsData(pages) {
  const sum = (f) => pages.reduce((s, p) => s + cnt(f(p)), 0);
  const scope = sum((p) => p.scope_total); const active = sum((p) => p.active);
  const followUps = [];
  if (pages.some((p) => p.follow_ups && p.follow_ups.password)) {
    const n = sum((p) => p.follow_ups && p.follow_ups.password && p.follow_ups.password.missing);
    followUps.push({ key: 'no_password', count: n, text: plural(n, 'asset does not have password info', 'assets do not have password info') });
  }
  if (pages.some((p) => p.follow_ups && p.follow_ups.host)) {
    const n = sum((p) => p.follow_ups && p.follow_ups.host && p.follow_ups.host.missing);
    followUps.push({ key: 'missing_host', count: n, text: plural(n, 'active asset is missing hosted/hypervisor details', 'active assets are missing hosted/hypervisor details') });
  }
  const conflicts = sum((p) => p.follow_ups && p.follow_ups.name_conflicts);
  followUps.push({ key: 'name_conflicts', count: conflicts, text: plural(conflicts, 'endpoint currently has a name conflict from OS hostname', 'endpoints currently have name conflicts from OS hostname') });
  return {
    scope_total: scope, active, percent: percent(active, scope), decommissioned: sum((p) => p.decommissioned), follow_ups: followUps,
    by_location: [...sumMaps(pages.map((p) => p.by_location))].sort(byCountThenName).map(([name, count]) => ({ name, count })),
    definitions: DEFINITIONS.assets,
  };
}

function patchingData(pages, source, withMe) {
  const sum = (f) => pages.reduce((s, p) => s + cnt(f(obj(p.patching))), 0);
  const applicable = sum((x) => x.applicable);
  const types = new Map();   // patching type -> { yes, no }
  for (const p of pages) {
    for (const [type, v] of Object.entries(obj(obj(p.patching).by_type))) {
      const t = types.get(type) || { yes: 0, no: 0 }; t.yes += cnt(obj(v).yes); t.no += cnt(obj(v).no); types.set(type, t);
    }
  }
  const managed = withMe ? sum((x) => x.managed) : null;
  return {
    managed, waiting: withMe ? sum((x) => x.waiting) : null, applicable, percent: withMe ? percent(managed, applicable) : null, source: withMe ? source : null,
    by_location: nestedTable(pages.map((p) => obj(p.patching).by_location)), by_department: nestedTable(pages.map((p) => obj(p.patching).by_department)),
    by_type: withMe ? [...types].map(([type, v]) => ({ type, no: v.no, yes: v.yes, total: v.no + v.yes })).filter((t) => t.total > 0).sort((a, b) => b.total - a.total || (a.type < b.type ? -1 : a.type > b.type ? 1 : 0)) : [],
    definitions: DEFINITIONS.patching,
  };
}

function nessusData(pages) {
  const col = (f) => (p) => cnt(f(obj(p.nessus)));
  const row = (key, label, f, extra) => {
    const get = col(f);
    return { key, label, values: Object.fromEntries(pages.map((p) => [p.slug, get(p)])), total: pages.reduce((s, p) => s + get(p), 0), ...extra };
  };
  const applicable = pages.reduce((s, p) => s + cnt(obj(p.nessus).applicable), 0);
  const installed = pages.reduce((s, p) => s + cnt(obj(p.nessus).installed), 0);
  return {
    applicable, installed, percent: percent(installed, applicable), columns: pages.map((p) => ({ slug: p.slug, title: p.title })),
    rows: [
      row('applicable', 'Applicable', (x) => x.applicable),
      row('powered_off', 'of which: powered off', (x) => x.powered_off, { sub: true }),   // already inside Applicable: not added to the total
      row('not_applicable', 'Not applicable', (x) => x.not_applicable),
      row('total', 'Total', (x) => cnt(x.applicable) + cnt(x.not_applicable)),
    ],
    definitions: DEFINITIONS.nessus,
  };
}

function migrationData(raw) {
  const projects = arr(obj(raw.migration).projects).filter((p) => p !== null && typeof p === 'object').map((p) => {
    const vms = obj(p.vms); const hosts = obj(p.hosts);
    const total = cnt(vms.total); const migrated = Math.min(cnt(vms.migrated), total);
    return {
      id: p.id, name: String(p.name || ''),
      vms: { total, migrated, remaining: total - migrated, percent: percent(migrated, total) },
      hosts: { total: cnt(hosts.total), fully_migrated: cnt(hosts.fully_migrated), pending_vacate: cnt(hosts.pending_vacate), vms_to_migrate: total - migrated },
      by_source: arr(p.by_source).map((s) => {
        const t = cnt(s.total); const m = Math.min(cnt(s.migrated), t); const ip = cnt(s.in_progress); const bl = cnt(s.blocked);
        return { key: s.key, label: String(s.label || s.key || ''), type: s.type, total: t, migrated: m, percent: percent(m, t), not_started: Math.max(0, t - m - ip - bl), in_progress: ip, blocked: bl };
      }),
    };
  });
  return { projects, definitions: DEFINITIONS.migration };
}

// ------------------------------------------------------------------------------------------------ the view
/**
 * buildView(raw, ctx) -> { kpis, data: { assets, patching, nessus, migration }, restricted: { assets, patching, nessus, migration } }
 * ctx = { allowedSlugs (the records pages this user may open: Array or Set), selectedSlugs ([] = all of them), can(pageKey) }.
 *   - Only the pages that are allowed AND selected are counted (a selected slug that is not allowed is ignored). A page that is not allowed is never counted, whatever `selected` says.
 *   - A section the user may not see at all has data null and restricted true: the records-page ones when no page of the snapshot may be opened, nessus without "nessus-status",
 *     migration without "migration". The patching section keeps its location / department tables without "software-status"; its ManageEngine part (managed, waiting, percent,
 *     source, by_type) is dropped then, and managed / waiting / percent are null.
 *   - A KPI the user may not see is left out.
 */
function buildView(raw, ctx) {
  const r = obj(raw); const c = obj(ctx);
  const allowed = toSet(c.allowedSlugs); const selected = toSet(c.selectedSlugs);
  const can = (key) => typeof c.can === 'function' && !!c.can(key);
  const all = arr(r.pages).filter((p) => p && typeof p.slug === 'string');
  const mayOpen = all.filter((p) => allowed.has(p.slug));
  const pages = selected.size ? mayOpen.filter((p) => selected.has(p.slug)) : mayOpen;

  const restricted = { assets: !mayOpen.length, patching: !mayOpen.length, nessus: !mayOpen.length || !can('nessus-status'), migration: !can('migration') };
  const withMe = can('software-status');
  const data = {
    assets: restricted.assets ? null : assetsData(pages),
    patching: restricted.patching ? null : patchingData(pages, r.me_source === 'endpoint-central' ? 'endpoint-central' : 'agent-checks', withMe),
    nessus: restricted.nessus ? null : nessusData(pages),
    migration: restricted.migration ? null : migrationData(r),
  };

  const kpis = [];
  const kpi = (key, numerator, denominator) => kpis.push({ key, label: KPI_LABELS[key], percent: percent(numerator, denominator), numerator: cnt(numerator), denominator: cnt(denominator), unit: KPI_UNITS[key] });
  if (data.assets) kpi('assets', data.assets.active, data.assets.scope_total);
  if (data.nessus) kpi('nessus', data.nessus.installed, data.nessus.applicable);
  if (data.patching && withMe) kpi('me', data.patching.managed, data.patching.applicable);
  if (data.migration) kpi('migration', data.migration.projects.reduce((s, p) => s + p.hosts.fully_migrated, 0), data.migration.projects.reduce((s, p) => s + p.hosts.total, 0));
  return { kpis, data, restricted };
}

/** The data of one section for a view: null for a manual section, for an unknown auto type and for a section the user may not see. */
function sectionData(view, section) {
  if (!section || section.kind !== 'auto' || !AUTO_TYPE_KEYS.includes(section.auto_type)) return { data: null, restricted: false };
  return { data: view.data[section.auto_type], restricted: view.restricted[section.auto_type] };
}

module.exports = { buildView, sectionData, percent, nestedTable, DEFINITIONS, KPI_LABELS, KPI_UNITS };
