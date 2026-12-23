// Inventory view > Executive Overview: four headline numbers, the locations on a map, agent coverage by location, discovery alerts and recent activity.
import { Link } from 'react-router-dom';
import { Button, Card, Col, Empty, List, Row, Space, Table, Tag, Tooltip, Typography } from 'antd';
import {
  BlockOutlined, BugOutlined, CheckCircleOutlined, ClockCircleOutlined, DesktopOutlined, DisconnectOutlined, EnvironmentOutlined, FundOutlined, HddOutlined, KeyOutlined,
  SafetyCertificateOutlined, SafetyOutlined, ThunderboltOutlined,
} from '@ant-design/icons';
import { Pie } from '@ant-design/plots';
import { CardTitle, Kpi, Legend, Ring } from './kit.jsx';
import WorldMap from './WorldMap.jsx';
import { actionLabel, ago, int, locationColor, pctText } from './helpers';

const PLATFORM_COLOR = { vmware: 'purple', proxmox: 'blue', hyperv: 'magenta' };
const SHOWN = 6;   // legend rows before "+ n more"

/** A donut of one breakdown by location, with its total in the middle and the list beside it. */
function LocationDonut({ icon, label, rows, theme }) {
  const total = rows.reduce((s, r) => s + r.count, 0);
  const shown = rows.slice(0, SHOWN); const rest = rows.slice(SHOWN);
  return (
    <div className="ov-mini">
      <div className="ov-ring" role="img" aria-label={`${label}: ${int(total)}`}>
        {rows.length > 0 && <Pie data={rows.map((r) => ({ key: r.location, value: r.count }))} angleField="value" colorField="key" innerRadius={0.7} radius={0.95} scale={{ color: { range: rows.map((_, i) => locationColor(i)) } }}
          legend={false} tooltip={false} animate={false} label={false} height={110} width={110} theme={theme} autoFit={false} />}
        <div className="ov-ring-c"><b>{int(total)}</b></div>
      </div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div className="ov-mini-t">{icon}{label}</div>
        {rows.length === 0 ? <span className="ov-note">No location data yet.</span> : (
          <>
            <Legend rows={shown} color={locationColor} value={(r) => int(r.count)} />
            {rest.length > 0 && <div className="ov-note">+ {rest.length} more ({int(rest.reduce((s, r) => s + r.count, 0))})</div>}
          </>
        )}
      </div>
    </div>
  );
}

/** One agent's install rate: a ring with the overall share and the share of each location beside it. */
function AgentRing({ icon, label, color, rows, pick }) {
  const total = rows.reduce((s, r) => s + r.total, 0); const installed = rows.reduce((s, r) => s + pick(r).installed, 0);
  const overall = total ? Math.round((installed / total) * 1000) / 10 : 0;
  const shown = rows.slice(0, SHOWN); const rest = rows.length - shown.length;
  return (
    <div className="ov-mini">
      <Ring percent={overall} color={color} caption={`${int(installed)} of ${int(total)}`} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div className="ov-mini-t">{icon}{label}</div>
        <Legend rows={shown.map((r) => ({ location: r.location, p: pick(r) }))} color={locationColor} value={(r) => pctText(r.p.pct)} />
        {rest > 0 && <div className="ov-note">+ {rest} more locations</div>}
      </div>
    </div>
  );
}

function Alerts({ d }) {
  const alerts = d.alerts || [];
  return (
    <Card className="ov-card" style={{ height: '100%' }}
      title={<CardTitle icon={<DisconnectOutlined />} color="#ff4d4f" bg="rgba(255,77,79,0.12)" title="Discovery Alerts" sub="Discovery servers that are switched on and failed their last discovery" />}>
      {alerts.length === 0 ? (
        <Empty image={<CheckCircleOutlined style={{ fontSize: 32, color: '#52c41a' }} />} description="Every discovery server is healthy" style={{ padding: '16px 0' }} />
      ) : (
        // up to 50 servers can be listed: the list keeps a fixed height and scrolls inside the card; tabIndex lets the keyboard scroll it too
        <div className="ov-scroll" tabIndex={0} role="region" aria-label={`Discovery servers that failed their last discovery: ${alerts.length}`}>
          <List size="small" dataSource={alerts} renderItem={(a) => (
            <List.Item>
              <List.Item.Meta
                avatar={a.auth ? <KeyOutlined style={{ color: '#faad14' }} /> : <DisconnectOutlined style={{ color: '#ff4d4f' }} />}
                title={<Space size={6} wrap><Tag color={PLATFORM_COLOR[a.platform]}>{a.label}</Tag><Typography.Text strong>{a.server}</Typography.Text>{a.auth && <Tag color="warning">Credential error</Tag>}</Space>}
                description={<Tooltip title={a.error}><Typography.Paragraph type="secondary" style={{ margin: 0, fontSize: 12 }} ellipsis={{ rows: 2 }}>{a.host}: {a.error}</Typography.Paragraph></Tooltip>} />
            </List.Item>
          )} />
        </div>
      )}
    </Card>
  );
}

