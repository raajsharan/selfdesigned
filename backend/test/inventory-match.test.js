// Matching of discovered VMs to inventory records (reconcileService + utils/shortName). Pure: no database, no server.
//   npm run test:match
const test = require('node:test');
const assert = require('node:assert/strict');
const shortName = require('../src/utils/shortName');
const { buildInventoryIndex, classify, redact, nameKeys } = require('../src/services/reconcileService');

test('shortName: a host name loses its domain, a display name stays whole', () => {
  assert.equal(shortName('web01.lab.local'), 'web01');
  assert.equal(shortName('WEB01.Lab.Local.'), 'web01');
  assert.equal(shortName('web01'), 'web01');
  assert.equal(shortName('  Web  01 '), 'web 01');
  // names with a dotted number in them are not host names: they used to be cut to "r80" / "ubuntu-22" and every VM of a series matched the same record
  assert.equal(shortName('R80.40-FW-34.102'), 'r80.40-fw-34.102');
  assert.equal(shortName('R80.30-MDS-Mgmt-33.192(33.193 & 33.194)'), 'r80.30-mds-mgmt-33.192(33.193 & 33.194)');
  assert.equal(shortName('ubuntu-22.04-template'), 'ubuntu-22.04-template');
  assert.equal(shortName('R82-Cluster-FW1-33.146 for MDS 33.141'), 'r82-cluster-fw1-33.146 for mds 33.141');
  assert.equal(shortName('R82_ClusterFW_33.146'), 'r82_clusterfw_33.146');
  // an IP address, or a name that starts with one, has no domain
  assert.equal(shortName('10.99.97.17HAFreshInstall'), '10.99.97.17hafreshinstall');
  assert.equal(shortName('10.10.5.133'), '10.10.5.133');
  assert.equal(shortName(''), ''); assert.equal(shortName(null), ''); assert.equal(shortName(undefined), '');
});

test('shortName: real host names are still cut, whatever their domain looks like', () => {
  for (const [n, k] of [['web01.2024.local', 'web01'], ['srv01.3m.com', 'srv01'], ['web01.1e100.net', 'web01'], ['srv.münchen.de', 'srv'],
    ['web01.lab.local - primary', 'web01'], ['srv01.example.com:8080', 'srv01'], ['SRV01.Example.COM', 'srv01'], ['db.01.prod', 'db']]) assert.equal(shortName(n), k, n);
  // not host names
  for (const n of ['web01:8080', 'server.2', 'x.10.10.5.133', 'R80.20-SingleFW', 'fe80::1']) assert.equal(shortName(n), n.toLowerCase(), n);
});

test('nameKeys: the name without its domain, the same without its notes; never a default name', () => {
  assert.deepEqual(nameKeys(['R82-Cluster-FW1-33.146 for MDS 33.141   (cluster ip 33.150)']), { full: ['r82-cluster-fw1-33.146 for mds 33.141 (cluster ip 33.150)'], bare: ['r82-cluster-fw1-33.146 for mds 33.141'] });
  assert.deepEqual(nameKeys(['R80.30-MDS-Mgmt-33.192(33.193 & 33.194)']), { full: ['r80.30-mds-mgmt-33.192(33.193 & 33.194)'], bare: ['r80.30-mds-mgmt-33.192'] });
  assert.deepEqual(nameKeys(['web01.lab.local', 'web01']), { full: ['web01'], bare: [] });
  assert.deepEqual(nameKeys(['web01.lab.local (primary)']), { full: ['web01'], bare: [] });
  assert.deepEqual(nameKeys(['localhost', 'localhost.localdomain', 'LocalHost.example', 'localhost (backup)', '', null]), { full: [], bare: [] });
  assert.deepEqual(nameKeys(['(only a note)']), { full: [shortName('(only a note)')], bare: [] });
  assert.deepEqual(nameKeys(['web (a (b))']), { full: ['web (a (b))'], bare: ['web'] }, 'nested brackets');
});

