import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, App, Button, Empty, Skeleton, theme } from 'antd';
import { CheckCircleOutlined, ClockCircleOutlined, EditOutlined, PlusOutlined, ReloadOutlined, SaveOutlined, SettingOutlined } from '@ant-design/icons';
import api, { errMsg } from '../../api/client';
import { useAuth } from '../../context/AuthContext';
import SectionCard from './SectionCard';
import SavedWeeks from './SavedWeeks';
import ScheduleDrawer from './ScheduleDrawer';
import AddSectionModal from './AddSectionModal';
import Confirm from './Confirm';
import useLeaveGuard from './useLeaveGuard';
import {
  API, LIMITS, afterSave, autoLaterToday, dirtyIds, fmtDay, hasProblem, isDirty, lastSnapshotText, mergeServerList, movedText, moveItem, nextSnapshotText, orderIds, sameIds, saveBody, sectionProblems,
  snapshotOfDay, snapshotPrompt, todayYmd, unsavedText,
} from './helpers';
import './status.css';
import './editor.css';

const without = (obj, id) => { if (!(id in obj)) return obj; const n = { ...obj }; delete n[id]; return n; };
const prefersReducedMotion = () => typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * Weekly Report > Update Weekly Status: the team's own page for the report. Edit the text of the sections (the figures of the automatic ones come from the tool), add, rename, reorder
 * and delete sections, set when the report is saved by itself every week, save a week by hand, and open or delete the saved weeks.
 *
 * Props: `onViewSnapshot(id)` opens the Weekly Status Report tab on a saved week. Optional: `onChanged()` (something that the report shows was changed: the viewer should read it again),
 * `onSnapshotDeleted(id)` (so the viewer does not keep showing a week that is gone) and `active` (false while another tab is open; the page reads the server again when it becomes active).
 */
