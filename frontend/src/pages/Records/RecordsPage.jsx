import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { App, Button, Empty, Input, Modal, Popconfirm, Select, Space, Table, Tag } from 'antd';
import { DeleteOutlined, DownloadOutlined, EditOutlined, EyeInvisibleOutlined, EyeOutlined, KeyOutlined, PlusOutlined, StopOutlined, UploadOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import api, { download, downloadErrMsg, errMsg } from '../../api/client';
import { useAuth } from '../../context/AuthContext';
import PageHeader from '../../components/PageHeader';
import { textCell } from '../../components/LongText';
import useServerTable from '../../components/useServerTable';
import RecordForm from './RecordForm';
import RecordView from './RecordView';
import ImportModal from './ImportModal';
import { agentTone, optionsOf } from './FormFields';

const META = { _created_at: { title: 'Created', get: (r) => r.created_at }, _updated_at: { title: 'Updated', get: (r) => r.updated_at } };
const statusColor = (v) => (/inactive|retired|off/i.test(v) ? 'default' : /active|online|running/i.test(v) ? 'green' : /maint|pending/i.test(v) ? 'orange' : /fail|down|error/i.test(v) ? 'red' : 'blue');

/** A stored password in the table: dots until the eye is clicked (needs the "view passwords" permission; each reveal is audited on the server). */
function PasswordCell({ slug, record, fieldKey }) {
  const { message } = App.useApp(); const { user } = useAuth();
  const [pw, setPw] = useState(null); const [busy, setBusy] = useState(false);
  useEffect(() => { setPw(null); }, [record.id, record.updated_at]);   // a row that changed or was replaced never keeps a revealed value
  if (!(record.secret_keys || []).includes(fieldKey)) return <span style={{ color: 'var(--faint)' }}>-</span>;
  const can = user?.can_view_passwords || user?.role === 'superadmin';
  const toggle = async () => {
    if (pw !== null) { setPw(null); return; }
    setBusy(true);
    try { setPw((await api.get(`/p/${slug}/records/${record.id}/secrets/${fieldKey}`)).data.password || ''); } catch (e) { message.error(errMsg(e)); } finally { setBusy(false); }
  };
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, maxWidth: '100%' }}>
      <span className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', userSelect: pw === null ? 'none' : 'text' }}>{pw === null ? '••••••••' : pw}</span>
      {can && <Button type="text" size="small" loading={busy} icon={pw === null ? <EyeOutlined /> : <EyeInvisibleOutlined />} onClick={toggle} aria-label={pw === null ? 'Show password' : 'Hide password'} />}
    </span>
  );
}