// ------------------------------------------------------------------------------------------------ an inventory like the Beijing Records page
// A page designed WITHOUT field roles: its records have nothing in the promoted columns, only the fields.
const BEIJING_FIELDS = [
  { key: 'ip', label: 'IP Address', type: 'ip' }, { key: 'vm_name', label: 'VM Name', type: 'text' }, { key: 'os_host', label: 'OS Hostname', type: 'text' },
  { key: 'mac', label: 'MAC Address', type: 'text' }, { key: 'status', label: 'Status', type: 'select' }, { key: 'dept', label: 'Department', type: 'text' }, { key: 'root_pw', label: 'Root Password', type: 'password' },
];
// A page with roles: the promoted columns are filled.
const EXT_FIELDS = [{ key: 'n', label: 'Name', type: 'text', role: 'name' }, { key: 'a', label: 'Address', type: 'ip', role: 'ip' }, { key: 'm', label: 'MAC', type: 'text', role: 'mac' }];
const NONE = { vm_name: null, hostname: null, ip_address: null, mac_address: null, os_type: null, asset_tag: null, department: null };
let nextId = 1;
const roleless = (data) => ({ source: 'beijing-records', page_id: 1, id: nextId++, ...NONE, data });
const withRoles = (o) => ({ source: 'ext-records', page_id: 2, id: nextId++, ...NONE, data: null, ...o });

const ROWS = [
  roleless({ ip: '10.11.34.102', vm_name: 'R80.40-FW-34.102', os_host: 'R80.40-FW-34.102', mac: '00:50:56:8F:74:6E', status: 'Active', root_pw: 'never-indexed' }),
  roleless({ ip: '10.10.34.101', vm_name: 'R81.20-FW-34.101', os_host: 'R81.20_34.101_SingleFW', mac: '00:0C:29:10:BE:5D', status: 'Active' }),
  roleless({ ip: '10.10.33.146', vm_name: 'R82-Cluster-FW1-33.146 for MDS 33.141   (cluster ip 33.150)', os_host: 'R82_ClusterFW_33.146', mac: '00:50:56:8F:16:39' }),
  roleless({ ip: '10.10.33.141', vm_name: 'R82-MutilDomain-MGMT-33.141', os_host: 'R82_MutilDomain_10.10.33.141', mac: '00:50:56:8F:0F:24' }),
  roleless({ ip: '10.10.5.133', vm_name: '10.0-CentOS7.7-10.10.5.133', os_host: '10.0-CentOS7.7-10.10.5.133', mac: '00:0C:29:31:73:AF, 00:0C:29:31:73:B0' }),   // two MACs in one field
  roleless({ vm_name: 'localhost.localdomain', os_host: 'localhost.localdomain', mac: '00:0C:29:AA:AA:AA' }),                                           // an unconfigured host
  withRoles({ vm_name: 'web01', ip_address: '10.20.0.5', mac_address: '00:50:56:00:00:05', asset_tag: 'T-5' }),
  withRoles({ hostname: 'db01', ip_address: '10.20.0.6' }),
];
const FIELDS = new Map([[1, BEIJING_FIELDS], [2, EXT_FIELDS]]);
const idx = buildInventoryIndex(ROWS, FIELDS);
const vm = (name, ip, macs, hostname) => ({ name, hostname, ip, macs: macs || [] });
const where = (c) => (c.status === 'not_in_inventory' ? null : [c.asset.source, c.asset.name, c.matched_by].join('|'));

test('the index: promoted values stay, empty ones are read from the record\'s own fields, a password field is never read', () => {
  assert.equal(idx.rows.length, ROWS.length);
  const r = idx.rows[0];
  assert.deepEqual([r.vm_name, r.ip_address, r.mac_address], ['R80.40-FW-34.102', '10.11.34.102', '00:50:56:8F:74:6E']);
  assert.ok(!('data' in r) && !('page_id' in r), 'the rows of the index carry no raw data (they are sent to the Reconcile page)');
  assert.ok(![...idx.byName.keys(), ...idx.byIp.keys(), ...idx.byMac.keys()].some((k) => /never-indexed/i.test(k)));
  assert.equal(idx.rows[6].vm_name, 'web01'); assert.equal(idx.rows[7].hostname, 'db01');
  assert.equal(idx.byMac.get('000C293173B0').id, idx.rows[4].id, 'the second MAC of a field with two');
});

