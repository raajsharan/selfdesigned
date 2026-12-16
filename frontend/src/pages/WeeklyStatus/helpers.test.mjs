// Run with: node --test frontend/src/pages/WeeklyStatus/helpers.test.mjs   (pure functions only, no browser, no server)
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  autoLaterToday, barWidth, conflictText, contentProblem, fmtBannerDate, fmtDateTime, fmtDay, fmtInt, fmtPct, fmtRatio, hourLabel, isDirty, isEmptyText, kpiLine, lastSnapshotText, moveItem,
  nextSnapshotText, pagesParams, parseInline, parseMarkup, pctText, safeUrl, saveBody, savedNote, sectionsLabel, shownSelection, snapshotOptions, titleProblem, todayYmd, toggleSlug, weekLabel, ymd,
} from './helpers.js';

const plain = (tokens) => tokens.map((t) => (t.t === 'bold' ? `*${plain(t.c)}*` : t.t === 'link' ? `<${t.href}>` : t.v)).join('');

test('numbers: grouping, percent without trailing zeros, nothing', () => {
  assert.equal(fmtInt(1467), '1,467');
  assert.equal(fmtInt(0), '0');
  assert.equal(fmtInt(null), '-');
  assert.equal(fmtInt(undefined), '-');
  assert.equal(fmtInt(NaN), '-');
  assert.equal(pctText(80.6), '80.6');
  assert.equal(pctText(50.44), '50.44');
  assert.equal(pctText(58), '58');
  assert.equal(pctText(74.6428), '74.64');
  assert.equal(pctText(99.999), '100');
  assert.equal(pctText(0), '0');
  assert.equal(pctText(-0.001), '0');
  assert.equal(pctText(null), '-');
  assert.equal(fmtPct(80.6), '80.6%');
  assert.equal(fmtPct(null), '-');
  assert.equal(fmtRatio(1467, 1820), '1,467 / 1,820');
  assert.equal(kpiLine({ numerator: 1467, denominator: 1820, unit: 'assets' }), '1,467 / 1,820');
  assert.equal(kpiLine({ numerator: 629, denominator: 1247, unit: 'agents' }), '629 / 1,247');
  assert.equal(kpiLine({ numerator: 11, denominator: 19, unit: 'hosts' }), '11 / 19 hosts');
  assert.equal(barWidth(58), 58); assert.equal(barWidth(140), 100); assert.equal(barWidth(-3), 0); assert.equal(barWidth(null), 0); assert.equal(barWidth('x'), 0);
  assert.equal(sectionsLabel(15), '15 sections'); assert.equal(sectionsLabel(1), '1 section'); assert.equal(sectionsLabel(0), '0 sections');
});

test('dates: calendar days never move with the time zone', () => {
  assert.equal(ymd('2026-12-16'), '2026-12-16');
  assert.equal(ymd('2026-12-16T00:00:00.000Z'), '2026-12-16');
  assert.equal(ymd('2026-13-01'), null);
  assert.equal(ymd('2026-02-30'), null);
  assert.equal(ymd('nope'), null);
  assert.equal(ymd(null), null);
  assert.equal(fmtDay('2026-12-16'), 'Wed 16 Dec 2026');
  assert.equal(fmtDay('2026-12-15'), 'Tue 15 Dec 2026');
  assert.equal(fmtDay('2026-12-16', { weekday: false }), '16 Dec 2026');
  assert.equal(fmtDay('2028-02-29'), 'Tue 29 Feb 2028');
  assert.equal(fmtDay('garbage'), 'garbage');
  assert.equal(fmtDay(null), '');
  assert.equal(fmtBannerDate('2026-12-16'), 'Dec 16, 2026');
  assert.equal(fmtBannerDate('x'), '');
  assert.equal(hourLabel(17), '17:00'); assert.equal(hourLabel(5), '05:00'); assert.equal(hourLabel(0), '00:00');
});

test('dates: date and time in the local time zone', () => {
  const d = new Date(2026, 11, 16, 17, 5);   // local components, so the test holds in every time zone
  assert.equal(fmtDateTime(d.toISOString()), '16 Dec 2026, 17:05');
  assert.equal(fmtDateTime('not a date'), '');
  assert.equal(todayYmd(new Date(2026, 0, 5, 23, 59)), '2026-01-05');
  assert.equal(todayYmd(new Date(2026, 11, 31, 0, 0)), '2026-12-31');
});

