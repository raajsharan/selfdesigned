// The "Filled" tab of the discovery pages shows each VM once. The same VM can be stored twice (one vCenter registered under two server entries, a vCenter plus a standalone ESXi entry, a Proxmox Datacenter
// Manager remote plus a direct Proxmox entry, a stale row next to a live one): two rows of the vm table. Nothing is deleted: the extra copies are only left out of the Filled tab.
// This module only builds SQL (no database, no user input in the text), so the rule is one definition that the rows, the pager total, the summary tiles, the Status counts and the CSV all use.
//
// DUPLICATE RULE: two rows are the same VM when they have
//   * the same name (lower-cased, trimmed; an empty or missing name is never merged) AND
//   * the same non-empty SET of MAC addresses (lower-cased, separators dropped so "AA-BB.." = "aa:bb:..", sorted, duplicates inside a row collapsed; an all-zero or all-ff address says nothing and is ignored), or,
//     for rows that have NO usable MAC address, the same non-empty IP address.
// A row with neither a usable MAC nor an IP address is never merged. The same name with different MAC sets is two VMs (two clusters that both have an "ubuntu"). A MAC-less row is never merged into a row that has
// MAC addresses, and two MAC sets that only overlap are two VMs: when in doubt both rows are kept.
//
// ONE SERVER NEVER LISTS A VM TWICE: a server that returns two live rows (seen in its last discovery, not is_missing) with the same key reported two guests in the same run, for example a Proxmox backup of VMID 100
// restored to VMID 205, which keeps the name and the MAC address. Those are two VMs and are never merged with each other; only rows of DIFFERENT servers, and stale rows (is_missing: a row is never deleted, so the old
// row of a VM that was re-registered under a new moid is the only kind of same-server copy there is), are copies. To say that in SQL the live rows of every server are numbered inside their key (the slot: 1, 2, ...),
// and a stale row joins slot 1 (it loses there to any live row). The n-th live row of every server is the same VM, so the rows of one VM are those with the same key AND the same slot.
//
// KEEP ORDER, the copy that is shown is the best one by (first difference decides): not missing, its server enabled, has a host, a readable OS name (not a raw enum such as WINDOWS_9_SERVER_64), has an IP address,
// latest last_seen, lowest id. Templates are not VMs of the tab and are left out before the rule is applied.
// (last_seen before the id is on purpose: of two copies that tie on everything above, the one a server refreshed most recently is the fresher data, and a server that stopped refreshing its rows loses to one that did not.
// The price is that the shown copy can switch to the other one after a discovery of the other server; it is always a valid copy of the same VM.)
//
// COST: the ranking works on narrow rows only (id, the key and the keep-order flags, never the wide view row) and the caller runs it ONCE per request: the rows, the pager total, the tiles and the Status counts
// then read the plain view for the ids it kept. It is still a sort and two windows over every stored VM of the universe (and a small sub-plan for a VM with several MAC addresses).
// The set of usable MAC addresses of a row, as a sorted text[] (empty when there is none). `q.macs` is the row's mac_addresses and `q.m1` the first one already normalised (worked out once, in the row's own
// subquery): most VMs have exactly one address, which needs no set at all, and the set (a sort of the row's addresses, a sub-plan per row) is only built for a VM with several.
const MAC_SET = `CASE WHEN COALESCE(cardinality(q.macs), 0) = 0 THEN ARRAY[]::text[]
      WHEN cardinality(q.macs) = 1 THEN (CASE WHEN q.m1 IS NULL OR q.m1 = '' OR q.m1 ~ '^(0+|f+)$' THEN ARRAY[]::text[] ELSE ARRAY[q.m1] END)
      ELSE ARRAY(SELECT DISTINCT n FROM (SELECT regexp_replace(lower(m), '[^0-9a-f]', '', 'g') AS n FROM unnest(q.macs) AS m) z WHERE n <> '' AND n !~ '^(0+|f+)$' ORDER BY n) END`;

