import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, App, Badge, Button, Empty, Input, Popconfirm, Segmented, Select, Spin, Table, Tabs, Tag, Tooltip } from 'antd';
import { CloudSyncOutlined, DownloadOutlined, ReloadOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import api, { download, errMsg } from '../../api/client';
import PageHeader from '../../components/PageHeader';
import { useAuth } from '../../context/AuthContext';

// Colours work on the light and the dark theme. Used-% levels follow the mockup: under 70 healthy, 70-85 warning, over 85 critical.
const LEVEL = (p) => (p > 85 ? { fill: '#d64545', text: '#e5484d', name: 'Over 85%' } : p >= 70 ? { fill: '#e0a020', text: '#d68a00', name: '70-85%' } : { fill: '#2f9e6e', text: '#2f9e6e', name: 'Healthy' });
const SERIES = [{ key: 'cpu', label: 'CPU', unit: 'GHz', dec: 0, color: '#3b82f6' }, { key: 'ram', label: 'RAM', unit: 'GB', dec: 0, color: '#f97316' }, { key: 'storage', label: 'Storage', unit: 'TB', dec: 1, color: '#14b8a6' }];
const FIELD = { cpu: ['cpu_ghz_total', 'cpu_ghz_used'], ram: ['ram_gb_total', 'ram_gb_used'], storage: ['storage_tb_total', 'storage_tb_used'] };
const nf = (n, d = 0) => Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: d });

/** Capacity / used of one metric over a list of hosts. Shared datastores (several hosts, one datastore) are counted once. */
function totals(list, key) {
  if (key === 'storage') {
    const seen = new Map();
    for (const h of list) for (const d of h.datastores) if (!seen.has(d.key)) seen.set(d.key, d);
    let cap = 0; let used = 0; seen.forEach((d) => { cap += d.total_tb; used += d.used_tb; });
    return { cap, used };
  }
  const [c, u] = FIELD[key];
  return list.reduce((a, h) => ({ cap: a.cap + (h[c] || 0), used: a.used + (h[u] || 0) }), { cap: 0, used: 0 });
}
function metric(s, cap, used, mode) {
  const usedPct = cap > 0 ? Math.min(100, Math.round((used / cap) * 100)) : 0; const freePct = cap > 0 ? 100 - usedPct : 0; const L = LEVEL(usedPct);
  return { ...s, usedPct, freePct, fill: L.fill, textColor: L.text, level: L.name, head: `${mode === 'used' ? usedPct : freePct}%`, sub: mode === 'used' ? 'used' : 'free',
    usedTxt: `${nf(used, s.dec)} ${s.unit}`, freeTxt: `${nf(cap - used, s.dec)} ${s.unit}`, capTxt: `${nf(cap, s.dec)} ${s.unit}`, abs: `${nf(used, s.dec)} / ${nf(cap, s.dec)} ${s.unit}` };
}
const metricsOf = (list, mode) => SERIES.map((s) => { const t = totals(list, s.key); return metric(s, t.cap, t.used, mode); });

/** How a VMware server stands (the status the backend gives each one). */
const STATUS = { ok: ['success', 'Complete'], partial: ['warning', 'Capacity missing'], no_hosts: ['warning', 'No hosts found'], never: ['default', 'Not discovered yet'], error: ['error', 'Discovery failed'], disabled: ['default', 'Switched off'] };

/** A vSphere state in words: "notResponding" and "NOT_RESPONDING" -> "not responding". */
const stateText = (s) => String(s || '').replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();

/** The department of a host; for one that matched no inventory record, a hint says what was looked for. */
const DeptCell = ({ h }) => (h.in_inventory === false && h.tried && h.tried.length
  ? <Tooltip title={`No inventory record matches ${h.tried.join(' / ')}. Put the host's name or IP address on its record (for example on Virtual Env. Records).`}><span style={{ cursor: 'help', borderBottom: '1px dotted var(--muted)' }}>{h.department}</span></Tooltip>
  : <span>{h.department}</span>);

const Bar = ({ pct, fill, h = 10 }) => <div style={{ height: h, borderRadius: h / 2, background: 'var(--surface-2)', border: '1px solid var(--border)', overflow: 'hidden' }}><div style={{ width: `${pct}%`, height: '100%', background: fill }} /></div>;

