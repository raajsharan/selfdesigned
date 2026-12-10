// The "Dashboard" tab of the discovery pages (VMware, Proxmox, Windows Hypervisor): a banner with the headline number, four rings that each answer one
// question about the same VMs, the servers (click a bar to filter the list), the operating systems, the hosts and clusters, then every server in one table.
import { useMemo, useRef, useState } from 'react';
import { Input, Segmented, Table } from 'antd';
import dayjs from 'dayjs';
import { useBranding } from '../context/BrandingContext';
import { pager } from '../utils/pager';
import { Attention, BarList, COLORS, Grid, Hero, Key, Panel, Ring, Rings, Section, StackRows, dec1, int, pct } from './dashkit';

const TITLE = { vmware: 'VMware estate', proxmox: 'Proxmox estate', hyperv: 'Windows Hypervisor estate' };
const BIG_LABEL = { vmware: 'VMs discovered across vCenter and ESXi', proxmox: 'VMs discovered across the Proxmox servers', hyperv: 'VMs discovered across the Hyper-V hosts' };
const HOST_WORD = { vmware: 'ESXi hosts', proxmox: 'nodes', hyperv: 'hosts' };
const OFF_WORD = { vmware: 'Powered off', proxmox: 'Stopped', hyperv: 'Off' };
const OTHER_WORD = { vmware: 'Suspended', proxmox: 'Paused', hyperv: 'Paused or other' };
const METRICS = [{ value: 'n', label: 'VMs' }, { value: 'cpus', label: 'vCPUs' }, { value: 'memory_gb', label: 'Memory' }, { value: 'with_snapshots', label: 'Snapshots' }, { value: 'off', label: 'Off' }];
const UNIT = { n: 'VMs', cpus: 'vCPUs', memory_gb: 'GB of memory', with_snapshots: 'VMs with snapshots', off: 'VMs off' };
const SIZES = [['1–5 VMs', 1, 5], ['6–10 VMs', 6, 10], ['11–20 VMs', 11, 20], ['21–40 VMs', 21, 40], ['41+ VMs', 41, Infinity]];
const BLUE = '#007DE7';
const isDefaultName = (n) => /^localhost(\.|$)/i.test(String(n || ''));
/** on / off / other for a power state of any of the three platforms (POWERED_ON, running, Running ...). */
const powerOf = (s) => (/^(powered_on|running|on)$/i.test(String(s)) ? 'on' : /^(powered_off|stopped|off|saved)$/i.test(String(s)) ? 'off' : 'other');
/** Windows blue (VMware says "Microsoft Windows Server ...", Proxmox "win10"), Linux and the rest of the Unix family lavender, unknown grey. */
const osColor = (name) => (/windows|^(win\d|w2k|wxp|wvista)/i.test(String(name)) ? BLUE : /^(other( \((32|64)-bit\))?|unknown|-)$/i.test(String(name).trim()) ? COLORS.gry : COLORS.lav);
/** "1 Hyper-V host", "3 Hyper-V hosts". */
const SERVER_NOUN = { vmware: ['vCenter or ESXi server', 'vCenter and ESXi servers'], proxmox: ['Proxmox server', 'Proxmox servers'], hyperv: ['Hyper-V host', 'Hyper-V hosts'] };

