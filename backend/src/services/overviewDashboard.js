// The figures behind the Overview Dashboard page (Inventory view: Executive Overview and Asset Inventory; Infrastructure view: VMware, Proxmox, Windows Hypervisor).
//
// Nothing here is stored: every call reads the database. What a user sees is limited to what they may open, as everywhere else in the tool:
//   * inventory figures count only the records pages the user may open (page:<slug>),
//   * a discovery platform is included only when the user may open its page (vmware, proxmox, hyperv),
//   * recent activity only for a user who may open the audit log.
// The pure helpers (fold, healthScore, ...) are exported for the unit tests.
//
// Definitions (the dashboard repeats the important ones under each figure):
//   live            not deleted, not decommissioned
//   in scope        live, and the status is not "NA" / "Not in Scope" (the same two statuses the Weekly Report leaves out)
//   patched         in scope and last_patched_at within the Compliance Config "patch threshold" days (the Weekly Report's rule, so the two pages agree)
//   applicable      in scope and an agent can be installed (utils/agentOs: Windows and Linux servers, not ESXi / Proxmox VE hosts, not appliances)
//   agent installed the stored check (nessus_status / me_agent_status) says installed and has no error. Only the checks the tool itself stored are read: nothing here
//                   calls Endpoint Central or any host, so the page stays quick; the page says "n of m checked" so a missing check is never shown as "not installed".
//                   Nessus figures are for users who may open "Nessus status" and ManageEngine figures for users who may open "Software status" (the pages that show the same
//                   checks): with only one of them the coverage is that agent's, with neither there is no agent figure at all.
//   hypervisor host an ESXi / Proxmox VE host (by OS type); everything else is a server
const db = require('../config/db');
const { pageKey } = require('../config/pages');
const { getSetting } = require('./settingsService');
const { agentOs } = require('../utils/agentOs');
const { proxmoxHostSql } = require('../utils/hostIp');
const { proxmoxOsSql } = require('../utils/proxmoxOs');

const EXCLUDED_STATUSES = ['NA', 'Not in Scope'];
const NOT_SET = 'Not set';
const SLICES = 8;            // chart slices before "Everything else"
const ALERT_LIMIT = 50;
const NEW_VM_DAYS = 7;
const NEW_VM_LIMIT = 100;
const OS_LIMIT = 30;         // operating-system names listed per discovery platform; the VMs of the others are counted in by_os_other
const HEALTH_WEIGHTS = { patching: 40, agents: 40, discovery: 20 };
const HOST_OS = /esxi|proxmox|\bvmware\b/i;
const WINDOWS_OS = /windows|\bhyper-?v\b/i;
const LINUX_OS = /linux|centos|rhel|red ?hat|ubuntu|debian|rocky|alma|suse|fedora|photon|oracle/i;
const NOT_HOST_OS = /photon|appliance/i;
// What a failed discovery says when the fault is the credentials: a rejected login (HTTP 401 / 403: the discovery services always write the status as "HTTP <code>", so a host name that happens to hold 401 is not a match), "Authentication failed", no login saved. A login answered by a
// server error ("login -> HTTP 502") or a network error is not a credential problem, so the bare word "login" is not enough.
const AUTH_ERROR = /authenticat|authori[sz](?:ed|ation)|credential|password|no login saved|(?:rejected|invalid|incorrect|wrong)\b[^.]{0,24}\b(?:login|user ?name|token)|login\b[^.]{0,12}\b(?:failed|rejected|denied)|access (?:is )?denied|forbidden|HTTP[ /:=]*40[13]\b|permission/i;
const isAuthError = (text) => AUTH_ERROR.test(String(text || ''));

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const clampInt = (v, lo, hi, dflt) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt; };
/** One decimal, or null when there is nothing to divide by. */
const pct = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);
const bump = (m, k, by = 1) => m.set(k, (m.get(k) || 0) + by);
const isHost = (os) => HOST_OS.test(String(os || '')) && !NOT_HOST_OS.test(String(os || ''));