test('week labels', () => {
  assert.equal(weekLabel({ week_date: '2026-12-16', source: 'auto' }), 'Wed 16 Dec 2026 (automatic)');
  assert.equal(weekLabel({ week_date: '2026-12-15', source: 'manual' }), 'Tue 15 Dec 2026 (manual)');
  const opts = snapshotOptions([{ id: 7, week_date: '2026-12-16', source: 'auto' }, { id: 5, week_date: '2026-12-09', source: 'manual' }]);
  assert.deepEqual(opts.map((o) => o.value), ['live', '7', '5']);
  assert.equal(opts[0].label, 'Current (live)');
  assert.equal(opts[2].label, 'Wed 9 Dec 2026 (manual)');
  assert.deepEqual(snapshotOptions(undefined), [{ value: 'live', label: 'Current (live)' }]);
});

test('next and last snapshot sentences', () => {
  assert.equal(nextSnapshotText({ at: '2026-12-23T17:00:00.000Z', week_date: '2026-12-23', enabled: true }, { hour: 17 }), 'Next automatic snapshot: Wed 23 Dec 2026, 17:00 (server time)');
  assert.equal(nextSnapshotText({ at: null, week_date: null, enabled: false }, { hour: 17 }), 'Automatic snapshots are off');
  assert.equal(nextSnapshotText(null, null), 'Automatic snapshots are off');
  assert.equal(nextSnapshotText({ at: 'x', week_date: '2026-12-23', enabled: true }, null), 'Next automatic snapshot: Wed 23 Dec 2026 (server time)');
  assert.equal(nextSnapshotText({ at: null, week_date: null, enabled: true }, { hour: 17 }), 'Next automatic snapshot: not scheduled');
  assert.equal(lastSnapshotText(null), 'No snapshot has been saved yet');
  const t = new Date(2026, 11, 16, 17, 0).toISOString();
  assert.equal(lastSnapshotText({ week_date: '2026-12-16', saved_at: t, source: 'auto', saved_by: null }), 'Wed 16 Dec 2026, saved 16 Dec 2026, 17:00 automatically');
  assert.equal(lastSnapshotText({ week_date: '2026-12-16', saved_at: t, source: 'manual', saved_by: 'Sam Lee' }), 'Wed 16 Dec 2026, saved 16 Dec 2026, 17:00 manually by Sam Lee');
  assert.equal(lastSnapshotText({ week_date: '2026-12-16', saved_at: t, source: 'manual', saved_by: null }), 'Wed 16 Dec 2026, saved 16 Dec 2026, 17:00 manually');
  assert.match(savedNote({ week_date: '2026-12-16', saved_at: t, source: 'auto' }), /^Saved report of Wed 16 Dec 2026\. Saved 16 Dec 2026, 17:00, automatically\./);
  assert.equal(savedNote(null), '');
});

test('source selection: none = all, order follows the list, unknown ones are not shown', () => {
  const pages = [{ slug: 'a', title: 'A' }, { slug: 'b', title: 'B' }, { slug: 'c', title: 'C' }];
  assert.deepEqual(pagesParams([]), {});
  assert.deepEqual(pagesParams(undefined), {});
  assert.deepEqual(pagesParams(['a', 'c']), { pages: 'a,c' });
  assert.deepEqual(toggleSlug([], 'c', true, pages), ['c']);
  assert.deepEqual(toggleSlug(['c'], 'a', true, pages), ['a', 'c']);
  assert.deepEqual(toggleSlug(['a', 'c'], 'a', false, pages), ['c']);
  assert.deepEqual(toggleSlug(['c'], 'c', false, pages), []);
  assert.deepEqual(toggleSlug(['zzz'], 'b', true, pages), ['b', 'zzz']);
  assert.deepEqual(shownSelection(['a', 'zzz'], pages), ['a']);
  assert.deepEqual(shownSelection(undefined, pages), []);
  assert.deepEqual(shownSelection(['a'], undefined), []);
});

