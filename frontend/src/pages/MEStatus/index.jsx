import { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, App, Collapse, Form, Input, Modal, Tag, Typography } from 'antd';
import { CheckOutlined, ClockCircleOutlined, CloseCircleFilled, ExclamationCircleFilled, WarningFilled } from '@ant-design/icons';
import api, { errMsg } from '../../api/client';
import AgentStatusPage from '../../components/AgentStatusPage';
import SetupFile from '../../components/SetupFile';

// agent_state comes from Endpoint Central when it knows the asset, otherwise from our own last check (see softwareStatus).
const STATES = {
  healthy: { label: 'Healthy', cls: 'ok', icon: <CheckOutlined /> },
  vulnerable: { label: 'Vulnerable', cls: 'warn', icon: <WarningFilled style={{ fontSize: 11 }} /> },
  down: { label: 'Down', cls: 'bad', icon: <CloseCircleFilled style={{ fontSize: 11 }} /> },
  installed: { label: 'Installed', cls: 'ok', icon: <CheckOutlined />, note: 'Not yet reporting to Endpoint Central' },
  not_installed: { label: 'Not installed', cls: 'bad', icon: <CloseCircleFilled style={{ fontSize: 11 }} /> },
  failed: { label: 'Check failed', cls: 'warn', icon: <ExclamationCircleFilled style={{ fontSize: 11 }} /> },
  not_checked: { label: 'Unknown', cls: 'idle', icon: <ClockCircleOutlined /> },
};
const CELLS = [
  { label: 'Healthy', sub: 'reporting in', states: ['healthy'] },
  { label: 'Needs attention', sub: 'down or vulnerable', states: ['down', 'vulnerable'] },
  { label: 'Not installed', sub: 'needs install', states: ['not_installed'] },
  { label: 'Check failed', sub: 'could not reach', states: ['failed'] },
];
const normalize = (d) => ({ rows: d.rows, notice: d.configured ? null : { message: 'Endpoint Central data is unavailable', description: d.error } });

