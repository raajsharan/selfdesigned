// Report Builder: the list of data sources a report can be built from.
//
//  * BUILTIN          one entry per coded page (discovery, security, migration, lifecycle ...). Written by hand, below.
//  * NOT_REPORTABLE   page keys that are deliberately NOT a source, each with the reason. A unit test (test/report-sources.test.js) fails when a key of
//                     config/pages.js is neither the `access` of a BUILTIN source nor listed here, so a new page cannot be forgotten.
//  * dynamic sources  every records page designed in the Page Designer is a source automatically (`page:<slug>`), read from the database on every call:
//                     see buildPageSource(). Nothing to register for those.
//
// Everything in a source definition is a TRUSTED CONSTANT written in this file (or, for a designed page, built from a validated field key and an integer id):
// the engine puts `from`, `where`, `scope` and each field's `sql` into its queries as they are, and sends every value a user typed as a $n parameter.
// Fields are a WHITELIST: a column that is not listed here can never be selected, filtered, grouped, sorted or exported. Never list a password, token, secret,
// credential, iDRAC or raw JSON column (asset_snapshot, custom, raw, data, secrets): the guard test fails when one is.
//
// A source is { key, label, group, description, access, from, where, scope, fields, defaultColumns, identity }
//   key             unique, ^[a-z][a-z0-9:_-]{1,60}$ (`page:` is reserved for designed pages)
//   access          the page key (config/pages.js) a user must hold to use the source
//   from / where    the FROM clause (with the aliases the field sql uses) and the always-on predicates ('TRUE' when there is none)
//   scope           optional { current, former }: what "current" and "former" rows are for this source (the "Rows to include" switch); no scope = switch ignored
//   fields          [{ key, label, type: text|number|date|datetime|boolean, sql }]; sql is always cast to the type: text, numeric, date, timestamptz, boolean
//   identity        SQL text that is unique per row of the source (stable paging: ORDER BY <sort>, <identity>)
//   pageGate        optional { id, keepOrphans }: the source reads rows of OTHER pages (the one `id` points at); resolve() adds "that page is one the user may open"
const { PAGES, pageKey } = require('../../config/pages');
const { bad, forbidden } = require('../../utils/httpError');

const db = () => require('../../config/db');   // loaded when a query is needed, so this file (and its unit test) can be required without a database

const MAX_SOURCES = 20;
const DYNAMIC_GROUP = 'Inventory pages';
const SOURCE_KEY_RE = /^[a-z][a-z0-9:_-]{1,60}$/;
const FIELD_KEY_RE = /^[a-z_][a-z0-9_]{0,60}$/;
const SLUG_RE = /^[a-z][a-z0-9-]{1,47}$/;
const FIELD_TYPES = ['text', 'number', 'date', 'datetime', 'boolean'];
const SQL_TYPE = { text: 'text', number: 'numeric', date: 'date', datetime: 'timestamptz', boolean: 'boolean' };
const RESERVED_FIELD_KEYS = new Set(['_source']);   // added by the engine to every result
const FORBIDDEN_RE = /password|secret|token_secret|credential|idrac|asset_snapshot/i;
const UNSAFE_SQL_RE = /;|--|\/\*|\*\//;

// ------------------------------------------------------------------------------------------------ field helpers
const field = (type) => (key, label, sql) => ({ key, label, type, sql: `(${sql})::${SQL_TYPE[type]}` });
const text = field('text'); const num = field('number'); const date = field('date'); const dt = field('datetime'); const bool = field('boolean');
const plat = (name) => text('platform', 'Platform', `'${name}'`);

// "Seen in the last discovery run": the rule of the dashboards and the Topology tab (a row not seen for a minute before the server's last discovery is gone).
const missing = (a, s) => `${a}.last_seen < COALESCE(${s}.last_discovery_at, now()) - interval '1 minute'`;
const seen = (a, s) => `NOT (${missing(a, s)})`;
const seenScope = (a, s, extra = '') => ({ current: `(${extra}${seen(a, s)})`, former: `(${missing(a, s)})` });
const pct = (used, total) => `CASE WHEN ${total} > 0 AND ${used} IS NOT NULL THEN LEAST(100, GREATEST(0, ROUND(${used} * 100.0 / ${total}, 1))) END`;
const days = (secs) => `ROUND(${secs} / 86400.0, 1)`;
const ageDays = (col) => `CASE WHEN ${col} IS NULL THEN NULL ELSE GREATEST(0, floor(extract(epoch FROM (now() - ${col})) / 86400)) END`;

// ------------------------------------------------------------------------------------------------ discovery: VMs
const vmFields = (o) => [
  text('name', 'Name', 'v.name'),
  text('hostname', 'Hostname (guest)', 'v.guest_hostname'),
  text('ip', 'IP address', 'v.ip_address'),
  text('ip_from', 'IP from', "CASE WHEN v.ip_source = 'mac_mapping' THEN 'MAC mapping' WHEN COALESCE(v.ip_address, '') <> '' THEN 'Discovery' END"),
  text('mac', 'MAC address(es)', "array_to_string(v.mac_addresses, ', ')"),
  text('os', 'Operating system', o.os),
  text('power_state', 'Power state', o.power),
  text('state_raw', 'State as reported', o.raw),
  num('cpu_count', 'CPU count', 'v.cpu_count'),
  num('memory_mb', 'Memory (MB)', 'v.memory_mb'),
  num('disk_gb', 'Disk (GB)', 'v.disk_gb'),
  text('host', 'Host / node', o.host),
  ...o.extra,
  num('snapshot_count', 'Snapshots', 'v.snapshot_count'),
  dt('first_seen', 'First seen', 'v.first_seen'),
  dt('last_seen', 'Last seen', 'v.last_seen'),
  text('seen_last_run', 'Seen in last discovery', `CASE WHEN ${seen('v', 's')} THEN 'Yes' ELSE 'No' END`),
  text('server', 'Discovery server', 's.name'),
  dt('server_last_discovery', 'Server last discovered', 's.last_discovery_at'),
  plat(o.platform),
];
const VM_DEFAULTS = ['name', 'ip', 'os', 'power_state', 'host', 'server'];