export default function RecordsPage({ page }) {
  const { message, modal } = App.useApp(); const { canWrite, has, user } = useAuth();
  const cfg = page.config; const base = `/p/${page.slug}`;
  const t = useServerTable(`${base}/records`, { show: 'active' }, cfg.table?.pageSize || 25);
  const [dd, setDd] = useState({}); const [opts, setOpts] = useState({});
  const [form, setForm] = useState({ open: false, record: null }); const [view, setView] = useState(null); const [imp, setImp] = useState(false); const [sel, setSel] = useState([]);
  const [decom, setDecom] = useState(null); const [reason, setReason] = useState('');
  const [sp, setSp] = useSearchParams();
  // Excel export WITH the saved passwords: only for a user who may view passwords, only on a page that has a password field. The server checks both again and audits every export.
  const canExportPasswords = !!(user?.can_view_passwords || user?.role === 'superadmin') && cfg.fields.some((f) => f.type === 'password');
  const exportWithPasswords = () => modal.confirm({
    title: 'Export with passwords?', okText: 'Export with passwords', okButtonProps: { danger: true }, cancelText: 'Cancel',
    content: 'The Excel file will hold the saved passwords of the records in this list (with the filters now set) in plain text. Keep it safe, share it only with people who may see those passwords, and delete it when you no longer need it. This export is recorded in the audit log.',
    onOk: () => download(`${base}/records/export-with-passwords`, `${page.slug}-with-passwords.xlsx`, Object.fromEntries(Object.entries(t.filters).filter(([, v]) => v))).catch(async (e) => { message.error(await downloadErrMsg(e)); }),
  });

  const fields = useMemo(() => Object.fromEntries(cfg.fields.map((f) => [f.key, f])), [cfg]);
  const roleField = (role) => cfg.fields.find((f) => f.role === role);
  const statusField = roleField('status');
  const canTags = roleField('asset_tag') && roleField('department');

  useEffect(() => { api.get('/dropdowns').then((r) => setDd(r.data)); api.get(`${base}/filter-options`).then((r) => setOpts(r.data)); }, [base]);
  // Deep link from search / "All records": ?record=<id> opens that record.
  useEffect(() => {
    const id = sp.get('record'); if (!id) return;
    api.get(`${base}/records/${id}`).then((r) => setView(r.data)).catch((e) => message.error(errMsg(e)));
  }, [sp, base, message]);

  const nameKey = (roleField('name') || roleField('hostname'))?.key;   // clicking it opens the record popup
  const columns = useMemo(() => {
    // Frozen columns are listed first: a sticky column in the middle would overlap its neighbours.
    const defs = cfg.table?.columns || [];
    const ordered = [...defs.filter((c) => c.fixed), ...defs.filter((c) => !c.fixed)];
    // Every password field gets a column (masked, with an eye icon), also on pages designed before and after this; the designer can still place it.
    // The Page Designer's "Show password column" switch turns all of them off (it is on unless switched off).
    const showPw = cfg.table?.showPasswords !== false;
    const listed = new Set(ordered.map((c) => c.key));
    const withPw = [...ordered, ...(showPw ? cfg.fields.filter((f) => f.type === 'password' && !listed.has(f.key)).map((f) => ({ key: f.key })) : [])].filter((c) => showPw || fields[c.key]?.type !== 'password');
    const cols = withPw.map((c) => {
      const f = fields[c.key]; const meta = META[c.key];
      if (f?.type === 'password') return { title: f.label, key: c.key, width: c.width || 190, fixed: c.fixed ? 'left' : undefined, render: (_, r) => <PasswordCell slug={page.slug} record={r} fieldKey={c.key} /> };
      return { title: meta ? meta.title : f?.label || c.key, key: c.key, width: c.width || (c.fixed ? 160 : undefined), sorter: true, ellipsis: true, fixed: c.fixed ? 'left' : undefined,
        render: (_, r) => {
          const v = meta ? meta.get(r) : r.data[c.key];
          if (meta) return dayjs(v).format('D MMM YYYY HH:mm');
          if (v === undefined || v === null || v === '') return <span style={{ color: 'var(--faint)' }}>-</span>;
          if (c.key === nameKey || f?.role === 'ip' || (f?.type === 'ip' && !roleField('ip'))) return <a className="rec-link" onClick={() => setView(r)}>{String(v)}</a>;
          if (f.system) { const tone = agentTone(v); return <Tag color={tone === 'grey' ? 'default' : tone}>{String(v)}</Tag>; }   // the ManageEngine agent state, as ME Status words it
          if (f.type === 'boolean') return v ? 'Yes' : 'No';
          if (f.type === 'date') return dayjs(v).format('D MMM YYYY');
          if (f.role === 'status') return <Tag color={statusColor(String(v))}>{v}</Tag>;
          if (f.role === 'mac' || f.type === 'mac') return <span className="mono">{v}</span>;
          return textCell(v);   // plain text: a long value (a business purpose) wraps and shows in full on hover
        } };
    });
    return [...cols, { title: '', key: 'actions', fixed: 'right', width: canWrite ? 130 : 50, render: (_, r) => (
      <Space size={2}>
        <Button type="text" size="small" icon={<EyeOutlined />} onClick={() => setView(r)} aria-label="View" />
        {canWrite && <>
          <Button type="text" size="small" icon={<EditOutlined />} onClick={() => setForm({ open: true, record: r })} aria-label="Edit" />
          {!r.is_decommissioned && <Button type="text" size="small" icon={<StopOutlined />} onClick={() => { setDecom(r); setReason(''); }} aria-label="Decommission" />}
          <Popconfirm title="Move to the recycle bin?" onConfirm={() => api.delete(`${base}/records/${r.id}`).then(() => { message.success('Moved to the recycle bin'); t.reload(); }).catch((e) => message.error(errMsg(e)))}>
            <Button type="text" size="small" danger icon={<DeleteOutlined />} aria-label="Delete" /></Popconfirm></>}
      </Space>) }];
  }, [cfg, fields, canWrite, base, t, message, nameKey]);
  const frozen = (cfg.table?.columns || []).some((c) => c.fixed);
  const at = view ? t.rows.findIndex((r) => r.id === view.id) : -1;   // neighbours on the current table page for Previous / Next
  const step = (d) => { const n = t.rows[at + d]; if (n) setView(n); };

  const bulk = async (action, value) => {
    try { const r = (await api.post(`${base}/records/bulk`, { ids: sel, action, value })).data; message.success(action === 'assign_tags' ? `Assigned ${r.affected} tag(s)` : `Updated ${r.affected} record(s)`); setSel([]); t.reload(); }
    catch (e) { message.error(errMsg(e)); }
  };
  const doDecommission = async () => {
    try { await api.post(`${base}/records/${decom.id}/decommission`, { reason }); message.success('Decommissioned. Its tag and IP are free for reuse.'); setDecom(null); t.reload(); }
    catch (e) { message.error(errMsg(e)); }
  };
  const closeView = () => { setView(null); if (sp.get('record')) { sp.delete('record'); setSp(sp, { replace: true }); } };
  // The system fields are on every page from the start, so a page is finished only when its OWN fields have a form and a table.
  const own = (k) => !fields[k]?.system;
  const hasLayout = cfg.fields.some((f) => !f.system) && (cfg.table?.columns || []).some((c) => own(c.key)) && (cfg.form?.sections || []).some((s) => s.items.some((i) => own(i.key)));

  return (
    <div className="page">
      <PageHeader title={page.title} sub={page.description || `${t.total} record${t.total === 1 ? '' : 's'}`}
        extra={<>
          {has('admin-pages') && <Link to={`/admin/pages/${page.slug}`}><Button>Edit layout</Button></Link>}
          <Button icon={<DownloadOutlined />} onClick={() => download(`${base}/records/export`, `${page.slug}.csv`, Object.fromEntries(Object.entries(t.filters).filter(([, v]) => v)))}>Export CSV</Button>
          {canExportPasswords && <Button icon={<KeyOutlined />} onClick={exportWithPasswords}>Export with passwords</Button>}
          {canWrite && <Button icon={<UploadOutlined />} onClick={() => setImp(true)}>Import Excel</Button>}
          {canWrite && <Button type="primary" icon={<PlusOutlined />} disabled={!hasLayout} onClick={() => setForm({ open: true, record: null })}>Add record</Button>}
        </>} />
      {!hasLayout ? (
        <Empty description={<span>This page's layout is not finished: it needs fields, a form layout and at least one table column. {has('admin-pages') ? <Link to={`/admin/pages/${page.slug}`}>Open the designer</Link> : 'Ask an administrator to finish it.'}</span>} />
      ) : (<>
        <div className="toolbar">
          <Input.Search allowClear placeholder="Search every field" style={{ width: 280 }} onSearch={(q) => t.setFilter({ q })} />
          {(cfg.table.filters || []).map((k) => <Select key={k} allowClear showSearch placeholder={fields[k]?.label} style={{ minWidth: 150 }} options={(opts[k] || []).map((v) => ({ value: v, label: v }))} onChange={(v) => t.setFilter({ [`f_${k}`]: v })} />)}
          <Select value={t.filters.show} style={{ width: 190 }} onChange={(v) => t.setFilter({ show: v })} options={[{ value: 'active', label: 'Active only' }, { value: 'decommissioned', label: 'Decommissioned only' }, { value: 'all', label: 'Active + decommissioned' }]} />
        </div>
        {sel.length > 0 && canWrite && (
          <div className="toolbar" style={{ background: 'var(--surface-2)', padding: '8px 12px', borderRadius: 6 }}>
            <b>{sel.length} selected</b>
            {statusField && <Select placeholder={`Set ${statusField.label.toLowerCase()}`} style={{ width: 180 }} value={null} options={optionsOf(statusField, dd)} onChange={(v) => modal.confirm({ title: `Set ${statusField.label} to "${v}" for ${sel.length} record(s)?`, onOk: () => bulk('status', v) })} />}
            {canTags && <Button onClick={() => modal.confirm({ title: `Assign tags to ${sel.length} untagged record(s)?`, content: 'Each record gets the next free tag from its department range (Admin → Department Tag Ranges).', onOk: () => bulk('assign_tags') })}>Assign tags</Button>}
            <Button danger onClick={() => modal.confirm({ title: `Move ${sel.length} record(s) to the recycle bin?`, okButtonProps: { danger: true }, onOk: () => bulk('delete') })}>Delete</Button>
            <Button type="link" onClick={() => setSel([])}>Clear selection</Button>
          </div>)}
        <Table rowKey="id" size="small" loading={t.loading} dataSource={t.rows} columns={columns} pagination={t.pagination} onChange={t.onTableChange}
          rowSelection={canWrite ? { selectedRowKeys: sel, onChange: setSel, fixed: frozen } : undefined} scroll={{ x: 'max-content' }} rowClassName={(r) => (r.is_decommissioned ? 'row-expired' : '')} />
      </>)}
      <RecordForm page={page} record={form.record} dropdowns={dd} open={form.open} onClose={() => setForm({ open: false, record: null })} onSaved={() => { setForm({ open: false, record: null }); t.reload(); }} />
      <RecordView page={page} record={view} open={!!view} onClose={closeView} onStep={step} canStep={{ prev: at > 0, next: at >= 0 && at < t.rows.length - 1 }}
        onEdit={(r) => { closeView(); setForm({ open: true, record: r }); }} onDecommission={(r) => { closeView(); setDecom(r); setReason(''); }}
        onDelete={(r) => modal.confirm({ title: 'Move this record to the recycle bin?', okButtonProps: { danger: true },
          onOk: () => api.delete(`${base}/records/${r.id}`).then(() => { message.success('Moved to the recycle bin'); closeView(); t.reload(); }).catch((e) => message.error(errMsg(e))) })} />
      <ImportModal page={page} open={imp} onClose={() => setImp(false)} onDone={() => { setImp(false); t.reload(); }} />
      <Modal open={!!decom} title="Decommission this record" onCancel={() => setDecom(null)} onOk={doDecommission} okText="Decommission" okButtonProps={{ danger: true }}>
        <p>This frees its asset tag and IP address for reuse and writes a permanent log entry. You can reactivate it later from the Decommissioned page.</p>
        <Input.TextArea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason (recommended)" maxLength={1000} />
      </Modal>
    </div>
  );
}
