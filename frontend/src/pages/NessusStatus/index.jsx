import { useCallback, useEffect, useState } from 'react';
import { Alert, App, Button, Form, Input, InputNumber, Modal, Popconfirm, Progress, Tag, Upload } from 'antd';
import { CheckOutlined, ClockCircleOutlined, CloseCircleFilled, ExclamationCircleFilled, UploadOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import api, { errMsg } from '../../api/client';
import AgentStatusPage from '../../components/AgentStatusPage';

const STATES = {
  installed: { label: 'Installed', cls: 'ok', icon: <CheckOutlined /> },
  not_installed: { label: 'Not installed', cls: 'bad', icon: <CloseCircleFilled style={{ fontSize: 11 }} /> },
  failed: { label: 'Check failed', cls: 'warn', icon: <ExclamationCircleFilled style={{ fontSize: 11 }} /> },
  not_checked: { label: 'Not checked', cls: 'idle', icon: <ClockCircleOutlined /> },
};
const CELLS = [
  { label: 'Installed', sub: 'agent present', states: ['installed'] },
  { label: 'Not installed', sub: 'needs install', states: ['not_installed'] },
  { label: 'Check failed', sub: 'could not reach', states: ['failed'] },
  { label: 'Not checked', sub: 'never verified', states: ['not_checked'] },
];
const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`;

/** Install settings. Linux assets are installed with Tenable's one-line command; Windows assets with the setup file uploaded here. */
function Settings({ open, onClose }) {
  const { message } = App.useApp(); const [form] = Form.useForm(); const [cfg, setCfg] = useState(null);
  const [busy, setBusy] = useState(false); const [pct, setPct] = useState(null);
  const load = useCallback((fill) => api.get('/nessus-status/config').then((r) => { setCfg(r.data); if (fill) form.setFieldsValue({ ...r.data, linking_key: '' }); }).catch((e) => message.error(errMsg(e))), [form, message]);
  useEffect(() => { if (open) load(true); }, [open, load]);
  const save = async () => { try { await api.put('/nessus-status/config', await form.validateFields()); message.success('Saved'); onClose(); } catch (e) { if (!e.errorFields) message.error(errMsg(e)); } };

  const upload = async (file) => {
    setBusy(true); setPct(0);
    try {
      const fd = new FormData(); fd.append('file', file);
      const r = await api.post('/nessus-status/windows-installer', fd, { timeout: 0, onUploadProgress: (e) => e.total && setPct(Math.round((e.loaded * 100) / e.total)) });
      message.success(`Uploaded ${r.data.name}. New Windows installs use it.`); load(false);
    } catch (e) { message.error(errMsg(e)); } finally { setBusy(false); setPct(null); }
  };
  const remove = async () => { try { await api.delete('/nessus-status/windows-installer'); message.success('Setup file removed'); load(false); } catch (e) { message.error(errMsg(e)); } };
  const file = cfg?.windows_installer;

  return (
    <Modal open={open} title="Nessus install settings" width={640} onCancel={onClose} onOk={save} okText="Save" destroyOnClose forceRender>
      <Form form={form} layout="vertical" style={{ maxHeight: '68vh', overflow: 'auto', paddingRight: 8 }}>
        <Alert type="info" showIcon style={{ marginBottom: 16 }} message="Windows and Linux assets only"
          description="The agent is not installed on VMware ESXi or Proxmox VE hosts, or on appliances. Linux assets are installed with Tenable's one-line command, run on the asset (curl is installed first when it is missing); it installs the agent and links it with the key and group below. Windows assets are installed from the setup file below." />

        <Form.Item label="Windows setup file (.msi or .exe)" extra="One file for every location. When Tenable releases a new version, upload it here: it replaces this file and is used for every new Windows install.">
          {file ? (
            <div style={{ marginBottom: 8 }}>
              <b>{file.name}</b> <Tag>{(file.type || 'msi').toUpperCase()}</Tag>{file.version && <Tag color="blue">version {file.version}</Tag>}
              <div style={{ color: 'var(--muted)', fontSize: 12 }}>{mb(file.size)} · uploaded {dayjs(file.uploaded_at).format('YYYY-MM-DD HH:mm')}{file.uploaded_by ? ` by ${file.uploaded_by}` : ''}</div>
              <div style={{ color: 'var(--faint)', fontSize: 12 }} title={file.sha256}>SHA-256 {file.sha256.slice(0, 24)}…</div>
            </div>
          ) : cfg?.windows_installer_legacy ? (
            <Alert type="warning" showIcon style={{ marginBottom: 8 }} message="Using a file set earlier on the server" description={<>{cfg.windows_installer_legacy}<br />Upload the setup file to replace it.</>} />
          ) : (
            <Alert type="warning" showIcon style={{ marginBottom: 8 }} message="No setup file uploaded yet" description="Installs on Windows assets are blocked until you upload one." />
          )}
          <span style={{ display: 'inline-flex', gap: 8, alignItems: 'center' }}>
            <Upload accept=".msi,.exe" showUploadList={false} disabled={busy} beforeUpload={(f) => { upload(f); return false; }}>
              <Button icon={<UploadOutlined />} loading={busy}>{file ? 'Upload a new version' : 'Upload setup file'}</Button>
            </Upload>
            {file && <Popconfirm title="Remove the setup file?" description="Windows installs are blocked until a new one is uploaded." okText="Remove" okButtonProps={{ danger: true }} onConfirm={remove}><Button danger type="link">Remove</Button></Popconfirm>}
          </span>
          {pct !== null && <Progress percent={pct} size="small" style={{ marginTop: 8 }} />}
        </Form.Item>

        <Form.Item name="linking_key" label="Linking key" extra={cfg?.has_linking_key ? 'A key is stored. Type to replace it. Used for Linux (the X-Key of Tenable\'s command) and Windows.' : 'Paste only the key (letters and digits), not the whole command. Used for Linux (the X-Key of Tenable\'s command) and Windows.'}>
          <Input.Password autoComplete="new-password" />
        </Form.Item>
        <Form.Item name="groups" label="Agent group" extra="The agent joins this group in Tenable. Linux: the groups= of the command. Servers when left empty."><Input placeholder="Servers" /></Form.Item>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 140px', gap: '0 16px' }}>
          <Form.Item name="manager_host" label="Tenable manager host (Windows)" extra="sensor.cloud.tenable.com for Tenable cloud."><Input placeholder="sensor.cloud.tenable.com" /></Form.Item>
          <Form.Item name="manager_port" label="Port"><InputNumber min={1} max={65535} style={{ width: '100%' }} /></Form.Item>
        </div>
        <Form.Item name="windows_install_args" label="Installer arguments (for an .exe setup file)" extra="The switches that make the .exe install without asking questions, as its maker documents them. Not used for an .msi, which installs with /qn /norestart. An .exe is not installed until this is set."><Input placeholder="/quiet /norestart" /></Form.Item>
        <Form.Item name="windows_dest_dir" label="Default Windows destination folder" extra="The setup file is copied here, created on the box if missing. Can be changed per run."><Input placeholder="C:\Temp\NessusAgent" /></Form.Item>
        <Form.Item name="login_user_fields" label="Record fields holding the login username" extra="Comma-separated field keys or labels, tried in order on each asset's page."><Input /></Form.Item>
        <Form.Item name="login_pass_fields" label="Record fields holding the login password" extra="Password-type fields. Both Linux and Windows are reached over SSH (Windows needs the OpenSSH Server feature)."><Input /></Form.Item>
      </Form>
    </Modal>
  );
}

export default function NessusStatus() {
  return <AgentStatusPage title="Nessus Agent Status" sub="Which Windows and Linux assets run the agent, grouped by location." base="/nessus-status" csvName="nessus-agent-status" agentName="nessus"
    states={STATES} covered={['installed']} cells={CELLS} Settings={Settings} />;
}
