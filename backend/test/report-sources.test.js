// Report Builder coverage guard. Pure node:test: no database, no server, nothing is queried.
//   cd backend && npm run test:reports         (or: node --test test/report-sources.test.js)
//
// You are probably here because a test failed after you added a page. The message of the failing test says what to do; in short:
//   * a new key in backend/src/config/pages.js needs EITHER a source in BUILTIN OR an entry in NOT_REPORTABLE (with the reason),
//     both in backend/src/services/reportBuilder/registry.js. Pages designed in the Page Designer need nothing: they are sources automatically.
//   * a source lists only whitelisted, non-secret columns (see "Report Builder" in README.md).
const test = require('node:test');
const assert = require('node:assert/strict');

// Nothing in this file may reach a real database: should something query by mistake, the connection is refused.
process.env.DB_NAME = 'inv_unit_test_never_connected'; delete process.env.DATABASE_URL;
process.env.DB_HOST = '127.0.0.1'; process.env.DB_PORT = '1'; process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'unused';

const { PAGES } = require('../src/config/pages');
const reg = require('../src/services/reportBuilder/registry');
const { BUILTIN, NOT_REPORTABLE, validateSource, buildPageSource, resolve, MAX_SOURCES, FIELD_TYPES, SOURCE_KEY_RE, FIELD_KEY_RE } = reg;

const SELF = 'report-builder';   // the page of the Report Builder itself is never a source
const FORBIDDEN = /password|secret|token_secret|credential|idrac|asset_snapshot/i;
const HOW_TO = 'See the header of backend/src/services/reportBuilder/registry.js and "Report Builder" in README.md.';
const accessKeys = new Set(BUILTIN.map((s) => s.access));
const sqlOf = (s) => [s.from, ...s.where, s.identity, ...(s.scope ? [s.scope.current, s.scope.former] : []), ...s.fields.map((f) => f.sql)];

// ---------------------------------------------------------------------------------------------------- every page is covered
test('every page key of config/pages.js is a report source or is listed in NOT_REPORTABLE', () => {
  const missing = PAGES.filter((k) => k !== SELF && !accessKeys.has(k) && !Object.prototype.hasOwnProperty.call(NOT_REPORTABLE, k));
  assert.equal(missing.length, 0,
    `\n\nThe Report Builder does not know the page${missing.length > 1 ? 's' : ''}: ${missing.map((k) => `"${k}"`).join(', ')}  (backend/src/config/pages.js)\n\n` +
    'Edit backend/src/services/reportBuilder/registry.js and, for each page, do ONE of these:\n' +
    "  A) The page shows data that people may want in a report: add a source to BUILTIN with  access: '<page key>'.\n" +
    '     Copy a neighbouring entry: key, label, group, description, access, from, where, scope (what "current" means, optional), fields (a WHITELIST of non-secret columns,\n' +
    '     each cast to its type), defaultColumns and identity (a unique id per row). Use the same field keys as the other sources for the same idea (name, ip, os, host ...).\n' +
    "  B) It is not report data (settings, a summary calculated from other sources, a live external API): add  '<page key>': 'why it is not reportable'  to NOT_REPORTABLE.\n" +
    '(A page designed in the Page Designer needs nothing: it is a source automatically.)\n' +
    `${HOW_TO}\n`);
});

test('NOT_REPORTABLE has no stale, contradictory or unexplained entries', () => {
  const stale = Object.keys(NOT_REPORTABLE).filter((k) => !PAGES.includes(k));
  assert.equal(stale.length, 0, `NOT_REPORTABLE lists ${stale.join(', ')}, which is not a page key of backend/src/config/pages.js (a typo, or the page was removed): fix or delete the entry.`);
  const both = Object.keys(NOT_REPORTABLE).filter((k) => accessKeys.has(k));
  assert.equal(both.length, 0, `${both.join(', ')} is a report source AND listed in NOT_REPORTABLE: keep one of the two (remove the NOT_REPORTABLE entry if the source is wanted).`);
  for (const [k, why] of Object.entries(NOT_REPORTABLE)) {
    assert.ok(typeof why === 'string' && why.trim().length >= 15, `NOT_REPORTABLE["${k}"] needs a reason: a sentence saying why this page is not offered in the Report Builder.`);
  }
});

