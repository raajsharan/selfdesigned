// Inventory view > Asset Inventory: totals, status, patching, operating systems, locations, departments and the newest records, all from the inventory pages the user may open.
import { Link } from 'react-router-dom';
import { Card, Col, Empty, Row, Table, Tag, Tooltip, Typography } from 'antd';
import {
  AppstoreOutlined, BugOutlined, CheckCircleOutlined, CloudServerOutlined, ClusterOutlined, DatabaseOutlined, DesktopOutlined, EnvironmentOutlined, LinuxOutlined, PauseCircleOutlined,
  QuestionCircleOutlined, SafetyCertificateOutlined, SafetyOutlined, StopOutlined, TeamOutlined, WindowsOutlined,
} from '@ant-design/icons';
import { BarChart, ColumnChart, DonutChart } from './charts.jsx';
import { Box, CardTitle, MiniBar, Ring, Tile } from './kit.jsx';
import { LOCATION_COLORS, OS_PALETTE, ago, int, locationColor, statusTone } from './helpers';

// Patching types are not good or bad by name, so they take calm colours in turn; only a missing value is grey.
const PATCH_TONES = ['blue', 'purple', 'cyan', 'yellow', 'green'];
const patchTone = (name, i) => (/^not set$/i.test(String(name)) ? 'gray' : PATCH_TONES[i % PATCH_TONES.length]);
const share = (n, total) => (total ? `${((n / total) * 100).toFixed(1).replace(/\.0$/, '')}%` : '—');

function RankTable({ rows, noun, color }) {
  const total = rows.reduce((s, r) => s + r.n, 0); const max = rows.reduce((m, r) => Math.max(m, r.n), 0);
  return (
    <Table size="small" rowKey="name" dataSource={rows} pagination={false} rowClassName="ov-row" locale={{ emptyText: 'No data yet' }}
      columns={[
        { title: noun, dataIndex: 'name', ellipsis: true, render: (v) => v || '—' },
        { title: 'Records', dataIndex: 'n', align: 'right', width: 90, render: (v) => int(v) },
        { title: 'Share', dataIndex: 'n', width: 130, render: (v) => <span className="ov-pair"><MiniBar count={v} max={max} color={color} width={60} /><Typography.Text type="secondary" style={{ fontSize: 12 }}>{share(v, total)}</Typography.Text></span> },
      ]} />
  );
}

