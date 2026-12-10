// The "Dashboard" tab of the discovery pages (VMware, Proxmox, Windows Hypervisor): a summary, headline numbers, what needs a look, and the estate by
// power state, inventory match, operating system, server, host and cluster, then every server in one table.
import { useMemo, useState } from 'react';
import { Input, Segmented, Table } from 'antd';
import dayjs from 'dayjs';
import { useBranding } from '../context/BrandingContext';
import { pager } from '../utils/pager';
import { Attention, BarList, COLORS, Donut, Grid, Hero, Kpi, Kpis, Panel, Section, StackBar, dec1, int, pct } from './dashkit';

const TITLE = { vmware: 'VMware estate', proxmox: 'Proxmox estate', hyperv: 'Windows Hypervisor estate' };
const SERVER_WORD = { vmware: 'vCenter and ESXi servers', proxmox: 'Proxmox servers', hyperv: 'Hyper-V hosts' };
const HOST_WORD = { vmware: 'ESXi hosts', proxmox: 'nodes', hyperv: 'hosts' };
const OFF_WORD = { vmware: 'Powered off', proxmox: 'Stopped', hyperv: 'Off' };
const METRICS = [{ value: 'n', label: 'VMs' }, { value: 'cpus', label: 'vCPUs' }, { value: 'memory_gb', label: 'Memory' }, { value: 'with_snapshots', label: 'Snapshots' }, { value: 'off', label: 'Off' }];
const UNIT = { n: 'VMs', cpus: 'vCPUs', memory_gb: 'GB of memory', with_snapshots: 'VMs with snapshots', off: 'VMs off' };
const isDefaultName = (n) => /^localhost(\.|$)/i.test(String(n || ''));
const stateColor = (s) => (/on|run/i.test(s) && !/off/i.test(s) ? COLORS.lav : /off|stop/i.test(s) ? COLORS.gry : COLORS.tan);