/** Map(name -> n) -> [{ name, n }] biggest first; with `limit`, the rest is folded into "Everything else". */
function ranked(map, limit) {
  const list = [...map].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n || String(a.name).localeCompare(String(b.name)));
  if (!limit || list.length <= limit) return list;
  return [...list.slice(0, limit), { name: 'Everything else', n: list.slice(limit).reduce((s, x) => s + x.n, 0) }];
}
const asLocations = (map) => ranked(map).map((r) => ({ location: r.name, count: r.n }));

/**
 * The weighted score: patching 40, agents 40, discovery 20. A part that has no data (no records, no check, no discovery server) is left out and the weights of the
 * others are scaled up, so a missing part never counts as 0 %. Returns { score: number|null, parts: [{ key, percent, weight, share }] }: `weight` is the nominal weight,
 * `share` the percentage of the score the part really has once the missing parts are left out (what the page prints).
 */
function healthScore({ patching, agents, discovery }) {
  const present = Object.entries({ patching, agents, discovery }).filter(([, p]) => p !== null && p !== undefined);
  const w = present.reduce((s, [key]) => s + HEALTH_WEIGHTS[key], 0);
  const parts = present.map(([key, percent]) => ({ key, percent, weight: HEALTH_WEIGHTS[key], share: w ? Math.round((HEALTH_WEIGHTS[key] / w) * 100) : 0 }));
  return { score: w ? Math.round(parts.reduce((s, p) => s + p.percent * p.weight, 0) / w) : null, parts };
}

/** Whether the patching target is met: from the exact share, as the Weekly Report does (the rounded percentage on the page could read 90 for 89.99). null with nothing in scope. */
function meetsTarget(patched, scope, target) {
  return scope > 0 ? (patched / scope) * 100 >= target : null;
}

/**
 * Fold the grouped rows (one per page / status / OS / location / department / patching type, with their counts) into every figure of the Inventory view.
 * `rows` carry: page_id, status, os, location, department, patching, n, patched, n_checked, n_installed, m_checked, m_installed, both.
 * `pages` = Map(page_id -> { slug, title }). `access` = { nessus, me }: which agent's checks the user may see (both by default). A closed agent adds nothing to any figure;
 * with one agent open "both" is that agent's installs. Pure: no database.
 */
