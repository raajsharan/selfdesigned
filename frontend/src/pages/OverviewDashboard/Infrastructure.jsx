// Infrastructure view: the VMs discovery found on VMware, Proxmox and Hyper-V. New VMs, the states they are in, the hosts and the operating systems.
import { Badge, Card, Col, Empty, Row, Space, Table, Tag, Tooltip, Typography } from 'antd';
import {
  CloudServerOutlined, DeploymentUnitOutlined, LinuxOutlined, PauseCircleOutlined, PlayCircleOutlined, PoweroffOutlined, QuestionCircleOutlined, RocketOutlined, WindowsOutlined,
} from '@ant-design/icons';
import { DonutChart } from './charts.jsx';
import { CardTitle, Expandable, MiniBar, SplitBar, StatCard, StatGrid } from './kit.jsx';
import { ELSE_NAME, OS_COLOR, OS_PALETTE, ago, int, osKind, osLabel } from './helpers';

const C = { on: '#52c41a', off: '#ff7a45', paused: '#faad14', saved: '#8c8c8c' };
// What each platform calls its states, and the colour and icon of its card.
const WORDS = {
  vmware: { on: 'Powered on', off: 'Powered off', paused: 'Suspended / other', color: '#722ed1', bg: 'rgba(114,46,209,0.12)' },
  proxmox: { on: 'Running', off: 'Stopped', paused: 'Paused / other', color: '#1677ff', bg: 'rgba(22,119,255,0.12)' },
  hyperv: { on: 'Running', off: 'Off', paused: 'Paused / other', saved: 'Saved', color: '#eb2f96', bg: 'rgba(235,47,150,0.12)' },
};
const TAG = { vmware: 'purple', proxmox: 'blue', hyperv: 'magenta' };
const ORDER = ['vmware', 'proxmox', 'hyperv'];

function OsIcon({ os }) {
  const k = osKind(os); const style = { color: OS_COLOR[k] };
  return k === 'windows' ? <WindowsOutlined style={style} /> : k === 'linux' ? <LinuxOutlined style={style} /> : <QuestionCircleOutlined style={style} />;
}

function NewVms({ rows, days }) {
  return (
    <Card className="ov-card" title={<CardTitle icon={<RocketOutlined />} color="#d46b08" bg="rgba(250,140,22,0.14)" title="New VMs"
      sub={`VMs discovery first saw in the last ${days} days (the first discovery of a server is not counted as new)`} />}
      extra={<Badge count={rows.length} showZero overflowCount={999} color={rows.length ? '#fa8c16' : '#8c8c8c'} />}>
      <Table size="small" rowKey={(r) => `${r.platform}-${r.id}`} dataSource={rows} rowClassName="ov-row" scroll={{ x: 'max-content' }}
        pagination={rows.length > 5 ? { pageSize: 5, size: 'small', showSizeChanger: false } : false} locale={{ emptyText: `No new VMs in the last ${days} days` }}
        columns={[
          { title: 'Platform', dataIndex: 'label', width: 100, render: (v, r) => <Tag color={TAG[r.platform]}>{v}</Tag> },
          { title: 'VM', dataIndex: 'name', render: (v) => <Typography.Text strong>{v || '—'}</Typography.Text> },
          { title: 'IP address', dataIndex: 'ip', render: (v) => v || '—' },
          { title: 'OS', dataIndex: 'os', render: (v) => <span className="ov-os"><OsIcon os={v} />{osLabel(v) || '—'}</span> },
          { title: 'Host', dataIndex: 'host', render: (v) => v || '—' },
          { title: 'Server', dataIndex: 'server', render: (v) => v || '—' },
          { title: 'First seen', dataIndex: 'first_seen', align: 'right', render: (v) => <Tooltip title={new Date(v).toLocaleString()}>{ago(v)}</Tooltip> },
        ]} />
    </Card>
  );
}