test('a VM of the R80 series matches only its own record: not whichever R80 record came last', () => {
  // the one that IS on the page: by MAC, then by IP, then by name
  assert.equal(where(classify(vm('R80.40-FW-34.102', '10.11.34.102', ['00:50:56:8f:74:6e']), idx)), 'beijing-records|R80.40-FW-34.102|mac');
  assert.equal(where(classify(vm('whatever', '10.11.34.102', []), idx)), 'beijing-records|R80.40-FW-34.102|ip');
  assert.equal(where(classify(vm('R80.40-FW-34.102', null, []), idx)), 'beijing-records|R80.40-FW-34.102|name');
  // the others of the series are NOT in the inventory (they all matched the record above before: every one was cut to "r80")
  for (const n of ['R80.20-SingleFW-33.191 for MDS R80.30', 'R80.30-MDS-Mgmt-33.192(33.193 & 33.194)', 'R80.30-VSX-FW-33.196 for MDS R80.30(33.197)', 'R80.40-Cluster-FW1-34.56-for single domain', 'R80.40-FW-34.101', 'R80.40-VSX-34.53-for single domain']) {
    assert.equal(classify(vm(n, null, ['00:50:56:8f:3a:ba']), idx).status, 'not_in_inventory', n);
  }
  // and the series that has nothing on the page
  assert.equal(classify(vm('R77-Cluster-FW1-32.175-for mutil domain', '10.10.32.9', ['00:50:56:8f:49:d5']), idx).status, 'not_in_inventory');
});

test('a record is found whatever notes its name carries, by the guest host name, by any of its MACs', () => {
  // "(cluster ip 33.150)" is a note on the record
  assert.equal(where(classify(vm('R82-Cluster-FW1-33.146 for MDS 33.141', null, []), idx)), 'beijing-records|R82-Cluster-FW1-33.146 for MDS 33.141   (cluster ip 33.150)|name');
  // the VM is named differently, its guest host name is the record's OS Hostname
  assert.equal(where(classify(vm('some other name', null, [], 'R82_ClusterFW_33.146'), idx)), 'beijing-records|R82-Cluster-FW1-33.146 for MDS 33.141   (cluster ip 33.150)|name');
  // the second MAC of a record that lists two
  assert.equal(classify(vm('x', null, ['00:0c:29:31:73:b0']), idx).asset.ip, '10.10.5.133');
  // a MAC wins over a name that points to another record
  assert.equal(where(classify(vm('web01', null, ['00:0C:29:10:BE:5D']), idx)), 'beijing-records|R81.20-FW-34.101|mac');
});

test('a host name matches with or without its domain, on a page with roles too', () => {
  assert.equal(where(classify(vm('web01.lab.local', null, []), idx)), 'ext-records|web01|name');
  assert.equal(where(classify(vm('WEB01', '10.99.99.99', []), idx)), 'ext-records|web01|name');
  assert.equal(where(classify(vm('db01.corp.example', null, []), idx)), 'ext-records|db01|name');
  assert.equal(where(classify(vm('x', '10.20.0.6', []), idx)), 'ext-records|db01|ip');
});

test('a default name never matches: every unconfigured host has it', () => {
  assert.equal(classify(vm('localhost.localdomain', null, []), idx).status, 'not_in_inventory');
  assert.equal(classify(vm('localhost', null, [], 'localhost.localdomain'), idx).status, 'not_in_inventory');
  assert.equal(classify(vm('localhost.localdomain', null, ['00:0c:29:aa:aa:aa']), idx).matched_by, 'mac', 'by MAC it still can');
});

