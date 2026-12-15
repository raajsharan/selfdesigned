import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, App, Button, Empty, Skeleton, Spin, theme } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import api, { errMsg } from '../../api/client';
import { useAuth } from '../../context/AuthContext';
import PivotPanel from './PivotPanel';
import PivotTable from './PivotTable';
import { API, blobError, emptyConfig, fileNameFrom, fmtInt, fromConfig, runBody, saveBlob, toConfig } from './helpers';

const DEBOUNCE = 350;   // ms to wait after the last change before the table is asked for

/** Drops what the chosen inventories do not have (a field that is gone) from the settings; returns the same object when nothing had to go. */
function reconcile(cfg, fields) {
  const keys = new Set(fields.map((f) => f.key)); const filterable = new Set(fields.filter((f) => f.filterable).map((f) => f.key));
  const rows = cfg.rows && keys.has(cfg.rows) ? cfg.rows : null;
  const columns = cfg.columns && keys.has(cfg.columns) && cfg.columns !== rows ? cfg.columns : null;
  const filters = cfg.filters.filter((f) => filterable.has(f.field));
  if (rows === cfg.rows && columns === cfg.columns && filters.length === cfg.filters.length) return cfg;
  return { ...cfg, rows, columns, filters, percentage: columns === cfg.columns ? cfg.percentage : { numerators: [], denominators: [] } };
}

/**
 * Weekly Report > Pivot Table. Pick Rows (and Columns), the inventories and any number of filters, and the table builds itself as you go.
 * The tab keeps its state while the user looks at another tab (the page keeps it mounted). `onTablesChanged` tells the page a saved table was saved, changed or deleted.
 */
