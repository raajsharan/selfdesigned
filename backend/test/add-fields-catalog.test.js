// The Add-to-Inventory field catalog (addFieldsService): the extra details a discovered VM can supply (generation, memory type, uptime, snapshots, guest OS).
// Pure: no database, no server.
//   npm run test:add-fields
const test = require('node:test');
const assert = require('node:assert/strict');
const { CATALOG, targetField } = require('../src/services/addFieldsService');

const def = (key) => CATALOG.find((d) => d.key === key);
// a records page with these field labels and no roles, as the Page Designer makes one
const page = (...labels) => ({ config: { fields: labels.map((label, i) => ({ key: `f${i}`, label, type: 'text' })) } });
const lands = (key, label) => targetField(page(label), def(key));

const EXTRA = ['generation', 'memory_type', 'uptime', 'snapshot_count', 'oldest_snapshot', 'guest_os'];

test('catalog: keys are unique and every extra detail exists', () => {
  const keys = CATALOG.map((d) => d.key);
  assert.equal(new Set(keys).size, keys.length);
  for (const k of EXTRA) assert.ok(def(k), `${k} is in the catalog`);
});

test('catalog: the extra details are off until an admin turns them on, and carry a name pattern', () => {
  for (const k of EXTRA) {
    assert.equal(def(k).off, true, `${k} is off by default`);
    assert.ok(def(k).names instanceof RegExp, `${k} finds its page field by name`);
    assert.ok(def(k).goes, `${k} says in words where it goes`);
  }
});

test('catalog: a page field named like the detail receives it', () => {
  assert.ok(lands('generation', 'Generation'));
  assert.ok(lands('generation', 'VM Generation'));
  assert.ok(lands('memory_type', 'Memory Type'));
  assert.ok(lands('memory_type', 'Dynamic Memory'));
  assert.ok(lands('uptime', 'Uptime'));
  assert.ok(lands('uptime', 'VM Uptime'));
  assert.ok(lands('snapshot_count', 'Snapshots'));
  assert.ok(lands('snapshot_count', 'Snapshot Count'));
  assert.ok(lands('snapshot_count', 'Number of Snapshots'));
  assert.ok(lands('oldest_snapshot', 'Oldest Snapshot'));
  assert.ok(lands('oldest_snapshot', 'First Snapshot Date'));
  assert.ok(lands('guest_os', 'Guest OS'));
  assert.ok(lands('guest_os', 'Guest OS Name'));
  assert.ok(lands('guest_os', 'OS Name'));
});

test('catalog: the new patterns do not grab fields that mean something else', () => {
  for (const k of EXTRA) {
    for (const label of ['OS', 'OS Version', 'Status', 'Operating System', 'Power State', 'Hostname', 'IP Address', 'Department', 'Location', 'Remarks']) {
      assert.equal(lands(k, label), null, `${k} must not land on "${label}"`);
    }
  }
  // the older OS fields keep their own fields
  assert.equal(targetField(page('Guest OS'), def('os_version')), null);
  assert.equal(targetField(page('OS Name'), def('os_version')), null);
});

test('catalog: a field that has a role is never taken by name', () => {
  const p = { config: { fields: [{ key: 'a', label: 'Uptime', type: 'text', role: 'owner' }, { key: 'b', label: 'Generation', type: 'text' }] } };
  assert.equal(targetField(p, def('uptime')), null);
  assert.equal(targetField(p, def('generation')).key, 'b');
});

test('catalog: a password, date or boolean field is not filled by name', () => {
  const p = { config: { fields: [{ key: 'a', label: 'Oldest Snapshot', type: 'date' }, { key: 'b', label: 'Uptime', type: 'boolean' }] } };
  assert.equal(targetField(p, def('oldest_snapshot')), null);
  assert.equal(targetField(p, def('uptime')), null);
});