test('status: drift is still reported, with the record the VM was matched to', () => {
  const c = classify(vm('R82-MutilDomain-MGMT-33.141', '10.10.33.200', ['00:50:56:8f:0f:24']), idx);
  assert.equal(c.status, 'drift'); assert.match(c.issues[0], /IP differs \(discovered 10\.10\.33\.200, inventory 10\.10\.33\.141\)/);
  assert.deepEqual([c.asset.name, c.asset.ip, c.matched_by], ['R82-MutilDomain-MGMT-33.141', '10.10.33.141', 'mac']);
  assert.equal(classify(vm('R82-MutilDomain-MGMT-33.141', '10.10.33.141', ['00:50:56:8f:0f:24']), idx).status, 'in_sync');
});

test('redact: a page the user cannot open shows neither its name, its record nor its IP', () => {
  const c = classify(vm('R80.40-FW-34.102', '10.11.34.102', []), idx);
  const seen = redact(c, { pages: new Set(['page:ext-records']) });
  assert.equal(seen.status, 'in_sync'); assert.deepEqual(seen.asset, { source: null, id: null, tag: null, name: null, ip: null, restricted: true }); assert.equal(seen.matched_by, null);
  assert.equal(redact(c, { pages: new Set(['page:beijing-records']) }).asset.name, 'R80.40-FW-34.102');
});

test('first wins: two records with the same name keep the older one, and the order of the rows is what decides', () => {
  const a = { source: 's1', page_id: 2, id: 1, ...NONE, vm_name: 'dup01', ip_address: '10.30.0.1' };
  const b = { source: 's2', page_id: 2, id: 2, ...NONE, vm_name: 'dup01', ip_address: '10.30.0.2' };
  assert.equal(classify(vm('dup01', null, []), buildInventoryIndex([a, b], FIELDS)).asset.id, 1);
});

test('an empty or odd inventory does not break the index', () => {
  const empty = buildInventoryIndex([], new Map());
  assert.equal(classify(vm('x', '10.0.0.1', ['00:00:00:00:00:01']), empty).status, 'not_in_inventory');
  const odd = buildInventoryIndex([{ source: 's', page_id: 9, id: 1, ...NONE, data: { ip: 12, mac: null, vm_name: ['x'] } }], new Map([[9, BEIJING_FIELDS]]));
  assert.equal(odd.rows.length, 1);
  assert.equal(classify(vm('', null, [null, '', 'zz']), odd).status, 'not_in_inventory');
});

// ------------------------------------------------------------------------------------------------------------------------ what the verification found
const row = (o) => ({ source: 's', page_id: 2, id: nextId++, ...NONE, ...o });
const ix = (...rows) => buildInventoryIndex(rows, FIELDS);

test('a note on both sides is a difference: two machines that differ only in their note do not match', () => {
  const i = ix(row({ vm_name: 'sql (prod)' }), row({ vm_name: 'clone (3)' }), row({ vm_name: 'Win10' }), row({ vm_name: 'R80.30-MDS-Mgmt-33.192(33.193 & 33.194)' }));
  assert.equal(classify(vm('sql (dev)', null, []), i).status, 'not_in_inventory');
  assert.equal(classify(vm('clone (2)', null, []), i).status, 'not_in_inventory');
  // a note on one side only is ignored, either way round
  assert.equal(where(classify(vm('Win10 (copy)', null, []), i)), 's|Win10|name');
  assert.equal(where(classify(vm('R80.30-MDS-Mgmt-33.192', null, []), i)), 's|R80.30-MDS-Mgmt-33.192(33.193 & 33.194)|name');
  assert.equal(where(classify(vm('sql', null, []), i)), 's|sql (prod)|name');
  // the very same name with the very same note is the same machine
  assert.equal(where(classify(vm('sql (prod)', null, []), i)), 's|sql (prod)|name');
});

test('a default name with a note is still a default name', () => {
  const i = ix(row({ vm_name: 'localhost (backup)' }));
  assert.equal(classify(vm('localhost (db)', null, []), i).status, 'not_in_inventory');
  assert.equal(classify(vm('localhost', null, []), i).status, 'not_in_inventory');
});

