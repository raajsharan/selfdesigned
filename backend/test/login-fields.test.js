// Unit tests of utils/loginFields: which fields of a records page hold the login used to reach the host (no database, no server).
//   npm run test:login-fields
const test = require('node:test');
const assert = require('node:assert/strict');
const { loginFields } = require('../src/utils/loginFields');

const F = (key, label, type = 'text') => ({ key, label, type });
const DEFAULTS = { login_user_fields: 'ssh_username, username, login', login_pass_fields: 'ssh_password, password' };   // what the ME and Nessus pages ship with
const labels = (r) => ({ user: r.user && r.user.label, password: r.password && r.password.label });

test('"Asset Username" / "Asset Password" are found although the settings list other names', () => {
  const fields = [F('vm_name', 'VM Name'), F('assigned_user', 'Assigned User'), F('os_hostname', 'OS Hostname'), F('asset_username', 'Asset Username'), F('asset_password', 'Asset Password', 'password'), F('remarks', 'Additional Remarks')];
  assert.deepEqual(labels(loginFields(fields, DEFAULTS)), { user: 'Asset Username', password: 'Asset Password' });
  assert.deepEqual(labels(loginFields(fields, {})), { user: 'Asset Username', password: 'Asset Password' });
  assert.deepEqual(labels(loginFields(fields)), { user: 'Asset Username', password: 'Asset Password' });
});

test('the names listed in the settings win over what is guessed', () => {
  const fields = [F('asset_username', 'Asset Username'), F('asset_password', 'Asset Password', 'password'), F('ssh_username', 'SSH Username'), F('ssh_password', 'SSH Password', 'password')];
  assert.deepEqual(labels(loginFields(fields, DEFAULTS)), { user: 'SSH Username', password: 'SSH Password' });
  assert.deepEqual(labels(loginFields(fields, { login_user_fields: 'asset username', login_pass_fields: 'Asset_Password' })), { user: 'Asset Username', password: 'Asset Password' });
  // a listed name that is not on the page does not stop the detection
  assert.deepEqual(labels(loginFields(fields, { login_user_fields: 'nope', login_pass_fields: 'nope' })), { user: 'SSH Username', password: 'SSH Password' });
});

test('a management-controller, database or vCenter login on the same page is never guessed as the host login', () => {
  const idracFirst = [F('idrac_username', 'iDRAC Username'), F('idrac_password', 'iDRAC Password', 'password'), F('asset_username', 'Asset Username'), F('asset_password', 'Asset Password', 'password')];
  assert.deepEqual(labels(loginFields(idracFirst, DEFAULTS)), { user: 'Asset Username', password: 'Asset Password' });
  const onlyIdrac = [F('username', 'Username'), F('idrac_password', 'iDRAC Password', 'password')];
  assert.equal(loginFields(onlyIdrac, DEFAULTS).password, null, 'no OS password on the page: nothing is guessed');
  for (const label of ['ILO Password', 'BMC Password', 'IPMI Password', 'vCenter Password', 'DB Password', 'SQL Password', 'SNMP Community', 'LDAP Password']) {
    assert.equal(loginFields([F('x', label, 'password')], {}).password, null, label);
  }
  // an administrator can still name such a field in the setting
  assert.equal(loginFields(onlyIdrac, { login_pass_fields: 'idrac password' }).password.label, 'iDRAC Password');
});

test('a person, a date or a note is not a login name', () => {
  const fields = [F('assigned_user', 'Assigned User'), F('owner', 'Owner'), F('requested_by', 'Requested by user'), F('contact', 'Contact name'), F('pw', 'Password', 'password')];
  assert.equal(loginFields(fields, {}).user, null);
  assert.equal(loginFields([...fields, F('login_id', 'Login ID')], {}).user.label, 'Login ID');
});

test('the usual names still work: SSH, OS, admin / root, a single odd name', () => {
  assert.deepEqual(labels(loginFields([F('u', 'User'), F('p1', 'Other Password', 'password'), F('p2', 'SSH Password', 'password')], {})), { user: 'User', password: 'SSH Password' });
  assert.deepEqual(labels(loginFields([F('u', 'Login ID'), F('s', 'Secret', 'password')], {})), { user: 'Login ID', password: 'Secret' });
  assert.deepEqual(labels(loginFields([F('r', 'Root Login'), F('a', 'Admin Password', 'password'), F('b', 'Backup Password', 'password')], {})), { user: 'Root Login', password: 'Admin Password' });
});

test('several password fields and nothing to tell them apart: none is guessed', () => {
  const r = loginFields([F('a', 'Secret A', 'password'), F('b', 'Secret B', 'password')], DEFAULTS);
  assert.equal(r.password, null);
});

test('no password field, or fields without a type, do not throw', () => {
  assert.deepEqual(loginFields([], DEFAULTS), { user: null, password: null });
  assert.deepEqual(loginFields([{ key: 'username' }, { key: 'password', type: 'password' }], DEFAULTS), { user: { key: 'username' }, password: { key: 'password', type: 'password' } });
  assert.deepEqual(loginFields([F('a', 'A')], null), { user: null, password: null });
});