function fold(rows, pages, days, access = {}) {
  const canN = access.nessus !== false; const canM = access.me !== false;
  const T = { total: 0, hosts: 0, scope: 0, patched: 0, active: 0, windows: 0, linux: 0 };
  const A = { applicable: 0, both: 0, n: { installed: 0, checked: 0 }, m: { installed: 0, checked: 0 } };
  const by = { status: new Map(), os: new Map(), location: new Map(), department: new Map(), patching: new Map(), page: new Map() };
  const loc = { servers: new Map(), hosts: new Map(), all: new Map() };
  const agentLoc = new Map();
  for (const r of rows) {
    const p = pages.get(r.page_id); if (!p) continue;
    const n = num(r.n);
    T.total += n;
    bump(by.status, r.status, n); bump(by.os, r.os, n); bump(by.location, r.location, n); bump(by.department, r.department, n); bump(by.patching, r.patching, n); bump(by.page, p.slug, n);
    const host = isHost(r.os);
    if (host) T.hosts += n;
    bump(host ? loc.hosts : loc.servers, r.location, n); bump(loc.all, r.location, n);
    if (r.status === 'Active') T.active += n;
    if (host) { /* counted as a hypervisor host above */ } else if (WINDOWS_OS.test(r.os)) T.windows += n; else if (LINUX_OS.test(r.os)) T.linux += n;
    if (EXCLUDED_STATUSES.includes(r.status)) continue;
    T.scope += n; T.patched += num(r.patched);
    if (!agentOs(r.os === NOT_SET ? '' : r.os, p.slug, p.title)) continue;
    A.applicable += n; A.both += canN && canM ? num(r.both) : canN ? num(r.n_installed) : canM ? num(r.m_installed) : 0;
    const nI = canN ? num(r.n_installed) : 0; const nC = canN ? num(r.n_checked) : 0; const mI = canM ? num(r.m_installed) : 0; const mC = canM ? num(r.m_checked) : 0;
    A.n.installed += nI; A.n.checked += nC; A.m.installed += mI; A.m.checked += mC;
    const l = agentLoc.get(r.location) || { location: r.location, total: 0, nInstalled: 0, mInstalled: 0, nChecked: 0, mChecked: 0 };
    l.total += n; l.nInstalled += nI; l.mInstalled += mI; l.nChecked += nC; l.mChecked += mC;
    agentLoc.set(r.location, l);
  }
  const anyChecked = A.n.checked + A.m.checked > 0;
  const agentLocations = [...agentLoc.values()].sort((a, b) => b.total - a.total || a.location.localeCompare(b.location)).map((l) => ({
    location: l.location, total: l.total,
    me: canM ? { installed: l.mInstalled, checked: l.mChecked, pct: pct(l.mInstalled, l.total) ?? 0 } : null,
    nessus: canN ? { installed: l.nInstalled, checked: l.nChecked, pct: pct(l.nInstalled, l.total) ?? 0 } : null,
  }));
  return { T, A, by, loc, agentLocations, anyChecked, days, access: { nessus: canN, me: canM } };
}

// ------------------------------------------------------------------------------------------------ the Inventory view
const GROUPED_SQL = `
  SELECT r.page_id,
         COALESCE(NULLIF(btrim(r.server_status), ''), '${NOT_SET}') AS status, COALESCE(NULLIF(btrim(r.os_type), ''), '${NOT_SET}') AS os,
         COALESCE(NULLIF(btrim(r.location), ''), '${NOT_SET}') AS location, COALESCE(NULLIF(btrim(r.department), ''), '${NOT_SET}') AS department,
         COALESCE(NULLIF(btrim(r.patching_type), ''), '${NOT_SET}') AS patching,
         COUNT(*)::int AS n,
         COUNT(*) FILTER (WHERE r.last_patched_at >= current_date - $2::int)::int AS patched,
         COUNT(n.id)::int AS n_checked, COUNT(*) FILTER (WHERE n.installed AND n.check_error IS NULL)::int AS n_installed,
         COUNT(m.id)::int AS m_checked, COUNT(*) FILTER (WHERE m.installed AND m.check_error IS NULL)::int AS m_installed,
         COUNT(*) FILTER (WHERE n.installed AND n.check_error IS NULL AND m.installed AND m.check_error IS NULL)::int AS both
  FROM inventory_records r
  JOIN inventory_pages p ON p.id = r.page_id AND p.kind = 'records'
  LEFT JOIN nessus_status n ON n.source = p.slug AND n.asset_id = r.id
  LEFT JOIN me_agent_status m ON m.source = p.slug AND m.asset_id = r.id
  WHERE r.page_id = ANY($1::int[]) AND r.is_deleted = FALSE AND r.is_decommissioned = FALSE
  GROUP BY 1, 2, 3, 4, 5, 6`;

/** Discovery servers that are switched on and whose last discovery failed, for the platforms this user may open. */
async function discoveryHealth(user) {
  const platforms = [['vmware', 'VMware', 'vmware_servers'], ['proxmox', 'Proxmox', 'proxmox_servers'], ['hyperv', 'Hyper-V', 'hyperv_servers']].filter(([k]) => user.pages.has(k));
  let enabled = 0; let healthy = 0; const alerts = [];
  for (const [key, label, table] of platforms) {
    const { rows } = await db.query(`SELECT name, host, last_error, last_discovery_at FROM ${table} WHERE enabled ORDER BY lower(name)`);
    for (const s of rows) {
      enabled += 1;
      if (!s.last_error) { healthy += 1; continue; }
      if (alerts.length < ALERT_LIMIT) alerts.push({ platform: key, label, server: s.name, host: s.host, error: String(s.last_error).slice(0, 300), auth: isAuthError(s.last_error), at: s.last_discovery_at });
    }
  }
  return { enabled, healthy, percent: pct(healthy, enabled), alerts, platforms: platforms.map(([k]) => k) };
}