// The first column of the key says which of the two rules applies ('m' MAC set, 'i' IP, 'u' unique: the row is its own VM); the second is the name; the third the value that has to be equal.
const KEY_KIND = `CASE WHEN x.dd_name IS NULL THEN 'u' WHEN cardinality(x.dd_macs) > 0 THEN 'm' WHEN x.dd_ip IS NOT NULL THEN 'i' ELSE 'u' END`;
const KEY_VALUE = `CASE WHEN x.dd_name IS NULL THEN x.id::text WHEN cardinality(x.dd_macs) > 0 THEN array_to_string(x.dd_macs, ',') WHEN x.dd_ip IS NOT NULL THEN x.dd_ip ELSE x.id::text END`;

/** The keep order, best first, as [label, ORDER BY term] (the terms use the column names of the narrow rows below). The last term (the id) makes the choice, and so the paging, deterministic. */
const KEEP_ORDER = [
  ['live (not missing)', 'dd_missing ASC'],
  ['server enabled', 'dd_enabled DESC'],
  ['has a host', 'dd_host DESC'],
  ['readable OS name', 'dd_os DESC'],
  ['has an IP address', '(dd_ip IS NOT NULL) DESC'],
  ['latest last_seen', 'dd_seen DESC NULLS LAST'],
  ['lowest id', 'id ASC'],
];
const KEEP = KEEP_ORDER.map((k) => k[1]).join(', ');

/**
 * SQL of the copies of one VM numbered: one row (id, dd_rn) for every non-template row of `view`, dd_rn 1 = the copy that is shown, 2... = the copies that are left out. The universe is the rows
 * of one server when `serverParam` is the number n of a `$n` placeholder that holds the server id (the caller binds it), else the rows of every server. The caller keeps the ids with dd_rn = 1, and filters
 * ONLY those with whatever else the user asked for, so a filter can never bring a left-out copy back. `view` and `serversTable` are the platform's own constants (see TYPES in discoveryController.js).
 */
function rankedSql(view, serversTable, serverParam) {
  const scope = Number.isInteger(serverParam) && serverParam > 0 ? ` AND t.server_id = $${serverParam}` : '';
  // narrow rows: the key and the keep-order flags (OFFSET 0 on both levels: the planner must not fold a worked-out value into the windows' keys, where it is worked out once per use)
  const narrow = `SELECT q.id, q.server_id, q.dd_missing, q.dd_enabled, q.dd_host, q.dd_os, q.dd_seen, q.dd_name, ${MAC_SET} AS dd_macs, q.dd_ip FROM (
      SELECT t.id, t.server_id, COALESCE(t.is_missing, FALSE) AS dd_missing, COALESCE(sv.enabled, FALSE) AS dd_enabled, (NULLIF(btrim(t.host), '') IS NOT NULL) AS dd_host,
        (NULLIF(btrim(t.os), '') IS NOT NULL AND btrim(t.os) !~ '^[A-Z0-9_]+$') AS dd_os, t.last_seen AS dd_seen, NULLIF(lower(btrim(t.name)), '') AS dd_name, NULLIF(lower(btrim(t.ip_address)), '') AS dd_ip,
        t.mac_addresses AS macs, regexp_replace(lower(t.mac_addresses[1]), '[^0-9a-f]', '', 'g') AS m1
        FROM (${view}) t JOIN ${serversTable} sv ON sv.id = t.server_id WHERE NOT t.is_template${scope} OFFSET 0) q OFFSET 0`;
  // the slot: the live rows of one server inside one key are numbered 1, 2, ... (two guests of one server); a stale row is slot 1, where it loses to any live row
  const slotted = `SELECT x.id, x.dd_missing, x.dd_enabled, x.dd_host, x.dd_os, x.dd_seen, x.dd_ip, x.dd_name, ${KEY_KIND} AS dd_kind, ${KEY_VALUE} AS dd_val,
      CASE WHEN x.dd_missing THEN 1 ELSE ROW_NUMBER() OVER (PARTITION BY ${KEY_KIND}, x.dd_name, ${KEY_VALUE}, x.server_id, x.dd_missing ORDER BY ${KEEP}) END AS dd_slot
      FROM (${narrow}) x`;
  const ranked = `SELECT s.id, ROW_NUMBER() OVER (PARTITION BY s.dd_kind, s.dd_name, s.dd_val, s.dd_slot ORDER BY ${KEEP}) AS dd_rn FROM (${slotted}) s`;
  return ranked;
}

module.exports = { rankedSql, KEEP_ORDER, KEY_KIND, KEY_VALUE, MAC_SET };
