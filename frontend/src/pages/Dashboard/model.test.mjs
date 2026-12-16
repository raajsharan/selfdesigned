// Run with: node --test frontend/src/pages/Dashboard/model.test.mjs   (pure functions only: no browser, no server, no database)
import test from 'node:test';
import assert from 'node:assert/strict';
import { DESC, NOT_TILES, buildGroups, firstName, fmt, greeting, metricFor, summarize, tileCount } from './model.js';

const NOW = Date.parse('2026-12-16T12:00:00Z');
const hoursAgo = (h) => new Date(NOW - h * 3600 * 1000).toISOString();

const payload = (over = {}) => ({
  inventories: [{ key: 'servers', label: 'Servers', active: 120, decommissioned: 5 }, { key: 'laptops', label: 'Laptops', active: 1, decommissioned: 0 }],
  discovery: {
    vmware: 300, proxmox: 40, hyperv: 0, off: 12,
    servers: {
      vmware: { total: 3, enabled: 3, with_errors: 0, last_discovery_at: hoursAgo(2) },
      proxmox: { total: 2, enabled: 1, with_errors: 1, last_discovery_at: hoursAgo(2) },
      hyperv: null,
    },
  },
  migration: { total: 200, migrated: 50, by_status: [] },
  tenable: { row_count: 987, imported_at: hoursAgo(10) },
  spread: {}, recent: [],
  ...over,
});

test('greeting follows the local hour', () => {
  const at = (h) => new Date(2026, 11, 16, h, 0, 0);
  assert.equal(greeting(at(4)), 'Good evening');
  assert.equal(greeting(at(5)), 'Good morning');
  assert.equal(greeting(at(11)), 'Good morning');
  assert.equal(greeting(at(12)), 'Good afternoon');
  assert.equal(greeting(at(17)), 'Good afternoon');
  assert.equal(greeting(at(18)), 'Good evening');
  assert.equal(greeting(at(23)), 'Good evening');
});

test('firstName: full name first, then the e-mail, then nothing', () => {
  assert.equal(firstName({ full_name: '  Jane   Doe ' }), 'Jane');
  assert.equal(firstName({ full_name: '', email: 'jane.doe@example.com' }), 'Jane');
  assert.equal(firstName({ email: 'bob_smith@example.com' }), 'Bob');
  assert.equal(firstName({ email: '@example.com' }), '');
  assert.equal(firstName(null), '');
});

test('summarize adds the inventories and the discovery servers', () => {
  const s = summarize(payload(), NOW);
  assert.equal(s.live, 121); assert.equal(s.decom, 5); assert.equal(s.inventoryPages, 2);
  assert.equal(s.discovered, 340); assert.equal(s.serverTotal, 5);
  assert.equal(s.withErrors, 1); assert.equal(s.disabled, 1);
  assert.equal(s.migrationLeft, 150);
  assert.deepEqual(s.stale, []);
  assert.equal(s.attention, 2);   // errors + a disabled server; nothing is stale
});

test('summarize: stale means an enabled platform whose last discovery is 3 or more days old, or never finished', () => {
  const old = payload({ discovery: { vmware: 1, proxmox: 1, hyperv: 1, off: 0, servers: {
    vmware: { total: 1, enabled: 1, with_errors: 0, last_discovery_at: hoursAgo(72) },       // exactly 3 days: stale
    proxmox: { total: 1, enabled: 1, with_errors: 0, last_discovery_at: hoursAgo(71) },      // just inside
    hyperv: { total: 1, enabled: 1, with_errors: 0, last_discovery_at: null },               // never finished
  } } });
  assert.deepEqual(summarize(old, NOW).stale.map((p) => p.key), ['vmware', 'hyperv']);
  const off = payload({ discovery: { vmware: 1, proxmox: 0, hyperv: 0, off: 0, servers: { vmware: { total: 1, enabled: 0, with_errors: 0, last_discovery_at: null }, proxmox: null, hyperv: null } } });
  assert.deepEqual(summarize(off, NOW).stale, []);           // a disabled server is reported as disabled, not as behind
  assert.equal(summarize(off, NOW).disabled, 1);
});

test('summarize copes with an empty or missing payload', () => {
  for (const d of [null, undefined, {}, { inventories: [], discovery: { servers: {} }, migration: {} }]) {
    const s = summarize(d, NOW);
    assert.equal(s.live, 0); assert.equal(s.discovered, 0); assert.equal(s.attention, 0); assert.equal(s.migrationLeft, 0);
  }
});

test('metricFor: designed pages show their live records', () => {
  assert.deepEqual(metricFor('page:servers', payload(), NOW), { value: 120, unit: 'records', note: '5 decommissioned' });
  assert.deepEqual(metricFor('page:laptops', payload(), NOW), { value: 1, unit: 'record', note: '' });
  assert.equal(metricFor('page:a-view-page', payload(), NOW), null);   // a view page has no count of its own
});

test('metricFor: discovery tiles show VMs and flag errors or a late discovery', () => {
  const d = payload();
  assert.deepEqual(metricFor('vmware', d, NOW), { value: 300, unit: 'VMs', note: '3 servers', tone: '' });
  assert.deepEqual(metricFor('proxmox', d, NOW), { value: 40, unit: 'VMs', note: '1 server with errors', tone: 'warn' });
  assert.equal(metricFor('hyperv', d, NOW), null);                       // nothing discovered and no server
  const late = payload({ discovery: { ...payload().discovery, vmware: 1, servers: { ...payload().discovery.servers, vmware: { total: 1, enabled: 1, with_errors: 0, last_discovery_at: hoursAgo(100) } } } });
  assert.deepEqual(metricFor('vmware', late, NOW), { value: 1, unit: 'VM', note: 'Discovery is behind', tone: 'warn' });
});