test('host names with a digit or non-ASCII domain label still match their short name', () => {
  const i = ix(row({ vm_name: 'cn-07.3m.com' }), row({ vm_name: 'web01' }), row({ vm_name: 'srv' }));
  assert.equal(where(classify(vm('cn-07', null, []), i)), 's|cn-07.3m.com|name');
  assert.equal(where(classify(vm('web01.2024.local', null, []), i)), 's|web01|name');
  assert.equal(where(classify(vm('srv.münchen.de', null, []), i)), 's|srv|name');
});

test('a record that lists several IP addresses: any of them matches and none is drift', () => {
  const p = [{ key: 'ips', label: 'IP Address', type: 'text' }, { key: 'n', label: 'Name', type: 'text' }];
  const i = buildInventoryIndex([{ source: 's', page_id: 5, id: 1, ...NONE, data: { ips: '10.9.9.1, 10.9.9.2', n: 'multi' } }, row({ vm_name: 'plain', ip_address: '10.9.9.7, 10.9.9.8' })], new Map([[5, p]]));
  for (const ip of ['10.9.9.1', '10.9.9.2']) { const c = classify(vm('multi', ip, []), i); assert.equal(c.status, 'in_sync', ip); }
  assert.equal(classify(vm('multi', '10.9.9.3', []), i).status, 'drift');
  // the promoted column of a page with roles can hold several as well
  assert.equal(classify(vm('plain', '10.9.9.8', []), i).status, 'in_sync');
  assert.equal(where(classify(vm('other', '10.9.9.8', []), i)), 's|plain|ip');
});

test('the address of the host a VM runs on ("Host IP") is not the record\'s own address', () => {
  const p = [{ key: 'h', label: 'Host IP', type: 'text' }, { key: 'a', label: 'IP Address', type: 'text' }, { key: 'n', label: 'VM Name', type: 'text' }];
  const i = buildInventoryIndex([{ source: 's', page_id: 6, id: 1, ...NONE, data: { h: '10.0.0.5', a: '10.0.0.11', n: 'vm-b' } }], new Map([[6, p]]));
  assert.equal(classify(vm('vm-b', '10.0.0.11', []), i).status, 'in_sync');
  assert.equal(classify(vm('somebody', '10.0.0.5', []), i).status, 'not_in_inventory');
});

test('addresses that are not addresses are not indexed: 999.1.1.1, 1.2.3.4.5, 0.0.0.0, the zero and the broadcast MAC', () => {
  const p = [{ key: 'a', label: 'IP Address', type: 'text' }, { key: 'm', label: 'MAC Address', type: 'text' }, { key: 'n', label: 'VM Name', type: 'text' }];
  const i = buildInventoryIndex([{ source: 's', page_id: 7, id: 1, ...NONE, data: { a: '999.1.1.1 / version 1.2.3.4.5 / 0.0.0.0 / 10.1.1.1.', m: '00:00:00:00:00:00, FF-FF-FF-FF-FF-FF, serial 0123456789abcdef, 00:50:56:00:00:99', n: 'odd' } }], new Map([[7, p]]));
  assert.deepEqual([...i.byIp.keys()], ['10.1.1.1'], 'only the real address, also at the end of a sentence');
  assert.deepEqual([...i.byMac.keys()], ['005056000099'], 'no placeholder MAC, no run of 16 hex digits');
  assert.equal(classify(vm('x', null, ['00-00-00-00-00-00']), i).status, 'not_in_inventory');
});

test('a password field is never read, even when it is labelled like a name, an address or a MAC', () => {
  const p = [{ key: 'pw1', label: 'Name', type: 'password' }, { key: 'pw2', label: 'IP Address', type: 'password' }, { key: 'pw3', label: 'MAC Address', type: 'password' }, { key: 'n', label: 'VM Name', type: 'text' }, { key: 'ip', label: 'IP Address', type: 'text' }];
  const i = buildInventoryIndex([{ source: 's', page_id: 8, id: 1, ...NONE, data: { pw1: 'secret-name', pw2: '10.66.66.66', pw3: '00:11:22:33:44:55', n: 'real', ip: '10.7.7.7' } }], new Map([[8, p]]));
  assert.deepEqual([...i.byName.keys()], ['real']); assert.deepEqual([...i.byIp.keys()], ['10.7.7.7']); assert.equal(i.byMac.size, 0);
});