export default function PivotTab({ onTablesChanged }) {
  const { message, modal } = App.useApp();
  const { token } = theme.useToken();
  const { canWrite } = useAuth();
  const [cfg, setCfg] = useState(emptyConfig);
  const [invs, setInvs] = useState({ list: [], loading: true, error: null }); const [invTry, setInvTry] = useState(0);
  const [flds, setFlds] = useState({ key: null, list: [], loading: false, error: null }); const [fldTry, setFldTry] = useState(0);
  const [result, setResult] = useState(null); const [runErr, setRunErr] = useState(null); const [running, setRunning] = useState(false); const [nonce, setNonce] = useState(0);
  const [tables, setTables] = useState({ list: [], loading: true, error: null });
  const [name, setName] = useState(''); const [showOnReport, setShowOnReport] = useState(false); const [currentId, setCurrentId] = useState(null);
  const [saving, setSaving] = useState(false); const [exporting, setExporting] = useState(null);
  const runSeq = useRef(0); const cfgRef = useRef(cfg); cfgRef.current = cfg;
  const savingRef = useRef(false); const exportingRef = useRef(false);
  const invKey = cfg.inventories.join('|');

  // ---- the inventories: read from the server every time the tab opens and whenever the list is opened, so a page created later is there
  const loadInventories = useCallback((quiet) => {
    if (!quiet) setInvs((s) => ({ ...s, loading: true, error: null }));
    return api.get(`${API}/inventories`)
      .then((r) => { const list = Array.isArray(r.data.inventories) ? r.data.inventories : []; setInvs({ list, loading: false, error: null }); })
      .catch((e) => setInvs((s) => ({ ...s, loading: false, error: quiet ? s.error : errMsg(e) })));
  }, []);
  useEffect(() => { loadInventories(false); }, [loadInventories, invTry]);
  // an inventory that was picked and is gone (or can no longer be opened) leaves the choice
  useEffect(() => {
    if (invs.loading || invs.error) return;
    const have = new Set(invs.list.map((i) => i.key));
    setCfg((c) => (c.inventories.every((k) => have.has(k)) ? c : { ...c, inventories: c.inventories.filter((k) => have.has(k)) }));
  }, [invs]);

  // ---- the saved tables
  const loadTables = useCallback(() => api.get(`${API}/tables`)
    .then((r) => { const list = Array.isArray(r.data.tables) ? r.data.tables : []; setTables({ list, loading: false, error: null }); return list; })
    .catch((e) => { setTables((s) => ({ ...s, loading: false, error: errMsg(e) })); return null; }), []);
  useEffect(() => { loadTables(); }, [loadTables]);

  // ---- the fields of the chosen inventories (options that no longer exist are dropped, the others kept)
  useEffect(() => {
    if (invs.loading || invs.error) return undefined;
    if (!invs.list.length) { setFlds({ key: invKey, list: [], loading: false, error: null }); return undefined; }
    const ctl = new AbortController();
    setFlds((f) => ({ ...f, loading: true, error: null }));
    api.post(`${API}/fields`, { inventories: cfgRef.current.inventories }, { signal: ctl.signal })
      .then((r) => {
        const list = Array.isArray(r.data.fields) ? r.data.fields : [];
        setFlds({ key: invKey, list, loading: false, error: null });
        const next = reconcile(cfgRef.current, list);
        if (next !== cfgRef.current) { setCfg(next); message.info('Some choices were removed because the selected inventories do not have those fields.'); }
      })
      .catch((e) => { if (ctl.signal.aborted || (e && e.code === 'ERR_CANCELED')) return; setFlds({ key: invKey, list: [], loading: false, error: errMsg(e) }); });
    return () => ctl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [invKey, invs.loading, invs.error, invs.list.length, fldTry]);

  const ready = flds.key === invKey && !flds.error && !flds.loading;
  const fieldMap = useMemo(() => new Map(flds.list.map((f) => [f.key, f])), [flds.list]);
  const body = useMemo(() => (ready && cfg.rows && fieldMap.has(cfg.rows) ? runBody(cfg, fieldMap) : null), [ready, cfg, fieldMap]);
  const bodyKey = body ? JSON.stringify(body) : null;
  const bodyRef = useRef(body); bodyRef.current = body;

  // ---- run the pivot when the settings that change the data change (after a short pause), cancelling the older request and ignoring answers that arrive late
  useEffect(() => {
    if (!bodyKey) { runSeq.current += 1; setRunning(false); setRunErr(null); setResult(null); return undefined; }
    const ctl = new AbortController(); const my = ++runSeq.current; setRunning(true);
    const t = setTimeout(async () => {
      try {
        const r = await api.post(`${API}/run`, bodyRef.current, { signal: ctl.signal });
        if (my !== runSeq.current) return;
        setResult(r.data); setRunErr(null);
      } catch (e) {
        if (ctl.signal.aborted || my !== runSeq.current || (e && e.code === 'ERR_CANCELED')) return;
        setResult(null); setRunErr(errMsg(e));
      } finally { if (my === runSeq.current) setRunning(false); }
    }, DEBOUNCE);
    return () => { clearTimeout(t); ctl.abort(); };
  }, [bodyKey, nonce]);

  // ---- saved tables: load, save, delete
  const onLoad = (id) => {
    const t = tables.list.find((x) => x.id === id);
    if (!t) return;
    if (t.unavailable) { message.warning('You cannot open any of the inventories of this table.'); return; }
    setCfg(fromConfig(t.config)); setName(t.name); setShowOnReport(!!t.showOnReport); setCurrentId(t.id);
    if (t.skippedInventories) message.info(`${t.skippedInventories} inventor${t.skippedInventories === 1 ? 'y' : 'ies'} of this table you cannot open ${t.skippedInventories === 1 ? 'was' : 'were'} left out.`);
  };
  const onReset = () => {
    setCfg(emptyConfig()); setName(''); setShowOnReport(false); setCurrentId(null);
    runSeq.current += 1; setResult(null); setRunErr(null); setRunning(false);
  };

  const doSave = async (existing) => {
    if (savingRef.current) return;
    savingRef.current = true; setSaving(true);
    try {
      const payload = { name: name.trim(), showOnReport, config: toConfig(cfg) };
      const r = existing ? await api.put(`${API}/tables/${existing.id}`, payload) : await api.post(`${API}/tables`, payload);
      setCurrentId(r.data.id); setName(r.data.name);
      await loadTables(); onTablesChanged && onTablesChanged();
      message.success(existing ? `Saved table "${r.data.name}" updated` : `Saved table "${r.data.name}"`);
    } catch (e) { message.error(errMsg(e)); } finally { savingRef.current = false; setSaving(false); }
  };
  const onSave = () => {
    const n = name.trim();
    if (!n || !cfg.rows || savingRef.current) return;
    const same = tables.list.find((t) => t.name.toLowerCase() === n.toLowerCase());
    if (!same) { doSave(null); return; }
    if (!same.canEdit) { message.error(`A table named "${same.name}" already exists${same.createdBy ? ` (saved by ${same.createdBy})` : ''}. Only its creator or an administrator can replace it: choose another name.`); return; }
    if (same.id === currentId) { doSave(same); return; }   // the table that is open: save over it
    modal.confirm({ title: `Replace the saved table "${same.name}"?`, content: 'A table with this name already exists. Saving replaces its settings for everybody.', okText: 'Replace', okButtonProps: { danger: true }, onOk: () => doSave(same) });
  };
  const onDelete = async (t) => {
    try {
      await api.delete(`${API}/tables/${t.id}`);
      if (t.id === currentId) setCurrentId(null);
      await loadTables(); onTablesChanged && onTablesChanged();
      message.success(`Deleted "${t.name}"`);
    } catch (e) { message.error(errMsg(e)); }
  };

  // ---- files
  const onExport = async (format) => {
    if (exportingRef.current || !body) return;
    exportingRef.current = true; setExporting(format);
    try {
      const r = await api.post(`${API}/export`, { ...toConfig(cfg), format }, { responseType: 'blob' });
      const file = fileNameFrom(r.headers && r.headers['content-disposition'], `weekly-pivot.${format}`);
      saveBlob(r.data, file); message.success(`Exported ${file}`);
    } catch (e) { message.error(await blobError(e, errMsg)); } finally { exportingRef.current = false; setExporting(null); }
  };

  // ---- the area under the panel
  const noInventory = !invs.loading && !invs.error && !invs.list.length;
  const noRows = result && (result.empty || !result.rows.length);
  let content;
  if (invs.error) content = <Alert type="error" showIcon message="The inventories could not be loaded" description={invs.error} action={<Button size="small" onClick={() => setInvTry((n) => n + 1)}>Try again</Button>} />;
  else if (invs.loading && !invs.list.length) content = <Skeleton active paragraph={{ rows: 4 }} />;
  else if (noInventory) content = <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="There is no inventory page you can open, so there is nothing to build a table from." />;
  else if (flds.error) content = <Alert type="error" showIcon message="The fields of these inventories could not be loaded" description={flds.error} action={<Button size="small" onClick={() => setFldTry((n) => n + 1)}>Try again</Button>} />;
  else if (!cfg.rows) content = <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={<span><b>Choose a field for Rows</b> to build the table.<br />Add Columns, filters or a percentage as you like: the table follows every change.</span>} />;
  else if (runErr) content = <Alert type="error" showIcon message="The table could not be built" description={runErr} action={<Button size="small" onClick={() => setNonce((n) => n + 1)}>Try again</Button>} />;
  else if (!result) content = <div className="wp-state" style={{ textAlign: 'center' }}><Spin /></div>;
  else if (noRows) {
    content = (
      <>
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={cfg.filters.some((f) => f.values.length) ? 'No records match these filters.' : 'There are no records to count.'}>
          {cfg.filters.length ? <Button onClick={() => setCfg((c) => ({ ...c, filters: [] }))}>Clear the filters</Button> : null}
        </Empty>
        {result.notes.map((n) => <div key={n} className="wp-note">{n}</div>)}
      </>
    );
  } else {
    const names = result.inventories.map((i) => i.label);
    content = (
      <>
        <div className="wp-bar">
          <span><b>{fmtInt(result.grandTotal)}</b> record{result.grandTotal === 1 ? '' : 's'}{result.includeDecommissioned ? ', decommissioned included' : ''}</span>
          <span className="wp-muted">{names.length <= 3 ? names.join(', ') : `${names.length} inventories`} {running ? <Spin size="small" /> : <Button type="text" size="small" icon={<ReloadOutlined />} aria-label="Run again" title="Run again" onClick={() => setNonce((n) => n + 1)} />}</span>
        </div>
        <div className={running ? 'wp-dim' : undefined} aria-busy={running}><PivotTable result={result} mode={cfg.mode} percentage={cfg.percentage} /></div>
        {result.notes.map((n) => <div key={n} className="wp-note">{n}</div>)}
      </>
    );
  }

  return (
    <div className="wp-page" style={{ '--wp-accent': token.colorPrimary }}>
      <PivotPanel
        cfg={cfg} set={setCfg} fields={flds.list} fieldMap={fieldMap} inventories={invs.list} invLoading={invs.loading} onInventoriesOpen={() => loadInventories(true)}
        tables={tables.list} tablesLoading={tables.loading} canWrite={!!canWrite} name={name} onName={setName} showOnReport={showOnReport} onShowOnReport={setShowOnReport}
        currentId={currentId} onLoad={onLoad} onUnlink={() => setCurrentId(null)} onSave={onSave} saving={saving} onDelete={onDelete} onReset={onReset}
        onExport={onExport} exporting={exporting} canExport={!!result && !noRows && !running} result={result} disabled={noInventory || !!invs.error}
      />
      {tables.error ? <Alert className="wp-gap" type="warning" showIcon message="The saved tables could not be loaded" description={tables.error} action={<Button size="small" onClick={() => { setTables((s) => ({ ...s, loading: true })); loadTables(); }}>Try again</Button>} /> : null}
      <section className="card wp-result" aria-live="polite" aria-busy={running}>{content}</section>
    </div>
  );
}
