import { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, App, Button, Input, Popconfirm, Switch, Table, Tag, Tooltip } from 'antd';
import { ArrowDownOutlined, ArrowUpOutlined, ReloadOutlined, SaveOutlined, UndoOutlined } from '@ant-design/icons';
import api, { errMsg } from '../../api/client';
import PageHeader, { Stat } from '../../components/PageHeader';
import { useAuth } from '../../context/AuthContext';

const pick = (r) => ({ key: r.key, label: r.label, enabled: r.enabled, required: r.required });

/**
 * The fields of the "Add" dialog of VMware / Proxmox Discovery. Choose which details it shows (and so pushes into the records page), their order, their labels and which are required.
 * Each detail goes into the page field that carries its role (Name, IP address, Department ...) or is named for it (OS Version, Power State ...): the last column shows which pages have one.
 */
export default function AddFields() {
  const { message } = App.useApp(); const { canWrite } = useAuth();
  const [d, setD] = useState(null); const [rows, setRows] = useState([]); const [loading, setLoading] = useState(false); const [saving, setSaving] = useState(false);
  const adopt = useCallback((data) => { setD(data); setRows(data.fields.map((f) => ({ ...f }))); }, []);
  const load = useCallback(() => { setLoading(true); return api.get('/add-fields').then((r) => adopt(r.data)).catch((e) => message.error(errMsg(e))).finally(() => setLoading(false)); }, [adopt, message]);
  useEffect(() => { load(); }, [load]);

  const dirty = useMemo(() => !!d && JSON.stringify(rows.map(pick)) !== JSON.stringify(d.fields.map(pick)), [d, rows]);
  const set = (key, patch) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const move = (i, by) => setRows((rs) => { const a = [...rs]; const j = i + by; if (j < 0 || j >= a.length) return rs; [a[i], a[j]] = [a[j], a[i]]; return a; });
  const save = async () => {
    setSaving(true);
    try { const r = await api.put('/add-fields', { fields: rows.map(pick) }); adopt(r.data); message.success('Saved. The Add dialog now uses this list.'); } catch (e) { message.error(errMsg(e)); } finally { setSaving(false); }
  };
  const reset = async () => { try { const r = await api.delete('/add-fields'); adopt(r.data); message.success('Back to the default fields'); } catch (e) { message.error(errMsg(e)); } };

  const shown = rows.filter((r) => r.enabled).length;
  const cols = [
    { title: 'Order', key: 'o', width: 92, render: (_, r, i) => (
      <span style={{ display: 'inline-flex', gap: 4 }}>
        <Button size="small" icon={<ArrowUpOutlined />} disabled={!canWrite || i === 0} onClick={() => move(i, -1)} aria-label="Move up" />
        <Button size="small" icon={<ArrowDownOutlined />} disabled={!canWrite || i === rows.length - 1} onClick={() => move(i, 1)} aria-label="Move down" />
      </span>) },
    { title: 'Field in the Add dialog', key: 'label', width: 300, render: (_, r) => (
      <div>
        <Input value={r.label} maxLength={60} disabled={!canWrite} placeholder={r.default_label} onChange={(e) => set(r.key, { label: e.target.value })} onBlur={() => !r.label.trim() && set(r.key, { label: r.default_label })} />
        {r.label !== r.default_label && <div style={{ color: 'var(--faint)', fontSize: 12, marginTop: 2 }}>Default: {r.default_label}</div>}
      </div>) },
    { title: 'Show', key: 'enabled', align: 'center', width: 90, render: (_, r) => (
      <Tooltip title={r.locked ? 'Always shown: it names the record' : undefined}>
        <Switch checked={r.enabled} disabled={!canWrite || r.locked} onChange={(v) => set(r.key, { enabled: v, ...(v ? {} : { required: false }) })} />
      </Tooltip>) },
    { title: 'Required', key: 'required', align: 'center', width: 100, render: (_, r) => <Switch checked={r.required} disabled={!canWrite || !r.enabled || r.locked} onChange={(v) => set(r.key, { required: v })} /> },
    { title: 'Goes into', dataIndex: 'goes_into', render: (v) => <span style={{ color: 'var(--muted)' }}>{v}</span> },
    { title: 'Pages with such a field', key: 'pages', width: 280, render: (_, r) => {
      if (!r.enabled) return <span style={{ color: 'var(--faint)' }}>—</span>;
      if (!r.pages.length) return <Tag color="orange">No records page has it yet</Tag>;
      return <span style={{ display: 'inline-flex', gap: 4, flexWrap: 'wrap' }}>{r.pages.slice(0, 3).map((p) => <Tag key={p.slug} color="green" style={{ margin: 0 }}>{p.title}</Tag>)}
        {r.pages.length > 3 && <Tooltip title={r.pages.slice(3).map((p) => p.title).join(', ')}><Tag style={{ margin: 0 }}>+{r.pages.length - 3}</Tag></Tooltip>}</span>;
    } },
  ];

  return (
    <div className="page">
      <PageHeader title="Add-to-Inventory Fields" sub="Choose the details the “Add” button of VMware and Proxmox Discovery asks for and pushes into a records page."
        extra={<>
          {canWrite && <Popconfirm title="Go back to the default fields?" description="Your order, labels and choices are discarded." okText="Reset" onConfirm={reset}><Button icon={<UndoOutlined />}>Reset to defaults</Button></Popconfirm>}
          {canWrite && dirty && <Button onClick={() => adopt(d)}>Discard changes</Button>}
          {canWrite && <Button type="primary" icon={<SaveOutlined />} loading={saving} disabled={!dirty} onClick={save}>Save changes</Button>}
          <Tooltip title="Reload"><Button icon={<ReloadOutlined />} onClick={load} /></Tooltip></>} />
      {d && <div className="stat-grid"><Stat label="Shown In The Dialog" value={shown} tone="good" /><Stat label="Not Shown" value={rows.length - shown} /><Stat label="Records Pages" value={d.pages.length} /></div>}
      <Alert type="info" showIcon style={{ marginBottom: 12 }} message="A detail only reaches a page that has a field for it"
        description="Details such as Power State, OS Version or CPU go into a page field with that name. To receive one, add a field with that name to the records page in the Page Designer (or the Field Library). The last column shows which pages already have it." />
      <Table rowKey="key" size="middle" loading={loading} dataSource={rows} columns={cols} pagination={false} />
    </div>
  );
}