// A VM source keeps the platform's own wording in `state_raw` and one wording for everybody in `power_state`, so VMware, Proxmox and Hyper-V line up in one report.
const vmwareVms = {
  key: 'vmware-vms', label: 'VMware VMs', group: 'Discovery', access: 'vmware',
  description: 'Virtual machines found by VMware Discovery: size, power state, host, cluster, IP and MAC.',
  from: 'vmware_vms v JOIN vmware_servers s ON s.id = v.server_id', where: ['TRUE'], scope: seenScope('v', 's'), identity: '(v.id)::text',
  fields: vmFields({
    os: 'v.guest_os', raw: 'v.power_state', host: 'v.host_name', platform: 'VMware',
    power: "CASE v.power_state WHEN 'POWERED_ON' THEN 'Powered On' WHEN 'POWERED_OFF' THEN 'Powered Off' WHEN 'SUSPENDED' THEN 'Suspended' ELSE v.power_state END",
    extra: [text('cluster', 'Cluster', 'v.cluster'), text('datacenter', 'Datacenter', 'v.datacenter'), text('folder', 'Folder', 'v.folder'), text('tools_status', 'VMware Tools', 'v.tools_status')],
  }),
  defaultColumns: VM_DEFAULTS,
};
const proxmoxVms = {
  key: 'proxmox-vms', label: 'Proxmox VMs', group: 'Discovery', access: 'proxmox',
  description: 'Virtual machines and containers found by Proxmox Discovery (templates included, see "Is template").',
  from: 'proxmox_vms v JOIN proxmox_servers s ON s.id = v.server_id', where: ['TRUE'], scope: seenScope('v', 's', 'NOT v.is_template AND '), identity: '(v.id)::text',
  fields: vmFields({
    os: 'v.os_type', raw: 'v.status', platform: 'Proxmox',
    host: "CASE WHEN v.remote <> '' THEN v.remote || ' / ' || COALESCE(v.node, '') ELSE v.node END",
    power: "CASE v.status WHEN 'running' THEN 'Powered On' WHEN 'stopped' THEN 'Powered Off' WHEN 'paused' THEN 'Suspended' ELSE v.status END",
    extra: [text('remote', 'Remote (Datacenter Manager)', "NULLIF(v.remote, '')"), num('vmid', 'VM ID', 'v.vmid'),
      text('vm_type', 'Guest type', "CASE v.type WHEN 'qemu' THEN 'QEMU (VM)' WHEN 'lxc' THEN 'LXC (container)' ELSE v.type END"), text('tags', 'Tags', 'v.tags'),
      bool('is_template', 'Is template', 'v.is_template')],
  }),
  defaultColumns: VM_DEFAULTS,
};
const hypervVms = {
  key: 'hyperv-vms', label: 'Hyper-V VMs', group: 'Discovery', access: 'hyperv',
  description: 'Virtual machines found by Windows Hypervisor (Hyper-V) Discovery.',
  from: 'hyperv_vms v JOIN hyperv_servers s ON s.id = v.server_id LEFT JOIN hyperv_host_info hi ON hi.server_id = s.id', where: ['TRUE'], scope: seenScope('v', 's'), identity: '(v.id)::text',
  fields: vmFields({
    os: 'v.guest_os', raw: 'v.state', host: 'COALESCE(hi.host_name, s.name)', platform: 'Hyper-V',
    power: "CASE v.state WHEN 'Running' THEN 'Powered On' WHEN 'Off' THEN 'Powered Off' WHEN 'Paused' THEN 'Suspended' ELSE v.state END",
    extra: [num('generation', 'Generation', 'v.generation')],
  }),
  defaultColumns: VM_DEFAULTS,
};

