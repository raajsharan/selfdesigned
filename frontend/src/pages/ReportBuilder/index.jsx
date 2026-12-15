import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, App, Button, Skeleton, theme } from 'antd';
import { BarChartOutlined } from '@ant-design/icons';
import api, { errMsg } from '../../api/client';
import BuilderCard from './BuilderCard';
import OptionsPanel from './OptionsPanel';
import ResultCard from './ResultCard';
import { blobError, buildRequest, fileNameFrom, initialConfig, isDate, normalizeCatalog, reconcile, saveBlob } from './helpers';

const DEBOUNCE = 400;   // ms to wait after the last change before the report runs by itself

/**
 * Report Builder: pick one or more data sources (every inventory / discovery page the user can open: the server lists them, so a page added
 * later shows up here by itself), pick a visualisation, set its options and filters; the report runs as you go, and can be exported.
 */
export default function ReportBuilder() {
  const { message } = App.useApp();
  const { token } = theme.useToken();
  const [available, setAvailable] = useState([]); const [availLoading, setAvailLoading] = useState(true); const [availErr, setAvailErr] = useState(null); const [availTry, setAvailTry] = useState(0);
  const [cfg, setCfg] = useState(initialConfig);
  const [catalog, setCatalog] = useState(null); const [catErr, setCatErr] = useState(null); const [catLoading, setCatLoading] = useState(false); const [descTry, setDescTry] = useState(0);
  const [result, setResult] = useState(null); const [runErr, setRunErr] = useState(null); const [running, setRunning] = useState(false);
  const [nonce, setNonce] = useState(0); const [exporting, setExporting] = useState(null); const [showData, setShowData] = useState(false);
  const fastAt = useRef(0); const descSeq = useRef(0); const runSeq = useRef(0); const bodyRef = useRef(null);
  const srcKey = cfg.sources.join('|');

  // The list of data sources the user may use (nothing selected yet).
  useEffect(() => {
    let live = true; setAvailLoading(true); setAvailErr(null);
    api.post('/report-builder/describe', { sources: [] })
      .then((r) => { if (live) setAvailable(Array.isArray(r.data.available) ? r.data.available : []); })
      .catch((e) => { if (live) setAvailErr(errMsg(e)); })
      .finally(() => { if (live) setAvailLoading(false); });
    return () => { live = false; };
  }, [availTry]);

  // The fields of the selected sources; options that no longer exist are dropped, the others kept.
  useEffect(() => {
    if (!cfg.sources.length) { descSeq.current += 1; setCatalog(null); setCatErr(null); setCatLoading(false); return undefined; }
    const my = ++descSeq.current; setCatLoading(true); setCatErr(null);
    api.post('/report-builder/describe', { sources: cfg.sources })
      .then((r) => { if (my !== descSeq.current) return; const cat = normalizeCatalog(r.data, srcKey); setCatalog(cat); setCfg((c) => reconcile(c, cat)); })
      .catch((e) => { if (my === descSeq.current) { setCatalog(null); setResult(null); setRunErr(null); setCatErr(errMsg(e)); } })
      .finally(() => { if (my === descSeq.current) setCatLoading(false); });
    return undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [srcKey, descTry]);

  const ready = !!catalog && catalog.key === srcKey;
  const req = useMemo(() => (ready ? buildRequest(cfg, catalog) : null), [ready, cfg, catalog]);
  const body = req && req.body ? req.body : null;
  const bodyKey = body ? JSON.stringify(body) : null;
  bodyRef.current = body;

  // Run the report when the request changes (after a short pause, so typing does not send a request per key), ignoring answers that arrive late.
  useEffect(() => {
    if (!bodyKey) { runSeq.current += 1; setRunning(false); setRunErr(null); setResult(null); return undefined; }   // nothing to run: an old error or result would be about options that are gone
    const wait = Date.now() - fastAt.current < 400 ? 0 : DEBOUNCE;
    const ctl = new AbortController(); const my = ++runSeq.current; setRunning(true);
    const t = setTimeout(async () => {
      try {
        const sent = bodyRef.current;
        const r = await api.post('/report-builder/run', sent, { signal: ctl.signal });
        if (my !== runSeq.current) return;
        const d = r.data;   // the pivot table does not say how it grouped its dates: keep the bucket that was asked for with the answer
        setResult(d && d.viz === 'pivot' && sent.pivot ? { ...d, bucket: d.bucket || sent.pivot.bucket || 'month' } : d); setRunErr(null);
      } catch (e) {
        if (ctl.signal.aborted || my !== runSeq.current || (e && e.code === 'ERR_CANCELED')) return;
        setResult(null); setRunErr(errMsg(e));
      } finally { if (my === runSeq.current) setRunning(false); }
    }, wait);
    return () => { clearTimeout(t); ctl.abort(); };
  }, [bodyKey, nonce]);

  // Nothing selected: nothing to show.
  useEffect(() => { if (!cfg.sources.length) { setResult(null); setRunErr(null); } }, [cfg.sources.length]);

  // A page that no longer exists (the table shrank, or the filters now match less): go back to the last page there is.
  useEffect(() => {
    if (result && result.viz === 'table' && result.rows.length === 0 && result.total > 0 && cfg.table.page > 1) {
      const last = Math.max(1, Math.ceil(result.total / cfg.table.pageSize));
      setCfg((c) => ({ ...c, table: { ...c.table, page: Math.min(c.table.page, last) } }));
    }
  }, [result, cfg.table.page, cfg.table.pageSize]);

  const fast = () => { fastAt.current = Date.now(); };
  /** Replace the options with fn(options); the table goes back to page 1. */
  const change = useCallback((fn) => setCfg((c) => { const n = fn(c); return n === c ? c : { ...n, table: { ...n.table, page: 1 } }; }), []);

  const onSources = (sources) => change((c) => ({ ...c, sources }));
  const onViz = (viz) => {
    fast();
    change((c) => {
      let n = { ...c, viz };
      if (viz === 'line' && catalog) {   // a line chart wants a date on its X axis
        const cur = catalog.map[n.chart.groupBy]; const d = catalog.fields.find((f) => isDate(f.type));
        if (d && !(cur && isDate(cur.type))) n = { ...n, chart: { ...n.chart, groupBy: d.key } };
      }
      return catalog ? reconcile(n, catalog) : n;
    });
  };
  const onScope = (scope) => { fast(); change((c) => ({ ...c, scope })); };
  const onPage = (page, pageSize) => { fast(); setCfg((c) => ({ ...c, table: { ...c.table, page, pageSize } })); };
  const onSort = (sort) => { fast(); change((c) => ({ ...c, table: { ...c.table, sort } })); };
  const refresh = () => { fast(); setNonce((n) => n + 1); };

  const doExport = async (format) => {
    if (!body || exporting) return;
    setExporting(format);
    try {
      const r = await api.post('/report-builder/export', { ...body, format }, { responseType: 'blob' });
      const name = fileNameFrom(r.headers && r.headers['content-disposition'], `report.${format === 'xlsx' ? 'xlsx' : 'csv'}`);
      saveBlob(r.data, name);
      message.success(`Exported ${name}`);
      if (r.headers && r.headers['x-report-truncated']) message.warning('The export was cut short because it reached the size limit. Add a filter to get the rest.');
    } catch (e) { message.error(await blobError(e, errMsg)); } finally { setExporting(null); }
  };

  const loading = running || catLoading;
  const hint = !cfg.sources.length || catLoading || catErr || runErr ? null : req && req.hint ? req.hint : null;

  return (
    <div className="page rb-page" style={{ '--rb-accent': token.colorPrimary }}>
      <div className="page-head">
        <div className="rb-title">
          <BarChartOutlined className="rb-title-ico" aria-hidden="true" />
          <div><h1>Report Builder</h1><div className="sub">Customize, visualize and export reports from any inventory or discovery page you can open.</div></div>
        </div>
      </div>
      <BuilderCard available={available} loading={availLoading} error={availErr} onRetry={() => setAvailTry((n) => n + 1)}
        sources={cfg.sources} onSources={onSources} viz={cfg.viz} onViz={onViz} />
      {!cfg.sources.length ? (
        <section className="rb-card rb-start" aria-live="polite">
          <BarChartOutlined className="rb-start-ico" aria-hidden="true" />
          <h2>Pick a data source to start</h2>
          <p>{availLoading || !available.length ? 'Choose where the report gets its rows, then how to show them.'
            : `Choose where the report gets its rows (for example ${available.slice(0, 3).map((s) => s.label).join(', ')}), then how to show them. You can combine several sources.`}</p>
        </section>
      ) : (
        <>
          {catErr ? <Alert className="rb-gap" type="error" showIcon message="The fields of these data sources could not be loaded" description={catErr} action={<Button size="small" onClick={() => setDescTry((n) => n + 1)}>Try again</Button>} /> : null}
          {catalog ? (
            <>
              <OptionsPanel cfg={cfg} cat={catalog} change={change} onScope={onScope} />
              <ResultCard cfg={cfg} cat={catalog} result={result} loading={loading} error={runErr} hint={hint} onRefresh={refresh} onExport={doExport} exporting={exporting}
                onPage={onPage} onSort={onSort} onClearFilters={() => change((c) => ({ ...c, filters: [] }))} showData={showData} onShowData={setShowData} />
            </>
          ) : (!catErr ? <section className="rb-card" aria-busy="true"><Skeleton active paragraph={{ rows: 5 }} /></section> : null)}
        </>
      )}
    </div>
  );
}
