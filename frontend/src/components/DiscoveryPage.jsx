import { useCallback, useEffect, useState } from 'react';
import { Alert, App, Button, Input, InputNumber, Popconfirm, Popover, Select, Space, Switch, Table, Tabs, Tag, Tooltip } from 'antd';
import { CheckCircleOutlined, CloseCircleOutlined, CloudSyncOutlined, DownloadOutlined, PlusOutlined, ReloadOutlined, SearchOutlined, SyncOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import api, { download, errMsg } from '../api/client';
import { useAuth } from '../context/AuthContext';
import PageHeader, { Stat } from './PageHeader';
import useServerTable from './useServerTable';
import AddToInventoryModal from './AddToInventoryModal';
import DiscoveryDashboard from './DiscoveryDashboard';
import TopologyTab from './TopologyTab';
import CrudTable from './CrudTable';
import { pager } from '../utils/pager';
import { usePages } from '../context/PagesContext';

const SERVER_FIELDS = {
  vmware: [{ name: 'name', label: 'Name', required: true }, { name: 'host', label: 'vCenter / ESXi host', required: true, help: 'Hostname or IP, without https://' }, { name: 'username', label: 'Username', required: true },
    { name: 'password', label: 'Password', type: 'password', required: true }, { name: 'verify_ssl', label: 'Verify TLS certificate', type: 'bool', default: true },
    { name: 'is_standalone_esxi', label: 'Standalone ESXi (not managed by vCenter)', type: 'bool', default: false }, { name: 'enabled', label: 'Enabled', type: 'bool', default: true }],
  proxmox: [{ name: 'name', label: 'Name', required: true }, { name: 'host', label: 'Proxmox host', required: true, help: 'Any cluster node, or a Proxmox Datacenter Manager. Hostname or IP, without https://' }, { name: 'port', label: 'Port', type: 'number', default: 8006, help: '8006 for Proxmox VE, 8443 for a Proxmox Datacenter Manager' },
    { name: 'username', label: 'Username', help: 'e.g. root. Required unless an API token is entered below.', max: 128 },
    { name: 'realm', label: 'Realm', type: 'select', required: true, default: 'pam', options: [{ value: 'pam', label: 'PAM (Linux)' }, { value: 'pve', label: 'Proxmox VE' }, { value: 'ad', label: 'Active Directory' }, { value: 'ldap', label: 'LDAP' }] },
    { name: 'password', label: 'Password', type: 'password', help: 'Required unless an API token is entered below.' },
    { name: 'token_id', label: 'API token ID (optional, overrides the password)', help: 'Format: user@realm!tokenid', max: 255 }, { name: 'token_secret', label: 'API token secret', type: 'password' },
    { name: 'verify_ssl', label: 'Verify TLS certificate', type: 'bool', default: true }, { name: 'enabled', label: 'Enabled', type: 'bool', default: true }],
  hyperv: [{ name: 'name', label: 'Name', required: true }, { name: 'host', label: 'Hyper-V host', required: true, help: 'Hostname or IP, without https://. The host needs OpenSSH Server and the Hyper-V PowerShell module.' },
    { name: 'username', label: 'Username', required: true, help: 'An administrator of the host, e.g. Administrator or DOMAIN\\user', max: 128 }, { name: 'password', label: 'Password', type: 'password', required: true },
    { name: 'compat_mode', label: 'Compatibility mode (host has PowerShell older than 5.1)', type: 'bool', default: false,
      help: 'Reads the VMs without the Ansible Windows modules, which stop with "Ansible requires PowerShell v5.1" on an older host. It turns itself on when a host answers that. The host still needs PowerShell 3.0 or newer and the Hyper-V module. To fix it for good, install PowerShell 5.1 (Windows Management Framework 5.1) on the host, then turn this off.' },
    { name: 'collect_via', label: 'Collection method', type: 'select', required: true, default: 'ansible', options: [{ value: 'ansible', label: 'Ansible (SSH or WinRM)' }, { value: 'pwsh', label: 'PowerShell on this server (WinRM)' }],
      help: 'PowerShell reads the host with Invoke-Command over WinRM (port 5986 or 5985) and does not use Ansible, so "Ansible requires PowerShell v5.1" cannot happen; the host needs PowerShell 3.0 or newer and the Hyper-V module. It needs pwsh on the server that runs this tool (see the README).' },
    { name: 'enabled', label: 'Enabled', type: 'bool', default: true }],
};
const HOST_WORD = { vmware: 'Host', proxmox: 'Node', hyperv: 'Hyper-V host' };
const RECORD_RULE = { vmware: 'OS Type VMware ESXi or vCenter', proxmox: 'OS Type Proxmox', hyperv: 'OS Type Hyper-V (on Virtual Env. Records)' };
const OFF_WORD = { vmware: 'Powered off', proxmox: 'Stopped', hyperv: 'Off' };
/** "In inventory", with where it was found (the page, and whether it matched by MAC, IP or name) so it can be looked up there. */
function InvTag({ r }) {
  const { pages } = usePages();
  const title = r.inventory_page ? (pages.find((p) => p.slug === r.inventory_page) || {}).title || r.inventory_page : null;
  const by = { mac: 'MAC address', ip: 'IP address', name: 'name' }[r.inventory_by];
  const rec = r.inventory_name || r.inventory_ip ? ` as "${[r.inventory_name, r.inventory_ip && `(${r.inventory_ip})`].filter(Boolean).join(' ')}"` : '';   // the record it was matched to, so a wrong match can be seen
  return <Tooltip title={title ? `Found on "${title}"${rec}${by ? `, matched by ${by}` : ''}` : 'Found on a page you cannot open'}><Tag color="green" style={{ cursor: 'help' }}>In inventory</Tag></Tooltip>;
}
const stateTag = (s) => <Tag color={/on|run/i.test(s || '') && !/off/i.test(s || '') ? 'green' : /off|stop/i.test(s || '') ? 'default' : 'blue'}>{(s || 'unknown').replace('POWERED_', '').toLowerCase()}</Tag>;
const stateLabel = (v) => { const t = String(v).replace(/^POWERED_/, 'Powered ').replace(/_/g, ' ').toLowerCase(); return t.charAt(0).toUpperCase() + t.slice(1); };   // POWERED_ON -> Powered on, running -> Running

/** The first MAC address; a VM with more than one gets a "+N more" link that opens the rest in a popup next to it. */
function MacCell({ macs }) {
  const list = (macs || []).filter(Boolean);
  if (!list.length) return '-';
  const [first, ...rest] = list;
  return (
    <span className="mono">{first}{rest.length > 0 && (
      <Popover trigger="click" placement="right" title={`All MAC addresses (${list.length})`}
        content={<div className="mono" style={{ display: 'grid', gap: 4 }}>{list.map((m) => <span key={m}>{m}</span>)}</div>}>
        <a style={{ marginLeft: 8 }} onClick={(e) => e.stopPropagation()}>+{rest.length} more</a>
      </Popover>)}</span>
  );
}

// ---- The VM list of Proxmox and Hyper-V: the columns of the other Inventory Tool (VMware keeps its own).
const dash = (v) => (v === null || v === undefined || v === '' ? '-' : v);
const gbOf = (mb) => (mb ? Math.round(mb / 102.4) / 10 : '-');   // MB -> GB, one decimal
const diskOf = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? '-' : Math.round(Number(v) * 10) / 10);
const uptimeOf = (sec) => {
  if (sec === null || sec === undefined || sec === '' || !Number.isFinite(Number(sec))) return '-';
  const n = Number(sec); const d = Math.floor(n / 86400); const h = Math.floor((n % 86400) / 3600); const m = Math.floor((n % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
};
const whenOf = (v) => (v ? dayjs(v).format('D MMM YYYY') : '-');
const tagList = (v) => { const l = String(v || '').split(/[;,]/).map((x) => x.trim()).filter(Boolean); return l.length ? <span>{l.map((x) => <Tag key={x}>{x}</Tag>)}</span> : '-'; };
const proxmoxCols = (canWrite, add) => [
  { title: 'VMID', dataIndex: 'ref', width: 80 },
  { title: 'Name', dataIndex: 'name', render: (v) => <b>{v}</b>, ellipsis: true },
  { title: 'Hostname', dataIndex: 'guest_hostname', ellipsis: true, render: dash },
  { title: 'Type', dataIndex: 'vm_type', width: 80, render: (v) => (v ? <Tag color={v === 'lxc' ? 'purple' : 'blue'}>{String(v).toUpperCase()}</Tag> : '-') },
  { title: 'Node', dataIndex: 'host', render: dash },
  { title: 'Status', dataIndex: 'state', render: stateTag, width: 90 },
  { title: 'CPUs', dataIndex: 'cpu_count', width: 70, render: dash },
  { title: 'RAM (GB)', dataIndex: 'memory_mb', width: 90, render: gbOf },
  { title: 'Disk (GB)', dataIndex: 'disk_gb', width: 90, render: diskOf },
  { title: 'IPs', dataIndex: 'ip_address', render: dash },
  { title: 'MAC', dataIndex: 'mac_addresses', render: (v) => <MacCell macs={v} /> },
  { title: 'OS', dataIndex: 'os', ellipsis: true, render: dash },
  { title: 'Uptime', dataIndex: 'uptime_s', width: 90, render: uptimeOf },
  { title: 'Snapshots', dataIndex: 'snapshot_count', width: 90 },
  { title: 'Template', dataIndex: 'is_template', width: 90, render: (v) => (v ? <Tag color="gold">Yes</Tag> : 'No') },
  { title: 'Pool', dataIndex: 'pool', render: dash },
  { title: 'Tags', dataIndex: 'tags', render: tagList },
  { title: 'Source Host', dataIndex: 'server_host', render: dash },
  { title: 'Inventory', dataIndex: 'in_inventory', width: 130, render: (v, r) => (v ? <InvTag r={r} /> : r.is_template ? '-' : canWrite ? <Button size="small" icon={<PlusOutlined />} onClick={() => add(r)}>Add</Button> : <Tag>Not in inventory</Tag>) },
];
const hypervCols = () => [
  { title: 'Name', dataIndex: 'name', render: (v) => <b>{v}</b>, ellipsis: true },
  { title: 'Hostname', dataIndex: 'guest_hostname', ellipsis: true, render: dash },
  { title: 'State', dataIndex: 'state', render: stateTag, width: 90 },
  { title: 'vCPUs', dataIndex: 'cpu_count', width: 70, render: dash },
  { title: 'RAM (GB)', dataIndex: 'memory_mb', width: 90, render: gbOf },
  { title: 'Disk (GB)', dataIndex: 'disk_gb', width: 90, render: diskOf },
  { title: 'IPs', dataIndex: 'ip_address', render: dash },
  { title: 'MAC', dataIndex: 'mac_addresses', render: (v) => <MacCell macs={v} /> },
  { title: 'OS', dataIndex: 'os', ellipsis: true, render: dash },
  { title: 'Snapshots', dataIndex: 'snapshot_count', width: 90 },
  { title: 'Generation', dataIndex: 'generation', width: 100, render: dash },
  { title: 'Host', dataIndex: 'host', render: dash },
  { title: 'Discovered', dataIndex: 'first_seen', render: whenOf },
];
// The State filter of the VM list: what each platform reports. VMware keeps its list as it was (no State filter).
const VM_STATES = { proxmox: ['running', 'stopped', 'paused'], hyperv: ['Running', 'Off', 'Paused', 'Saved'] };

/**
 * "Filled" tab: Name, Status, IP Address, MAC, OS Version and Host IP Address of every VM. A VM that has no IP gets it from the uploaded MAC mapping files
 * (Administration > MAC Mapping): after each discovery, and with the Update button. Rows marked "pending" show the mapped IP before it is saved.
 */
function FilledTab({ type, servers }) {
  const { message } = App.useApp(); const { canWrite } = useAuth();
  const [d, setD] = useState(null); const [loading, setLoading] = useState(false); const [applying, setApplying] = useState(false);
  const [f, setF] = useState({ q: '', server_id: undefined, state: undefined, ip: undefined }); const [page, setPage] = useState(1); const [size, setSize] = useState(50); const [add, setAdd] = useState(null);
  const load = useCallback(() => {
    setLoading(true);
    const params = { page, pageSize: size, ...Object.fromEntries(Object.entries(f).filter(([, v]) => v)) };
    return api.get(`/${type}/filled`, { params }).then((r) => setD(r.data)).catch((e) => message.error(errMsg(e))).finally(() => setLoading(false));
  }, [type, f, page, size, message]);
  useEffect(() => { load(); }, [load]);
  const set = (patch) => { setPage(1); setF((x) => ({ ...x, ...patch })); };
  const apply = async () => {
    setApplying(true);
    try { const r = (await api.post(`/${type}/filled/apply`, {})).data; message.success(`${r.filled} IP address(es) filled from the MAC mapping${r.changed ? `, ${r.changed} updated` : ''}${r.cleared ? `, ${r.cleared} removed (no longer in any file)` : ''}`); load(); }
    catch (e) { message.error(errMsg(e)); } finally { setApplying(false); }
  };
  const s = d?.summary;
  const dupNote = d?.duplicates > 0 && <Tooltip title="Same name and the same MAC addresses (or the same IP address when there is no MAC address). Only the better-documented copy is listed; nothing is deleted."><span tabIndex={0} style={{ color: 'var(--muted)', fontSize: 12 }}>{d.duplicates} duplicate {d.duplicates === 1 ? 'entry' : 'entries'} ignored</span></Tooltip>;
  return (<>
    {s && <div className="stat-grid"><Stat label="VMs" value={s.total} /><Stat label="IP from discovery" value={s.discovered} /><Stat label="IP from MAC mapping" value={s.from_mapping} tone={s.from_mapping ? 'good' : ''} /><Stat label="Still without IP" value={s.missing} tone={s.missing ? 'warn' : 'good'} /></div>}
    {d?.pending > 0 && <Alert type="info" showIcon style={{ marginBottom: 12 }} message={`${d.pending} VM(s) on this page can get an IP from the MAC mapping files.`} description={canWrite ? 'They are shown below as pending. Press "Update from MAC mapping" to save them (it also happens after every discovery).' : 'They are saved after the next discovery, or when someone with write access presses Update.'} />}
    <div className="toolbar">
      <Input.Search allowClear placeholder="Search name, IP, MAC, OS" style={{ width: 260 }} onSearch={(q) => set({ q })} />
      <Select allowClear placeholder="Server" style={{ width: 170 }} options={servers.map((x) => ({ value: x.id, label: x.name }))} onChange={(v) => set({ server_id: v })} />
      <Select allowClear placeholder="Status" style={{ width: 170 }} options={(d?.states || []).map((x) => ({ value: x.state, label: `${stateLabel(x.state)} (${x.n})` }))} onChange={(v) => set({ state: v })} />
      <Select allowClear placeholder="IP address" style={{ width: 190 }} onChange={(v) => set({ ip: v })} options={[{ value: 'missing', label: 'Without an IP' }, { value: 'mapped', label: 'Filled from MAC mapping' }, { value: 'discovered', label: 'Discovered' }]} />
      <div className="grow" />
      {canWrite && <Popconfirm title="Fill empty IP addresses from the MAC mapping files?" description="VMs without a discovered IP get the IP of their MAC address from the uploaded files. Discovered IPs are never changed." okText="Update" onConfirm={apply}>
        <Button icon={<SyncOutlined />} loading={applying}>Update from MAC mapping</Button></Popconfirm>}
      <Button icon={<DownloadOutlined />} onClick={() => download(`/${type}/filled/csv`, `${type}-filled.csv`, Object.fromEntries(Object.entries(f).filter(([, v]) => v)))}>Export CSV</Button>
    </div>
    <Table rowKey="id" size="small" loading={loading} dataSource={d?.rows || []} scroll={{ x: 'max-content' }}
      pagination={{ current: page, pageSize: size, total: d?.total || 0, showSizeChanger: true, pageSizeOptions: [20, 50, 100, 200], showTotal: dupNote ? () => dupNote : undefined, onChange: (p, sz) => { setPage(p); setSize(sz); } }}
      columns={[
        { title: 'Name', dataIndex: 'name', render: (v) => <b>{v}</b> },
        { title: 'Status', dataIndex: 'state', render: (v) => stateTag(v) },
        { title: 'IP Address', dataIndex: 'ip_address', render: (v, r) => !v ? <span style={{ color: 'var(--faint)' }}>-</span> : (
          <span>{v}{r.pending && <Tooltip title="From the MAC mapping files: not saved yet. It is saved after the next discovery or with Update from MAC mapping."><Tag color="gold" style={{ marginLeft: 8 }}>pending update</Tag></Tooltip>}</span>) },
        { title: 'MAC', dataIndex: 'mac_addresses', render: (v) => <MacCell macs={v} /> },
        { title: 'OS Version', dataIndex: 'os', render: (v) => v || '-' },
        { title: 'Host IP Address', dataIndex: 'host_ip', render: (v, r) => v || <Tooltip title={r.host ? `Host: ${r.host}` : ''}><span style={{ color: 'var(--faint)' }}>-</span></Tooltip> },
        { title: 'Inventory', dataIndex: 'in_inventory', width: 130, render: (v, r) => v ? <InvTag r={r} /> : (canWrite ? <Button size="small" icon={<PlusOutlined />} onClick={() => setAdd(r)}>Add</Button> : <Tag>Not in inventory</Tag>) },
      ]} />
    <AddToInventoryModal type={type} vm={add} open={!!add} onClose={() => setAdd(null)} onDone={() => { setAdd(null); load(); }} />
  </>);
}

const lines = (list) => (list && list.length ? list.map((x) => <div key={x}>{x}</div>) : <span style={{ color: 'var(--faint)' }}>—</span>);

/**
 * "MAC lookup" tab: every discovered VM next to what the uploaded MAC mapping files (Administration > MAC Mapping) say about its MAC addresses:
 * the mapped IP, LAN / VLAN and when the data was retrieved, and whether the VM matched at all.
 */
function MacLookupTab({ type, servers }) {
  const { message } = App.useApp();
  const empty = { q: '', match: undefined, power: undefined, host: '', server_id: undefined };
  const [draft, setDraft] = useState(empty); const [f, setF] = useState(empty);   // f: the filters in force. The dropdowns apply at once; the text boxes with Search / Enter, or at once when they are emptied
  const [d, setD] = useState(null); const [loading, setLoading] = useState(false); const [page, setPage] = useState(1); const [size, setSize] = useState(50);
  const clean = (x) => Object.fromEntries(Object.entries(x).filter(([, v]) => v));
  const load = useCallback(() => {
    setLoading(true);
    return api.get(`/${type}/mac-table`, { params: { page, pageSize: size, ...clean(f) } }).then((r) => setD(r.data)).catch((e) => message.error(errMsg(e))).finally(() => setLoading(false));
  }, [type, f, page, size, message]);
  useEffect(() => { load(); }, [load]);
  const apply = (patch) => { const nx = { ...draft, ...patch }; setDraft(nx); setPage(1); setF({ ...nx, q: nx.q.trim(), host: nx.host.trim() }); };
  const search = () => apply({});
  const typed = (key) => (e) => { const v = e.target.value; if (v === '' && f[key]) apply({ [key]: '' }); else setDraft({ ...draft, [key]: v }); };   // emptying a box (the x, or the last character) removes its filter
  const s = d?.summary;
  const cols = [
    { title: 'VM Name', dataIndex: 'name', render: (v) => <b>{v}</b> },
    { title: 'Hostname', dataIndex: 'hostname', render: (v) => v || <span style={{ color: 'var(--faint)' }}>Not Available</span> },
    { title: type === 'vmware' ? 'ESXi Host' : HOST_WORD[type], dataIndex: 'host', render: (v) => v || '-' },
    { title: 'OS Type', dataIndex: 'os', render: (v) => v || '-' },
    { title: 'VM IPs', dataIndex: 'vm_ips', render: lines },
    { title: 'MAC Address(es)', dataIndex: 'mac_addresses', render: (v) => (v && v.length ? <div style={{ display: 'grid', gap: 4 }}>{v.map((m) => <Tag key={m} color={m && 'green'} className="mono" style={{ margin: 0, width: 'fit-content' }}>{m}</Tag>)}</div> : '-') },
    { title: 'Mapped IP(s)', dataIndex: 'mapped_ips', render: (v) => (v && v.length ? v.map((x) => <div key={x} style={{ color: '#389e0d', fontWeight: 500 }}>{x}</div>) : <span style={{ color: 'var(--faint)' }}>—</span>) },
    { title: 'LAN / VLAN', dataIndex: 'lan_vlan', render: lines },
    { title: 'Data Retrieved', dataIndex: 'data_retrieved', render: lines },
    { title: 'Match', dataIndex: 'matched', align: 'center', render: (v) => (v ? <CheckCircleOutlined style={{ color: '#52c41a', fontSize: 18 }} /> : <CloseCircleOutlined style={{ color: '#bfbfbf', fontSize: 18 }} />) },
    { title: 'Power', dataIndex: 'is_off', render: (v) => <Tag color={v ? 'default' : 'green'}>{v ? 'Off' : 'On'}</Tag> },
    { title: 'Source', dataIndex: 'source', render: (v) => v || '-' },
  ];
  return (<>
    {s && <div className="stat-grid"><Stat label="Total VMs" value={s.total.toLocaleString()} /><Stat label="Matched" value={s.matched.toLocaleString()} tone="good" /><Stat label="Unmatched" value={s.unmatched.toLocaleString()} tone={s.unmatched ? 'warn' : ''} />
      <Stat label="Mapping Entries" value={s.entries.toLocaleString()} /></div>}
    {s && s.entries === 0 && <Alert type="info" showIcon style={{ marginBottom: 12 }} message="No MAC mapping file has been uploaded yet." description="Upload CSV / XLSX files under Administration > MAC Mapping to see the mapped IP, LAN and VLAN of each VM here." />}
    <div className="toolbar" style={{ flexWrap: 'wrap' }}>
      <b>{d ? `${d.total.toLocaleString()} VMs` : ''}</b><div className="grow" />
      <Input allowClear prefix={<SearchOutlined />} placeholder="Search name, IP, MAC..." style={{ width: 230 }} value={draft.q} onChange={typed('q')} onPressEnter={search} />
      <Select allowClear placeholder="Match" style={{ width: 130 }} value={draft.match} onChange={(v) => apply({ match: v })} options={[{ value: 'matched', label: 'Matched' }, { value: 'unmatched', label: 'Unmatched' }]} />
      <Select allowClear placeholder="Power" style={{ width: 120 }} value={draft.power} onChange={(v) => apply({ power: v })} options={[{ value: 'on', label: 'On' }, { value: 'off', label: 'Off' }]} />
      <Select allowClear placeholder="Server" style={{ width: 150 }} value={draft.server_id} onChange={(v) => apply({ server_id: v })} options={servers.map((x) => ({ value: x.id, label: x.name }))} />
      <Input allowClear placeholder={type === 'vmware' ? 'ESXi Host IP...' : 'Node / host IP...'} style={{ width: 160 }} value={draft.host} onChange={typed('host')} onPressEnter={search} />
      <Button icon={<SearchOutlined />} onClick={search}>Search</Button>
      <Tooltip title="Reload"><Button icon={<ReloadOutlined />} onClick={load} /></Tooltip>
      <Button icon={<DownloadOutlined />} onClick={() => download(`/${type}/mac-table/csv`, `${type}-mac-lookup.csv`, clean(f))}>Export CSV</Button>
    </div>
    <Table rowKey="id" size="small" loading={loading} dataSource={d?.rows || []} columns={cols} scroll={{ x: 'max-content' }}
      pagination={{ current: page, pageSize: size, total: d?.total || 0, showSizeChanger: true, pageSizeOptions: [20, 50, 100, 200], onChange: (p, sz) => { setPage(p); setSize(sz); } }} />
  </>);
}

export default function DiscoveryPage({ type, title, sub }) {
  const { message } = App.useApp(); const { canWrite } = useAuth();
  const t = useServerTable(`/${type}/vms`, {}, 50);
  const [servers, setServers] = useState([]); const [running, setRunning] = useState(false);
  const [tab, setTab] = useState('vms'); const [data, setData] = useState({});   const [sched, setSched] = useState(null); const [addVm, setAddVm] = useState(null);

  useEffect(() => { api.get(`/${type}/servers`).then((r) => setServers(r.data)); api.get(`/${type}/schedule`).then((r) => setSched(r.data)); }, [type]);
  const loadTab = useCallback(async (k) => {
    if (['vms', 'servers', 'mac'].includes(k)) return;
    try { setData((d) => ({ ...d, [k]: null })); const r = await api.get(`/${type}/${k}`); setData((d) => ({ ...d, [k]: r.data })); } catch (e) { message.error(errMsg(e)); }
  }, [type, message]);
  useEffect(() => { loadTab(tab); }, [tab, loadTab]);

  const discover = async (id) => {
    setRunning(id || 'all');   // the server being discovered, or 'all' for the Run discovery button
    const one = id ? (servers.find((s) => s.id === id) || {}).name || 'the selected server' : null;
    try {
      const r = (await api.post(id ? `/${type}/discover/${id}` : `/${type}/discover`)).data.results;
      const bad = r.filter((x) => !x.ok);
      bad.length ? message.error(bad.map((b) => `${b.server || one || 'Server'}: ${b.error}`).join(' | ')) : message.success(one ? `Discovery finished for "${one}": ${r.reduce((a, x) => a + (x.vms || 0), 0)} VMs` : `Discovery finished: ${r.reduce((a, x) => a + (x.vms || 0), 0)} VMs from ${r.length} server(s)`);
      t.reload(); loadTab(tab); api.get(`/${type}/servers`).then((x) => setServers(x.data)); setTableKey((k) => k + 1);
    } catch (e) { message.error(errMsg(e)); } finally { setRunning(false); }
  };
  const [syncing, setSyncing] = useState(false); const [tableKey, setTableKey] = useState(0);   // the Servers table loads its own rows: a new key reloads it
  // Add the hosts that are already in the inventory (saved before, or before their OS Type was found).
  const syncRecords = async () => {
    setSyncing(true);
    try {
      const r = (await api.post(`/${type}/sync-records`)).data;
      const text = r.checked ? `${r.checked} host record(s) in the inventory: ${r.created} added, ${r.updated} updated, ${r.exists + r.unchanged} already here${r.skipped ? `, ${r.skipped} skipped` : ''}` : `No inventory record with ${RECORD_RULE[type]} was found.`;
      (r.notes || []).length ? message.warning(`${text}. ${r.notes.slice(0, 6).join(' | ')}`, 15) : message.success(text);
      api.get(`/${type}/servers`).then((x) => setServers(x.data)); setTableKey((k) => k + 1);
    } catch (e) { message.error(errMsg(e)); } finally { setSyncing(false); }
  };
  const saveSched = async (patch) => { const n = { ...sched, ...patch }; setSched(n); try { setSched((await api.put(`/${type}/schedule`, n)).data); } catch (e) { message.error(errMsg(e)); } };

  const vmwareCols = [
    { title: 'Name', dataIndex: 'name', render: (v) => <b>{v}</b>, ellipsis: true }, { title: 'State', dataIndex: 'state', render: stateTag, width: 90 },
    { title: 'IP', dataIndex: 'ip_address', render: (v) => v || '-' }, { title: 'MAC', dataIndex: 'mac_addresses', render: (v) => <MacCell macs={v} /> },
    { title: 'OS', dataIndex: 'os', ellipsis: true, render: (v) => v || '-' }, { title: HOST_WORD[type], dataIndex: 'host', render: (v) => v || '-' },
    ...(type === 'vmware' ? [{ title: 'Cluster', dataIndex: 'cluster', render: (v) => v || '-' }] : []), { title: 'Server', dataIndex: 'server_name' },
    { title: 'CPU / RAM', render: (_, r) => `${r.cpu_count || '-'} / ${r.memory_mb ? `${Math.round(r.memory_mb / 1024)} GB` : '-'}` },
    { title: 'Inventory', dataIndex: 'in_inventory', width: 130, render: (v, r) => v ? <InvTag r={r} /> : <Tag>Not in inventory</Tag> },
  ];
  const vmCols = type === 'proxmox' ? proxmoxCols(canWrite, setAddVm) : type === 'hyperv' ? hypervCols() : vmwareCols;

  const d = data;
  const tabs = [
    { key: 'vms', label: 'Virtual machines', children: (<>
      <div className="toolbar">
        <Input.Search allowClear placeholder="Search name, IP, MAC, OS" style={{ width: 280 }} onSearch={(q) => t.setFilter({ q })} />
        <Select allowClear placeholder="Server" style={{ width: 170 }} options={servers.map((s) => ({ value: s.id, label: s.name }))} onChange={(v) => t.setFilter({ server_id: v })} />
        {VM_STATES[type] && <Select allowClear placeholder="State" style={{ width: 140 }} options={VM_STATES[type].map((x) => ({ value: x, label: stateLabel(x) }))} onChange={(v) => t.setFilter({ state: v })} />}
        {type === 'proxmox' && <Select allowClear placeholder="Type" style={{ width: 150 }} options={[{ value: 'qemu', label: 'QEMU VM' }, { value: 'lxc', label: 'LXC container' }]} onChange={(v) => t.setFilter({ vm_type: v })} />}
        <div className="grow" /><Button icon={<DownloadOutlined />} onClick={() => download(`/${type}/vms/export`, `${type}-vms.csv`, t.filters)}>Export CSV</Button>
      </div>
      <Table rowKey="id" size="small" loading={t.loading} dataSource={t.rows} columns={vmCols} pagination={t.pagination} scroll={{ x: 'max-content' }} />
    </>) },
    { key: 'dashboard', label: 'Dashboard', children: !d.dashboard ? null : <DiscoveryDashboard type={type} data={d.dashboard} /> },
    { key: 'drift', label: 'Drift', children: !d.drift ? null : (<>
      <div className="stat-grid"><Stat label="In sync" value={d.drift.summary.in_sync} tone="good" /><Stat label="Differences" value={d.drift.summary.drift} tone={d.drift.summary.drift ? 'warn' : ''} /><Stat label="Not in inventory" value={d.drift.summary.not_in_inventory} tone={d.drift.summary.not_in_inventory ? 'warn' : ''} /></div>
      <Table rowKey="id" size="small" dataSource={d.drift.rows} pagination={pager(25, (d.drift.rows)?.length ?? 0)} scroll={{ x: 'max-content' }}
        columns={[{ title: 'VM', dataIndex: 'name' }, { title: 'IP', dataIndex: 'ip_address' }, { title: 'Server', dataIndex: 'server_name' },
          { title: 'Result', render: (_, r) => r.status === 'not_in_inventory' ? <Tag color="orange">Not in inventory</Tag> : <Tag color="gold">{r.issues.join('; ')}</Tag> }]} /></>) },
    { key: 'topology', label: 'Topology', children: !d.topology ? null : <TopologyTab type={type} data={d.topology} /> },
    { key: 'snapshots', label: 'Snapshots', children: !d.snapshots ? null : (<>
      {d.snapshots.note && <div className="warn-banner">{d.snapshots.note}</div>}
      <Table rowKey="id" size="small" dataSource={d.snapshots.rows} pagination={pager(25, (d.snapshots.rows)?.length ?? 0)} locale={{ emptyText: 'No snapshots recorded' }}
        columns={[{ title: 'VM', dataIndex: 'vm_name' }, { title: 'Snapshot', dataIndex: 'snapshot' }, { title: 'Description', dataIndex: 'description' }, { title: 'Created', dataIndex: 'created_at', render: (v) => (v ? dayjs(v).format('D MMM YYYY') : '-') }, { title: 'Server', dataIndex: 'server_name' }]} /></>) },
    { key: 'stale', label: 'Stale VMs', children: !d.stale ? null : <Table rowKey="id" size="small" dataSource={d.stale} pagination={pager(25, (d.stale)?.length ?? 0)} locale={{ emptyText: 'Nothing stale' }}
      columns={[{ title: 'VM', dataIndex: 'name' }, { title: 'Reason', dataIndex: 'reason' }, { title: 'Server', dataIndex: 'server_name' }, { title: 'Last seen', dataIndex: 'last_seen', render: (v) => dayjs(v).format('D MMM YYYY HH:mm') }]} /> },
    { key: 'mac', label: 'MAC lookup', children: <MacLookupTab type={type} servers={servers} /> },
    { key: 'filled', label: 'Filled', children: <FilledTab type={type} servers={servers} /> },
    { key: 'servers', label: 'Servers', children: (<>
      <Alert type="info" showIcon style={{ marginBottom: 12 }} message={`Servers are added here automatically when a record is saved with ${RECORD_RULE[type]}.`}
        description={<>The IP address, username and password come from that record. A user who may not view passwords has to type the password in the same save; otherwise the server is added disabled. When a record's IP address is changed, the server follows it (at once when a user who may view passwords changed it, else when such a user presses the button below). The OS Type decides which page a record lives on: change it and the server moves to the page of its new OS Type; a record that is deleted, decommissioned or no longer a hypervisor has its server switched off here, and switched on again when it is one again. A record that is not here yet is added by itself within a few minutes (disabled, with no login, unless its last editor may view passwords). {canWrite && <Button size="small" loading={syncing} onClick={syncRecords}>Add servers from existing records</Button>}</>} />
      {sched && canWrite && <div className="toolbar"><Switch checked={sched.enabled} onChange={(v) => saveSched({ enabled: v })} /><span>Run discovery automatically every</span>
        <InputNumber min={15} max={10080} value={sched.interval_minutes} onChange={(v) => v && setSched({ ...sched, interval_minutes: v })} onBlur={() => saveSched({})} style={{ width: 90 }} /><span>minutes{sched.last_run ? ` (last run ${dayjs(sched.last_run).format('D MMM HH:mm')})` : ''}</span></div>}
      <CrudTable key={tableKey} path={`/${type}/servers`} canEdit={canWrite} createLabel="Add server" fields={SERVER_FIELDS[type]}
        transform={(rows) => { setServers(rows); return rows; }}
        columns={[{ title: 'Name', dataIndex: 'name', render: (v, r) => (r.collect_via === 'pwsh' ? <span>{v}<Tooltip title="Read by PowerShell on this server (Invoke-Command over WinRM), not by Ansible."><Tag color="purple" style={{ marginLeft: 8, cursor: 'help' }}>PowerShell</Tag></Tooltip></span> : r.compat_mode ? <span>{v}<Tooltip title="This host has a PowerShell older than 5.1, so its VMs are read without Ansible's Windows modules. Turn Compatibility mode off (Edit) after the host is upgraded to PowerShell 5.1."><Tag color="blue" style={{ marginLeft: 8, cursor: 'help' }}>compatibility mode</Tag></Tooltip></span> : v) },
          { title: 'Host', dataIndex: 'host' }, { title: 'Enabled', dataIndex: 'enabled', render: (v) => (v ? 'Yes' : 'No') },
          { title: 'Last discovery', dataIndex: 'last_discovery_at', render: (v) => (v ? dayjs(v).format('D MMM HH:mm') : 'Never') },
          // The error wraps inside a column of its own width (it can be several sentences) instead of running off the right edge of the page.
          { title: 'Last error', dataIndex: 'last_error', render: (v) => v ? <span style={{ color: '#cf1322', display: 'block', minWidth: 260, maxWidth: 560, whiteSpace: 'normal', overflowWrap: 'anywhere' }}>{v}</span> : '-' }]}
        extraActions={(r) => <><Button size="small" onClick={async () => { try { const t = (await api.post(`/${type}/servers/${r.id}/test`)).data; message.success(t && t.via ? `Connection OK (over ${t.via})` : 'Connection OK'); } catch (e) { message.error(errMsg(e)); } }}>Test</Button>
          <Button size="small" type="primary" loading={running === r.id} disabled={!!running && running !== r.id} onClick={() => discover(r.id)}>Discover</Button></>} /></>) },
  ];

  return (
    <div className="page">
      <PageHeader title={title} sub={sub} extra={canWrite && <Button type="primary" icon={<CloudSyncOutlined />} loading={running === 'all'} disabled={!!running && running !== 'all'} onClick={() => discover()}>Run discovery</Button>} />
      <Tabs activeKey={tab} onChange={setTab} items={tabs} destroyInactiveTabPane />
      {type === 'proxmox' && <AddToInventoryModal type={type} vm={addVm} open={!!addVm} onClose={() => setAddVm(null)} onDone={() => { setAddVm(null); t.reload(); }} />}
    </div>
  );
}
