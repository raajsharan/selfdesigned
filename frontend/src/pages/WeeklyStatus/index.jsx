import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Empty, Popover, Select, Skeleton, Spin, theme } from 'antd';
import { InfoCircleOutlined, PrinterOutlined, ReloadOutlined } from '@ant-design/icons';
import api, { errMsg } from '../../api/client';
import { useAuth } from '../../context/AuthContext';
import AutoFigures from './AutoSections';
import Markup from './Markup';
import {
  API, barWidth, eyebrowText, fmtBannerDate, fmtDateTime, kpiLine, nextSnapshotText, pctText, printTitle, reportParams, savedNote, sectionsLabel, shownSelection, snapValue, snapshotOptions, toggleSlug,
} from './helpers';
import './status.css';

const DEBOUNCE = 350;   // ms to wait after the last change of the source check boxes before the figures are asked for again

// ------------------------------------------------------------------------------------------------ banner
function Kpi({ k }) {
  const has = k.percent !== null && k.percent !== undefined;
  return (
    <div className="ws-kpi" role="group" aria-label={`${k.label}: ${has ? `${pctText(k.percent)}%` : 'no figure'}, ${kpiLine(k)}`}>
      <div className="ws-kpi-v"><span>{pctText(k.percent)}</span>{has && <small>%</small>}</div>
      <div className="ws-kpi-l">{k.label}</div>
      <div className="ws-kpi-r">{kpiLine(k)}</div>
      <div className="ws-kpi-bar" aria-hidden="true"><i style={{ width: `${barWidth(k.percent)}%` }} /></div>
    </div>
  );
}

function Banner({ d }) {
  const kpis = Array.isArray(d.kpis) ? d.kpis : [];
  return (
    <section className="ws-banner" aria-label="Report summary">
      <div className="ws-banner-top">
        <div className="ws-banner-id">
          {d.team_label ? <div className="ws-eyebrow">{eyebrowText(d.team_label)}</div> : null}
          <h2 className="ws-title">{d.title}</h2>
        </div>
        <div className="ws-banner-meta"><div className="ws-date">{fmtBannerDate(d.report_date)}</div><div>{sectionsLabel(d.sections.length)}</div></div>
      </div>
      {kpis.length > 0 && <div className="ws-kpis">{kpis.map((k) => <Kpi key={k.key} k={k} />)}</div>}
    </section>
  );
}

// ------------------------------------------------------------------------------------------------ the table of sections
/** "How is this calculated?" of an automatic section: what each figure counts, as the server describes it. */
function Definitions({ title, items }) {
  const content = <div className="ws-defs"><ul>{items.map((t, i) => <li key={i}>{t}</li>)}</ul></div>;
  return (
    <Popover trigger="click" placement="bottomLeft" title="How is this calculated?" content={content} overlayStyle={{ maxWidth: 'min(560px, calc(100vw - 32px))' }}>
      <button type="button" className="ws-info" aria-label={`How is "${title}" calculated?`}><InfoCircleOutlined aria-hidden="true" /> How is this calculated?</button>
    </Popover>
  );
}

function SectionRow({ s, filter }) {
  const auto = s.kind === 'auto';
  const defs = auto && s.data && Array.isArray(s.data.definitions) ? s.data.definitions : [];
  return (
    <tr className="ws-row">
      <td className="ws-no" data-label="Sl. No">{s.number}</td>
      <th scope="row" className="ws-sec">
        <div className="ws-sec-t">{s.title}</div>
        <div className="ws-sec-m"><span className={`ws-tag ${auto ? 'ws-tag-auto' : 'ws-tag-manual'}`}>{auto ? 'Auto' : 'Manual'}</span></div>
        {defs.length > 0 && <div className="ws-sec-i"><Definitions title={s.title} items={defs} /></div>}
      </th>
      <td className="ws-content">
        {auto ? <><AutoFigures section={s} filter={filter} /><Markup text={s.content} className="ws-notes" /></> : <Markup text={s.content} empty="No content yet." />}
      </td>
    </tr>
  );
}

