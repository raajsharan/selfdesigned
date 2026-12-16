// The RAW figures of the Weekly Status Report: what the database holds, counted per inventory page and per migration project. The same for every user (nothing here looks at who
// asks), which is what makes a snapshot safe to keep: view.js computes what a given user sees from these figures at read time. The shape is described at the top of view.js.
//
// Definitions (the exact ones are also shown under each section, see view.js):
//   in scope        not deleted, not decommissioned, status not "NA" / "Not in Scope"          (the weekly Report tab leaves out the same two statuses)
//   active          in scope and status "Active"
//   applicable      in scope and an agent can be installed (utils/agentOs.js: Windows and Linux servers; not ESXi / Proxmox VE hosts, not appliances)
//   nessus installed   applicable with nessus_status.installed and no check_error
//   ME state        exactly the states of /software-status: Endpoint Central (MAC, then name, then IP) when it is configured and answers within 15 seconds, else our own me_agent_status
//   no password info   in scope, on a page with a password-type field, none of the page's password fields has a saved (encrypted) value in inventory_records.secrets;
//                      a record for which every password field is hidden by its showIf (the field does not apply) is not counted
//   missing host    Active and in scope, on a page with a Host / Hosted On / ESXi Host field (the field of the discovery "Add to inventory" dialog), that field empty and shown for the record (showIf)
//   name conflict   in scope, matched by VMware / Proxmox discovery (reconcileService.matchVm: MAC, IP, name) and the guest's OS host name (guest_hostname) is neither the record's name nor its OS hostname
const db = require('../../config/db');
const { agentOs } = require('../../utils/agentOs');
const { agentIndex, meState, isManaged } = require('./agents');
const { EXCLUDED_STATUSES } = require('./constants');

const EC_TIMEOUT_MS = 15000;
const UNSPECIFIED = 'Unspecified';
const clean = (v) => { const s = String(v === null || v === undefined ? '' : v).trim(); return s || UNSPECIFIED; };
const plainMap = (m) => Object.fromEntries(m);
const plainNested = (m) => Object.fromEntries([...m].map(([k, v]) => [k, Object.fromEntries(v)]));
const bump = (m, k, by = 1) => m.set(k, (m.get(k) || 0) + by);