function HostTable({ p, w }) {
  const max = p.by_host.reduce((m, h) => Math.max(m, h.total), 0);
  const columns = [
    { title: p.host_label, dataIndex: 'name', ellipsis: true, render: (v) => <Typography.Text strong>{v}</Typography.Text> },
    { title: 'VMs', dataIndex: 'total', align: 'right', width: 70, sorter: (a, b) => a.total - b.total, defaultSortOrder: 'descend', render: (v) => int(v) },
    { title: 'Spread', key: 'bar', width: 150, render: (_, h) => (
      <span className="ov-pair"><MiniBar count={h.total} max={max} color={w.color} width={40} />
        <SplitBar total={h.total} width={80} segments={[{ value: h.on, color: C.on, label: w.on }, { value: h.off, color: C.off, label: w.off }, { value: h.paused, color: C.paused, label: w.paused }, { value: h.saved, color: C.saved, label: w.saved || 'Saved' }]} /></span>
    ) },
    { title: w.on, dataIndex: 'on', align: 'right', width: 100, render: (v) => <Typography.Text style={{ color: C.on }}>{int(v)}</Typography.Text> },
    { title: w.off, dataIndex: 'off', align: 'right', width: 100, render: (v) => <Typography.Text style={{ color: C.off }}>{int(v)}</Typography.Text> },
    { title: w.paused, dataIndex: 'paused', align: 'right', width: 120, render: (v) => (v ? <Typography.Text style={{ color: C.paused }}>{int(v)}</Typography.Text> : <Typography.Text type="secondary">0</Typography.Text>) },
  ];
  if (w.saved) columns.push({ title: w.saved, dataIndex: 'saved', align: 'right', width: 80, render: (v) => (v ? int(v) : <Typography.Text type="secondary">0</Typography.Text>) });
  if (p.platform === 'proxmox') columns.push({ title: 'QEMU / LXC', key: 'ql', align: 'right', width: 110, render: (_, h) => `${int(h.qemu)} / ${int(h.lxc)}` });
  return <Table size="small" rowKey="name" dataSource={p.by_host} columns={columns} rowClassName="ov-row" scroll={{ x: 'max-content' }} pagination={p.by_host.length > 10 ? { pageSize: 10, size: 'small', showSizeChanger: false } : false} locale={{ emptyText: 'No hosts yet' }} />;
}

/** The OS rows with the VMs of the operating systems the server did not list as one "Everything else" row, so the table adds up to the VM total. */
const withRest = (rows, other) => (other > 0 ? [...rows, { name: ELSE_NAME, n: other }] : rows);

function OsTable({ rows, color }) {
  const total = rows.reduce((s, r) => s + r.n, 0); const max = rows.reduce((m, r) => Math.max(m, r.n), 0);
  return (
    <Table size="small" rowKey="name" dataSource={rows} rowClassName="ov-row" pagination={rows.length > 8 ? { pageSize: 8, size: 'small', showSizeChanger: false } : false} locale={{ emptyText: 'No VMs yet' }}
      columns={[
        { title: 'Operating system', dataIndex: 'name', ellipsis: true, render: (v) => (v === ELSE_NAME ? <span className="ov-os"><QuestionCircleOutlined style={{ color: OS_COLOR.other }} />{v}</span> : <span className="ov-os"><OsIcon os={v} />{osLabel(v)}</span>) },
        { title: 'VMs', dataIndex: 'n', align: 'right', width: 80, render: (v) => int(v) },
        { title: 'Share', dataIndex: 'n', width: 140, render: (v) => <span className="ov-pair"><MiniBar count={v} max={max} color={color} width={60} /><Typography.Text type="secondary" style={{ fontSize: 12 }}>{total ? `${((v / total) * 100).toFixed(1).replace(/\.0$/, '')}%` : '—'}</Typography.Text></span> },
      ]} />
  );
}