test('every source "access" is a real page key, and no source is gated by the Report Builder page itself', () => {
  for (const s of BUILTIN) {
    assert.ok(PAGES.includes(s.access), `Source "${s.key}": access "${s.access}" is not a page key of backend/src/config/pages.js. It must be the page a user needs to open to see this data.`);
    assert.notEqual(s.access, SELF, `Source "${s.key}": access must be the page the DATA belongs to, not "${SELF}" (that page is open to every viewer).`);
  }
});

// ---------------------------------------------------------------------------------------------------- the definitions
test('source keys are unique, well-formed and never use the reserved "page:" prefix', () => {
  const seen = new Set();
  for (const s of BUILTIN) {
    assert.match(s.key, SOURCE_KEY_RE, `Source key "${s.key}" must match ${SOURCE_KEY_RE}`);
    assert.ok(!s.key.startsWith('page:'), `Source key "${s.key}": "page:" is reserved for pages designed in the Page Designer (page:<slug>).`);
    assert.ok(!seen.has(s.key), `Source key "${s.key}" is registered twice: keys must be unique.`);
    seen.add(s.key);
  }
  assert.ok(BUILTIN.length > 0);
});

test('every source passes validateSource (fields, types, defaultColumns, scope, identity, plain SQL)', () => {
  for (const s of BUILTIN) assert.doesNotThrow(() => validateSource(s), (e) => e);
});

test('field keys are valid and unique per source; types are text | number | date | datetime | boolean', () => {
  for (const s of BUILTIN) {
    const keys = new Set();
    for (const f of s.fields) {
      assert.match(f.key, FIELD_KEY_RE, `Source "${s.key}": field key "${f.key}" must match ${FIELD_KEY_RE}`);
      assert.notEqual(f.key, '_source', `Source "${s.key}": "_source" is added by the engine; pick another key.`);
      assert.ok(!keys.has(f.key), `Source "${s.key}": field key "${f.key}" is listed twice.`);
      keys.add(f.key);
      assert.ok(FIELD_TYPES.includes(f.type), `Source "${s.key}", field "${f.key}": type "${f.type}" is not one of ${FIELD_TYPES.join(', ')}.`);
    }
    for (const c of s.defaultColumns) assert.ok(keys.has(c), `Source "${s.key}": defaultColumns names "${c}", which is not one of its fields.`);
  }
});

test('each field sql is cast to its declared type, so sources can be combined (UNION ALL)', () => {
  const cast = { text: 'text', number: 'numeric', date: 'date', datetime: 'timestamptz', boolean: 'boolean' };
  for (const s of BUILTIN) {
    for (const f of s.fields) {
      assert.ok(f.sql.startsWith('(') && f.sql.endsWith(`)::${cast[f.type]}`),
        `Source "${s.key}", field "${f.key}" (${f.type}): the sql must read  (<expression>)::${cast[f.type]}  so every source gives the same type. Build the field with the text()/num()/date()/dt()/bool() helpers.`);
    }
  }
});

test('the same field key has the same type in every source (so sources combine in one report)', () => {
  const type = new Map();
  for (const s of BUILTIN) {
    for (const f of s.fields) {
      if (type.has(f.key)) assert.equal(type.get(f.key).type, f.type, `Field key "${f.key}" is ${type.get(f.key).type} in "${type.get(f.key).source}" but ${f.type} in "${s.key}". Use the same type, or another key for the other idea.`);
      else type.set(f.key, { type: f.type, source: s.key });
    }
  }
});

// ---------------------------------------------------------------------------------------------------- secrets never get in
test('no password, secret, token, credential, iDRAC or snapshot column appears in any source', () => {
  for (const s of BUILTIN) {
    for (const text of [s.key, ...s.fields.map((f) => f.key), ...sqlOf(s)]) {
      const hit = FORBIDDEN.exec(text);
      assert.equal(hit, null, `Source "${s.key}": "${hit && hit[0]}" appears in  ${String(text).slice(0, 120)}\nCredentials, secrets and raw snapshots must never be selectable, filterable, groupable or exportable. Remove that column from the source.`);
    }
  }
});

test('no login, raw JSON or discovery-server address column is exposed either', () => {
  const login = /\.(token_id|username|realm|password_hash|secrets|raw|custom|data|criteria|datastores|storages|asset_snapshot|notes|imported_by)\b/i;
  const server = /\bs\.(host|port|username|realm|token_id|verify_ssl|record_id|detached_record_id|last_error|stats_error|compat_mode)\b/i;
  for (const s of BUILTIN) {
    for (const text of sqlOf(s)) {
      assert.ok(!login.test(text) && !server.test(text),
        `Source "${s.key}": this SQL reads a column that holds a login, the address of a discovery server, free notes or a raw JSON blob:\n  ${text.slice(0, 160)}\nList only plain inventory columns (see the header of registry.js).`);
    }
  }
});

