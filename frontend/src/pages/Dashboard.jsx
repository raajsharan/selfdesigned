// Home: the page the app opens on. A banner with the headline figures, what needs attention, a tile for every page the user may open
// (with a live figure where there is one), then the shape of the estate and the latest activity. All figures come from GET /api/dashboard,
// which only counts what the signed-in user may open; the tiles come from the same permissions as the sidebar menu.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Alert, App, Button, Input, Spin, Table } from 'antd';
import { SearchOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import api, { errMsg } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { useBranding } from '../context/BrandingContext';
import { usePages } from '../context/PagesContext';
import { orderedGroups, rankFrom } from '../nav';
import { Attention, BarList, COLORS, Donut, Grid, Hero, PALETTE, Panel, Section, StackBar } from '../components/dashkit';
import Launchpad from './Dashboard/Launchpad';
import { STALE_DAYS, buildGroups, firstName, fmt, greeting, summarize, tileCount } from './Dashboard/model';

const MIG_COLOR = { Migrated: COLORS.lav, Pending: COLORS.gry, 'In Progress': COLORS.tan, Blocked: PALETTE[3] };

export default function Dashboard() {
  const { message } = App.useApp();
  const [d, setD] = useState(null); const [err, setErr] = useState(''); const [loading, setLoading] = useState(false); const [at, setAt] = useState(null);
  const [order, setOrder] = useState([]);
  const seq = useRef(0);        // only the newest request may change the screen
  const hasData = useRef(false);   // a failed refresh keeps the figures on screen and says so; a failed first load shows the error instead

  const load = useCallback(() => {
    const n = ++seq.current; setLoading(true);
    return api.get('/dashboard')
      .then((r) => { if (n === seq.current) { hasData.current = true; setD(r.data); setErr(''); setAt(new Date()); } })
      .catch((e) => { if (n === seq.current) { setErr(errMsg(e)); if (hasData.current) message.error(`Could not refresh: ${errMsg(e)}`); } })
      .finally(() => { if (n === seq.current) setLoading(false); });
  }, [message]);
  useEffect(() => { load(); api.get('/nav-order').then((r) => setOrder(r.data)).catch(() => {}); }, [load]);

  if (!d) return err
    ? <div className="page"><Alert type="error" showIcon message="Could not load the dashboard" description={err} action={<Button size="small" onClick={load} loading={loading}>Try again</Button>} /></div>
    : <div className="page"><Spin /></div>;
  return <Home d={d} order={order} at={at} loading={loading} onRefresh={load} />;
}

function Home({ d, order, at, loading, onRefresh }) {
  const { user, pages, has } = useAuth(); const { app_name, logo_data_url } = useBranding(); const { pages: designed } = usePages();
  const [q, setQ] = useState('');
  const s = useMemo(() => summarize(d), [d]);

  // Same pages and order as the sidebar: the built-in ones the user may open, and the designed ones (named in the Page Designer).
  const groups = useMemo(() => orderedGroups(pages, order), [pages, order]);
  const designedSorted = useMemo(() => { const rank = rankFrom(order); return [...designed].sort((a, b) => rank(`page:${a.slug}`) - rank(`page:${b.slug}`)); }, [designed, order]);
  const all = useMemo(() => buildGroups({ groups, designed: designedSorted, d }), [groups, designedSorted, d]);
  const shown = useMemo(() => (q.trim() ? buildGroups({ groups, designed: designedSorted, d, query: q }) : all), [q, groups, designedSorted, d, all]);
  const total = tileCount(all);

  const name = firstName(user);
  const m = d.migration || {};
  const ribbon = [
    { value: fmt(s.live), label: 'live records' },
    ...(s.decom ? [{ value: fmt(s.decom), label: 'decommissioned' }] : []),
    ...(s.discovered || s.serverTotal ? [{ value: fmt(s.discovered), label: 'VMs discovered' }] : []),
    ...(s.migrationTotal ? [{ value: `${Math.round((100 * s.migrated) / s.migrationTotal)}%`, label: 'VMs migrated' }] : []),
    { value: fmt(s.attention), label: s.attention === 1 ? 'thing needs attention' : 'things need attention' },
  ];

  return (
    <div className="page dx">
      <Hero title={`${greeting()}${name ? `, ${name}` : ''}`} logo={logo_data_url} ribbon={ribbon}
        asof={<>{app_name}. {at ? `Updated ${dayjs(at).format('HH:mm')}. ` : ''}<button type="button" className="hm-link" onClick={onRefresh} disabled={loading}>{loading ? 'Refreshing...' : 'Refresh'}</button></>}>
        <b>{fmt(s.live)}</b> live records on <b>{fmt(s.inventoryPages)}</b> inventory {s.inventoryPages === 1 ? 'page' : 'pages'}
        {s.discovered ? <>. Discovery sees <b>{fmt(s.discovered)}</b> VMs on <b>{fmt(s.serverTotal)}</b> servers</> : null}
        {s.migrationTotal ? <>. VM migration is <b>{fmt(Math.round((100 * s.migrated) / s.migrationTotal))}%</b> done</> : null}.
        {' '}{s.attention ? <>Worth a look: <b>{fmt(s.attention)}</b> below.</> : 'Nothing needs attention.'}
      </Hero>
      {!d.inventories.length && !designed.length && has('admin-pages') && (
        <div className="dx-card" style={{ marginTop: 16 }}><b>No pages yet</b><p style={{ margin: '6px 0 0', color: 'var(--muted)' }}>Nothing is built in: you design the pages that hold your data. <Link to="/admin/pages">Open the Page Designer</Link></p></div>
      )}

      <Section title="Worth a look">
        {s.attention === 0 ? <div className="dx-card hm-allclear">Nothing needs attention right now.</div> : (
          <Attention items={[
            { title: 'Discovery errors', show: s.withErrors > 0, body: <><b>{fmt(s.withErrors)}</b> of <b>{fmt(s.serverTotal)}</b> discovery servers reported an error on their last run. Open the Servers tab of the VMware, Proxmox or Windows Hypervisor page.</> },
            { title: 'Servers switched off', show: s.disabled > 0, body: <><b>{fmt(s.disabled)}</b> discovery servers are disabled, usually because their login is missing. They are not being discovered.</> },
            { title: 'Discovery is behind', show: s.stale.length > 0, body: <>{s.stale.map((p) => p.label).join(', ')}: no discovery has finished in the last <b>{STALE_DAYS}</b> days, so those VM lists may be out of date.</> },
          ]} />
        )}
      </Section>

      <div className="hm-head">
        <h2 className="dx-h2">Go to</h2>
        <Input className="hm-find" allowClear prefix={<SearchOutlined />} placeholder="Filter pages" aria-label="Filter pages" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      {q.trim() ? <p className="hm-count" role="status">Showing <b>{tileCount(shown)}</b> of <b>{total}</b> pages</p> : null}
      <Launchpad groups={shown} empty={q.trim() ? 'No page matches that. Clear the filter to see them all.' : 'No pages are assigned to your account yet. Ask an administrator.'} />

      {(s.live > 0 || s.discovered > 0 || s.migrationTotal > 0) && <Section title="The estate" lede="Live records on the pages you can open, and what discovery and migration have found.">
        <Grid>
          <Panel title="Operating systems" note="Live records, all pages you can open"><Donut parts={(d.spread.os || []).map((r) => ({ label: r.name, value: r.n }))} /></Panel>
          <Panel title="Status" note="Live records by server status"><StackBar parts={(d.spread.status || []).map((r) => ({ label: r.name, value: r.n }))} /></Panel>
          <Panel title="Departments" note="Live records per department"><BarList rows={d.spread.department} unit="records" /></Panel>
          <Panel title="Locations" note="Live records per location"><BarList rows={d.spread.location} unit="records" /></Panel>
          <Panel title="Records per page" note="Live records on each inventory page"><BarList rows={d.inventories.map((i) => ({ name: i.label, n: i.active }))} unit="records" /></Panel>
          <Panel title="Discovered VMs" note="VMs found by each discovery"><StackBar parts={s.platforms.map((p, i) => ({ label: p.label, value: p.vms, color: [COLORS.lav, COLORS.tan, COLORS.gry][i] }))} empty="No VMs discovered yet." /></Panel>
          {s.migrationTotal > 0 && <Panel title="VM migration" note="All projects"><StackBar parts={(m.by_status || []).map((r, i) => ({ label: r.name, value: r.n, color: MIG_COLOR[r.name] || PALETTE[(4 + i) % PALETTE.length] }))} /></Panel>}
        </Grid>
      </Section>}

      {d.recent.length > 0 && (
        <Section title="Recent activity">
          <div className="dx-card">
            <Table size="small" rowKey="id" pagination={false} dataSource={d.recent} scroll={{ x: 'max-content' }}
              columns={[{ title: 'When', dataIndex: 'created_at', render: (v) => dayjs(v).format('D MMM HH:mm'), width: 130 }, { title: 'User', dataIndex: 'user_email' }, { title: 'Action', dataIndex: 'action' }, { title: 'On', render: (_, r) => `${r.entity || ''}${r.entity_id ? ` #${r.entity_id}` : ''}` }]} />
          </div>
        </Section>
      )}
    </div>
  );
}
