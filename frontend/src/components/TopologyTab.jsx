import { useMemo, useState } from 'react';
import { Button, Empty, Input, Table, Tooltip } from 'antd';
import { BuildOutlined, ClockCircleOutlined, CloudServerOutlined, DatabaseOutlined, LoadingOutlined, ThunderboltOutlined, WarningOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import { pager } from '../utils/pager';

/**
 * Topology tab of the VMware, Proxmox and Windows Hypervisor discovery pages: one row per discovery server (address, login, status, last discovery, VMs, model,
 * CPU / RAM / disk usage, uptime, schedule) that opens into its hosts (VMs by power state and the same figures per host). Data: GET /:type/topology.
 */
const WORDS = {
  vmware: { host: 'ESXi Host', on: 'Powered On', off: 'Powered Off', other: 'Suspended', model: 'Model', modelHelp: null },
  proxmox: { host: 'Node', on: 'Running', off: 'Stopped', other: 'Paused', model: 'CPU model', modelHelp: 'Proxmox does not report the hardware model of a node: this is its CPU model.' },
  hyperv: { host: 'Hyper-V Host', on: 'Running', off: 'Off', other: 'Paused / other', model: 'Model', modelHelp: null },
};
const STATUS = { idle: ['green', 'Idle'], running: ['blue', 'Running'], error: ['red', 'Error'], disabled: ['grey', 'Disabled'], never: ['grey', 'Never run'] };
const BAD_HOST = /disconnected|not.?responding|offline|unknown/i;

const usageColor = (p) => (p >= 90 ? '#e5484d' : p >= 70 ? '#fa8c16' : '#3fa516');
const uptimeText = (s) => {
  if (s === null || s === undefined) return null;
  const d = Math.floor(s / 86400); const h = Math.floor((s % 86400) / 3600); const m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
};
const cmp = (f) => (a, b) => (a[f] ?? -1) - (b[f] ?? -1);   // a figure that is missing sorts first

const Dash = () => <span className="topo-dash" aria-label="no data">—</span>;
const Pill = ({ tone, children, icon }) => <span className={`topo-pill ${tone}`}>{icon}{children}</span>;

/** An icon, an optional label, a thin bar and the percentage; red from 90%, orange from 70%. */
function Usage({ pct, icon, label, name }) {
  if (pct === null || pct === undefined) return <Dash />;
  const c = usageColor(pct);
  return (
    <span className="topo-usage" role="img" aria-label={`${name || label || 'Usage'} ${pct}%`}>
      <span className="topo-ico" style={{ color: icon.color }}>{icon.node}</span>{label && <span className="topo-usage-l">{label}</span>}
      <span className="topo-bar"><span style={{ width: `${pct}%`, background: c }} /></span><b style={{ color: c }}>{pct}%</b>
    </span>
  );
}
const ICON = { cpu: { node: <ThunderboltOutlined />, color: '#faad14' }, ram: { node: <BuildOutlined />, color: '#1677ff' }, disk: { node: <DatabaseOutlined />, color: '#9254de' } };

const Count = ({ n, tone }) => (n > 0 ? <span className={`chip ${tone}`}>{n}</span> : <span className="topo-zero">0</span>);
const Model = ({ v, vendor }) => (v ? <Tooltip title={vendor ? `${vendor} ${v}` : v}><span className="topo-model">{v}</span></Tooltip> : <Dash />);
const Uptime = ({ s }) => (s === null || s === undefined ? <Dash /> : <span className="topo-usage"><ClockCircleOutlined style={{ color: '#3fa516' }} />{uptimeText(s)}</span>);

export default function TopologyTab({ type, data }) {
  const W = WORDS[type]; const servers = data.servers || [];
  const [q, setQ] = useState(''); const [open, setOpen] = useState(() => (servers.length <= 3 ? servers.map((s) => s.id) : []));
  const [shut, setShut] = useState([]);   // servers the user closed while the current search text stands; the search does not open them again
  const rows = useMemo(() => {
    const t = q.trim().toLowerCase();
    return !t ? servers : servers.filter((s) => [s.name, s.host, s.username, s.model].some((x) => String(x || '').toLowerCase().includes(t)) || s.host_list.some((c) => String(c.name).toLowerCase().includes(t)));
  }, [servers, q]);
  // A search that matches a host (and not the server itself) opens that server, so the host is in view.
  const hit = useMemo(() => {
    const t = q.trim().toLowerCase();
    return t ? rows.filter((s) => s.host_list.some((c) => String(c.name).toLowerCase().includes(t))).map((s) => s.id) : [];
  }, [rows, q]);
  const expanded = [...new Set([...open, ...hit])].filter((k) => !shut.includes(k));
  // A new search (not just a stray space) forgets what was closed, so it opens its own hits again.
  const search = (e) => { const v = e.target.value; if (v.trim().toLowerCase() !== q.trim().toLowerCase()) setShut([]); setQ(v); };
  const toggle = (isOpen, s) => {
    setOpen((o) => (isOpen ? [...new Set([...o, s.id])] : o.filter((k) => k !== s.id)));
    setShut((c) => (isOpen ? c.filter((k) => k !== s.id) : [...new Set([...c, s.id])]));
  };
  const totals = useMemo(() => ({ hosts: servers.reduce((a, s) => a + s.hosts, 0), vms: servers.reduce((a, s) => a + s.vms, 0) }), [servers]);
  const sched = data.schedule || {};

  const hostCols = [
    { title: W.host, key: 'name', sorter: (a, b) => String(a.name).localeCompare(String(b.name), 'en', { numeric: true }),
      render: (_, h) => (
        <span className="topo-server"><CloudServerOutlined style={{ color: h.unplaced ? 'var(--muted)' : h.state && BAD_HOST.test(h.state) ? '#e5484d' : h.state ? '#3fa516' : 'var(--muted)' }} />
          <span><span className="topo-host">{h.name}</span>{(h.cluster || (h.state && BAD_HOST.test(h.state))) && <span className="topo-name">{[h.cluster && `cluster ${h.cluster}`, h.state && BAD_HOST.test(h.state) && String(h.state).replace(/_/g, ' ').toLowerCase()].filter(Boolean).join(' · ')}</span>}</span></span>) },
    { title: 'VMs', dataIndex: 'vms', sorter: cmp('vms'), width: 70, render: (v) => <b>{v}</b> },
    { title: W.on, dataIndex: 'on', sorter: cmp('on'), render: (v) => <Count n={v} tone="green" /> },
    { title: W.off, dataIndex: 'off', sorter: cmp('off'), render: (v) => <Count n={v} tone="orange" /> },
    { title: W.other, dataIndex: 'other', sorter: cmp('other'), render: (v) => <Count n={v} tone="grey" /> },
    { title: W.modelHelp ? <Tooltip title={W.modelHelp}><span style={{ cursor: 'help', borderBottom: '1px dotted var(--muted)' }}>{W.model}</span></Tooltip> : W.model, dataIndex: 'model', render: (v, h) => <Model v={v} vendor={h.vendor} /> },
    { title: 'CPU', dataIndex: 'cpu_pct', sorter: cmp('cpu_pct'), render: (v) => <Usage pct={v} icon={ICON.cpu} name="CPU" /> },
    { title: 'RAM', dataIndex: 'mem_pct', sorter: cmp('mem_pct'), render: (v) => <Usage pct={v} icon={ICON.ram} name="RAM" /> },
    { title: 'Disk', dataIndex: 'disk_pct', sorter: cmp('disk_pct'), render: (v) => <Usage pct={v} icon={ICON.disk} name="Disk" /> },
    { title: 'Uptime', dataIndex: 'uptime_s', sorter: cmp('uptime_s'), render: (v) => <Uptime s={v} /> },
  ];

  const cols = [
    { title: 'Server', key: 'server', sorter: (a, b) => String(a.name).localeCompare(String(b.name), 'en', { numeric: true }),
      render: (_, s) => <span className="topo-server"><CloudServerOutlined style={{ color: s.enabled ? '#3fa516' : 'var(--muted)', fontSize: 16 }} /><span><span className="topo-host">{s.host}</span>{s.name && s.name !== s.host && <span className="topo-name">{s.name}</span>}</span></span> },
    { title: 'User', dataIndex: 'username', render: (v) => v || <Dash /> },
    { title: 'Port', dataIndex: 'port', render: (v) => v ?? <Dash /> },
    { title: 'Status', key: 'status', sorter: (a, b) => String(a.status).localeCompare(String(b.status)),
      render: (_, s) => { const [tone, label] = STATUS[s.status] || ['grey', s.status];
        const pill = <Pill tone={tone} icon={s.status === 'running' ? <LoadingOutlined spin /> : null}>{label}</Pill>;
        return <span className="topo-status">{s.error && s.status === 'error' ? <Tooltip title={s.error}><span style={{ cursor: 'help' }}>{pill}</span></Tooltip> : pill}
          {s.note && <Tooltip title={s.note}><WarningOutlined className="topo-warn" aria-label="Warning" /></Tooltip>}</span>; } },
    { title: 'Last discovery', dataIndex: 'last_discovery_at', sorter: (a, b) => new Date(a.last_discovery_at || 0) - new Date(b.last_discovery_at || 0), render: (v) => (v ? <span className="topo-when">{dayjs(v).format('M/D/YYYY, h:mm:ss A')}</span> : <span className="topo-dash">Never</span>) },
    { title: 'Hosts', dataIndex: 'hosts', sorter: cmp('hosts'), width: 70 },
    { title: 'VMs', dataIndex: 'vms', sorter: cmp('vms'), width: 70, render: (v) => <b>{v}</b> },
    { title: W.modelHelp ? <Tooltip title={W.modelHelp}><span style={{ cursor: 'help', borderBottom: '1px dotted var(--muted)' }}>{W.model}</span></Tooltip> : W.model, dataIndex: 'model', render: (v) => <Model v={v} /> },
    { title: 'CPU', dataIndex: 'cpu_pct', sorter: cmp('cpu_pct'), render: (v) => <Usage pct={v} icon={ICON.cpu} label="CPU" /> },
    { title: 'RAM', dataIndex: 'mem_pct', sorter: cmp('mem_pct'), render: (v) => <Usage pct={v} icon={ICON.ram} label="RAM" /> },
    { title: 'Disk', dataIndex: 'disk_pct', sorter: cmp('disk_pct'), render: (v) => <Usage pct={v} icon={ICON.disk} label="Disk" /> },
    { title: 'Uptime', dataIndex: 'uptime_s', sorter: cmp('uptime_s'), render: (v) => <Uptime s={v} /> },
    { title: 'Schedule', key: 'schedule', render: (_, s) => (s.enabled === false ? <Tooltip title="This server is switched off, so automatic discovery skips it. Switch it on under Servers."><span><Pill tone="grey">Not scheduled</Pill></span></Tooltip>
      : sched.enabled && sched.interval_minutes ? <Pill tone="blue">Every {sched.interval_minutes} min</Pill> : <Tooltip title="Automatic discovery is off: run it with the Run discovery button, or turn it on under Servers."><span><Pill tone="grey">Manual</Pill></span></Tooltip>) },
  ];

  if (!servers.length) return <Empty description="No discovery servers yet. They are added from Virtual Env. Records, or on the Servers tab." />;
  return (
    <div className="topo">
      <div className="toolbar">
        <Input.Search allowClear placeholder="Search server, address, user, host or model" style={{ width: 320 }} onChange={search} />
        <Button onClick={() => { setOpen(rows.filter((s) => s.host_list.length).map((s) => s.id)); setShut([]); }}>Expand all</Button>
        <Button onClick={() => { setOpen([]); setShut(rows.map((s) => s.id)); }}>Collapse all</Button>
        <div className="grow" />
        <span className="topo-dash" style={{ fontSize: 12 }}>{q ? `${rows.length} of ${servers.length}` : servers.length} server{servers.length === 1 ? '' : 's'} · {totals.hosts} {totals.hosts === 1 ? 'host' : 'hosts'} · {totals.vms} VMs</span>
      </div>
      <Table rowKey="id" size="small" dataSource={rows} columns={cols} pagination={pager(20, rows.length)} scroll={{ x: 'max-content' }} locale={{ emptyText: 'No server matches the search' }}
        expandable={{ expandedRowKeys: expanded, onExpand: toggle, rowExpandable: (s) => s.host_list.length > 0,
          expandedRowRender: (s) => <Table className="topo-inner" rowKey={(_, i) => i} size="small" dataSource={s.host_list} columns={hostCols} pagination={pager(25, s.host_list.length)} scroll={{ x: 'max-content' }} /> }} />
    </div>
  );
}
