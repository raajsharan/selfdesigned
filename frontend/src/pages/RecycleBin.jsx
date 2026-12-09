import { useCallback, useEffect, useState } from 'react';
import { App, Button, Popconfirm, Space, Table } from 'antd';
import { DeleteOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import api, { errMsg } from '../api/client';
import { useAuth } from '../context/AuthContext';
import PageHeader from '../components/PageHeader';
import { pager } from '../utils/pager';

const SHOWN = 500;   // the list holds the newest 500 deleted records

export default function RecycleBin() {
  const { message, modal } = App.useApp(); const { canWrite, user } = useAuth();
  const [rows, setRows] = useState([]); const [loading, setLoading] = useState(false); const [sel, setSel] = useState([]); const [busy, setBusy] = useState(false);
  const load = useCallback(async () => { setLoading(true); try { setRows((await api.get('/recycle-bin')).data); } catch (e) { message.error(errMsg(e)); } finally { setLoading(false); } }, [message]);
  useEffect(() => { load(); }, [load]);
  const act = (fn, ok) => async (r) => { try { await fn(r); message.success(ok); setSel((s) => s.filter((id) => id !== r.id)); load(); } catch (e) { message.error(errMsg(e)); } };
  const isAdmin = ['admin', 'superadmin'].includes(user.role);
  const canPurge = isAdmin && canWrite;

  // Delete the selected records for good, after one clear confirmation.
  const purgeSelected = () => modal.confirm({
    title: `Permanently delete ${sel.length} record${sel.length === 1 ? '' : 's'}?`,
    content: 'They are removed for good, together with their saved passwords. This cannot be undone.',
    okText: `Delete ${sel.length}`, okButtonProps: { danger: true }, cancelText: 'Cancel',
    onOk: async () => {
      setBusy(true);
      try {
        const { data } = await api.post('/recycle-bin/purge', { ids: sel });
        message.success(`Deleted ${data.purged} record${data.purged === 1 ? '' : 's'}${data.skipped ? `, ${data.skipped} skipped (not in the bin any more, or on a page you cannot open)` : ''}`);
        setSel([]); load();
      } catch (e) { message.error(errMsg(e)); } finally { setBusy(false); }
    },
  });

  return (
    <div className="page">
      <PageHeader title="Recycle Bin" sub={canPurge ? 'Deleted records can be restored. Select records to delete them for good.' : 'Deleted records can be restored. Purging removes them for good (admins only).'} />
      {canPurge && (
        <Space style={{ marginBottom: 12 }} wrap>
          <Button danger type="primary" icon={<DeleteOutlined />} disabled={!sel.length} loading={busy} onClick={purgeSelected}>Delete selected ({sel.length})</Button>
          <Button disabled={!rows.length || sel.length === rows.length} onClick={() => setSel(rows.map((r) => r.id))}>Select all {rows.length}</Button>
          <Button disabled={!sel.length} onClick={() => setSel([])}>Clear selection</Button>
          {rows.length >= SHOWN && <span style={{ color: 'var(--muted)' }}>Only the newest {SHOWN} are listed. Delete some to see older ones.</span>}
        </Space>
      )}
      <Table rowKey="id" size="small" loading={loading} dataSource={rows} pagination={pager(25, (rows)?.length ?? 0)}
        rowSelection={canPurge ? { selectedRowKeys: sel, onChange: setSel, preserveSelectedRowKeys: true } : undefined}
        columns={[{ title: 'Page', dataIndex: 'page_title' }, { title: 'Name', render: (_, r) => r.vm_name || r.hostname || Object.values(r.data || {}).find((v) => typeof v === 'string') || `#${r.id}` }, { title: 'IP', dataIndex: 'ip_address' },
          { title: 'MAC', dataIndex: 'mac_address', render: (v) => <span className="mono">{v}</span> }, { title: 'Tag', dataIndex: 'asset_tag' },
          { title: 'Deleted', dataIndex: 'deleted_at', render: (v) => dayjs(v).format('D MMM YYYY HH:mm') },
          ...(canWrite ? [{ title: '', render: (_, r) => <Space>
            <Button size="small" onClick={() => act((x) => api.post(`/recycle-bin/${x.id}/restore`), 'Restored')(r)}>Restore</Button>
            {isAdmin && <Popconfirm title="Permanently delete?" description="This cannot be undone." okButtonProps={{ danger: true }} onConfirm={() => act((x) => api.delete(`/recycle-bin/${x.id}`), 'Purged')(r)}><Button size="small" danger>Purge</Button></Popconfirm>}</Space> }] : [])]} />
    </div>
  );
}