export default function DiscoveryDashboard({ type, data: d }) {
  const { logo_data_url } = useBranding();
  const [serverBy, setServerBy] = useState('n'); const [hostBy, setHostBy] = useState('n'); const [q, setQ] = useState('');
  const t = d.totals; const servers = d.by_server || [];
  const on = Math.max(0, t.total - t.off);
  const hasCluster = (d.by_cluster || []).length > 0;
  const unnamed = servers.filter((s) => isDefaultName(s.name)); const unnamedVms = unnamed.reduce((a, s) => a + s.n, 0);
  const listed = servers.reduce((a, s) => a + s.n, 0);
  const rows = useMemo(() => servers.filter((s) => !q || String(s.name).toLowerCase().includes(q.toLowerCase())), [servers, q]);
  const asof = d.servers && d.servers.last_discovery_at ? `Last discovery ${dayjs(d.servers.last_discovery_at).format('ddd D MMM YYYY, HH:mm')}.` : 'No discovery has finished yet.';
  const switcher = (value, onChange) => <Segmented size="small" value={value} onChange={onChange} options={METRICS} />;

  if (!t.total) return (
    <><Hero title={TITLE[type]} logo={logo_data_url} asof={asof}>No VMs have been discovered yet. Add a server on the Servers tab and run a discovery, or save a record for a host on its inventory page.</Hero></>
  );
  return (
    <div className="dx">
      <Hero title={TITLE[type]} logo={logo_data_url} asof={asof}>
        The discovery sees <b>{int(t.total)}</b> VMs on <b>{int(servers.length)}</b> {SERVER_WORD[type]}, <b>{pct(on, t.total)}</b> of them powered on.
        {' '}Only <b>{int(t.checked - t.not_in_inventory)}</b> match the inventory, and <b>{pct(t.with_snapshots, t.total)}</b> carry snapshots.
      </Hero>

      <Section title="Estate at a glance">
        <Kpis>
          <Kpi value={int(t.total)} label="Total VMs" note={`${dec1(servers.length ? t.total / servers.length : 0)} per server`} />
          <Kpi tone="ok" value={int(on)} label="Powered on" note={`${pct(on, t.total)} of VMs`} />
          <Kpi value={int(t.off)} label={OFF_WORD[type]} note={`${pct(t.off, t.total)} of VMs`} />
          <Kpi tone="warn" value={int(t.with_snapshots)} label="With snapshots" note={`${pct(t.with_snapshots, t.total)} of VMs`} />
          <Kpi tone="warn" value={int(t.not_in_inventory)} label="Not in inventory" note={`${pct(t.not_in_inventory, t.checked)} of VMs`} />
          <Kpi value={int(t.cpus)} label="vCPUs allocated" note={`${dec1(t.total ? t.cpus / t.total : 0)} per VM`} />
          <Kpi value={int(Math.round(t.memory_mb / 1024))} label="Memory (GB)" note={`${dec1(t.total ? t.memory_mb / 1024 / t.total : 0)} GB per VM`} />
          <Kpi value={int(t.missing)} label="Not seen in last discovery" note="Stale VM count" />
        </Kpis>
      </Section>

      <Section title="Worth a look">
        <Attention items={[
          { title: 'Inventory gap', show: t.not_in_inventory > 0, body: <><b>{int(t.not_in_inventory)}</b> of <b>{int(t.checked)}</b> discovered VMs have no matching inventory record, so ownership and lifecycle are unknown.</> },
          { title: 'Snapshot sprawl', show: t.with_snapshots > 0, body: <><b>{int(t.with_snapshots)}</b> VMs (<b>{pct(t.with_snapshots, t.total)}</b>) hold snapshots. Old ones cost datastore space and slow I/O.</> },
          { title: `${OFF_WORD[type]} VMs`, show: t.off > 0, body: <><b>{int(t.off)}</b> VMs (<b>{pct(t.off, t.total)}</b>) are off. Candidates for review and decommissioning.</> },
          { title: 'Stale VMs', show: t.missing > 0, body: <><b>{int(t.missing)}</b> VMs were not seen in the last discovery. They may have been deleted or moved.</> },
          { title: 'Unnamed hosts', show: unnamed.length > 0, body: <><b>{int(unnamedVms)}</b> VMs (<b>{pct(unnamedVms, listed)}</b>) sit on <b>{int(unnamed.length)}</b> servers still named localhost.*, which are hard to tell apart.</> },
          { title: 'Servers with errors', show: !!(d.servers && d.servers.with_errors), body: <><b>{int(d.servers && d.servers.with_errors)}</b> of <b>{int(d.servers && d.servers.total)}</b> servers reported an error on their last discovery. See the Servers tab.</> },
        ]} />
      </Section>

      <Section title="Composition">
        <Grid>
          <Panel title="Power state" note="Share of all VMs"><StackBar parts={(d.by_state || []).map((s) => ({ label: s.name.replace('POWERED_', '').toLowerCase(), value: s.n, color: stateColor(s.name) }))} /></Panel>
          <Panel title="Inventory match" note="Discovered VMs with and without an inventory record">
            <Donut center={pct(t.checked - t.not_in_inventory, t.checked)} parts={[{ label: 'In inventory', value: t.checked - t.not_in_inventory, color: COLORS.lav }, { label: 'Not in inventory', value: t.not_in_inventory, color: COLORS.tan }]} />
          </Panel>
          <Panel title="Top operating systems" note="VMs per guest OS, top 10"><BarList rows={d.by_os} /></Panel>
          <Panel title="Servers" note="Ranked by the measure on the right. Orange: still has a default localhost name." right={switcher(serverBy, setServerBy)}>
            <BarList rows={servers} value={serverBy} limit={12} unit={UNIT[serverBy]} flag={(r) => isDefaultName(r.name)} />
          </Panel>
          <Panel title={`Busiest ${HOST_WORD[type]}`} note="Grouped by host name, top 15" right={switcher(hostBy, setHostBy)}>
            <BarList rows={d.by_host} value={hostBy} limit={10} unit={UNIT[hostBy]} flag={(r) => isDefaultName(r.name)} />
          </Panel>
          {hasCluster && <Panel title="Clusters" note="VMs per cluster, top 10"><BarList rows={d.by_cluster} /></Panel>}
        </Grid>
      </Section>

      <Section title="All servers">
        <div className="dx-card">
          <Input allowClear placeholder="Filter servers" style={{ maxWidth: 320 }} value={q} onChange={(e) => setQ(e.target.value)} aria-label="Filter servers" />
          <p className="dx-note" style={{ margin: '8px 0' }}>Showing <b>{int(rows.length)}</b> of <b>{int(servers.length)}</b> servers</p>
          <Table size="small" rowKey="name" dataSource={rows} pagination={pager(10, rows.length)} scroll={{ x: 'max-content' }}
            columns={[
              { title: 'Server', dataIndex: 'name', sorter: (a, b) => String(a.name).localeCompare(String(b.name)) },
              { title: 'VMs', dataIndex: 'n', align: 'right', sorter: (a, b) => a.n - b.n, defaultSortOrder: 'descend', render: int },
              { title: 'vCPUs', dataIndex: 'cpus', align: 'right', sorter: (a, b) => a.cpus - b.cpus, render: int },
              { title: 'Memory (GB)', dataIndex: 'memory_gb', align: 'right', sorter: (a, b) => a.memory_gb - b.memory_gb, render: int },
              { title: 'Snapshots', dataIndex: 'with_snapshots', align: 'right', sorter: (a, b) => a.with_snapshots - b.with_snapshots, render: int },
              { title: OFF_WORD[type], dataIndex: 'off', align: 'right', sorter: (a, b) => a.off - b.off, render: int },
              { title: 'Name', render: (_, r) => <span className={`dx-pill${isDefaultName(r.name) ? '' : ' n'}`}>{isDefaultName(r.name) ? 'Default name' : 'Named'}</span> },
            ]} />
        </div>
      </Section>
      <p className="dx-foot">The server list adds up to <b>{int(listed)}</b> VMs{t.total !== listed ? <>, so <b>{int(Math.abs(t.total - listed))}</b> of the total {t.total > listed ? 'are not attributed to a listed server' : 'are counted on more than one row'}</> : null}. Figures come from the last discovery of each server.</p>
    </div>
  );
}
