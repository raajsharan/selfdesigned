// Pure tests of the export with passwords (services/passwordExportService.js): the workbook it builds, the sheet names, and the audit-before-send rule. No server and no
// database (the one database call, the audit insert, is replaced by a stub).
//   npm run test:password-export-pure
const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY && /^[0-9a-fA-F]{64}$/.test(process.env.ENCRYPTION_KEY) ? process.env.ENCRYPTION_KEY : 'ab'.repeat(32);
const { encrypt } = require('../src/utils/crypto');
const db = require('../src/config/db');
const svc = require('../src/services/passwordExportService');
const { ME_AGENT_FIELD } = require('../src/services/pageService');

const fixturePage = (over = {}) => ({
  id: 1, slug: 'servers', title: 'Servers', kind: 'records',
  config: {
    fields: [
      { key: 'name', label: 'Server Name', type: 'text', required: true },
      { key: 'cost', label: 'Cost', type: 'number' },
      { key: 'serial', label: 'Serial', type: 'text' },
      { key: 'root_pw', label: 'Root Password', type: 'password' },
      { key: 'admin_pw', label: 'Admin Password', type: 'password' },
      { key: 'suggest', label: 'Suggested name', type: 'hostname_suggest' },
      { key: ME_AGENT_FIELD, label: 'ManageEngine Agent', type: 'text' },   // a system field: never part of an export
    ],
  },
  ...over,
});
const rec = (data, pws = {}, extra = {}) => ({ data, secrets: Object.fromEntries(Object.entries(pws).map(([k, v]) => [k, encrypt(v)])), is_decommissioned: false, ...extra });
const reread = async (wb) => { const out = new ExcelJS.Workbook(); await out.xlsx.load(Buffer.from(await wb.xlsx.writeBuffer())); return out; };

// ------------------------------------------------------------------------------------------------ sheet names
test('sheetName: no character Excel refuses, at most 31 characters, unique ignoring case, never "History"', () => {
  const used = new Set(['history']);
  assert.equal(svc.sheetName('Servers', used), 'Servers');
  assert.equal(svc.sheetName('servers', used), 'servers (2)', 'a name that differs only in case is the same sheet to Excel');
  assert.equal(svc.sheetName('SERVERS', used), 'SERVERS (3)');
  assert.equal(svc.sheetName('A/B\\C*D?E:F[G]H', new Set()), 'A B C D E F G H');
  assert.equal(svc.sheetName("'quoted'", new Set()), 'quoted', 'no apostrophe at either end');
  assert.equal(svc.sheetName('', new Set()), 'Sheet'); assert.equal(svc.sheetName(null, new Set()), 'Sheet'); assert.equal(svc.sheetName('///', new Set()), 'Sheet');
  assert.equal(svc.sheetName('History', new Set(['history'])), 'History (2)');
  const long = 'x'.repeat(60);
  const u2 = new Set(); const a = svc.sheetName(long, u2); const b = svc.sheetName(long, u2); const c = svc.sheetName(long, u2);
  assert.equal(a.length, 31); assert.ok(b.length <= 31 && c.length <= 31); assert.notEqual(a, b); assert.notEqual(b, c);
  assert.ok(/\(2\)$/.test(b) && /\(3\)$/.test(c));
});

// ------------------------------------------------------------------------------------------------ cell values
test('plainCell: a plain number in a number field stays a number; everything else is text exactly as saved', () => {
  const num = { type: 'number' }; const txt = { type: 'text' };
  assert.equal(svc.plainCell(num, '12'), 12); assert.equal(svc.plainCell(num, '12.5'), 12.5); assert.equal(svc.plainCell(num, '-3'), -3);
  assert.equal(svc.plainCell(num, '007'), '007', 'leading zeros are kept'); assert.equal(svc.plainCell(num, '1e5'), '1e5'); assert.equal(svc.plainCell(num, '12.50'), '12.50');
  assert.equal(svc.plainCell(num, 'abc'), 'abc'); assert.equal(svc.plainCell(num, '9007199254740993'), '9007199254740993', 'a number that would lose digits stays text');
  assert.equal(svc.plainCell(txt, '12'), '12', 'a text field is never turned into a number');
  assert.equal(svc.plainCell(txt, null), ''); assert.equal(svc.plainCell(txt, undefined), '');
  assert.equal(svc.plainCell(txt, true), 'true'); assert.equal(svc.plainCell(txt, { a: 1 }), '{"a":1}');
  assert.equal(svc.plainCell(txt, new Date('2026-01-02T03:04:05Z')), '2026-01-02T03:04:05.000Z');
  assert.equal(svc.plainCell(txt, '=1+1'), '=1+1', 'no apostrophe is added: a password must come out exactly as saved');
});