/** Install settings: folders and arguments, then the setup files of each location, uploaded here (a new version is uploaded the same way). */
function Settings({ open, onClose }) {
  const { message } = App.useApp(); const [form] = Form.useForm(); const [cfg, setCfg] = useState(null);
  const [busy, setBusy] = useState({}); const [pct, setPct] = useState({});
  const load = useCallback((fill) => api.get('/software-status/config').then(({ data: c }) => { setCfg(c); if (fill) form.setFieldsValue(c); }).catch((e) => message.error(errMsg(e))), [form, message]);
  useEffect(() => { if (open) load(true); }, [open, load]);
  const save = async () => { try { await api.put('/software-status/config', await form.validateFields()); message.success('Saved'); onClose(); } catch (e) { if (!e.errorFields) message.error(errMsg(e)); } };

  const upload = async (loc, kind, file) => {
    const k = `${loc}|${kind}`; setBusy((b) => ({ ...b, [k]: true })); setPct((p) => ({ ...p, [k]: 0 }));
    try {
      const fd = new FormData(); fd.append('location', loc); fd.append('kind', kind); fd.append('file', file);
      const r = await api.post('/software-status/installers', fd, { timeout: 0, onUploadProgress: (e) => e.total && setPct((p) => ({ ...p, [k]: Math.round((e.loaded * 100) / e.total) })) });
      message.success(`Uploaded ${r.data.name} for ${loc}. New installs there use it.`); load(false);
    } catch (e) { message.error(errMsg(e)); } finally { setBusy((b) => ({ ...b, [k]: false })); setPct((p) => ({ ...p, [k]: null })); }
  };
  const remove = async (loc, kind) => { try { await api.delete('/software-status/installers', { data: { location: loc, kind } }); message.success('Removed'); load(false); } catch (e) { message.error(errMsg(e)); } };

  const locs = useMemo(() => [...(cfg?.known_locations || [])].sort((a, b) => a.localeCompare(b)), [cfg]);
  const slot = (loc, kind) => (cfg?.installers?.[loc] || {})[kind] || null;
  const items = locs.map((loc) => {
    const linux = [slot(loc, 'linux_bin'), slot(loc, 'linux_json')].filter(Boolean).length; const win = !!slot(loc, 'windows_exe');
    const row = (kind, title, hint, accept) => <SetupFile title={title} hint={hint} accept={accept} file={slot(loc, kind)} busy={!!busy[`${loc}|${kind}`]} pct={pct[`${loc}|${kind}`] ?? null}
      onUpload={(f) => upload(loc, kind, f)} onRemove={() => remove(loc, kind)} />;
    return {
      key: loc,
      label: <span><b>{loc}</b> <Tag color={linux === 2 ? 'green' : linux ? 'orange' : 'default'} style={{ marginLeft: 8 }}>Linux {linux}/2 files</Tag><Tag color={win ? 'green' : 'default'}>Windows {win ? 'ready' : 'no file'}</Tag></span>,
      children: (
        <div>
          {row('linux_bin', 'Linux installer', 'UEMS_LinuxAgent.bin', '.bin')}
          {row('linux_json', 'Linux server info', 'serverinfo.json', '.json')}
          {row('windows_exe', 'Windows setup', 'The location’s agent .exe', '.exe')}
        </div>),
    };
  });

  return (
    <Modal open={open} title="ME agent install settings" width={820} onCancel={onClose} onOk={save} okText="Save" destroyOnClose forceRender>
      <Form form={form} layout="vertical" style={{ maxHeight: '68vh', overflow: 'auto', paddingRight: 8 }}>
        <Alert type="info" showIcon style={{ marginBottom: 16 }} message="Windows and Linux assets only"
          description="The agent is not installed on VMware ESXi or Proxmox VE hosts, or on appliances. To install, the setup files of the asset's location are copied to the destination folder on the asset (created if missing), then the installer runs from there. Linux needs two files, Windows one. An asset with no Location is not installed: set its Location on the record first." />
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0 16px' }}>
          <Form.Item name="linux_dest_dir" label="Linux destination folder"><Input placeholder="/tmp/ManageEngineAgent" /></Form.Item>
          <Form.Item name="windows_dest_dir" label="Windows destination folder"><Input placeholder="C:\Temp\ManageEngineAgent" /></Form.Item>
          <Form.Item name="linux_install_args" label="Linux installer arguments" extra="Optional, appended to the .bin command."><Input /></Form.Item>
          <Form.Item name="windows_install_args" label="Windows installer arguments" extra="For example /silent."><Input /></Form.Item>
          <Form.Item name="login_user_fields" label="Record fields holding the login username" extra="Comma-separated keys or labels."><Input /></Form.Item>
          <Form.Item name="login_pass_fields" label="Record fields holding the login password" extra="Password-type fields."><Input /></Form.Item>
        </div>
        <Typography.Title level={5} style={{ marginTop: 8 }}>Setup files by location</Typography.Title>
        <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
          Each location has its own files. When a new version is released, upload it here: it replaces the current file and is used for every new install in that location. Uploads are saved at once, without pressing Save.
        </Typography.Paragraph>
        {!locs.length && <Typography.Text type="secondary">No locations yet. Add them in Dropdown Master or on the records.</Typography.Text>}
        {locs.length > 0 && <Collapse items={items} size="small" defaultActiveKey={locs.length === 1 ? [locs[0]] : []} />}
      </Form>
    </Modal>
  );
}

export default function MEStatus() {
  return <AgentStatusPage title="ME Status" sub="ManageEngine agent state for every Windows and Linux asset, grouped by location. Status comes from Endpoint Central, matched by MAC, hostname or IP."
    base="/software-status" csvName="me-status" agentName="me" normalize={normalize} states={STATES} covered={['healthy', 'vulnerable', 'down', 'installed']} cells={CELLS}
    lastKey="last_contact" lastTitle="Last contact" Settings={Settings} />;
}