// ------------------------------------------------------------------------------------------------ discovery: hosts
const HOST_DEFAULTS = ['name', 'model', 'vm_count', 'cpu_used_pct', 'mem_used_pct', 'uptime_days', 'server'];
const vmwareHosts = {
  key: 'vmware-hosts', label: 'VMware hosts (ESXi)', group: 'Discovery', access: 'vmware',
  description: 'ESXi hosts found by VMware Discovery: model, CPU and memory capacity and use, VM count, uptime.',
  // The VM count is one grouped join, not a sub-select per host: with a few thousand hosts and tens of thousands of VMs the per-host form takes minutes (checked: 3000 hosts x 90 000 VMs
  // timed out at 30 s, this form takes 30 ms). The planner drops the join when no report uses vm_count.
  from: 'vmware_hosts h JOIN vmware_servers s ON s.id = h.server_id LEFT JOIN vmware_host_stats st ON st.server_id = h.server_id AND st.moid = h.moid '
    + `LEFT JOIN (SELECT v.server_id AS sid, v.host_name AS hn, COUNT(*) AS c FROM vmware_vms v JOIN vmware_servers sv ON sv.id = v.server_id WHERE ${seen('v', 'sv')} GROUP BY v.server_id, v.host_name) vc ON vc.sid = h.server_id AND vc.hn = h.name`,
  where: ['TRUE'], scope: seenScope('h', 's'), identity: '(h.id)::text',
  fields: [
    text('name', 'Name', 'h.name'), text('ip', 'IP address(es)', "array_to_string(st.ips, ', ')"), text('cluster', 'Cluster', 'h.cluster'), text('datacenter', 'Datacenter', 'h.datacenter'),
    text('host_state', 'Connection state', 'h.state'), text('vendor', 'Vendor', 'st.vendor'), text('model', 'Model', 'st.model'),
    num('cpu_mhz_total', 'CPU capacity (MHz)', 'st.cpu_mhz_total'), num('cpu_mhz_used', 'CPU used (MHz)', 'st.cpu_mhz_used'), num('cpu_used_pct', 'CPU used (%)', pct('st.cpu_mhz_used', 'st.cpu_mhz_total')),
    num('mem_mb_total', 'Memory capacity (MB)', 'st.mem_mb_total'), num('mem_mb_used', 'Memory used (MB)', 'st.mem_mb_used'), num('mem_used_pct', 'Memory used (%)', pct('st.mem_mb_used', 'st.mem_mb_total')),
    num('uptime_days', 'Uptime (days)', days('st.uptime_s')),
    num('vm_count', 'VMs (seen in last discovery)', 'COALESCE(vc.c, 0)'),
    dt('last_seen', 'Last seen', 'h.last_seen'), dt('stats_collected_at', 'Capacity read at', 'st.collected_at'),
    text('seen_last_run', 'Seen in last discovery', `CASE WHEN ${seen('h', 's')} THEN 'Yes' ELSE 'No' END`),
    text('server', 'Discovery server', 's.name'), plat('VMware'),
  ],
  defaultColumns: HOST_DEFAULTS,
};
const proxmoxNodes = {
  key: 'proxmox-nodes', label: 'Proxmox nodes', group: 'Discovery', access: 'proxmox',
  description: 'Proxmox nodes read by Proxmox Discovery: IP address, CPU model, capacity and use, VM count, uptime.',
  from: 'proxmox_nodes n JOIN proxmox_servers s ON s.id = n.server_id '   // (the VM count is a grouped join: see vmware-hosts)
    + `LEFT JOIN (SELECT v.server_id AS sid, v.remote AS rm, v.node AS nd, COUNT(*) AS c FROM proxmox_vms v JOIN proxmox_servers sv ON sv.id = v.server_id WHERE NOT v.is_template AND ${seen('v', 'sv')} GROUP BY v.server_id, v.remote, v.node) vc ON vc.sid = n.server_id AND vc.rm = n.remote AND vc.nd = n.node`,
  where: ['TRUE'], identity: "(n.server_id::text || ':' || n.remote || ':' || n.node)",
  fields: [
    text('name', 'Name', "CASE WHEN n.remote <> '' THEN n.remote || ' / ' || n.node ELSE n.node END"), text('remote', 'Remote (Datacenter Manager)', "NULLIF(n.remote, '')"),
    text('ip', 'IP address', 'n.ip_address'), text('node_ip_from', 'Node IP source', 'n.ip_from'),   // read from the node at discovery (best effort): empty when it could not be read. Not `ip_from`: that key means "MAC mapping / Discovery" in the VM sources, and a report on both would merge the two
    text('host_state', 'Node state', 'n.status'), text('model', 'Model (CPU model)', 'n.cpu_model'),
    num('cpu_cores', 'CPU cores', 'n.cpu_cores'), num('cpu_used_pct', 'CPU used (%)', pct('n.cpu_used', 'n.cpu_cores')),
    num('mem_mb_total', 'Memory capacity (MB)', 'n.mem_mb_total'), num('mem_mb_used', 'Memory used (MB)', 'n.mem_mb_used'), num('mem_used_pct', 'Memory used (%)', pct('n.mem_mb_used', 'n.mem_mb_total')),
    num('uptime_days', 'Uptime (days)', days('n.uptime_s')),
    num('vm_count', 'VMs (seen in last discovery)', 'COALESCE(vc.c, 0)'),
    dt('stats_collected_at', 'Read at', 'n.collected_at'), text('server', 'Discovery server', 's.name'), plat('Proxmox'),
  ],
  defaultColumns: HOST_DEFAULTS,
};
const hypervHosts = {
  key: 'hyperv-hosts', label: 'Hyper-V hosts', group: 'Discovery', access: 'hyperv',
  description: 'Hyper-V hosts (one per Hyper-V discovery server): model, CPU, memory and disk use, VM count, uptime.',
  from: 'hyperv_servers s LEFT JOIN hyperv_host_info i ON i.server_id = s.id', where: ['TRUE'], identity: '(s.id)::text',
  fields: [
    text('name', 'Name', 'COALESCE(i.host_name, s.name)'), text('vendor', 'Vendor', 'i.manufacturer'), text('model', 'Model', 'i.model'),
    num('cpu_used_pct', 'CPU used (%)', 'i.cpu_pct'),
    num('mem_mb_total', 'Memory capacity (MB)', 'i.mem_mb_total'), num('mem_mb_used', 'Memory used (MB)', 'i.mem_mb_used'), num('mem_used_pct', 'Memory used (%)', pct('i.mem_mb_used', 'i.mem_mb_total')),
    num('disk_gb_total', 'Disk capacity (GB)', 'i.disk_gb_total'), num('disk_gb_used', 'Disk used (GB)', 'i.disk_gb_used'), num('disk_used_pct', 'Disk used (%)', pct('i.disk_gb_used', 'i.disk_gb_total')),
    num('uptime_days', 'Uptime (days)', days('i.uptime_s')),
    num('vm_count', 'VMs (seen in last discovery)', `SELECT COUNT(*) FROM hyperv_vms v WHERE v.server_id = s.id AND ${seen('v', 's')}`),
    text('reached_via', 'Reached via', 's.last_via'), bool('enabled', 'Discovery enabled', 's.enabled'),
    dt('server_last_discovery', 'Server last discovered', 's.last_discovery_at'), dt('stats_collected_at', 'Read at', 'i.collected_at'),
    text('server', 'Discovery server', 's.name'), plat('Hyper-V'),
  ],
  defaultColumns: HOST_DEFAULTS,
};

