// Records exported to an Excel file WITH their saved passwords in plain text.
//
// Passwords are stored encrypted (AES-256-GCM, utils/crypto) and are normally revealed one at a time. This is the bulk version, so it is built to be hard to misuse:
//   - the routes that call it need the same permission as revealing a password (requirePasswordAccess: the "can view passwords" flag or the superadmin);
//   - it writes an audit entry (action "export_passwords") BEFORE the file is sent, and when that entry cannot be written nothing is sent (the audit never holds a password);
//   - the file is built in memory, never saved on the server, and is sent with Cache-Control: no-store;
//   - the layout is the one of the Import Excel template (a header row of field labels, a trailing " *" on required fields, password columns in text format), so a file
//     exported here can be imported back; every cell is a text (or plain number) cell, never a formula, so a password such as =1+1 or 007 stays exactly as saved.
const ExcelJS = require('exceljs');
const db = require('../config/db');
const { decrypt } = require('../utils/crypto');
const { bad } = require('../utils/httpError');
const { isSystemField } = require('./pageService');

const MAX_ROWS = 20000;                 // records in one file, all sheets together. More is refused (never cut off silently): narrow the list or choose fewer pages.
const SHEET_MAX = 31;                   // Excel's limit for a sheet name
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const ACTION = 'export_passwords';

const fieldsOf = (page) => (page && page.config && page.config.fields) || [];
/** The columns of an export: those of the import template (password fields included, the system-managed ones left out), so the file can be imported back. */
const exportFields = (page) => fieldsOf(page).filter((f) => f.type !== 'hostname_suggest' && !isSystemField(f));
const passwordFields = (page) => fieldsOf(page).filter((f) => f.type === 'password');
const hasPasswords = (page) => passwordFields(page).length > 0;
const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** A worksheet name Excel accepts, unique (case-insensitively) inside the workbook: no \ / * ? : [ ], at most 31 characters, no apostrophe at either end, never "History". */
function sheetName(title, used) {
  let base = String(title ?? '').replace(/[\\/*?:[\]]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^'+|'+$/g, '').trim() || 'Sheet';
  base = base.slice(0, SHEET_MAX).trim();
  let name = base; let n = 2;
  while (used.has(name.toLowerCase())) { const suffix = ` (${n++})`; name = base.slice(0, SHEET_MAX - suffix.length).trim() + suffix; }
  used.add(name.toLowerCase());
  return name;
}

/** A stored value as a cell: a number field holding a plain number stays a number; everything else is text exactly as saved (leading zeros, =, + and - kept). */
function plainCell(f, v) {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'object') return JSON.stringify(v);
  const s = String(v);
  if (f.type === 'number' && /^-?\d+(\.\d+)?$/.test(s) && Number.isFinite(Number(s)) && String(Number(s)) === s) return Number(s);
  return s;
}

/**
 * sheets: [{ page, rows }] where rows are inventory_records rows (data, secrets, is_decommissioned). Returns { workbook, stats }.
 * stats: { sheets: [{ slug, title, records, passwords }], records, passwords, undecryptable } - counts only, safe to put in the audit log.
 */
function buildWorkbook(sheets, { exportedAt = new Date() } = {}) {
  const wb = new ExcelJS.Workbook();
  const used = new Set(['history']);
  const stats = { sheets: [], records: 0, passwords: 0, undecryptable: 0 };
  for (const { page, rows } of sheets) {
    const fs = exportFields(page);
    const ws = wb.addWorksheet(sheetName(page.title, used));
    const stateColumn = !fs.some((f) => norm(f.label) === 'decommissioned' || norm(f.key) === 'decommissioned');   // a field of that name would be read back as the state
    ws.addRow([...fs.map((f) => f.label + (f.required ? ' *' : '')), ...(stateColumn ? ['Decommissioned'] : [])]);
    ws.getRow(1).font = { bold: true };
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    ws.columns.forEach((c) => { c.width = 22; });
    const entry = { slug: page.slug, title: page.title, records: 0, passwords: 0 };
    for (const r of rows) {
      const data = r.data || {}; const secrets = r.secrets || {};
      const row = fs.map((f) => {
        if (f.type !== 'password') return plainCell(f, data[f.key]);
        if (!secrets[f.key]) return '';
        try { const pw = decrypt(secrets[f.key]); if (pw) { entry.passwords += 1; return pw; } return ''; }
        catch { stats.undecryptable += 1; return ''; }   // saved under another key: left empty, so a re-import keeps whatever the record has
      });
      if (stateColumn) row.push(r.is_decommissioned ? 'Yes' : '');
      const added = ws.addRow(row);
      fs.forEach((f, i) => { if (f.type === 'password') added.getCell(i + 1).numFmt = '@'; });   // text format: a password such as 007 or 1E5 stays as typed when the cell is edited
      entry.records += 1;
    }
    fs.forEach((f, i) => { if (f.type === 'password') ws.getColumn(i + 1).numFmt = '@'; });
    stats.sheets.push(entry); stats.records += entry.records; stats.passwords += entry.passwords;
  }
  const notes = wb.addWorksheet(sheetName('Notes', used));
  [
    'This file holds saved passwords in plain text. Keep it safe, share it only with people who may see those passwords, and delete it when you no longer need it.',
    `Exported on ${exportedAt.toISOString().slice(0, 16).replace('T', ' ')} UTC. Every export with passwords is recorded in the audit log.`,
    `${stats.records} record(s) and ${stats.passwords} password(s) on ${stats.sheets.length} sheet(s).`,
    ...(stats.undecryptable ? [`${stats.undecryptable} saved password(s) could not be decrypted (they were saved under a different encryption key) and are left empty.`] : []),
    'To load the file back, use Import Excel on a records page or Administration > Import Records. An empty password cell keeps the password a record already has.',
  ].forEach((t) => notes.addRow([t]));
  notes.getColumn(1).width = 120;
  return { workbook: wb, stats };
}

/** The audit entry of an export. Unlike the usual fire-and-forget audit() this is awaited and throws: an export that cannot be recorded is not sent. */
async function auditExport(req, entity, details) {
  const u = (req && req.user) || {};
  await db.query('INSERT INTO audit_logs (user_id, user_email, action, entity, entity_id, details, ip) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [u.id || null, u.email || null, ACTION, entity, null, JSON.stringify(details), (req && req.ip) || null]);
}

/** Build the workbook, record the export, then send the file. `sheets` as for buildWorkbook; `meta` is added to the audit details (counts and filters only). */
async function sendWorkbook(req, res, sheets, { entity, filename, meta = {} }) {
  const total = sheets.reduce((n, s) => n + s.rows.length, 0);
  if (total > MAX_ROWS) throw bad(`Too many records for one file (more than ${MAX_ROWS.toLocaleString('en-US')}). Narrow the list with filters, or choose fewer pages.`);
  const { workbook, stats } = buildWorkbook(sheets);
  await auditExport(req, entity, { ...meta, pages: stats.sheets, records: stats.records, passwords: stats.passwords, undecryptable: stats.undecryptable });
  const buf = Buffer.from(await workbook.xlsx.writeBuffer());
  res.setHeader('Content-Type', XLSX_MIME);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(buf);
}

module.exports = { MAX_ROWS, ACTION, XLSX_MIME, exportFields, passwordFields, hasPasswords, sheetName, plainCell, buildWorkbook, auditExport, sendWorkbook };