test('editor state: dirty, save body, limits, move, conflict text', () => {
  const s = { id: 3, title: 'Licenses', content: 'old', updated_at: '2026-12-10T10:00:00.000Z' };
  assert.equal(isDirty(s, undefined), false);
  assert.equal(isDirty(s, {}), false);
  assert.equal(isDirty(s, { title: 'Licenses', content: 'old' }), false);
  assert.equal(isDirty(s, { content: 'new' }), true);
  assert.equal(isDirty(s, { title: 'Licences' }), true);
  assert.deepEqual(saveBody(s, { content: 'new' }), { content: 'new', expected_updated_at: s.updated_at });
  assert.deepEqual(saveBody(s, { title: '  Licences  ', content: 'old' }), { title: 'Licences', expected_updated_at: s.updated_at });
  assert.deepEqual(saveBody({ ...s, updated_at: null }, { content: '' }), { content: '' });
  assert.equal(titleProblem('  '), 'The title cannot be empty');
  assert.equal(titleProblem(undefined), 'The title cannot be empty');
  assert.equal(titleProblem('x'.repeat(201)), 'The title can have at most 200 characters');
  assert.equal(titleProblem('x'.repeat(200)), null);
  assert.equal(contentProblem('x'.repeat(20001)), 'The text can have at most 20,000 characters');
  assert.equal(contentProblem('x'.repeat(20000)), null);
  assert.equal(contentProblem(''), null);
  assert.deepEqual(moveItem([1, 2, 3], 0, 1), [2, 1, 3]);
  assert.deepEqual(moveItem([1, 2, 3], 2, -1), [1, 3, 2]);
  const same = [1, 2, 3];
  assert.equal(moveItem(same, 0, -1), same);
  assert.equal(moveItem(same, 2, 1), same);
  assert.equal(moveItem(same, 5, -1), same);
  assert.match(conflictText({ updated_by: 'Priya', updated_at: new Date(2026, 11, 16, 9, 30).toISOString() }), /^Priya changed this section at 16 Dec 2026, 09:30, after you opened it\.$/);
  assert.equal(conflictText({}), 'somebody else changed this section, after you opened it.');
  assert.equal(conflictText(null), 'This section was changed by somebody else.');
});

test('markup: bullets, numbers, headings, paragraphs', () => {
  const b = parseMarkup('- one\n* two\n\u2022 three\n\u25CF four');
  assert.equal(b.length, 1); assert.equal(b[0].type, 'ul'); assert.deepEqual(b[0].items.map(plain), ['one', 'two', 'three', 'four']);
  const n = parseMarkup('1. first\n2) second\n3. third');
  assert.equal(n.length, 1); assert.equal(n[0].type, 'ol'); assert.equal(n[0].start, 1); assert.deepEqual(n[0].items.map(plain), ['first', 'second', 'third']);
  const mix = parseMarkup('## Open\n- a\n- b\n\nSome text\nsecond line\n\n4. four');
  assert.deepEqual(mix.map((x) => x.type), ['h', 'ul', 'p', 'ol']);
  assert.equal(plain(mix[0].c), 'Open');
  assert.equal(plain(mix[2].c), 'Some text\nsecond line');
  assert.equal(mix[3].start, 4);
  // numbered items with bullets under them: the second list goes on with its own number
  const split = parseMarkup('1) Challenges\n- x\n- y\n2) Next\n- z');
  assert.deepEqual(split.map((x) => x.type), ['ol', 'ul', 'ol', 'ul']);
  assert.equal(split[2].start, 2);
  // a plain line right after a list ends the list; an indented one belongs to the item
  const after = parseMarkup('- a\nplain');
  assert.deepEqual(after.map((x) => x.type), ['ul', 'p']);
  const cont = parseMarkup('- a\n   goes on\n- b');
  assert.equal(cont.length, 1); assert.deepEqual(cont[0].items.map(plain), ['a\ngoes on', 'b']);
  // not markers: a dash without a space, a "**" start, a number without a dot
  assert.deepEqual(parseMarkup('-5 degrees').map((x) => x.type), ['p']);
  assert.deepEqual(parseMarkup('**Bold** start').map((x) => x.type), ['p']);
  assert.deepEqual(parseMarkup('2026 plan').map((x) => x.type), ['p']);
  assert.deepEqual(parseMarkup('##nospace').map((x) => x.type), ['p']);
  // empty items are dropped
  assert.deepEqual(parseMarkup('- \n- a').map((x) => x.items.map(plain)), [['a']]);
  // Windows line breaks
  assert.deepEqual(parseMarkup('- a\r\n- b\r\n').map((x) => x.items.map(plain)), [['a', 'b']]);
});

test('markup: empty text', () => {
  for (const t of ['', '   ', '\n\n \n', null, undefined]) { assert.deepEqual(parseMarkup(t), []); assert.equal(isEmptyText(t), true); }
  assert.equal(isEmptyText('x'), false);
});

test('markup: bold and links', () => {
  assert.equal(plain(parseInline('a **b** c')), 'a *b* c');
  assert.equal(plain(parseInline('**one** and **two**')), '*one* and *two*');
  assert.equal(plain(parseInline('** not bold **')), '** not bold **');
  assert.equal(plain(parseInline('unclosed **bold')), 'unclosed **bold');
  assert.equal(plain(parseInline('see https://example.com/a?b=1#c.')), 'see <https://example.com/a?b=1#c>.');
  assert.equal(plain(parseInline('(http://example.com/x)')), '(<http://example.com/x>)');
  assert.equal(plain(parseInline('https://en.wikipedia.org/wiki/Foo_(bar) ok')), '<https://en.wikipedia.org/wiki/Foo_(bar)> ok');
  assert.equal(plain(parseInline('**https://example.com/b**')), '*<https://example.com/b>*');
  assert.equal(plain(parseInline('two http://a.example/1, http://b.example/2;')), 'two <http://a.example/1>, <http://b.example/2>;');
  const link = parseInline('https://example.com/x')[0];
  assert.equal(link.t, 'link'); assert.equal(link.href, 'https://example.com/x');
});