// ------------------------------------------------------------------------------------------------ discovery: snapshots
const snapFields = (o) => [
  text('vm_name', 'VM name', 'v.name'), text('ip', 'VM IP address', 'v.ip_address'), text('host', 'Host / node', o.host),
  text('snapshot', 'Snapshot', 'sn.name'), text('description', 'Description', 'sn.description'),
  dt('created_at', 'Created', 'sn.created_at'), num('age_days', 'Age (days)', ageDays('sn.created_at')),
  ...o.extra,
  text('server', 'Discovery server', 's.name'), plat(o.platform),
];
const SNAP_DEFAULTS = ['vm_name', 'snapshot', 'created_at', 'age_days', 'server'];
const vmwareSnapshots = {
  key: 'vmware-snapshots', label: 'VMware snapshots', group: 'Discovery', access: 'vmware',
  description: 'Snapshots of VMware VMs, with their age. Stays empty while the vSphere REST API gives no snapshot details.',
  from: 'vmware_snapshots sn JOIN vmware_vms v ON v.id = sn.vm_id JOIN vmware_servers s ON s.id = v.server_id', where: ['TRUE'], scope: seenScope('v', 's'), identity: '(sn.id)::text',
  fields: snapFields({ host: 'v.host_name', platform: 'VMware', extra: [num('size_mb', 'Size (MB)', 'sn.size_mb')] }), defaultColumns: SNAP_DEFAULTS,
};
const proxmoxSnapshots = {
  key: 'proxmox-snapshots', label: 'Proxmox snapshots', group: 'Discovery', access: 'proxmox',
  description: 'Snapshots of Proxmox VMs and containers, with their age.',
  from: 'proxmox_snapshots sn JOIN proxmox_vms v ON v.id = sn.vm_id JOIN proxmox_servers s ON s.id = v.server_id', where: ['TRUE'], scope: seenScope('v', 's'), identity: '(sn.id)::text',
  fields: snapFields({ host: "CASE WHEN v.remote <> '' THEN v.remote || ' / ' || COALESCE(v.node, '') ELSE v.node END", platform: 'Proxmox', extra: [] }), defaultColumns: SNAP_DEFAULTS,
};
const hypervSnapshots = {
  key: 'hyperv-snapshots', label: 'Hyper-V snapshots', group: 'Discovery', access: 'hyperv',
  description: 'Checkpoints (snapshots) of Hyper-V VMs, with their age.',
  from: 'hyperv_snapshots sn JOIN hyperv_vms v ON v.id = sn.vm_id JOIN hyperv_servers s ON s.id = v.server_id LEFT JOIN hyperv_host_info hi ON hi.server_id = s.id',
  where: ['TRUE'], scope: seenScope('v', 's'), identity: '(sn.id)::text',
  fields: snapFields({ host: 'COALESCE(hi.host_name, s.name)', platform: 'Hyper-V', extra: [] }), defaultColumns: SNAP_DEFAULTS,
};

// ------------------------------------------------------------------------------------------------ security & software
const tenableAssets = {
  key: 'tenable-assets', label: 'Tenable assets', group: 'Security & software', access: 'tenable',
  description: 'Assets of the current Tenable import with their vulnerability counts (critical, high, medium, low).',
  from: 'tenable_assets a JOIN tenable_imports i ON i.id = a.import_id', where: ['i.is_current = TRUE'], identity: '(a.id)::text',
  fields: [
    text('hostname', 'Hostname', 'a.hostname'), text('ip', 'IP address(es)', 'a.ip_address'), text('mac', 'MAC address(es)', 'a.mac_address'), text('os', 'Operating system', 'a.os'),
    num('critical', 'Critical', 'a.critical'), num('high', 'High', 'a.high'), num('medium', 'Medium', 'a.medium'), num('low', 'Low', 'a.low'),
    num('findings_total', 'Findings (all severities)', 'a.critical + a.high + a.medium + a.low'),
    dt('last_seen', 'Last seen', 'a.last_seen'), dt('imported_at', 'Imported at', 'i.imported_at'),
  ],
  defaultColumns: ['hostname', 'ip', 'os', 'critical', 'high', 'medium', 'low', 'last_seen'],
};

// Agents are for Windows and Linux servers only: ESXi / Proxmox hosts and appliances are "Not applicable" (utils/agentOs.js, same rule written in SQL).
const m = (col, re) => `COALESCE(${col} ~* '${re}', FALSE)`;
const AGENT_NA = `(${m('r.os_type', 'appliance')} OR ${m('p.slug', 'appliance')} OR ${m('p.title', 'appliance')} OR (NOT ${m('r.os_type', 'photon')} AND ${m('r.os_type', String.raw`(esxi|proxmox|\yvmware\y)`)}))`;
const agentState = `CASE WHEN ${AGENT_NA} THEN 'Not applicable' WHEN n.last_checked_at IS NULL THEN 'Not checked' WHEN n.check_error IS NOT NULL THEN 'Failed' WHEN n.installed THEN 'Installed' ELSE 'Not installed' END`;
const agentSource = (o) => ({
  key: o.key, label: o.label, group: 'Security & software', access: o.access, description: o.description,
  // The record each status row belongs to. Only records of pages the user may open (pageGate) and that are not in the recycle bin.
  from: `${o.table} n JOIN inventory_pages p ON p.slug = n.source JOIN inventory_records r ON r.id = n.asset_id AND r.page_id = p.id`,
  where: ['r.is_deleted = FALSE'], pageGate: { id: 'p.id', keepOrphans: false }, scope: { current: 'r.is_decommissioned = FALSE', former: 'r.is_decommissioned = TRUE' }, identity: '(n.id)::text',
  fields: [
    text('name', 'Name', 'r.vm_name'), text('hostname', 'Hostname', 'r.hostname'), text('ip', 'IP address', 'r.ip_address'), text('mac', 'MAC address', 'r.mac_address'),
    text('os', 'Operating system', 'r.os_type'), text('status', 'Status', 'r.server_status'), text('department', 'Department', 'r.department'), text('location', 'Location', 'r.location'),
    text('page', 'Inventory page', 'p.title'),
    text('agent_state', 'Agent state', agentState), bool('installed', 'Agent installed', 'n.installed'),
    ...(o.version ? [text('version', 'Agent version', 'n.version')] : []),
    dt('last_checked_at', 'Last checked', 'n.last_checked_at'), text('check_error', 'Check error', 'n.check_error'),
  ],
  defaultColumns: ['name', 'ip', 'os', 'page', 'agent_state', 'last_checked_at'],
});
const nessusStatus = agentSource({ key: 'nessus-status', label: 'Nessus agent status', access: 'nessus-status', table: 'nessus_status', version: true,
  description: 'Result of the Nessus agent checks and installs for each inventory record (current = the record is not decommissioned).' });
