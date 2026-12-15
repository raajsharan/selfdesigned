import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, App, Button, Empty, Skeleton, Tooltip } from 'antd';
import { DownloadOutlined, ReloadOutlined } from '@ant-design/icons';
import api, { errMsg } from '../../api/client';
import PivotTable from './PivotTable';
import { API, blobError, fileNameFrom, fmtInt, saveBlob } from './helpers';
import './pivot-table.css';
import './saved-cards.css';

/** One saved table of the Report page: runs the saved pivot live. A failure stays inside its own card. */
function SavedCard({ table }) {
  const { message } = App.useApp();
  const [state, setState] = useState({ loading: true, result: null, error: null });
  const [busy, setBusy] = useState(false);
  const [nonce, setNonce] = useState(0);
  const seq = useRef(0);

  useEffect(() => {
    const ctl = new AbortController(); const my = ++seq.current;
    setState((s) => ({ ...s, loading: true, error: null }));
    api.get(`${API}/tables/${table.id}/run`, { signal: ctl.signal })
      .then((r) => { if (my === seq.current) setState({ loading: false, result: r.data.result, error: null }); })
      .catch((e) => { if (ctl.signal.aborted || my !== seq.current || (e && e.code === 'ERR_CANCELED')) return; setState({ loading: false, result: null, error: errMsg(e) }); });
    return () => ctl.abort();
  }, [table.id, nonce]);

  const csv = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const r = await api.get(`${API}/tables/${table.id}/export`, { params: { format: 'csv' }, responseType: 'blob' });
      saveBlob(r.data, fileNameFrom(r.headers && r.headers['content-disposition'], 'weekly-pivot.csv'));
    } catch (e) { message.error(await blobError(e, errMsg)); } finally { setBusy(false); }
  };

  const { loading, result, error } = state;
  const cfg = table.config || {};
  const empty = result && (result.empty || !result.rows.length);
  return (
    <section className="card wp-card" aria-busy={loading} aria-label={table.name}>
      <div className="wp-card-head">
        <div className="wp-card-title">
          <b>{table.name}</b>
          {result && !empty ? <span className="wp-card-meta">{fmtInt(result.grandTotal)} record{result.grandTotal === 1 ? '' : 's'}{result.inventories.length ? ` in ${result.inventories.length} inventor${result.inventories.length === 1 ? 'y' : 'ies'}` : ''}</span> : null}
        </div>
        <div className="wp-card-actions">
          <Tooltip title="Run again"><Button size="small" icon={<ReloadOutlined />} aria-label={`Refresh ${table.name}`} onClick={() => setNonce((n) => n + 1)} disabled={loading} /></Tooltip>
          <Button size="small" icon={<DownloadOutlined />} onClick={csv} loading={busy} disabled={!result || empty}>CSV</Button>
        </div>
      </div>
      {error ? <Alert type="error" showIcon message="This table could not be shown" description={error} action={<Button size="small" onClick={() => setNonce((n) => n + 1)}>Try again</Button>} />
        : loading && !result ? <Skeleton active paragraph={{ rows: 3 }} title={false} />
          : empty ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={result && result.notes.length ? result.notes[0] : 'No records match this table.'} />
            : result ? (
              <>
                <div className={loading ? 'wp-dim' : undefined}><PivotTable result={result} mode={cfg.mode === 'percent' ? 'percent' : 'count'} percentage={cfg.percentage} label={`${table.name} (pivot table)`} /></div>
                {result.notes.map((n) => <div key={n} className="wp-note">{n}</div>)}
              </>
            ) : null}
    </section>
  );
}

/**
 * The cards of the Report tab: one per saved table that has "Show on Report page" ticked, below the report. Several cards load in parallel; a card that fails
 * shows its own error and nothing else changes. `version` changes when the Pivot Table tab saved, changed or deleted a table.
 */
export default function SavedPivotCards({ version = 0 }) {
  const [state, setState] = useState({ loading: true, tables: [], error: null });
  const [nonce, setNonce] = useState(0);

  const load = useCallback((signal) => api.get(`${API}/tables`, { signal })
    .then((r) => setState({ loading: false, tables: Array.isArray(r.data.tables) ? r.data.tables.filter((t) => t.showOnReport && !t.unavailable) : [], error: null }))
    .catch((e) => { if (signal.aborted || (e && e.code === 'ERR_CANCELED')) return; setState((s) => ({ ...s, loading: false, error: errMsg(e) })); }), []);
  useEffect(() => { const ctl = new AbortController(); load(ctl.signal); return () => ctl.abort(); }, [load, version, nonce]);

  if (state.error && !state.tables.length) {
    return <Alert className="wp-gap" type="warning" showIcon message="The saved pivot tables could not be loaded" description={state.error} action={<Button size="small" onClick={() => setNonce((n) => n + 1)}>Try again</Button>} />;
  }
  if (!state.tables.length) return null;
  return (
    <div className="wp-cards">
      {/* the key carries the time of the last change: a table that was changed runs again, an untouched one keeps what it shows */}
      {state.tables.map((t) => <SavedCard key={`${t.id}:${t.updatedAt}`} table={t} />)}
    </div>
  );
}