test('markup: nothing but http and https is ever a link; HTML stays text', () => {
  for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,<b>x</b>', 'ftp://example.com/a', 'file:///c:/x', 'vbscript:x', '//example.com', 'www.example.com']) {
    const t = parseInline(`go to ${bad} now`);
    assert.ok(t.every((x) => x.t === 'text'), bad);
    assert.equal(plain(t), `go to ${bad} now`);
  }
  assert.equal(plain(parseInline('http:// broken')), 'http:// broken');
  assert.equal(plain(parseInline('https://')), 'https://');
  assert.equal(safeUrl('javascript:alert(1)'), null);
  assert.equal(safeUrl('https://example.com/a b'), 'https://example.com/a%20b');
  const html = '<script>alert(1)</script> <img src=x onerror=alert(1)>';
  const b = parseMarkup(html);
  assert.equal(b.length, 1); assert.equal(b[0].type, 'p');
  assert.equal(plain(b[0].c), html);   // kept as text; React escapes it when it renders
  // a link whose text tries to break out of an attribute
  const tricky = parseInline('https://example.com/"onmouseover="alert(1)');
  assert.equal(plain(tricky), '<https://example.com/>"onmouseover="alert(1)');
});

// ------------------------------------------------------------------------------------------------ the viewer
import { complianceText, eyebrowText, nessusRows, nestedTotals, printTitle, progressLabel, reportParams, showTotalColumn, snapValue, sourceStates } from './helpers.js';

test('viewer: eyebrow, snapshot selector and request parameters', () => {
  assert.equal(eyebrowText('Server Team - Weekly Report'), 'Server Team \u00B7 Weekly Report');
  assert.equal(eyebrowText('Server Team \u2013 Weekly Report'), 'Server Team \u00B7 Weekly Report');
  assert.equal(eyebrowText('Well-known team'), 'Well-known team');   // a hyphen inside a word stays
  assert.equal(eyebrowText('  '), '');
  assert.equal(eyebrowText(null), '');
  for (const v of [null, undefined, '', 'live']) assert.equal(snapValue(v), 'live');
  assert.equal(snapValue(7), '7'); assert.equal(snapValue('12'), '12');
  assert.deepEqual(reportParams(null, []), {});
  assert.deepEqual(reportParams('live', undefined), {});
  assert.deepEqual(reportParams(7, []), { snapshot: '7' });
  assert.deepEqual(reportParams(null, ['a', 'b']), { pages: 'a,b' });
  assert.deepEqual(reportParams(7, ['a']), { snapshot: '7', pages: 'a' });
  assert.equal(printTitle('2026-12-16'), 'Weekly Status Report 2026-12-16');
  assert.equal(printTitle(null), 'Weekly Status Report');
});

test('viewer: compliance line and progress label', () => {
  assert.equal(complianceText(1048, 1404, 74.64), '1,048 / 1,404 = 74.64%');
  assert.equal(complianceText(629, 1247, 50.44), '629 / 1,247 = 50.44%');
  assert.equal(complianceText(0, 0, null), '0 / 0 = -');
  assert.equal(progressLabel(94, 'migrated'), '94% migrated');
  assert.equal(progressLabel(null, 'migrated'), '- migrated');
});

test('viewer: totals row of a patching table is added up from the rows', () => {
  const t = { columns: ['Auto', 'Manual'], rows: [{ name: 'A', counts: { Auto: 5, Manual: 1 }, total: 6 }, { name: 'B', counts: { Auto: 3, Manual: 0 }, total: 3 }], totals: { Auto: 8, Manual: 1, total: 9 } };
  assert.deepEqual(nestedTotals(t), { counts: { Auto: 8, Manual: 1 }, total: 9 });
  // a patching type that is itself called "total" keeps its own column and does not mix with the grand total
  const odd = { columns: ['total', 'Auto'], rows: [{ name: 'A', counts: { total: 4, Auto: 2 }, total: 6 }], totals: { total: 6, Auto: 2 } };
  assert.deepEqual(nestedTotals(odd), { counts: { total: 4, Auto: 2 }, total: 6 });
  assert.deepEqual(nestedTotals({ columns: [], rows: [] }), { counts: {}, total: 0 });
  assert.deepEqual(nestedTotals(null), { counts: {}, total: 0 });
  assert.deepEqual(nestedTotals({ columns: ['x'], rows: [{ name: 'A' }] }), { counts: { x: 0 }, total: 0 });
});

