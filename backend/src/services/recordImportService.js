// Import Records (Administration): add the MISSING items of existing records pages from an Excel / CSV file.
//
//  * The file is matched to the records of the chosen page BY IP ADDRESS (the field with the "IP address" role, or the page's IP-type field).
//      NEW        no active record has that IP anywhere                      -> the record is created
//      EXISTS     an active record of the TARGET page has it                 -> the record is updated: only its EMPTY fields are filled (a value is never overwritten)
//      ELSEWHERE  an active record of ANOTHER page has it (IPs are unique)   -> cannot be imported here (Asset Transfer moves it)
//      INVALID    no IP, a repeated IP in the file, or a value the page itself refuses (required, type, tag range, unique ...)
//  * Verify writes nothing. Commit re-reads the same file, re-checks every selected row against the database inside one transaction, and saves each row in
//    its own SAVEPOINT: a row that fails is rolled back on its own and reported; the others are kept. A row is never half written.
//  * The record rules are the ones of the per-page importer: the engine exported by recordController (pick / finalize / insertRecord / updateRecord and the
//    uniqueness checks) is used as it is, so a record saved here is exactly one the page's own form would accept.
//  * A password is encrypted by the engine, never returned, never compared with the stored one, and only set when the record has none.
const path = require('path');
const ExcelJS = require('exceljs');
const db = require('../config/db');
const { pageKey } = require('../config/pages');
const { ROLE_LABELS, promote, roleKeys } = require('./pageService');
const { validateTag } = require('./tagRangeService');
const registerDiscovery = require('./discoveryRegistrationService');
const { audit } = require('./auditService');
const meAgent = require('./meAgentState');
const { bad } = require('../utils/httpError');
const { engine } = require('../controllers/recordController');

const MAX_BYTES = 10 * 1024 * 1024;
const MAX_ROWS = 5000;               // data rows under the headings
const MAX_COLS = 200;
const HEADER_SCAN = 10;              // the heading row is looked for in the first rows of the file
const MAX_UNZIPPED = 250 * 1024 * 1024;
const LOCK_KEY = 7340112;            // pg advisory lock: two imports never write at the same time
const CHECK_PARALLEL = 6;            // database checks of Verify that run side by side

const XLS_MSG = 'The old .xls format cannot be read. Open the file in Excel, choose File > Save As, pick "Excel Workbook (*.xlsx)" (or CSV) and upload that file.';
const TYPE_MSG = 'Only .xlsx and .csv files are accepted (an old .xls file: open it in Excel and use Save As .xlsx).';

const { cellPassword, PASSWORD_MAX, importFields } = engine;
const isUserError = (e) => !!e && typeof e.status === 'number' && e.status < 500;

// ------------------------------------------------------------------------------------------------ text helpers
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
const INVISIBLE = /[\s\u00a0\u200b-\u200f\u202a-\u202e\u2060\ufeff]+/g;
/** A cell value as text. A formula counts by its SAVED result (nothing is ever evaluated); an error cell is empty. */
function textOf(v) {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? '' : v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    if (v.error) return '';
    if (v.formula !== undefined || v.sharedFormula !== undefined) return textOf(v.result);
    if (v.richText) return v.richText.map((r) => r.text).join('');
    if (v.text !== undefined) return textOf(v.text);
    return '';
  }
  return String(v);
}
const cellStr = (v) => textOf(v).replace(CONTROL, '').replace(/\ufeff/g, '').trim();
/** Headings are compared without case, spaces, punctuation and a trailing "*" (letters and digits of any language stay). */
const nrm = (s) => String(s ?? '').normalize('NFKC').toLowerCase().replace(/\*+\s*$/, '').replace(/[^\p{L}\p{N}]+/gu, '');
const PLACEHOLDER_IP = /^(n\/?a|na|none|null|nil|tbd|tba|unknown|not applicable|-+|\?+)$/i;
/** An IP as typed in the file: no spaces or invisible characters; a placeholder such as "N/A" is no address. */
function normIp(s) {
  const t = String(s ?? '').replace(INVISIBLE, '');
  return PLACEHOLDER_IP.test(t) ? '' : t.slice(0, 64);
}
const colLetters = (i) => { let s = ''; let n = i; do { s = String.fromCharCode(65 + (n % 26)) + s; n = Math.floor(n / 26) - 1; } while (n >= 0); return s; };

