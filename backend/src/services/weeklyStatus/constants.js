// Weekly Report > Weekly Status Report / Update Weekly Status: the fixed lists (the default sections, the kinds of figures an auto section can show, the limits and the settings defaults).
// Nothing in here touches the database or the clock, so the pure modules (view.js, schedule.js) and the schema seed can all read it.

/** What an automatic section can show. `type` is stored in weekly_status_sections.auto_type. */
const AUTO_TYPES = [
  { type: 'assets', label: 'Assets inventory', description: 'Active assets against the assets in scope, the assets by location and the follow-ups (missing passwords, hosted-on details, name conflicts).' },
  { type: 'patching', label: 'Patch management', description: 'ManageEngine agents against the assets they apply to, and the assets by patching type for every location and department.' },
  { type: 'nessus', label: 'Nessus agents', description: 'Nessus agents installed against the assets they apply to, for every inventory.' },
  { type: 'migration', label: 'Migration progress', description: 'VMs and hosts of every active migration project, with the progress of each source.' },
];
const AUTO_TYPE_KEYS = AUTO_TYPES.map((t) => t.type);

/**
 * The sections a new installation starts with, in the order of the report. Seeded once (see ensureSchema.js); after that they are ordinary rows that the team edits.
 * Every manual section starts empty on purpose: the text of a report is the team's own and does not belong in the source code.
 */
const DEFAULT_SECTIONS = [
  { key: 'assets-inventory', title: 'Assets Inventory (MSL + Ext)', kind: 'auto', auto_type: 'assets' },
  { key: 'patch-management', title: 'Patch Management Solution / ManageEngine Deployment', kind: 'auto', auto_type: 'patching' },
  { key: 'dell-idrac-openmanage', title: 'Dell iDRAC and Open Manage', kind: 'manual' },
  { key: 'server-identity-management', title: 'Server Identity Management', kind: 'manual' },
  { key: 'nessus-agent-install', title: 'Nessus Agent Install', kind: 'auto', auto_type: 'nessus' },
  { key: 'server-management-bau', title: 'Server Management / BAU Activities', kind: 'manual' },
  { key: 'esxi-patching', title: 'ESXi Patching / Escape Vulnerability', kind: 'manual' },
  { key: 'server-creation-sop', title: 'Define Approved Server Creation Process SOP', kind: 'manual' },
  { key: 'ticketing-data', title: 'Ticketing Data', kind: 'manual' },
  { key: 'queries-challenges', title: 'Queries / Challenges', kind: 'manual' },
  { key: 'migration-project-work', title: 'PROJECT WORK: VMware/Broadcom to Proxmox Migration', kind: 'auto', auto_type: 'migration' },
  { key: 'migration-scope-progress', title: 'Migration Project - Scope, Progress & Challenges', kind: 'manual' },
  { key: 'vulnerability-mitigation', title: 'Vulnerability Mitigation', kind: 'manual' },
  { key: 'eol-project-tracker', title: 'EOL Project Tracker', kind: 'manual' },
  { key: 'licenses', title: 'Licenses', kind: 'manual' },
];

const LIMITS = { title: 200, content: 20000, sections: 60, reportTitle: 120, teamLabel: 120, pagesParam: 100 };

/** app_settings key "weekly_status". day: 0 = Sunday ... 6 = Saturday. hour: 0-23. Both in the SERVER's local time zone. */
const SETTINGS_KEY = 'weekly_status';
const DEFAULT_SETTINGS = { enabled: true, day: 3, hour: 17, report_title: 'Infrastructure & Compliance Snapshot', team_label: 'Server Team - Weekly Report' };

/** A snapshot is only taken for a slot that is at most this old: a fresh install, or a server that was off for days, never invents last week's report. */
const CATCH_UP_MS = 24 * 60 * 60 * 1000;
/** The scheduler looks 30 seconds after the start and then every 30 minutes. */
const FIRST_CHECK_MS = 30 * 1000;
const CHECK_EVERY_MS = 30 * 60 * 1000;
/** The raw figures of the live report are counted once and shared for this long (milliseconds; WEEKLY_STATUS_CACHE_MS overrides it, 0 = no sharing). */
const LIVE_CACHE_MS = 10 * 1000;

/** Statuses that are left out of every total (the same two the weekly Report tab leaves out). */
const EXCLUDED_STATUSES = ['NA', 'Not in Scope'];

module.exports = { AUTO_TYPES, AUTO_TYPE_KEYS, DEFAULT_SECTIONS, LIMITS, SETTINGS_KEY, DEFAULT_SETTINGS, CATCH_UP_MS, FIRST_CHECK_MS, CHECK_EVERY_MS, LIVE_CACHE_MS, EXCLUDED_STATUSES };