test('viewer: nessus rows are numbered without the "of which" and total rows', () => {
  const rows = nessusRows([{ key: 'applicable' }, { key: 'powered_off', sub: true }, { key: 'not_applicable' }, { key: 'total' }]);
  assert.deepEqual(rows.map((r) => r.no), [1, null, 2, null]);
  assert.deepEqual(nessusRows(undefined), []);
  assert.equal(showTotalColumn([{ slug: 'a' }, { slug: 'b' }]), true);
  assert.equal(showTotalColumn([{ slug: 'a' }]), false);
  assert.equal(showTotalColumn(undefined), false);
});

test('viewer: states of a migration source', () => {
  assert.deepEqual(sourceStates({ not_started: 13, in_progress: 0, blocked: 0 }), [{ key: 'not_started', n: 13, text: 'not started' }]);
  assert.deepEqual(sourceStates({ not_started: 0, in_progress: 2, blocked: 1 }).map((x) => x.key), ['in_progress', 'blocked']);
  assert.deepEqual(sourceStates({ not_started: 0, in_progress: 0, blocked: 0 }), []);
  assert.deepEqual(sourceStates(null), []);
});

// ------------------------------------------------------------------------------------------------ the editor
import {
  DAY_OPTIONS, HOUR_OPTIONS, afterSave, autoLabel, autoNote, autoSource, contentCount, dirtyIds, hasProblem, mergeServerList, movedText, orderIds, sameIds, savedByText, scheduleText,
  sectionProblems, sectionStamp, settingsBody, settingsChanged, settingsProblem, snapshotOfDay, snapshotPrompt, unsavedText,
} from './helpers.js';

const sec = (id, o = {}) => ({ id, key: `k${id}`, title: `Section ${id}`, kind: 'manual', auto_type: null, content: '', sort_order: id, updated_at: '2026-12-16T10:00:00.000Z', updated_by: null, ...o });

test('editor: automatic sections say where their figures come from', () => {
  assert.equal(autoSource('migration'), 'the Migration Tracker');
  assert.equal(autoSource('unknown'), 'the inventory');
  assert.equal(autoNote('assets'), 'Calculated automatically from the inventory pages. Anything you type here appears as a note under the figures.');
  const types = [{ type: 'assets', label: 'Assets inventory', description: 'd' }];
  assert.equal(autoLabel(types, 'assets'), 'Assets inventory');
  assert.equal(autoLabel(types, 'nessus'), 'nessus');
  assert.equal(autoLabel(undefined, null), '');
});

test('editor: dirty sections and what is wrong with them', () => {
  const list = [sec(1), sec(2, { title: 'Licenses', content: 'old' }), sec(3)];
  assert.deepEqual(dirtyIds(list, {}), []);
  assert.deepEqual(dirtyIds(list, { 2: { content: 'new' }, 3: { title: 'Section 3' } }), [2]);   // typing the saved text again is not a change
  assert.deepEqual(dirtyIds(list, { 1: { title: ' ' }, 2: { content: 'old' } }), [1]);
  assert.deepEqual(dirtyIds(null, null), []);
  assert.deepEqual(sectionProblems(undefined), { title: null, content: null });
  assert.equal(sectionProblems({ title: '  ' }).title, 'The title cannot be empty');
  assert.match(sectionProblems({ title: 'x'.repeat(201) }).title, /at most 200/);
  assert.equal(sectionProblems({ title: 'x'.repeat(200) }).title, null);
  assert.match(sectionProblems({ content: 'x'.repeat(20001) }).content, /at most 20,000/);
  assert.equal(sectionProblems({ content: 'x'.repeat(20000) }).content, null);
  assert.equal(hasProblem({ title: null, content: null }), false);
  assert.equal(hasProblem({ title: 'bad', content: null }), true);
  assert.equal(hasProblem(null), false);
  assert.equal(contentCount(''), '0 / 20,000');
  assert.equal(contentCount('x'.repeat(1234)), '1,234 / 20,000');
  assert.equal(unsavedText(0), 'All changes are saved');
  assert.equal(unsavedText(1), '1 section has unsaved changes');
  assert.equal(unsavedText(3), '3 sections have unsaved changes');
});