test('the SQL of a source is constant text: one plain expression, no statement separators or comments', () => {
  for (const s of BUILTIN) for (const text of sqlOf(s)) assert.ok(!/;|--|\/\*|\*\//.test(text), `Source "${s.key}": ";", "--" or a comment in ${text.slice(0, 100)}`);
});

// ---------------------------------------------------------------------------------------------------- validateSource itself
test('validateSource rejects malformed definitions with a clear message', () => {
  const ok = () => JSON.parse(JSON.stringify(BUILTIN.find((s) => s.key === 'tenable-assets')));
  const bad = (mutate, re) => { const d = ok(); mutate(d); assert.throws(() => validateSource(d), re); };
  assert.doesNotThrow(() => validateSource(ok()));
  assert.throws(() => validateSource(null), /not an object/);
  bad((d) => { d.key = 'Bad Key'; }, /key must match/);
  bad((d) => { d.key = 'page:assets'; }, /reserved/);
  bad((d) => { d.access = 'no-such-page'; }, /not a page key/);
  bad((d) => { d.from = ''; }, /from must be/);
  bad((d) => { d.where = []; }, /where must be a list/);
  bad((d) => { d.scope = { current: 'TRUE' }; }, /scope\.former/);
  bad((d) => { d.fields = []; }, /fields must be/);
  bad((d) => { d.fields[0].type = 'money'; }, /expected one of/);
  bad((d) => { d.fields[1].key = d.fields[0].key; }, /listed twice/);
  bad((d) => { d.fields[0].key = 'Has-Dash'; }, /must match/);
  bad((d) => { d.fields[0].key = '_source'; }, /reserved/);
  bad((d) => { d.defaultColumns = ['nope']; }, /not one of its fields/);
  bad((d) => { d.identity = ''; }, /identity must be/);
  bad((d) => { d.fields[0].sql = 'a.hostname; DROP TABLE x'; }, /one plain expression/);
  bad((d) => { d.fields[0].sql = '(a.hostname -- x\n)::text'; }, /one plain expression/);
  bad((d) => { d.fields.push({ key: 'pw', label: 'Pw', type: 'text', sql: '(a.password_encrypted)::text' }); }, /must never appear/);
  bad((d) => { d.fields.push({ key: 'idrac_ip', label: 'x', type: 'text', sql: "('x')::text" }); }, /must never appear/);
  bad((d) => { d.pageGate = { id: 'p.id' }; }, /pageGate/);
});

// ---------------------------------------------------------------------------------------------------- pages designed in the Page Designer
const page = (fields, extra = {}) => ({ id: 7, slug: 'asset-inventory', title: 'Asset Inventory', description: 'All assets', config: { fields }, ...extra });
const FIELDS = [
  { key: 'vm_name', label: 'VM Name', type: 'text', role: 'name' }, { key: 'ip_address', label: 'IP', type: 'ip', role: 'ip' }, { key: 'state', label: 'Status', type: 'select', role: 'status' },
  { key: 'patched', label: 'Patched', type: 'date', role: 'last_patched' },
  { key: 'serial', label: 'Serial', type: 'text' }, { key: 'cpu', label: 'CPU', type: 'number' }, { key: 'bought', label: 'Bought', type: 'date' }, { key: 'active', label: 'Active', type: 'boolean' },
  { key: 'notes', label: 'Notes', type: 'textarea' }, { key: 'mac2', label: 'MAC 2', type: 'mac' }, { key: 'idrac_ip', label: 'iDRAC IP', type: 'ip' },
  { key: 'admin_password', label: 'Admin password', type: 'password' }, { key: 'sugg', label: 'Suggested', type: 'hostname_suggest' },
  { key: 'ssh_pass', label: 'SSH password', type: 'text' }, { key: 'k1', label: 'API token', type: 'text' }, { key: 'client_secret', label: 'Client', type: 'text' }, { key: 'apikey', label: 'Key', type: 'text' }, { key: 'pwd', label: 'Pwd', type: 'text' },
  { key: 'bad key', label: 'Bad', type: 'text' }, { key: "a'b", label: 'Quote', type: 'text' }, { key: 'x'.repeat(60), label: 'Too long', type: 'text' },
];

test('a designed page becomes a valid source: roles keep their name, other fields are f_<key>, meta fields are added', () => {
  const s = buildPageSource(page(FIELDS));
  assert.doesNotThrow(() => validateSource(s, { dynamic: true }));
  const keys = s.fields.map((f) => f.key);
  assert.deepEqual(keys, ['name', 'ip', 'status', 'last_patched', 'f_serial', 'f_cpu', 'f_bought', 'f_active', 'f_notes', 'f_mac2', 'f_idrac_ip', 'created_at', 'updated_at', 'record_state']);
  const type = Object.fromEntries(s.fields.map((f) => [f.key, f.type]));
  assert.deepEqual(type, { name: 'text', ip: 'text', status: 'text', last_patched: 'date', f_serial: 'text', f_cpu: 'number', f_bought: 'date', f_active: 'boolean', f_notes: 'text', f_mac2: 'text', f_idrac_ip: 'text',
    created_at: 'datetime', updated_at: 'datetime', record_state: 'text' });
  assert.equal(s.key, 'page:asset-inventory'); assert.equal(s.access, 'page:asset-inventory'); assert.equal(s.label, 'Asset Inventory'); assert.equal(s.group, 'Inventory pages');
  assert.equal(s.fields.find((f) => f.key === 'name').label, 'VM Name', "the label is the page's own");
  assert.equal(s.fields.find((f) => f.key === 'name').sql, '(r.vm_name)::text');
  assert.equal(s.fields.find((f) => f.key === 'last_patched').sql, '(r.last_patched_at)::date');
  assert.deepEqual(s.defaultColumns, ['name', 'ip', 'status', 'last_patched', 'f_serial', 'f_cpu'], 'the first 6 fields in the page\'s own order');
  assert.deepEqual(s.where, ['r.page_id = 7', 'r.is_deleted = FALSE'], 'the page id is an integer literal; deleted records are never included');
  assert.equal(s.scope.current, 'r.is_decommissioned = FALSE'); assert.equal(s.scope.former, 'r.is_decommissioned = TRUE');
});

test('a designed page never exposes password fields, credential-looking names, unsafe keys or the secrets column', () => {
  const s = buildPageSource(page(FIELDS));
  const joined = JSON.stringify(s.fields) + s.from + s.where.join('');
  for (const bad of ['admin_password', 'sugg', 'ssh_pass', 'k1', 'client_secret', 'apikey', 'pwd', 'bad key', "a'b", 'secrets']) assert.ok(!joined.includes(bad), `"${bad}" must not reach a designed page source`);
  for (const f of s.fields.filter((x) => x.key.startsWith('f_'))) {
    const used = [...f.sql.matchAll(/r\.data->>'([^']*)'/g)].map((m) => m[1]);
    assert.ok(used.length > 0 && used.every((k) => k === f.key.slice(2) && /^[a-z][a-z0-9_]{0,40}$/.test(k)), `${f.key}: only its own validated key may be read from the record data (got ${used})`);
  }
  assert.ok(!/;|--|\/\*/.test(JSON.stringify(s.fields)));
});

test('a designed page: typed readers turn bad values into NULL (nested CASE, whitelisted keys)', () => {
  const s = buildPageSource(page(FIELDS));
  const sql = (k) => s.fields.find((f) => f.key === k).sql;
  assert.match(sql('f_cpu'), /^\(CASE WHEN r\.data->>'cpu' ~ '\^-\?\[0-9\]\+\(\\\.\[0-9\]\+\)\?\$' AND length\(r\.data->>'cpu'\) <= 30 THEN \(r\.data->>'cpu'\)::numeric END\)::numeric$/);
  assert.match(sql('f_active'), /CASE r\.data->>'active' WHEN 'true' THEN TRUE WHEN 'false' THEN FALSE END/);
  const d = sql('f_bought');
  assert.match(d, /make_date\(/); assert.match(d, /THEN CASE WHEN substr\(r\.data->>'bought', 1, 4\)::int >= 1 THEN CASE WHEN date_part\('month'/, 'the casts only run inside the CASE branch after the regex matched');
  assert.ok(!/ AND substr\(/.test(d), 'never `regex AND cast` in one condition: PostgreSQL may evaluate AND parts in any order');
});

test('a designed page with no usable fields still gets a valid source', () => {
  for (const fields of [[], [{ key: 'pw', label: 'Pw', type: 'password' }], undefined]) {
    const s = buildPageSource({ id: 3, slug: 'p3', title: 'P3', description: null, config: fields === undefined ? {} : { fields } });
    assert.doesNotThrow(() => validateSource(s, { dynamic: true }));
    assert.deepEqual(s.fields.map((f) => f.key), ['created_at', 'updated_at', 'record_state']);
    assert.deepEqual(s.defaultColumns, ['record_state', 'created_at']);
    assert.equal(s.description, 'Records of the page "P3".');
  }
});

test('a designed page source refuses a page id that is not an integer (it is inlined into the SQL)', () => {
  for (const id of ['7; DROP TABLE x', '1 OR 1=1', null, undefined, 0, -1, 1.5, NaN]) assert.throws(() => buildPageSource(page([], { id })), /positive integer/, `id ${String(id)}`);
});

test('two fields with the same role: the first keeps the role, the second becomes f_<key>', () => {
  const s = buildPageSource(page([{ key: 'n1', label: 'A', type: 'text', role: 'name' }, { key: 'n2', label: 'B', type: 'text', role: 'name' }, { key: 'x', label: 'X', type: 'text', role: 'nonsense' }]));
  assert.deepEqual(s.fields.slice(0, 3).map((f) => f.key), ['name', 'f_n2', 'f_x']);
});

// ---------------------------------------------------------------------------------------------------- resolve(): the checks that need no database
const user = (...pages) => ({ pages: new Set(pages) });
const rejects = async (p, status, re) => { try { await p; } catch (e) { assert.equal(e.status, status, `${e.message}`); if (re) assert.match(e.message, re); return; } assert.fail(`expected status ${status}`); };

test('resolve: returns copies of the requested sources, in the requested order', async () => {
  const out = await resolve(user('vmware', 'proxmox'), ['proxmox-vms', 'vmware-vms']);
  assert.deepEqual(out.map((d) => d.key), ['proxmox-vms', 'vmware-vms']);
  for (const d of out) assert.deepEqual(Object.keys(d).sort(), ['access', 'defaultColumns', 'description', 'fields', 'from', 'group', 'identity', 'key', 'label', 'scope', 'where']);
  out[0].fields.pop(); out[0].where.push('FALSE');
  assert.equal(BUILTIN.find((s) => s.key === 'proxmox-vms').where.length, 1, 'changing a resolved copy must not change the registry');
  assert.deepEqual(await resolve(user('vmware'), []), []);
});

test('resolve: 400 for a list that is not a list, an unknown key, a duplicate, more than 20 or a malformed page key', async () => {
  const u = user('vmware');
  await rejects(resolve(u, 'vmware-vms'), 400, /list/);
  await rejects(resolve(u, [5]), 400);
  await rejects(resolve(u, ['nope']), 400, /Unknown data source "nope"/);
  await rejects(resolve(u, ['vmware-vms', 'vmware-vms']), 400, /twice/);
  await rejects(resolve(u, Array.from({ length: MAX_SOURCES + 1 }, (_, i) => `k${i}`)), 400, /at most 20/);
  await rejects(resolve(u, ["page:x'; DROP TABLE y;--"]), 400, /Unknown data source/);
  await rejects(resolve(u, ['page:' + 'a'.repeat(100)]), 400);
  await rejects(resolve(u, ['\u0000‮' + 'x'.repeat(500)]), 400);
});

test('resolve: 403 for a source the user may not use; the message names the source, not an internal key', async () => {
  await rejects(resolve(user('proxmox'), ['vmware-vms']), 403, /VMware VMs/);
  await rejects(resolve(user(), ['tenable-assets']), 403);
  await rejects(resolve(user('vmware'), ['vmware-vms', 'proxmox-vms']), 403);
});

test('every source of BUILTIN can be resolved by a user who holds its page (sources without a page gate need no database)', async () => {
  for (const s of BUILTIN.filter((x) => !x.pageGate)) {
    const [d] = await resolve(user(s.access), [s.key]);
    assert.equal(d.key, s.key); assert.deepEqual(d.fields, s.fields); assert.deepEqual(d.where, s.where);
  }
});

test('the registry is not changed by callers: BUILTIN and NOT_REPORTABLE are frozen', () => {
  assert.ok(Object.isFrozen(BUILTIN) && Object.isFrozen(BUILTIN[0]) && Object.isFrozen(BUILTIN[0].fields) && Object.isFrozen(NOT_REPORTABLE));
});