const meAgentStatus = agentSource({ key: 'me-agent-status', label: 'ManageEngine agent status (our checks)', access: 'software-status', table: 'me_agent_status', version: false,
  description: 'Result of our own ManageEngine agent checks and installs for each inventory record. Not the live status from Endpoint Central.' });

// ------------------------------------------------------------------------------------------------ migration
// The label of a tab is kept in the project (tabs: [{ key, label, ... }]); a tab that was removed shows its key.
const TAB_LABEL = "COALESCE((SELECT t.value->>'label' FROM jsonb_array_elements(CASE WHEN jsonb_typeof(mp.tabs) = 'array' THEN mp.tabs ELSE '[]'::jsonb END) t WHERE t.value->>'key' = mv.tab_key LIMIT 1), mv.tab_key)";
const migrationVms = {
  key: 'migration-vms', label: 'Migration VMs', group: 'Migration', access: 'migration',
  description: 'The VMs of every migration project (all tabs) with their migration status.',
  from: 'migration_vms mv JOIN migration_projects mp ON mp.id = mv.project_id', where: ['TRUE'], identity: '(mv.id)::text',
  fields: [
    text('project', 'Project', 'mp.name'), bool('project_active', 'Project active', 'mp.is_active'), text('tab', 'Tab', TAB_LABEL),
    text('name', 'VM name', 'mv.vm_name'), text('ip', 'IP address', 'mv.ip_address'), text('os', 'Operating system', 'mv.os'),
    text('cluster', 'Cluster', 'mv.cluster'), text('datacenter', 'Datacenter', 'mv.datacenter'), text('host', 'ESXi host', 'mv.esxi_host'),
    text('power_state', 'Power state', 'mv.power_state'), text('migration_status', 'Migration status', 'mv.migration_status'),
    dt('created_at', 'Created', 'mv.created_at'), dt('updated_at', 'Last updated', 'mv.updated_at'),
  ],
  defaultColumns: ['project', 'tab', 'name', 'ip', 'os', 'host', 'migration_status'],
};
const migrationHosts = {
  key: 'migration-hosts', label: 'Migration hosts', group: 'Migration', access: 'migration',
  description: 'The ESXi hosts of every migration project with the status of each step and the license expiry.',
  from: 'migration_hosts mh JOIN migration_projects mp ON mp.id = mh.project_id', where: ['TRUE'], identity: '(mh.id)::text',
  fields: [
    text('project', 'Project', 'mp.name'), bool('project_active', 'Project active', 'mp.is_active'), text('name', 'Host', 'mh.host_name'),
    text('datacenter', 'Datacenter', 'mh.datacenter'), text('cluster', 'Cluster', 'mh.cluster'), text('vcenter', 'vCenter', 'mh.vcenter'),
    text('vms_vacate_status', 'VMs vacate status', 'mh.vms_vacate_status'), text('proxmox_install_status', 'Proxmox install status', 'mh.proxmox_install_status'),
    text('vm_migration_back_status', 'VM migration back status', 'mh.vm_migration_back_status'),
    date('license_expiry', 'License expiry', 'mh.license_expiry'), num('license_days_left', 'License days left', 'mh.license_expiry - CURRENT_DATE'),
    dt('created_at', 'Created', 'mh.created_at'), dt('updated_at', 'Last updated', 'mh.updated_at'),
  ],
  defaultColumns: ['project', 'name', 'cluster', 'vms_vacate_status', 'proxmox_install_status', 'vm_migration_back_status', 'license_expiry'],
};

// ------------------------------------------------------------------------------------------------ lifecycle
const decommissioned = {
  key: 'decommissioned', label: 'Decommissioned assets', group: 'Lifecycle', access: 'decommissioned',
  description: 'The decommission log: what was decommissioned, why, by whom and when, and whether it was reactivated.',
  // A log row of a page that was deleted afterwards stays visible (keepOrphans), like on the Decommissioned page.
  from: 'decommission_log l LEFT JOIN inventory_pages p ON p.slug = l.source', where: ['TRUE'], pageGate: { id: 'p.id', keepOrphans: true }, identity: '(l.id)::text',
  fields: [
    text('page', 'Inventory page', 'COALESCE(p.title, l.source)'), text('name', 'Name', 'l.asset_name'), text('asset_tag', 'Asset tag', 'l.asset_tag'), text('ip', 'IP address', 'l.ip_address'),
    text('reason', 'Reason', 'l.reason'), text('log_state', 'State', "CASE WHEN l.reactivated_at IS NULL THEN 'Decommissioned' ELSE 'Reactivated' END"),
    text('decommissioned_by', 'Decommissioned by', 'l.decommissioned_by_email'), dt('decommissioned_at', 'Decommissioned at', 'l.decommissioned_at'),
    text('reactivated_by', 'Reactivated by', 'l.reactivated_by_email'), dt('reactivated_at', 'Reactivated at', 'l.reactivated_at'),
  ],
  defaultColumns: ['page', 'name', 'asset_tag', 'ip', 'reason', 'decommissioned_by', 'decommissioned_at', 'log_state'],
};