export default function WeeklyStatusEditor({ onViewSnapshot, onSnapshotDeleted, onChanged, active = true }) {
  const { message, modal } = App.useApp();
  const { token } = theme.useToken();
  const { user, canWrite } = useAuth();
  const isAdmin = !!user && ['admin', 'superadmin'].includes(user.role);   // the same rule as the other pages and the server (deleting a saved week)

  const [secs, setSecs] = useState({ list: [], autoTypes: [], loading: true, error: null });
  const [edits, setEdits] = useState({});          // { [id]: { title?, content? } }: what is typed and not saved
  const [conflicts, setConflicts] = useState({});  // { [id]: the section as somebody else saved it }
  const [savingIds, setSavingIds] = useState(() => new Set());
  const [savingAll, setSavingAll] = useState(false);
  const [snaps, setSnaps] = useState({ list: [], next: null, loading: true, error: null });
  const [settings, setSettings] = useState(null);
  const [snapBusy, setSnapBusy] = useState(false);
  const [deletingSnap, setDeletingSnap] = useState(null);
  const [drawer, setDrawer] = useState(false);
  const [adding, setAdding] = useState(false);
  const [announce, setAnnounce] = useState('');
  const [focusReq, setFocusReq] = useState(null);   // { id, delta } after a move, { id, fresh: true } after an add

  // what the stable callbacks read (they must not change on every keystroke, or every card would be drawn again)
  const listRef = useRef([]); listRef.current = secs.list;
  const editsRef = useRef(edits); editsRef.current = edits;
  const conflictsRef = useRef(conflicts); conflictsRef.current = conflicts;
  const savingRef = useRef(new Set());
  const serverOrder = useRef([]);              // the order the server has (the last one it told us or accepted)
  const orderChain = useRef(Promise.resolve());
  const cb = useRef({}); cb.current = { onChanged, onSnapshotDeleted };

  const dirty = useMemo(() => dirtyIds(secs.list, edits), [secs.list, edits]);
  const dirtyCount = dirty.length;

  // ------------------------------------------------------------------------------------------------ loading
  const loadSections = useCallback(async (quiet) => {
    if (!quiet) setSecs((s) => ({ ...s, loading: true, error: null }));
    try {
      const r = await api.get(`${API}/sections`);
      const server = Array.isArray(r.data.sections) ? r.data.sections : [];
      const m = mergeServerList(listRef.current, editsRef.current, server);
      serverOrder.current = orderIds(server);
      setSecs({ list: m.list, autoTypes: Array.isArray(r.data.auto_types) ? r.data.auto_types : [], loading: false, error: null });
      const stale = { ...m.conflicts }; savingRef.current.forEach((id) => { delete stale[id]; });   // a save of ours that is still on its way is not somebody else's change
      setConflicts(stale);
      if (m.dropped.length) message.warning(`Somebody deleted ${m.dropped.map((t) => `"${t}"`).join(', ')} while you had unsaved text in ${m.dropped.length === 1 ? 'it' : 'them'}. That text is gone with it.`, 8);
      const have = new Set(server.map((x) => x.id));
      setEdits((e) => (Object.keys(e).every((k) => have.has(Number(k))) ? e : Object.fromEntries(Object.entries(e).filter(([k]) => have.has(Number(k))))));
      return true;
    } catch (e) {
      if (quiet) message.error(`The sections could not be read again: ${errMsg(e)}`);
      else setSecs((s) => ({ ...s, loading: false, error: errMsg(e) }));
      return false;
    }
  }, [message]);

  const loadSnaps = useCallback(async (quiet) => {
    if (!quiet) setSnaps((s) => ({ ...s, loading: true, error: null }));
    try {
      const r = await api.get(`${API}/snapshots`);
      setSnaps({ list: Array.isArray(r.data.snapshots) ? r.data.snapshots : [], next: r.data.next || null, today: typeof r.data.today === 'string' ? r.data.today : null, loading: false, error: null });
    } catch (e) { setSnaps((s) => ({ ...s, loading: false, error: errMsg(e) })); }
  }, []);

  const loadSettings = useCallback(async () => {
    try { const r = await api.get(`${API}/settings`); setSettings(r.data); } catch (e) { message.error(`The schedule could not be loaded: ${errMsg(e)}`); }
  }, [message]);

  useEffect(() => { loadSections(false); loadSnaps(false); loadSettings(); }, [loadSections, loadSnaps, loadSettings]);
  // coming back to this tab: read the server again (typed text is kept; a section changed by somebody else meanwhile is marked)
  const seen = useRef(false);
  useEffect(() => { if (!seen.current) { seen.current = true; return; } if (active) { loadSections(true); loadSnaps(true); } }, [active, loadSections, loadSnaps]);
  const reloadAll = () => { loadSections(true); loadSnaps(true); loadSettings(); };

  // a browser leave warning while anything is unsaved (reloading, closing the tab, typing another address)
  useEffect(() => {
    if (!dirtyCount) return undefined;
    const h = (e) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [dirtyCount]);

  // ... and the same question when the person goes to another page of the app (a menu link, Back): the typed text would be lost without a word
  const askLeave = useCallback((go, stay) => {
    const n = dirtyIds(listRef.current, editsRef.current).length;
    modal.confirm({
      title: 'Leave without saving?', content: `${unsavedText(n)}. What you typed is lost if you leave this page.`, okText: 'Leave and lose it', okButtonProps: { danger: true }, cancelText: 'Stay',
      autoFocusButton: 'cancel', onOk: go, onCancel: stay,
    });
  }, [modal]);
  useLeaveGuard(dirtyCount > 0, askLeave);

  // ------------------------------------------------------------------------------------------------ the sections
  const onEdit = useCallback((id, patch) => setEdits((e) => ({ ...e, [id]: { ...e[id], ...patch } })), []);

  const setSaving = useCallback((id, on) => { if (on) savingRef.current.add(id); else savingRef.current.delete(id); setSavingIds(new Set(savingRef.current)); }, []);

  /** Saves one section. Resolves { id, ok, reason?, title?, error? }: reason is "invalid", "conflict", "gone", "busy" or "error". */
  const saveOne = useCallback(async (id, { quiet = false } = {}) => {
    const s = listRef.current.find((x) => x.id === id); const edit = editsRef.current[id];
    if (!s || !isDirty(s, edit)) return { id, ok: true, skipped: true };
    if (hasProblem(sectionProblems(edit))) return { id, ok: false, reason: 'invalid', title: s.title };
    if (conflictsRef.current[id]) return { id, ok: false, reason: 'conflict', title: s.title };
    if (savingRef.current.has(id)) return { id, ok: false, reason: 'busy', title: s.title };
    const body = saveBody(s, edit);
    setSaving(id, true);
    try {
      const r = await api.put(`${API}/sections/${id}`, body);
      setSecs((x) => ({ ...x, list: x.list.map((y) => (y.id === id ? r.data : y)) }));
      setEdits((e) => { const left = afterSave(e[id], body); if (left) return { ...e, [id]: left }; return without(e, id); });
      setConflicts((c) => without(c, id));
      if (cb.current.onChanged) cb.current.onChanged();
      if (!quiet) message.success(`Saved "${r.data.title}"`);
      return { id, ok: true, title: r.data.title };
    } catch (e) {
      const st = e && e.response && e.response.status;
      if (st === 409 && e.response.data && e.response.data.current) {
        setConflicts((c) => ({ ...c, [id]: e.response.data.current }));
        if (!quiet) message.warning(`"${s.title}" was changed by somebody else. Choose what to do in the section.`);
        return { id, ok: false, reason: 'conflict', title: s.title };
      }
      if (st === 404) { message.error(`"${s.title}" no longer exists. The list was read again.`); loadSections(true); return { id, ok: false, reason: 'gone', title: s.title }; }
      if (!quiet) message.error(`"${s.title}" was not saved: ${errMsg(e)}`);
      return { id, ok: false, reason: 'error', error: errMsg(e), title: s.title };
    } finally { setSaving(id, false); }
  }, [message, loadSections, setSaving]);

  const saveAll = async () => {
    const ids = dirtyIds(listRef.current, editsRef.current);
    if (!ids.length || savingAll) return;
    setSavingAll(true);
    const out = [];
    for (const id of ids) out.push(await saveOne(id, { quiet: true }));   // one after the other: a slow server is not hit with every section at once
    setSavingAll(false);
    const ok = out.filter((r) => r.ok).length;
    const by = (reason) => out.filter((r) => r.reason === reason);
    const names = (reason) => by(reason).map((r) => `"${r.title}"`).join(', ');
    const bits = [];
    if (by('invalid').length) bits.push(`needs a fix first: ${names('invalid')}`);
    if (by('conflict').length) bits.push(`changed by somebody else: ${names('conflict')}`);
    if (by('error').length) bits.push(`could not be saved: ${names('error')} (${by('error')[0].error})`);
    if (by('gone').length) bits.push(`no longer exists: ${names('gone')}`);
    if (!bits.length) message.success(`Saved ${ok} section${ok === 1 ? '' : 's'}`);
    else message.warning(`${ok ? `Saved ${ok} section${ok === 1 ? '' : 's'}. ` : ''}Not saved, ${bits.join('; ')}.`, 8);
  };

  const discardAll = () => {
    const keep = conflictsRef.current;
    if (Object.keys(keep).length) setSecs((s) => ({ ...s, list: s.list.map((x) => keep[x.id] || x) }));
    setEdits({}); setConflicts({});
  };
  const onDiscard = useCallback((id) => {
    const cur = conflictsRef.current[id];
    if (cur) setSecs((s) => ({ ...s, list: s.list.map((x) => (x.id === id ? cur : x)) }));
    setConflicts((c) => without(c, id)); setEdits((e) => without(e, id));
  }, []);
  const onReload = onDiscard;   // "Reload this section": their version replaces the typed text
  const onKeepMine = useCallback((id) => {
    const cur = conflictsRef.current[id];
    if (cur) setSecs((s) => ({ ...s, list: s.list.map((x) => (x.id === id ? cur : x)) }));   // the typed text now sits over their version: the next save replaces their change
    setConflicts((c) => without(c, id));
  }, []);

  /** One step up or down. The order is sent right away (one request at a time, always the newest order), so clicking quickly several times is fine. */
  const onMove = useCallback((id, delta) => {
    const list = listRef.current; const i = list.findIndex((x) => x.id === id);
    const next = moveItem(list, i, delta);
    if (next === list) return;
    listRef.current = next;
    setSecs((s) => ({ ...s, list: next }));
    setFocusReq({ id, delta });
    setAnnounce(movedText((editsRef.current[id] && editsRef.current[id].title && editsRef.current[id].title.trim()) || list[i].title, i + delta + 1, list.length));
    orderChain.current = orderChain.current.then(async () => {
      const ids = orderIds(listRef.current);
      if (sameIds(ids, serverOrder.current)) return;
      try {
        await api.put(`${API}/sections/order`, { ids });
        serverOrder.current = ids;
        if (cb.current.onChanged) cb.current.onChanged();
      } catch (e) { message.error(`The new order was not saved: ${errMsg(e)}`, 6); await loadSections(true); }
    });
  }, [message, loadSections]);

  const onDelete = useCallback(async (id) => {
    const s = listRef.current.find((x) => x.id === id); if (!s) return;
    try {
      await api.delete(`${API}/sections/${id}`);
      message.success(`Deleted "${s.title}"`);
    } catch (e) {
      if (!(e && e.response && e.response.status === 404)) { message.error(`"${s.title}" was not deleted: ${errMsg(e)}`); return; }
    }
    const left = listRef.current.filter((x) => x.id !== id);
    serverOrder.current = serverOrder.current.filter((x) => x !== id);
    setSecs((x) => ({ ...x, list: x.list.filter((y) => y.id !== id) }));
    setEdits((e) => without(e, id)); setConflicts((c) => without(c, id));
    setAnnounce(`Deleted "${s.title}". ${left.length} section${left.length === 1 ? '' : 's'} left.`);
    if (cb.current.onChanged) cb.current.onChanged();
  }, [message]);

  const closeAdd = () => { setAdding(false); setTimeout(() => { const el = document.getElementById('wse-add-btn'); if (el) el.focus(); }, 0); };   // (the dialog does not give the focus back by itself: after an add the focus goes to the new section)
  const onAdded = (section) => {
    serverOrder.current = [...serverOrder.current, section.id];
    setSecs((x) => ({ ...x, list: [...x.list, section] }));
    setAdding(false);
    setFocusReq({ id: section.id, fresh: true });
    message.success(`Added "${section.title}" as number ${listRef.current.length + 1}`);
    if (cb.current.onChanged) cb.current.onChanged();
  };

  // focus follows what was just done: the moved section's button (or its other arrow at the top / bottom), or the title of a new section
  useEffect(() => {
    if (!focusReq) return;
    const { id, delta, fresh } = focusReq;
    if (fresh) {
      const card = document.getElementById(`wse-sec-${id}`); const title = document.getElementById(`wse-title-${id}`);
      if (card) card.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
      if (title) title.focus({ preventScroll: true });
    } else {
      let el = document.getElementById(`wse-${delta < 0 ? 'up' : 'down'}-${id}`);
      if (!el || el.disabled) el = document.getElementById(`wse-${delta < 0 ? 'down' : 'up'}-${id}`);
      if (el) el.focus({ preventScroll: false });
    }
    setFocusReq(null);
  }, [focusReq, secs.list]);

  // ------------------------------------------------------------------------------------------------ the snapshots
  const saveSnapshot = useCallback(async (replace) => {
    setSnapBusy(true);
    try {
      const r = await api.post(`${API}/snapshots`, replace ? { replace: true } : {});
      message.success(`Snapshot saved for ${fmtDay(r.data.week_date)}`);
      await loadSnaps(true);
    } catch (e) {
      const d = e && e.response && e.response.status === 409 && e.response.data;
      if (d && d.exists) {   // the server's date is the one that counts: it has a snapshot of today already
        const p = snapshotPrompt({ existing: d.snapshot, dirty: 0, canReplace: isAdmin });
        if (p.blocked) modal.info({ title: p.title, content: p.description });   // only an administrator can replace a saved report
        else modal.confirm({ title: p.title, content: p.description, okText: p.okText, onOk: () => saveSnapshot(true) });
        loadSnaps(true);
      } else message.error(`The snapshot was not saved: ${errMsg(e)}`);
    } finally { setSnapBusy(false); }
  }, [message, modal, loadSnaps, isAdmin]);

  const deleteSnapshot = async (row) => {
    setDeletingSnap(row.id);
    try {
      await api.delete(`${API}/snapshots/${row.id}`);
      message.success(`Deleted the saved report of ${fmtDay(row.week_date)}`);
      if (cb.current.onSnapshotDeleted) cb.current.onSnapshotDeleted(row.id);
      await loadSnaps(true);
    } catch (e) { message.error(`The saved report was not deleted: ${errMsg(e)}`); } finally { setDeletingSnap(null); }
  };

  const onScheduleSaved = (s) => { setSettings(s); setDrawer(false); loadSnaps(true); if (cb.current.onChanged) cb.current.onChanged(); };

  // ------------------------------------------------------------------------------------------------ the page
  if (!canWrite) return <Alert type="info" showIcon message="Read-only access" description="Only users who can edit can change the weekly status. The report itself is on the Weekly Status Report tab." />;

  const serverToday = snaps.today || todayYmd();   // the server's date: "Save snapshot now" is dated with it, which is not always the date of this computer
  const existingToday = snapshotOfDay(snaps.list, serverToday);
  const prompt = snapshotPrompt({ existing: existingToday, dirty: dirtyCount, canReplace: isAdmin, autoLater: autoLaterToday(snaps.next, serverToday, settings) });
  const last = snaps.list[0] || null;   // newest first
  const nextText = snaps.error && !snaps.next ? 'Next automatic snapshot: unknown, the schedule could not be read' : snaps.loading && !snaps.next ? 'Next automatic snapshot: reading the schedule' : nextSnapshotText(snaps.next, settings);
  const snapButton = (onClick) => <Button icon={<SaveOutlined />} loading={snapBusy} onClick={onClick}>Save snapshot now</Button>;
  const atLimit = secs.list.length >= LIMITS.sections;

  return (
    <div className="wse-root" style={{ '--ws-accent': token.colorPrimary }}>
      <div className="wse-sr" role="status" aria-live="polite">{announce}</div>

      <section className="card wse-glance" aria-labelledby="wse-glance-h">
        <div className="wse-glance-head">
          <h2 id="wse-glance-h" className="wse-h">This week at a glance</h2>
          <Button size="small" type="text" icon={<ReloadOutlined />} onClick={reloadAll} aria-label="Read the sections, the saved weeks and the schedule from the server again" title="Read again">Refresh</Button>
        </div>
        <ul className="wse-facts">
          <li><ClockCircleOutlined aria-hidden="true" /><span className={snaps.next && snaps.next.enabled ? undefined : 'wse-faint'}>{nextText}</span></li>
          <li>
            <CheckCircleOutlined aria-hidden="true" />
            <span>
              {last ? <>Last snapshot: {lastSnapshotText(last)}. <button type="button" className="wse-linkbtn" onClick={() => onViewSnapshot(last.id)}>View</button></> : <span className="wse-faint">{snaps.error ? 'The saved weeks could not be read' : snaps.loading ? 'Reading the saved weeks' : lastSnapshotText(null)}</span>}
            </span>
          </li>
          <li><EditOutlined aria-hidden="true" /><span className={dirtyCount ? 'wse-unsaved-text' : 'wse-faint'}>{unsavedText(dirtyCount)}</span></li>
        </ul>
        <div className="wse-glance-actions">
          {prompt && !prompt.blocked ? (
            <Confirm title={prompt.title} description={<div className="wse-pop">{prompt.description}</div>} okText={prompt.okText} placement="bottomLeft" onConfirm={() => saveSnapshot(!!existingToday)}>
              {snapButton()}
            </Confirm>
          ) : snapButton(() => (prompt ? modal.info({ title: prompt.title, content: prompt.description }) : saveSnapshot(false)))}
          <Button icon={<SettingOutlined />} onClick={() => setDrawer(true)}>Schedule</Button>
          <Button type="primary" icon={<SaveOutlined />} onClick={saveAll} loading={savingAll} disabled={!dirtyCount}>Save all changes{dirtyCount ? ` (${dirtyCount})` : ''}</Button>
        </div>
      </section>

      <div className="wse-list-head">
        <h2 className="wse-h">Sections{!secs.error && !secs.loading && <span className="wse-faint wse-count">{secs.list.length} of {LIMITS.sections}</span>}</h2>
        <Button id="wse-add-btn" icon={<PlusOutlined />} onClick={() => setAdding(true)} disabled={atLimit || secs.loading || !!secs.error} title={atLimit ? `A report can have at most ${LIMITS.sections} sections` : undefined}>Add section</Button>
      </div>

      {secs.error && <Alert className="wse-alert" type="error" showIcon message="The sections could not be loaded" description={secs.error} action={<Button size="small" onClick={() => loadSections(false)}>Retry</Button>} />}
      {secs.loading && !secs.list.length && <div className="card wse-loading" aria-busy="true"><Skeleton active paragraph={{ rows: 5 }} /></div>}
      {!secs.loading && !secs.error && !secs.list.length && (
        <div className="card wse-empty"><Empty description="The report has no sections yet."><Button type="primary" icon={<PlusOutlined />} onClick={() => setAdding(true)}>Add the first section</Button></Empty></div>
      )}
      {secs.list.length > 0 && (
        <ol className="wse-list" aria-label="Sections of the report, in order">
          {secs.list.map((s, i) => (
            <SectionCard key={s.id} s={s} index={i} total={secs.list.length} edit={edits[s.id]} conflict={conflicts[s.id]} saving={savingIds.has(s.id)} autoTypes={secs.autoTypes}
              onEdit={onEdit} onSave={saveOne} onDiscard={onDiscard} onMove={onMove} onDelete={onDelete} onKeepMine={onKeepMine} onReload={onReload} />
          ))}
        </ol>
      )}

      <section className="card wse-weeks-card" aria-labelledby="wse-weeks-h">
        <h2 id="wse-weeks-h" className="wse-h">Saved weeks</h2>
        <p className="wse-faint wse-weeks-note">Each saved week is a copy of the report as it was, kept for future reference. It never changes{isAdmin ? '' : ' and only an administrator can delete it'}.</p>
        <SavedWeeks snaps={snaps} isAdmin={isAdmin} deletingId={deletingSnap} onView={onViewSnapshot} onDelete={deleteSnapshot} onRetry={() => loadSnaps(false)} />
      </section>

      {dirtyCount > 0 && (
        <div className="wse-bar" role="region" aria-label="Unsaved changes">
          <span className="wse-bar-t"><span className="wse-dot" aria-hidden="true" />{unsavedText(dirtyCount)}</span>
          <span className="wse-bar-btns">
            <Confirm title="Discard all unsaved changes?" description="What you typed since the last save is lost." okText="Discard" okButtonProps={{ danger: true }} placement="topRight" onConfirm={discardAll}><Button disabled={savingAll}>Discard all</Button></Confirm>
            <Button type="primary" icon={<SaveOutlined />} onClick={saveAll} loading={savingAll}>Save all changes</Button>
          </span>
        </div>
      )}

      <ScheduleDrawer open={drawer} settings={settings} next={snaps.next} onClose={() => setDrawer(false)} onSaved={onScheduleSaved} />
      <AddSectionModal open={adding} autoTypes={secs.autoTypes} onClose={closeAdd} onAdded={onAdded} />
    </div>
  );
}