test('a name over 255 characters is not matched by name', () => {
  const long = 'x'.repeat(300);
  assert.equal(classify(vm(long, null, []), ix(row({ vm_name: long }))).status, 'not_in_inventory');
});

test('a gateway, a DNS server or any second address field is not the record\'s address', () => {
  const p = [{ key: 'n', label: 'VM Name', type: 'text' }, { key: 'ip', label: 'IP Address', type: 'ip' }, { key: 'gw', label: 'Gateway', type: 'ip' }, { key: 'dns', label: 'DNS Server', type: 'ip' },
    { key: 'ip2', label: 'Secondary IP', type: 'ip' }, { key: 'bmc', label: 'BMC IP', type: 'ip' }];
  const i = buildInventoryIndex([{ source: 's', page_id: 10, id: 1, ...NONE, data: { n: 'net-app-1', ip: '10.102.0.11', gw: '10.102.0.1', dns: '10.102.0.53', ip2: '10.102.0.12', bmc: '10.102.9.9' } }], new Map([[10, p]]));
  assert.deepEqual([...i.byIp.keys()], ['10.102.0.11']);
  for (const ip of ['10.102.0.1', '10.102.0.53', '10.102.9.9']) assert.equal(classify(vm('fw', ip, []), i).status, 'not_in_inventory', ip);
  assert.equal(classify(vm('x', '10.102.0.11', []), i).status, 'in_sync');
  // without a label that says "own address" the first IP-typed field is the address
  const q = [{ key: 'a', label: 'Addr', type: 'ip' }, { key: 'b', label: 'Other', type: 'ip' }, { key: 'n', label: 'Name', type: 'text' }];
  assert.deepEqual([...buildInventoryIndex([{ source: 's', page_id: 11, id: 1, ...NONE, data: { a: '10.1.0.1', b: '10.1.0.2', n: 'x' } }], new Map([[11, q]])).byIp.keys()], ['10.1.0.1']);
});

test('a field only fills what the promoted column lacks: the gateway of a record that has an IP role is not its address', () => {
  // a page WITH roles whose MAC is empty: the record is read from its fields, but its IP comes from the role
  const p = [{ key: 'n', label: 'Name', type: 'text', role: 'name' }, { key: 'a', label: 'IP', type: 'ip', role: 'ip' }, { key: 'gw', label: 'Gateway', type: 'ip' }, { key: 'x', label: 'Extra IP', type: 'ip' }];
  const i = buildInventoryIndex([{ source: 's', page_id: 12, id: 1, ...NONE, vm_name: 'withrole', ip_address: '10.5.0.5', data: { n: 'withrole', a: '10.5.0.5', gw: '10.5.0.1', x: '10.5.0.77' } }], new Map([[12, p]]));
  assert.deepEqual([...i.byIp.keys()], ['10.5.0.5']);
});

test('a page that is not a host inventory (no IP or MAC field) contributes nothing', () => {
  const p = [{ key: 'name', label: 'Name', type: 'text' }, { key: 'owner', label: 'Owner', type: 'text' }, { key: 'srv', label: 'Server', type: 'text' }];
  const i = buildInventoryIndex([{ source: 'apps', page_id: 13, id: 1, ...NONE, data: { name: 'jenkins', owner: 'x', srv: 'payroll-srv01' } }], new Map([[13, p]]));
  assert.equal(i.byName.size, 0);
  assert.equal(classify(vm('jenkins', null, []), i).status, 'not_in_inventory');
  assert.equal(classify(vm('payroll-srv01', null, []), i).status, 'not_in_inventory');
});