// ------------------------------------------------------------------------------------------------ the registry
// Order here is the order of the data source list (group by group, in order of first appearance).
const BUILTIN = [
  vmwareVms, vmwareHosts, vmwareSnapshots, proxmoxVms, proxmoxNodes, proxmoxSnapshots, hypervVms, hypervHosts, hypervSnapshots,
  tenableAssets, nessusStatus, meAgentStatus,
  migrationVms, migrationHosts,
  decommissioned,
];

// Every other key of config/pages.js, and why it is not a source. `report-builder` itself is not listed (the guard test knows it).
const NOT_REPORTABLE = {
  'dashboard': 'Summary figures calculated from the inventory pages, which are sources already.',
  'overview': 'Summary figures and charts calculated from the inventory pages and the discovery data, which are sources already.',
  'recycle-bin': 'Deleted records are never reported on (a report never includes them); restore or purge them in the Recycle Bin.',
  'search': 'A search screen, not a data set: it looks across inventory pages that are sources already.',
  'endpoint-central': 'Computers and software come live from the Endpoint Central API, so there is nothing stored here to query.',
  'esxi-utilization': 'Derived from the VMware hosts and VMs and the inventory records, all offered as sources already.',
  'weekly-report': 'A summary calculated from the inventory pages, which are sources already.',
  'data-health': 'Checks calculated over the inventory pages (duplicates, missing values), not stored data.',
  'reconcile': 'A comparison of discovery data with the inventory, calculated on request from sources offered already.',
  'admin-users': 'User accounts and sign-in data: never reportable.',
  'admin-roles': 'Role and permission configuration, not inventory data.',
  'admin-user-page-control': 'Per-user permission overrides, not inventory data.',
  'admin-pages': 'The Page Designer: page definitions are configuration (the records of each page are sources).',
  'admin-field-library': 'Reusable field definitions, configuration only.',
  'admin-hostname-pattern': 'Naming rule configuration.',
  'admin-mac-mapping': 'Uploaded MAC to IP mapping files used by discovery; configuration, not inventory data.',
  'admin-import-records': 'A tool that loads a spreadsheet into a records page; the records themselves are sources.',
  'admin-asset-transfer': 'A tool that moves records between pages; the records themselves are sources.',
  'admin-export-passwords': 'A tool that exports the saved passwords of records pages to a file; the records themselves are sources, and passwords are never reportable.',
  'admin-dropdowns': 'Choice list configuration.',
  'admin-tag-ranges': 'Asset tag range configuration.',
  'admin-server-models': 'Server model list, configuration only.',
  'admin-add-fields': 'Configuration of the discovery "Add to inventory" dialog.',
  'admin-hyperv-collect': 'A tool that reads one Hyper-V host over WMI and shows the result; it stores nothing.',
  'admin-compliance': 'Compliance report settings.',
  'admin-teams': 'Teams notification settings (holds a webhook secret).',
  'admin-migration-config': 'Migration project configuration (the project data are sources).',
  'admin-endpoint-central': 'Endpoint Central connection settings (holds credentials).',
  'admin-backup': 'Backup and restore tooling, not inventory data.',
  'admin-audit': 'The audit trail has its own page and export; it records who did what and is not a reporting data set.',
  'admin-branding': 'Look and feel settings.',
  'admin-nav-order': 'Menu order setting.',
};

// ------------------------------------------------------------------------------------------------ validation
const clip = (v, n = 60) => String(v).replace(/[^\x20-\x7e]/g, '?').slice(0, n);

/**
 * Throws an Error naming the problem when a source definition is malformed. Pure (no database). Used by the guard test and by resolve() for designed pages.
 * `dynamic` = built from a designed page: its field keys are the user's own words, so only the structure is checked, not the forbidden words (they were filtered when it was built).
 */