/** Migration & Discovery > ESXi Utilization: CPU, RAM and storage capacity and usage of the ESXi hosts, by department. */
export default function EsxiUtilization() {
  const { message } = App.useApp(); const { has, canWrite } = useAuth();
  const [data, setData] = useState(null); const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false); const [lastRun, setLastRun] = useState(null);   // lastRun: what the last "Refresh from servers" did
  const canRefresh = !!canWrite && has('vmware');   // it runs the VMware discovery
  const [tab, setTab] = useState('utilization'); const [srvFilter, setSrvFilter] = useState('attention'); const [covQ, setCovQ] = useState('');   // the Discovery coverage tab: the tab shown, which servers, its own search
  const [loc, setLoc] = useState('all'); const [dept, setDept] = useState('all'); const [mode, setMode] = useState('used'); const [sort, setSort] = useState('name');
  const [fOwner, setFOwner] = useState([]); const [fServer, setFServer] = useState([]); const [fQ, setFQ] = useState('');   // filters of the host table only

  const load = useCallback(() => { setLoading(true); return api.get('/esxi-utilization').then((r) => setData(r.data)).catch((e) => { message.error(errMsg(e)); setData((d) => d || { hosts: [], without_stats: 0, collected_at: null, servers: null }); }).finally(() => setLoading(false)); }, [message]);   // a failed reload keeps what is shown
  useEffect(() => { load(); }, [load]);

  /** Registers the ESXi / vCenter records that are not a discovery server yet, discovers every VMware server, and shows the fresh list. */
  const refresh = async () => {
    setRefreshing(true);
    try {
      const r = (await api.post('/esxi-utilization/refresh', null, { timeout: 290000 })).data;   // a large estate takes a while
      setData(r); setLastRun({ results: r.results || [], sync: r.sync || null, at: new Date() });
      const results = r.results || []; const failed = results.filter((x) => !x.ok).length; const syncNotes = !!(r.sync && (r.sync.error || (r.sync.notes || []).length));
      if (!results.length) message.warning('Nothing was read: no VMware server is switched on');
      else if (failed) message.warning(`Refreshed, but ${failed} server(s) could not be read`);
      else if (syncNotes) message.warning('Refreshed, with notes about the inventory records');
      else message.success('Refreshed: every server was read');
    } catch (e) {
      // A timeout or a refusal ("already running") does not stop a refresh that is running on the server: show what has been stored so far.
      message.error(`${errMsg(e)} A refresh may still be running on the server; the list shows what is stored so far.`); load();
    } finally { setRefreshing(false); }
  };

  const everyHost = useMemo(() => data?.hosts || [], [data]);   // every discovered host
  const all = useMemo(() => everyHost.filter((h) => h.has_stats !== false), [everyHost]);   // the ones that reported capacity: the charts and totals use these
  const noCap = useMemo(() => everyHost.filter((h) => h.has_stats === false), [everyHost]);
  const serverRows = useMemo(() => data?.servers || [], [data]);   // every VMware server and how it stands (only for users who may open VMware Discovery)
  const problems = useMemo(() => serverRows.filter((s) => s.status !== 'ok'), [serverRows]);
  const locations = useMemo(() => [...new Set(everyHost.map((h) => h.location))].sort(), [everyHost]);
  const hostsAny = useMemo(() => everyHost.filter((h) => loc === 'all' || h.location === loc), [everyHost, loc]);   // with or without capacity: what the filter lists offer
  const hosts = useMemo(() => all.filter((h) => loc === 'all' || h.location === loc), [all, loc]);
  const deptNames = useMemo(() => [...new Set(hostsAny.map((h) => h.department))].sort((a, b) => (a === 'Unassigned') - (b === 'Unassigned') || a.localeCompare(b)), [hostsAny]);   // every department with a host, with or without capacity data
  const depts = useMemo(() => deptNames.map((n) => { const list = hosts.filter((h) => h.department === n); const without = hostsAny.filter((h) => h.department === n && h.has_stats === false).length; return { name: n, hosts: list.length, without, vms: list.reduce((a, h) => a + (h.vms || 0), 0), metrics: list.length ? metricsOf(list, mode) : null }; }), [deptNames, hosts, hostsAny, mode]);
  const scoped = useMemo(() => hosts.filter((h) => dept === 'all' || h.department === dept), [hosts, dept]);   // the hosts the department filter leaves
  const summary = useMemo(() => metricsOf(scoped, mode), [scoped, mode]);
  // The chart: one group per department; once a department is chosen, one group per host of that department.
  const groups = useMemo(() => (dept === 'all' ? depts.filter((d) => d.metrics).map((d) => ({ name: d.name, metrics: d.metrics })) : scoped.map((h) => ({ name: h.name, metrics: metricsOf([h], mode) }))), [dept, depts, scoped, mode]);
  const detailRef = useRef(null);
  // The filters of the host table (search, owner, server) also apply to the hosts without capacity data, so a host listed on this page can always be found.
  const passes = useCallback((h) => {
    const q = fQ.trim().toLowerCase();
    return (!fOwner.length || fOwner.includes(h.owner)) && (!fServer.length || fServer.includes(h.server)) && (!q || [h.name, h.ip, h.server, h.owner, h.department, h.location, h.cluster].some((x) => String(x || '').toLowerCase().includes(q)));
  }, [fOwner, fServer, fQ]);
  const rows = useMemo(() => {
    const key = { cpu: (h) => (h.cpu_ghz_total ? h.cpu_ghz_used / h.cpu_ghz_total : 0), ram: (h) => (h.ram_gb_total ? h.ram_gb_used / h.ram_gb_total : 0), storage: (h) => (h.storage_tb_total ? h.storage_tb_used / h.storage_tb_total : 0) }[sort];
    return scoped.filter(passes).sort((a, b) => (key ? key(b) - key(a) : a.name.localeCompare(b.name)));
  }, [scoped, sort, passes]);
  const noCapScope = useMemo(() => hostsAny.filter((h) => h.has_stats === false && (dept === 'all' || h.department === dept)).length, [hostsAny, dept]);   // hosts without capacity data in the chosen department
  const hit = (q, xs) => !q || xs.some((x) => String(x || '').toLowerCase().includes(q));   // the Discovery coverage tab has its own search
  const noCapShown = useMemo(() => { const q = covQ.trim().toLowerCase(); return noCap.filter((h) => hit(q, [h.name, h.ip, h.server, h.owner, h.department, h.location, h.state, h.note])); }, [noCap, covQ]);
  const serversShown = useMemo(() => { const q = covQ.trim().toLowerCase(); return (problems.length && srvFilter === 'attention' ? problems : serverRows).filter((x) => hit(q, [x.name, x.address, x.kind, x.note, x.status])); }, [serverRows, problems, srvFilter, covQ]);
  const byUnassignedLast = (a, b) => (a === 'Unassigned') - (b === 'Unassigned') || a.localeCompare(b);
  const deptOptions = useMemo(() => [...new Set(hostsAny.map((h) => h.department))].sort(byUnassignedLast), [hostsAny]);
  const owners = useMemo(() => [...new Set(hostsAny.map((h) => h.owner))].sort(byUnassignedLast), [hostsAny]);
  const servers = useMemo(() => [...new Set(hostsAny.map((h) => h.server))].sort(), [hostsAny]);
  const isUsed = mode === 'used';
  const changeLoc = (v) => { setLoc(v); setDept('all'); };
  const sortBtn = (k, label) => <button type="button" className="eu-sort" onClick={() => setSort(k)} style={{ color: sort === k ? 'var(--ant-color-primary, #1d9aa6)' : 'var(--muted)' }}>{label}{sort === k ? (k === 'name' ? ' (A-Z)' : ' (high-low)') : ''}</button>;

  const showCoverage = serverRows.length > 0 || noCap.length > 0;
  const coverageCount = problems.length + noCap.length;
  const tabKeys = [...(all.length > 0 ? ['utilization'] : []), ...(showCoverage ? ['coverage'] : [])];
  const activeKey = tabKeys.includes(tab) ? tab : tabKeys[0];
  const covLink = <a onClick={() => setTab('coverage')}>Discovery coverage</a>;
  const coverage = (
    <>
      <div style={{ marginBottom: 12 }}><Input.Search allowClear placeholder="Search servers and hosts..." style={{ width: 300 }} value={covQ} onChange={(e) => setCovQ(e.target.value)} /></div>
      {serverRows.length > 0 && (
        <div className="card" style={{ marginBottom: 16, paddingBottom: 6 }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 10 }}>
            <h2 style={{ fontSize: 15, margin: 0 }}>VMware servers feeding this page <span style={{ fontWeight: 400, color: 'var(--muted)' }}>· {serverRows.length} server(s){problems.length ? '' : ', all complete'}</span>{problems.length > 0 && <span style={{ fontWeight: 400, color: '#d46b08' }}> · {problems.length} need attention</span>}</h2>
            {problems.length > 0 && <Segmented size="small" value={srvFilter} onChange={setSrvFilter} options={[{ value: 'attention', label: `Needs attention (${problems.length})` }, { value: 'all', label: `All servers (${serverRows.length})` }]} />}
          </div>
          <Table size="small" rowKey="id" pagination={serversShown.length > 20 ? { pageSize: 20, showSizeChanger: false } : false} dataSource={serversShown} scroll={{ x: 'max-content' }} locale={{ emptyText: 'No server matches the search' }} columns={[
            { title: 'Server', dataIndex: 'name', render: (v, s) => <span><b>{v}</b> <Tag style={{ marginLeft: 4 }}>{s.kind}</Tag></span> },
            { title: 'Address', dataIndex: 'address', render: (v) => <span className="mono">{v}</span> },
            { title: 'Hosts', align: 'right', render: (_, s) => <span title="hosts with capacity data / hosts discovered">{s.with_capacity} / {s.hosts}</span> },
            { title: 'Last discovery', dataIndex: 'last_discovery_at', render: (v) => (v ? dayjs(v).format('D MMM HH:mm') : 'Never') },
            { title: 'Status', render: (_, s) => <div style={{ maxWidth: 520 }}><Tag color={STATUS[s.status] ? STATUS[s.status][0] : 'default'}>{STATUS[s.status] ? STATUS[s.status][1] : s.status}</Tag>{s.note && <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2, overflowWrap: 'anywhere' }}>{s.note}</div>}</div> },
          ]} />
        </div>)}
      {noCap.length > 0 && (
        <div className="card" style={{ paddingBottom: 6 }}>
          <h2 style={{ fontSize: 15, margin: '0 0 4px' }}>Hosts without capacity data <span style={{ fontWeight: 400, color: 'var(--muted)' }}>· {noCapShown.length === noCap.length ? `${noCap.length} host${noCap.length === 1 ? '' : 's'}` : `${noCapShown.length} of ${noCap.length} hosts match the search`}</span></h2>
          <p style={{ margin: '0 0 10px', fontSize: 12, color: 'var(--muted)' }}>These hosts are on Virtual Env. Records or were discovered, but there are no CPU, RAM or storage figures for them (not discovered yet, or their server gave none), so they are not in the charts and totals on the Utilization tab.</p>
          <Table size="small" rowKey="key" pagination={noCapShown.length > 15 ? { pageSize: 15, showSizeChanger: false } : false} dataSource={noCapShown} scroll={{ x: 'max-content' }} locale={{ emptyText: 'No host without capacity data matches the search' }} columns={[
            { title: 'Host', dataIndex: 'name', sorter: (a, b) => a.name.localeCompare(b.name), render: (v) => <b>{v}</b> },
            { title: 'IP Address', dataIndex: 'ip', render: (v) => (v ? <span className="mono">{v}</span> : <span style={{ color: 'var(--faint)' }}>-</span>) },
            { title: 'Server', dataIndex: 'server', render: (v) => v || <span style={{ color: 'var(--faint)' }}>-</span> }, { title: 'Department', dataIndex: 'department', render: (_, h) => <DeptCell h={h} /> }, { title: 'Location', dataIndex: 'location' },
            { title: 'State', dataIndex: 'state', render: (v, h) => (h.discovered === false ? <Tag color="warning">not discovered</Tag> : v ? <Tag color={/disconnected|not.?responding/i.test(v) ? 'error' : 'default'}>{stateText(v)}</Tag> : '-') },
            { title: 'VMs', dataIndex: 'vms', align: 'right', render: (v) => (v === null || v === undefined ? '-' : v) },
            { title: 'Why', dataIndex: 'note', render: (v) => <div style={{ maxWidth: 460, fontSize: 12, color: 'var(--muted)', overflowWrap: 'anywhere' }}>{v}</div> },
          ]} />
        </div>)}
    </>
  );

  return (
    <div className="page">
      <PageHeader title="ESXi Utilization" sub="CPU, RAM and storage capacity and usage of the discovered ESXi hosts, grouped by the department of each host. Figures are read from the hosts at discovery time."
        extra={<>
          <span style={{ color: 'var(--muted)', fontSize: 12, alignSelf: 'center' }}>{data?.collected_at ? `Last discovery: ${dayjs(data.collected_at).format('D MMM YYYY, HH:mm')}` : ''}</span>
          <Button icon={<ReloadOutlined />} loading={loading} disabled={refreshing} onClick={load}>Reload</Button>
          {canRefresh && <Popconfirm title="Refresh the complete list?" description="Adds the ESXi and vCenter records that are not a discovery server yet, then reads every VMware server (read-only). This can take a few minutes." okText="Refresh" onConfirm={refresh}>
            <Button icon={<CloudSyncOutlined />} loading={refreshing} disabled={loading}>Refresh from servers</Button></Popconfirm>}
          <Button type="primary" icon={<DownloadOutlined />} disabled={!everyHost.length} onClick={() => download('/esxi-utilization/csv', 'esxi-utilization.csv')}>Export CSV</Button></>} />

      {!data ? <div style={{ textAlign: 'center', padding: 60 }}><Spin /></div> : (<>
        {lastRun && <Alert type={(!lastRun.results.length || lastRun.results.some((x) => !x.ok) || (lastRun.sync && (lastRun.sync.error || (lastRun.sync.notes || []).length))) ? 'warning' : 'success'} showIcon closable onClose={() => setLastRun(null)} style={{ marginBottom: 16 }}
          message={`Refreshed ${dayjs(lastRun.at).format('HH:mm')}: ${lastRun.results.filter((x) => x.ok).length} of ${lastRun.results.length} server(s) read, ${everyHost.length} host(s) listed${noCap.length ? `, ${noCap.length} without capacity data` : ''}`}
          description={(!lastRun.results.length || lastRun.results.some((x) => !x.ok) || (lastRun.sync && (lastRun.sync.created || lastRun.sync.error || (lastRun.sync.notes || []).length))) ? <ul style={{ margin: 0, paddingLeft: 18 }}>
            {!lastRun.results.length && <li>No VMware server is switched on, so nothing was discovered. Switch a server on, or add its login, on the VMware Discovery page.</li>}
            {lastRun.results.filter((x) => !x.ok).map((x) => <li key={x.server}><b>{x.server}</b>: {x.error}</li>)}
            {lastRun.sync && lastRun.sync.created > 0 && <li>{lastRun.sync.created} server(s) added from ESXi / vCenter inventory records.</li>}
            {lastRun.sync && lastRun.sync.error && <li>The inventory records could not be checked: {lastRun.sync.error}</li>}
            {lastRun.sync && (lastRun.sync.notes || []).map((n) => <li key={n}>{n}</li>)}</ul> : undefined} />}
        {data.inventory && data.inventory.records > 0 && <Alert type={data.inventory.not_discovered || data.inventory.without_capacity ? 'warning' : 'success'} showIcon style={{ marginBottom: 16 }}
          message={<>Virtual Env. Records lists <b>{data.inventory.records}</b> ESXi host{data.inventory.records === 1 ? '' : 's'}: <b>{data.inventory.with_capacity}</b> with capacity data{data.inventory.without_capacity > 0 ? <>, <b>{data.inventory.without_capacity}</b> discovered without capacity data</> : null}{data.inventory.not_discovered > 0 ? <>, <b>{data.inventory.not_discovered}</b> not discovered yet</> : null}.{data.inventory.elsewhere > 0 ? <> {data.inventory.elsewhere} more host{data.inventory.elsewhere === 1 ? ' is' : 's are'} discovered but not on Virtual Env. Records.</> : null}</>}
          description={data.inventory.not_discovered > 0 || data.inventory.without_capacity > 0 ? <>Every host is listed here: the ones without capacity data are on the {covLink} tab, with the reason.{canRefresh ? ' Press "Refresh from servers" to add and discover the ones that are not set up.' : ''}</> : undefined} />}
        {!all.length && <Alert type="info" showIcon style={{ marginBottom: 16 }} message="No ESXi capacity data yet"
          description={<>{canRefresh ? 'Press "Refresh from servers"' : 'Run a discovery from VMware Discovery'}: the capacity and current usage of each host are read from the ESXi host or vCenter at that time.{noCap.length > 0 && <> {noCap.length} host(s) were found but did not report capacity: they are listed on the {covLink} tab with the reason.</>}</>} />}
        {all.length > 0 && noCap.length > 0 && !(data.inventory && data.inventory.records > 0) && <Alert type="info" showIcon style={{ marginBottom: 16 }} message={<>{noCap.length} host(s) have no capacity data, so they are left out of the charts and totals. They are listed on the {covLink} tab.</>} />}
        {problems.length > 0 && <Alert type="warning" showIcon style={{ marginBottom: 16 }} message={`${problems.length} of ${serverRows.length} VMware server(s) are not giving a complete host list`}
          description={<>Hosts of these servers can be missing here: {problems.map((s) => s.name).join(', ')}. The {covLink} tab says why for each.{canRefresh ? ' Fix the cause, then press "Refresh from servers".' : ''}</>} />}

        {tabKeys.length > 0 && <Tabs activeKey={activeKey} onChange={setTab} tabBarStyle={tabKeys.length > 1 ? undefined : { display: 'none' }} items={[
          ...(all.length > 0 ? [{ key: 'utilization', label: 'Utilization', children: (<>
          <div className="card" style={{ marginBottom: 16, display: 'flex', flexWrap: 'wrap', alignItems: 'flex-end', gap: 16 }}>
            <label style={{ display: 'grid', gap: 4, fontSize: 12, fontWeight: 600, color: 'var(--muted)' }}>Location
              <Select value={loc} onChange={changeLoc} style={{ minWidth: 190 }} options={[{ value: 'all', label: 'All locations' }, ...locations.map((l) => ({ value: l, label: l }))]} /></label>
            <div style={{ display: 'grid', gap: 4 }}><span style={{ fontSize: 12, fontWeight: 600, color: 'var(--muted)' }}>Department</span>
              <span style={{ height: 32, display: 'flex', alignItems: 'center', gap: 8 }}>{dept === 'all' ? 'All departments' : dept}{dept !== 'all' && <Button size="small" onClick={() => setDept('all')}>Clear filter</Button>}</span></div>
            <div style={{ display: 'grid', gap: 4 }}><span style={{ fontSize: 12, fontWeight: 600, color: 'var(--muted)' }}>Headline figure</span>
              <span style={{ display: 'inline-flex' }}><Button type={isUsed ? 'primary' : 'default'} onClick={() => setMode('used')} style={{ borderRadius: '6px 0 0 6px' }}>Used %</Button>
                <Button type={!isUsed ? 'primary' : 'default'} onClick={() => setMode('free')} style={{ borderRadius: '0 6px 6px 0' }}>Free %</Button></span></div>
            <div style={{ marginLeft: 'auto', display: 'flex', flexWrap: 'wrap', gap: 14, fontSize: 12, color: 'var(--muted)', alignItems: 'center' }}>
              {[['#2f9e6e', 'Under 70% used'], ['#e0a020', '70-85%'], ['#d64545', 'Over 85%']].map(([c, t]) => <span key={t} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><i style={{ width: 12, height: 12, borderRadius: 3, background: c, display: 'inline-block' }} />{t}</span>)}
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><i style={{ width: 12, height: 12, borderRadius: 3, background: 'var(--surface-2)', border: '1px solid var(--border-2)', display: 'inline-block' }} />Free</span></div>
          </div>

          <h2 style={{ fontSize: 15, margin: '0 0 10px' }}>{dept === 'all' ? 'All ESXi hosts combined' : `${dept} hosts combined`} <span style={{ fontWeight: 400, color: 'var(--muted)' }}>· {scoped.length} host{scoped.length === 1 ? '' : 's'} with capacity data{noCapScope > 0 ? `, ${noCapScope} without` : ''}</span></h2>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: 16, marginBottom: 20 }}>
            {summary.map((m) => (
              <div className="card" key={m.key} style={{ display: 'grid', gap: 10 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}><b style={{ color: 'var(--muted)', fontSize: 13 }}>{m.label}</b><b style={{ color: m.textColor, fontSize: 12 }}>{m.level}</b></div>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}><span style={{ fontSize: 34, fontWeight: 700, lineHeight: 1 }}>{m.head}</span><span style={{ color: 'var(--muted)', fontSize: 13 }}>{m.sub}</span></div>
                <Bar pct={m.usedPct} fill={m.fill} h={12} />
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}><span>Used <b>{m.usedPct}%</b></span><span>Free <b>{m.freePct}%</b></span></div>
                <div style={{ color: 'var(--muted)', fontSize: 12 }}>{m.usedTxt} used of {m.capTxt}</div>
              </div>))}
          </div>

          <h2 style={{ fontSize: 15, margin: '0 0 4px' }}>By department</h2>
          <p style={{ margin: '0 0 10px', fontSize: 12, color: 'var(--muted)' }}>Select a card to filter the host table below. Percentages are summed used ÷ summed capacity per department.</p>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(380px, 1fr))', gap: 16, marginBottom: 20 }}>
            {depts.map((d) => (
              <button type="button" key={d.name} className="card eu-dept" aria-pressed={dept === d.name} onClick={() => { const next = dept === d.name ? 'all' : d.name; setDept(next); if (next !== 'all') setTimeout(() => detailRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 80); }}
                style={{ textAlign: 'left', display: 'grid', gap: 14, cursor: 'pointer', color: 'inherit', borderColor: dept === d.name ? '#3b82f6' : undefined, borderWidth: dept === d.name ? 2 : 1, boxShadow: dept === d.name ? '0 0 0 3px rgba(59,130,246,.18)' : 'none' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}><b style={{ fontSize: 15 }}>{d.name}</b><span style={{ color: 'var(--muted)', fontSize: 12 }}>{d.hosts + d.without} host{d.hosts + d.without === 1 ? '' : 's'}{d.without > 0 ? ` (${d.without} without capacity data)` : ''} · {d.vms} VMs</span></div>
                {!d.metrics && <div style={{ color: 'var(--muted)', fontSize: 12 }}>No capacity data yet for the hosts of this department.</div>}
                {(d.metrics || []).map((m) => (
                  <div key={m.key} style={{ display: 'grid', gap: 5 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}><span style={{ fontSize: 12, fontWeight: 600, color: 'var(--muted)' }}>{m.label}</span><span style={{ fontSize: 13 }}><b>{m.head}</b> <span style={{ color: 'var(--muted)' }}>{m.sub}</span></span></div>
                    <Bar pct={m.usedPct} fill={m.fill} />
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: 'var(--muted)' }}><span>Used {m.usedPct}% · {m.usedTxt}</span><span>Free {m.freePct}% · {m.freeTxt}</span></div>
                  </div>))}
              </button>))}
          </div>

          <div className="card" style={{ marginBottom: 20 }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: 8, marginBottom: 14 }}>
              <h2 style={{ fontSize: 15, margin: 0 }}>{isUsed ? 'Used %' : 'Free %'} {dept === 'all' ? 'by department' : `by host in ${dept}`}: CPU, RAM and Storage</h2>
              <div style={{ display: 'flex', gap: 14, fontSize: 12 }}>{SERIES.map((s) => <span key={s.key} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><i style={{ width: 12, height: 12, borderRadius: 3, background: s.color, display: 'inline-block' }} />{s.label}</span>)}</div>
            </div>
            <div style={{ overflowX: 'auto' }}><div style={{ minWidth: Math.max(640, groups.length * 110 + 44) }}>
              <div style={{ position: 'relative', height: 236 }} role="img" aria-label={`${isUsed ? 'Used' : 'Free'} percentage of CPU, RAM and storage for each ${dept === 'all' ? 'department' : 'host'}`}>
                {[0, 25, 50, 75, 100].map((p) => <div key={p} style={{ position: 'absolute', left: 0, right: 0, bottom: p * 2, borderTop: `1px solid ${p === 0 ? 'var(--border-2)' : 'var(--border)'}`, height: 0 }}><span style={{ position: 'absolute', left: 0, top: -9, background: 'var(--surface)', paddingRight: 6, fontSize: 11, color: 'var(--muted)' }}>{p}%</span></div>)}
                <div style={{ position: 'absolute', left: 44, right: 0, top: 0, bottom: 0, display: 'flex' }}>
                  {groups.map((d) => (
                    <div key={d.name} style={{ flex: 1, minWidth: 0, display: 'flex', justifyContent: 'center', alignItems: 'flex-end', gap: 4, height: '100%' }}>
                      {d.metrics.map((m, i) => { const v = isUsed ? m.usedPct : m.freePct; return (
                        <div key={m.key} title={`${d.name} ${m.label}: ${v}% ${isUsed ? 'used' : 'free'}`} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'flex-end', width: 22 }}>
                          <span style={{ fontSize: 11, fontWeight: 600, marginBottom: 2 }}>{v}%</span>
                          <div style={{ width: 22, height: Math.max(2, v * 2), background: SERIES[i].color, borderRadius: '3px 3px 0 0' }} /></div>); })}
                    </div>))}
                </div>
              </div>
              <div style={{ display: 'flex', marginLeft: 44, marginTop: 8 }}>{groups.map((d) => <div key={d.name} style={{ flex: 1, minWidth: 0, textAlign: 'center', fontSize: 12, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis' }} title={d.name}>{d.name}</div>)}</div>
            </div></div>
          </div>

          <div className="card" ref={detailRef} style={{ paddingBottom: 6, scrollMarginTop: 12 }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: 8, marginBottom: 10 }}>
              <h2 style={{ fontSize: 15, margin: 0 }}>Host detail <span style={{ fontWeight: 400, color: 'var(--muted)' }}>· {dept === 'all' ? 'All departments' : dept} · {rows.length} host{rows.length === 1 ? '' : 's'}</span></h2>
              <span style={{ fontSize: 12, color: 'var(--muted)' }}>Each cell: used % / free %. Click a column heading to sort by highest usage.</span>
            </div>
            <div className="toolbar" style={{ marginBottom: 8 }}>
              <Input.Search allowClear placeholder="Search host, IP, owner..." style={{ width: 240 }} value={fQ} onChange={(e) => setFQ(e.target.value)} />
              <Select allowClear showSearch placeholder="Department" style={{ minWidth: 170 }} value={dept === 'all' ? undefined : dept} onChange={(v) => setDept(v || 'all')} options={deptOptions.map((n) => ({ value: n, label: n }))} />
              <Select mode="multiple" allowClear maxTagCount="responsive" placeholder="Owner" style={{ minWidth: 200 }} value={fOwner} onChange={setFOwner} options={owners.map((n) => ({ value: n, label: n }))} />
              <Select mode="multiple" allowClear maxTagCount="responsive" placeholder="Server" style={{ minWidth: 190 }} value={fServer} onChange={setFServer} options={servers.map((n) => ({ value: n, label: n }))} />
              {(fOwner.length > 0 || fServer.length > 0 || fQ || dept !== 'all') && <Button onClick={() => { setFOwner([]); setFServer([]); setFQ(''); setDept('all'); }}>Clear filters</Button>}
            </div>
            <div style={{ overflowX: 'auto' }}><div style={{ minWidth: 1180 }}>
              <div className="eu-row eu-head"><span>{sortBtn('name', 'Host')}</span><span>IP Address</span><span>Department</span><span>Owner</span><span>Location</span><span>{sortBtn('cpu', 'CPU')}</span><span>{sortBtn('ram', 'RAM')}</span><span>{sortBtn('storage', 'Storage')}</span><span>VMs</span></div>
              {rows.map((h) => (
                <div className="eu-row" key={h.key}>
                  <span style={{ display: 'grid', gap: 2 }}><b>{h.name}</b><span style={{ fontSize: 11, color: 'var(--muted)' }}>{h.server}{h.also_via && h.also_via.length > 0 ? ` · also seen via ${h.also_via.join(', ')}` : ''}</span></span>
                  <span className="mono">{h.ip || <span style={{ color: 'var(--faint)' }}>-</span>}</span><DeptCell h={h} /><span>{h.owner}</span><span>{h.location}</span>
                  {SERIES.map((s) => { const [c, u] = FIELD[s.key]; const m = metric(s, h[c], h[u], mode); return (
                    <span key={s.key} style={{ display: 'grid', gap: 4 }}><Bar pct={m.usedPct} fill={m.fill} h={8} />
                      <span style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}><b style={{ color: m.textColor }}>{m.usedPct}% used</b><span style={{ color: 'var(--muted)' }}>{m.freePct}% free</span></span>
                      <span style={{ fontSize: 11, color: 'var(--muted)' }}>{m.abs}</span></span>); })}
                  <span>{h.vms}</span>
                </div>))}
              {!rows.length && <Empty description="No hosts match this filter" style={{ padding: 24 }} />}
            </div></div>
            <div style={{ padding: '10px 4px 12px', fontSize: 11, color: 'var(--muted)' }}>Capacity and usage are as reported by the host at the last discovery. Decommissioned inventory records are ignored; hosts with no matching inventory record appear under Unassigned.</div>
          </div>
        </>) }] : []),
          ...(showCoverage ? [{ key: 'coverage', label: <>Discovery coverage{coverageCount > 0 && <Badge count={coverageCount} overflowCount={999} style={{ marginLeft: 8 }} />}</>, children: coverage }] : [])]} />}
      </>)}
      <style>{`.eu-row{display:grid;grid-template-columns:1.3fr 1fr 1.1fr 1fr 1fr 1.5fr 1.5fr 1.5fr .6fr;gap:14px;padding:11px 4px;border-bottom:1px solid var(--border);align-items:center;font-size:13px}
        .eu-head{font-size:12px;font-weight:700;color:var(--muted);padding:8px 4px;border-bottom-color:var(--border-2)}
        .eu-sort{border:0;background:transparent;padding:0;font:inherit;font-weight:700;cursor:pointer;text-align:left}
        .eu-dept:focus-visible{outline:2px solid #3b82f6;outline-offset:2px}`}</style>
    </div>
  );
}