test('metricFor: migration, decommissioned and Tenable', () => {
  const d = payload();
  assert.deepEqual(metricFor('migration', d, NOW), { value: '25%', unit: 'migrated', note: '50 of 200' });
  assert.equal(metricFor('migration', payload({ migration: { total: 0, migrated: 0 } }), NOW), null);
  assert.deepEqual(metricFor('migration', payload({ migration: { total: 3, migrated: 1 } }), NOW), { value: '33.3%', unit: 'migrated', note: '1 of 3' });
  assert.deepEqual(metricFor('decommissioned', d, NOW), { value: 5, unit: 'assets', note: '' });
  assert.equal(metricFor('decommissioned', payload({ inventories: [] }), NOW), null);
  assert.deepEqual(metricFor('tenable', d, NOW), { value: 987, unit: 'assets imported', note: '' });
  assert.equal(metricFor('tenable', payload({ tenable: null }), NOW), null);
  assert.equal(metricFor('weekly-report', d, NOW), null);
});

const Icon = () => null;
const GROUPS = [
  { group: 'Inventory', items: [{ key: 'dashboard', label: 'Dashboard', path: '/', icon: Icon }, { key: 'decommissioned', label: 'Decommissioned', path: '/decommissioned', icon: Icon }, { key: 'search', label: 'Global Search', path: '/search', icon: Icon }] },
  { group: 'Administration', items: [{ key: 'admin-pages', label: 'Page Designer', path: '/admin/pages', icon: Icon }, { key: 'admin-nav-order', label: 'Menu Order', path: '/admin/nav-order', icon: Icon }, { key: 'admin-new-thing', label: 'New Thing', path: '/admin/new', icon: Icon }] },
];
const DESIGNED = [{ slug: 'servers', title: 'Servers', icon: 'cloud', kind: 'records', description: 'Physical and virtual servers' }, { slug: 'all', title: 'All records', icon: 'database', kind: 'view', description: '' }];

test('buildGroups: designed pages first, then the menu groups, without the Dashboard or the Rearrange switch', () => {
  const g = buildGroups({ groups: GROUPS, designed: DESIGNED, d: payload(), now: NOW });
  assert.deepEqual(g.map((x) => x.title), ['Your inventories', 'Inventory', 'Administration']);
  assert.deepEqual(g[0].tiles.map((t) => t.path), ['/p/servers', '/p/all']);
  assert.deepEqual(g[1].tiles.map((t) => t.key), ['decommissioned', 'search']);
  assert.deepEqual(g[2].tiles.map((t) => t.key), ['admin-pages', 'admin-new-thing']);
  for (const k of NOT_TILES) assert.ok(!g.flatMap((x) => x.tiles).some((t) => t.key === k));
  assert.equal(tileCount(g), 6);
});

test('buildGroups: lines and figures on the tiles', () => {
  const t = buildGroups({ groups: GROUPS, designed: DESIGNED, d: payload(), now: NOW }).flatMap((g) => g.tiles);
  const by = (k) => t.find((x) => x.key === k);
  assert.equal(by('page:servers').desc, 'Physical and virtual servers');
  assert.equal(by('page:all').desc, 'A table across several pages');           // a view page with no description of its own
  assert.equal(by('page:servers').metric.value, 120);
  assert.equal(by('page:servers').iconName, 'cloud');
  assert.equal(by('search').desc, DESC.search);
  assert.equal(by('admin-new-thing').desc, '');                                // a page nobody described yet still gets a tile
  assert.equal(by('decommissioned').Icon, Icon);
});

test('buildGroups: the filter matches the name, the line and the group, and drops empty groups', () => {
  const run = (query) => buildGroups({ groups: GROUPS, designed: DESIGNED, d: payload(), query, now: NOW });
  assert.deepEqual(run('glob').map((g) => g.tiles.map((t) => t.key)), [['search']]);
  assert.deepEqual(run('  DESIGNER ').flatMap((g) => g.tiles.map((t) => t.key)), ['admin-pages']);
  assert.deepEqual(run('physical').flatMap((g) => g.tiles.map((t) => t.key)), ['page:servers']);   // matched on its line
  assert.deepEqual(run('administration').flatMap((g) => g.tiles.map((t) => t.key)), ['admin-pages', 'admin-new-thing']);   // matched on its group
  assert.deepEqual(run('zzz'), []);
  assert.equal(tileCount(run('')), 6);
});

test('buildGroups: nothing allowed, no tiles; no payload yet, tiles without figures', () => {
  assert.deepEqual(buildGroups({}), []);
  const g = buildGroups({ groups: GROUPS, designed: DESIGNED, d: null, now: NOW });
  assert.equal(tileCount(g), 6);
  assert.ok(g.flatMap((x) => x.tiles).every((t) => t.metric === null));
});

test('fmt', () => {
  assert.equal(fmt(1234567), '1,234,567'); assert.equal(fmt(0), '0'); assert.equal(fmt('x'), '-'); assert.equal(fmt(undefined), '-');
});