test('exportFields: the columns of the import template (password fields in, system and hostname_suggest fields out)', () => {
  assert.deepEqual(svc.exportFields(fixturePage()).map((f) => f.key), ['name', 'cost', 'serial', 'root_pw', 'admin_pw']);
  assert.deepEqual(svc.passwordFields(fixturePage()).map((f) => f.key), ['root_pw', 'admin_pw']);
  assert.equal(svc.hasPasswords(fixturePage()), true);
  assert.equal(svc.hasPasswords({ config: { fields: [{ key: 'a', label: 'A', type: 'text' }] } }), false);
  assert.equal(svc.hasPasswords({ config: {} }), false); assert.equal(svc.hasPasswords({}), false);
});

// ------------------------------------------------------------------------------------------------ the workbook
test('buildWorkbook: passwords come out exactly as saved, in text cells, never as formulas', async () => {
  const hard = ['=1+1', '+cmd|calc', '-5', '@SUM(A1)', '007', '1E5', ' padded ', 'p@ss,"q"\nline', 'pässwörd✓', '0x1F', 'a'.repeat(300)];
  const rows = hard.map((pw, i) => rec({ name: `srv-${i}`, cost: String(i), serial: `S${i}` }, { root_pw: pw }));
  const { workbook, stats } = svc.buildWorkbook([{ page: fixturePage(), rows }], { exportedAt: new Date('2026-12-29T10:30:00Z') });
  assert.equal(stats.records, hard.length); assert.equal(stats.passwords, hard.length); assert.equal(stats.undecryptable, 0);
  const wb = await reread(workbook); const ws = wb.worksheets[0];
  hard.forEach((pw, i) => {
    const c = ws.getRow(i + 2).getCell(4);
    assert.equal(typeof c.value, 'string', `password ${i} is a text cell, not a formula or a number`);
    assert.equal(c.value, pw, `password ${i} is exactly as saved`);
    assert.equal(c.numFmt, '@', `password ${i} has the text format`);
  });
  assert.equal(ws.getRow(2).getCell(2).value, 0); assert.equal(typeof ws.getRow(3).getCell(2).value, 'number', 'a number field holds a number');
  assert.equal(ws.getRow(2).getCell(3).value, 'S0');
});

test('buildWorkbook: the header row is the import template\'s, plus the decommissioned state; the notes sheet is last', async () => {
  const rows = [rec({ name: 'a' }, { root_pw: 'one', admin_pw: 'two' }), rec({ name: 'b' }, {}, { is_decommissioned: true }), rec({ name: 'c' }, { admin_pw: 'three' })];
  const { workbook, stats } = svc.buildWorkbook([{ page: fixturePage(), rows }], { exportedAt: new Date('2026-12-29T10:30:00Z') });
  const wb = await reread(workbook);
  assert.deepEqual(wb.worksheets.map((w) => w.name), ['Servers', 'Notes'], 'the data sheet is first (an import reads the first sheet), the notes sheet last');
  const ws = wb.worksheets[0];
  assert.deepEqual(ws.getRow(1).values.slice(1), ['Server Name *', 'Cost', 'Serial', 'Root Password', 'Admin Password', 'Decommissioned']);
  assert.equal(ws.getRow(1).font.bold, true); assert.equal(ws.views[0].state, 'frozen');
  assert.deepEqual([2, 3, 4].map((r) => ws.getRow(r).getCell(6).value || ''), ['', 'Yes', '']);
  assert.equal(ws.getRow(3).getCell(4).value || '', '', 'a record without a saved password has an empty cell'); assert.equal(ws.getRow(4).getCell(5).value, 'three');
  assert.deepEqual(stats.sheets, [{ slug: 'servers', title: 'Servers', records: 3, passwords: 3 }]);
  const notes = wb.worksheets[1].getColumn(1).values.filter(Boolean).join('\n');
  assert.match(notes, /plain text/); assert.match(notes, /audit log/); assert.match(notes, /2026-12-29 10:30 UTC/); assert.match(notes, /3 record\(s\) and 3 password\(s\) on 1 sheet\(s\)/);
  assert.doesNotMatch(notes, /could not be decrypted/, 'the warning line appears only when something failed');
  assert.ok(!notes.includes('one') || !/\bone\b/.test(notes.replace('one sheet', '')), 'the notes never repeat a password');
});

