// Pure tests of the Weekly Status Report: the slot arithmetic of the weekly save, the figures computed from the raw figures for a given reader, the ManageEngine state and the
// validation of what the API accepts. No server, no database, no clock of the machine (every moment is given).
//   npm run test:weekly-status-pure
const test = require('node:test');
const assert = require('node:assert/strict');
const { localDateString, lastSlot, nextSlot, dueSlot } = require('../src/services/weeklyStatus/schedule');
const { buildView, sectionData, percent, nestedTable } = require('../src/services/weeklyStatus/view');
const { agentIndex, meState, isManaged } = require('../src/services/weeklyStatus/agents');
const V = require('../src/services/weeklyStatus/validate');
const C = require('../src/services/weeklyStatus/constants');
const { makeCache, ttlFromEnv } = require('../src/services/weeklyStatus/cache');

const HOUR = 3600 * 1000;
const at = (y, m, d, h = 0, min = 0, s = 0, ms = 0) => new Date(y, m - 1, d, h, min, s, ms);   // local time, month 1-12
const ymd = (d) => localDateString(d);

// ------------------------------------------------------------------------------------------------ the slot arithmetic
test('schedule: localDateString is the LOCAL calendar date, padded', () => {
  assert.equal(ymd(at(2026, 1, 1, 0, 0, 0)), '2026-01-01');
  assert.equal(ymd(at(2026, 12, 31, 23, 59, 59, 999)), '2026-12-31');
  assert.equal(ymd(at(2028, 2, 29, 12)), '2028-02-29');
  assert.equal(ymd(at(2026, 7, 4, 0, 0, 0, 1)), '2026-07-04');
});

test('schedule: the calendar facts the tests below rely on', () => {
  assert.equal(at(2026, 1, 1).getDay(), 4, '1 Jan 2026 is a Thursday');
  assert.equal(at(2026, 12, 16).getDay(), 3, '16 Dec 2026 is a Wednesday');
  assert.equal(at(2028, 3, 1).getDay(), 3, '1 Mar 2028 is a Wednesday');
});

test('schedule: Wednesday 17:00, before / exactly at / after the slot', () => {
  const slot = at(2026, 12, 16, 17);
  const prev = at(2026, 12, 9, 17);
  assert.equal(lastSlot(at(2026, 12, 16, 16, 59, 59, 999), 3, 17).getTime(), prev.getTime(), 'one millisecond before the slot: still last week\'s');
  assert.equal(lastSlot(slot, 3, 17).getTime(), slot.getTime(), 'exactly at the slot: this slot');
  assert.equal(lastSlot(at(2026, 12, 16, 17, 0, 0, 1), 3, 17).getTime(), slot.getTime());
  assert.equal(lastSlot(at(2026, 12, 16, 23, 59), 3, 17).getTime(), slot.getTime());
  assert.equal(lastSlot(at(2026, 12, 17, 0, 0), 3, 17).getTime(), slot.getTime(), 'Thursday: still Wednesday\'s slot');
  assert.equal(lastSlot(at(2026, 12, 22, 12), 3, 17).getTime(), slot.getTime(), 'the next Tuesday: still that slot');
  assert.equal(lastSlot(at(2026, 12, 23, 16, 59), 3, 17).getTime(), slot.getTime(), 'the next Wednesday before 17:00');
  assert.equal(lastSlot(at(2026, 12, 23, 17), 3, 17).getTime(), at(2026, 12, 23, 17).getTime());
  assert.equal(nextSlot(at(2026, 12, 16, 16, 59), 3, 17).getTime(), slot.getTime());
  assert.equal(nextSlot(slot, 3, 17).getTime(), at(2026, 12, 23, 17).getTime(), 'at the slot, the NEXT one is a week later');
  assert.equal(nextSlot(at(2026, 12, 16, 17, 0, 0, 1), 3, 17).getTime(), at(2026, 12, 23, 17).getTime());
  assert.equal(ymd(lastSlot(at(2026, 12, 16, 20), 3, 17)), '2026-12-16');
});

test('schedule: every weekday and every hour (non-DST months): the slot is that weekday at that hour, at or before now, within a week; the next one is after now', () => {
  // 3 and 4 January 2026 and 15 / 16 July 2026 are far from every daylight saving change in every zone
  const moments = [at(2026, 1, 3, 0, 0), at(2026, 1, 3, 11, 30), at(2026, 1, 4, 23, 59, 59, 999), at(2026, 1, 7, 5), at(2026, 7, 15, 17, 0), at(2026, 7, 15, 12, 0, 0, 1), at(2026, 7, 16, 3, 15)];
  for (const now of moments) {
    for (let day = 0; day <= 6; day++) {
      for (let hour = 0; hour <= 23; hour++) {
        const last = lastSlot(now, day, hour); const next = nextSlot(now, day, hour);
        const tag = `${now.toString()} day ${day} hour ${hour}`;
        assert.equal(last.getDay(), day, `${tag}: weekday of the last slot`); assert.equal(last.getHours(), hour, `${tag}: hour of the last slot`);
        assert.equal(last.getMinutes() + last.getSeconds() + last.getMilliseconds(), 0, `${tag}: on the hour`);
        assert.ok(last.getTime() <= now.getTime(), `${tag}: the last slot is not in the future`);
        assert.ok(now.getTime() - last.getTime() < 7 * 24 * HOUR, `${tag}: and is less than a week old`);
        assert.equal(next.getDay(), day); assert.equal(next.getHours(), hour);
        assert.ok(next.getTime() > now.getTime(), `${tag}: the next slot is in the future`);
        assert.equal(next.getTime() - last.getTime(), 7 * 24 * HOUR, `${tag}: slots are a week apart`);
      }
    }
  }
});

test('schedule: DST-agnostic: over a whole year the slot is always the right weekday, at or before now, and the next is after now (the hour holds except inside a skipped hour)', () => {
  let n = 0;
  for (let t = at(2026, 1, 1, 0, 7).getTime(); t < at(2027, 1, 1).getTime(); t += 5 * HOUR + 1234567) {
    const now = new Date(t);
    for (const [day, hour] of [[3, 17], [0, 0], [6, 23], [1, 2], [5, 3]]) {
      const last = lastSlot(now, day, hour); const next = nextSlot(now, day, hour);
      assert.equal(last.getDay(), day); assert.equal(next.getDay(), day);
      assert.ok(last.getTime() <= now.getTime() && now.getTime() - last.getTime() <= 7 * 24 * HOUR + HOUR, `${now}: last slot ${last}`);
      assert.ok(next.getTime() > now.getTime() && next.getTime() - now.getTime() <= 7 * 24 * HOUR + HOUR);
      assert.ok([hour, (hour + 1) % 24].includes(last.getHours()), 'the wall-clock hour (or the one after it when the zone skips that hour)');
      // the day of the week date is the weekday of the slot
      assert.equal(new Date(`${ymd(last)}T12:00:00`).getDay(), day);
      n++;
    }
  }
  assert.ok(n > 8000);
});

