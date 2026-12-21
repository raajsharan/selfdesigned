// The overview tabs of the Dashboard page: Executive Overview, Asset Inventory and Infrastructure, as extra tabs beside the existing Estate overview (which is passed in and shown as it always was).
// Read-only. The server works every figure out from the pages the signed-in user may open, so nobody sees a number for a page that is closed to them.
// The heavy parts (charts, the world map) are loaded only when their tab is first opened, so the Dashboard itself stays as light as it was.
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Skeleton, Tabs, Typography } from 'antd';
import { BlockOutlined, CloudServerOutlined, DashboardOutlined, HomeOutlined, ReloadOutlined } from '@ant-design/icons';
import api, { errMsg } from '../../api/client';
import { useAuth } from '../../context/AuthContext';
import { useThemeMode } from '../../context/ThemeContext';
import './overview.css';

const ExecutiveOverview = lazy(() => import('./ExecutiveOverview.jsx'));
const AssetInventory = lazy(() => import('./AssetInventory.jsx'));
const Infrastructure = lazy(() => import('./Infrastructure.jsx'));

const DISCOVERY_PAGES = ['vmware', 'proxmox', 'hyperv'];
const LABELS = {
  estate: <span><HomeOutlined /> Estate overview</span>,
  executive: <span><DashboardOutlined /> Executive Overview</span>,
  assets: <span><BlockOutlined /> Asset Inventory</span>,
  infrastructure: <span><CloudServerOutlined /> Infrastructure</span>,
};
const SOURCE = { executive: 'inventory', assets: 'inventory', infrastructure: 'infrastructure' };   // which answer of the server each tab shows

/** `estate` is the existing Dashboard content (null when the user may open the overview tabs but not the Dashboard itself). */
export default function OverviewTabs({ estate }) {
  const { has } = useAuth(); const { mode } = useThemeMode();
  const isDark = mode === 'dark'; const chartTheme = isDark ? 'classicDark' : 'classic';
  const canInfra = DISCOVERY_PAGES.some((k) => has(k));
  const hasEstate = !!estate;
  const keys = useMemo(() => [...(hasEstate ? ['estate'] : []), 'executive', 'assets', ...(canInfra ? ['infrastructure'] : [])], [hasEstate, canInfra]);
  const [picked, setPicked] = useState(keys[0]);   // always opens on the first tab: the Dashboard looks as it always did until a tab is chosen
  const tab = keys.includes(picked) ? picked : keys[0];

  const [data, setData] = useState({ inventory: null, infrastructure: null });
  const [busy, setBusy] = useState({ inventory: false, infrastructure: false });
  const [err, setErr] = useState({ inventory: null, infrastructure: null });
  const seq = useRef({ inventory: 0, infrastructure: 0 });

  const load = useCallback((which) => {
    const mine = ++seq.current[which];   // an answer to an older request must not replace a newer one
    setBusy((b) => ({ ...b, [which]: true })); setErr((e) => ({ ...e, [which]: null }));
    api.get(`/overview/${which}`)
      .then((r) => { if (seq.current[which] === mine) setData((d) => ({ ...d, [which]: r.data })); })
      .catch((e) => { if (seq.current[which] === mine) setErr((x) => ({ ...x, [which]: errMsg(e) })); })
      .finally(() => { if (seq.current[which] === mine) setBusy((b) => ({ ...b, [which]: false })); });
  }, []);

  // A tab loads its data the first time it is shown; the other answer waits until its tab is asked for.
  const which = SOURCE[tab] || null;
  useEffect(() => { if (which && data[which] === null && !busy[which] && !err[which]) load(which); }, [which, data, busy, err, load]);

  let pane = null;
  if (which) {
    const current = data[which]; const stamp = current?.generated_at ? new Date(current.generated_at).toLocaleTimeString() : null;
    let body;
    if (err[which] && !current) {
      body = <Alert type="error" showIcon message="The overview could not be loaded" description={err[which]} action={<Button size="small" onClick={() => load(which)}>Try again</Button>} />;
    } else if (!current) {
      body = <Skeleton active paragraph={{ rows: 8 }} />;
    } else {
      const Pane = tab === 'executive' ? ExecutiveOverview : tab === 'assets' ? AssetInventory : Infrastructure;
      body = <Suspense fallback={<Skeleton active paragraph={{ rows: 8 }} />}><Pane data={current} isDark={isDark} chartTheme={chartTheme} /></Suspense>;
    }
    pane = (
      <div className="page ov">
        <div className="ov-toolbar">
          {stamp && <Typography.Text type="secondary" style={{ fontSize: 12 }}>Updated {stamp}</Typography.Text>}
          <Button icon={<ReloadOutlined />} loading={busy[which]} onClick={() => load(which)}>Refresh</Button>
        </div>
        {err[which] && current && <Alert type="warning" showIcon closable message="The last refresh failed, so these figures may be out of date" description={err[which]} style={{ marginBottom: 16 }} />}
        {body}
      </div>
    );
  }

  // The content of the open tab sits inside its tab panel (so the tabs and their panel are tied together for a screen reader and the keyboard); the other panels hold nothing.
  const items = keys.map((k) => ({ key: k, label: LABELS[k], children: k === tab ? (k === 'estate' ? estate : pane) : null }));
  return <Tabs className="ov-tabs" activeKey={tab} onChange={setPicked} items={items} destroyInactiveTabPane />;
}