// ------------------------------------------------------------------------------------------------ reading the file
/** Refuses a workbook that would unpack to something huge (a zip bomb inside the 10 MB limit). */
function zipGuard(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw bad('Could not read the workbook - is it a valid .xlsx file?');
  const total = buf.readUInt16LE(eocd + 10); const off = buf.readUInt32LE(eocd + 16);
  if (total === 0xffff || off === 0xffffffff) return;   // zip64: left to the reader
  if (total > 4000) throw bad('The workbook has too many parts to be a normal .xlsx file.');
  let p = off; let sum = 0;
  for (let k = 0; k < total; k++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) return;
    sum += buf.readUInt32LE(p + 24);
    if (sum > MAX_UNZIPPED) throw bad('The workbook is too large once unpacked.');
    p += 46 + buf.readUInt16LE(p + 28) + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
}

async function readXlsx(buf) {
  zipGuard(buf);
  const wb = new ExcelJS.Workbook();
  try { await wb.xlsx.load(buf); } catch { throw bad('Could not read the workbook - is it a valid .xlsx file?'); }
  const ws = wb.worksheets[0];                       // the first sheet only
  if (!ws) throw bad('The workbook has no sheets');
  const rows = [];
  ws.eachRow({ includeEmpty: false }, (row, n) => {
    const vals = [];
    row.eachCell({ includeEmpty: false }, (cell, col) => { if (col <= 2000) vals[col - 1] = cell.value; });
    if (vals.some((v) => cellStr(v) !== '')) rows.push({ n, vals });
  });
  return { kind: 'xlsx', rows };
}

function decodeText(buf) {
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return new TextDecoder('utf-8').decode(buf.subarray(3));
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf.subarray(2));
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf.subarray(2));
  if (buf.subarray(0, 4096).includes(0)) throw bad('This does not look like a CSV text file.');
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { return new TextDecoder('windows-1252').decode(buf); }   // Excel's "CSV (Comma delimited)" is not UTF-8
}
/** Comma, semicolon, tab or pipe: the one used most outside quotes in the first lines. */
function detectDelimiter(text) {
  const cand = [',', ';', '\t', '|']; const counts = cand.map(() => 0);
  let inQ = false; let lines = 0; let seen = false;
  for (let i = 0; i < text.length && lines < 5; i++) {
    const c = text[i];
    if (c === '"') inQ = !inQ;
    else if (!inQ && (c === '\n' || c === '\r')) { if (seen) lines++; seen = false; }
    else if (!inQ) { if (c !== ' ') seen = true; const k = cand.indexOf(c); if (k >= 0) counts[k]++; }
  }
  const best = Math.max(...counts);
  return best > 0 ? cand[counts.indexOf(best)] : ',';
}
function parseDelimited(text, delim) {
  const out = []; let row = []; let field = ''; let inQ = false;
  const push = () => { row.push(field); field = ''; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false; } else field += c;
    } else if (c === '"' && field === '') inQ = true;
    else if (c === delim) push();
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      push(); out.push(row); row = [];
      if (out.length > 200000) throw bad('The file has too many lines.');
    } else field += c;
  }
  if (field !== '' || row.length) { push(); out.push(row); }
  return out;
}
function readCsv(buf) {
  let text = decodeText(buf);
  let delimiter;
  const hint = /^sep=(.)[\r\n]/i.exec(text);          // the first line Excel writes to say which separator the file uses
  if (hint) { delimiter = hint[1]; text = text.slice(hint[0].length).replace(/^\n/, ''); } else delimiter = detectDelimiter(text);
  const recs = parseDelimited(text, delimiter);
  const rows = [];
  recs.forEach((vals, i) => { if (vals.some((v) => cellStr(v) !== '')) rows.push({ n: i + (hint ? 2 : 1), vals }); });   // n = the line of the file (a "sep=" line counts)
  return { kind: 'csv', delimiter, rows };
}

/** Type and content are checked here again (the upload filter only looked at the name): the bytes decide, not the extension. */
async function readFile(buf, filename) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  if (ext === '.xls') throw bad(XLS_MSG);
  if (!['.xlsx', '.csv'].includes(ext)) throw bad(TYPE_MSG);
  if (!buf || !buf.length) throw bad('The file is empty');
  if (buf.length >= 8 && buf.readUInt32BE(0) === 0xd0cf11e0) throw bad(XLS_MSG);   // an old .xls under another name
  const zip = buf[0] === 0x50 && buf[1] === 0x4b;
  if (ext === '.xlsx' && !zip) throw bad('This is not a valid .xlsx file (an .xlsx file is a zip archive). Open it in Excel and save it again.');
  return zip ? readXlsx(buf) : readCsv(buf);
}