test('schedule: month, year and leap-day boundaries', () => {
  assert.equal(ymd(lastSlot(at(2026, 1, 2, 12), 3, 17)), '2025-12-31', 'a Friday in January: Wednesday was in the old year');
  assert.equal(ymd(lastSlot(at(2026, 1, 1, 0, 0), 3, 17)), '2025-12-31', '1 Jan 00:00');
  assert.equal(ymd(nextSlot(at(2025, 12, 31, 17, 0), 3, 17)), '2026-01-07');
  assert.equal(ymd(nextSlot(at(2025, 12, 31, 17, 1), 3, 17)), '2026-01-07');
  assert.equal(ymd(lastSlot(at(2026, 3, 1, 9), 3, 17)), '2026-02-25', 'Sunday 1 March: Wednesday 25 February');
  assert.equal(ymd(lastSlot(at(2028, 3, 1, 10), 3, 17)), '2028-02-23', '29 Feb exists in 2028: the Wednesday before 1 March is 23 February');
  assert.equal(ymd(lastSlot(at(2028, 3, 1, 9), 3, 9)), '2028-03-01');
  assert.equal(ymd(lastSlot(at(2028, 3, 2, 1), 3, 17)), '2028-03-01');
  assert.equal(ymd(nextSlot(at(2028, 2, 24, 0), 3, 17)), '2028-03-01', 'over the leap day');
  assert.equal(ymd(nextSlot(at(2026, 12, 30, 18), 3, 17)), '2027-01-06', 'next slot over the new year');
  assert.equal(ymd(lastSlot(at(2027, 1, 1, 12), 5, 8)), '2027-01-01', 'Friday 1 Jan 2027 (a Friday) at 12:00, slot Friday 08:00 the same day');
  assert.equal(ymd(lastSlot(at(2027, 1, 1, 7), 5, 8)), '2026-12-25');
});

test('schedule: dueSlot: the 24 hour catch-up window, and never backdating beyond it', () => {
  const slot = at(2026, 12, 16, 17);
  const d = (now) => dueSlot(now, 3, 17);
  assert.deepEqual([d(slot).due, d(slot).age_ms, d(slot).week_date], [true, 0, '2026-12-16'], 'at the slot');
  assert.equal(d(at(2026, 12, 16, 17, 30)).due, true, 'thirty minutes late: the scheduler tick');
  assert.equal(d(at(2026, 12, 16, 20, 0)).due, true, 'the server came back three hours late');
  assert.equal(d(at(2026, 12, 17, 16, 59, 59, 999)).due, true, 'one millisecond inside the 24 hours');
  assert.equal(d(at(2026, 12, 17, 17, 0)).due, true, 'exactly 24 hours: still due');
  assert.equal(d(at(2026, 12, 17, 17, 0, 0, 1)).due, false, 'one millisecond beyond 24 hours: never backdated');
  assert.equal(d(at(2026, 12, 18, 12)).due, false, 'Friday: no report is invented for Wednesday');
  assert.equal(d(at(2026, 12, 22, 23)).due, false, 'the day before the next slot');
  assert.equal(d(at(2026, 12, 23, 16, 59)).due, false);
  const next = d(at(2026, 12, 23, 17, 5));
  assert.deepEqual([next.due, next.week_date], [true, '2026-12-23'], 'the next slot is a new week with its own date');
  const x = dueSlot(at(2026, 12, 18, 12), 3, 17); assert.equal(x.week_date, '2026-12-16'); assert.equal(x.age_ms, 43 * HOUR);
  assert.equal(dueSlot(at(2026, 12, 17, 18), 3, 17, 48 * HOUR).due, true, 'a different window can be given');
  assert.equal(dueSlot(at(2026, 12, 17, 17, 0, 0, 1), 3, 17, 24 * HOUR).due, false);
  // a slot late in the evening and the new day: the date is the slot's, not today's
  const late = dueSlot(at(2026, 12, 17, 1, 0), 3, 23);
  assert.deepEqual([late.due, late.week_date], [true, '2026-12-16']);
});

test('schedule: wrong arguments are refused', () => {
  assert.throws(() => lastSlot(new Date('x'), 3, 17), TypeError);
  assert.throws(() => lastSlot('2026-12-16', 3, 17), TypeError);
  for (const day of [-1, 7, 1.5, '3', null, NaN]) assert.throws(() => lastSlot(at(2026, 12, 16), day, 17), RangeError, `day ${day}`);
  for (const hour of [-1, 24, 2.5, '17', undefined, NaN]) assert.throws(() => nextSlot(at(2026, 12, 16), 3, hour), RangeError, `hour ${hour}`);
  assert.throws(() => dueSlot(at(2026, 12, 16), 9, 1), RangeError);
});