test('editor: the body of a save holds the changed parts and the version they were typed over', () => {
  const s = sec(4, { title: 'Licenses', content: 'old' });
  assert.deepEqual(saveBody(s, { content: 'new' }), { content: 'new', expected_updated_at: s.updated_at });
  assert.deepEqual(saveBody(s, { title: '  Licences  ', content: 'old' }), { title: 'Licences', expected_updated_at: s.updated_at });
  assert.deepEqual(saveBody(sec(5, { updated_at: null }), { content: 'a' }), { content: 'a' });
});

test('editor: after a save only what was typed meanwhile is still unsaved', () => {
  assert.equal(afterSave({ content: 'a' }, { content: 'a' }), undefined);
  assert.deepEqual(afterSave({ content: 'ab' }, { content: 'a' }), { content: 'ab' });
  assert.deepEqual(afterSave({ title: 'T', content: 'ab' }, { title: 'T', content: 'a' }), { content: 'ab' });
  assert.equal(afterSave({ title: ' T ' }, { title: 'T' }), undefined);   // the title is sent trimmed
  assert.deepEqual(afterSave({ title: 'T2', content: 'a' }, { title: 'T' }), { title: 'T2', content: 'a' });
  assert.equal(afterSave(undefined, { content: 'a' }), undefined);
});

test('editor: reloading the list keeps the typed text and notices changes by somebody else', () => {
  const prev = [sec(1, { content: 'one' }), sec(2, { content: 'two' }), sec(3, { content: 'three' }), sec(4)];
  const edits = { 1: { content: 'mine' }, 2: { content: 'mine too' }, 3: { content: 'three' } };   // 3 is not really changed
  const theirs1 = sec(1, { content: 'theirs', updated_at: '2026-12-16T11:00:00.000Z', updated_by: 'Priya' });
  const same2 = sec(2, { content: 'two' });
  const theirs3 = sec(3, { content: 'changed', updated_at: '2026-12-16T11:00:00.000Z' });
  const added = sec(9);
  const r = mergeServerList(prev, edits, [added, theirs1, same2, theirs3]);   // 4 was deleted, 9 is new, the order is the server's
  assert.deepEqual(r.list.map((s) => s.id), [9, 1, 2, 3]);
  assert.equal(r.list[1], prev[0]);                 // the version section 1 was typed over stays, so a save is refused as a conflict
  assert.deepEqual(Object.keys(r.conflicts), ['1']);
  assert.equal(r.conflicts[1], theirs1);
  assert.equal(r.list[3], theirs3);                 // not dirty: simply the server's version
  assert.deepEqual(r.dropped, []);                  // section 4 had no unsaved text
  const r2 = mergeServerList(prev, { 4: { content: 'typed' } }, [theirs1]);
  assert.deepEqual(r2.dropped, ['Section 4']);
  assert.deepEqual(mergeServerList([], {}, [sec(1)]).conflicts, {});
  assert.deepEqual(mergeServerList(null, null, null), { list: [], conflicts: {}, dropped: [] });
});

test('editor: order of the sections', () => {
  const list = [sec(3), sec(1), sec(2)];
  assert.deepEqual(orderIds(list), [3, 1, 2]);
  assert.equal(sameIds([3, 1, 2], orderIds(list)), true);
  assert.equal(sameIds([3, 1, 2], [3, 2, 1]), false);
  assert.equal(sameIds([1], [1, 2]), false);
  assert.deepEqual(orderIds(moveItem(list, 2, -1)), [3, 2, 1]);
  assert.equal(moveItem(list, 0, -1), list);
  assert.equal(movedText('Licenses', 2, 15), 'Moved "Licenses" to position 2 of 15');
});

test('editor: the question before a snapshot is saved by hand', () => {
  const today = { id: 7, week_date: '2026-12-16', saved_at: new Date(2026, 11, 16, 17, 0).toISOString(), source: 'auto', saved_by: null };
  assert.equal(snapshotPrompt({ existing: null, dirty: 0 }), null);
  const a = snapshotPrompt({ existing: today, dirty: 0 });
  assert.equal(a.title, 'Replace the snapshot of today?'); assert.equal(a.okText, 'Replace it');
  assert.match(a.description, /^A snapshot dated Wed 16 Dec 2026 already exists \(saved 16 Dec 2026, 17:00, automatically\)\. It will be replaced\.$/);
  const b = snapshotPrompt({ existing: null, dirty: 2 });
  assert.equal(b.okText, 'Save snapshot anyway'); assert.match(b.description, /^2 sections have unsaved changes, which are not part of the snapshot/);
  const c = snapshotPrompt({ existing: { ...today, source: 'manual', saved_by: 'Sam' }, dirty: 1 });
  assert.match(c.description, /manually by Sam\)\. It will be replaced\. 1 section has unsaved/);
  assert.equal(snapshotOfDay([{ week_date: '2026-12-09' }, today], '2026-12-16'), today);
  assert.equal(snapshotOfDay([today], '2026-12-17'), null);
  assert.equal(snapshotOfDay(undefined, '2026-12-17'), null);
  assert.equal(savedByText(today), 'Automatic'); assert.equal(savedByText({ source: 'manual', saved_by: 'Sam' }), 'Sam'); assert.equal(savedByText({ source: 'manual', saved_by: null }), 'Unknown');
});