function Activity({ rows }) {
  return (
    <Card className="ov-card" style={{ height: '100%' }}
      title={<CardTitle icon={<ClockCircleOutlined />} color="#7c3aed" bg="rgba(124,58,237,0.14)" title="Recent Activity" sub="The latest actions across the inventory tool" />}
      extra={<Link to="/admin/audit"><Button size="small">View all</Button></Link>}>
      <Table rowKey="id" size="small" dataSource={rows} pagination={false} rowClassName="ov-row" scroll={{ x: 'max-content' }} locale={{ emptyText: 'No activity yet' }}
        columns={[
          { title: 'User', dataIndex: 'user_email', render: (v) => v || '—' },
          { title: 'Action', dataIndex: 'action', width: 130, render: (a) => <Tag>{actionLabel(a)}</Tag> },
          { title: 'What', render: (_, r) => (r.entity ? <>{r.entity}{r.entity_id ? <Typography.Text type="secondary"> · {r.entity_id}</Typography.Text> : null}</> : '—') },
          { title: 'When', dataIndex: 'created_at', width: 110, align: 'right', render: (v) => <Tooltip title={new Date(v).toLocaleString()}>{ago(v)}</Tooltip> },
        ]} />
    </Card>
  );
}

export default function ExecutiveOverview({ data, isDark, chartTheme }) {
  const h = data.headline; const p = h.patching; const a = h.agents; const hs = h.health; const days = data.scope.patch_days;
  // the share each part really has in the score (the nominal weights only apply when no part is missing)
  const partText = (hs.parts || []).map((x) => `${x.key} ${x.share}%`).join(', ');
  // The agent figures are for users who may open the Nessus status and Software status pages: `a` is null when neither is open, and a closed agent has no block.
  const src = a ? a.sources : { nessus: false, me: false };
  const agentNames = [src.me && 'ManageEngine', src.nessus && 'Nessus'].filter(Boolean).join(' & ');
  const checkedText = a ? [src.me && `ManageEngine ${int(a.me.checked)}`, src.nessus && `Nessus ${int(a.nessus.checked)}`].filter(Boolean).join(' and ') : '';
  const kpiSpan = a ? 6 : 8;
  const hasAlertsCard = (data.discovery_platforms || []).length > 0;
  const hasActivity = Array.isArray(data.recent_activity);
  return (
    <div>
      <Row gutter={[16, 16]}>
        <Col xs={24} sm={12} lg={kpiSpan}>
          <Kpi label="Total Inventory" value={h.total} sub={`${int(h.decommissioned)} decommissioned · ${int(h.pages)} ${h.pages === 1 ? 'page' : 'pages'}`} icon={<BlockOutlined />} delay={0}
            help="Live records (not deleted, not decommissioned) on the inventory pages you may open." />
        </Col>
        <Col xs={24} sm={12} lg={kpiSpan}>
          <Kpi label="Patching Compliance" value={p.percent ?? 0} decimals={1} suffix="%" text={p.percent === null ? '—' : undefined} tone={p.percent === null ? '' : p.meets_target ? 'ov-ok' : 'ov-warn'} delay={60} icon={<SafetyCertificateOutlined />}
            sub={p.percent === null ? 'No records in scope' : `${int(p.patched)} of ${int(p.scope)} patched in the last ${days} days · target ${data.scope.patch_target}%`}
            help={`Records in scope (not NA or Not in Scope) whose last patched date is within the last ${days} days. The threshold and the target are set in Compliance Config; the Weekly Report uses the same rule.`} />
        </Col>
        {a && (
          <Col xs={24} sm={12} lg={kpiSpan}>
            <Kpi label="Agent Coverage" value={a.percent ?? 0} decimals={1} suffix="%" text={a.percent === null ? '—' : undefined} delay={120} icon={<ThunderboltOutlined />}
              sub={!a.checked ? 'No agent check stored yet' : `${int(a.missing)} ${a.missing === 1 ? 'server' : 'servers'} missing an agent`}
              help={`Windows and Linux servers in scope that have ${src.nessus && src.me ? 'both the Nessus and the ManageEngine agent' : `the ${src.nessus ? 'Nessus' : 'ManageEngine'} agent`} installed, from the checks stored in the tool. ESXi and Proxmox VE hosts and appliances are left out.`} />
          </Col>
        )}
        <Col xs={24} sm={12} lg={kpiSpan}>
          <Kpi label="Infrastructure Health Score" value={hs.score ?? 0} text={hs.score === null ? '—' : undefined} tone="ov-blue" plain delay={180} icon={<FundOutlined />}
            sub={hs.score === null ? 'Nothing to score yet' : `Weighted: ${partText}`}
            help="Patching compliance 40%, agent coverage 40% and discovery health (switched-on servers without an error) 20%. A part with no data is left out and the others count for more, never as 0%." />
        </Col>
      </Row>

      <Card className="ov-card ov-gap" title={<CardTitle icon={<EnvironmentOutlined />} color="#13a8a8" bg="rgba(19,168,168,0.14)" title="Servers & Hypervisor Hosts by Location" sub="Live inventory records by their Location field" />}>
        {h.total === 0 ? <Empty description="No records on the pages you may open" /> : (
          <Row gutter={[24, 24]} align="middle">
            <Col xs={24} lg={14}><WorldMap rows={data.locations.all} isDark={isDark} noun="records" /></Col>
            <Col xs={24} lg={10}>
              <Space direction="vertical" size={20} style={{ width: '100%' }}>
                <LocationDonut icon={<DesktopOutlined />} label="Servers" rows={data.locations.servers} theme={chartTheme} />
                <LocationDonut icon={<HddOutlined />} label="Hypervisor hosts (ESXi, Proxmox VE)" rows={data.locations.hosts} theme={chartTheme} />
              </Space>
            </Col>
          </Row>
        )}
      </Card>

      {a && (
      <Card className="ov-card ov-gap" title={<CardTitle icon={<SafetyCertificateOutlined />} color="#722ed1" bg="rgba(114,46,209,0.12)" title={`${agentNames} Agent Installation by Location`}
        sub="Share of Windows and Linux servers in scope with the agent installed, from the checks stored in the tool" />}>
        {!a.checked || data.agent_locations.length === 0 ? (
          <Empty description={a.applicable === 0 ? 'No Windows or Linux servers in scope' : `No agent check has been stored yet. Run one on the ${[src.me && 'ME Status', src.nessus && 'Nessus Agent Status'].filter(Boolean).join(' or ')} page.`} />
        ) : (
          <>
            <Row gutter={[24, 24]} align="middle">
              <Col xs={24} lg={14}><WorldMap rows={data.agent_locations.map((r) => ({ location: r.location, count: r.total }))} isDark={isDark} showLinks={false} formatLabel={(r) => r.location} noun="servers" /></Col>
              <Col xs={24} lg={10}>
                <Space direction="vertical" size={20} style={{ width: '100%' }}>
                  {src.me && <AgentRing icon={<SafetyOutlined />} label="ManageEngine" color="#52c41a" rows={data.agent_locations} pick={(r) => r.me} />}
                  {src.nessus && <AgentRing icon={<BugOutlined />} label="Nessus Agent" color="#1677ff" rows={data.agent_locations} pick={(r) => r.nessus} />}
                </Space>
              </Col>
            </Row>
            <p className="ov-chart-note">Checked: {checkedText} of {int(a.applicable)} servers. A server that was never checked counts as not installed here.</p>
          </>
        )}
      </Card>
      )}

      {(hasAlertsCard || hasActivity) && (
        <Row gutter={[16, 16]} className="ov-gap">
          {hasAlertsCard && <Col xs={24} lg={hasActivity ? 12 : 24}><Alerts d={data} /></Col>}
          {hasActivity && <Col xs={24} lg={hasAlertsCard ? 12 : 24}><Activity rows={data.recent_activity} /></Col>}
        </Row>
      )}
    </div>
  );
}