// ------------------------------------------------------------------------------------------------ the figures
/** A raw page with every count set (anything not given is 0 / empty). */
const page = (slug, title, o = {}) => ({
  slug, title, scope_total: 0, active: 0, decommissioned: 0, by_location: {},
  follow_ups: { password: null, host: null, name_conflicts: 0, ...(o.follow_ups || {}) },
  nessus: { applicable: 0, installed: 0, not_applicable: 0, powered_off: 0, ...(o.nessus || {}) },
  patching: { applicable: 0, managed: 0, waiting: 0, by_location: {}, by_department: {}, by_type: {}, ...(o.patching || {}) },
  ...Object.fromEntries(Object.entries(o).filter(([k]) => !['follow_ups', 'nessus', 'patching'].includes(k))),
});
const A = () => page('msl', 'MSL Inventory', {
  scope_total: 1000, active: 800, decommissioned: 40, by_location: { Hyderabad: 600, Boston: 300, Unspecified: 100 },
  follow_ups: { password: { missing: 12 }, host: { missing: 3 }, name_conflicts: 2 },
  nessus: { applicable: 700, installed: 500, not_applicable: 300, powered_off: 20 },
  patching: { applicable: 700, managed: 450, waiting: 50, by_location: { Hyderabad: { Manual: 100, Automated: 300 }, Boston: { Automated: 200, Unspecified: 100 } },
    by_department: { IT: { Manual: 50, Automated: 400 }, Ops: { Manual: 50, Automated: 100, Unspecified: 100 } }, by_type: { Manual: { yes: 60, no: 40 }, Automated: { yes: 380, no: 120 }, Unspecified: { yes: 10, no: 90 } } },
});
const B = () => page('ext', 'Ext. Inventory', {
  scope_total: 820, active: 667, decommissioned: 5, by_location: { Boston: 500, Beijing: 320 },
  follow_ups: { password: { missing: 1 }, host: null, name_conflicts: 0 },
  nessus: { applicable: 500, installed: 250, not_applicable: 320, powered_off: 0 },
  patching: { applicable: 500, managed: 400, waiting: 0, by_location: { Boston: { Automated: 300 }, Beijing: { Automated: 100, Manual: 100 } }, by_department: { IT: { Automated: 400, Manual: 100 } },
    by_type: { Automated: { yes: 380, no: 20 }, Manual: { yes: 20, no: 80 } } },
});
const SECRET = page('secret', 'Secret Inventory', {
  scope_total: 77, active: 70, decommissioned: 7, by_location: { Vault: 77 }, follow_ups: { password: { missing: 9 }, host: { missing: 4 }, name_conflicts: 5 },
  nessus: { applicable: 66, installed: 60, not_applicable: 11, powered_off: 6 },
  patching: { applicable: 66, managed: 55, waiting: 1, by_location: { Vault: { Hidden: 66 } }, by_department: { Vault: { Hidden: 66 } }, by_type: { Hidden: { yes: 55, no: 11 } } },
});
const MIG = () => ({ projects: [
  { id: 1, name: 'VMware to Proxmox', vms: { total: 400, migrated: 100 }, hosts: { total: 10, fully_migrated: 4, pending_vacate: 5 },
    by_source: [{ key: 'bomgar', label: 'Bomgar VMs', type: 'bomgar', total: 100, migrated: 50, in_progress: 10, blocked: 5 }, { key: 'extra', label: 'Extra', type: 'custom', total: 0, migrated: 0, in_progress: 0, blocked: 0 }] },
  { id: 2, name: 'Second', vms: { total: 50, migrated: 50 }, hosts: { total: 2, fully_migrated: 2, pending_vacate: 0 }, by_source: [] },
] });
const raw = () => ({ version: 1, generated_at: '2026-12-16T11:30:00.000Z', me_source: 'agent-checks', pages: [A(), B(), SECRET], migration: MIG() });
const ALL_KEYS = new Set(['nessus-status', 'software-status', 'migration']);
const ctx = (o = {}) => ({ allowedSlugs: ['msl', 'ext'], selectedSlugs: [], can: (k) => ALL_KEYS.has(k), ...o });
const kpi = (v, key) => v.kpis.find((k) => k.key === key);

test('view: percent rounds to 2 decimals like the report (80.6, 50.44) and is null for a zero denominator', () => {
  assert.equal(percent(1467, 1820), 80.6);
  assert.equal(percent(918, 1820), 50.44);
  assert.equal(percent(1, 3), 33.33); assert.equal(percent(2, 3), 66.67); assert.equal(percent(1, 8), 12.5);
  assert.equal(percent(5, 5), 100); assert.equal(percent(0, 7), 0);
  assert.equal(percent(0, 0), null); assert.equal(percent(5, 0), null); assert.equal(percent(5, undefined), null); assert.equal(percent(NaN, 4), 0);
  assert.equal(percent(1, 1e9), 0, 'a tiny share rounds to 0, not to a long fraction');
});

test('view: the KPIs and the assets figures of two inventories', () => {
  const v = buildView(raw(), ctx());
  assert.deepEqual(v.kpis.map((k) => k.key), ['assets', 'nessus', 'me', 'migration']);
  assert.deepEqual(kpi(v, 'assets'), { key: 'assets', label: 'Asset inventory', percent: percent(1467, 1820), numerator: 1467, denominator: 1820, unit: 'assets' });
  assert.equal(kpi(v, 'assets').percent, 80.6);
  assert.deepEqual(kpi(v, 'nessus'), { key: 'nessus', label: 'Nessus compliance', percent: 62.5, numerator: 750, denominator: 1200, unit: 'agents' });
  assert.deepEqual(kpi(v, 'me'), { key: 'me', label: 'ME compliance', percent: 70.83, numerator: 850, denominator: 1200, unit: 'agents' });
  assert.deepEqual(kpi(v, 'migration'), { key: 'migration', label: 'Migration progress', percent: 50, numerator: 6, denominator: 12, unit: 'hosts' });
  const a = v.data.assets;
  assert.equal(a.scope_total, 1820); assert.equal(a.active, 1467); assert.equal(a.percent, 80.6); assert.equal(a.decommissioned, 45);
  assert.deepEqual(a.by_location, [{ name: 'Boston', count: 800 }, { name: 'Hyderabad', count: 600 }, { name: 'Beijing', count: 320 }, { name: 'Unspecified', count: 100 }], 'by count, biggest first, the pages added up');
  assert.deepEqual(a.by_location.map((l) => l.name), ['Boston', 'Hyderabad', 'Beijing', 'Unspecified']);
  assert.deepEqual(a.follow_ups, [
    { key: 'no_password', count: 13, text: 'assets do not have password info' },
    { key: 'missing_host', count: 3, text: 'active assets are missing hosted/hypervisor details' },
    { key: 'name_conflicts', count: 2, text: 'endpoints currently have name conflicts from OS hostname' },
  ]);
  assert.ok(a.definitions.length >= 7 && a.definitions.every((d) => typeof d === 'string'));
  assert.deepEqual(v.restricted, { assets: false, patching: false, nessus: false, migration: false });
});