test('editor: the schedule settings', () => {
  const s = { enabled: true, day: 3, hour: 17, report_title: ' Infrastructure ', team_label: 'Server Team - Weekly Report' };
  assert.deepEqual(settingsBody(s), { enabled: true, day: 3, hour: 17, report_title: 'Infrastructure', team_label: 'Server Team - Weekly Report' });
  assert.equal(settingsProblem(s), null);
  assert.equal(settingsProblem({ ...s, report_title: '  ' }), 'The report title cannot be empty');
  assert.match(settingsProblem({ ...s, report_title: 'x'.repeat(121) }), /at most 120/);
  assert.match(settingsProblem({ ...s, team_label: 'x'.repeat(121) }), /team label can have at most 120/);
  assert.equal(settingsProblem({ ...s, team_label: '' }), null);                     // the team label is optional
  assert.equal(settingsProblem({ ...s, day: 7 }), 'Choose a day and an hour');
  assert.equal(settingsProblem({ ...s, hour: null }), 'Choose a day and an hour');
  assert.equal(settingsChanged(s, { ...s, report_title: 'Infrastructure' }), false);   // only the trimming differs
  assert.equal(settingsChanged(s, { ...s, hour: 18 }), true);
  assert.equal(settingsChanged(s, { ...s, enabled: false }), true);
  assert.equal(DAY_OPTIONS.length, 7); assert.deepEqual(DAY_OPTIONS[3], { value: 3, label: 'Wednesday' });
  assert.equal(HOUR_OPTIONS.length, 24); assert.deepEqual(HOUR_OPTIONS[17], { value: 17, label: '17:00' }); assert.equal(HOUR_OPTIONS[0].label, '00:00');
  assert.equal(scheduleText(s), 'Every Wednesday at 17:00 (server time)');
  assert.equal(scheduleText({ day: 9, hour: 1 }), '');
});

test('editor: the stamp under a section', () => {
  assert.equal(sectionStamp(sec(1)), 'Not edited yet');
  assert.equal(sectionStamp(null), 'Not edited yet');
  const t = new Date(2026, 11, 16, 17, 2).toISOString();
  assert.equal(sectionStamp(sec(1, { updated_at: t, updated_by: 'Priya Nair' })), 'Last saved 16 Dec 2026, 17:02 by Priya Nair');
});

// ------------------------------------------------------------------------------------------------ a link followed by a long run of closing brackets (it used to be quadratic)
test('links: trailing punctuation and unmatched closing brackets come off, matched ones stay (one pass)', () => {
  const cases = [
    ['see http://a.com/x).', 'see <http://a.com/x>).'],
    ['(http://a.com/x(1))', '(<http://a.com/x(1)>)'],
    ['http://a.com/x(1)(2))).', '<http://a.com/x(1)(2)>)).'],
    ['[http://a.com/x]', '[<http://a.com/x>]'],
    ['http://a.com/x[0]]', '<http://a.com/x[0]>]'],
    ['{http://a.com/x}', '{<http://a.com/x>}'],
    ['http://a.com/x)),;.!?', '<http://a.com/x>)),;.!?'],
    ['http://a.com/x;)', '<http://a.com/x>;)'],
    ['http://a.com/x).,', '<http://a.com/x>).,'],
    ['http://a.com/(x', '<http://a.com/(x>'],
  ];
  for (const [text, want] of cases) assert.equal(plain(parseInline(text)), want, text);
});

test('links: a very long run of closing brackets after a link is parsed in a blink', () => {
  for (const ch of [')', ']', '}']) {
    const text = `http://a.com/${ch.repeat(19000)}`;
    const t0 = performance.now(); const tokens = parseInline(text); parseMarkup(text); parseMarkup(`- ${text}`);
    const ms = performance.now() - t0;
    assert.ok(ms < 300, `19,000 "${ch}" took ${Math.round(ms)} ms`);
    assert.equal(plain(tokens), `<http://a.com/>${ch.repeat(19000)}`);
  }
  // an address that really has a long bracketed tail keeps it
  const open = '('.repeat(5000); const close = ')'.repeat(5000);
  assert.equal(plain(parseInline(`http://a.com/${open}${close}`)), `<http://a.com/${open}${close}>`);
});

