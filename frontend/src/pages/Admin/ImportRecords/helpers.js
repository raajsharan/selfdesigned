// Pure helpers of Administration > Import Records.
export const MAX_BYTES = 10 * 1024 * 1024;

export const XLS_MSG = 'The old .xls format cannot be read. Open the file in Excel, choose File > Save As, pick "Excel Workbook (*.xlsx)" (or CSV) and attach that file.';

/** The states a row can be in after Verify: label, antd tag colour, and a short hint. */
export const STATES = {
  new: { label: 'New', color: 'green', hint: 'No active record has this IP: it is added.' },
  update: { label: 'Update', color: 'blue', hint: 'The record with this IP gets its empty fields filled.' },
  uptodate: { label: 'Up to date', color: 'default', hint: 'The record with this IP has nothing left to fill.' },
  elsewhere: { label: 'Elsewhere', color: 'orange', hint: 'The IP belongs to a record on another list.' },
  invalid: { label: 'Invalid', color: 'red', hint: 'The row cannot be imported.' },
};
export const STATE_ORDER = ['new', 'update', 'uptodate', 'elsewhere', 'invalid'];
export const importable = (r) => r.state === 'new' || r.state === 'update';

/** A problem with the chosen file that can be seen before anything is sent, or null. */
export function checkFile(file) {
  const name = String(file?.name || '');
  const ext = (name.match(/\.[^.]+$/) || [''])[0].toLowerCase();
  if (ext === '.xls') return XLS_MSG;
  if (ext !== '.xlsx' && ext !== '.csv') return 'Only .xlsx and .csv files can be imported (an old .xls file: open it in Excel and use Save As .xlsx).';
  if (!file.size) return 'The file is empty.';
  if (file.size > MAX_BYTES) return `The file is ${sizeText(file.size)}: the limit is 10 MB.`;
  return null;
}
export function sizeText(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** What the plan says about one row, as text (also used for the CSV of problem rows). */
export function reasonOf(r) {
  if (r.state === 'invalid') return r.error || 'Invalid';
  if (r.state === 'elsewhere') return `The IP address is used by a record on "${r.elsewhere?.title || 'another list'}". Move it with Asset Transfer.`;
  return '';
}

/** Rows that Verify refused (invalid or on another list), for the CSV the user can download and fix. */
export function problemRows(rows) {
  return rows.filter((r) => r.state === 'invalid' || r.state === 'elsewhere').map((r) => ({ row: r.row, ip: r.ip, name: r.name, result: STATES[r.state].label, reason: reasonOf(r) }));
}
export const PROBLEM_COLUMNS = [{ title: 'Row', key: 'row' }, { title: 'IP address', key: 'ip' }, { title: 'Name', key: 'name' }, { title: 'Result', key: 'result' }, { title: 'Reason', key: 'reason' }];
export const SKIPPED_COLUMNS = [{ title: 'Row', key: 'row' }, { title: 'IP address', key: 'ip' }, { title: 'Name', key: 'name' }, { title: 'Reason', key: 'reason' }];

/** "Owner, Notes, Root Password (new password)" */
export function fillText(r, labelOf) {
  return [...(r.fill || []).map(labelOf), ...(r.fillPw || []).map((k) => `${labelOf(k)} (new password)`)].join(', ');
}

/** Spreadsheet-style name of a column index: 0 -> A, 27 -> AB */
export const colLetters = (i) => { let s = ''; let n = i; do { s = String.fromCharCode(65 + (n % 26)) + s; n = Math.floor(n / 26) - 1; } while (n >= 0); return s; };