test('view: follow-up lines only for the pages that HAVE the field, singular for one, and only the selected pages count', () => {
  const only = buildView(raw(), ctx({ selectedSlugs: ['ext'] }));
  assert.deepEqual(only.data.assets.follow_ups, [
    { key: 'no_password', count: 1, text: 'asset does not have password info' },
    { key: 'name_conflicts', count: 0, text: 'endpoints currently have name conflicts from OS hostname' },
  ], 'page ext has no host field: the line is not there; one asset: singular; zero: plural');
  const one = buildView({ ...raw(), pages: [page('p', 'P', { scope_total: 3, follow_ups: { password: { missing: 0 }, host: { missing: 1 }, name_conflicts: 1 } })] }, ctx({ allowedSlugs: ['p'] }));
  assert.deepEqual(one.data.assets.follow_ups.map((f) => [f.key, f.count, f.text]), [
    ['no_password', 0, 'assets do not have password info'], ['missing_host', 1, 'active asset is missing hosted/hypervisor details'], ['name_conflicts', 1, 'endpoint currently has a name conflict from OS hostname']]);
  const none = buildView({ ...raw(), pages: [page('p', 'P', { scope_total: 3 })] }, ctx({ allowedSlugs: ['p'] }));
  assert.deepEqual(none.data.assets.follow_ups.map((f) => f.key), ['name_conflicts'], 'a page with neither field: only the name conflicts (which every page can have)');
});

test('view: selected / allowed pages: only allowed AND selected pages are counted; an ignored slug is never an error', () => {
  const all = buildView(raw(), ctx());
  assert.equal(all.data.assets.scope_total, 1820, 'a page the user cannot open (secret) is never counted');
  assert.ok(!JSON.stringify(all).includes('Vault') && !JSON.stringify(all).includes('Hidden') && !JSON.stringify(all).includes('Secret Inventory'), 'nothing of the page the user cannot open is in the answer');
  const ext = buildView(raw(), ctx({ selectedSlugs: ['ext'] }));
  assert.equal(ext.data.assets.scope_total, 820); assert.equal(ext.data.assets.active, 667); assert.equal(kpi(ext, 'assets').denominator, 820, 'the KPIs follow the selection');
  assert.deepEqual(ext.data.nessus.columns, [{ slug: 'ext', title: 'Ext. Inventory' }]);
  assert.equal(ext.data.nessus.applicable, 500);
  assert.equal(ext.data.patching.applicable, 500);
  assert.equal(kpi(ext, 'migration').denominator, 12, 'migration ignores the selection');
  // selecting a page that is not allowed counts nothing of it; nothing of the others either (the selection says "only that one")
  const sneaky = buildView(raw(), ctx({ selectedSlugs: ['secret'] }));
  assert.equal(sneaky.data.assets.scope_total, 0); assert.equal(sneaky.data.assets.percent, null); assert.deepEqual(sneaky.data.nessus.columns, []);
  assert.ok(!JSON.stringify(sneaky).includes('Vault'));
  const mixed = buildView(raw(), ctx({ selectedSlugs: ['secret', 'msl'] }));
  assert.equal(mixed.data.assets.scope_total, 1000);
  // a user allowed to open the secret page does get it
  assert.equal(buildView(raw(), ctx({ allowedSlugs: ['msl', 'ext', 'secret'] })).data.assets.scope_total, 1897);
  // Sets work as well as arrays
  assert.equal(buildView(raw(), { allowedSlugs: new Set(['ext']), selectedSlugs: new Set(), can: () => false }).data.assets.scope_total, 820);
  // an unknown slug in the selection: nothing selected that exists = nothing counted, no error
  assert.equal(buildView(raw(), ctx({ selectedSlugs: ['nope'] })).data.assets.scope_total, 0);
});

test('view: restricted sections and left-out KPIs', () => {
  const noNessus = buildView(raw(), ctx({ can: (k) => k !== 'nessus-status' && ALL_KEYS.has(k) }));
  assert.equal(noNessus.data.nessus, null); assert.equal(noNessus.restricted.nessus, true);
  assert.ok(!noNessus.kpis.some((k) => k.key === 'nessus'), 'no nessus KPI');
  assert.ok(noNessus.data.assets && noNessus.data.patching, 'the rest is there');
  const noMigration = buildView(raw(), ctx({ can: (k) => k !== 'migration' && ALL_KEYS.has(k) }));
  assert.deepEqual([noMigration.data.migration, noMigration.restricted.migration], [null, true]); assert.ok(!noMigration.kpis.some((k) => k.key === 'migration'));
  const noMe = buildView(raw(), ctx({ can: (k) => k !== 'software-status' && ALL_KEYS.has(k) }));
  assert.ok(!noMe.kpis.some((k) => k.key === 'me'), 'no ME KPI without software-status');
  const p = noMe.data.patching;
  assert.deepEqual([p.managed, p.waiting, p.percent, p.source], [null, null, null, null], 'the ManageEngine part is dropped');
  assert.deepEqual(p.by_type, []);
  assert.equal(p.applicable, 1200, 'the applicable count and the location / department tables stay');
  assert.equal(p.by_location.totals.total, 1200); assert.equal(p.by_department.totals.total, 1200);
  assert.equal(noMe.restricted.patching, false);
  // no inventory page at all: the records sections are restricted, migration (its own key) is not
  const none = buildView(raw(), ctx({ allowedSlugs: [] }));
  assert.deepEqual(none.restricted, { assets: true, patching: true, nessus: true, migration: false });
  assert.deepEqual([none.data.assets, none.data.patching, none.data.nessus], [null, null, null]);
  assert.deepEqual(none.kpis.map((k) => k.key), ['migration']);
  // nothing at all allowed
  const nothing = buildView(raw(), { allowedSlugs: [], selectedSlugs: [], can: () => false });
  assert.deepEqual(nothing.kpis, []); assert.deepEqual(nothing.restricted, { assets: true, patching: true, nessus: true, migration: true });
});