// ------------------------------------------------------------------------------------------------ the next automatic snapshot, when it will be skipped
test('next snapshot sentence says when the automatic save is skipped', () => {
  const base = { at: '2026-12-23T17:00:00.000Z', week_date: '2026-12-23', enabled: true };
  const manual = { id: 9, week_date: '2026-12-23', saved_at: new Date(2026, 11, 23, 10, 0).toISOString(), source: 'manual', saved_by: 'Sam' };
  assert.equal(nextSnapshotText({ ...base, skip: null }, { hour: 17 }), 'Next automatic snapshot: Wed 23 Dec 2026, 17:00 (server time)');
  assert.equal(nextSnapshotText({ ...base, skip: { reason: 'exists', snapshot: manual } }, { hour: 17 }),
    'Next automatic snapshot: Wed 23 Dec 2026, 17:00 (server time). It will be skipped: the report of that day is already saved (manually by Sam, 23 Dec 2026, 10:00) and a saved report is never overwritten');
  assert.equal(nextSnapshotText({ ...base, skip: { reason: 'deleted' } }, { hour: 17 }), 'Next automatic snapshot: Wed 23 Dec 2026, 17:00 (server time). It will be skipped: the automatic report of that day was deleted and is not made again');
  assert.equal(nextSnapshotText({ ...base, enabled: false, skip: { reason: 'deleted' } }, { hour: 17 }), 'Automatic snapshots are off');
});

test('autoLaterToday: only when the automatic snapshot is still to come on the server\'s date today', () => {
  const next = { at: '2026-12-16T11:30:00.000Z', week_date: '2026-12-16', enabled: true, skip: null };
  const before = Date.parse('2026-12-16T05:00:00.000Z'); const after = Date.parse('2026-12-16T12:00:00.000Z');
  assert.equal(autoLaterToday(next, '2026-12-16', { hour: 17 }, before), '17:00 (server time)');
  assert.equal(autoLaterToday(next, '2026-12-16', null, before), 'later today');
  assert.equal(autoLaterToday(next, '2026-12-16', { hour: 17 }, after), null, 'the slot has passed');
  assert.equal(autoLaterToday(next, '2026-12-15', { hour: 17 }, before), null, 'not today on the server');
  assert.equal(autoLaterToday({ ...next, enabled: false }, '2026-12-16', { hour: 17 }, before), null);
  assert.equal(autoLaterToday({ ...next, skip: { reason: 'exists' } }, '2026-12-16', { hour: 17 }, before), null, 'already skipped');
  assert.equal(autoLaterToday(null, '2026-12-16', null, before), null); assert.equal(autoLaterToday({ ...next, at: null }, '2026-12-16', null, before), null);
  assert.equal(autoLaterToday({ ...next, at: 'x' }, '2026-12-16', null, before), null);
});

test('editor: replacing a saved report is for an administrator; saving now before the automatic snapshot says it will be skipped', () => {
  const today = { id: 7, week_date: '2026-12-16', saved_at: new Date(2026, 11, 16, 10, 0).toISOString(), source: 'manual', saved_by: 'Sam' };
  const b = snapshotPrompt({ existing: today, dirty: 3, canReplace: false });
  assert.equal(b.blocked, true); assert.equal(b.title, 'Today already has a saved report');
  assert.match(b.description, /^A snapshot dated Wed 16 Dec 2026 already exists \(saved 16 Dec 2026, 10:00, manually by Sam\)\. Only an administrator can replace a saved report\.$/);
  const a = snapshotPrompt({ existing: today, dirty: 0, canReplace: true }); assert.equal(a.blocked, undefined); assert.equal(a.okText, 'Replace it');
  assert.equal(snapshotPrompt({ existing: today, dirty: 0 }).okText, 'Replace it', 'an administrator is the default');
  // nothing saved today, the automatic one is still to come: say so before taking its date
  const c = snapshotPrompt({ existing: null, dirty: 0, autoLater: '17:00 (server time)' });
  assert.equal(c.title, 'Save now and skip the automatic snapshot of today?'); assert.equal(c.okText, 'Save now');
  assert.match(c.description, /^The automatic snapshot of today, at 17:00 \(server time\), is then skipped: a saved report is never overwritten/);
  const d = snapshotPrompt({ existing: null, dirty: 1, autoLater: '17:00 (server time)' });
  assert.equal(d.title, 'Save the snapshot without these changes?'); assert.match(d.description, /^1 section has unsaved changes.* The automatic snapshot of today, at 17:00/);
  assert.equal(snapshotPrompt({ existing: null, dirty: 0, autoLater: null }), null);
});