function validateSource(def, { dynamic = false } = {}) {
  const fail = (msg) => { throw new Error(`Report source "${def && def.key}": ${msg}`); };
  if (!def || typeof def !== 'object') throw new Error('Report source: not an object');
  const str = (v, what) => { if (typeof v !== 'string' || !v.trim()) fail(`${what} must be a non-empty string`); };
  str(def.key, 'key');
  if (!SOURCE_KEY_RE.test(def.key)) fail(`key must match ${SOURCE_KEY_RE}`);
  if (!dynamic && def.key.startsWith('page:')) fail('keys starting with "page:" are reserved for pages designed in the Page Designer');
  str(def.label, 'label'); str(def.group, 'group'); str(def.description, 'description');
  str(def.access, 'access');
  if (!dynamic && !PAGES.includes(def.access)) fail(`access "${def.access}" is not a page key of backend/src/config/pages.js`);
  str(def.from, 'from');
  if (!Array.isArray(def.where) || !def.where.length) fail('where must be a list of SQL predicates (use ["TRUE"] when there is none)');
  def.where.forEach((w, i) => str(w, `where[${i}]`));
  if (def.scope !== undefined && def.scope !== null) {
    if (typeof def.scope !== 'object') fail('scope must be { current, former } or omitted');
    str(def.scope.current, 'scope.current'); str(def.scope.former, 'scope.former');
  }
  if (def.pageGate !== undefined) {
    if (!def.pageGate || typeof def.pageGate.id !== 'string' || !/^[a-z]+\.id$/.test(def.pageGate.id) || typeof def.pageGate.keepOrphans !== 'boolean') fail('pageGate must be { id: "<alias>.id", keepOrphans: true|false }');
  }
  str(def.identity, 'identity');
  if (!Array.isArray(def.fields) || !def.fields.length) fail('fields must be a non-empty list');
  if (def.fields.length > 300) fail('too many fields');
  const keys = new Set();
  for (const f of def.fields) {
    if (!f || typeof f !== 'object') fail('a field is not an object');
    if (typeof f.key !== 'string' || !FIELD_KEY_RE.test(f.key)) fail(`field key "${clip(f && f.key)}" must match ${FIELD_KEY_RE}`);
    if (RESERVED_FIELD_KEYS.has(f.key)) fail(`field key "${f.key}" is reserved`);
    if (keys.has(f.key)) fail(`field key "${f.key}" is listed twice`);
    keys.add(f.key);
    if (!FIELD_TYPES.includes(f.type)) fail(`field "${f.key}" has type "${clip(f.type)}", expected one of ${FIELD_TYPES.join(', ')}`);
    str(f.label, `label of field "${f.key}"`); str(f.sql, `sql of field "${f.key}"`);
  }
  if (!Array.isArray(def.defaultColumns) || !def.defaultColumns.length || def.defaultColumns.length > 60) fail('defaultColumns must list 1 to 60 field keys');
  for (const k of def.defaultColumns) if (!keys.has(k)) fail(`defaultColumns names "${clip(k)}", which is not one of its fields`);
  if (new Set(def.defaultColumns).size !== def.defaultColumns.length) fail('defaultColumns lists a field twice');
  // SQL fragments: constants, one statement, no comments; no credential column in anything the engine will run.
  const sqls = [def.from, ...def.where, def.identity, ...(def.scope ? [def.scope.current, def.scope.former] : []), ...def.fields.map((f) => f.sql)];
  for (const s of sqls) if (UNSAFE_SQL_RE.test(s)) fail(`SQL must be one plain expression (no ";", "--" or comments): ${clip(s, 80)}`);
  if (!dynamic) {
    const bits = [def.key, def.from, ...def.where, def.identity, ...(def.scope ? [def.scope.current, def.scope.former] : []), ...def.fields.flatMap((f) => [f.key, f.sql])];
    for (const s of bits) { const hit = FORBIDDEN_RE.exec(s); if (hit) fail(`"${hit[0]}" must never appear in a source (${clip(s, 80)}): credentials and secrets cannot be reported on`); }
  }
  return def;
}

// ------------------------------------------------------------------------------------------------ pages designed in the Page Designer
const DATA_TYPES = { number: 'number', boolean: 'boolean', date: 'date' };   // every other type (text, textarea, select, ip, mac) is text
const SKIP_TYPES = new Set(['password', 'hostname_suggest']);   // never reportable: encrypted, or computed on the form and never stored
// A text field that an administrator named like a credential ("SSH password", "API token") is kept out as well, whatever its type.
const CREDENTIAL_NAME_RE = /pass(word|wd|phrase)|(^|[^a-z])pwd([^a-z]|$)|secret|credential|api ?key|private ?key|(^|[^a-z])token([^a-z]|$)/i;

const dataText = (k) => `NULLIF(r.data->>'${k}', '')`;
// Typed readers of the JSON text of a record's field. A value that does not fit (a number that is text, 2024-02-30, 2024-13-01, abc, empty) is NULL, never an error.
// Nested CASE on purpose: PostgreSQL does not promise that the parts of one `a AND b` run left to right, but it does for a CASE branch.
const numberOf = (k) => `CASE WHEN r.data->>'${k}' ~ '^-?[0-9]+(\\.[0-9]+)?$' AND length(r.data->>'${k}') <= 30 THEN (r.data->>'${k}')::numeric END`;
const boolOf = (k) => `CASE r.data->>'${k}' WHEN 'true' THEN TRUE WHEN 'false' THEN FALSE END`;
const dateOf = (k) => {
  const x = `r.data->>'${k}'`; const y = `substr(${x}, 1, 4)::int`; const mo = `substr(${x}, 6, 2)::int`; const d = `substr(${x}, 9, 2)::int`;
  const day = `make_date(${y}, ${mo}, 1) + (${d} - 1)`;   // 2024-02-30 rolls into March: the month check below turns it into NULL
  return `CASE WHEN ${x} ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$' THEN CASE WHEN ${y} >= 1 THEN CASE WHEN date_part('month', ${day}) = ${mo} THEN ${day} END END END`;
};

/**
 * The source of one records page: `page` is a row of inventory_pages ({ id, slug, title, description, config }). Pure.
 * Fields with a semantic role use the promoted column of inventory_records under the role's name (name, ip, status ...), so different pages line up in one report;
 * the others are `f_<fieldkey>`. Password and suggested-hostname fields, and fields named like a credential, are left out.
 */