test('view: patching: the columns are the patching types in the data, biggest first; rows and totals add up; by_type', () => {
  const p = buildView(raw(), ctx()).data.patching;
  assert.equal(p.applicable, 1200); assert.equal(p.managed, 850); assert.equal(p.waiting, 50); assert.equal(p.percent, 70.83); assert.equal(p.source, 'agent-checks');
  assert.deepEqual(p.by_location.columns, ['Automated', 'Manual', 'Unspecified'], 'by total: Automated 900, Manual 200, Unspecified 100');
  assert.deepEqual(p.by_location.rows.map((r) => r.name), ['Boston', 'Hyderabad', 'Beijing'].sort((x, y) => ({ Boston: 600, Hyderabad: 400, Beijing: 200 }[y] - { Boston: 600, Hyderabad: 400, Beijing: 200 }[x])));
  const boston = p.by_location.rows.find((r) => r.name === 'Boston');
  assert.deepEqual(boston, { name: 'Boston', counts: { Automated: 500, Manual: 0, Unspecified: 100 }, total: 600 }, 'a type the row has none of is 0');
  assert.deepEqual(p.by_location.totals, { Automated: 900, Manual: 200, Unspecified: 100, total: 1200 });
  assert.deepEqual(p.by_department.columns, ['Automated', 'Manual', 'Unspecified']);
  assert.deepEqual(p.by_department.totals, { Automated: 900, Manual: 200, Unspecified: 100, total: 1200 });
  for (const t of [p.by_location, p.by_department]) {
    assert.equal(t.rows.reduce((s, r) => s + r.total, 0), 1200);
    for (const r of t.rows) assert.equal(Object.values(r.counts).reduce((s, n) => s + n, 0), r.total);
  }
  assert.deepEqual(p.by_type, [{ type: 'Automated', no: 140, yes: 760, total: 900 }, { type: 'Manual', no: 120, yes: 80, total: 200 }, { type: 'Unspecified', no: 90, yes: 10, total: 100 }]);
  assert.equal(p.by_type.reduce((s, t) => s + t.yes, 0), p.managed, 'yes adds up to managed');
  // not hard-coded: other types, a tie sorts by name, a type nobody has is not a column
  const odd = buildView({ ...raw(), pages: [page('x', 'X', { patching: { applicable: 9, managed: 0, waiting: 9, by_location: { L: { Zeta: 3, Alpha: 3, Gamma: 3 } }, by_department: { D: { Zeta: 9 } }, by_type: { Zeta: { yes: 0, no: 9 } } } })] }, ctx({ allowedSlugs: ['x'] })).data.patching;
  assert.deepEqual(odd.by_location.columns, ['Alpha', 'Gamma', 'Zeta']);
  assert.deepEqual(odd.by_department.columns, ['Zeta']);
  assert.deepEqual(odd.by_type, [{ type: 'Zeta', no: 9, yes: 0, total: 9 }]);
  const empty = buildView({ ...raw(), pages: [page('x', 'X')] }, ctx({ allowedSlugs: ['x'] })).data.patching;
  assert.deepEqual(empty.by_location, { columns: [], rows: [], totals: { total: 0 } }); assert.equal(empty.percent, null); assert.equal(empty.managed, 0);
});

test('view: names from the data never pollute objects ("__proto__", "constructor", "total")', () => {
  const evil = JSON.parse('{"__proto__": 5, "constructor": 3, "total": 2}');
  const r = { ...raw(), pages: [page('x', 'X', { scope_total: 10, by_location: evil, patching: { applicable: 10, managed: 0, waiting: 0, by_location: JSON.parse('{"__proto__": {"__proto__": 4, "total": 6}}'), by_department: {}, by_type: JSON.parse('{"__proto__": {"yes": 1, "no": 2}}') } })] };
  const v = buildView(r, ctx({ allowedSlugs: ['x'] }));
  assert.equal(Object.getPrototypeOf(v.data.assets.by_location), Array.prototype);
  assert.deepEqual(v.data.assets.by_location.map((l) => l.name).sort(), ['__proto__', 'constructor', 'total']);
  const row = v.data.patching.by_location.rows[0];
  assert.equal(row.name, '__proto__'); assert.equal(Object.getPrototypeOf(row.counts), Object.prototype, 'the counts object keeps its prototype');
  assert.equal(Object.prototype.hasOwnProperty.call(row.counts, '__proto__'), true, 'and holds "__proto__" as a plain column');
  assert.equal(JSON.parse(JSON.stringify(row.counts)).total, 6);
  assert.equal(({}).yes, undefined); assert.equal(({}).polluted, undefined);
  assert.equal(v.data.patching.by_type[0].type, '__proto__');
  // a column called "total": the grand total is still the grand total
  const t = nestedTable([{ A: { total: 4, x: 1 } }]);
  assert.equal(t.totals.total, 5); assert.equal(t.rows[0].counts.total, 4);
});

test('view: nessus rows: applicable, "of which powered off" (a sub-row, not added), not applicable, total; one column per inventory', () => {
  const n = buildView(raw(), ctx()).data.nessus;
  assert.deepEqual(n.columns, [{ slug: 'msl', title: 'MSL Inventory' }, { slug: 'ext', title: 'Ext. Inventory' }]);
  assert.equal(n.applicable, 1200); assert.equal(n.installed, 750); assert.equal(n.percent, 62.5);
  assert.deepEqual(n.rows.map((r) => r.key), ['applicable', 'powered_off', 'not_applicable', 'total']);
  const row = (k) => n.rows.find((r) => r.key === k);
  assert.deepEqual(row('applicable'), { key: 'applicable', label: 'Applicable', values: { msl: 700, ext: 500 }, total: 1200 });
  assert.deepEqual(row('powered_off'), { key: 'powered_off', label: 'of which: powered off', values: { msl: 20, ext: 0 }, total: 20, sub: true });
  assert.deepEqual(row('not_applicable').values, { msl: 300, ext: 320 }); assert.equal(row('not_applicable').total, 620);
  assert.deepEqual(row('total').values, { msl: 1000, ext: 820 }); assert.equal(row('total').total, 1820, 'applicable + not applicable; the powered off ones are not added');
  assert.equal(row('total').total, 1820 - 0 * row('powered_off').total);
  assert.equal(row('applicable').sub, undefined);
  assert.ok(n.definitions.length >= 4);
  // zero applicable: no percentage
  const z = buildView({ ...raw(), pages: [page('x', 'X', { nessus: { not_applicable: 4 } })] }, ctx({ allowedSlugs: ['x'] }));
  assert.equal(z.data.nessus.percent, null); assert.equal(kpi(z, 'nessus').percent, null); assert.equal(kpi(z, 'nessus').denominator, 0);
});

