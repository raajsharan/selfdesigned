import { useCallback, useEffect, useState } from 'react';
import { Alert, Input, Table } from 'antd';
import api, { errMsg } from '../../api/client';
import { LIVE, Pill, contact, found, orDash } from './common';

/**
 * Staged Computers, as Endpoint Central's Agent > Computers > Staged view: computers that are eligible for management but not under active management yet.
 * Read from List Computers (not managed); needs Endpoint Central build 11.4.2528.01 or later. "In your records" tells whether we already know the computer.
 */
export default function StagedComputersTab({ reload, onTotal }) {
  const [rows, setRows] = useState([]); const [info, setInfo] = useState(null); const [note, setNote] = useState(''); const [loading, setLoading] = useState(false); const [err, setErr] = useState(''); const [q, setQ] = useState('');
  const load = useCallback(async (refresh) => {
    setLoading(true); setErr('');
    try { const { data } = await api.get('/endpoint-central/staged-computers', { params: refresh ? { refresh: 1 } : {} }); setRows(data.rows); setInfo({ listed: data.listed, by_status: data.by_status }); setNote(data.note || ''); onTotal?.(data.rows.length); }
    catch (e) { setErr(errMsg(e)); setRows([]); setInfo(null); setNote(''); onTotal?.(undefined); } finally { setLoading(false); }
  }, [onTotal]);
  useEffect(() => { load(false); }, [load]);
  useEffect(() => { if (reload) load(true); }, [reload]); // eslint-disable-line

  const needle = q.trim().toLowerCase();
  const list = needle ? rows.filter((r) => [r.name, r.ip_address, r.mac_address, r.os, r.domain, r.branch_office].some((v) => String(v || '').toLowerCase().includes(needle))) : rows;
  return (
    <div>
      {err && <Alert type="error" showIcon message={err} style={{ marginBottom: 12 }} />}
      {!err && note && <Alert type="warning" showIcon message={note} style={{ marginBottom: 12 }} />}
      <div className="nx-dim small" style={{ marginBottom: 4 }}>Computers Endpoint Central holds as eligible for management but not under active management yet (Management Status Inactive). Enabling management is done in Endpoint Central itself.</div>
      {info && <div className="nx-dim small" style={{ marginBottom: 8 }}>{info.by_status.length ? `Endpoint Central listed ${info.listed} computers: ${info.by_status.map((x) => `${x.label} ${x.count}`).join(' · ')}. This tab shows the Inactive ones.` : 'Endpoint Central listed no computers.'}</div>}
      <div className="toolbar"><Input.Search allowClear placeholder="Search name, IP, MAC, OS" style={{ width: 260 }} onSearch={setQ} onChange={(e) => { if (!e.target.value) setQ(''); }} /></div>
      <Table rowKey={(r) => r.resource_id ?? `${r.name}-${r.mac_address}`} size="small" loading={loading} dataSource={list} scroll={{ x: 'max-content' }} locale={{ emptyText: 'Nothing here' }}
        pagination={{ defaultPageSize: 25, showSizeChanger: true, pageSizeOptions: [25, 50, 100, 200], hideOnSinglePage: list.length <= 25, showTotal: (t) => `${t} computers` }}
        columns={[{ title: 'Computer', dataIndex: 'name', render: (v) => (v ? <b>{v}</b> : orDash(v)) }, { title: 'IP', dataIndex: 'ip_address', render: orDash }, { title: 'MAC', dataIndex: 'mac_address', render: orDash },
          { title: 'OS', dataIndex: 'os', render: orDash }, { title: 'Domain', dataIndex: 'domain', render: orDash }, { title: 'Office', dataIndex: 'branch_office', render: orDash },
          { title: 'Live', render: (_, r) => <Pill s={LIVE[r.live_status] || LIVE[3]} /> }, { title: 'Last contact', dataIndex: 'last_contact', render: contact },
          { title: 'Management status', dataIndex: 'managed_text', render: orDash }, { title: 'Agent status', dataIndex: 'install_text', render: orDash }, { title: 'In your records', render: (_, r) => found(r.in_inventory) }]} />
    </div>
  );
}