export default function DiscoveryDashboard({ type, data: d }) {
  const { logo_data_url } = useBranding();
  const [serverBy, setServerBy] = useState('n'); const [hostBy, setHostBy] = useState('n'); const [q, setQ] = useState('');
  const [picked, setPicked] = useState(null);   // a server chosen by clicking its bar: the list then shows exactly that server, not every name containing the text
  const listRef = useRef(null);
  const t = d.totals; const servers = d.by_server || [];
  const asof = d.servers && d.servers.last_discovery_at ? `Last discovery ${dayjs(d.servers.last_discovery_at).format('ddd D MMM YYYY, HH:mm')}.` : 'No discovery has finished yet.';

  const rows = useMemo(() => servers.filter((s) => (picked !== null ? String(s.name) === picked : !q || String(s.name).toLowerCase().includes(q.trim().toLowerCase()))), [servers, q, picked]);
  if (!t.total) return (
    <><Hero title={TITLE[type]} logo={logo_data_url} asof={asof}>No VMs have been discovered yet. Add a server on the Servers tab and run a discovery, or save a record for a host on its inventory page.</Hero></>
  );

  const states = d.by_state || [];
  const power = states.reduce((a, s) => { a[powerOf(s.name)] += s.n; return a; }, { on: 0, off: 0, other: 0 });
  const on = states.length ? power.on : Math.max(0, t.total - t.off); const other = Math.max(0, t.total - on - t.off);
  const checked = t.checked || 0; const inInv = Math.max(0, checked - t.not_in_inventory);
  const listed = servers.reduce((a, s) => a + s.n, 0);
  const defaults = servers.filter((s) => isDefaultName(s.name)); const defVms = defaults.reduce((a, s) => a + s.n, 0);
  const sizeRows = SIZES.map(([label, lo, hi]) => {
    const inBand = servers.filter((s) => s.n >= lo && s.n <= hi);
    return { label, segments: [{ label: 'named', value: inBand.filter((s) => !isDefaultName(s.name)).length, color: COLORS.lav }, { label: 'default-named', value: inBand.filter((s) => isDefaultName(s.name)).length, color: COLORS.tan }] };
  });
  const hasCluster = (d.by_cluster || []).length > 0;
  const hostsTitle = HOST_WORD[type].charAt(0).toUpperCase() + HOST_WORD[type].slice(1);
  const switcher = (value, onChange) => <Segmented size="small" value={value} onChange={onChange} options={METRICS} />;
  // The share in a tooltip is against the whole estate, whichever measure the chart is ranked by.
  const TOT = { n: t.total, cpus: t.cpus, memory_gb: Math.round(t.memory_mb / 1024), with_snapshots: t.with_snapshots, off: t.off };
  const pick = (r) => { setPicked(String(r.name)); setQ(String(r.name)); if (listRef.current && listRef.current.scrollIntoView) listRef.current.scrollIntoView({ block: 'center', behavior: 'smooth' }); };

  return (
    <div className="dx">
      <Hero title={TITLE[type]} logo={logo_data_url} asof={asof} big={int(t.total)} bigLabel={BIG_LABEL[type]}
        ribbon={[
          { value: int(t.cpus), label: 'vCPUs allocated' }, { value: int(Math.round(t.memory_mb / 1024)), label: 'GB memory' },
          { value: dec1(t.total ? t.cpus / t.total : 0), label: 'vCPUs per VM' }, { value: dec1(servers.length ? t.total / servers.length : 0), label: 'VMs per server' },
          { value: int(t.missing), label: 'not seen last run' },
        ]}>
        {t.total === 1 ? 'It sits' : 'They sit'} on <b>{int(servers.length)}</b> {SERVER_NOUN[type][servers.length === 1 ? 0 : 1]}, and <b>{pct(on, t.total)}</b> {t.total === 1 ? 'is' : 'are'} powered on.
        {' '}{!checked ? null : inInv === checked ? <>{checked === 1 ? 'It matches' : <>All <b>{int(inInv)}</b> match</>} the inventory.</> : inInv === 0 ? 'None match the inventory.' : <>Only <b>{int(inInv)}</b> match the inventory.</>}
      </Hero>

      <Section title="Estate health" lede="Four questions about the same set of VMs. Orange marks the slice that needs attention.">
        <Rings>
          <Panel title="Power state" note="Are VMs running?">
            <Ring big={pct(on, t.total)} small="powered on" parts={[{ label: 'Powered on', value: on, color: COLORS.lav }, { label: OFF_WORD[type], value: t.off, color: COLORS.gry }, { label: OTHER_WORD[type], value: other, color: COLORS.tan }]} />
          </Panel>
          <Panel title="Snapshots" note="Old snapshots cost space and slow I/O.">
            <Ring big={pct(t.with_snapshots, t.total)} small="with snapshots" parts={[{ label: 'With snapshot', value: t.with_snapshots, color: COLORS.tan }, { label: 'No snapshot', value: Math.max(0, t.total - t.with_snapshots), color: COLORS.lav }]} />
          </Panel>
          <Panel title="Inventory match" note="Discovered VMs found in the inventory.">
            <Ring big={pct(t.not_in_inventory, checked)} small="not in inventory" parts={[{ label: 'Not in inventory', value: t.not_in_inventory, color: COLORS.tan }, { label: 'In inventory', value: inInv, color: COLORS.lav }]} />
          </Panel>
          <Panel title="Server naming" note="VMs by whether their server has a real name.">
            <Ring big={pct(defVms, listed)} small="default names" parts={[{ label: 'Default localhost name', value: defVms, color: COLORS.tan }, { label: 'Named server', value: Math.max(0, listed - defVms), color: COLORS.lav }, { label: 'Not attributed', value: Math.max(0, t.total - listed), color: COLORS.gry }]} />
          </Panel>
        </Rings>
      </Section>

      {(t.missing > 0 || (d.servers && d.servers.with_errors > 0)) && (
        <Section title="Worth a look">
          <Attention items={[
            { title: 'Servers with errors', show: !!(d.servers && d.servers.with_errors), body: <><b>{int(d.servers && d.servers.with_errors)}</b> of <b>{int(d.servers && d.servers.total)}</b> servers reported an error on their last discovery. See the Servers tab.</> },
            { title: 'Stale VMs', show: t.missing > 0, body: <><b>{int(t.missing)}</b> VMs were not seen in the last discovery. They may have been deleted or moved.</> },
          ]} />
        </Section>
      )}

      <Section title="Servers" lede="Click a bar to filter the server list below.">
        <Grid>
          <Panel title="Busiest servers" note="Ranked by the measure on the right, top 15. Orange: still has a default localhost name." right={switcher(serverBy, setServerBy)}>
            <BarList rows={servers} value={serverBy} limit={15} total={TOT[serverBy]} unit={UNIT[serverBy]} flag={(r) => isDefaultName(r.name)} onPick={pick} />
            <Key items={[{ label: 'Named server', color: COLORS.lav }, { label: 'Default localhost name', color: COLORS.tan }]} />
          </Panel>
          <Panel title="How big are the servers?" note="Number of servers by VM count, split by naming">
            <StackRows rows={sizeRows} />
            <Key items={[{ label: 'Named server', color: COLORS.lav }, { label: 'Default localhost name', color: COLORS.tan }]} />
          </Panel>
        </Grid>
      </Section>

      <Section title="Operating systems">
        <Panel title="Top 10 guest operating systems" note="VMs per OS and share of all VMs">
          <BarList rows={d.by_os} total={t.total} share limit={10} color={(r) => osColor(r.name)} />
          <Key items={[{ label: 'Windows', color: BLUE }, { label: 'Linux and other Unix', color: COLORS.lav }, { label: 'Other', color: COLORS.gry }]} />
        </Panel>
      </Section>

      <Section title={hasCluster ? `${hostsTitle} and clusters` : hostsTitle}>
        <Grid>
          <Panel title={`Busiest ${HOST_WORD[type]}`} note="Grouped by host name, top 15" right={switcher(hostBy, setHostBy)}>
            <BarList rows={d.by_host} value={hostBy} limit={15} total={TOT[hostBy]} unit={UNIT[hostBy]} flag={(r) => isDefaultName(r.name)} />
          </Panel>
          {hasCluster && <Panel title="Clusters" note="VMs per cluster, top 10"><BarList rows={d.by_cluster} limit={10} total={t.total} /></Panel>}
        </Grid>
      </Section>

      <Section title="Server list">
        <div className="dx-card" ref={listRef}>
          <Input allowClear placeholder="Filter servers" style={{ maxWidth: 320 }} value={q} onChange={(e) => { setPicked(null); setQ(e.target.value); }} aria-label="Filter servers" />
          <p className="dx-note" style={{ margin: '8px 0 0' }}>Showing <b>{int(rows.length)}</b> of <b>{int(servers.length)}</b> servers</p>
          <div className="dx-tablebox">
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
        </div>
      </Section>
      <p className="dx-foot">The server list adds up to <b>{int(listed)}</b> VMs{t.total !== listed ? <>, so <b>{int(Math.abs(t.total - listed))}</b> of the total {t.total > listed ? 'are not attributed to a listed server' : 'are counted on more than one row'}</> : null}. Figures come from the last discovery of each server.</p>
    </div>
  );
}