// ------------------------------------------------------------------------------------------------ mapping
// A heading may be a field's label, its key, its role's name, or one of these usual names. `roles` = the roles that heading stands for, in order of preference
// (a page may have only a "name" or only a "hostname"); `type` = a field of that type without a role is taken when no role field is there.
const GROUPS = [
  { roles: ['ip'], type: 'ip', words: ['ip', 'ipaddress', 'ipaddr', 'ipv4', 'ipv4address', 'address', 'serverip', 'hostip', 'managementip', 'mgmtip', 'primaryip', 'ipadd'] },
  { roles: ['hostname', 'name'], words: ['hostname', 'host', 'fqdn', 'dnsname', 'dnshostname', 'netbiosname'] },
  { roles: ['name', 'hostname'], words: ['name', 'vmname', 'servername', 'machinename', 'computername', 'devicename', 'nodename', 'assetname', 'vm', 'server'] },
  { roles: ['mac'], type: 'mac', words: ['mac', 'macaddress', 'macaddr', 'physicaladdress', 'hwaddress', 'ethernetaddress'] },
  { roles: ['asset_tag'], words: ['assettag', 'tag', 'assettagno', 'assettagnumber', 'assetid', 'assetno', 'assetnumber', 'tagnumber'] },
  { roles: ['status'], words: ['status', 'serverstatus', 'state', 'assetstatus', 'vmstatus'] },
  { roles: ['os'], words: ['os', 'operatingsystem', 'ostype', 'osname', 'operatingsystemtype'] },
  { roles: ['department'], words: ['dept', 'department', 'departmentname', 'division'] },
  { roles: ['location'], words: ['location', 'site', 'sitename', 'datacenter', 'dc'] },
  { roles: ['owner'], words: ['owner', 'assetowner', 'ownername', 'ownedby', 'assignedto', 'custodian'] },
  { roles: ['patching_type'], words: ['patching', 'patchingtype', 'patchtype', 'patchmethod', 'patchpolicy'] },
  { roles: ['last_patched'], words: ['lastpatched', 'lastpatcheddate', 'lastpatchdate', 'lastpatch', 'patcheddate', 'patchdate'] },
];
const PW_WORDS = new Set(['password', 'passwd', 'pwd', 'pass']);

/** column index -> field key. Every heading takes the best field it matches, a field takes only one heading (the best match, then the leftmost column). */
function autoMap(headers, page) {
  const fields = importFields(page); const cands = [];
  const byNorm = (list, key) => list.map((f) => [nrm(f[key]), f]);
  const labels = byNorm(fields, 'label'); const keys = byNorm(fields, 'key');
  const roleLabels = fields.filter((f) => f.role).map((f) => [nrm(ROLE_LABELS[f.role]), f]);
  const pw = fields.filter((f) => f.type === 'password');
  for (const h of headers) {
    const n = nrm(h.heading); if (!n) continue;
    for (const [l, f] of labels) if (l === n) cands.push([100, h.index, f]);
    for (const [k, f] of keys) if (k === n) cands.push([95, h.index, f]);
    for (const [l, f] of roleLabels) if (l === n) cands.push([85, h.index, f]);
    for (const g of GROUPS) {
      if (!g.words.includes(n)) continue;
      let any = false;
      g.roles.forEach((r, i) => { const f = fields.find((x) => x.role === r); if (f) { cands.push([75 - i, h.index, f]); any = true; } });
      if (!any && g.type) { const f = fields.find((x) => x.type === g.type && !x.role); if (f) cands.push([70, h.index, f]); }
    }
    if (PW_WORDS.has(n) && pw.length === 1) cands.push([70, h.index, pw[0]]);
  }
  cands.sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  const mapping = {}; const usedCol = new Set(); const usedField = new Set();
  for (const [, idx, f] of cands) {
    if (usedCol.has(idx) || usedField.has(f.key)) continue;
    usedCol.add(idx); usedField.add(f.key); mapping[idx] = f.key;
  }
  return mapping;
}

