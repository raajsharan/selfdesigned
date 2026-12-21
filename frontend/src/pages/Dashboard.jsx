import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Spin, Table } from 'antd';
import dayjs from 'dayjs';
import api from '../api/client';
import { useAuth } from '../context/AuthContext';
import { useBranding } from '../context/BrandingContext';
import OverviewTabs from './OverviewDashboard/OverviewTabs';
import { Attention, BarList, COLORS, Donut, Grid, Hero, Kpi, Kpis, PALETTE, Panel, Section, StackBar, int, pct } from '../components/dashkit';

const PLATFORMS = [['vmware', 'VMware', '/vmware'], ['proxmox', 'Proxmox', '/proxmox'], ['hyperv', 'Windows Hypervisor', '/hyperv']];
const STALE_DAYS = 3;   // a discovery that has not finished for this long is worth a look
const MIG_COLOR = { Migrated: COLORS.lav, Pending: COLORS.gry, 'In Progress': COLORS.tan, Blocked: PALETTE[3] };

export default function Dashboard() {
  const { has } = useAuth();
  const [d, setD] = useState(null);
  useEffect(() => { api.get('/dashboard').then((r) => setD(r.data)); }, []);
  const estate = d ? <DashboardView d={d} /> : <div className="page"><Spin /></div>;
  // A user with the Overview permission gets extra tabs beside the Estate overview; everyone else sees the Dashboard exactly as before.
  return has('overview') ? <OverviewTabs estate={estate} /> : estate;
}