function buildPageSource(page) {
  const { ROLE_COLUMNS, KEY_RE } = require('../pageService');   // the page service owns what a role is and what a field key may look like
  const id = Number(page.id);
  if (!Number.isSafeInteger(id) || id < 1) throw new Error('page id must be a positive integer');
  const key = pageKey(page.slug);
  const title = String(page.title || page.slug).trim().slice(0, 96) || page.slug;
  const fields = []; const roles = new Set();
  const list = page.config && Array.isArray(page.config.fields) ? page.config.fields : [];
  for (const f of list) {
    if (!f || typeof f.key !== 'string' || !KEY_RE.test(f.key) || SKIP_TYPES.has(f.type)) continue;
    const label = String(f.label || f.key).trim().slice(0, 64) || f.key;
    const role = f.role && Object.prototype.hasOwnProperty.call(ROLE_COLUMNS, f.role) && !roles.has(f.role) ? f.role : null;
    if (role) {
      roles.add(role);
      fields.push(role === 'last_patched' ? date(role, label, `r.${ROLE_COLUMNS[role]}`) : text(role, label, `r.${ROLE_COLUMNS[role]}`));
      continue;
    }
    if (CREDENTIAL_NAME_RE.test(`${f.key.replace(/_/g, ' ')} ${label}`)) continue;
    const type = DATA_TYPES[f.type] || 'text';
    const sql = type === 'number' ? numberOf(f.key) : type === 'boolean' ? boolOf(f.key) : type === 'date' ? dateOf(f.key) : dataText(f.key);
    fields.push(field(type)(`f_${f.key}`, label, sql));
  }
  const defaultColumns = fields.slice(0, 6).map((f) => f.key);
  fields.push(dt('created_at', 'Created', 'r.created_at'), dt('updated_at', 'Last updated', 'r.updated_at'),
    text('record_state', 'Record state', "CASE WHEN r.is_decommissioned THEN 'Decommissioned' ELSE 'Active' END"));
  if (!defaultColumns.length) defaultColumns.push('record_state', 'created_at');
  const description = String(page.description || '').trim().slice(0, 200) || `Records of the page "${title}".`;
  return {
    key, label: title, group: DYNAMIC_GROUP, description, access: key,
    from: 'inventory_records r', where: [`r.page_id = ${id}`, 'r.is_deleted = FALSE'],   // deleted records (recycle bin) are never in a report, whatever the scope
    scope: { current: 'r.is_decommissioned = FALSE', former: 'r.is_decommissioned = TRUE' },
    fields, defaultColumns, identity: '(r.id)::text',
  };
}

// ------------------------------------------------------------------------------------------------ what the engine calls
const deepFreeze = (o) => { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); Object.values(o).forEach(deepFreeze); } return o; };
deepFreeze(BUILTIN); deepFreeze(NOT_REPORTABLE);
const BY_KEY = new Map(BUILTIN.map((s) => [s.key, s]));
const clone = (o) => JSON.parse(JSON.stringify(o));
const accessOf = (user) => (user && user.pages instanceof Set ? user.pages : new Set());
const brief = (s) => ({ key: s.key, label: s.label, group: s.group, description: s.description, hasScope: !!s.scope });

/** Every source this user may use, as [{ key, label, group, description, hasScope }]: the built-in ones in registry order, then one per designed page the user may open. */
async function listAvailable(user) {
  const pages = accessOf(user);
  const out = BUILTIN.filter((s) => pages.has(s.access)).map(brief);
  const { rows } = await db().query("SELECT slug, title, description FROM inventory_pages WHERE kind = 'records' ORDER BY sort_order, lower(title), id");
  for (const p of rows) {
    const key = pageKey(p.slug);
    if (!pages.has(key) || !SOURCE_KEY_RE.test(key)) continue;
    out.push({ key, label: String(p.title || p.slug), group: DYNAMIC_GROUP, description: String(p.description || '').trim().slice(0, 200) || `Records of the page "${p.title}".`, hasScope: true });
  }
  return out;
}

/** The ids of the pages this user may open, as integers (what a source that reads other pages' records is limited to). */
async function openablePageIds(pages) {
  const { rows } = await db().query('SELECT id, slug FROM inventory_pages');
  return rows.filter((r) => pages.has(pageKey(r.slug))).map((r) => Number(r.id)).filter((n) => Number.isSafeInteger(n));
}
const gateSql = (gate, ids) => {
  const list = ids.length ? `${gate.id} IN (${ids.join(', ')})` : 'FALSE';   // integers read from the database, never text
  return gate.keepOrphans ? `(${gate.id} IS NULL OR ${list})` : list;
};

/**
 * The full definitions of the requested sources, in the requested order (copies: the caller may change them).
 * 400: not a list, more than 20, a key twice, an unknown key. 403: a source this user may not use.
 */
async function resolve(user, keys) {
  if (!Array.isArray(keys)) throw bad('"sources" must be a list of data source keys');
  if (keys.length > MAX_SOURCES) throw bad(`Select at most ${MAX_SOURCES} data sources`);
  const asked = new Set();
  for (const k of keys) {
    if (typeof k !== 'string') throw bad('Every data source must be given as its text key');
    if (asked.has(k)) throw bad(`The data source "${clip(k)}" was selected twice`);
    asked.add(k);
  }
  const pages = accessOf(user);
  const slugs = [];
  for (const k of keys) {
    if (k.startsWith('page:')) { const slug = k.slice(5); if (!SLUG_RE.test(slug)) throw bad(`Unknown data source "${clip(k)}"`); slugs.push(slug); continue; }
    const def = BY_KEY.get(k);
    if (!def) throw bad(`Unknown data source "${clip(k)}"`);
    if (!pages.has(def.access)) throw forbidden(`You do not have access to the data source "${def.label}"`);
  }
  const rows = slugs.length ? (await db().query("SELECT id, slug, title, description, config FROM inventory_pages WHERE kind = 'records' AND slug = ANY($1::text[])", [slugs])).rows : [];
  const dyn = new Map(rows.map((r) => [pageKey(r.slug), r]));
  for (const k of keys) {
    if (!k.startsWith('page:')) continue;
    const row = dyn.get(k);
    if (!row) throw bad(`Unknown data source "${clip(k)}"`);
    if (!pages.has(k)) throw forbidden(`You do not have access to the data source "${row.title}"`);
  }
  const ids = keys.some((k) => BY_KEY.has(k) && BY_KEY.get(k).pageGate) ? await openablePageIds(pages) : null;
  return keys.map((k) => {
    if (k.startsWith('page:')) return validateSource(buildPageSource(dyn.get(k)), { dynamic: true });
    const def = clone(BY_KEY.get(k));
    if (def.pageGate) { def.where.push(gateSql(def.pageGate, ids)); delete def.pageGate; }
    return def;
  });
}

module.exports = { BUILTIN, NOT_REPORTABLE, validateSource, listAvailable, resolve, buildPageSource, MAX_SOURCES, DYNAMIC_GROUP, FIELD_TYPES, SOURCE_KEY_RE, FIELD_KEY_RE };