test('more of the usual labels are understood on a page without roles', () => {
  const p = [{ key: 'h', label: 'FQDN', type: 'text' }, { key: 'm', label: 'MAC Addresses', type: 'text' }, { key: 'i', label: 'Primary IP Address', type: 'text' }];
  const i = buildInventoryIndex([{ source: 's', page_id: 14, id: 1, ...NONE, data: { h: 'lbl-host.lab.local', m: '00:0C:29:77:77:01, 00:0C:29:77:77:02', i: '10.100.7.6' } }], new Map([[14, p]]));
  assert.equal(classify(vm('lbl-host', null, []), i).status, 'in_sync');
  assert.equal(classify(vm('x', null, ['00:0c:29:77:77:02']), i).matched_by, 'mac');
  assert.equal(classify(vm('x', '10.100.7.6', []), i).matched_by, 'ip');
});

test('a placeholder MAC on a record, in a field or in the promoted column, matches nothing', () => {
  const p = [{ key: 'm', label: 'MAC Address', type: 'text' }, { key: 'n', label: 'VM Name', type: 'text' }];
  const i = buildInventoryIndex([{ source: 's', page_id: 15, id: 1, ...NONE, data: { m: '00:00:00:00:00:00', n: 'never-started' } }, row({ vm_name: 'promoted-zero', mac_address: '00-00-00-00-00-00' })], new Map([[15, p], [2, EXT_FIELDS]]));
  assert.equal(i.byMac.size, 0);
  assert.equal(classify(vm('some-vm', null, ['00:00:00:00:00:00']), i).status, 'not_in_inventory');
});

test('composed and decomposed letters are the same name', () => {
  assert.equal(shortName('Cafe\u0301-M\u00fcnchen'), shortName('Caf\u00e9-M\u00fcnchen'));
  assert.equal(classify(vm('Cafe\u0301-M\u00fcnchen', null, []), ix(row({ vm_name: 'Caf\u00e9-M\u00fcnchen' }))).status, 'in_sync');
});

// ---- clones of one template ----------------------------------------------------------------------------------------------------------------------------------
test('clones of one template: the record added for one of them does not make the others "in inventory"', () => {
  // "Add to inventory" stores the VM's name as the record's name and its guest host name as the record's Hostname; every clone has the template's guest host name
  const i = ix(row({ vm_name: 'Edge-4', hostname: 'ubuntu', ip_address: '192.168.50.228', mac_address: '00:50:56:92:e0:39' }));
  const clone = (name, ip, mac) => vm(name, ip, [mac], 'ubuntu');
  assert.equal(where(classify(clone('Edge-4', '192.168.50.228', '00:50:56:92:e0:39'), i)), 's|Edge-4|mac', 'the VM the record was added from');
  for (const [n, ip, mac] of [['Edge-3', '192.168.50.227', '00:50:56:92:e8:f1'], ['Edge3', '192.168.50.251', '00:50:56:a7:3f:48'], ['Edge5', null, '00:50:56:a7:47:46'], ['Edge6', null, '00:50:56:a7:9f:bb']]) {
    assert.equal(classify(clone(n, ip, mac), i).status, 'not_in_inventory', `${n} is another machine`);
  }
  // a clone that was given a new IP address and a second adapter is still another machine
  assert.equal(classify(vm('Edge-7', '192.168.50.7', ['00:50:56:aa:00:07', '00:50:56:aa:00:08'], 'ubuntu'), i).status, 'not_in_inventory');
});

test('clones added one by one: each finds its own record by MAC, a new clone finds none', () => {
  const recs = [['Edge-3', '192.168.50.227', '00:50:56:92:e8:f1'], ['Edge-4', '192.168.50.228', '00:50:56:92:e0:39'], ['Edge-5', '192.168.50.111', '00:50:56:92:c2:37']];
  const i = ix(...recs.map(([n, ip, mac]) => row({ vm_name: n, hostname: 'ubuntu', ip_address: ip, mac_address: mac })));
  for (const [n, ip, mac] of recs) assert.equal(where(classify(vm(n, ip, [mac], 'ubuntu'), i)), `s|${n}|mac`);
  assert.equal(classify(vm('Edge-6', '192.168.50.112', ['00:50:56:92:bf:c3'], 'ubuntu'), i).status, 'not_in_inventory');
});