async function inventory(user) {
  const cfg = await getSetting('compliance', {});
  const days = clampInt(cfg.patch_threshold_days, 1, 365, 30);
  const target = clampInt(cfg.patch_target_percent, 1, 100, 90);
  const pageRows = (await db.query("SELECT id, slug, title FROM inventory_pages WHERE kind = 'records' ORDER BY sort_order, id")).rows.filter((p) => user.pages.has(pageKey(p.slug)));
  const pages = new Map(pageRows.map((p) => [p.id, p]));
  const ids = pageRows.map((p) => p.id);
  const grouped = ids.length ? (await db.query(GROUPED_SQL, [ids, days])).rows : [];
  const decomRows = ids.length ? (await db.query('SELECT page_id, COUNT(*)::int AS n FROM inventory_records WHERE page_id = ANY($1::int[]) AND is_deleted = FALSE AND is_decommissioned GROUP BY 1', [ids])).rows : [];
  const decom = new Map(decomRows.map((r) => [r.page_id, r.n]));
  const recent = ids.length ? (await db.query(
    `SELECT r.id, p.slug AS page, p.title AS page_title, COALESCE(NULLIF(btrim(r.vm_name), ''), NULLIF(btrim(r.hostname), '')) AS name, r.ip_address, r.os_type, r.server_status, r.location, r.created_at
     FROM inventory_records r JOIN inventory_pages p ON p.id = r.page_id
     WHERE r.page_id = ANY($1::int[]) AND r.is_deleted = FALSE AND r.is_decommissioned = FALSE ORDER BY r.created_at DESC, r.id DESC LIMIT 8`, [ids])).rows : [];

  // The agent checks are shown on the Nessus status and Software status pages: a user who may not open one of them gets no figure of that agent (see the header).
  const access = { nessus: user.pages.has('nessus-status'), me: user.pages.has('software-status') };
  const anyAgent = access.nessus || access.me;
  const f = fold(grouped, pages, days, access);
  const { T, A, by, loc } = f;
  const health = await discoveryHealth(user);
  const patchingPct = pct(T.patched, T.scope);
  const agentsPct = anyAgent && f.anyChecked ? pct(A.both, A.applicable) : null;
  const score = healthScore({ patching: patchingPct, agents: agentsPct, discovery: health.percent });
  const decommissioned = [...decom.values()].reduce((s, x) => s + x, 0);
  const slugTitle = new Map(pageRows.map((p) => [p.slug, p.title]));
  const idBySlug = new Map(pageRows.map((p) => [p.slug, p.id]));

  const recentActivity = user.pages.has('admin-audit')
    ? (await db.query('SELECT id, user_email, action, entity, entity_id, created_at FROM audit_logs ORDER BY id DESC LIMIT 8')).rows : null;

  return {
    generated_at: new Date().toISOString(),
    scope: { patch_days: days, patch_target: target, excluded_statuses: EXCLUDED_STATUSES },
    headline: {
      total: T.total, decommissioned, pages: pageRows.length,
      patching: { patched: T.patched, scope: T.scope, percent: patchingPct, meets_target: meetsTarget(T.patched, T.scope, target) },
      // null when the user may open neither agent page; `sources` says which agent the figures are for, and the closed agent's own block is null
      agents: !anyAgent ? null : {
        applicable: A.applicable, both: A.both, missing: Math.max(0, A.applicable - A.both), percent: agentsPct, checked: f.anyChecked, sources: { nessus: access.nessus, me: access.me },
        nessus: access.nessus ? { installed: A.n.installed, checked: A.n.checked, percent: pct(A.n.installed, A.applicable) } : null,
        me: access.me ? { installed: A.m.installed, checked: A.m.checked, percent: pct(A.m.installed, A.applicable) } : null,
      },
      discovery: { enabled: health.enabled, healthy: health.healthy, percent: health.percent },
      health: score,
    },
    locations: { servers: asLocations(loc.servers), hosts: asLocations(loc.hosts), all: asLocations(loc.all) },
    agent_locations: anyAgent ? f.agentLocations : [],
    assets: {
      total: T.total, hosts: T.hosts, servers: T.total - T.hosts, active: T.active, not_active: T.total - T.active, decommissioned,
      windows: T.windows, linux: T.linux, other_os: Math.max(0, T.total - T.hosts - T.windows - T.linux),
      patched: T.patched, not_patched: Math.max(0, T.scope - T.patched), scope: T.scope,
      nessus_installed: access.nessus ? A.n.installed : null, me_installed: access.me ? A.m.installed : null,
      by_status: ranked(by.status), by_os: ranked(by.os, SLICES), by_location: ranked(by.location, 12), by_department: ranked(by.department, SLICES), by_patching: ranked(by.patching),
      by_page: ranked(by.page).map((r) => ({ slug: r.name, title: slugTitle.get(r.name) || r.name, n: r.n, decommissioned: decom.get(idBySlug.get(r.name)) || 0 })),
      recent,
    },
    alerts: health.alerts, discovery_platforms: health.platforms,
    recent_activity: recentActivity,
  };
}