function PlatformCard({ p, index }) {
  const w = WORDS[p.platform]; const s = p.servers;
  const sub = `${int(s.total)} ${s.total === 1 ? 'server' : 'servers'} · ${int(s.enabled)} switched on${s.with_errors ? ` · ${int(s.with_errors)} with an error` : ''}${s.last_discovery_at ? ` · last discovery ${ago(s.last_discovery_at)}` : ''}`;
  return (
    <Card className="ov-card" style={{ animationDelay: `${index * 80}ms` }} title={<CardTitle icon={<CloudServerOutlined />} color={w.color} bg={w.bg} title={`${p.label} · ${int(p.total)} VMs`} sub={sub} />}
      extra={s.with_errors ? <Tag color="error">{int(s.with_errors)} with an error</Tag> : null}>
      <StatGrid min={130} gap={12} style={{ marginBottom: 16 }}>
        <StatCard icon={<PlayCircleOutlined />} color={C.on} bg="rgba(82,196,26,0.12)" title={w.on} value={p.on} />
        <StatCard icon={<PoweroffOutlined />} color={C.off} bg="rgba(255,122,69,0.12)" title={w.off} value={p.off} />
        <StatCard icon={<PauseCircleOutlined />} color={C.paused} bg="rgba(250,173,20,0.14)" title={w.paused} value={p.paused} />
        {w.saved && <StatCard icon={<DeploymentUnitOutlined />} color={C.saved} bg="rgba(140,140,140,0.14)" title={w.saved} value={p.saved} />}
      </StatGrid>
      {p.platform === 'proxmox' && <p className="ov-chart-note" style={{ marginBottom: 12 }}>{int(p.qemu)} QEMU virtual machines and {int(p.lxc)} LXC containers. Templates are not counted.</p>}
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        <Expandable title={`By ${p.host_label}`} extra={<Typography.Text type="secondary" style={{ fontSize: 12 }}>{int(p.by_host.length)}</Typography.Text>} index={index}><HostTable p={p} w={w} /></Expandable>
        <Expandable title="Operating systems" defaultOpen={false} extra={<Typography.Text type="secondary" style={{ fontSize: 12 }}>{int(p.by_os.length)}</Typography.Text>} index={index}><OsTable rows={withRest(p.by_os, p.by_os_other)} color={w.color} /></Expandable>
      </Space>
    </Card>
  );
}

export default function Infrastructure({ data, chartTheme }) {
  const list = ORDER.map((k) => data.platforms[k]).filter(Boolean);
  if (!list.length) return <Card className="ov-card"><Empty description="No discovery page is open to you" /></Card>;
  const sum = (k) => list.reduce((s, p) => s + (p[k] || 0), 0);
  // The operating systems of every platform in one list (names are summed), the eight largest as slices.
  const merged = new Map(); list.forEach((p) => p.by_os.forEach((o) => { const k = osLabel(o.name); merged.set(k, (merged.get(k) || 0) + o.n); }));
  const named = [...merged].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));
  // plus the VMs of the operating systems beyond the 30 each platform lists (by_os_other): everything is counted, so the donut adds up to Total VMs
  const rest = sum('by_os_other');
  const osRows = withRest(named, rest);
  const restOfNamed = named.slice(8).reduce((s, r) => s + r.n, 0) + rest;
  const slices = named.length > 8 || rest > 0 ? [...named.slice(0, 8), { name: ELSE_NAME, n: restOfNamed }] : named;
  return (
    <div>
      <NewVms rows={data.new_vms} days={data.new_vm_days} />

      <StatGrid min={150} style={{ marginTop: 24 }}>
        <StatCard icon={<CloudServerOutlined />} color="#1677ff" bg="rgba(22,119,255,0.12)" title="Total VMs" value={sum('total')} index={0} />
        <StatCard icon={<PlayCircleOutlined />} color={C.on} bg="rgba(82,196,26,0.12)" title="Running / powered on" value={sum('on')} index={1} />
        <StatCard icon={<PoweroffOutlined />} color={C.off} bg="rgba(255,122,69,0.12)" title="Stopped / powered off" value={sum('off')} index={2} />
        <StatCard icon={<PauseCircleOutlined />} color={C.paused} bg="rgba(250,173,20,0.14)" title="Paused, suspended or saved" value={sum('paused') + sum('saved')} index={3} />
        {list.map((p, i) => <StatCard key={p.platform} icon={<CloudServerOutlined />} color={WORDS[p.platform].color} bg={WORDS[p.platform].bg} title={`${p.label} VMs`} value={p.total} index={4 + i} />)}
      </StatGrid>

      <Card className="ov-card ov-gap" title={<CardTitle icon={<DeploymentUnitOutlined />} color="#0e7490" bg="rgba(6,182,212,0.14)" title="Operating systems across all platforms" sub="Discovered VMs by guest operating system" />}>
        <Row gutter={[24, 16]} align="middle">
          <Col xs={24} lg={10}><DonutChart rows={slices} colors={OS_PALETTE} theme={chartTheme} centerLabel="VMs" noun="VMs" height={280} /></Col>
          <Col xs={24} lg={14}><OsTable rows={osRows} color="#13a8a8" /></Col>
        </Row>
      </Card>

      <Row gutter={[16, 16]} className="ov-gap">
        {list.map((p, i) => <Col key={p.platform} xs={24}><PlatformCard p={p} index={i} /></Col>)}
      </Row>
    </div>
  );
}