export function DashboardView({ d }) {
  const { has } = useAuth(); const nav = useNavigate(); const { app_name, logo_data_url } = useBranding();

  const live = d.inventories.reduce((s, i) => s + i.active, 0); const decom = d.inventories.reduce((s, i) => s + i.decommissioned, 0);
  const disc = d.discovery; const servers = PLATFORMS.map(([k, label, path]) => ({ k, label, path, vms: disc[k] || 0, ...(disc.servers[k] || {}) }));
  const discovered = servers.reduce((s, p) => s + p.vms, 0); const serverTotal = servers.reduce((s, p) => s + (p.total || 0), 0);
  const withErrors = servers.reduce((s, p) => s + (p.with_errors || 0), 0); const disabled = servers.reduce((s, p) => s + ((p.total || 0) - (p.enabled || 0)), 0);
  const stale = servers.filter((p) => p.enabled && (!p.last_discovery_at || dayjs().diff(dayjs(p.last_discovery_at), 'day') >= STALE_DAYS));
  const m = d.migration; const left = Math.max(0, (m.total || 0) - (m.migrated || 0));
  const goto = (path, key) => (key && !has(key) ? undefined : () => nav(path));

  return (
    <div className="page dx">
      <Hero title="Estate overview" logo={logo_data_url} asof={`${app_name}. Where the estate stands right now.`}>
        <b>{int(live)}</b> live records on <b>{int(d.inventories.length)}</b> inventory pages{decom ? <>, with <b>{int(decom)}</b> decommissioned</> : null}.
        {discovered ? <> Discovery sees <b>{int(discovered)}</b> VMs on <b>{int(serverTotal)}</b> servers.</> : null}
        {m.total ? <> VM migration is <b>{pct(m.migrated, m.total)}</b> done.</> : null}
      </Hero>
      {!d.inventories.length && <div className="dx-card" style={{ marginTop: 16 }}><b>No pages yet</b><p style={{ margin: '6px 0 0', color: 'var(--muted)' }}>Nothing is built in: you design the pages that hold your data. {has('admin-pages') ? <Link to="/admin/pages">Open the Page Designer</Link> : 'Ask an administrator to set them up.'}</p></div>}

      <Section title="Estate at a glance">
        <Kpis>
          {d.inventories.map((i) => <Kpi key={i.key} value={int(i.active)} label={i.label} note={i.decommissioned ? `${int(i.decommissioned)} decommissioned` : 'Live records'} onClick={() => nav(`/p/${i.key}`)} />)}
          {servers.filter((p) => p.vms || p.total).map((p) => <Kpi key={p.k} tone="ok" value={int(p.vms)} label={`${p.label} VMs discovered`} note={`${int(p.total || 0)} servers`} onClick={goto(p.path, p.k)} />)}
          {m.total > 0 && <Kpi tone="warn" value={pct(m.migrated, m.total)} label="VM migration" note={`${int(m.migrated)} of ${int(m.total)} VMs migrated`} onClick={goto('/migration', 'migration')} />}
        </Kpis>
      </Section>

      <Section title="Worth a look">
        <Attention items={[
          { title: 'Discovery errors', show: withErrors > 0, body: <><b>{int(withErrors)}</b> of <b>{int(serverTotal)}</b> discovery servers reported an error on their last run. Open the Servers tab of the VMware, Proxmox or Windows Hypervisor page.</> },
          { title: 'Servers switched off', show: disabled > 0, body: <><b>{int(disabled)}</b> discovery servers are disabled, usually because their login is missing. They are not being discovered.</> },
          { title: 'Discovery is behind', show: stale.length > 0, body: <>{stale.map((p) => p.label).join(', ')}: no discovery has finished in the last <b>{STALE_DAYS}</b> days, so those VM lists may be out of date.</> },
          { title: 'Decommissioned assets', show: decom > 0, body: <><b>{int(decom)}</b> assets are decommissioned and kept for the record. Their tags and IP addresses are free again.</> },
          { title: 'Migration left', show: left > 0, body: <><b>{int(left)}</b> of <b>{int(m.total)}</b> VMs still have to be migrated.</> },
        ]} />
      </Section>

      <Section title="Composition">
        <Grid>
          <Panel title="Operating systems" note="Live records, all pages you can open"><Donut parts={(d.spread.os || []).map((r) => ({ label: r.name, value: r.n }))} /></Panel>
          <Panel title="Status" note="Live records by server status"><StackBar parts={(d.spread.status || []).map((r) => ({ label: r.name, value: r.n }))} /></Panel>
          <Panel title="Departments" note="Live records per department"><BarList rows={d.spread.department} unit="records" /></Panel>
          <Panel title="Locations" note="Live records per location"><BarList rows={d.spread.location} unit="records" /></Panel>
          <Panel title="Records per page" note="Live records on each inventory page"><BarList rows={d.inventories.map((i) => ({ name: i.label, n: i.active }))} unit="records" /></Panel>
          <Panel title="Discovered VMs" note="VMs found by each discovery"><StackBar parts={servers.map((p, i) => ({ label: p.label, value: p.vms, color: [COLORS.lav, COLORS.tan, COLORS.gry][i] }))} empty="No VMs discovered yet." /></Panel>
          {m.total > 0 && <Panel title="VM migration" note="All projects"><StackBar parts={(m.by_status || []).map((r, i) => ({ label: r.name, value: r.n, color: MIG_COLOR[r.name] || PALETTE[(4 + i) % PALETTE.length] }))} /></Panel>}
          {has('tenable') && <Panel title="Tenable data" note="The current vulnerability import"><p style={{ margin: 0, color: 'var(--muted)', fontSize: 13 }}>{d.tenable ? `${int(d.tenable.row_count)} assets imported ${dayjs(d.tenable.imported_at).format('D MMM YYYY, HH:mm')}` : 'No Tenable import yet. Import a file on the Tenable Report page.'}</p></Panel>}
        </Grid>
      </Section>

      {d.recent.length > 0 && (
        <Section title="Recent activity">
          <div className="dx-card">
            <Table size="small" rowKey="id" pagination={false} dataSource={d.recent}
              columns={[{ title: 'When', dataIndex: 'created_at', render: (v) => dayjs(v).format('D MMM HH:mm'), width: 130 }, { title: 'User', dataIndex: 'user_email' }, { title: 'Action', dataIndex: 'action' }, { title: 'On', render: (_, r) => `${r.entity || ''}${r.entity_id ? ` #${r.entity_id}` : ''}` }]} />
          </div>
        </Section>
      )}
    </div>
  );
}