// ------------------------------------------------------------------------------------------------ the Infrastructure view
// Per platform: how many VMs are on / off / paused, the hosts, the operating systems. Templates (Proxmox) are not VMs and are left out, the same as on the VM lists.
const PLATFORMS = {
  vmware: {
    label: 'VMware', server: 'vmware_servers', vms: 'vmware_vms', hostSql: "COALESCE(NULLIF(v.host_name, ''), 'Unknown')", osSql: "COALESCE(NULLIF(v.guest_os, ''), 'Unknown')",
    on: "v.power_state = 'POWERED_ON'", off: "v.power_state = 'POWERED_OFF'", saved: 'FALSE', where: 'TRUE', ipSql: 'v.ip_address', hostLabel: 'vCenter / ESXi',
  },
  proxmox: {
    label: 'Proxmox', server: 'proxmox_servers', vms: 'proxmox_vms', hostSql: `COALESCE(NULLIF(${proxmoxHostSql('v.remote', 'v.node')}, ''), 'Unknown')`, osSql: `COALESCE(${proxmoxOsSql('v.os_type', 'v.guest_os')}, 'Unknown')`,
    on: "v.status = 'running'", off: "v.status = 'stopped'", saved: 'FALSE', where: 'NOT v.is_template', ipSql: 'v.ip_address', hostLabel: 'Node',
    extra: ", COUNT(*) FILTER (WHERE v.type = 'qemu')::int AS qemu, COUNT(*) FILTER (WHERE v.type = 'lxc')::int AS lxc",
  },
  hyperv: {
    label: 'Hyper-V', server: 'hyperv_servers', vms: 'hyperv_vms', hostSql: "COALESCE(NULLIF(s.name, ''), s.host)", osSql: "COALESCE(NULLIF(v.guest_os, ''), 'Unknown')",
    on: "v.state = 'Running'", off: "v.state = 'Off'", saved: "v.state = 'Saved'", where: 'TRUE', ipSql: 'v.ip_address', hostLabel: 'Host',
  },
};