export default function AssetInventory({ data, chartTheme }) {
  const a = data.assets; const days = data.scope.patch_days;
  if (!a.total && !a.decommissioned) return <Card className="ov-card"><Empty description="No records on the pages you may open" /></Card>;
  const patchPct = a.scope ? (a.patched / a.scope) * 100 : 0;
  const activePct = a.total ? (a.active / a.total) * 100 : 0;
  const statuses = a.by_status; const patchTypes = a.by_patching;
  return (
    <div>
      <div className="ov-grid">
        <Tile icon={<DatabaseOutlined />} value={a.total} label="Total assets" tone="blue" />
        <Tile icon={<DesktopOutlined />} value={a.servers} label="Servers" tone="cyan" />
        <Tile icon={<ClusterOutlined />} value={a.hosts} label="Hypervisor hosts" tone="purple" title="ESXi and Proxmox VE hosts" />
        <Tile icon={<StopOutlined />} value={a.decommissioned} label="Decommissioned" tone="gray" title="Kept for the record; not counted in the other figures" />
        <Tile icon={<CheckCircleOutlined />} value={a.active} label="Active" tone="green" />
        <Tile icon={<PauseCircleOutlined />} value={a.not_active} label="Not active" tone="orange" />
        <Tile icon={<SafetyCertificateOutlined />} value={a.patched} label={`Patched (${days} days)`} tone="green" />
        <Tile icon={<SafetyCertificateOutlined />} value={a.not_patched} label="Not patched" tone="red" title="Records in scope whose last patched date is older than the threshold, or missing" />
        {/* null = the user may not open that agent's page (Nessus status / Software status): no tile at all, not a zero */}
        {a.nessus_installed !== null && a.nessus_installed !== undefined && <Tile icon={<BugOutlined />} value={a.nessus_installed} label="Nessus agent installed" tone="blue" />}
        {a.me_installed !== null && a.me_installed !== undefined && <Tile icon={<SafetyOutlined />} value={a.me_installed} label="ManageEngine installed" tone="green" />}
        <Tile icon={<WindowsOutlined />} value={a.windows} label="Windows" tone="blue" />
        <Tile icon={<LinuxOutlined />} value={a.linux} label="Linux" tone="yellow" />
        <Tile icon={<QuestionCircleOutlined />} value={a.other_os} label="Other / unknown OS" tone="gray" />
      </div>

      <Row gutter={[16, 16]} className="ov-gap">
        <Col xs={24} lg={12}>
          <Card className="ov-card" style={{ height: '100%' }} title={<CardTitle icon={<CheckCircleOutlined />} color="#389e0d" bg="rgba(34,197,94,0.14)" title="Active status" sub="Live records by server status" />}>
            <div className="ov-pair" style={{ gap: 24, alignItems: 'flex-start', flexWrap: 'wrap' }}>
              <Ring percent={activePct} color="#22c55e" caption={`${int(a.active)} of ${int(a.total)} active`} />
              <div className="ov-grid tight" style={{ flex: 1, minWidth: 220 }}>
                {statuses.map((s, i) => <Box key={s.name} value={s.n} label={s.name} tone={statusTone(s.name, i)} />)}
              </div>
            </div>
          </Card>
        </Col>
        <Col xs={24} lg={12}>
          <Card className="ov-card" style={{ height: '100%' }} title={<CardTitle icon={<SafetyCertificateOutlined />} color="#1d4ed8" bg="rgba(59,130,246,0.14)" title="Patching status"
            sub={`Last patched within ${days} days, among records in scope`} help="Records with the status NA or Not in Scope are not in scope. The threshold is set in Compliance Config." />}>
            {a.scope === 0 ? <Empty description="No records in scope" /> : (
              <div className="ov-pair" style={{ gap: 24, alignItems: 'flex-start', flexWrap: 'wrap' }}>
                <Ring percent={patchPct} color={patchPct >= data.scope.patch_target ? '#22c55e' : '#fa8c16'} caption={`${int(a.patched)} of ${int(a.scope)} patched`} />
                <div className="ov-grid tight" style={{ flex: 1, minWidth: 220 }}>
                  {patchTypes.map((p, i) => <Box key={p.name} value={p.n} label={p.name} tone={patchTone(p.name, i)} />)}
                </div>
              </div>
            )}
          </Card>
        </Col>
      </Row>

      <Row gutter={[16, 16]} className="ov-gap">
        <Col xs={24} lg={12}>
          <Card className="ov-card" style={{ height: '100%' }} title={<CardTitle icon={<DesktopOutlined />} color="#0e7490" bg="rgba(6,182,212,0.14)" title="Operating systems" sub="Live records by OS" />}>
            <DonutChart rows={a.by_os} colors={OS_PALETTE} theme={chartTheme} centerLabel="records" />
          </Card>
        </Col>
        <Col xs={24} lg={12}>
          <Card className="ov-card" style={{ height: '100%' }} title={<CardTitle icon={<CheckCircleOutlined />} color="#389e0d" bg="rgba(34,197,94,0.14)" title="Server status" sub="How many records are in each status" />}>
            <ColumnChart rows={statuses} colors={statuses.map((s, i) => LOCATION_COLORS[i % LOCATION_COLORS.length])} theme={chartTheme} />
          </Card>
        </Col>
      </Row>

      <Card className="ov-card ov-gap" title={<CardTitle icon={<EnvironmentOutlined />} color="#13a8a8" bg="rgba(19,168,168,0.14)" title="Records by location" sub="The 12 largest locations; the rest are grouped as Everything else" />}>
        <Row gutter={[24, 16]} align="top">
          <Col xs={24} lg={14}><ColumnChart rows={a.by_location} colors={a.by_location.map((_, i) => locationColor(i))} theme={chartTheme} height={280} /></Col>
          <Col xs={24} lg={10}><RankTable rows={a.by_location} noun="Location" color="#13a8a8" /></Col>
        </Row>
      </Card>

      <Row gutter={[16, 16]} className="ov-gap">
        <Col xs={24} lg={12}>
          <Card className="ov-card" style={{ height: '100%' }} title={<CardTitle icon={<TeamOutlined />} color="#722ed1" bg="rgba(114,46,209,0.12)" title="Records by department" sub="Live records by their Department field" />}>
            <BarChart rows={a.by_department} color="#722ed1" theme={chartTheme} />
          </Card>
        </Col>
        <Col xs={24} lg={12}>
          <Card className="ov-card" style={{ height: '100%' }} title={<CardTitle icon={<AppstoreOutlined />} color="#1677ff" bg="rgba(22,119,255,0.12)" title="Records by inventory page" sub="Open a page to see its records" />}>
            <Table size="small" rowKey="slug" dataSource={a.by_page} pagination={false} rowClassName="ov-row" locale={{ emptyText: 'No pages yet' }}
              columns={[
                { title: 'Page', dataIndex: 'title', ellipsis: true, render: (v, r) => <Link to={`/p/${r.slug}`}>{v}</Link> },
                { title: 'Live', dataIndex: 'n', align: 'right', width: 80, render: (v) => int(v) },
                { title: 'Decommissioned', dataIndex: 'decommissioned', align: 'right', width: 130, render: (v) => (v ? int(v) : <Typography.Text type="secondary">0</Typography.Text>) },
              ]} />
          </Card>
        </Col>
      </Row>

      <Card className="ov-card ov-gap" title={<CardTitle icon={<CloudServerOutlined />} color="#d46b08" bg="rgba(250,140,22,0.14)" title="Recently added assets" sub="The newest live records across your pages" />}>
        <Table size="small" rowKey={(r) => `${r.page}-${r.id}`} dataSource={a.recent} pagination={false} rowClassName="ov-row" scroll={{ x: 'max-content' }} locale={{ emptyText: 'No records yet' }}
          columns={[
            { title: 'Name', dataIndex: 'name', render: (v, r) => <Link to={`/p/${r.page}`}>{v || '—'}</Link> },
            { title: 'Page', dataIndex: 'page_title', render: (v) => <Tag>{v}</Tag> },
            { title: 'IP address', dataIndex: 'ip_address', render: (v) => v || '—' },
            { title: 'OS', dataIndex: 'os_type', render: (v) => v || '—' },
            { title: 'Status', dataIndex: 'server_status', render: (v, r, i) => (v ? <Tag color={v === 'Active' ? 'success' : 'default'}>{v}</Tag> : '—') },
            { title: 'Location', dataIndex: 'location', render: (v) => v || '—' },
            { title: 'Added', dataIndex: 'created_at', align: 'right', render: (v) => <Tooltip title={new Date(v).toLocaleString()}>{ago(v)}</Tooltip> },
          ]} />
      </Card>
    </div>
  );
}
