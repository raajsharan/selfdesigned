import { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, App, Button, Empty, Segmented, Skeleton, Table, Tag } from 'antd';
import { KeyOutlined, ReloadOutlined } from '@ant-design/icons';
import api, { download, downloadErrMsg, errMsg } from '../../api/client';
import PageHeader from '../../components/PageHeader';

const fileName = () => `inventory-passwords-${new Date().toISOString().slice(0, 10)}.xlsx`;

/**
 * Administration > Export Passwords: the saved passwords of several records pages in one Excel file (one sheet per page). The lists are read from the server, so a page
 * designed later is here by itself. Needs the page key and the permission to view passwords; the server checks both again and writes every export to the audit log.
 */
export default function ExportPasswords() {
  const { message, modal } = App.useApp();
  const [rows, setRows] = useState(null); const [err, setErr] = useState(null);
  const [sel, setSel] = useState([]); const [show, setShow] = useState('all'); const [busy, setBusy] = useState(false);

  const load = useCallback((first) => {
    setErr(null);
    return api.get('/password-export/targets').then((r) => {
      setRows(r.data);
      setSel((cur) => (first ? r.data.map((x) => x.slug) : cur.filter((s) => r.data.some((x) => x.slug === s))));   // everything is chosen to start with; a refresh keeps the choice
    }).catch((e) => { setErr(errMsg(e)); setRows([]); });
  }, []);
  useEffect(() => { load(true); }, [load]);

  const chosen = useMemo(() => (rows || []).filter((r) => sel.includes(r.slug)), [rows, sel]);
  const records = chosen.reduce((n, r) => n + (show === 'active' ? r.records - r.decommissioned : r.records), 0);
  const passwords = chosen.reduce((n, r) => n + r.withPassword, 0);

  const doExport = () => download('/password-export/download', fileName(), { slugs: sel.join(','), show })
    .catch(async (e) => { message.error(await downloadErrMsg(e)); });
  const confirm = () => modal.confirm({
    title: 'Export with passwords?', okText: 'Export with passwords', okButtonProps: { danger: true }, cancelText: 'Cancel',
    content: `The Excel file will hold the saved passwords of ${chosen.length} list${chosen.length === 1 ? '' : 's'} (${records.toLocaleString()} record${records === 1 ? '' : 's'}) in plain text. Keep it safe, share it only with people who may see those passwords, and delete it when you no longer need it. This export is recorded in the audit log.`,
    onOk: async () => { setBusy(true); try { await doExport(); } finally { setBusy(false); } },
  });

  return (
    <div className="page">
      <PageHeader title="Export Passwords" sub="The saved passwords of records pages in one Excel file, one sheet per page."
        extra={<Button icon={<ReloadOutlined />} onClick={() => load(false)} disabled={busy}>Refresh</Button>} />
      <Alert type="warning" showIcon style={{ marginBottom: 16 }} message="The file holds passwords in plain text"
        description="Only users who may view passwords can export them, and every export is recorded in the audit log. Keep the file safe and delete it when you no longer need it. The same layout is used by Import Excel, so the file can be loaded back: an empty password cell keeps the password a record already has." />
      {err && <Alert type="error" showIcon style={{ marginBottom: 16 }} message={err} />}
      {rows === null ? <Skeleton active paragraph={{ rows: 6 }} /> : !rows.length ? (
        err ? null : <Empty description="No records page you can open has a password field yet." />
      ) : (
        <>
          <Table rowKey="slug" size="small" pagination={false} dataSource={rows} scroll={{ x: 'max-content' }}
            rowSelection={{ selectedRowKeys: sel, onChange: (keys) => setSel(keys) }}
            columns={[
              { title: 'List', dataIndex: 'title' },
              { title: 'Password fields', dataIndex: 'passwordFields', render: (v) => v.map((f) => <Tag key={f.key}>{f.label}</Tag>) },
              { title: 'Records', dataIndex: 'records', align: 'right' },
              { title: 'With a saved password', dataIndex: 'withPassword', align: 'right' },
              { title: 'Decommissioned', dataIndex: 'decommissioned', align: 'right' },
            ]} />
          <div className="toolbar" style={{ marginTop: 16, display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
            <Segmented value={show} onChange={setShow} options={[{ value: 'all', label: 'All records' }, { value: 'active', label: 'Without decommissioned' }]} />
            <Button type="primary" danger icon={<KeyOutlined />} loading={busy} disabled={!sel.length} onClick={confirm}>Export with passwords</Button>
            <span style={{ color: 'var(--muted)' }}>{sel.length ? `${chosen.length} list${chosen.length === 1 ? '' : 's'}, ${records.toLocaleString()} record${records === 1 ? '' : 's'}, ${passwords.toLocaleString()} with a saved password` : 'Choose at least one list.'}</span>
          </div>
        </>
      )}
    </div>
  );
}
