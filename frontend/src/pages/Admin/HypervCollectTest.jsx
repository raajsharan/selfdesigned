import { useState } from 'react';
import { Alert, App, Button, Descriptions, Form, Input, Table, Tag } from 'antd';
import { PlayCircleOutlined } from '@ant-design/icons';
import api, { errMsg } from '../../api/client';
import PageHeader from '../../components/PageHeader';

// Msvm_ComputerSystem.EnabledState
const VM_STATES = { 2: 'Running', 3: 'Off', 6: 'Saved', 9: 'Paused', 32768: 'Paused', 32769: 'Saved' };
const dash = (v) => (v === null || v === undefined || v === '' ? '-' : v);

/**
 * Reads ONE Hyper-V host over WMI / DCOM (no WinRM, no Ansible) and shows what came back: host details, disks and the names of its VMs.
 * It stores nothing and the login typed here is used for this request only. Use it to check that a host can be reached before adding it as a server.
 */
export default function HypervCollectTest() {
  const { message } = App.useApp();
  const [running, setRunning] = useState(false);
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);

  const onFinish = async (values) => {
    setRunning(true); setData(null); setError(null);
    try {
      const { data: r } = await api.post('/hyperv-collect-test/collect', values, { timeout: 150000 });
      setData(r.data);
      message.success('Collected the host details');
    } catch (e) {
      setError(errMsg(e));
    } finally { setRunning(false); }
  };

  const host = data?.Host;
  const vms = Array.isArray(data?.VMs) ? data.VMs : [];
  const disks = Array.isArray(host?.Disks) ? host.Disks : [];

  return (
    <div className="page">
      <PageHeader title="Hyper-V Collect Test"
        sub="Reads one Hyper-V host over WMI (DCOM, no WinRM) and shows the result. Nothing is stored, and the login is used for this request only." />
      <div className="card" style={{ padding: 16 }}>
        <Form layout="inline" onFinish={onFinish} initialValues={{ username: 'Administrator' }} style={{ rowGap: 8, marginBottom: 12 }}>
          <Form.Item name="host" rules={[{ required: true, message: 'Host required' }]}>
            <Input placeholder="Host name or IP" style={{ width: 210 }} maxLength={253} aria-label="Host name or IP" />
          </Form.Item>
          <Form.Item name="username" rules={[{ required: true, message: 'User required' }]}>
            <Input placeholder="User name" style={{ width: 180 }} maxLength={128} aria-label="User name" />
          </Form.Item>
          <Form.Item name="domain" rules={[{ pattern: /^[A-Za-z0-9._-]{1,128}$/, message: 'Letters, digits, . _ - only' }]}>
            <Input placeholder="Domain (optional)" style={{ width: 180 }} maxLength={128} aria-label="Domain" />
          </Form.Item>
          <Form.Item name="password" rules={[{ required: true, message: 'Password required' }]}>
            <Input.Password placeholder="Password" autoComplete="off" style={{ width: 200 }} maxLength={256} aria-label="Password" />
          </Form.Item>
          <Button type="primary" htmlType="submit" icon={<PlayCircleOutlined />} loading={running}>Collect</Button>
        </Form>
        <div style={{ color: 'var(--faint)', fontSize: 12 }}>
          The server needs TCP 135 and the dynamic RPC ports open to the host, and an account that may use WMI there (an administrator).
          A large host can take a minute or two.
        </div>

        {error && <Alert style={{ marginTop: 16 }} type="error" showIcon message="Collection failed" description={error} />}

        {host && (
          <div style={{ marginTop: 16, display: 'grid', gap: 16 }}>
            <Descriptions size="small" bordered title="Host" column={{ xs: 1, md: 2, xl: 3 }}>
              <Descriptions.Item label="Host name">{dash(host.Hostname)}</Descriptions.Item>
              <Descriptions.Item label="IP address">{dash(host.IPAddress)}</Descriptions.Item>
              <Descriptions.Item label="Manufacturer / model">{dash([host.Manufacturer, host.Model].filter(Boolean).join(' '))}</Descriptions.Item>
              <Descriptions.Item label="Serial number">{dash(host.SerialNumber)}</Descriptions.Item>
              <Descriptions.Item label="Operating system">{dash(host.OS)}{host.OSVersion ? ` (${host.OSVersion})` : ''}</Descriptions.Item>
              <Descriptions.Item label="CPU">{dash(host.CPU)}{host.CPUCount ? ` × ${host.CPUCount} logical` : ''}</Descriptions.Item>
              <Descriptions.Item label="Memory">{host.RAMTotalGB != null ? `${host.RAMTotalGB} GB (${dash(host.RAMUsedPercent)}% used)` : '-'}</Descriptions.Item>
              <Descriptions.Item label="Collected">{dash(data.CollectionTime)}</Descriptions.Item>
            </Descriptions>
            <Table size="small" rowKey={(r, i) => `${r.Drive}-${i}`} pagination={false} dataSource={disks} title={() => 'Disks'}
              locale={{ emptyText: 'The host reported no disks' }}
              columns={[
                { title: 'Drive', dataIndex: 'Drive' },
                { title: 'Total GB', dataIndex: 'TotalGB' },
                { title: 'Free GB', dataIndex: 'FreeGB' },
                { title: 'Used %', dataIndex: 'UsedPercent' },
              ]} />
            <Table size="small" rowKey={(r, i) => `${r.VMID}-${i}`} pagination={{ pageSize: 20, showSizeChanger: false }} dataSource={vms}
              title={() => `Virtual machines (${data.VMCount ?? vms.length})`}
              locale={{ emptyText: 'No virtual machines on this host' }}
              columns={[
                { title: 'VM name', dataIndex: 'VMName' },
                { title: 'VM ID', dataIndex: 'VMID' },
                { title: 'State', dataIndex: 'State', render: (v) => <Tag color={v === 2 ? 'green' : 'default'}>{VM_STATES[v] || dash(v)}</Tag> },
              ]} />
            <details><summary>Raw answer</summary><pre style={{ maxHeight: 360, overflow: 'auto' }}>{JSON.stringify(data, null, 2)}</pre></details>
          </div>
        )}
      </div>
    </div>
  );
}
