# Infrastructure Inventory Management Tool

IT asset inventory platform built with React (Ant Design 5), Node.js/Express and PostgreSQL. It combines four asset inventories, a decommission lifecycle, VMware vSphere and Proxmox VE discovery, a VMware-to-Proxmox migration tracker, and Tenable, Nessus, ManageEngine and Microsoft Teams integrations in one application.

## You design the pages

Nothing is pre-built. There are no fixed "Assets", "Servers" or "Beijing" screens: every page in the menu is one an administrator created in **Admin → Page Designer**, laid out exactly as they want it. Two kinds of page:

| Kind | What it is |
|---|---|
| **Records page** | Holds its own data. You choose its **fields**, then arrange the **form** (sections, 1 to 3 columns, field widths, conditional fields) and the **table** (which columns, in what order, widths, filter drop-downs, default sort) by dragging. |
| **View page** | A table that pulls rows from whichever records pages you tick, for example **All records**. Columns can map differently named fields (`server_name` on one page, `device` on another) into one column. Read-only; clicking a row opens it on its own page. |

**Field types:** text, long text, number, yes/no, date, choice list (custom options or a shared Dropdown Master list), **IP address** (IPv4 `x.x.x.x`, e.g. `192.168.1.1`, validated in the form and on the server) and password (AES-256-GCM encrypted, never returned, reveal is permission-gated and audited). On first start after upgrading, existing fields whose meaning is *IP address* are converted to the IP address type once; change one back in the designer if you need free text there (records holding a non-IPv4 value are rejected on their next edit).

**Dependent dropdowns.** A choice-list field that uses a Dropdown Master list can *depend on* another choice-list field, so it only offers the values linked to the parent's current choice (for example OS Version by OS Type). Set it on the Fields tab ("Depends on"), and give each value its **Parent value** in Admin → Dropdown Master. Changing the parent clears the dependent field. Starter `os_version` values for Windows, Linux, VMware ESXi and Proxmox VE are seeded; the OS Version field must use the `os_version` category and the OS Type values must match the parents exactly.

**Form designer.** *Sort by field order* rearranges each form section to follow the order on the Fields tab. Table-layout columns wrap onto the next row instead of running off the edge. Each table column has a **lock** button: a frozen column stays at the left while the table scrolls sideways (frozen columns are always placed first).

**Record form look.** Inputs are rounded pills with a bold label and a leading icon chosen by the field's meaning (IP address: laptop, Asset tag: tag, Department: building, ...) or, failing that, its type. Long text and yes/no switches keep their normal look. The same style shows in the designer's live preview.

**Field meanings.** A field can be given a meaning: Name, Hostname, IP address, MAC address, Asset tag, Status, Operating system, Department, Location, Owner, Patching type or Last patched. Meanings are how features that span pages find the right field without caring what you called it:

| Feature | Uses |
|---|---|
| Duplicate checks (tag and IP unique across *all* pages) | Asset tag, IP address |
| Decommission frees tag and IP; reactivation reclaims them | Asset tag, IP address |
| Tag ranges per department, "Assign tags" bulk action | Asset tag, Department |
| Weekly report, with *NA* and *Not in Scope* excluded | Status, Last patched, OS, Department, Location |
| Reconcile and discovery drift; Tenable, Nessus and Endpoint Central matching | IP address, MAC address, Name, Hostname |
| "All records" automatic column building | any meaning |

**Department Tag Ranges** (Admin) lists each range with its Sort position, Total, Used (live tags on every page), Free, a utilisation bar and an Active switch; inactive ranges are not enforced on asset tags.

Changing a field's meaning later re-maps existing records automatically. Field **keys** are fixed once saved (records already use them).

**How a discovered VM is matched to an inventory record** ("In inventory" on the discovery pages, the dashboards' not-in-inventory count, Reconcile): by **MAC address** first (any of the VM's MACs), then **IP address**, then **name** (the VM's name or its guest host name against the record's Name and Hostname). A name loses its domain only when it looks like a host name: dotted labels ending in a letter-led domain (`web01.lab.local`, `srv01.3m.com`, `web01.lab.local - primary` all match `web01`). A display name whose last dotted part is a number, such as `R80.40-FW-34.102`, is compared whole; a display name that ends in a dotted word (`win2019.core`) cannot be told from a host name and is still cut. A note in round brackets on one side only (`... (cluster ip 33.150)`) is ignored; a note on both sides is a difference (`sql (prod)` and `sql (dev)` are two machines). A VM whose IP is any one of the several a record lists is not drift. A default name (`localhost.localdomain`) never matches. A page designed **without** field meanings is matched through its fields (the ones typed IP or MAC, or called IP Address, MAC Address, VM Name, Hostname, FQDN ...), so its records match too: the address is the field labelled like the machine's own address (or, failing that, the first IP-typed field), never a gateway, DNS server, BMC or "Host IP"; a page with no IP or MAC field at all (an applications list) is not read; a field only fills what the page's own meanings leave empty; placeholder MACs (`00:00:00:00:00:00`) never match. A VM is also matched by its guest host name (the name its operating system reports). A host name that only this VM reports identifies it (a different MAC is a drift note, "MAC differs"); a host name that several VMs report, such as the template's name every clone keeps, matches a record only when the VM and the record do not both have MAC addresses that share none, so adding one clone to the inventory does not make the other clones "in inventory". The VM's own name is matched as before. The tooltip on "In inventory" names the record it was matched to. Test: `npm run test:match` (no database).

### Also included