test('view: migration: the projects, their VMs, hosts and sources; no projects is a KPI without a percentage', () => {
  const m = buildView(raw(), ctx()).data.migration;
  assert.equal(m.projects.length, 2);
  assert.deepEqual(m.projects[0].vms, { total: 400, migrated: 100, remaining: 300, percent: 25 });
  assert.deepEqual(m.projects[0].hosts, { total: 10, fully_migrated: 4, pending_vacate: 5, vms_to_migrate: 300 });
  assert.deepEqual(m.projects[0].by_source[0], { key: 'bomgar', label: 'Bomgar VMs', type: 'bomgar', total: 100, migrated: 50, percent: 50, not_started: 35, in_progress: 10, blocked: 5 });
  assert.deepEqual(m.projects[0].by_source[1], { key: 'extra', label: 'Extra', type: 'custom', total: 0, migrated: 0, percent: null, not_started: 0, in_progress: 0, blocked: 0 });
  assert.deepEqual(m.projects[1].vms, { total: 50, migrated: 50, remaining: 0, percent: 100 });
  assert.equal(kpi(buildView(raw(), ctx()), 'migration').percent, 50);
  const none = buildView({ ...raw(), migration: { projects: [] } }, ctx());
  assert.deepEqual(none.data.migration.projects, []); assert.equal(kpi(none, 'migration').percent, null); assert.equal(kpi(none, 'migration').denominator, 0);
  const noKey = buildView({ ...raw(), migration: undefined }, ctx()); assert.deepEqual(noKey.data.migration.projects, []);
});

test('view: sectionData: manual sections and unknown kinds carry no data; an auto section gets its type\'s data and restriction', () => {
  const v = buildView(raw(), ctx({ can: () => false }));
  assert.deepEqual(sectionData(v, { kind: 'manual', auto_type: null }), { data: null, restricted: false });
  assert.deepEqual(sectionData(v, { kind: 'auto', auto_type: 'nope' }), { data: null, restricted: false });
  assert.deepEqual(sectionData(v, { kind: 'auto', auto_type: 'nessus' }), { data: null, restricted: true });
  assert.deepEqual(sectionData(v, { kind: 'auto', auto_type: 'migration' }), { data: null, restricted: true });
  const s = sectionData(v, { kind: 'auto', auto_type: 'assets' });
  assert.equal(s.restricted, false); assert.equal(s.data.scope_total, 1820);
  assert.deepEqual(sectionData(v, null), { data: null, restricted: false });
});

test('view: the figures do not depend on the text of any section, and the raw figures are not changed', () => {
  const r = raw(); const before = JSON.stringify(r);
  const v1 = buildView(r, ctx()); const v2 = buildView(JSON.parse(before), ctx());
  assert.deepEqual(v1, v2, 'the same raw figures and reader give the same view');
  assert.equal(JSON.stringify(r), before, 'buildView leaves the raw figures untouched');
  assert.equal(JSON.stringify(v1).includes('content'), false, 'the view holds no section text');
});

test('view: damaged or partial raw figures never throw', () => {
  for (const r of [undefined, null, {}, [], { pages: 'x' }, { pages: [null, 5, { slug: 3 }, { slug: 'a' }] }, { pages: [{ slug: 'a', scope_total: -5, active: 'x', by_location: [1, 2], nessus: 'x', patching: { by_location: { x: 7 }, by_type: { t: 1 } } }], migration: { projects: [{ vms: 'x', hosts: null, by_source: 'y' }, null] } }]) {
    const v = buildView(r, { allowedSlugs: ['a'], selectedSlugs: [], can: () => true });
    assert.ok(Array.isArray(v.kpis));
  }
  assert.doesNotThrow(() => buildView(raw(), undefined));
  assert.doesNotThrow(() => buildView(raw(), { can: 5 }));
  const v = buildView({ pages: [{ slug: 'a', scope_total: -5, active: 99 }] }, { allowedSlugs: ['a'], can: () => false });
  assert.equal(v.data.assets.scope_total, 0); assert.equal(v.data.assets.percent, null);
  const over = buildView({ pages: [], migration: { projects: [{ id: 1, name: 'p', vms: { total: 5, migrated: 9 }, hosts: {}, by_source: [{ key: 'a', total: 2, migrated: 7 }] }] } }, { can: () => true });
  assert.equal(over.data.migration.projects[0].vms.migrated, 5, 'more migrated than the total is capped');
  assert.equal(over.data.migration.projects[0].by_source[0].migrated, 2);
});

// ------------------------------------------------------------------------------------------------ the ManageEngine state
test('agents: meState follows /software-status', () => {
  const none = { installed: false, error: null, checked: null };
  assert.equal(meState({ status: 'Live' }, true, none), 'healthy');
  assert.equal(meState({ status: 'Down' }, true, { installed: true, error: null, checked: new Date() }), 'down', 'Endpoint Central is the source of truth when it knows the asset');
  assert.equal(meState({ status: 'Unknown' }, true, none), 'not_installed', 'known but status unknown: our own check, and Endpoint Central answered');
  assert.equal(meState(null, true, none), 'not_installed', 'Endpoint Central answered and does not know the asset');
  assert.equal(meState(null, false, none), 'not_checked', 'no Endpoint Central and never checked: waiting');
  assert.equal(meState(null, false, { installed: false, error: null, checked: new Date() }), 'not_installed');
  assert.equal(meState(null, false, { installed: true, error: null, checked: new Date() }), 'installed');
  assert.equal(meState(null, false, { installed: true, error: 'ssh failed', checked: new Date() }), 'failed', 'an error wins over installed');
  assert.equal(meState(null, true, { installed: false, error: 'x', checked: null }), 'failed');
  assert.deepEqual(['installed', 'healthy'].map(isManaged), [true, true]);
  assert.deepEqual(['down', 'failed', 'not_installed', 'not_checked'].map(isManaged), [false, false, false, false]);
});

test('agents: the Endpoint Central lookup matches on MAC, then name, then IP; empty keys never match', () => {
  const idx = agentIndex([
    { name: 'web01.corp.local', ip_address: '10.0.0.1', mac_address: 'AA-BB-CC-DD-EE-01', status: 'Live' },
    { name: 'db01', ip_address: '10.0.0.2', mac_address: '', status: 'Down' },
    { name: '', ip_address: '10.0.0.3', mac_address: null, status: 'Live' },
    { name: 'app01', ip_address: null, mac_address: 'aa:bb:cc:dd:ee:04', status: 'Live' },
  ]);
  assert.equal(idx.find({ mac_address: 'aa:bb:cc:dd:ee:01' }).name, 'web01.corp.local', 'MAC, in another notation');
  assert.equal(idx.find({ mac_address: 'aa:bb:cc:dd:ee:01', hostname: 'db01' }).name, 'web01.corp.local', 'the MAC wins over the name');
  assert.equal(idx.find({ hostname: 'WEB01', mac_address: null }).name, 'web01.corp.local', 'the short name, any case');
  assert.equal(idx.find({ hostname: 'nope', vm_name: 'db01.other.domain' }).name, 'db01', 'the second name');
  assert.equal(idx.find({ ip_address: '10.0.0.3' }).ip_address, '10.0.0.3', 'the IP address last');
  assert.equal(idx.find({ hostname: 'zzz', ip_address: '10.0.0.2' }).name, 'db01');
  assert.equal(idx.find({ mac_address: '', hostname: '', vm_name: null, ip_address: null }), null, 'a record with nothing to match on matches nothing (not the unnamed computer)');
  assert.equal(idx.find({ mac_address: 'ZZ', hostname: null }), null);
  assert.equal(idx.find({ ip_address: '10.9.9.9' }), null);
  assert.equal(agentIndex(null).find({ hostname: 'x' }), null);
});