// ------------------------------------------------------------------------------------------------ ManageEngine agent state
/** The computers of Endpoint Central, or null when it is not configured, does not answer within the time limit, or fails. Never throws. */
async function loadEndpointCentralAgents({ timeoutMs = EC_TIMEOUT_MS } = {}) {
  let timer = null;
  try {
    const ec = require('../endpointCentralService');
    const cfg = await ec.getConfig();
    if (!(cfg.base_url && (cfg.has_api_key || cfg.session_active))) return null;
    const list = ec.listComputers();
    list.catch(() => {});   // if the time limit wins, the late answer (or failure) is not an unhandled rejection
    const agents = await Promise.race([list, new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('Endpoint Central did not answer in time')), timeoutMs); })]);
    return Array.isArray(agents) ? agents : null;
  } catch (e) {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ------------------------------------------------------------------------------------------------ name conflicts (discovery)
/**
 * slug -> number of in-scope records whose OS host name, as discovery reports it, is neither the record's name nor its OS hostname. Same set of discovered VMs and the same matching
 * as the Reconcile page (VMware and Proxmox, MAC then IP then name). A VM without an OS host name (no guest tools) and the default "localhost" say nothing, so they never conflict.
 */
async function collectNameConflicts() {
  const recon = require('../reconcileService');
  const idx = await recon.loadInventoryIndex();
  const vms = [
    ...(await db.query("SELECT name, guest_hostname AS hostname, ip_address AS ip, mac_addresses AS macs FROM vmware_vms WHERE COALESCE(btrim(guest_hostname), '') <> ''")).rows,
    ...(await db.query("SELECT name, guest_hostname AS hostname, ip_address AS ip, mac_addresses AS macs FROM proxmox_vms WHERE NOT is_template AND COALESCE(btrim(guest_hostname), '') <> ''")).rows,
  ];
  const conflicting = new Map();   // "slug:id" -> the record
  for (const vm of vms) {
    const hit = recon.matchVm(vm, idx);
    if (!hit) continue;
    const guest = recon.nameKeys([vm.hostname]);
    const own = recon.nameKeys([hit.asset.vm_name, hit.asset.hostname]);
    if (!(guest.full.length || guest.bare.length) || !(own.full.length || own.bare.length)) continue;
    const same = guest.full.some((k) => own.full.includes(k) || own.bare.includes(k)) || guest.bare.some((k) => own.full.includes(k));
    if (!same) conflicting.set(`${hit.asset.source}:${hit.asset.id}`, hit.asset);
  }
  const counts = new Map();
  if (!conflicting.size) return counts;
  const ids = [...conflicting.values()].map((a) => String(a.id));
  const status = new Map((await db.query('SELECT id::text AS id, server_status FROM inventory_records WHERE id = ANY($1::bigint[])', [ids])).rows.map((r) => [r.id, r.server_status]));
  for (const a of conflicting.values()) {
    if (EXCLUDED_STATUSES.includes(status.get(String(a.id)) || '')) continue;   // out of scope
    bump(counts, a.source);
  }
  return counts;
}

// ------------------------------------------------------------------------------------------------ migration
/** The figures of every active migration project, from migrationService (overview() and the host stages). */
async function collectMigration() {
  const migration = require('../migrationService');
  const projects = [];
  for (const { id } of (await db.query('SELECT id FROM migration_projects WHERE is_active ORDER BY id')).rows) {
    const ov = await migration.overview(id);
    const pending = (await db.query("SELECT COUNT(*)::int AS n FROM migration_hosts WHERE project_id = $1 AND vms_vacate_status <> 'Completed'", [id])).rows[0].n;
    const counts = new Map(ov.by_source.map((s) => [s.tab_key, s]));
    const tabs = (Array.isArray(ov.project.tabs) ? ov.project.tabs : []).filter((t) => t && t.enabled !== false && t.type !== 'hosts');
    const known = new Set(tabs.map((t) => t.key));
    const sources = [...tabs.map((t) => ({ key: t.key, label: t.label || t.key, type: t.type || 'custom' })),
      ...ov.by_source.filter((s) => !known.has(s.tab_key)).map((s) => ({ key: s.tab_key, label: s.tab_key, type: 'custom' }))];
    projects.push({
      id: ov.project.id, name: ov.project.name,
      vms: { total: ov.vms.total, migrated: ov.vms.migrated },
      hosts: { total: ov.hosts.total, fully_migrated: ov.hosts.migrated, pending_vacate: pending },
      by_source: sources.map((s) => { const c = counts.get(s.key) || {}; return { ...s, total: c.total || 0, migrated: c.migrated || 0, in_progress: c.in_progress || 0, blocked: c.blocked || 0 }; }),
    });
  }
  return { projects };
}

// ------------------------------------------------------------------------------------------------ conditionally shown fields
/**
 * SQL that is true for a record (alias r) the field `f` is shown for: the same rule as recordController.isVisible (the field's showIf looks at another field's saved value).
 * Adds its own parameters to `params`; a field without showIf is always shown.
 */
function visibleSql(f, params) {
  if (!f.showIf || typeof f.showIf.key !== 'string') return 'TRUE';
  params.push(f.showIf.key); const k = `$${params.length}::text`;
  const want = f.showIf.value;
  if (want === true) return `(r.data -> ${k}) = 'true'::jsonb`;
  if (want === false) return `COALESCE(r.data -> ${k}, 'null'::jsonb) IN ('null'::jsonb, 'false'::jsonb, '0'::jsonb, '""'::jsonb)`;   // "!value" in isVisible: unset, false, 0, empty
  params.push(String(want)); return `COALESCE(r.data ->> ${k}, '') = $${params.length}::text`;
}

// ------------------------------------------------------------------------------------------------ the raw figures
/**
 * collect({ loadAgents, now }) -> the raw figures (see the top of view.js). `loadAgents` returns the Endpoint Central computers or null (tests pass their own).
 */
async function collect({ loadAgents = loadEndpointCentralAgents, now = new Date() } = {}) {
  const { CATALOG, targetField } = require('../addFieldsService');
  const hostDef = CATALOG.find((d) => d.key === 'host_name');
  const pages = (await db.query("SELECT id, slug, title, config->'fields' AS fields FROM inventory_pages WHERE kind = 'records' ORDER BY sort_order, id")).rows;
  const agents = await loadAgents();
  const ecUsable = agents !== null && agents !== undefined;
  const ec = agentIndex(ecUsable ? agents : []);

  const acc = new Map(pages.map((p) => [p.id, {
    slug: p.slug, title: p.title, scope_total: 0, active: 0, decommissioned: 0, by_location: new Map(),
    nessus: { applicable: 0, installed: 0, not_applicable: 0, powered_off: 0 },
    patching: { applicable: 0, managed: 0, waiting: 0, by_location: new Map(), by_department: new Map(), by_type: new Map() },
    follow_ups: { password: null, host: null, name_conflicts: 0 },
  }]));

  // every record in scope, with the state of its agents; counted in one pass
  const { rows } = await db.query(
    `SELECT r.page_id, r.server_status, r.os_type, r.location, r.department, r.patching_type, r.mac_address, r.hostname, r.vm_name, r.ip_address,
            n.installed AS n_installed, n.check_error AS n_error,
            m.installed AS m_installed, m.check_error AS m_error, m.last_checked_at AS m_checked
     FROM inventory_records r
     JOIN inventory_pages p ON p.id = r.page_id AND p.kind = 'records'
     LEFT JOIN nessus_status n ON n.source = p.slug AND n.asset_id = r.id
     LEFT JOIN me_agent_status m ON m.source = p.slug AND m.asset_id = r.id
     WHERE r.is_deleted = FALSE AND r.is_decommissioned = FALSE AND COALESCE(r.server_status, '') <> ALL($1)`, [EXCLUDED_STATUSES]);
  for (const r of rows) {
    const a = acc.get(r.page_id); if (!a) continue;
    a.scope_total += 1;
    if (r.server_status === 'Active') a.active += 1;
    bump(a.by_location, clean(r.location));
    if (!agentOs(r.os_type, a.slug, a.title)) { a.nessus.not_applicable += 1; continue; }
    a.nessus.applicable += 1;
    if (r.n_installed === true && !r.n_error) a.nessus.installed += 1;
    if (r.server_status === 'Inactive') a.nessus.powered_off += 1;

    const state = meState(ec.find(r), ecUsable, { installed: r.m_installed === true, error: r.m_error, checked: r.m_checked });
    const p = a.patching; const type = clean(r.patching_type);
    p.applicable += 1;
    if (isManaged(state)) p.managed += 1;
    if (state === 'not_checked') p.waiting += 1;
    for (const [map, key] of [[p.by_location, clean(r.location)], [p.by_department, clean(r.department)]]) {
      let row = map.get(key); if (!row) { row = new Map(); map.set(key, row); }
      bump(row, type);
    }
    const t = p.by_type.get(type) || { yes: 0, no: 0 };
    if (isManaged(state)) t.yes += 1; else t.no += 1;
    p.by_type.set(type, t);
  }

  for (const r of (await db.query('SELECT page_id, COUNT(*)::int AS n FROM inventory_records WHERE is_deleted = FALSE AND is_decommissioned = TRUE GROUP BY page_id')).rows) {
    const a = acc.get(r.page_id); if (a) a.decommissioned = r.n;
  }

  // follow-ups: only pages that HAVE the field are counted (the others carry null, so the line is not shown for them), and only the records the field applies to: a field that is
  // shown conditionally (showIf) is hidden, and its value dropped, for a record that does not meet the condition, so such a record is no "missing" value
  const inScope = 'r.page_id = $1 AND r.is_deleted = FALSE AND r.is_decommissioned = FALSE AND COALESCE(r.server_status, \'\') <> ALL($2)';
  for (const pg of pages) {
    const a = acc.get(pg.id); const fields = Array.isArray(pg.fields) ? pg.fields : [];
    const pwFields = fields.filter((f) => f && f.type === 'password' && typeof f.key === 'string');
    if (pwFields.length) {
      const params = [pg.id, EXCLUDED_STATUSES, pwFields.map((f) => f.key)];
      const applies = pwFields.some((f) => !f.showIf) ? 'TRUE' : `(${pwFields.map((f) => visibleSql(f, params)).join(' OR ')})`;   // at least one password field applies to the record
      const { rows: [x] } = await db.query(`SELECT COUNT(*)::int AS n FROM inventory_records r WHERE ${inScope} AND ${applies}
        AND NOT EXISTS (SELECT 1 FROM unnest($3::text[]) k WHERE COALESCE(r.secrets ->> k, '') <> '')`, params);
      a.follow_ups.password = { missing: x.n };
    }
    const hostField = targetField({ config: { fields } }, hostDef);
    if (hostField) {
      const params = [pg.id, EXCLUDED_STATUSES, hostField.key];
      const { rows: [x] } = await db.query(`SELECT COUNT(*)::int AS n FROM inventory_records r WHERE ${inScope} AND r.server_status = 'Active'
        AND COALESCE(btrim(r.data ->> $3::text), '') = '' AND ${visibleSql(hostField, params)}`, params);
      a.follow_ups.host = { missing: x.n };
    }
  }
  const conflicts = await collectNameConflicts();
  for (const a of acc.values()) a.follow_ups.name_conflicts = conflicts.get(a.slug) || 0;

  return {
    version: 1, generated_at: now.toISOString(), me_source: ecUsable ? 'endpoint-central' : 'agent-checks',
    pages: [...acc.values()].map((a) => ({
      slug: a.slug, title: a.title, scope_total: a.scope_total, active: a.active, decommissioned: a.decommissioned, by_location: plainMap(a.by_location),
      follow_ups: a.follow_ups, nessus: a.nessus,
      patching: { applicable: a.patching.applicable, managed: a.patching.managed, waiting: a.patching.waiting, by_location: plainNested(a.patching.by_location),
        by_department: plainNested(a.patching.by_department), by_type: Object.fromEntries([...a.patching.by_type]) },
    })),
    migration: await collectMigration(),
  };
}

module.exports = { collect, collectMigration, collectNameConflicts, loadEndpointCentralAgents };