* **Per-page records**: encrypted password fields, required and unique flags, conditional fields, Excel import with create / merge / error preview, CSV export (never includes passwords), bulk status / tags / delete, soft delete with recycle bin, global search across every field of every page
* **Decommission lifecycle**: immutable log (a database trigger blocks edits and deletes), reactivation refused if the tag or IP was reused meanwhile
* **Migration tracker**: projects start with **no predefined tabs** (add your own, including custom ones), typed custom fields, inline editing, column show/hide and reorder, summary cards, overview, multi-sheet Excel import, sync from VMware discovery
* **Discovery**: vSphere (REST) and Proxmox VE (API token): VM list, dashboard, drift, topology, stale VMs, MAC lookup, scheduled runs, one-click add to **any records page you choose**
* **Integrations**: Tenable report, Nessus agent status with Ansible install (over SSH for Linux and Windows), ManageEngine Endpoint Central (API key or credentials + TOTP), Teams Adaptive Card notifications
* **Administration**: roles and custom roles, per-user page overrides, dropdowns, tag ranges, compliance config, branding, audit log, backup/restore, Swagger at `/api/docs`

### Sign-in, lock screen and profile

* **Login and lock screens** with an animated infrastructure background (nodes, links, data packets; static when the browser asks for reduced motion). The screen **locks automatically after 5 minutes without activity** (also from the user menu → *Lock screen*); the user unlocks with their password, or chooses *Not you? Sign in* to switch account.
* **Light / dark theme**: a toggle in the header (between the date and the profile menu). The choice is remembered per browser and defaults to the operating system setting. Colours come from CSS variables in `frontend/src/styles.css`; use them (`var(--surface)`, `var(--text)`, `var(--muted)`, `var(--border)`) rather than hard-coded greys in new UI.
* **Records open in popups**: *Add / Edit record* is a modal over the same page, with a Sections sidebar that jumps to each card, a footer that shows unsaved changes (Save is disabled until something changes; Ctrl+S saves), a *Valid IPv4* tick on IP fields and, under the Asset tag field, the department's tag range with a **Use next free tag** link; choosing a department fills the Asset tag with that department's next free tag automatically. Clicking a record's **name** (or the eye icon) opens the detail popup: a header with status, *Edit*, copy-link and a ⋯ menu (edit, decommission, recycle bin); **Details** (summary strip for IP, hostname, asset tag, owner and location, then the page's form sections as cards with empty fields collapsed and a password reveal / copy, permission-gated and audited), **Activity** (the record's audit trail) and **Integrations** (matches on IP or name in VMware, Proxmox, Tenable and the Nessus agent flag, only for sources the user may open); *Previous / Next* step through the rows of the current table page.
* **My profile** (`/profile`, user menu → *My profile*, available to every signed-in user) is the Account Settings page: **General** (user name, name, email, company, profile photo up to 800 kB, cropped and shrunk to 256 px in the browser), **Change Password**, **Info** (job title, phone, location, about) and **Notifications** (switches, stored for future use; nothing sends email yet). The header shows the photo and a clock with the date. API: `PUT /api/auth/me/profile` changes only the sections sent; user name and email must be unique.

### Access to designed pages

Each page gets a permission key `page:<address>`. Admin, Asset Manager and Viewer roles can open every page (Viewer read-only); custom roles and per-user overrides can allow or block individual pages. A view page only shows rows from source pages the signed-in user may open.

### Report Builder

**Reports > Report Builder** (`/report-builder`) builds a table, bar, pie, doughnut, line or pivot report from one or more **data sources** and exports it to CSV or Excel. The user picks the sources; each one is offered only if the user may open its page (the Report Builder page itself writes nothing, so Viewers have it too).

* **Pages designed in the Page Designer are sources automatically** (`page:<address>`), read from the database on every request: a new page or field shows up at once, a deleted page disappears. Nothing to register.
* **Built-in pages register one source each** in `backend/src/services/reportBuilder/registry.js` (VMware / Proxmox / Hyper-V VMs, hosts and snapshots, Tenable assets, Nessus and ManageEngine agent status, Migration VMs and hosts, Decommissioned assets).
* **Rows to include**: a source can say what *current* means (a designed page: not decommissioned; a discovered VM or host: seen in the last discovery run, not a Proxmox template, the rule of the dashboards and the Topology tab; agent status: the record is not decommissioned). The user switches between Current, Former and All; deleted records (Recycle Bin) are never included.

**You add a coded page** (a new key in `PAGES`, `backend/src/config/pages.js`): edit `registry.js` and do one of these, then run `cd backend && npm run test:reports`, which fails with instructions until you have (it needs no database):

1. Add a source to `BUILTIN`: `key`, `label`, `group`, `description`, `access` (the page key), `from`, `where` (`['TRUE']` if none), optional `scope: { current, former }`, `fields` (build each with `text()`, `num()`, `date()`, `dt()` or `bool()`, which cast the SQL to the field's type), `defaultColumns` and `identity` (SQL that is unique per row). Reuse the field keys of the other sources for the same idea (`name`, `hostname`, `ip`, `mac`, `os`, `host`, `power_state`, `server` ...) so sources combine in one report. A source that reads records of other pages (agent status, decommission log) sets `pageGate` so a user only gets rows of pages they may open.
2. Or add `'<page key>': 'why'` to `NOT_REPORTABLE` (settings, a summary calculated from other sources, a live external API).

After adding a source, check its SQL against a **throw-away database**: select every field `FROM <from> WHERE <where>` with `LIMIT 0`, then again with a few rows.

**Security rules** (`npm run test:reports` checks the column whitelist and the designed-page rules):

* A source is a **whitelist** of columns. Never list a password, token, secret, credential, iDRAC, `asset_snapshot`, raw JSON (`raw`, `custom`, `data`, `secrets`), login or discovery-server address column; the engine never does `SELECT *`.
* Everything in a source is a constant written in code. Users only ever supply values, and those go to PostgreSQL as `$n` parameters (`ILIKE` patterns escape `% _ \`). A designed page only inlines its integer id and field keys that passed the Page Designer's key check.
* A designed page's **password** fields (and suggested-hostname fields) are never reportable. So are text fields whose name or label looks like a credential (password, secret, token, API key ...).
* A bad value in a designed page (a number that is text, the date 2024-02-30) becomes empty, never an error.
* A user needs the source's page (`access`) to use it; one they cannot open is left out of the list and answers 403. Exports are audited (counts only, never values), the CSV and Excel files neutralise spreadsheet formulas, and a report runs in a transaction with a 30 s statement timeout.

### Import Records (Administration)

**Administration > Import Records** (`admin-import-records`) fills in the missing items of an existing records page from an Excel or CSV file, matched by **IP address**. Choose the target list (every records page you may open is shown, read live, so a page designed later appears by itself; the last choice is remembered), attach an `.xlsx` or `.csv` (up to 10 MB and 5000 rows; an old `.xls` cannot be read and must be saved as `.xlsx` first) and press **Verify Data**. The file headings are mapped to the page's fields automatically (case, spaces, punctuation and common names such as IP, Host Name, OS or Dept are ignored); any mapping can be changed or a column skipped.

* **Verify writes nothing.** Each row is **New** (the IP is on no active record), **Update** (the IP is on this page: only its empty fields are filled; a stored value or password is never overwritten, and with the checkbox ticked the fields that differ are listed), **Up to date**, **Elsewhere** (the IP is on another page: use Asset Transfer) or **Invalid**, with the reason.
* Tick rows and press **Import Selected**, or **Import to <list>** for every New and Update row. Every row is checked again when you import, one that fails is skipped without stopping the others, one audit entry (counts and file name, never values) is written, and a CSV of the skipped rows can be downloaded. Passwords in the file are encrypted like any other password and never shown.
* Importing needs write permission and the page key; a read-only user sees the page but cannot attach or verify. Test: `npm run test:record-import` (see Tests).

### Asset Transfer (Administration)

**Administration > Asset Transfer** (`admin-asset-transfer`) moves records from one Records page to another, keeping every detail. Choose **From** and **To** (listed live; the same page cannot be both; the arrow swaps them), search by name, hostname, IP, tag or any text value, optionally filter by Location, tick records (or "Select all N matching", at most 1,000 per transfer) and press **Transfer**.

* **A transfer is a move, not a copy:** the same record keeps its id, creation data, history and Migration & Discovery link. Every value and password travels as stored (passwords stay encrypted and are never shown, so no password-viewing right is needed).
* **Fields are matched** by role, then key, then label; a value is converted only when that loses nothing. A value with no field on the target stays in the record under its original key (not shown on the target page); one that came from a field with a role (OS, Location ...) finds the field of the same role again on a later page, so moving the records back, also by way of other pages, restores them.
* **The preview writes nothing.** It lists how many records will move and which are blocked and why (a required field left empty, a unique value already used, an asset tag outside its department range, a value that cannot be converted), the mapping, the fields with no match and warnings (for example a password with no password field on the target, which moves with the record but cannot be viewed there). Blocked records stay where they are.
* Each move shows as "Transferred from X to Y" on the record's Activity tab, with its earlier history copied across (marked `carried_over`, so they can also appear in Administration > Audit Logs), and as one summary entry in the audit log. A hypervisor host moved to a page that does not recognise it has its discovery switched off (the preview warns first); nessus and ManageEngine agent status rows follow the record.
* API under `/api/asset-transfer`. Needs write permission and the page key. Test: `npm run test:asset-transfer`.

### Weekly Report: Pivot Table tab

The Weekly Report page has four tabs (the last two are described in the next section). **Report** is the existing weekly report, with one live card under it for every saved table that has "Show on Report page" ticked. **Pivot Table** counts the records of any records pages by one or two fields, with filters:

* **Rows**, **Columns** (optional), the swap button, **Count** or **% of all**, **Include decommissioned**, **Reset**, and CSV / Excel export. Leave **Inventory** empty for every records page you may open, or choose some; a page created later is included by itself.
* **+ Add filter** adds a field with its values (counts shown): the values of one filter are OR-ed, the filters are AND-ed. A date field groups by month by default, with Day / Week / Month / Quarter / Year to choose. **Percentage = [columns] divided by [columns]** adds a % column.
* A pivot shows at most 500 rows and 30 columns; the totals still count every record, and the exported file adds an **All other rows** row / **All other columns** column so it still adds up. A field that is long text on any chosen page is not offered.
* **Saved tables** are shared with everyone who has the Weekly Report page. Anyone with the page can run and export; saving needs write permission, and only the creator or an admin may change or delete one. They live in `weekly_pivot_tables` (created at start-up); a database dump includes it, the CSV backup does not. Test: `npm run test:weekly-pivot`.

### Weekly Report: Weekly Status Report and Update Weekly Status tabs

Two more tabs on the Weekly Report page produce the team's weekly status report (a banner, four KPI tiles and a numbered table of sections) and keep a copy of it for every week.

* **Weekly Status Report** shows the report. The **snapshot** drop-down starts on **Current (live)** and lists every saved week; choosing one shows the report exactly as it was saved. The **Assets** check-boxes (one per records page you may open) filter the Assets, Patching and Nessus tables to the chosen pages; none ticked means all. Each section carries a tag: **Auto** (figures computed by the tool) or **Manual** (text typed by the team; empty shows *No content yet.*).
* **Update Weekly Status** (only for users with write access) is where the team edits it every week: the text of every section, and the list of sections itself (add a manual section or an auto section of one of the four kinds, rename, reorder, delete). For an auto section the text is shown as notes under the figures. The 15 default sections are created once, empty; deleting them all is never undone by a restart. The same tab holds the schedule settings and **Save snapshot now**.
* **Manual text** is a safe mini mark-up: `- ` / `* ` / a bullet character starts a bullet, `1. ` / `1) ` a numbered item, `## text` a bold sub-heading, `**text**` bold, `http(s)://...` becomes a link, a blank line separates paragraphs. Nothing is interpreted as HTML.
* **Saved automatically every Wednesday.** By default the report is saved on **Wednesday at 17:00** (settings: enabled, day, hour, report title, team label). The schedule uses the **local time zone of the server** (the machine or container the backend runs on), not the browser's. The server checks 30 seconds after start and then every 30 minutes: if the most recent slot is at most 24 hours old and nothing is saved for that date yet, it saves one (so a restart shortly after the slot still catches up, and a fresh install never invents last week's report). A snapshot is never overwritten by the automatic save and an older week is never replaced by anything. **Save snapshot now** saves a copy dated today (the server's date, which the page reads from the server). Two things follow from "never overwritten", and the page says both: a report saved by hand earlier on the day of the slot takes that date, so the automatic save of that day is skipped (the schedule line then reads *It will be skipped...*, the server log says so once, and **Save snapshot now** warns you before the slot); and an automatic report that an administrator deleted is not made again (without this the next check, within 24 hours, would save it again with the current figures). Deleting a report saved by hand does not stop the automatic one. **Replacing** a report that already exists for today removes a saved report, so, like deleting one, it is for administrators only (everybody else is told and nothing is sent); the audit log names the report that was replaced (id, how and when it was saved, by whom).
* **Snapshots** are immutable and kept for good; only an administrator can delete or replace one. A snapshot stores the sections as they were (later edits and deletions do not change it) and the raw figures per records page, not the finished report: the report is computed again for whoever opens it, so a user never sees a page they cannot open, even in an old snapshot. The tables are `weekly_status_sections` and `weekly_status_snapshots` (created at start-up; a database dump includes them, the CSV backup does not). API under `/api/reports/weekly-status` (needs the Weekly Report page; every change also needs write permission); the audit log records ids and sizes, never the text.
* **The auto figures** (everything counts only records that are not deleted, not decommissioned and whose status is not *NA* or *Not in Scope*; that is the scope):
  * *Assets*: **active** = status *Active*; **percent** = active / scope; by location (blank = *Unspecified*). Pending lines: **no password info** counts records of pages that have a password field when none of those fields holds a value; **missing hosted / hypervisor details** counts *Active* records of pages that have a Host / Hosted On / ESXi Host field when it is empty; **name conflicts** counts records matched to a VMware / Proxmox discovered VM (as Reconcile matches them) whose OS host name shares no name with the record's name or host name. A line is left out when no page has the field. A field that the page designer shows only under a condition ("show when ...") is counted only for the records it is shown for: a record whose password field is hidden, or whose Hosted On field is hidden, is not "missing" it.
  * *Applicable* (Patching and Nessus) = Windows and Linux servers only (not ESXi / Proxmox hosts or appliances), as the agent pages decide.
  * *Patching*: **managed** = the ManageEngine agent is installed or healthy; **waiting** = applicable but not checked yet; **percent** = managed / applicable. The state comes from the tool's own checks (Software status), and from Endpoint Central (matched on MAC, then name, then IP) when it is configured and answers within 15 seconds; otherwise silently from the checks. The location and department tables count applicable assets by patching type, as found in the data.
  * *Nessus*: **installed** = the agent is installed and the last check had no error; **percent** = installed / applicable; one column per records page; *of which: powered off* is the applicable assets whose status is *Inactive* and is not added to the total.
  * *Migration*: every active migration project, with VMs migrated / remaining, hosts fully migrated, and a line per source tab. The migration KPI is hosts fully migrated / hosts, over the active projects.
  * A section whose page you cannot open (Nessus status, Software status, Migration, or every records page) shows as restricted and its KPI is left out.
* **Load.** Counting every record takes about a second on 50,000 records, so the figures of the live report are counted once and shared by everybody for 10 seconds (requests that arrive meanwhile wait for the same count; what each person may see is still worked out per person). `WEEKLY_STATUS_CACHE_MS` in `backend/.env` changes it (`0` counts on every request). A saved week is always counted at the moment it is saved.
* Tests: `npm run test:weekly-status-pure` needs no database or server; `npm run test:weekly-status` is end-to-end (see Tests).

## Stack

React 18 + Vite + Ant Design 5 · Node.js 20+ + Express 4 · PostgreSQL 14+ · ExcelJS · node-ssh · AES-256-GCM via Node `crypto` · bcrypt · JWT (HS256)

## Quick start (development)

```bash
# 1. Database
createdb infrastructure_inventory

# 2. Backend
cd backend
cp .env.example .env        # set DB_HOST / DB_PORT / DB_NAME / DB_USER / DB_PASSWORD, JWT_SECRET, ENCRYPTION_KEY, SUPERADMIN_*
npm install
npm run dev                 # http://localhost:4000  (creates every table on first start)

# 3. Frontend (second terminal)
cd frontend
npm install
npm run dev                 # http://localhost:5173  (proxies /api to :4000)
```

Generate secrets with `openssl rand -hex 32` (one each for `JWT_SECRET` and `ENCRYPTION_KEY`; the encryption key must be exactly 64 hex characters). The superadmin account is created on first start from `SUPERADMIN_EMAIL` / `SUPERADMIN_PASSWORD`.

> **Back up `ENCRYPTION_KEY`.** Stored asset passwords, iDRAC passwords, API tokens and the Teams webhook cannot be decrypted without it.

Schema is applied automatically on every start (`backend/src/bootstrap/ensureSchema.js` runs the idempotent files in `db/`). You can also apply them by hand with `psql -f db/schema.sql` etc.

### Production (single port)

```bash
cd frontend && npm ci && npm run build      # outputs frontend/dist
cd ../backend && npm ci --omit=dev && NODE_ENV=production node server.js
```

The backend serves the compiled UI and the API on `PORT`. For systemd and nginx see `deploy/`.

### Database connections and error references

Optional variables in `backend/.env` (the defaults suit a normal install): `DB_POOL_MAX` (most database connections this process opens, default 20; keep the total of every program that uses the database below PostgreSQL's `max_connections`), `DB_CONNECT_TIMEOUT_MS` (how long a request waits for a free or a new connection before it fails with a clear error instead of hanging, default 10000, `0` waits forever) and `DB_IDLE_TIMEOUT_MS` (how long an unused connection is kept open, default 30000). When the database drops a connection for a moment (a restart, a network blip) the server is not stopped by it: a read is repeated once, a write never is, and the user sees "The database connection failed for a moment. Please try again." (HTTP 503 with `Retry-After`; the screens also repeat a failed read by themselves up to twice). Every other unexpected error answers "Internal server error (ref a1b2c3)". The six-character reference is also written in the server log as `[error] ref=a1b2c3 METHOD URL user=<id> : <stack>`: to find the cause of an error a user reports, run `sudo journalctl -u inventory-backend -n 200 --no-pager | grep "ref=a1b2c3"` (add `-A 15` to see the stack; raise `-n` for an older error). Other log lines to look for: `[db] pool saturated: total=.. idle=.. waiting=..` (requests are queueing for a connection; at most one line per 30 seconds), `[db] transaction connection error`, `[unhandledRejection]` (logged and ignored) and `[uncaughtException]` (logged, then the process exits and systemd restarts it). `npm run test:db` tests this; its parts that need a database and a running server run only when `TEST_DB_NAME`, `BASE_URL`, `TEST_EMAIL` and `TEST_PASSWORD` name a **throw-away** database and the server running on it.

## Tests

`backend/test/smoke.test.js` is an end-to-end API suite (19 scenarios). It designs its own pages through the API first, then exercises RBAC, page-design validation, cross-page uniqueness, encryption, the combined view, the decommission lifecycle, import, migration, reports, backup and page deletion. Run it against a **throw-away database**:

```bash
cd backend
RATE_LIMIT_LOGIN=1000 npm run dev &        # the suite logs in many times
BASE_URL=http://localhost:4000 TEST_EMAIL=you@example.com TEST_PASSWORD='...' npm test
```

`e2e/designer.mjs` is a browser test (Playwright) that designs pages by clicking and dragging: fields, form layout, table layout, saving, adding records, and building an "All records" view. It needs a **fresh** database; see the header of the file.

The Report Builder has two suites. `npm run test:reports` (`test/report-sources.test.js`) needs no database: it fails when a page key is added to `PAGES` without a report source or a `NOT_REPORTABLE` reason, and checks the column whitelist. `npm run test:reports:e2e` (`test/report-builder.test.js`) is end-to-end: roles and users, designed pages (a password field, bad dates, formula-looking text), discovery / Tenable / Nessus / migration / decommission rows, every filter operator, every visualization and aggregate against an independent computation, injection attempts, scope counts, paging and the CSV / Excel exports. Start the server on a **throw-away database** (and raise `RATE_LIMIT_STRICT`: exports are rate limited), then `BASE_URL=http://localhost:4000 TEST_EMAIL=you@example.com TEST_PASSWORD='...' TEST_DB_NAME=inv_reports_test npm run test:reports:e2e`. `TEST_DB_NAME` must be that database (it must start with `inv_` or `test`); without it only the API part runs, and the suite plants rows in the database it names.

Import Records, Asset Transfer, the Weekly Report pivot and the Weekly Status report each have an end-to-end suite (`npm run test:record-import`, `npm run test:asset-transfer`, `npm run test:weekly-pivot`, `npm run test:weekly-status`). They create pages, users and records through the API, so run them only against a server on a **throw-away database**: `BASE_URL=http://localhost:<port> TEST_EMAIL=<superadmin> TEST_PASSWORD=<pw> TEST_DB_NAME=inv_<throwaway> npm run test:asset-transfer`. Each skips itself unless all four variables are set, and refuses a database name that does not start with `inv_` or `test`.

## Roles

| Role | Access |
|---|---|
| Superadmin | God access: every page, write access and password reveal, whatever the role settings say. A **hidden account**: never listed in Users, User Page Control or Roles (not even to itself), and cannot be edited, deleted or assigned through the UI or API. Created at startup from `SUPERADMIN_*`; it manages its own name and password on the profile page |
| Admin | Everything except superadmin management |
| Asset Manager | All operational pages, read/write; no Administration pages |
| Viewer | Read-only inventory, discovery, migration, reports |
| Custom roles | Pick pages and whether the role can change data |

**Editing roles** (Admin → Roles): every role has an *Edit* button. Custom roles are fully editable. **Asset Manager** and **Viewer** can be customised (pages and *can change data*, stored in `builtin_role_overrides`) and put back with *Reset*; once customised, pages designed later must be ticked by hand. **Admin** and **Superadmin** are fixed so nobody can be locked out. A custom role cannot be deleted while users still have it.

Per-user overrides (User Page Control) can force a page on or off and grant `can_view_passwords`. Access is re-read from the database on every request, so revoking takes effect immediately.

## Security notes

* Passwords: bcrypt (12 rounds); strength rule 8+ chars with upper, lower and digit; login limited to 20 attempts / 15 min / IP (`RATE_LIMIT_LOGIN` overrides for tests), password change 5 / 15 min
* Asset, iDRAC, Endpoint Central, Nessus key and Teams webhook secrets are AES-256-GCM encrypted at rest and never returned by the API; reveal endpoints are audited and gated by `can_view_passwords`
* Helmet + CSP, explicit CORS allow-list, parameterised SQL everywhere, express-validator on routes, upload extension + MIME allow-list and size limits, generic 500s in production
* Branding logos accept PNG/JPEG/WebP only (SVG can carry script)
* Nessus and ManageEngine agents apply to Windows and Linux assets only: VMware ESXi and Proxmox VE hosts and appliances (an OS type that says "appliance", or a records page whose name does) are "not applicable" (no install or verify, left out of the coverage figures)
* ManageEngine setup files are uploaded per location in ME Status > Install settings (Linux: `UEMS_LinuxAgent.bin` + `serverinfo.json`, Windows: the location's `.exe`) and replaced the same way when a new version is released. They are copied to the asset, then installed from there. They are kept in `var/agent-files/me/` (`AGENT_FILES_DIR`); the current and the previous version of each file are kept. Paths set in older versions keep working until a file is uploaded
* Nessus on Linux is installed with Tenable's one-line command (`curl ... sensor.cloud.tenable.com/install/agent?name=${HOSTNAME}&groups=...| bash`, curl installed first when missing). The linking key reaches curl on standard input, never in a command line or log. On Windows the Setup file (.msi, or an .exe with its silent-install arguments set in the same dialog) is uploaded in Nessus Agent Status > Install settings and replaced there when Tenable releases a new version; it is kept in `var/agent-files` (`AGENT_FILES_DIR`). Behind nginx, `deploy/nginx-inventory.conf` allows 300 MB for that one upload; the systemd unit must be able to write `var/`
* Nessus install runs `backend/ansible/nessus_agent.yml` with the login saved on each asset's own record (nobody types a password). The password is decrypted server-side for the run, passed in a 0600 temp vars file that is deleted afterwards, scrubbed from logs, and every use is audited. Linux SSH host keys are pinned on first use (`var/nessus_known_hosts`); settings are validated before they reach Ansible
* A change to a record on Virtual Env. Records follows to Migration & Discovery by its OS Type (`discoveryRegistrationService`): a record is registered in the discovery page of its OS Type; when the OS Type changes the server on the old page is switched off and detached (`record_id` emptied, `detached_record_id` remembers the record) and the host is registered on the new page; a record that is no longer a hypervisor, or is deleted (also in bulk) or decommissioned, has its server switched off the same way. Setting the OS Type back, restoring the record from the Recycle Bin or reactivating it switches the same entry on again (no second one), and so does "Add servers from existing records". The server also follows the record's name (unless someone renamed it), ESXi <-> vCenter, and an IP address change, and is discovered again at once. The saved login only goes to a new address with somebody who may be trusted with it: the save that changed the address by a user who may view passwords (the record's login goes along; a superadmin also moves a server that keeps its own login or signs in with an API token), or the password typed in that save. An address that was changed earlier (the save could not apply it, or the user could not reach that page) is applied by the automatic catch-up when the audit trail says a user who may view passwords changed it (not after a later spreadsheet import), and by "Add servers from existing records" when pressed by a user who may view passwords. An address changed by anyone else waits for one of those. A server that was added by hand, not from a record, is never touched. Switching off needs no access to the discovery page; registering and switching on do for a user who saves a record.
  **Automatic catch-up:** a save registers its record only through that one request. So that nothing stays missing (the editor had no write access to the discovery page, the record was saved before this existed, an import or another tool changed it), `autoRegister` goes over the hypervisor records by itself 30 seconds after start-up and every `DISCOVERY_AUTOSYNC_MINUTES` (default 10, `0` = off). It acts without any rights of its own: a stored password is copied only when the user who last **saved the record in the form** (the audit trail, not `updated_by`, which bulk actions also set) may view passwords (superadmin or the permission, and still active); otherwise the server is added **disabled** with "Login missing" and an administrator finishes it with "Add servers from existing records". An address is never moved by it. The first pass (and the first one after the rules of registration change, `AUTO_RULES`) looks at every hypervisor record, later ones only at the records edited since the previous pass (kept in `app_settings.discovery_autosync`), so a server that somebody removed on purpose stays removed until its record is edited again; servers of deleted, decommissioned or no-longer-hypervisor records are switched off on every pass. Additions are audited as "system (automatic sync)". A record that is not reflected (no IP, another server owns the address, its node is already read by another Proxmox server) is written to the log as `[discovery] automatic sync, not reflected: ...` and listed by the "Add servers from existing records" result; a Proxmox node named `pve` (the installer default) is never taken for another host's cluster node.
* Windows Hypervisor (Hyper-V) discovery reaches a host over SSH when its port 22 answers, otherwise over WinRM (HTTPS 5986, then HTTP 5985, NTLM login). WinRM needs `pip install pywinrm` on the server that runs Ansible; a host with neither answering is reported at once with what to start (OpenSSH Server, or `winrm quickconfig`) and the firewall port to open. WinRM accepts the self-signed HTTPS certificate Windows creates and, over plain HTTP, protects the payload but not the NTLM handshake: set `HYPERV_WINRM_VERIFY_CERT=true` to check the certificate and `HYPERV_WINRM_HTTP=off` to refuse HTTP (both in `backend/.env`). Current Ansible needs PowerShell 5.1 on a Windows target, so a host with less answers "Ansible requires PowerShell v5.1" (or fails with "Module result deserialization failed"). Such a host is read again in **compatibility mode**: `backend/ansible/hyperv_discover_compat.yml` copies `hyperv_discover_compat.ps1` to the host and runs it with `ansible.builtin.script`, which uses none of the Ansible Windows modules, so the host needs only PowerShell 3.0 and the Hyper-V module. It happens by itself after one of those two answers (the server then remembers it: `compat_mode`, shown as a tag on the Servers tab), or by hand with the Compatibility mode switch on the server. The permanent fix is to install PowerShell 5.1 (Windows Management Framework 5.1) on the host and turn the switch off. Keep the inline script of `hyperv_discover.yml` and `hyperv_discover_compat.ps1` in step.
* `pg_dump` receives the DB password through its environment, not the command line
* CSV backups exclude password / token / hash columns; use the database dump for a complete restore

## Known limits (read before relying on it)

**Page design**

* Only one field per page can have a given meaning, and password fields cannot have one.
* Field keys cannot be renamed after saving. Removing a field hides it; the stored values stay in the records.
* Deleting a page deletes its records (you must type its address to confirm, and it must not feed a view). The decommission log is kept.
* Write access is global per role (read-only vs can change data), not per page; page access can be granted or blocked per page.
* There is no migration from the four fixed inventories of the earlier scaffold: this build starts empty. Import existing data into pages you design.
* The designer uses native browser drag-and-drop; every drag also has a button alternative (arrows, remove) for keyboards.

**Integrations**


These were verified by running the code against PostgreSQL and a real browser, but **the integrations could not be tested against live third-party systems** from the build environment:

* **vSphere** discovery uses the vSphere Automation REST API (vCenter / ESXi 7.0U2+). That API does not expose **snapshots**, so VMware snapshot data is not collected (the page says so). Guest IPs need VMware Tools. Host capacity and usage (ESXi Utilization) come from the vSphere SOAP interface with the same login. **ESXi Utilization** lists every ESXi host of Virtual Env. Records (an ESXi record that discovery has not reached is listed as "not discovered" with the reason, and a line at the top reconciles the count) plus every other discovered host; the same host seen through vCenter and as a standalone server is one row. A host is tied to its record by its addresses first (a standalone server's address, the host's own VMkernel addresses read at discovery), then by name; a default name such as localhost.localdomain is never used to match, and the page works even when Virtual Env. Records gives its fields no roles. A discovered host: one that reports no capacity (disconnected, or the account may not read host hardware) is listed under "Hosts without capacity data" with the reason, and the "VMware servers" panel shows how each server stands (never discovered, switched off, failed, capacity missing). **Refresh from servers** (users who can write and open VMware Discovery) registers the ESXi / vCenter inventory records that are not a discovery server yet and runs the VMware discovery on every enabled server; the nginx `proxy_read_timeout` of 300 s bounds how long that can take.
* **Endpoint Central**: endpoint paths and field names follow the public v1.4 REST API but vary between builds, and the credential/TOTP handshake is implemented from the documented flow. Expect to adjust `backend/src/services/endpointCentralService.js` once you test against your server.
* **Proxmox**: written against the documented `/api2/json` endpoints with API-token auth; guest IPs need the QEMU guest agent. **Host IP Address** (Filled tab): discovery also reads each node's IPv4 address into `proxmox_nodes.ip_address` (`ip_from` says where it came from), in this order: the management interface of `GET /nodes/{node}/network` (an interface that is up: the one with a gateway, else `vmbr0`; no guess among the other interfaces, which could be a storage network), then the node's entry in `GET /cluster/status` (the cluster link address, which can differ), then the server's own address when it is an IPv4 literal and the server has a single node; a Datacenter Manager tries `/pve/remotes/{remote}/nodes/{node}/network`, then the address its remote was added with (`GET /remotes/remote`) when the remote has a single node (written against the PDM source, not yet run with a real login). Only IPv4 literals count (no IPv6, loopback or link-local). It is best effort: a login that may not read those routes just leaves the IP empty and never fails a discovery, and a node whose address cannot be read this time, or only from a source further down that list (node network, then remote config, then cluster status, then server address), keeps the last one it had for up to 14 days (`ip_at` is when it was last read); changing a server's host or port clears them. The first discovery after the update fills it. On the Filled tab the host's IP is, in this order, the host name when it is an IPv4 address, the IP of the host's inventory record (your record wins over the discovered address), the address read from the node, then the server's address when the server is the host (a server with a single node, counted from the nodes discovery read, never a Datacenter Manager); the `host_ip_from` of each row says which, and `host_ip_via` says which route an address read from the node came from (`node network`, `cluster status`, `remote config` or `server address`; a `cluster status` address is the cluster link and can differ from the management one). Add to inventory prefills the Host IP with the address shown, whichever route it came from (`host_ip_via` is in the same response). Run the unit tests with `npm run test:proxmox-host-ip` in `backend/`.
* **Proxmox Datacenter Manager (PDM)** can be added as a Proxmox server (port **8443**, not 8006). When `/cluster/resources` answers 404/501 (a PDM has no such route) discovery switches to the PDM API: login (ticket cookie) or `PDMAPIToken=<id>:<secret>`, guests from `/resources/list` plus each guest's `config` and `snapshot`; the same VMID can exist on two remotes, so VMs are keyed by (server, remote, vmid, type) and the Host column reads "remote / node". A remote that is unreachable is reported in the server's last error while the others are stored. The PDM has no guest-agent route, so guest IPs come only from LXC static addresses. Written against the PDM source and a probe of a live PDM's unauthenticated endpoints; not yet run with a real login.
* **Topology tab** (VMware, Proxmox, Windows Hypervisor) is a table: one row per discovery server (address, user, port, status Idle / Running / Error / Disabled / Never run, last discovery, hosts, VMs, model, CPU / RAM / Disk usage, uptime, schedule) that opens into its hosts (VMs by power state and the same figures per host). It is read from the last discovery (`backend/src/services/topologyService.js`, `GET /:type/topology`): VMs not seen in the last run and Proxmox templates are not counted, a datastore shared by several hosts counts once on the server, the server's CPU / RAM are the summed usage of the hosts that reported, its uptime is the shortest of its hosts, and a host that reported nothing shows a dash. Model and uptime are read at discovery (VMware: `summary.hardware.model` / `quickStats.uptime` into `vmware_host_stats`; Proxmox: `/nodes`, `/nodes/{node}/status`, `/nodes/{node}/storage` into `proxmox_nodes`, and its "model" is the **CPU model** because the Proxmox API has no hardware model; Hyper-V: `Win32_ComputerSystem` / `Win32_OperatingSystem` / `Win32_LogicalDisk` through the playbook and the compatibility script into `hyperv_host_info`, and the Port column is how the host was reached, "SSH 22" or "WinRM 5986"). A server shows these figures after its next discovery; reading them is best effort and never fails a discovery. "Running" means a discovery of that server is in progress in this backend process (`discoveryRunning.js`).
* **Teams**: sends Adaptive Cards in the Workflows-webhook format; verified that a dead webhook never slows or breaks the triggering request, not against a real channel.
* **Endpoint Central page** has four tabs: *Computers* (live and agent-install status, last contact, remote office and custom groups, filtered and paged on the server), *Custom groups* (every group, its members, and a background sync), *Staged* (computers waiting for approval, marked Found / Not found in our records) and *Software inventory*. It only reads from Endpoint Central. EC allows 30 group and staged calls a minute and then locks for 5 minutes, so those calls go through a throttle (`EC_GROUP_CALLS_PER_MIN`, default 25), a group is re-read only when its modified time changed, and responses are cached for 60 s. Members of dynamic groups are computed by EC and are not copied: only the rule is shown. Run the fake-EC tests with `npm run test:ec` in `backend/` (they use a throw-away database).
* **ME Status** (formerly Software Status, same address `/software-status`) lists every registered asset by location with its ManageEngine agent state from Endpoint Central (falling back to our own last check when Endpoint Central does not know the asset), and installs the agent with `backend/ansible/me_agent.yml`. Under *Install settings* each location gets its own setup files on this server: Linux needs `UEMS_LinuxAgent.bin` and `serverinfo.json`, Windows one `<Location>_Agent.exe`. Install creates the destination folder on the asset, copies the files there, then runs the installer from it. Same logins, SSH transport and requirements as the Nessus install. The agent-present check looks for `/usr/local/manageengine/uems_agent` (Linux) and `...\ManageEngine\UEMS_Agent` under Program Files (Windows), and the default Windows argument `/silent`: confirm both against your agent build.
* **Nessus install** is untested against real hosts. The backend server needs `ansible-playbook` (ansible-core with the `ansible.windows` collection), `sshpass` for password logins (set `ANSIBLE_PLAYBOOK` if `ansible-playbook` is not on PATH). Windows targets are reached over SSH, not WinRM: they need the *OpenSSH Server* feature running on port 22 with password login allowed for an administrator account; the Windows MSI is not downloaded but copied from a shared path on the backend server (Install settings → *Windows MSI path*) into a destination folder that is created on the box, and installed from there. Under Nessus Agent Status → Install settings set the package URLs, manager, linking key, and which record fields hold the login (defaults: `ssh_username` / `ssh_password`). Jobs are held in memory, so run a single backend instance.
* Scheduled discovery/backup run in-process (checked every minute). Run a single backend instance, or move them to cron if you scale out.
* Menu order and migration column preferences are stored per browser (`localStorage`), by design.

**Not yet verified**

* The newest UI work (profile page, record popups, pill fields, light/dark theme, Roles and Tag Ranges tables) was written without a frontend build or browser run, and the smoke test was not re-run after the superadmin and roles changes. Run `npm install && npm run build` in `frontend`, then `npm test` in `backend` against a throw-away database, and check each screen in both themes before relying on it.

## Layout

```
backend/   server.js, src/{bootstrap,config,controllers,middleware,routes,services,utils}, test/
frontend/  src/{api,components,context,pages,utils}; pages/Admin/Designer is the page designer
e2e/       browser test of the designer (Playwright)
db/        schema.sql, vmware_schema.sql, proxmox_schema.sql, tenable_schema.sql, vmware_asset_edits.sql
deploy/    inventory-backend.service, nginx-inventory.conf
```

## Upgrading

Schema changes are applied automatically on start, so restart the backend after pulling. Recent additions: `users` (user name, company, photo, profile), `dropdown_values.parent_value`, `department_tag_ranges` (sort order, active flag) and the `builtin_role_overrides` table; starter dropdown lists (including OS versions) are seeded once, on a brand-new database only, so deleting a value or a whole list in Dropdown Master sticks and existing IP-meaning fields are converted to the IP address type once.

```bash
git pull
cd backend && npm ci --omit=dev
cd ../frontend && npm ci && npm run build
sudo systemctl restart inventory-backend      # schema changes apply automatically
```