/** The headings, and the data rows under them. The heading row is the one of the first rows that matches the page's fields best (a title above the table is skipped). */
function buildTable(parsed, page) {
  const rows = parsed.rows;
  if (!rows.length) throw bad('The file has no data.');
  const headersOf = (r) => r.vals.map((v, i) => ({ index: i, heading: cellStr(v) })).filter((h) => h.heading !== '');
  let best = rows[0]; let bestHits = -1;
  for (const r of rows.slice(0, HEADER_SCAN)) {
    const hits = Object.keys(autoMap(headersOf(r), page)).length;
    if (hits > bestHits) { best = r; bestHits = hits; }
  }
  const headers = headersOf(best);
  const dataRows = rows.filter((r) => r.n > best.n);
  if (dataRows.length > MAX_ROWS) throw bad(`Imports are limited to ${MAX_ROWS} rows (this file has ${dataRows.length}). Split it into smaller files.`);
  // A column without a heading that holds data is still listed, so it can be mapped by hand.
  const have = new Set(headers.map((h) => h.index));
  for (const r of dataRows) r.vals.forEach((v, i) => { if (!have.has(i) && cellStr(v) !== '') { have.add(i); headers.push({ index: i, heading: '' }); } });
  headers.sort((a, b) => a.index - b.index);
  if (!headers.length) throw bad('No column headings were found in the file.');
  if (headers.length > MAX_COLS) throw bad(`The file has more than ${MAX_COLS} columns.`);
  return { kind: parsed.kind, delimiter: parsed.delimiter, headerRow: best.n, headers, dataRows };
}

/** The field the file is matched on: the page's IP address field. */
const findIpField = (page) => { const f = importFields(page); return f.find((x) => x.role === 'ip') || f.find((x) => x.type === 'ip' && !x.role) || null; };

/** Reads the mapping the client sends ({ "<column index>": "<field key>" | "" }) and checks it against the file and the page. */
function checkMapping(input, table, page) {
  const byKey = new Map(importFields(page).map((f) => [f.key, f]));
  const cols = new Set(table.headers.map((h) => h.index));
  const out = {}; const used = new Map();
  for (const [k, v] of Object.entries(input)) {
    const idx = Number(k);
    if (!Number.isInteger(idx) || !cols.has(idx)) throw bad(`Column ${String(k).slice(0, 8)} is not in the file. Choose the file and verify again.`);
    if (v === null || v === undefined || v === '') continue;
    const f = byKey.get(String(v));
    if (!f) throw bad(`"${String(v).slice(0, 41)}" is not a field of this page`);
    if (used.has(f.key)) throw bad(`${f.label} is mapped from two columns`);
    used.set(f.key, idx); out[idx] = f.key;
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ planning
const emptyVal = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
const show = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : typeof v === 'boolean' ? (v ? 'Yes' : 'No') : String(v)).slice(0, 80);
const cmpKey = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : typeof v === 'boolean' ? String(v) : typeof v === 'number' ? String(v) : String(v).trim().toLowerCase());
/** Does the file value differ from the stored one? (Compared as the page would store it; case does not count.) */
function differs(f, stored, fileRaw) {
  let fv; try { fv = engine.coerce(f, fileRaw); } catch { return true; }
  if (fv === null || fv === undefined) return false;
  return cmpKey(stored) !== cmpKey(fv);
}