test('buildWorkbook: a field named Decommissioned keeps its column and no second one is added', async () => {
  const page = fixturePage({ config: { fields: [{ key: 'name', label: 'Name', type: 'text' }, { key: 'decommissioned', label: 'Decommissioned', type: 'text' }, { key: 'pw', label: 'Password', type: 'password' }] } });
  const { workbook } = svc.buildWorkbook([{ page, rows: [rec({ name: 'x', decommissioned: 'maybe' }, { pw: 'p', }, { is_decommissioned: true })] }]);
  const ws = (await reread(workbook)).worksheets[0];
  assert.deepEqual(ws.getRow(1).values.slice(1), ['Name', 'Decommissioned', 'Password']); assert.equal(ws.getRow(2).getCell(2).value, 'maybe');
});

test('buildWorkbook: a password that cannot be decrypted is left empty and counted, the rest is exported', async () => {
  const rows = [rec({ name: 'ok' }, { root_pw: 'fine' }), { data: { name: 'old' }, secrets: { root_pw: 'v1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }, is_decommissioned: false },
    { data: { name: 'legacy' }, secrets: { root_pw: 'plain-not-v1' }, is_decommissioned: false }];
  const { workbook, stats } = svc.buildWorkbook([{ page: fixturePage(), rows }]);
  assert.equal(stats.undecryptable, 2); assert.equal(stats.passwords, 1);
  const wb = await reread(workbook); const ws = wb.worksheets[0];
  assert.equal(ws.getRow(2).getCell(4).value, 'fine'); assert.equal(ws.getRow(3).getCell(4).value || '', ''); assert.equal(ws.getRow(4).getCell(4).value || '', '');
  assert.match(wb.worksheets[1].getColumn(1).values.filter(Boolean).join('\n'), /2 saved password\(s\) could not be decrypted/);
});

test('buildWorkbook: several pages give one sheet each, named safely and uniquely, in the order given', async () => {
  const mk = (slug, title) => fixturePage({ slug, title });
  const { workbook, stats } = svc.buildWorkbook([
    { page: mk('a', 'Prod / Linux [1]'), rows: [rec({ name: 'a1' }, { root_pw: 'x1' })] },
    { page: mk('b', 'prod / linux [1]'), rows: [rec({ name: 'b1' }, { root_pw: 'x2' }), rec({ name: 'b2' }, { root_pw: 'x3' })] },
    { page: mk('c', 'Notes'), rows: [] },
  ]);
  const names = (await reread(workbook)).worksheets.map((w) => w.name);
  assert.deepEqual(names, ['Prod Linux 1', 'prod linux 1 (2)', 'Notes', 'Notes (2)'], 'a page called Notes does not clash with the notes sheet');
  assert.deepEqual(stats.sheets.map((s) => [s.slug, s.records, s.passwords]), [['a', 1, 1], ['b', 2, 2], ['c', 0, 0]]);
  assert.equal(stats.records, 3); assert.equal(stats.passwords, 3);
});

test('buildWorkbook: a page without records still gets its sheet with the header row', async () => {
  const { workbook } = svc.buildWorkbook([{ page: fixturePage(), rows: [] }]);
  const ws = (await reread(workbook)).worksheets[0];
  assert.equal(ws.rowCount, 1); assert.equal(ws.getRow(1).getCell(1).value, 'Server Name *');
});

// ------------------------------------------------------------------------------------------------ audit before send
const fakeRes = (log) => ({ headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, send(b) { log.push('send'); this.body = b; } });
const fakeReq = () => ({ user: { id: 7, email: 'boss@example.com' }, ip: '10.1.2.3' });
const withStub = async (fn, stub) => { const orig = db.query; db.query = stub; try { return await fn(); } finally { db.query = orig; } };

test('sendWorkbook: the audit entry is written BEFORE the file is sent, holds counts and no password, and the file has the no-store headers', async () => {
  const log = []; const calls = []; const res = fakeRes(log);
  await withStub(() => svc.sendWorkbook(fakeReq(), res, [{ page: fixturePage(), rows: [rec({ name: 'a' }, { root_pw: 'Sup3r-Secret!' })] }], { entity: 'page:servers', filename: 'x.xlsx', meta: { filtered: true } }),
    async (sql, params) => { log.push('audit'); calls.push({ sql, params }); return { rows: [] }; });
  assert.deepEqual(log, ['audit', 'send'], 'recorded first, sent second');
  assert.equal(calls.length, 1); assert.match(calls[0].sql, /INSERT INTO audit_logs/);
  const [uid, email, action, entity, entityId, details, ip] = calls[0].params;
  assert.equal(uid, 7); assert.equal(email, 'boss@example.com'); assert.equal(action, 'export_passwords'); assert.equal(entity, 'page:servers'); assert.equal(entityId, null); assert.equal(ip, '10.1.2.3');
  const d = JSON.parse(details);
  assert.equal(d.records, 1); assert.equal(d.passwords, 1); assert.equal(d.undecryptable, 0); assert.equal(d.filtered, true); assert.deepEqual(d.pages, [{ slug: 'servers', title: 'Servers', records: 1, passwords: 1 }]);
  assert.ok(!details.includes('Sup3r-Secret!'), 'a password is never written to the audit log');
  assert.equal(res.headers['cache-control'], 'no-store'); assert.equal(res.headers['content-type'], svc.XLSX_MIME); assert.equal(res.headers['content-disposition'], 'attachment; filename="x.xlsx"');
  assert.ok(Buffer.isBuffer(res.body) && res.body.length > 500 && res.body.subarray(0, 2).toString() === 'PK', 'a real xlsx (zip) file');
});

test('sendWorkbook: when the audit entry cannot be written, NOTHING is sent', async () => {
  const log = []; const res = fakeRes(log);
  await assert.rejects(withStub(() => svc.sendWorkbook(fakeReq(), res, [{ page: fixturePage(), rows: [rec({ name: 'a' }, { root_pw: 'x' })] }], { entity: 'page:servers', filename: 'x.xlsx' }),
    async () => { throw new Error('audit table is down'); }), /audit table is down/);
  assert.deepEqual(log, [], 'no file was sent'); assert.equal(res.body, undefined); assert.equal(res.headers['content-type'], undefined, 'not even a header');
});

test('sendWorkbook: more records than the limit are refused with a clear 400, before anything is decrypted, recorded or sent', async () => {
  const log = []; const res = fakeRes(log); let touched = 0;
  const rows = new Array(svc.MAX_ROWS + 1).fill({ data: {}, secrets: { root_pw: 'v1:not-decrypted-because-refused-first' }, is_decommissioned: false });
  await assert.rejects(withStub(() => svc.sendWorkbook(fakeReq(), res, [{ page: fixturePage(), rows }], { entity: 'page:servers', filename: 'x.xlsx' }),
    async () => { touched += 1; return { rows: [] }; }), (e) => e.status === 400 && /Too many records/.test(e.message) && /20,000/.test(e.message));
  assert.equal(touched, 0, 'no audit entry for a refused export'); assert.deepEqual(log, []);
  // the limit counts every sheet together
  const half = new Array(svc.MAX_ROWS / 2 + 1).fill({ data: {}, secrets: {}, is_decommissioned: false });
  await assert.rejects(withStub(() => svc.sendWorkbook(fakeReq(), fakeRes([]), [{ page: fixturePage(), rows: half }, { page: fixturePage({ slug: 'b', title: 'B' }), rows: half }], { entity: 'x', filename: 'x.xlsx' }), async () => ({ rows: [] })),
    (e) => e.status === 400);
});

test('sendWorkbook: a user without an id or email (a system call) is still recorded, with nulls', async () => {
  const calls = [];
  await withStub(() => svc.sendWorkbook({ user: {} }, fakeRes([]), [{ page: fixturePage(), rows: [] }], { entity: 'x', filename: 'x.xlsx' }), async (s, p) => { calls.push(p); return { rows: [] }; });
  assert.equal(calls[0][0], null); assert.equal(calls[0][1], null); assert.equal(calls[0][6], null);
});