// ------------------------------------------------------------------------------------------------ validation
const throwsBad = (fn, re) => assert.throws(fn, (e) => e.status === 400 && (!re || re.test(e.message)));

test('validate: settings: only the keys sent change; wrong values are a 400, never corrected', () => {
  const cur = { ...C.DEFAULT_SETTINGS };
  assert.deepEqual(cur, { enabled: true, day: 3, hour: 17, report_title: 'Infrastructure & Compliance Snapshot', team_label: 'Server Team - Weekly Report' });
  assert.deepEqual(V.applySettings(cur, {}), cur);
  assert.deepEqual(V.applySettings(cur, { day: 0, hour: 0 }), { ...cur, day: 0, hour: 0 });
  assert.deepEqual(V.applySettings(cur, { day: 6, hour: 23, enabled: false }), { ...cur, day: 6, hour: 23, enabled: false });
  assert.equal(V.applySettings(cur, { report_title: '  Weekly Snapshot  ' }).report_title, 'Weekly Snapshot', 'trimmed');
  assert.equal(V.applySettings(cur, { team_label: '   ' }).team_label, '', 'an empty team label is allowed');
  assert.equal(V.applySettings(cur, { report_title: 'x'.repeat(C.LIMITS.reportTitle) }).report_title.length, C.LIMITS.reportTitle);
  assert.equal(V.applySettings(cur, { unknown: 1 }).unknown, undefined, 'unknown keys are ignored');
  for (const day of [-1, 7, 1.5, '3', null, true, NaN]) throwsBad(() => V.applySettings(cur, { day }), /day/);
  for (const hour of [-1, 24, 0.5, '17', null, false]) throwsBad(() => V.applySettings(cur, { hour }), /hour/);
  for (const enabled of ['yes', 1, null, 'true']) throwsBad(() => V.applySettings(cur, { enabled }), /enabled/);
  throwsBad(() => V.applySettings(cur, { report_title: '   ' }), /empty/);
  throwsBad(() => V.applySettings(cur, { report_title: 5 }), /text/);
  throwsBad(() => V.applySettings(cur, { report_title: 'x'.repeat(C.LIMITS.reportTitle + 1) }), /at most/);
  throwsBad(() => V.applySettings(cur, { team_label: 'x'.repeat(C.LIMITS.teamLabel + 1) }), /at most/);
  throwsBad(() => V.applySettings(cur, { team_label: 'a\u0000b' }));
  for (const body of [null, 'x', [], 5]) throwsBad(() => V.applySettings(cur, body), /JSON object/);
  assert.deepEqual(cur, C.DEFAULT_SETTINGS, 'the current settings are not changed');
});

test('validate: sanitizeSettings repairs what was stored by hand', () => {
  assert.deepEqual(V.sanitizeSettings(undefined), C.DEFAULT_SETTINGS);
  assert.deepEqual(V.sanitizeSettings({ day: 9, hour: -3, enabled: 'x', report_title: '', team_label: 4 }), C.DEFAULT_SETTINGS);
  assert.deepEqual(V.sanitizeSettings({ day: 2, hour: 8, enabled: false, report_title: ' T ', team_label: ' L ' }), { enabled: false, day: 2, hour: 8, report_title: 'T', team_label: 'L' });
  assert.equal(V.sanitizeSettings({ report_title: 'y'.repeat(500) }).report_title.length, C.LIMITS.reportTitle);
});

test('validate: section title and content', () => {
  assert.equal(V.cleanTitle('  Hello   world '), 'Hello world');
  assert.equal(V.cleanTitle('t'.repeat(C.LIMITS.title)).length, C.LIMITS.title);
  throwsBad(() => V.cleanTitle(''), /empty/); throwsBad(() => V.cleanTitle('   '), /empty/); throwsBad(() => V.cleanTitle(5), /text/); throwsBad(() => V.cleanTitle(null));
  throwsBad(() => V.cleanTitle('t'.repeat(C.LIMITS.title + 1)), /200/); throwsBad(() => V.cleanTitle('a\u0000'));
  assert.equal(V.cleanContent(''), ''); assert.equal(V.cleanContent('a\r\nb\rc\nd'), 'a\nb\nc\nd', 'line endings are LF');
  assert.equal(V.cleanContent('c'.repeat(C.LIMITS.content)).length, C.LIMITS.content);
  throwsBad(() => V.cleanContent('c'.repeat(C.LIMITS.content + 1)), /20000/); throwsBad(() => V.cleanContent(null)); throwsBad(() => V.cleanContent(7)); throwsBad(() => V.cleanContent('a\u0000b'));
  assert.equal(V.cleanContent('  keep   spaces  \n\n- item'), '  keep   spaces  \n\n- item', 'the text is kept as typed');
});

test('validate: ids, ?pages= and the name saved with an edit', () => {
  assert.deepEqual(['1', 7, '2147483647', '42'].map(V.parseId), [1, 7, 2147483647, 42]);
  for (const bad of ['0', '-1', '1.5', 'abc', '', null, undefined, '2147483648', '12345678901', '1e3', ' 1', '١']) assert.equal(V.parseId(bad), null, String(bad));
  assert.deepEqual(V.parsePagesParam('a,b'), ['a', 'b']);
  assert.deepEqual(V.parsePagesParam(' a , ,b,a '), ['a', 'b'], 'trimmed, deduplicated');
  assert.deepEqual(V.parsePagesParam(['a,b', 'c']), ['a', 'b', 'c'], 'repeated parameters');
  assert.deepEqual(V.parsePagesParam({ a: 1 }), []); assert.deepEqual(V.parsePagesParam(undefined), []); assert.deepEqual(V.parsePagesParam([{ x: 1 }, 5]), []);
  assert.equal(V.parsePagesParam(Array.from({ length: 300 }, (_, i) => `p${i}`).join(',')).length, C.LIMITS.pagesParam);
  assert.equal(V.whoIs({ full_name: ' Jane ', email: 'j@x.com' }), 'Jane'); assert.equal(V.whoIs({ full_name: '', email: 'j@x.com' }), 'j@x.com');
  assert.equal(V.whoIs(null), null); assert.equal(V.whoIs({}), null); assert.equal(V.whoIs({ email: 'e'.repeat(400) }).length, 255);
});