/** Runs fn over the items with at most `limit` in flight. fn never throws (it records its result on the item). */
async function mapLimit(items, limit, fn) {
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; await fn(items[i]); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** The values of each file row, by field. A row with nothing in the mapped columns is not a row (it is counted as blank). */
function prepare(page, table, mapping) {
  const byKey = new Map(importFields(page).map((f) => [f.key, f]));
  const cols = Object.entries(mapping).map(([i, k]) => [Number(i), byKey.get(k)]);
  const ipField = findIpField(page); const rk = roleKeys(page);
  // The name shown beside an IP: the name / hostname field; a page without one shows its first plain text field.
  const nameKey = rk.name || rk.hostname || (importFields(page).find((f) => f.type === 'text' && !f.role && f.key !== ipField.key && mapping && Object.values(mapping).includes(f.key)) || {}).key;
  const out = []; let blank = 0;
  for (const row of table.dataRows) {
    const e = { row: row.n, raw: {}, passwords: {}, ip: '', name: '', state: null, error: null };
    try {
      for (const [ci, f] of cols) {
        const v = row.vals[ci];
        if (f.type === 'password') {
          const pw = cellPassword({ value: v }); if (pw === '') continue;
          if (pw.length > PASSWORD_MAX) throw bad(`${f.label} is too long (at most ${PASSWORD_MAX} characters)`);
          e.passwords[f.key] = pw; continue;
        }
        const t = f.type === 'date' && v instanceof Date ? v : cellStr(v);
        if (t !== '') e.raw[f.key] = t;
      }
    } catch (err) { if (!isUserError(err)) throw err; e.error = err.message; }
    if (!e.error && !Object.keys(e.raw).length && !Object.keys(e.passwords).length) { blank++; continue; }
    e.name = String(e.raw[rk.name] ?? e.raw[rk.hostname] ?? (nameKey ? e.raw[nameKey] : '') ?? '').slice(0, 80);
    e.ip = normIp(e.raw[ipField.key] instanceof Date ? '' : e.raw[ipField.key]);
    if (e.ip) e.raw[ipField.key] = e.ip; else delete e.raw[ipField.key];
    out.push(e);
  }
  return { rows: out, blank };
}

/** What the record of the target page that has this IP would get from the row: only its empty fields. Throws a 4xx when the filled record would not be valid. */
function planUpdate(page, e, existing, compare) {
  const byKey = new Map(importFields(page).map((f) => [f.key, f])); const ipKey = findIpField(page).key;
  const fillRaw = {}; const differ = [];
  for (const [key, val] of Object.entries(e.raw)) {
    if (key === ipKey) continue;
    if (emptyVal(existing.data[key])) fillRaw[key] = val;
    else if (compare && differs(byKey.get(key), existing.data[key], val)) differ.push({ field: key, stored: show(existing.data[key]), file: show(val) });
  }
  const fillPw = {}; const kept = [];
  for (const [key, pw] of Object.entries(e.passwords)) { if (existing.secrets && existing.secrets[key]) kept.push(key); else fillPw[key] = pw; }
  e.differ = differ; e.kept = kept; e.fill = []; e.fillPw = []; e.fillInput = {};
  if (!Object.keys(fillRaw).length && !Object.keys(fillPw).length) return;
  const patch = engine.pick(page, { ...fillRaw, ...fillPw });                      // a value of the wrong type is refused here, with the page's own message
  const merged = { ...existing.data };
  for (const [k, v] of Object.entries(patch.data)) { if (v === null) delete merged[k]; else merged[k] = v; }
  const secrets = { ...(existing.secrets || {}), ...patch.secrets };
  engine.finalize(page, merged, secrets);                                          // what the save will really keep (a "show if" rule drops hidden fields)
  e.fill = Object.keys(patch.data).filter((k) => patch.data[k] !== null && !emptyVal(merged[k]));
  e.fillPw = Object.keys(patch.secrets).filter((k) => secrets[k]);
  for (const k of e.fill) e.fillInput[k] = fillRaw[k];
  for (const k of e.fillPw) e.fillInput[k] = fillPw[k];
  e.merged = merged;
}

/** Everything a NEW record must satisfy, as insertRecord checks it (nothing is written). */
async function checkNew(client, page, e) {
  const { data, secrets } = engine.pick(page, { ...e.raw, ...e.passwords });
  for (const k of Object.keys(data)) if (data[k] === null) delete data[k];
  engine.finalize(page, data, secrets);
  const cols = promote(page, data);
  await validateTag(cols.department, cols.asset_tag, client);   // the transaction's own connection: a second one from the pool could deadlock when every connection is in a transaction
  await engine.assertGlobalUnique(client, null, cols); await engine.assertFieldUnique(client, page, null, data);
  e.cols = cols; e.data = data;
}
async function checkUpdate(client, page, e) {
  const cols = promote(page, e.merged);
  await validateTag(cols.department, cols.asset_tag, client);   // the transaction's own connection: a second one from the pool could deadlock when every connection is in a transaction
  await engine.assertGlobalUnique(client, e.existing.id, cols); await engine.assertFieldUnique(client, page, e.existing.id, e.merged);
  e.cols = cols; e.data = e.merged;
}

/**
 * The active records that hold one of these IPs, on any page (Commit locks them, so what was read is what gets filled), and the records that were decommissioned
 * with one of these IPs: a decommissioned record gives its IP up, so it is only found in the decommission log. It does not block a new record, but the user is told.
 */
async function lookup(client, ips, lock) {
  const act = new Map(); const decom = new Map();
  for (let i = 0; i < ips.length; i += 1000) {
    const chunk = ips.slice(i, i + 1000);
    const { rows } = await client.query(
      `SELECT r.id, r.page_id, r.ip_address, r.data, r.secrets, r.vm_name, r.hostname, p.slug, p.title
       FROM inventory_records r JOIN inventory_pages p ON p.id = r.page_id
       WHERE r.ip_address = ANY($1::text[]) AND r.is_deleted = FALSE AND r.is_decommissioned = FALSE ORDER BY r.id ${lock ? 'FOR UPDATE OF r' : ''}`, [chunk]);
    for (const r of rows) { if (!act.has(r.ip_address)) act.set(r.ip_address, []); act.get(r.ip_address).push(r); }
    const log = await client.query(
      `SELECT l.ip_address, COALESCE(p.title, l.source) AS title FROM decommission_log l LEFT JOIN inventory_pages p ON p.slug = l.source
       WHERE l.ip_address = ANY($1::text[]) AND l.reactivated_at IS NULL ORDER BY l.id DESC`, [chunk]);
    for (const r of log.rows) { if (!decom.has(r.ip_address)) decom.set(r.ip_address, []); decom.get(r.ip_address).push(r); }
  }
  return { act, decom };
}

const invalid = (e, msg) => { e.state = 'invalid'; e.error = msg; };

/**
 * Classifies the rows. opts: { compare, validate (the page's full checks for rows that would be saved: Verify; Commit lets the save do them),
 * scope (Set of file rows, or null = all), lock }.
 */
async function buildPlan(client, page, table, mapping, opts) {
  const ipField = findIpField(page); const rk = roleKeys(page);
  const { rows, blank } = prepare(page, table, mapping);
  const inScope = (e) => !opts.scope || opts.scope.has(e.row);
  const seenIp = new Map();
  for (const e of rows) {                                                         // the IP of each row, and the repeats inside the file
    if (e.error) { e.state = 'invalid'; continue; }
    if (!e.ip) { invalid(e, 'IP address is missing'); continue; }
    if (seenIp.has(e.ip)) { invalid(e, `Duplicate of row ${seenIp.get(e.ip)} in this file (same IP address)`); continue; }
    seenIp.set(e.ip, e.row);
  }
  const live = rows.filter((e) => !e.state && inScope(e));
  const { act, decom } = live.length ? await lookup(client, [...new Set(live.map((e) => e.ip))], opts.lock) : { act: new Map(), decom: new Map() };
  for (const e of live) {
    const here = (act.get(e.ip) || []);
    const onTarget = here.find((r) => r.page_id === page.id);
    if (onTarget) {
      e.existing = onTarget; e.existingName = onTarget.vm_name || onTarget.hostname || '';
      try {
        planUpdate(page, e, onTarget, !!opts.compare);
        e.state = e.fill.length || e.fillPw.length ? 'update' : 'uptodate';
      } catch (err) { if (!isUserError(err)) throw err; invalid(e, err.message); }
    } else if (here.length) {
      e.state = 'elsewhere'; e.elsewhere = { slug: here[0].slug, title: here[0].title };
    } else {
      e.state = 'new';
      const d = (decom.get(e.ip) || [])[0];
      if (d) e.note = `A record with this IP was decommissioned on "${d.title}". It stays decommissioned; this row creates a new record.`;
    }
  }
  if (opts.validate) {
    const todo = live.filter((e) => e.state === 'new' || e.state === 'update');
    await mapLimit(todo, client === db ? CHECK_PARALLEL : 1, async (e) => {
      try { await (e.state === 'new' ? checkNew(client, page, e) : checkUpdate(client, page, e)); }
      catch (err) { if (!isUserError(err)) throw err; invalid(e, err.message); }
    });
    // Two rows of the file that would save the same asset tag or unique value: the later one is refused (the database cannot see it before the save).
    const tagKey = rk.asset_tag; const uniq = importFields(page).filter((f) => f.unique && f.type !== 'password').map((f) => f.key);
    const seen = new Map();
    for (const e of todo) {
      if (e.state === 'invalid') continue;
      const pairs = [];
      if (e.cols && e.cols.asset_tag && (e.state === 'new' || (tagKey && e.fill.includes(tagKey)))) pairs.push(['Asset tag', `tag:${e.cols.asset_tag}`, e.cols.asset_tag]);
      for (const k of uniq) if (e.data[k] !== undefined && (e.state === 'new' || e.fill.includes(k))) pairs.push([importFields(page).find((f) => f.key === k).label, `u:${k}:${String(e.data[k])}`, e.data[k]]);
      const dup = pairs.find(([, key]) => seen.has(key));
      if (dup) { invalid(e, `${dup[0]} "${String(dup[2]).slice(0, 60)}" is also on row ${seen.get(dup[1])} of this file`); continue; }
      for (const [, key] of pairs) seen.set(key, e.row);
    }
  }
  const summary = { new: 0, update: 0, uptodate: 0, elsewhere: 0, invalid: 0, total: 0, blank };
  for (const e of rows) { if (!inScope(e) && opts.scope) continue; if (e.state) summary[e.state]++; summary.total++; }
  return { rows, summary, ipField };
}

/** The row as the browser gets it: no password, no stored secret, no record id. */
function serialize(e, page) {
  const labels = new Map(importFields(page).map((f) => [f.key, f.label]));
  const out = { row: e.row, ip: e.ip, name: e.name || e.existingName || '', state: e.state };
  if (e.fill && e.fill.length) out.fill = e.fill.filter((k) => labels.has(k));
  if (e.fillPw && e.fillPw.length) out.fillPw = e.fillPw;
  if (e.differ && e.differ.length) out.differ = e.differ;
  if (e.kept && e.kept.length) out.kept = e.kept;
  if (e.note) out.note = e.note;
  if (e.elsewhere) out.elsewhere = e.elsewhere;
  if (e.state === 'invalid') out.error = e.error;
  return out;
}

const SECRET_HEAD = /pass|pwd|secret|token|credential|\bkey\b/i;
/** The first value of each column, to recognise it by; never for a password column or one that looks like it. */
function describeColumns(table, mapping, page) {
  const byKey = new Map(importFields(page).map((f) => [f.key, f]));
  return table.headers.map((h) => {
    const f = byKey.get(mapping[h.index]);
    const secret = (f && f.type === 'password') || SECRET_HEAD.test(h.heading);
    let sample = '';
    if (!secret) for (const r of table.dataRows) { const t = cellStr(r.vals[h.index]); if (t) { sample = t.slice(0, 40); break; } }
    return { index: h.index, heading: h.heading, label: h.heading || `Column ${colLetters(h.index)}`, field: f ? f.key : null, sample, secret: !!secret };
  });
}

/** Verify: reads the file, maps it (the client's mapping, or the automatic one) and classifies every row. Nothing is written. */
async function verify(page, buf, filename, { mapping: given, compare }) {
  const ipField = findIpField(page);
  if (!ipField) throw bad(`"${page.title}" has no IP address field, so its records cannot be matched by IP. Add one in the Page Designer first.`);
  const table = buildTable(await readFile(buf, filename), page);
  const mapping = given ? checkMapping(given, table, page) : autoMap(table.headers, page);
  const columns = describeColumns(table, mapping, page);
  const fields = importFields(page);
  const warnings = [];
  const ipMapped = Object.values(mapping).includes(ipField.key);
  for (const f of fields) {
    if (f.required && !f.showIf && f.type !== 'boolean' && f.type !== 'password' && !Object.values(mapping).includes(f.key)) warnings.push(`"${f.label}" is required but no column is mapped to it: new records cannot be created without it.`);
  }
  const base = { file: { name: String(filename).slice(0, 200), kind: table.kind, delimiter: table.delimiter || null, headerRow: table.headerRow, rows: table.dataRows.length },
    ipField: { key: ipField.key, label: ipField.label }, compare: !!compare, columns, warnings };
  if (!ipMapped) {
    return { ...base, needsKey: true, summary: { new: 0, update: 0, uptodate: 0, elsewhere: 0, invalid: 0, total: 0, blank: 0 }, rows: [],
      message: `No column is mapped to "${ipField.label}". Records are matched by IP address, so choose the column that holds it.` };
  }
  const plan = await buildPlan(db, page, table, mapping, { compare, validate: true, scope: null, lock: false });
  return { ...base, needsKey: false, summary: plan.summary, rows: plan.rows.map((e) => serialize(e, page)) };
}

const REASON = {
  uptodate: 'Nothing left to fill: the record is already up to date.',
  elsewhere: (e) => `The IP address is used by a record on "${e.elsewhere.title}". Move it with Asset Transfer.`,
};
const failText = (err) => {
  if (isUserError(err)) return err.message;
  if (err && err.code === '23505') return 'The IP address or a unique value is already used by another active record.';
  console.error('[record-import] row failed:', err && err.message);
  return 'This row could not be saved.';
};

/**
 * Commit: re-reads the file and re-checks the chosen rows against the database NOW, inside one transaction (an advisory lock keeps two imports apart and the
 * records to be filled are locked). Each row is saved in its own savepoint: a failure rolls back that row only.
 */
async function commit(req, page, buf, filename, { mapping: given, rows: wanted }) {
  const ipField = findIpField(page);
  if (!ipField) throw bad(`"${page.title}" has no IP address field, so its records cannot be matched by IP.`);
  const table = buildTable(await readFile(buf, filename), page);
  const mapping = given ? checkMapping(given, table, page) : autoMap(table.headers, page);
  if (!Object.values(mapping).includes(ipField.key)) throw bad(`No column is mapped to "${ipField.label}".`);
  const scope = new Set(wanted);
  const failures = []; const saved = []; let created = 0; let updated = 0; let passwords = 0;
  await db.withTx(async (c) => {
    await c.query('SELECT pg_advisory_xact_lock($1)', [LOCK_KEY]);
    const plan = await buildPlan(c, page, table, mapping, { compare: false, validate: false, scope, lock: true });
    const byRow = new Map(plan.rows.map((e) => [e.row, e]));
    for (const n of [...scope].sort((a, b) => a - b)) {
      const e = byRow.get(n);
      if (!e) { failures.push({ row: n, ip: '', name: '', reason: 'This row is not in the file (or has no values in the mapped columns).' }); continue; }
      const fail = (reason) => failures.push({ row: n, ip: e.ip, name: e.name || e.existingName || '', reason });
      if (e.state !== 'new' && e.state !== 'update') {
        fail(e.state === 'invalid' ? e.error : typeof REASON[e.state] === 'function' ? REASON[e.state](e) : REASON[e.state]);
        continue;
      }
      await c.query('SAVEPOINT imp_row');
      try {
        if (e.state === 'new') {
          const row = await engine.insertRecord(c, page, { ...e.raw, ...e.passwords }, req.user);
          saved.push({ row, typed: e.passwords }); created++;
        } else {
          const u = await engine.updateRecord(c, page, e.existing.id, e.fillInput, req.user);
          saved.push({ row: u.after, typed: Object.fromEntries(e.fillPw.map((k) => [k, e.passwords[k]])), before: u.before }); updated++;
        }
        if (e.state === 'new' ? Object.keys(e.passwords).length : e.fillPw.length) passwords++;   // rows whose password was really saved (a stored password is kept, not replaced)
        await c.query('RELEASE SAVEPOINT imp_row');
      } catch (err) {
        await c.query('ROLLBACK TO SAVEPOINT imp_row'); await c.query('RELEASE SAVEPOINT imp_row');
        fail(failText(err));
      }
    }
  });
  // ESXi / Proxmox / Hyper-V records are registered for discovery, as the per-page import does (it never fails a save).
  let discovery = 0;
  for (const s of saved) {
    try { const d = await registerDiscovery.sync(req, page, s.row, s.typed, s.before); if (d && (d.action === 'created' || d.action === 'updated')) discovery++; }
    catch (err) { console.warn(`[record-import] discovery registration of ${s.row && s.row.id} failed: ${err.message}`); }
  }
  if (saved.length && (page.config.fields || []).some((f) => f.key === meAgent.FIELD)) meAgent.refresh({ pageId: page.id, assetIds: saved.map((s) => s.row.id), trigger: 'record-save' });   // the "ManageEngine Agent" field of the saved records, in the background
  failures.sort((a, b) => a.row - b.row);
  audit(req, 'import', `page:${page.slug}`, null, { source: 'import-records', file: String(filename).slice(0, 120), created, updated, skipped: failures.length, passwords });   // counts only: no value, no password
  return { requested: scope.size, created, updated, skipped: failures.length, failures, passwords, discovery };
}

// ------------------------------------------------------------------------------------------------ the target list
/** Every records page the user may use, read from the database on each call: a page designed later is here without a code change. */
async function listTargets(user) {
  const { rows } = await db.query("SELECT id, slug, title, icon, description, config FROM inventory_pages WHERE kind = 'records' ORDER BY sort_order, id");
  return rows.filter((p) => user.pages.has(pageKey(p.slug))).map((p) => {
    const ip = findIpField(p);
    return { slug: p.slug, title: p.title, icon: p.icon, hasIp: !!ip, ipField: ip ? { key: ip.key, label: ip.label } : null,
      fields: importFields(p).map((f) => ({ key: f.key, label: f.label, type: f.type, required: !!f.required, role: f.role || null })) };
  });
}

module.exports = { MAX_BYTES, MAX_ROWS, XLS_MSG, TYPE_MSG, readFile, buildTable, autoMap, checkMapping, findIpField, verify, commit, listTargets, normIp, nrm };