function SectionTable({ d, filter, dim }) {
  return (
    <div className={`ws-table-card${dim ? ' ws-dim' : ''}`} aria-busy={dim ? 'true' : undefined}>
      <table className="ws-main">
        <thead><tr><th scope="col" className="ws-no">Sl. No</th><th scope="col">Section</th><th scope="col">Content</th></tr></thead>
        <tbody>{d.sections.map((s) => <SectionRow key={s.key} s={s} filter={filter} />)}</tbody>
      </table>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ the viewer
/**
 * Weekly Report > Weekly Status Report. The banner with four figures, the saved weeks in a drop-down, and the table of sections (the figures of the automatic sections are computed
 * by the server for this reader). `snapshotId` (null / undefined = "Current (live)", otherwise the id of a saved week) and `onSnapshotChange(id | null)` let the tab host keep the
 * chosen week while another tab is open; `selectedSlugs` and `onSelectedChange(slugs)` do the same for the chosen inventories (the "Assets:" check boxes), so the choice also survives
 * the viewer being drawn again from scratch. Without them the viewer keeps the choices itself.
 */
export default function WeeklyStatusReport({ snapshotId, onSnapshotChange, selectedSlugs, onSelectedChange }) {
  const { token } = theme.useToken();
  const { canWrite } = useAuth();
  const [ownSnap, setOwnSnap] = useState(null);
  const snap = snapValue(snapshotId !== undefined ? snapshotId : ownSnap);
  const [ownSel, setOwnSel] = useState([]);       // the chosen inventories ("Assets:" check boxes), one choice for the whole report; none = all
  const selected = selectedSlugs !== undefined ? selectedSlugs : ownSel;
  const selRef = useRef(selected); selRef.current = selected;
  const setSelected = useCallback((v) => { const next = typeof v === 'function' ? v(selRef.current) : v; selRef.current = next; setOwnSel(next); if (onSelectedChange) onSelectedChange(next); }, [onSelectedChange]);
  const [rep, setRep] = useState({ data: null, key: null, loading: true, error: null, gone: false });
  const [snaps, setSnaps] = useState({ list: [], next: null, loading: true, error: null });
  const [nonce, setNonce] = useState(0);
  const selKey = selected.join(',');
  const seq = useRef(0); const lastSel = useRef(selKey); const rootRef = useRef(null);   // (a choice that is already there when the tab opens is asked for at once, no pause)

  // ---- the saved weeks (for the drop-down and the "next automatic snapshot" line); read again whenever the drop-down is opened
  const loadSnaps = useCallback((quiet) => {
    if (!quiet) setSnaps((s) => ({ ...s, loading: true, error: null }));
    return api.get(`${API}/snapshots`)
      .then((r) => setSnaps({ list: Array.isArray(r.data.snapshots) ? r.data.snapshots : [], next: r.data.next || null, loading: false, error: null }))
      .catch((e) => setSnaps((s) => ({ ...s, loading: false, error: quiet ? s.error : errMsg(e) })));
  }, []);
  useEffect(() => { loadSnaps(false); }, [loadSnaps]);

  // ---- the report: asked for again when the week or the chosen inventories change (after a short pause for the latter); an older request is cancelled, a late answer ignored
  useEffect(() => {
    const my = ++seq.current; const ctl = new AbortController();
    const wait = lastSel.current !== selKey ? DEBOUNCE : 0; lastSel.current = selKey;
    setRep((r) => ({ ...r, loading: true, error: null, gone: false }));
    const t = setTimeout(async () => {
      try {
        const r = await api.get(API, { params: reportParams(snap, selKey ? selKey.split(',') : []), signal: ctl.signal });
        if (my !== seq.current) return;
        if (!r.data || !Array.isArray(r.data.sections)) throw new Error('The server sent a report in a form this page does not understand');
        setRep({ data: r.data, key: snap, loading: false, error: null, gone: false });
      } catch (e) {
        if (ctl.signal.aborted || my !== seq.current || (e && e.code === 'ERR_CANCELED')) return;
        setRep((r) => ({ ...r, loading: false, error: errMsg(e), gone: !!(e && e.response && e.response.status === 404) }));
      }
    }, wait);
    return () => { clearTimeout(t); ctl.abort(); };
  }, [snap, selKey, nonce]);

  const data = rep.data && rep.key === snap ? rep.data : null;   // the report of another week is never shown under the name of this one
  const options = useMemo(() => {
    const o = snapshotOptions(snaps.list);
    return snap !== 'live' && !o.some((x) => x.value === snap) ? [...o, { value: snap, label: `Saved report ${snap}` }] : o;
  }, [snaps.list, snap]);
  const pages = data && Array.isArray(data.pages) ? data.pages : [];
  const chosen = useMemo(() => shownSelection(selected, pages), [selected, pages]);
  const filter = useMemo(() => ({
    pages, selected: chosen,
    onToggle: (slug, on) => setSelected((s) => toggleSlug(s, slug, on, pages)),
    onClear: () => setSelected([]),
  }), [pages, chosen, setSelected]);

  const pickWeek = (v) => { const id = v === 'live' ? null : Number(v); setOwnSnap(id); if (onSnapshotChange) onSnapshotChange(id); };
  const reload = () => { setNonce((n) => n + 1); loadSnaps(true); };

  // ---- "Save as PDF" proposes a sensible file name while the print dialog is open
  const dateRef = useRef(null); dateRef.current = data ? data.report_date : null;
  useEffect(() => {
    let before = null;
    const onBefore = () => { if (!rootRef.current || !rootRef.current.getClientRects().length) return; before = document.title; document.title = printTitle(dateRef.current); };
    const onAfter = () => { if (before !== null) { document.title = before; before = null; } };
    window.addEventListener('beforeprint', onBefore); window.addEventListener('afterprint', onAfter);
    return () => { window.removeEventListener('beforeprint', onBefore); window.removeEventListener('afterprint', onAfter); onAfter(); };
  }, []);

  const busy = rep.loading && !!data;
  const note = !data ? [] : data.mode === 'snapshot' ? [{ t: savedNote(data.snapshot) }] : [{ t: `Live figures, generated ${fmtDateTime(data.generated_at)}.` }, { t: `${nextSnapshotText(snaps.next, null)}.`, noprint: true }];

  return (
    <div className="ws-root" ref={rootRef} style={{ '--ws-accent': token.colorPrimary }}>
      <div className="ws-toolbar">
        <div className="ws-note">{note.map((n) => <div key={n.t} className={n.noprint ? 'ws-noprint' : undefined}>{n.t}</div>)}{data && data.mode === 'snapshot' && <> <button type="button" className="ws-linkbtn ws-noprint" onClick={() => pickWeek('live')}>Show the current report</button></>}</div>
        <div className="ws-tools">
          <span className="ws-sr" role="status">{busy ? 'Updating the figures' : ''}</span>
          {busy && <Spin size="small" className="ws-spin" />}
          <Select className="ws-select" value={snap} options={options} onChange={pickWeek} aria-label="Report to show: the current report or a saved week" popupMatchSelectWidth={false}
            onDropdownVisibleChange={(open) => { if (open) loadSnaps(true); }} loading={snaps.loading} />
          <Button icon={<ReloadOutlined />} onClick={reload} aria-label="Refresh the report" title="Refresh" disabled={rep.loading} />
          <Button icon={<PrinterOutlined />} onClick={() => window.print()} disabled={!data || rep.loading}>Print / Save as PDF</Button>
        </div>
      </div>
      {snaps.error && <Alert className="ws-alert" type="warning" showIcon message="The list of saved weeks could not be loaded" description={snaps.error} action={<Button size="small" onClick={() => loadSnaps(false)}>Retry</Button>} />}
      {rep.error && (
        <Alert className="ws-alert" type="error" showIcon message={rep.gone && snap !== 'live' ? 'This saved report no longer exists' : 'The report could not be loaded'} description={rep.error}
          action={rep.gone && snap !== 'live' ? <Button size="small" type="primary" onClick={() => pickWeek('live')}>Show the current report</Button> : <Button size="small" onClick={reload}>Retry</Button>} />
      )}
      {!data && !rep.error && <div className="ws-loading" aria-busy="true"><Skeleton active title={{ width: '40%' }} paragraph={{ rows: 2 }} /><Skeleton active paragraph={{ rows: 8 }} /></div>}
      {data && (
        <>
          <Banner d={data} />
          {data.sections.length
            ? <SectionTable d={data} filter={filter} dim={busy} />
            : <div className="ws-table-card ws-empty-card"><Empty description={canWrite ? 'This report has no sections yet. Add them in the Update Weekly Status tab.' : 'This report has no sections yet.'} /></div>}
        </>
      )}
    </div>
  );
}
