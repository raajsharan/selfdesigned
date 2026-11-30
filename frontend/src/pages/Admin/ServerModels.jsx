import { useCallback, useEffect, useMemo, useState } from 'react';
import { App, AutoComplete, Button, Form, Input, Modal, Popconfirm, Table, Tag, Tooltip } from 'antd';
import { DeleteOutlined, EditOutlined, PlusOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons';
import api, { errMsg } from '../../api/client';
import PageHeader, { Stat } from '../../components/PageHeader';
import { useAuth } from '../../context/AuthContext';

/**
 * The list of physical server models. The "Server Model" field (Field Library) offers these as its choices, so a model added here
 * is available on every page that uses the field. A model that servers use cannot be deleted; renaming one renames it on those servers.
 */
export default function ServerModels() {
  const { message } = App.useApp(); const { canWrite } = useAuth();
  const [d, setD] = useState(null); const [loading, setLoading] = useState(false); const [q, setQ] = useState('');
  const [editing, setEditing] = useState(null); const [saving, setSaving] = useState(false); const [form] = Form.useForm();
  const load = useCallback(() => { setLoading(true); return api.get('/server-models').then((r) => setD(r.data)).catch((e) => message.error(errMsg(e))).finally(() => setLoading(false)); }, [message]);
  useEffect(() => { load(); }, [load]);

  const rows = useMemo(() => {
    const t = q.trim().toLowerCase();
    return (d?.rows || []).filter((r) => !t || `${r.manufacturer} ${r.model_name} ${r.description || ''}`.toLowerCase().includes(t));
  }, [d, q]);
  const makers = useMemo(() => [...new Set((d?.rows || []).map((r) => r.manufacturer))].sort().map((value) => ({ value })), [d]);

  const open = (row) => { setEditing(row || {}); form.resetFields(); form.setFieldsValue(row ? { manufacturer: row.manufacturer, model_name: row.model_name, description: row.description } : {}); };
  const save = async () => {
    const v = await form.validateFields(); setSaving(true);
    try {
      if (editing.id) await api.put(`/server-models/${editing.id}`, v); else await api.post('/server-models', v);
      message.success('Saved'); setEditing(null); load();
    } catch (e) { message.error(errMsg(e)); } finally { setSaving(false); }
  };
  const remove = async (r) => { try { await api.delete(`/server-models/${r.id}`); message.success('Deleted'); load(); } catch (e) { message.error(errMsg(e)); } };

  const s = d?.summary;
  const cols = [
    { title: 'Manufacturer', dataIndex: 'manufacturer', width: 200, sorter: (a, b) => a.manufacturer.localeCompare(b.manufacturer), defaultSortOrder: 'ascend', render: (v) => <span style={{ color: 'var(--primary, #1677ff)', fontWeight: 500 }}>{v}</span> },
    { title: 'Model Name', dataIndex: 'model_name', sorter: (a, b) => a.model_name.localeCompare(b.model_name), render: (v) => <b>{v}</b> },
    { title: 'Description / Notes', dataIndex: 'description', render: (v) => v || <span style={{ color: 'var(--faint)' }}>—</span> },
    { title: 'Servers Using', dataIndex: 'servers_using', align: 'center', width: 160, sorter: (a, b) => a.servers_using - b.servers_using,
      render: (n) => (n ? <Tag color="green">{n} server{n === 1 ? '' : 's'}</Tag> : <i style={{ color: 'var(--faint)' }}>unused</i>) },
    ...(canWrite ? [{ title: 'Actions', key: 'a', align: 'right', width: 190, render: (_, r) => (
      <span style={{ display: 'inline-flex', gap: 8 }}>
        <Button type="link" size="small" icon={<EditOutlined />} onClick={() => open(r)}>Edit</Button>
        {r.servers_using ? <Tooltip title="Servers use this model. Change them first."><Button type="link" size="small" danger disabled icon={<DeleteOutlined />}>Delete</Button></Tooltip>
          : <Popconfirm title={`Delete ${r.label}?`} okText="Delete" okButtonProps={{ danger: true }} onConfirm={() => remove(r)}><Button type="link" size="small" danger icon={<DeleteOutlined />}>Delete</Button></Popconfirm>}
      </span>) }] : []),
  ];

  return (
    <div className="page">
      <PageHeader title="Server Models" sub="Manage the list of physical server models. They are the choices of the “Server Model” field in the Field Library."
        extra={<>{canWrite && <Button type="primary" icon={<PlusOutlined />} onClick={() => open(null)}>New Server Model</Button>}<Tooltip title="Reload"><Button icon={<ReloadOutlined />} onClick={load} /></Tooltip></>} />
      {s && <div className="stat-grid"><Stat label="Total Models" value={s.total} /><Stat label="Models In Use" value={s.in_use} tone={s.in_use ? 'good' : ''} /><Stat label="Unused Models" value={s.unused} /></div>}
      <div className="toolbar"><Input allowClear prefix={<SearchOutlined />} placeholder="Search by manufacturer or model name..." style={{ width: 360 }} value={q} onChange={(e) => setQ(e.target.value)} /></div>
      <Table rowKey="id" size="middle" loading={loading} dataSource={rows} columns={cols} pagination={rows.length > 25 ? { pageSize: 25, showSizeChanger: false } : false}
        locale={{ emptyText: d && !d.rows.length ? 'No server models yet. Add the first one with “New Server Model”.' : 'No model matches the search' }} />
      <Modal open={!!editing} title={editing?.id ? 'Edit Server Model' : 'New Server Model'} okText="Save" confirmLoading={saving} onOk={save} onCancel={() => setEditing(null)} destroyOnClose>
        <Form form={form} layout="vertical">
          <Form.Item name="manufacturer" label="Manufacturer" rules={[{ required: true, whitespace: true, message: 'Manufacturer is required' }]}>
            <AutoComplete options={makers} maxLength={128} placeholder="e.g. Dell" filterOption={(i, o) => o.value.toLowerCase().includes(i.toLowerCase())} />
          </Form.Item>
          <Form.Item name="model_name" label="Model name" rules={[{ required: true, whitespace: true, message: 'Model name is required' }]}><Input maxLength={255} placeholder="e.g. PowerEdge R220" /></Form.Item>
          <Form.Item name="description" label="Description / Notes"><Input.TextArea rows={3} maxLength={2000} /></Form.Item>
          {editing?.servers_using > 0 && <div style={{ color: 'var(--muted)' }}>{editing.servers_using} server(s) use this model. If you rename it, they are renamed too.</div>}
        </Form>
      </Modal>
    </div>
  );
}