test('constants: 15 default sections in the order of the report, every manual one starts empty (no company text in the source)', () => {
  assert.equal(C.DEFAULT_SECTIONS.length, 15);
  assert.deepEqual(C.DEFAULT_SECTIONS.map((s) => s.kind === 'auto' ? s.auto_type : 'manual'),
    ['assets', 'patching', 'manual', 'manual', 'nessus', 'manual', 'manual', 'manual', 'manual', 'manual', 'migration', 'manual', 'manual', 'manual', 'manual']);
  assert.deepEqual(C.DEFAULT_SECTIONS.map((s) => s.title), [
    'Assets Inventory (MSL + Ext)', 'Patch Management Solution / ManageEngine Deployment', 'Dell iDRAC and Open Manage', 'Server Identity Management', 'Nessus Agent Install',
    'Server Management / BAU Activities', 'ESXi Patching / Escape Vulnerability', 'Define Approved Server Creation Process SOP', 'Ticketing Data', 'Queries / Challenges',
    'PROJECT WORK: VMware/Broadcom to Proxmox Migration', 'Migration Project - Scope, Progress & Challenges', 'Vulnerability Mitigation', 'EOL Project Tracker', 'Licenses']);
  assert.equal(new Set(C.DEFAULT_SECTIONS.map((s) => s.key)).size, 15, 'unique keys');
  for (const s of C.DEFAULT_SECTIONS) { assert.equal(s.content, undefined, 'no default text'); assert.ok(s.key.length <= 48 && s.title.length <= C.LIMITS.title); }
  assert.deepEqual(C.AUTO_TYPES.map((t) => t.type), ['assets', 'patching', 'nessus', 'migration']);
  for (const t of C.AUTO_TYPES) assert.ok(t.label && t.description);
  assert.equal(C.CATCH_UP_MS, 24 * HOUR); assert.equal(C.FIRST_CHECK_MS, 30000); assert.equal(C.CHECK_EVERY_MS, 30 * 60000);
});

// ------------------------------------------------------------------------------------------------ the shared live figures
const tick = () => new Promise((r) => setImmediate(r));
test('cache: counts once for the time to live, again after it, and clear() forgets', async () => {
  let t = 1000; let loads = 0;
  const cache = makeCache({ ttlMs: 10000, now: () => t });
  const load = async () => ({ n: ++loads });
  assert.deepEqual(await cache.get(load), { n: 1 });
  t += 9999; assert.deepEqual(await cache.get(load), { n: 1 }, 'still inside the time to live');
  t += 1; assert.deepEqual(await cache.get(load), { n: 2 }, 'exactly at the time to live: counted again');
  cache.clear(); assert.deepEqual(await cache.get(load), { n: 3 });
  assert.equal(loads, 3);
});

test('cache: requests that arrive while a count is running share it (10 readers, one count)', async () => {
  let loads = 0; let release;
  const gate = new Promise((r) => { release = r; });
  const cache = makeCache({ ttlMs: 10000, now: () => 0 });
  const load = async () => { loads += 1; await gate; return { n: loads }; };
  const all = Promise.all(Array.from({ length: 10 }, () => cache.get(load)));
  await tick(); release();
  const got = await all;
  assert.equal(loads, 1); assert.ok(got.every((v) => v === got[0]), 'the same figures for every reader');
});

test('cache: a failed count is not kept: every waiting reader gets the error, the next one counts again', async () => {
  let loads = 0; let fail = true;
  const cache = makeCache({ ttlMs: 10000, now: () => 0 });
  const load = async () => { loads += 1; await tick(); if (fail) throw new Error('database down'); return { ok: true }; };
  const first = await Promise.allSettled([cache.get(load), cache.get(load), cache.get(load)]);
  assert.ok(first.every((r) => r.status === 'rejected' && /database down/.test(r.reason.message))); assert.equal(loads, 1);
  fail = false; assert.deepEqual(await cache.get(load), { ok: true }); assert.equal(loads, 2);
  assert.deepEqual(await cache.get(load), { ok: true }); assert.equal(loads, 2, 'now it is kept');
  // a loader that throws at once (not a rejected promise) is a failed count too, not a stuck cache
  const c2 = makeCache({ ttlMs: 10000, now: () => 0 });
  await assert.rejects(() => c2.get(() => { throw new Error('sync'); }), /sync/);
  assert.deepEqual(await c2.get(async () => 7), 7);
});

test('cache: a count that was running when clear() was called does not fill the cache afterwards', async () => {
  let release; const gate = new Promise((r) => { release = r; });
  const cache = makeCache({ ttlMs: 10000, now: () => 0 });
  const slow = cache.get(async () => { await gate; return 'old'; });
  await tick(); cache.clear(); release();
  assert.equal(await slow, 'old', 'the reader that asked still gets its answer');
  assert.equal(await cache.get(async () => 'new'), 'new', 'but it was not kept');
});

test('cache: a time to live of 0 (or less) turns it off; the environment value is a whole number of milliseconds or the default', async () => {
  let loads = 0; const load = async () => ++loads;
  for (const ttlMs of [0, -5, undefined, NaN]) { const c = makeCache({ ttlMs, now: () => 0 }); loads = 0; await c.get(load); await c.get(load); assert.equal(loads, 2, `ttl ${ttlMs}`); }
  assert.equal(ttlFromEnv(undefined, 10000), 10000); assert.equal(ttlFromEnv('', 10000), 10000); assert.equal(ttlFromEnv('0', 10000), 0); assert.equal(ttlFromEnv('2500', 10000), 2500);
  for (const bad of ['-1', '1.5', 'abc', '1e3x', 'NaN']) assert.equal(ttlFromEnv(bad, 10000), 10000, bad);
  assert.equal(C.LIVE_CACHE_MS, 10000);
});
