import { useCallback, useEffect, useState } from 'react';
import { Alert, Select, Table } from 'antd';
import api, { errMsg } from '../../api/client';
import { found, orDash, when } from './common';

/** Computers waiting in Endpoint Central for approval, with whether we know them. */
export default function StagedTab({ reload, onTotal }) {
  const [status, setStatus] = useState('3'); const [rows, setRows] = useState([]); const [ecTotal, setEcTotal] = useState(null); const [loading, setLoading] = useState(false); const [err, setErr] = useState('');
  const load = useCallback(async (refresh) => {
    setLoading(true); setErr('');
    try {
      const res = await api.get('/endpoint-central/staged', { params: { status, ...(refresh ? { refresh: 1 } : {}) } }); const data = res.data; setRows(data); if (status === '3') onTotal?.(data.length);
      const t = parseInt(res.headers['x-ec-total'], 10); setEcTotal(Number.isFinite(t) ? t : null);   // what Endpoint Central itself counts for this status
    }
    catch (e) { setErr(errMsg(e)); setRows([]); setEcTotal(null); if (status === '3') onTotal?.(undefined); } finally { setLoading(false); }   // a failed read leaves no stale count in the tab title
  }, [status, onTotal]);
  useEffect(() => { load(false); }, [load]);
  useEffect(() => { if (reload) load(true); }, [reload]); // eslint-disable-line

  return (
    <div>
      {err && <Alert type="error" showIcon message={err} style={{ marginBottom: 12 }} />}
      {!err && !loading && ecTotal !== null && ecTotal !== rows.length && <Alert type="warning" showIcon style={{ marginBottom: 12 }} message={`Endpoint Central counts ${ecTotal} for this status; this list has ${rows.length}.`} description="Press Refresh to read both again. If they still differ, the Endpoint Central console may be counting a state this list does not carry." />}
      <div className="toolbar"><Select value={status} onChange={setStatus} style={{ width: 160 }} options={[{ value: '3', label: 'Pending' }, { value: '1', label: 'Approved' }, { value: '2', label: 'Denied' }]} aria-label="Approval status" /></div>
      <Table rowKey={(r) => r.resource_id ?? `${r.name}-${r.mac_address}`} size="small" loading={loading} dataSource={rows} scroll={{ x: 'max-content' }}
        pagination={{ defaultPageSize: 25, showSizeChanger: true, pageSizeOptions: [25, 50, 100, 200], hideOnSinglePage: rows.length <= 25 }} locale={{ emptyText: 'Nothing here' }}
        columns={[{ title: 'Computer', dataIndex: 'name', render: (v) => (v ? <b>{v}</b> : orDash(v)) }, { title: 'IP', dataIndex: 'ip_address', render: orDash }, { title: 'MAC', dataIndex: 'mac_address', render: orDash },
          { title: 'OS', dataIndex: 'os', render: orDash }, { title: 'Domain', dataIndex: 'domain', render: orDash }, { title: 'Office', dataIndex: 'branch_office', render: orDash },
          { title: 'Discovered', dataIndex: 'discovered_at', render: when }, { title: 'In your records', render: (_, r) => found(r.in_inventory) }]} />
    </div>
  );
}