test('the guest host name still matches when nothing says they are two machines', () => {
  // a record without a MAC: nothing contradicts it, so the guest host name finds it (and the IP address is reported as a difference)
  const a = ix(row({ vm_name: 'srv-old-name', hostname: 'payroll01', ip_address: '10.8.0.5' }));
  const ca = classify(vm('renamed in vcenter', '10.8.0.99', ['00:50:56:00:00:01'], 'payroll01'), a);
  assert.equal(where(ca), 's|srv-old-name|name'); assert.match(ca.issues[0], /IP differs/);
  // a VM that reports no MAC (never had guest tools or an adapter) or only a placeholder one
  const b = ix(row({ vm_name: 'srv2', hostname: 'payroll02', mac_address: '00:50:56:00:00:02' }));
  assert.equal(where(classify(vm('other name', null, [], 'payroll02'), b)), 's|srv2|name');
  assert.equal(where(classify(vm('other name', null, ['00:00:00:00:00:00'], 'payroll02'), b)), 's|srv2|name');
  // two records with that host name: the first one that is not another machine
  const c = ix(row({ vm_name: 'first', hostname: 'tmpl', mac_address: '00:50:56:00:0a:01' }), row({ vm_name: 'second', hostname: 'tmpl' }));
  assert.equal(where(classify(vm('x', null, ['00:50:56:00:0a:99'], 'tmpl'), c)), 's|second|name');
});

test('the VM\'s own name still matches the record of that name when the MAC differs, and says so', () => {
  const i = ix(row({ vm_name: 'edge-9', ip_address: '10.8.1.9', mac_address: '00:50:56:00:00:09' }));
  const c = classify(vm('Edge-9', '10.8.1.99', ['00:50:56:00:00:99'], 'ubuntu'), i);
  assert.equal(c.matched_by, 'name'); assert.equal(c.status, 'drift'); assert.ok(c.issues.includes('MAC differs'));
});

test('a guest host name that only one VM reports names that machine, a template\'s name (reported by several) does not', () => {
  const ixs = (shared, ...rows) => buildInventoryIndex(rows, FIELDS, new Set(shared));
  const rec = row({ vm_name: 'R82-VSXCluster-33.148', hostname: 'R82_VSCCluster_33.148', mac_address: '00:50:56:8f:79:48' });
  // the VM was renamed in vCenter and got another adapter, but its host name is its own: it is that record, and the MAC is reported as a difference
  const unique = classify(vm('renamed-in-vcenter', null, ['00:50:56:8f:79:49'], 'R82_VSCCluster_33.148'), ixs([], rec));
  assert.equal(where(unique), 's|R82-VSXCluster-33.148|name'); assert.ok(unique.issues.includes('MAC differs'));
  // the same host name reported by several VMs is a template's: with another MAC it is another machine
  assert.equal(classify(vm('renamed-in-vcenter', null, ['00:50:56:8f:79:49'], 'R82_VSCCluster_33.148'), ixs(['r82_vsccluster_33.148'], rec)).status, 'not_in_inventory');
  // shared or not, the VM that has the record's MAC is that record (by MAC), and a VM without MAC information still matches
  assert.equal(where(classify(vm('x', null, ['00:50:56:8f:79:48'], 'R82_VSCCluster_33.148'), ixs(['r82_vsccluster_33.148'], rec))), 's|R82-VSXCluster-33.148|mac');
  assert.equal(where(classify(vm('x', null, [], 'R82_VSCCluster_33.148'), ixs(['r82_vsccluster_33.148'], rec))), 's|R82-VSXCluster-33.148|name');
  // a shared name is matched on its short form too: "ubuntu.lab.local" on one VM and "ubuntu" on another are the same template name
  const t = ixs(['ubuntu'], row({ vm_name: 'edge-a', hostname: 'ubuntu', mac_address: '00:50:56:00:00:aa' }));
  assert.equal(classify(vm('edge-b', null, ['00:50:56:00:00:bb'], 'ubuntu.lab.local'), t).status, 'not_in_inventory');
});