/** on / off / saved / paused (every other state) so the four always add up to the total. */
function states(row) {
  const total = num(row.total); const on = num(row.on); const off = num(row.off); const saved = num(row.saved);
  return { total, on, off, saved, paused: Math.max(0, total - on - off - saved) };
}

async function platform(key) {
  const P = PLATFORMS[key];
  const from = `FROM ${P.vms} v JOIN ${P.server} s ON s.id = v.server_id WHERE ${P.where}`;
  const sums = `COUNT(*)::int AS total, COUNT(*) FILTER (WHERE ${P.on})::int AS "on", COUNT(*) FILTER (WHERE ${P.off})::int AS off, COUNT(*) FILTER (WHERE ${P.saved})::int AS saved${P.extra || ''}`;
  const [{ rows: [totals] }, { rows: hosts }, { rows: os }, { rows: [srv] }, { rows: fresh }] = await Promise.all([
    db.query(`SELECT ${sums} ${from}`),
    db.query(`SELECT ${P.hostSql} AS name, ${sums} ${from} GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 200`),
    db.query(`SELECT ${P.osSql} AS name, COUNT(*)::int AS n ${from} GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT ${OS_LIMIT}`),
    db.query(`SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE enabled)::int AS enabled, COUNT(*) FILTER (WHERE enabled AND last_error IS NOT NULL)::int AS with_errors, MAX(last_discovery_at) AS last_discovery_at FROM ${P.server}`),
    // A VM is new when it first appeared more than an hour after the first VM of its server did: the first discovery of a server lists everything, and that is not "new".
    // The first appearance of each server is worked out once (a join), not once per VM: a server added this week has all its VMs among the candidates.
    db.query(`SELECT v.id, v.name, ${P.ipSql} AS ip, ${P.osSql} AS os, ${P.hostSql} AS host, s.name AS server, v.first_seen
              FROM ${P.vms} v JOIN ${P.server} s ON s.id = v.server_id
              JOIN (SELECT server_id, MIN(first_seen) AS first_at FROM ${P.vms} GROUP BY server_id) f ON f.server_id = v.server_id
              WHERE ${P.where} AND v.first_seen >= now() - interval '${NEW_VM_DAYS} days' AND v.first_seen > f.first_at + interval '1 hour'
              ORDER BY v.first_seen DESC, v.id DESC LIMIT ${NEW_VM_LIMIT}`),
  ]);
  // The OS list is the largest OS_LIMIT names; the VMs of the others are counted in by_os_other so the list and the total always add up.
  const osListed = os.reduce((s, r) => s + num(r.n), 0);
  const out = { platform: key, label: P.label, host_label: P.hostLabel, ...states(totals), servers: srv,
    by_host: hosts.map((h) => ({ name: h.name, ...states(h), ...(P.extra ? { qemu: num(h.qemu), lxc: num(h.lxc) } : {}) })),
    by_os: os, by_os_other: Math.max(0, num(totals.total) - osListed), new_vms: fresh.map((v) => ({ platform: key, label: P.label, ...v })) };
  if (P.extra) { out.qemu = num(totals.qemu); out.lxc = num(totals.lxc); }
  return out;
}

async function infrastructure(user) {
  const keys = Object.keys(PLATFORMS).filter((k) => user.pages.has(k));
  const list = await Promise.all(keys.map(platform));
  const platforms = Object.fromEntries(list.map((p) => [p.platform, { ...p, new_vms: undefined }]));
  const newVms = list.flatMap((p) => p.new_vms).sort((a, b) => new Date(b.first_seen) - new Date(a.first_seen)).slice(0, NEW_VM_LIMIT);
  return { generated_at: new Date().toISOString(), new_vm_days: NEW_VM_DAYS, platforms, new_vms: newVms };
}

module.exports = { inventory, infrastructure, fold, healthScore, meetsTarget, isAuthError, ranked, states, isHost, pct, EXCLUDED_STATUSES, HEALTH_WEIGHTS, PLATFORMS, OS_LIMIT };
