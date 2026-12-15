import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, App, Button, Empty, Input, Select, Skeleton, Table, Tooltip } from 'antd';
import { ArrowRightOutlined, SearchOutlined, SwapOutlined } from '@ant-design/icons';
import api, { errMsg } from '../../api/client';
import { useAuth } from '../../context/AuthContext';
import TransferModal from './AssetTransfer/TransferModal';
import './AssetTransfer/assetTransfer.css';

const MAX = 1000;                       // the most records one transfer moves (the server refuses more)
const SIZES = [25, 50, 100];
const PAIR_KEY = 'inv_asset_transfer_pair';
const fmt = (n) => Number(n).toLocaleString();
const dash = <span className="xfer-dash">-</span>;

/** Administration > Asset Transfer: move records, with all their details and credentials, from one Records page to another. */
export default function AssetTransfer() {
  const { message } = App.useApp();
  const { canWrite } = useAuth();
  const [pages, setPages] = useState(null); const [pagesErr, setPagesErr] = useState(null); const [pagesTry, setPagesTry] = useState(0);
  const [from, setFrom] = useState(null); const [to, setTo] = useState(null);
  const [qDraft, setQDraft] = useState(''); const [locDraft, setLocDraft] = useState(undefined); const [applied, setApplied] = useState({ q: '', location: undefined });
  const [locs, setLocs] = useState({ available: true, values: [] });
  const [paging, setPaging] = useState({ page: 1, pageSize: 25 }); const [sort, setSort] = useState({ sort: 'name', order: 'asc' });
  const [data, setData] = useState({ rows: [], total: 0, columns: { type: null, status: true, location: true } }); const [loading, setLoading] = useState(false); const [err, setErr] = useState(null); const [tick, setTick] = useState(0);
  const [selected, setSelected] = useState([]);
  const [allBusy, setAllBusy] = useState(false); const [batch, setBatch] = useState(null);   // batch = the transfer in the dialog: its records and pages are fixed while it is open
  const seq = useRef(0);

  // ---- the pages: read live, so a page designed later is in the lists by itself
  useEffect(() => {
    let live = true; setPagesErr(null);
    api.get('/asset-transfer/pages').then((r) => {
      if (!live) return; setPages(r.data);
      let saved = null; try { saved = JSON.parse(localStorage.getItem(PAIR_KEY) || 'null'); } catch { /* none */ }
      const has = (s) => r.data.some((p) => p.slug === s);
      const f = saved && has(saved.from) ? saved.from : r.data[0]?.slug || null;
      const t = saved && has(saved.to) && saved.to !== f ? saved.to : r.data.find((p) => p.slug !== f)?.slug || null;
      setFrom(f); setTo(t);
    }).catch((e) => { if (live) { setPagesErr(errMsg(e)); setPages([]); } });
    return () => { live = false; };
  }, [pagesTry]);
  useEffect(() => { if (from && to) try { localStorage.setItem(PAIR_KEY, JSON.stringify({ from, to })); } catch { /* storage unavailable */ } }, [from, to]);
  const bySlug = useMemo(() => new Map((pages || []).map((p) => [p.slug, p])), [pages]);
  const fromPage = bySlug.get(from); const toPage = bySlug.get(to);

  // ---- the Location list of the From page
  useEffect(() => {
    setLocs({ available: true, values: [] });
    if (!from) return undefined;
    let live = true;
    api.get('/asset-transfer/locations', { params: { from } }).then((r) => { if (live) setLocs(r.data); }).catch(() => { if (live) setLocs({ available: false, values: [] }); });
    return () => { live = false; };
  }, [from, tick]);

  // ---- the records of the From page
  useEffect(() => {
    if (!from) { setData((d) => ({ ...d, rows: [], total: 0 })); return undefined; }
    const my = ++seq.current; setLoading(true); setErr(null);
    api.get('/asset-transfer/records', { params: { from, q: applied.q || undefined, location: applied.location || undefined, ...sort, page: paging.page, pageSize: paging.pageSize } })
      .then((r) => { if (my === seq.current) setData(r.data); })
      .catch((e) => { if (my === seq.current) { setErr(errMsg(e)); setData((d) => ({ ...d, rows: [], total: 0 })); } })
      .finally(() => { if (my === seq.current) setLoading(false); });
    return () => { seq.current += 1; };
  }, [from, applied, sort, paging, tick]);

  // ---- choosing
  const resetView = () => { setQDraft(''); setLocDraft(undefined); setApplied({ q: '', location: undefined }); setPaging((p) => ({ ...p, page: 1 })); setSelected([]); };
  const pickFrom = (v) => { setFrom(v); resetView(); };
  const pickTo = (v) => { setTo(v); setSelected([]); };
  const swap = () => { const f = from; setFrom(to); setTo(f); resetView(); };
  const search = (over) => { const loc = over && 'loc' in over ? over.loc : locDraft; setApplied({ q: qDraft.trim(), location: loc || undefined }); setPaging((p) => ({ ...p, page: 1 })); };

  // ---- the selection: by record id, so it stays while the pages are turned
  const onSelect = (keys) => {
    if (keys.length > MAX) { message.warning(`A transfer moves at most ${fmt(MAX)} records at a time. The first ${fmt(MAX)} are selected.`); keys = keys.slice(0, MAX); }
    setSelected(keys);
  };
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const pageAllOn = data.rows.length > 0 && data.rows.every((r) => selectedSet.has(r.id));
  const matchingAll = Math.min(data.total, MAX);
  const allMatching = data.total > 0 && selected.length >= matchingAll && pageAllOn;
  const selectAllMatching = async () => {
    setAllBusy(true);
    try {
      const r = await api.get('/asset-transfer/select-all', { params: { from, q: applied.q || undefined, location: applied.location || undefined } });
      setSelected(r.data.ids);
      if (r.data.capped) message.info(`${fmt(r.data.total)} records match. Only the first ${fmt(r.data.max_ids)} are selected: a transfer moves at most ${fmt(r.data.max_ids)} at a time. Transfer these, then search again for the rest.`);
    } catch (e) { message.error(errMsg(e)); } finally { setAllBusy(false); }
  };

  // ---- after a transfer
  const moved = useCallback((result) => {
    const gone = new Set(result.moved_ids); setSelected((s) => s.filter((id) => !gone.has(id)));
    setTick((t) => t + 1);   // the list (and the pages' counts) are read again
    api.get('/asset-transfer/pages').then((r) => setPages(r.data)).catch(() => {});
  }, []);
  const undo = (result) => {   // the way back: swap the pages and have the moved records selected
    const ids = result.moved_ids.slice(0, MAX);
    setBatch(null); setFrom(to); setTo(from); setQDraft(''); setLocDraft(undefined); setApplied({ q: '', location: undefined }); setPaging((p) => ({ ...p, page: 1 })); setSelected(ids);
  };

  // ---- the table
  const order = (key) => (sort.sort === key ? (sort.order === 'desc' ? 'descend' : 'ascend') : null);
  const col = (title, key, extra = {}) => ({ title, dataIndex: key, key, sorter: true, sortOrder: order(key), showSorterTooltip: false, render: (v) => (v ? v : dash), ...extra });
  const columns = [
    col('VM Name', 'name', { render: (v, r) => (v || <span className="xfer-dash">{`#${r.id}`}</span>) }),
    col('IP Address', 'ip'),
    ...(data.columns.type ? [col(data.columns.type, 'type')] : []),
    ...(data.columns.status ? [col('Server Status', 'status')] : []),
    ...(data.columns.location ? [col('Location', 'location')] : []),
  ];
  const onTable = (pg, _f, sorter) => {
    const k = sorter && !Array.isArray(sorter) ? sorter.columnKey : null;
    if (k && sorter.order) setSort({ sort: k, order: sorter.order === 'descend' ? 'desc' : 'asc' }); else setSort({ sort: 'name', order: 'asc' });
    setPaging({ page: pg.current, pageSize: pg.pageSize });
  };

  const ready = !!(fromPage && toPage);
  const n = selected.length;
  const filtered = !!(applied.q || applied.location);
  const fromOptions = (pages || []).filter((p) => p.slug !== to);
  const toOptions = (pages || []).filter((p) => p.slug !== from);
  const optionRender = (o) => <div className="xfer-opt"><span>{o.data.label}</span><small>{fmt(o.data.records)}</small></div>;
  const mkOptions = (list) => list.map((p) => ({ value: p.slug, label: p.title, records: p.records }));
  const filterOption = (input, o) => String(o?.label || '').toLowerCase().includes(input.toLowerCase());

  return (
    <div className="page">
      <div className="xfer-card">
        <div className="xfer-head"><SwapOutlined /><h1>Transfer Assets Between Inventories</h1>
          <span className="xfer-hint">Moves the records, with all their details and passwords, to another page</span></div>

        {pages === null ? <div style={{ padding: 16 }}><Skeleton active paragraph={{ rows: 4 }} /></div>
          : pagesErr ? <div className="xfer-err" style={{ marginTop: 14 }}><Alert type="error" showIcon message="The inventories could not be loaded" description={pagesErr} action={<Button size="small" onClick={() => { setPages(null); setPagesTry((t) => t + 1); }}>Try again</Button>} /></div>
          : pages.length < 2 ? <div className="xfer-empty"><Empty description={pages.length ? 'Asset Transfer needs two Records pages you may open. You can open only one.' : 'There is no Records page you may open yet.'} /></div>
          : (<>
            <div className="xfer-bar" role="search">
              <span className="xfer-lbl">From</span>
              <Select className="xfer-pick" aria-label="From inventory" showSearch value={from} placeholder="Choose an inventory" options={mkOptions(fromOptions)} optionRender={optionRender} filterOption={filterOption} onChange={pickFrom} />
              <Tooltip title="Swap From and To"><Button type="text" className="xfer-arrow" aria-label="Swap From and To" icon={<ArrowRightOutlined />} disabled={!ready} onClick={swap} /></Tooltip>
              <span className="xfer-lbl">To</span>
              <Select className="xfer-pick" aria-label="To inventory" showSearch value={to} placeholder="Choose an inventory" options={mkOptions(toOptions)} optionRender={optionRender} filterOption={filterOption} onChange={pickTo} />
              <Input className="xfer-search" allowClear prefix={<SearchOutlined />} placeholder="Search VM name, IP..." aria-label="Search the records" maxLength={100} value={qDraft} disabled={!from}
                onChange={(e) => { setQDraft(e.target.value); if (!e.target.value && applied.q) setApplied((a) => ({ ...a, q: '' })); }} onPressEnter={() => search()} />
              <Select className="xfer-loc" allowClear showSearch aria-label="Location" placeholder={locs.available ? 'Location' : 'No location on this page'} disabled={!from || !locs.available} value={locDraft}
                options={locs.values.map((v) => ({ value: v, label: v }))} onChange={(v) => { setLocDraft(v); search({ loc: v }); }} />
              <Button icon={<SearchOutlined />} onClick={() => search()} disabled={!from}>Search</Button>
            </div>

            {!canWrite && <div className="xfer-note"><Alert type="info" showIcon message="You have read-only access: you can look at the records, but not transfer them." /></div>}
            {err && <div className="xfer-err"><Alert type="error" showIcon message={err} action={<Button size="small" onClick={() => setTick((t) => t + 1)}>Try again</Button>} /></div>}

            {canWrite && <div className="xfer-sel-bar" aria-live="polite">
              {n === 0 ? <span style={{ color: 'var(--muted)' }}>Select the records to move</span>
                : <span><b>{fmt(n)}</b> {n === 1 ? 'record' : 'records'} selected</span>}
              {pageAllOn && !allMatching && data.total > data.rows.length && (
                <Button type="link" size="small" loading={allBusy} onClick={selectAllMatching}>
                  {data.total > MAX ? `Select the first ${fmt(MAX)} of ${fmt(data.total)} matching (the most one transfer moves)` : `Select all ${fmt(data.total)} matching`}</Button>)}
              {allMatching && data.total > data.rows.length && <span style={{ color: 'var(--muted)' }}>{data.total > MAX ? `The first ${fmt(MAX)} of ${fmt(data.total)} matching records are selected.` : `All ${fmt(data.total)} matching records are selected.`}</span>}
              {n > 0 && <Button type="link" size="small" onClick={() => setSelected([])}>Clear selection</Button>}
              <Tooltip title={!ready ? 'Choose both inventories' : n === 0 ? 'Select at least one record' : ''}>
                <span className="xfer-go"><Button type="primary" icon={<SwapOutlined />} disabled={!ready || n === 0} onClick={() => setBatch({ ids: selected.slice(), from: fromPage, to: toPage })}>{n ? `Transfer ${fmt(n)} selected` : 'Transfer selected'}</Button></span>
              </Tooltip>
            </div>}

            <div className="xfer-body">
              <Table rowKey="id" size="middle" loading={loading} dataSource={data.rows} columns={columns} onChange={onTable} scroll={{ x: 'max-content' }}
                rowSelection={canWrite ? { selectedRowKeys: selected, onChange: onSelect, preserveSelectedRowKeys: true } : undefined}
                pagination={{ current: paging.page, pageSize: paging.pageSize, total: data.total, showSizeChanger: true, pageSizeOptions: SIZES, showTotal: (t) => `${fmt(t)} records` }}
                locale={{ emptyText: !from ? 'Choose the inventory to move assets from' : err ? 'The records could not be loaded' : filtered ? 'No active records match this search' : 'This inventory has no active records' }} />
            </div>
          </>)}
      </div>

      {batch && <TransferModal open from={batch.from} to={batch.to} ids={batch.ids} onClose={() => setBatch(null)} onMoved={moved} onUndo={undo} />}
    </div>
  );
}
