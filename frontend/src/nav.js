import {
  DashboardOutlined, LayoutOutlined, StopOutlined, DeleteOutlined, SearchOutlined,
  SwapOutlined, SafetyCertificateOutlined, AppstoreOutlined, ToolOutlined, CloudOutlined, ClusterOutlined, BarChartOutlined,
  HeartOutlined, DiffOutlined, TeamOutlined, UserSwitchOutlined, SettingOutlined, FormOutlined, UnorderedListOutlined, BellOutlined,
  SaveOutlined, AuditOutlined, BgColorsOutlined, ControlOutlined, ProfileOutlined, NumberOutlined, ApiOutlined, DatabaseOutlined, FontSizeOutlined, NodeIndexOutlined, PieChartOutlined, WindowsOutlined, FundOutlined, CloudUploadOutlined, RetweetOutlined, KeyOutlined, CloudServerOutlined, AreaChartOutlined,
} from '@ant-design/icons';

// key = page key used by the backend for access control.
export const NAV = [
  { group: 'Inventory', items: [
    { key: 'dashboard', label: 'Dashboard', path: '/', icon: DashboardOutlined },
    // These are extra tabs on the Dashboard page, so the entry is hidden from the menu for anyone who has the Dashboard (hiddenWhen). A user who has these tabs but no Dashboard keeps the entry, because /overview is their only way in. It also stays in this list so Roles and User Page Control can grant it.
    { key: 'overview', label: 'Dashboard Overview tabs', path: '/overview', icon: AreaChartOutlined, hiddenWhen: 'dashboard' },
    { key: 'decommissioned', label: 'Decommissioned', path: '/decommissioned', icon: StopOutlined },
    { key: 'recycle-bin', label: 'Recycle Bin', path: '/recycle-bin', icon: DeleteOutlined },
    { key: 'search', label: 'Global Search', path: '/search', icon: SearchOutlined },
  ] },
  { group: 'Migration & Discovery', items: [
    { key: 'migration', label: 'Migration Tracker', path: '/migration', icon: SwapOutlined },
    { key: 'vmware', label: 'VMware Discovery', path: '/vmware', icon: CloudOutlined },
    { key: 'proxmox', label: 'Proxmox Discovery', path: '/proxmox', icon: ClusterOutlined },
    { key: 'hyperv', label: 'Windows Hypervisor', path: '/hyperv', icon: WindowsOutlined },
    { key: 'esxi-utilization', label: 'ESXi Utilization', path: '/esxi-utilization', icon: PieChartOutlined },
  ] },
  { group: 'Security & Software', items: [
    { key: 'tenable', label: 'Tenable Report', path: '/tenable', icon: SafetyCertificateOutlined },
    { key: 'nessus-status', label: 'Nessus Agent Status', path: '/nessus-status', icon: ToolOutlined },
    { key: 'endpoint-central', label: 'Endpoint Central', path: '/endpoint-central', icon: AppstoreOutlined },
    { key: 'software-status', label: 'ME Status', path: '/software-status', icon: ApiOutlined },
  ] },
  { group: 'Reports', items: [
    { key: 'weekly-report', label: 'Weekly Report', path: '/weekly-report', icon: BarChartOutlined },
    { key: 'report-builder', label: 'Report Builder', path: '/report-builder', icon: FundOutlined },
    { key: 'data-health', label: 'Data Health', path: '/data-health', icon: HeartOutlined },
    { key: 'reconcile', label: 'Reconcile', path: '/reconcile', icon: DiffOutlined },
  ] },
  { group: 'Administration', items: [
    { key: 'admin-mac-mapping', label: 'MAC Mapping', path: '/admin/mac-mapping', icon: NodeIndexOutlined },
    { key: 'admin-import-records', label: 'Import Records', path: '/admin/import-records', icon: CloudUploadOutlined },
    { key: 'admin-asset-transfer', label: 'Asset Transfer', path: '/admin/asset-transfer', icon: RetweetOutlined },
    { key: 'admin-export-passwords', label: 'Export Passwords', path: '/admin/export-passwords', icon: KeyOutlined },
    { key: 'admin-hostname-pattern', label: 'Hostname Naming', path: '/admin/hostname-pattern', icon: FontSizeOutlined },
    { key: 'admin-field-library', label: 'Field Library', path: '/admin/field-library', icon: DatabaseOutlined },
    { key: 'admin-users', label: 'Users', path: '/admin/users', icon: TeamOutlined },
    { key: 'admin-roles', label: 'Roles', path: '/admin/roles', icon: UserSwitchOutlined },
    { key: 'admin-user-page-control', label: 'User Page Control', path: '/admin/user-page-control', icon: ControlOutlined },
    { key: 'admin-pages', label: 'Page Designer', path: '/admin/pages', icon: LayoutOutlined },
    { key: 'admin-dropdowns', label: 'Dropdown Master', path: '/admin/dropdowns', icon: UnorderedListOutlined },
    { key: 'admin-tag-ranges', label: 'Department Tag Ranges', path: '/admin/tag-ranges', icon: NumberOutlined },
    { key: 'admin-server-models', label: 'Server Models', path: '/admin/server-models', icon: ClusterOutlined },
    { key: 'admin-add-fields', label: 'Add-to-Inventory Fields', path: '/admin/add-fields', icon: FormOutlined },
    { key: 'admin-hyperv-collect', label: 'Hyper-V Collect Test', path: '/admin/hyperv-collect', icon: CloudServerOutlined },
    { key: 'admin-compliance', label: 'Compliance Config', path: '/admin/compliance', icon: SettingOutlined },
    { key: 'admin-migration-config', label: 'Migration Config', path: '/admin/migration-config', icon: SwapOutlined },
    { key: 'admin-teams', label: 'Teams Notifications', path: '/admin/teams', icon: BellOutlined },
    { key: 'admin-backup', label: 'Backup & Restore', path: '/admin/backup', icon: SaveOutlined },
    { key: 'admin-audit', label: 'Audit Logs', path: '/admin/audit', icon: AuditOutlined },
    { key: 'admin-branding', label: 'Branding', path: '/admin/branding', icon: BgColorsOutlined },
    { key: 'admin-nav-order', label: 'Menu Order', path: '/admin/nav-order', icon: UnorderedListOutlined },
  ] },
];
export const ALL_ITEMS = NAV.flatMap((g) => g.items);

/** key -> position in the saved order (kept on the server, set by the superadmin); keys never saved sort last, in default order. */
export const rankFrom = (order) => (k) => { const i = order.indexOf(k); return i === -1 ? 1e6 : i; };

/** Apply the saved order within each group. */
export function orderedGroups(allowed, order = []) {
  const rank = rankFrom(order);
  // An entry that is hidden for people who have the page it belongs to (hiddenWhen) is never in the saved order, because the editor only lists what it shows. It takes the place of that page.
  const rk = (i) => (i.hiddenWhen && order.indexOf(i.key) === -1 && order.indexOf(i.hiddenWhen) !== -1 ? rank(i.hiddenWhen) + 0.5 : rank(i.key));
  return NAV.map((g) => ({ ...g, items: g.items.filter((i) => !i.hidden && !(i.hiddenWhen && allowed.has(i.hiddenWhen)) && allowed.has(i.key)).sort((a, b) => rk(a) - rk(b) || 0) })).filter((g) => g.items.length);
}
