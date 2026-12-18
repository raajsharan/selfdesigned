// The "Host IP Address" of the Proxmox Filled tab: how the IP of a node is picked from what Proxmox says, how a known IP is kept, and which address the Filled tab shows. Pure node:test: no database, no network.
//   npm run test:proxmox-host-ip
const test = require('node:test');
const assert = require('node:assert/strict');

// Nothing in this file may reach a real database: should something query by mistake, the connection is refused.
process.env.DB_NAME = 'inv_unit_test_never_connected'; delete process.env.DATABASE_URL;
process.env.DB_HOST = '127.0.0.1'; process.env.DB_PORT = '1'; process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'unused';

const { _internals: P } = require('../src/services/proxmoxService');
const { pickHostIp, proxmoxHostLabel, proxmoxHostSql, nodeIpKey, proxmoxNodePart, sharedNodeNames, sharedNodeIps, sharedHosts, SHARED_HOSTS_SQL, hostLookup, hostNote, proxmoxSingleHost } = require('../src/utils/hostIp');
const { hostKeys, makeHostFinder, describeHost, detail } = require('../src/utils/hostRecords');

const { validIpv4, pickNetworkIp, clusterIps, remoteHostname, parseRemoteNodes, remoteConfigIp, fillPveIps, fillPdmIps, fillPdmClusterIps, keepKnownIps, nodeRow, IP_RANK, IP_KEEP_MS, pveNodes, pdmNodes } = P;

// ------------------------------------------------------------------------------------------------ validIpv4
test('validIpv4: a usable IPv4 literal is returned, everything else is null', () => {
  assert.equal(validIpv4('10.1.2.3'), '10.1.2.3');
  assert.equal(validIpv4('  192.168.0.254 '), '192.168.0.254');
  assert.equal(validIpv4('223.255.255.254'), '223.255.255.254');   // the top of the unicast range
  for (const bad of ['256.1.1.1', '1.2.3.999', '1.2.3', '1.2.3.4.5', '01.2.3.4', '1.2.3.04', 'a.b.c.d', '10.1.2.3/24', '10.1.2.3:8006', '', null, undefined, 5, {}, ['10.1.2.3']]) assert.equal(validIpv4(bad), null, String(bad));
  for (const bad of ['127.0.0.1', '127.1.2.3', '0.0.0.0', '0.1.2.3', '169.254.1.1', '169.254.254.254', '224.0.0.1', '255.255.255.255']) assert.equal(validIpv4(bad), null, bad);
  assert.equal(validIpv4('169.253.1.1'), '169.253.1.1');   // only 169.254 is link-local
  assert.equal(validIpv4('::1'), null); assert.equal(validIpv4('fe80::1'), null); assert.equal(validIpv4('2001:db8::5'), null); assert.equal(validIpv4('::ffff:10.1.2.3'), null);
});

// ------------------------------------------------------------------------------------------------ the interface of /nodes/{node}/network
const iface = (o) => ({ type: 'bridge', active: 1, ...o });
const node = (o) => ({ remote: '', node: 'pve1', status: 'online', ip_address: null, ip_from: null, ...o });   // a row of pveNodes / pdmNodes

test('pickNetworkIp: the interface that carries a gateway and an address is the management one', () => {
  const list = [
    iface({ iface: 'eno1', type: 'eth' }),                                                         // a bridge port: no address
    iface({ iface: 'vmbr1', address: '172.16.0.5', netmask: '255.255.255.0' }),               // a storage network: address, no gateway
    iface({ iface: 'vmbr0', address: '10.1.2.3', cidr: '10.1.2.3/24', gateway: '10.1.2.1' }),
    iface({ iface: 'vmbr2', address: '10.9.9.9', gateway: '10.9.9.1' }),                       // a second gateway: the first one wins
  ];
  assert.equal(pickNetworkIp(list), '10.1.2.3');
  // the gateway beats the name vmbr0
  assert.equal(pickNetworkIp([iface({ iface: 'vmbr0', address: '10.0.0.2' }), iface({ iface: 'bond0', type: 'bond', address: '10.0.5.5', gateway: '10.0.5.1' })]), '10.0.5.5');
});

test('pickNetworkIp: without a gateway only the interface vmbr0; no guess among the other interfaces', () => {
  assert.equal(pickNetworkIp([iface({ iface: 'vmbr3', address: '10.3.3.3' }), iface({ iface: 'vmbr0', address: '10.0.0.2' })]), '10.0.0.2');
  assert.equal(pickNetworkIp([iface({ iface: 'vmbr3', address: '10.3.3.3' }), iface({ iface: 'vmbr4', address: '10.4.4.4' })]), null, 'two bridges, none is vmbr0, no gateway: which one is the management network?');
  assert.equal(pickNetworkIp([iface({ iface: 'eno2', type: 'eth', address: '10.5.5.5', active: 1 })]), null, 'a lone ethernet device without a gateway is not claimed either');
  assert.equal(pickNetworkIp([iface({ iface: 'vmbr3.20', type: 'vlan', address: '10.3.3.3' })]), null, 'a vlan without a gateway');
  assert.equal(pickNetworkIp([iface({ iface: 'vmbr3', address: '10.3.3.3', active: undefined })]), null, 'not vmbr0, no gateway: nothing is claimed');
  assert.equal(pickNetworkIp([iface({ iface: 'vmbr3.20', type: 'vlan', address: '10.3.3.3', gateway: '10.3.3.1' })]), '10.3.3.3', 'a management address on a vlan interface has a gateway');
});

test('pickNetworkIp: a storage network next to a management interface on DHCP is not taken for the node (finding 5)', () => {
  // bond0 (storage, no gateway) and vmbr1 (another network); the management bridge vmbr0 is on DHCP: no address in the list at all
  const list = [iface({ iface: 'bond0', type: 'bond', address: '172.16.5.5', cidr: '172.16.5.5/24' }), iface({ iface: 'vmbr1', address: '10.0.0.5' }), iface({ iface: 'vmbr0', method: 'dhcp' })];
  assert.equal(pickNetworkIp(list), null, 'nothing is claimed: /cluster/status (the resolved host name address) decides');
  // ... and the node then takes the address of /cluster/status instead of the storage address
  const rows = fillPveIps([node({ ip_address: pickNetworkIp(list), ip_from: null })], new Map([['pve1', '10.0.0.77']]), '10.9.9.9');
  assert.deepEqual([rows[0].ip_address, rows[0].ip_from], ['10.0.0.77', 'cluster status']);
});

test('pickNetworkIp: an interface that is down or only staged does not win (finding 4)', () => {
  // the first answer of the report: an inactive vmbr9 with a gateway before the active vmbr0
  assert.equal(pickNetworkIp([iface({ iface: 'vmbr9', active: 0, address: '192.168.77.5', gateway: '192.168.77.1' }), iface({ iface: 'vmbr0', active: 1, address: '10.0.0.5', gateway: '10.0.0.1' })]), '10.0.0.5');
  assert.equal(pickNetworkIp([iface({ iface: 'vmbr9', active: undefined, address: '192.168.77.5', gateway: '192.168.77.1' }), iface({ iface: 'vmbr0', active: 1, address: '10.0.0.5', gateway: '10.0.0.1' })]), '10.0.0.5', 'not marked up, while others say they are: down');
  assert.equal(pickNetworkIp([iface({ iface: 'vmbr9', active: '0', address: '192.168.77.5', gateway: '192.168.77.1' }), iface({ iface: 'vmbr0', active: '1', address: '10.0.0.5' })]), '10.0.0.5', 'the string forms count, and an active vmbr0 beats the inactive gateway');
  // an inactive vmbr0 without a gateway does not beat an active interface with one
  assert.equal(pickNetworkIp([iface({ iface: 'vmbr0', active: 0, address: '10.9.9.9' }), iface({ iface: 'bond0', type: 'bond', active: 1, address: '10.0.0.7', gateway: '10.0.0.1' })]), '10.0.0.7');
  // only an inactive interface: nothing
  assert.equal(pickNetworkIp([iface({ iface: 'vmbr0', active: 0, address: '10.9.9.9', gateway: '10.9.9.1' })]), null);
  assert.equal(pickNetworkIp([iface({ iface: 'vmbr0', active: 0, address: '10.9.9.9' }), iface({ iface: 'eno1', type: 'eth', active: 1 })]), null, 'the other interface carries no address');
  // an answer that says nothing about activity: every interface counts as up
  assert.equal(pickNetworkIp([{ iface: 'vmbr0', type: 'bridge', address: '10.0.0.2', gateway: '10.0.0.1' }]), '10.0.0.2');
  assert.equal(pickNetworkIp([{ iface: 'vmbr3', address: '10.3.3.3' }, { iface: 'vmbr0', address: '10.0.0.2' }]), '10.0.0.2');
});

test('pickNetworkIp: the address comes from "address" or from "cidr"', () => {
  assert.equal(pickNetworkIp([iface({ iface: 'vmbr0', cidr: '10.1.2.3/24', gateway: '10.1.2.1' })]), '10.1.2.3');
  assert.equal(pickNetworkIp([iface({ iface: 'vmbr0', address: '10.1.2.4', cidr: '10.1.2.3/24', gateway: '10.1.2.1' })]), '10.1.2.4');
});

test('pickNetworkIp: IPv6, loopback, link-local and no address are ignored', () => {
  assert.equal(pickNetworkIp([iface({ iface: 'vmbr0', address6: 'fd00::5', cidr6: 'fd00::5/64', gateway6: 'fd00::1' })]), null, 'IPv6 only');
  assert.equal(pickNetworkIp([iface({ iface: 'vmbr0', address: 'fd00::5', gateway: '10.1.2.1' })]), null, 'an IPv6 address in the IPv4 field');
  assert.equal(pickNetworkIp([iface({ iface: 'lo', type: 'loopback', address: '127.0.0.1', gateway: '10.1.2.1' }), iface({ iface: 'vmbr0', address: '10.1.2.3' })]), '10.1.2.3', 'loopback never wins, even with a gateway');
  assert.equal(pickNetworkIp([iface({ iface: 'vmbr0', address: '169.254.10.10', gateway: '169.254.0.1' })]), null, 'link-local');
  assert.equal(pickNetworkIp([iface({ iface: 'vmbr0', address: '0.0.0.0', gateway: '10.1.2.1' })]), null);
  assert.equal(pickNetworkIp([iface({ iface: 'vmbr0', method: 'dhcp' })]), null, 'dhcp: no configured address');
  assert.equal(pickNetworkIp([]), null);
  for (const odd of [null, undefined, 'x', 5, {}, { data: [] }, [null, 'x', 5, []]]) assert.equal(pickNetworkIp(odd), null);
});

// ------------------------------------------------------------------------------------------------ /cluster/status
test('clusterIps: the entries of type node give name -> ip', () => {
  const status = [
    { type: 'cluster', name: 'lab', nodes: 3, quorate: 1, version: 5, id: 'cluster' },
    { type: 'node', name: 'pve1', ip: '10.10.0.1', online: 1, local: 1, nodeid: 1, id: 'node/pve1' },
    { type: 'node', name: 'pve2', ip: '10.10.0.2', online: 0, nodeid: 2 },
    { type: 'node', name: 'pve3', ip: 'fd00::3', online: 1 },       // IPv6: ignored
    { type: 'node', name: 'pve4', ip: '127.0.0.1' },                 // loopback: ignored
    { type: 'node', name: 'pve5' },                                  // no ip
    { type: 'node', ip: '10.10.0.6' },                               // no name
    { type: 'quorum', name: 'pve9', ip: '10.10.0.9' },               // not a node
    null, 'x',
  ];
  const m = clusterIps(status);
  assert.deepEqual([...m], [['pve1', '10.10.0.1'], ['pve2', '10.10.0.2']]);
  assert.equal(clusterIps(null).size, 0); assert.equal(clusterIps({}).size, 0); assert.equal(clusterIps([]).size, 0);
});

// ------------------------------------------------------------------------------------------------ /remotes/remote of a Datacenter Manager
test('remoteHostname: an object, a property string, a bare first item; a port is cut off', () => {
  assert.equal(remoteHostname({ hostname: '10.1.2.3', fingerprint: 'AA:BB' }), '10.1.2.3');
  assert.equal(remoteHostname('hostname=10.1.2.3,fingerprint=AA:BB:CC'), '10.1.2.3');
  assert.equal(remoteHostname('fingerprint=AA:BB:CC,hostname=10.1.2.3'), '10.1.2.3');
  assert.equal(remoteHostname('hostname = pve1.lab.local , fingerprint=AA'), 'pve1.lab.local');
  assert.equal(remoteHostname('10.1.2.3,fingerprint=AA:BB'), '10.1.2.3');
  assert.equal(remoteHostname('hostname=10.1.2.3:8006'), '10.1.2.3');
  assert.equal(remoteHostname({ hostname: '10.1.2.3:8006' }), '10.1.2.3');
  for (const none of ['fingerprint=AA:BB', '', {}, { fingerprint: 'AA' }, null, undefined, 5]) assert.equal(remoteHostname(none), null);
});

test('parseRemoteNodes: Proxmox VE remotes with objects or property strings; other shapes are ignored', () => {
  const m = parseRemoteNodes([
    { id: 'dc1', type: 'pve', nodes: [{ hostname: '10.1.2.3', fingerprint: 'AA' }] },
    { id: 'dc2', type: 'pve', nodes: ['hostname=10.2.0.1,fingerprint=BB', 'hostname=10.2.0.2,fingerprint=CC'] },
    { id: 'dc3', ty: 'pve', nodes: 'hostname=pve3.lab' },
    { id: 'backup', type: 'pbs', nodes: [{ hostname: '10.9.9.9' }] },   // a Backup Server is not a Proxmox VE remote
    { id: 'empty', type: 'pve' },
    { remote: 'alt', nodes: [{ hostname: '10.5.5.5' }] },
    { type: 'pve', nodes: [{ hostname: '10.7.7.7' }] },                  // no id
    null, 'x', 5,
  ]);
  assert.deepEqual([...m], [['dc1', ['10.1.2.3']], ['dc2', ['10.2.0.1', '10.2.0.2']], ['dc3', ['pve3.lab']], ['empty', []], ['alt', ['10.5.5.5']]]);
  assert.equal(parseRemoteNodes(null).size, 0); assert.equal(parseRemoteNodes({}).size, 0);
});

test('remoteConfigIp: only a remote with exactly one node and one configured IPv4 literal', () => {
  assert.equal(remoteConfigIp(['10.1.2.3'], 1), '10.1.2.3');
  assert.equal(remoteConfigIp(['10.1.2.3'], 2), null, 'two nodes in the resources list: which one is it?');
  assert.equal(remoteConfigIp(['10.1.2.3'], 0), null);
  assert.equal(remoteConfigIp(['10.1.2.3', '10.1.2.4'], 1), null, 'several configured names');
  assert.equal(remoteConfigIp(['pve1.lab.local'], 1), null, 'a name is not an address');
  assert.equal(remoteConfigIp(['fd00::1'], 1), null);
  assert.equal(remoteConfigIp(['127.0.0.1'], 1), null);
  assert.equal(remoteConfigIp([], 1), null); assert.equal(remoteConfigIp(undefined, 1), null);
});

// ------------------------------------------------------------------------------------------------ filling the nodes that have no IP
test('nodeRow: every row carries the (empty) ip fields', () => {
  const r = nodeRow('', { node: 'pve1', status: 'online' }, null, null);
  assert.equal(r.ip_address, null); assert.equal(r.ip_from, null);
});

test('fillPveIps: the node network wins, then the cluster status, then (single node) the server address', () => {
  const rows = [node({ node: 'pve1', ip_address: '10.0.0.1', ip_from: 'node network' }), node({ node: 'pve2' }), node({ node: 'pve3', status: 'offline' }), node({ node: 'pve4' })];
  const cluster = new Map([['pve1', '10.9.9.1'], ['pve2', '10.9.9.2'], ['pve3', '10.9.9.3']]);
  const out = fillPveIps(rows, cluster, '10.0.0.200');
  assert.deepEqual(out.map((r) => [r.node, r.ip_address, r.ip_from]), [['pve1', '10.0.0.1', 'node network'], ['pve2', '10.9.9.2', 'cluster status'], ['pve3', '10.9.9.3', 'cluster status'], ['pve4', null, null]]);
  assert.equal(rows[1].ip_address, null, 'the input is not changed');
});

test('fillPveIps: the server address only for a single node and only when it is an IPv4 literal', () => {
  const one = [node()];
  assert.deepEqual(fillPveIps(one, null, '10.0.0.200').map((r) => [r.ip_address, r.ip_from]), [['10.0.0.200', 'server address']]);
  assert.deepEqual(fillPveIps(one, new Map([['pve1', '10.9.9.1']]), '10.0.0.200').map((r) => [r.ip_address, r.ip_from]), [['10.9.9.1', 'cluster status']], 'the cluster status comes first');
  assert.equal(fillPveIps(one, null, 'pve.lab.local')[0].ip_address, null, 'a name');
  assert.equal(fillPveIps(one, null, '127.0.0.1')[0].ip_address, null, 'loopback');
  assert.equal(fillPveIps(one, null, undefined)[0].ip_address, null);
  assert.equal(fillPveIps([node(), node({ node: 'pve2' })], null, '10.0.0.200').filter((r) => r.ip_address).length, 0, 'two nodes: the server address says nothing about either');
  assert.deepEqual(fillPveIps([], null, '10.0.0.200'), []);
});

test('fillPdmIps: a remote with one node and one configured IPv4 gets it; the server address is never used', () => {
  const remotes = parseRemoteNodes([
    { id: 'single', type: 'pve', nodes: ['hostname=10.1.2.3,fingerprint=AA'] },
    { id: 'cluster', type: 'pve', nodes: [{ hostname: '10.2.0.1' }] },          // one configured entry point, but two nodes in the resources list
    { id: 'named', type: 'pve', nodes: [{ hostname: 'pve9.lab' }] },
  ]);
  const rows = [node({ remote: 'single', node: 'a' }), node({ remote: 'cluster', node: 'b' }), node({ remote: 'cluster', node: 'c' }), node({ remote: 'named', node: 'd' }), node({ remote: 'unknown', node: 'e' }),
    node({ remote: 'single2', node: 'f', ip_address: '10.8.8.8', ip_from: 'node network' })];
  const out = fillPdmIps(rows, remotes);
  assert.deepEqual(out.map((r) => [r.node, r.ip_address, r.ip_from]), [['a', '10.1.2.3', 'remote config'], ['b', null, null], ['c', null, null], ['d', null, null], ['e', null, null], ['f', '10.8.8.8', 'node network']]);
  assert.equal(fillPdmIps(rows, null).filter((r) => r.ip_address).length, 1, 'no remote list: nothing is invented');
});

// ------------------------------------------------------------------------------------------------ keeping what was known
const NOW = Date.parse('2026-06-01T12:00:00Z');
const ago = (ms) => new Date(NOW - ms).toISOString();
const DAY = 24 * 3600 * 1000;
const stored1 = (o) => ({ remote: '', node: 'pve1', ip_address: '10.0.0.1', ip_from: 'node network', ip_at: ago(DAY), ...o });
const tag = (r) => [r.remote, r.node, r.ip_address, r.ip_from];

test('keepKnownIps: a node that has no IP this time keeps the stored one (and where and when it was read); an IP of the same rank replaces it', () => {
  const stored = [
    stored1({}),
    stored1({ node: 'pve2', ip_address: '10.0.0.2', ip_from: 'cluster status' }),
    stored1({ remote: 'dc1', ip_address: '10.5.0.1', ip_from: 'remote config' }),
    stored1({ node: 'gone', ip_address: '10.0.0.99' }),
    stored1({ node: 'pve5', ip_address: null, ip_from: null }),
  ];
  const fresh = [node({ node: 'pve1' }), node({ node: 'pve2', ip_address: '10.0.7.2', ip_from: 'node network' }), node({ remote: 'dc1', node: 'pve1' }), node({ remote: 'dc2', node: 'pve1' }), node({ node: 'pve5' }), node({ node: 'new' })];
  const out = keepKnownIps(fresh, stored, NOW);
  assert.deepEqual(out.map(tag), [
    ['', 'pve1', '10.0.0.1', 'node network'],       // kept
    ['', 'pve2', '10.0.7.2', 'node network'],       // replaced by the better one
    ['dc1', 'pve1', '10.5.0.1', 'remote config'],   // the remote is part of the key
    ['dc2', 'pve1', null, null],                    // same node name under another remote: not the same node
    ['', 'pve5', null, null],
    ['', 'new', null, null],
  ]);
  assert.equal(fresh[0].ip_address, null, 'the input is not changed');
  assert.equal(new Date(out[0].ip_at).getTime(), NOW - DAY, 'a kept address keeps the time it was read');
  assert.equal(new Date(out[1].ip_at).getTime(), NOW, 'a new one is stamped now');
  assert.equal(out[3].ip_at, null); assert.equal(out[4].ip_at, null);
  const same = keepKnownIps([node({ ip_address: '10.0.0.1', ip_from: 'node network' })], [stored1({})], NOW)[0];
  assert.equal(new Date(same.ip_at).getTime(), NOW, 'the same address read again counts as read now');
});

test('keepKnownIps: a lower-ranked source never replaces a stored better one (findings 2, 7, 13)', () => {
  assert.deepEqual(Object.keys(IP_RANK).sort((x, y) => IP_RANK[y] - IP_RANK[x]), ['manual', 'node network', 'remote config', 'cluster status', 'server address']);   // 'manual': typed in from the Add dialog, above every discovered address
  // the node network read failed (HTTP 500, 403, node offline): the cluster link address does not replace the management address
  const viaCluster = fillPveIps([node()], new Map([['pve1', '10.99.1.1']]), '10.0.0.200');
  assert.deepEqual(keepKnownIps(viaCluster, [stored1({})], NOW).map(tag), [['', 'pve1', '10.0.0.1', 'node network']]);
  // the server address (a single node reached by IP) does not either
  assert.deepEqual(keepKnownIps(fillPveIps([node()], null, '10.0.0.200'), [stored1({})], NOW).map(tag), [['', 'pve1', '10.0.0.1', 'node network']]);
  // a Datacenter Manager: the remote config address does not replace a node network one
  const viaRemote = fillPdmIps([node({ remote: 'dc1' })], parseRemoteNodes([{ id: 'dc1', type: 'pve', nodes: ['hostname=10.5.9.9,fingerprint=AA'] }]));
  assert.deepEqual(keepKnownIps(viaRemote, [stored1({ remote: 'dc1', ip_address: '10.5.0.1' })], NOW).map(tag), [['dc1', 'pve1', '10.5.0.1', 'node network']]);
  // the other way round, and between equals, the new reading wins (a node that was re-addressed follows)
  assert.deepEqual(keepKnownIps([node({ ip_address: '10.0.7.7', ip_from: 'node network' })], [stored1({ ip_from: 'cluster status' })], NOW).map(tag), [['', 'pve1', '10.0.7.7', 'node network']]);
  assert.deepEqual(keepKnownIps(viaCluster, [stored1({ ip_address: '10.99.0.9', ip_from: 'cluster status' })], NOW).map(tag), [['', 'pve1', '10.99.1.1', 'cluster status']]);
  assert.deepEqual(keepKnownIps([node({ ip_address: '10.0.7.7', ip_from: 'node network' })], [stored1({ ip_address: '10.0.0.1', ip_from: 'node network' })], NOW).map(tag), [['', 'pve1', '10.0.7.7', 'node network']]);
  // a stored address of unknown origin is replaced by anything
  assert.deepEqual(keepKnownIps(viaCluster, [stored1({ ip_from: null })], NOW).map(tag), [['', 'pve1', '10.99.1.1', 'cluster status']]);
});

test('keepKnownIps: a kept address expires, and one without a read time is not kept (finding 3)', () => {
  const none = node({ node: 'pve1' });
  assert.equal(keepKnownIps([none], [stored1({ ip_at: ago(IP_KEEP_MS - 1000) })], NOW)[0].ip_address, '10.0.0.1', 'just inside the limit');
  assert.equal(keepKnownIps([none], [stored1({ ip_at: ago(IP_KEEP_MS + 1000) })], NOW)[0].ip_address, null, 'just outside');
  assert.equal(keepKnownIps([none], [stored1({ ip_at: ago(60 * DAY) })], NOW)[0].ip_address, null);
  assert.equal(keepKnownIps([none], [stored1({ ip_at: null })], NOW)[0].ip_address, null, 'no read time');
  assert.equal(keepKnownIps([none], [stored1({ ip_at: undefined })], NOW)[0].ip_address, null);
  assert.equal(keepKnownIps([none], [stored1({ ip_at: 'not a date' })], NOW)[0].ip_address, null);
  assert.equal(keepKnownIps([none], [stored1({ ip_at: new Date(NOW - DAY) })], NOW)[0].ip_address, '10.0.0.1', 'a Date (what pg returns) works too');
  // an expired better address lets a lower-ranked fresh one through
  assert.deepEqual(keepKnownIps(fillPveIps([node()], new Map([['pve1', '10.99.1.1']]), null), [stored1({ ip_at: ago(IP_KEEP_MS + 1000) })], NOW).map(tag), [['', 'pve1', '10.99.1.1', 'cluster status']]);
  // keeping does not renew: the time stays the time it was read, so the address expires even though every run keeps it
  let rows = [none]; let at = ago(10 * DAY); let now = NOW;
  for (let run = 0; run < 3; run++) { const out = keepKnownIps(rows, [stored1({ ip_at: at })], now); at = out[0].ip_at; now += 3 * DAY; if (run === 1) assert.equal(out[0].ip_address, '10.0.0.1'); if (run === 2) assert.equal(out[0].ip_address, null, 'after 14 days since it was read: gone'); }
});

test('keepKnownIps: never turns a good IP into null, never keeps a bad stored value, copes with odd input', () => {
  const fresh = [node({ node: 'pve1', ip_address: 'not an ip', ip_from: 'node network' }), node({ node: 'pve2' })];
  const out = keepKnownIps(fresh, [stored1({}), stored1({ node: 'pve2', ip_address: '127.0.0.1' })], NOW);
  assert.equal(out[0].ip_address, '10.0.0.1', 'an unusable new value does not overwrite a good stored one');
  assert.equal(out[1].ip_address, null, 'an unusable stored value is not kept');
  assert.deepEqual(keepKnownIps([node()], null, NOW).map((r) => r.ip_address), [null]);
  assert.deepEqual(keepKnownIps([node()], [null, undefined, {}], NOW).map((r) => r.ip_address), [null]);
  assert.deepEqual(keepKnownIps([], [stored1({})], NOW), []);
  assert.equal(keepKnownIps([node()], [stored1({ ip_from: undefined })], NOW)[0].ip_from, null, 'no stored source: none is invented');
  assert.ok(keepKnownIps([node({ ip_address: '10.1.1.1', ip_from: 'node network' })], null)[0].ip_at instanceof Date, 'now defaults to the clock');
});

test('pveNodes: a node network read that fails keeps the management address end to end of the pure steps (finding 7)', async () => {
  const answers = { '/nodes': [{ node: 'pve1', status: 'online' }, { node: 'pve2', status: 'offline' }], '/cluster/status': [{ type: 'node', name: 'pve1', ip: '10.99.1.1' }, { type: 'node', name: 'pve2', ip: '10.99.1.2' }] };
  const get = (net) => async (server, p) => { if (p in answers) return answers[p]; if (p === '/nodes/pve1/network') return net; if (/\/network$/.test(p)) throw new Error('offline node asked'); return {}; };
  const first = await pveNodes({ host: 'pve.lab' }, get([iface({ iface: 'vmbr0', address: '10.1.2.3', gateway: '10.1.2.1' })]));
  assert.deepEqual(first.map(tag), [['', 'pve1', '10.1.2.3', 'node network'], ['', 'pve2', '10.99.1.2', 'cluster status']]);
  const stored = first.map((r, i) => ({ ...r, ip_at: ago(DAY), ...(i === 1 ? { ip_address: '10.1.2.4', ip_from: 'node network' } : {}) }));
  const second = await pveNodes({ host: 'pve.lab' }, async (server, p) => { if (/\/network$/.test(p)) throw new Error('HTTP 500'); return get(null)(server, p); });
  assert.deepEqual(second.map(tag), [['', 'pve1', '10.99.1.1', 'cluster status'], ['', 'pve2', '10.99.1.2', 'cluster status']], 'what is read now is the cluster link');
  assert.deepEqual(keepKnownIps(second, stored, NOW).map(tag), [['', 'pve1', '10.1.2.3', 'node network'], ['', 'pve2', '10.1.2.4', 'node network']], 'the stored management addresses stay, also for the offline node');
});

test('pveNodes: status, storage and network of a node are read together, not one after the other (finding 6)', async () => {
  let inFlight = 0; let peak = 0; const order = [];
  const get = async (server, p) => {
    if (p === '/nodes') return [{ node: 'hung', status: 'online' }];
    if (p === '/cluster/status') return [];
    inFlight++; peak = Math.max(peak, inFlight); order.push(p);
    await new Promise((r) => setTimeout(r, 60)); inFlight--;
    return p.endsWith('/network') ? [iface({ iface: 'vmbr0', address: '10.4.4.4', gateway: '10.4.4.1' })] : {};
  };
  const t0 = Date.now(); const rows = await pveNodes({ host: 'x' }, get); const took = Date.now() - t0;
  assert.equal(peak, 3, 'three routes of the one node in flight at once');
  assert.deepEqual(order.sort(), ['/nodes/hung/network', '/nodes/hung/status', '/nodes/hung/storage']);
  assert.ok(took < 150, `about one wait, not three (took ${took} ms)`);
  assert.equal(rows[0].ip_address, '10.4.4.4');
  // the answers of the three do not get mixed up when they come in another order
  const late = async (server, p) => { if (p === '/nodes') return [{ node: 'n1', status: 'online' }]; if (p === '/cluster/status') return []; await new Promise((r) => setTimeout(r, p.endsWith('/network') ? 1 : 15)); return p.endsWith('/network') ? [iface({ iface: 'vmbr0', address: '10.5.5.5', gateway: '10.5.5.1' })] : p.endsWith('/status') ? { cpuinfo: { model: 'Xeon' }, memory: { total: 1048576, used: 0 } } : []; };
  const r2 = (await pveNodes({ host: 'x' }, late))[0];
  assert.deepEqual([r2.ip_address, r2.cpu_model], ['10.5.5.5', 'Xeon']);
});

// ------------------------------------------------------------------------------------------------ the Filled tab: which address is shown
test('pickHostIp: host name, then the inventory record, then the discovered address, then the server address', () => {
  const all = { host: '10.0.0.5', recordIp: '10.0.1.5', discoveredIp: '10.0.2.5', standaloneIp: '10.0.3.5' };
  assert.deepEqual(pickHostIp(all), { ip: '10.0.0.5', from: 'host name', via: null });
  assert.deepEqual(pickHostIp({ ...all, host: 'pve1' }), { ip: '10.0.1.5', from: 'inventory record', via: null }, 'the user\'s record wins over what was read from the node');
  assert.deepEqual(pickHostIp({ ...all, host: 'pve1', recordIp: null }), { ip: '10.0.2.5', from: 'discovered', via: null });
  assert.deepEqual(pickHostIp({ ...all, host: 'pve1', recordIp: undefined, discoveredIp: '' }), { ip: '10.0.3.5', from: 'server address', via: null });
  assert.deepEqual(pickHostIp({ host: 'pve1' }), { ip: null, from: null, via: null });
  assert.deepEqual(pickHostIp({ host: 'dc1 / pve1', discoveredIp: '10.0.2.5' }), { ip: '10.0.2.5', from: 'discovered', via: null });
  assert.deepEqual(pickHostIp({ host: 'pve1', recordIp: '' , standaloneIp: 'pve.lab.local' }), { ip: 'pve.lab.local', from: 'server address', via: null }, 'as before: a standalone server\'s address is shown as it is');
  assert.deepEqual(pickHostIp(), { ip: null, from: null, via: null });
});

test('pickHostIp: VMware and Hyper-V (no discovered address) answer exactly as before', () => {
  // the former expression: IPV4.test(h) ? h : r && r.ip_address ? r.ip_address : standalone || null
  const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
  const before = (h, r, standalone) => (IPV4.test(h) ? h : r && r.ip_address ? r.ip_address : standalone || null);
  for (const h of ['esx1', 'esx1.lab.local', '10.1.2.3', '300.1.1.1', 'localhost.localdomain']) for (const r of [null, undefined, {}, { ip_address: null }, { ip_address: '' }, { ip_address: '10.9.9.9' }]) for (const standalone of [null, undefined, '', '10.7.7.7', 'esx.lab']) {
    assert.equal(pickHostIp({ host: h, recordIp: r && r.ip_address, discoveredIp: null, standaloneIp: standalone }).ip, before(h, r, standalone), JSON.stringify([h, r, standalone]));
  }
});

test('pickHostIp: the route of a discovered address is returned as "via", only for a discovered one (finding 14)', () => {
  const all = { host: 'pve1', recordIp: '10.0.1.5', discoveredIp: '10.0.2.5', discoveredVia: 'cluster status', standaloneIp: '10.0.3.5' };
  assert.deepEqual(pickHostIp({ ...all, recordIp: null }), { ip: '10.0.2.5', from: 'discovered', via: 'cluster status' });
  for (const via of ['node network', 'cluster status', 'remote config', 'server address']) assert.equal(pickHostIp({ ...all, recordIp: null, discoveredVia: via }).via, via);
  assert.equal(pickHostIp({ ...all, recordIp: null, discoveredVia: null }).via, null, 'a node stored without a source');
  assert.deepEqual(pickHostIp(all), { ip: '10.0.1.5', from: 'inventory record', via: null }, 'the record is not a discovered address');
  assert.deepEqual(pickHostIp({ ...all, host: '10.0.0.5' }), { ip: '10.0.0.5', from: 'host name', via: null });
  assert.deepEqual(pickHostIp({ ...all, recordIp: null, discoveredIp: null }), { ip: '10.0.3.5', from: 'server address', via: null });
});

test('proxmoxHostLabel: the host string of the Proxmox view', () => {
  assert.equal(proxmoxHostLabel('', 'pve1'), 'pve1');
  assert.equal(proxmoxHostLabel('dc1', 'pve2'), 'dc1 / pve2');
  assert.equal(proxmoxHostLabel(null, 'pve1'), 'pve1');
  assert.equal(proxmoxHostLabel('dc1', null), 'dc1 / ', 'as the view: COALESCE(node, \'\')');
});

// ------------------------------------------------------------------------------------------------ the host string: SQL and JS are one definition (finding 11)
const fs = require('node:fs'); const path = require('node:path');
const CONTROLLER = fs.readFileSync(path.join(__dirname, '../src/controllers/discoveryController.js'), 'utf8');

test('proxmoxHostSql: builds the host expression the Proxmox view always had, from the same separator as proxmoxHostLabel', () => {
  assert.equal(proxmoxHostSql('v.remote', 'v.node'), "(CASE WHEN v.remote <> '' THEN v.remote || ' / ' || COALESCE(v.node, '') ELSE v.node END)", 'the very text of the view before it was built from the helper');
  const sep = proxmoxHostLabel('r', 'n').slice(1, -1);
  assert.equal(sep, ' / ');
  assert.ok(proxmoxHostSql('a', 'b').includes(`|| '${sep}' ||`), 'the SQL joins remote and node with the separator of the JS label');
  assert.equal(proxmoxHostSql('x.r', 'x.n'), proxmoxHostSql('v.remote', 'v.node').replace(/v\.remote/g, 'x.r').replace(/v\.node/g, 'x.n'));
});

test('the Proxmox view of the discovery controller takes its host string from proxmoxHostSql, and the Filled tab keys the node addresses with the same helpers', () => {
  const view = CONTROLLER.slice(CONTROLLER.indexOf('  proxmox: {'), CONTROLLER.indexOf('  hyperv: {'));
  assert.ok(view.includes("${proxmoxHostSql('v.remote', 'v.node')} AS host"), 'the view builds the host string with proxmoxHostSql (a literal CASE there could drift from proxmoxHostLabel)');
  assert.ok(!/v\.remote\s*\|\|/.test(view), 'no second, hand-written copy of the host expression in the view');
  assert.ok(CONTROLLER.includes('nodeIpKey(r.server_id, proxmoxHostLabel(r.remote, r.node))'), 'proxmox_nodes rows are keyed with the label of (remote, node)');
  assert.ok(CONTROLLER.includes("const nk = typeKey === 'proxmox' ? nodeIpKey(v.server_id, v.host) : null") && CONTROLLER.includes('discovered: nodeIps && nodeIps.get(nk)'), 'a VM looks its host up with the host string of the view');
  assert.ok(CONTROLLER.includes('proxmoxSingleHost(px.get(v.server_id))'), 'the single-host rule is the helper');
  assert.ok(CONTROLLER.includes("host_ip_via: hi.ip_via") && CONTROLLER.includes('host_ip_via: v.host_ip_via'), 'the route reaches the Filled rows and the inventory defaults');
});

test('nodeIpKey: a proxmox_nodes row and the VMs on that node meet at the same key, for a node and for "remote / node"', () => {
  const vmHost = (remote, node) => (remote ? remote + ' / ' + node : node);   // what the view shows
  for (const [remote, node] of [['', 'pve1'], ['dc1', 'pve1'], ['dc-x', 'x1'], ['', 'pve'], ['remote with space', 'n']]) {
    assert.equal(nodeIpKey(7, proxmoxHostLabel(remote, node)), nodeIpKey(7, vmHost(remote, node)), JSON.stringify([remote, node]));
  }
  assert.notEqual(nodeIpKey(7, 'pve1'), nodeIpKey(8, 'pve1'), 'the server is part of the key');
  assert.notEqual(nodeIpKey(7, 'pve1'), nodeIpKey(7, 'dc1 / pve1'), 'a node and the same node name under a remote are not the same');
});

// ------------------------------------------------------------------------------------------------ is the server the host itself? (findings 1, 10, 15)
test('proxmoxSingleHost: the real node count decides, never a Datacenter Manager', () => {
  // finding 1, case 1: a cluster of two nodes whose VMs all run on one node: not a single host
  assert.equal(proxmoxSingleHost({ pdm: false, nodes: 2, vmHosts: 1 }), false);
  assert.equal(proxmoxSingleHost({ pdm: false, nodes: 3, vmHosts: 1 }), false);
  // a standalone server (one node), also when it has no VM or its VMs are spread over nothing else
  assert.equal(proxmoxSingleHost({ pdm: false, nodes: 1, vmHosts: 1 }), true);
  assert.equal(proxmoxSingleHost({ pdm: false, nodes: 1, vmHosts: 0 }), true);
  // the node count wins over the VM hosts the other way round too (one node read, VMs that name two hosts: stale rows of a node that left)
  assert.equal(proxmoxSingleHost({ pdm: false, nodes: 1, vmHosts: 2 }), true);
  // findings 1 (case 2) and 10: a Datacenter Manager is never the host, with one node or one VM host
  assert.equal(proxmoxSingleHost({ pdm: true, nodes: 1, vmHosts: 1 }), false);
  assert.equal(proxmoxSingleHost({ pdm: true, nodes: 0, vmHosts: 1 }), false);
  assert.equal(proxmoxSingleHost({ pdm: true, nodes: 2, vmHosts: 2 }), false);
  // the nodes could not be read (none stored): the VM hosts stand in, as before the nodes were read
  assert.equal(proxmoxSingleHost({ pdm: false, nodes: 0, vmHosts: 1 }), true);
  assert.equal(proxmoxSingleHost({ pdm: false, nodes: 0, vmHosts: 2 }), false);
  assert.equal(proxmoxSingleHost({ pdm: false, nodes: 0, vmHosts: 0 }), false);
  assert.equal(proxmoxSingleHost(), false); assert.equal(proxmoxSingleHost({}), false); assert.equal(proxmoxSingleHost(undefined), false);
});

test('the discovered address wins over the server address once the server is no longer taken for the host (findings 1 and 10, end to end of the pure steps)', () => {
  // case 1: server registered from node A (10.50.0.11), two nodes, every VM on pveB (read as 10.50.0.12), and a record for the server's own address
  const standalone1 = proxmoxSingleHost({ pdm: false, nodes: 2, vmHosts: 1 }) ? '10.50.0.11' : null;
  assert.deepEqual(pickHostIp({ host: 'pveB', recordIp: null, discoveredIp: '10.50.0.12', discoveredVia: 'node network', standaloneIp: standalone1 }), { ip: '10.50.0.12', from: 'discovered', via: 'node network' });
  // case 2: a Datacenter Manager with one remote and one node, no address read: nothing, not the manager's own address
  const standalone2 = proxmoxSingleHost({ pdm: true, nodes: 1, vmHosts: 1 }) ? '10.60.0.5' : null;
  assert.deepEqual(pickHostIp({ host: 'dc-x / x1', recordIp: null, discoveredIp: null, standaloneIp: standalone2 }), { ip: null, from: null, via: null });
  assert.deepEqual(pickHostIp({ host: 'dc-x / x1', recordIp: null, discoveredIp: '10.60.0.21', discoveredVia: 'remote config', standaloneIp: standalone2 }), { ip: '10.60.0.21', from: 'discovered', via: 'remote config' });
});

// ------------------------------------------------------------------------------------------------ the Report Builder source
test('Report Builder: proxmox-nodes does not reuse the key ip_from of the VM sources (finding 9)', () => {
  const { BUILTIN } = require('../src/services/reportBuilder/registry');
  const src = (k) => BUILTIN.find((x) => x.key === k);
  const nodes = src('proxmox-nodes').fields.map((f) => f.key);
  assert.ok(!nodes.includes('ip_from'), 'ip_from means "MAC mapping / Discovery" in the VM sources: another key for the route of a node address');
  assert.ok(nodes.includes('node_ip_from') && nodes.includes('ip'));
  const label = (k, key) => src(k).fields.find((f) => f.key === key).label;
  assert.equal(label('proxmox-nodes', 'node_ip_from'), 'Node IP source');
  for (const vm of ['vmware-vms', 'proxmox-vms', 'hyperv-vms']) assert.ok(src(vm).fields.some((f) => f.key === 'ip_from'), vm + ' keeps its ip_from');
  assert.ok(!BUILTIN.filter((x) => x.key !== 'proxmox-nodes').some((x) => x.fields.some((f) => f.key === 'node_ip_from')), 'node_ip_from is only the node source');
});

// ================================================================================================ Datacenter Manager: the node IPs from the remote's cluster-status
// GET /pve/remotes/{remote}/cluster-status answers like a Proxmox VE /cluster/status: an array with the "cluster" entry and one "node" entry (name, ip, online, local, nodeid ...) for EVERY node, offline ones too.
test('clusterIps: the real cluster-status shape (a "cluster" entry first, an offline node, a node without ip, IPv6, duplicates)', () => {
  const status = [
    { id: 'cluster', name: 'lab', type: 'cluster', nodes: 5, quorate: true, version: 7, 'cluster-id': 'abc' },
    { id: 'node/pve1', name: 'pve1', type: 'node', ip: '10.10.0.1', local: true, online: true, nodeid: 1, level: 'c' },
    { id: 'node/pve2', name: 'pve2', type: 'node', ip: '10.10.0.2', local: false, online: false, nodeid: 2 },   // offline: still listed, with its address
    { id: 'node/pve3', name: 'pve3', type: 'node', online: true, nodeid: 3 },                                    // no ip
    { id: 'node/pve4', name: 'pve4', type: 'node', ip: 'fd00:10::4', online: true, nodeid: 4 },                  // IPv6
    { id: 'node/pve1', name: 'pve1', type: 'node', ip: '10.10.0.99', online: true, nodeid: 9 },                   // the same name twice: the first one wins
    { id: 'node/pve5', name: 'pve5', type: 'node', ip: ' 10.10.0.5 ', online: true, nodeid: 5 },                  // blanks around the address
  ];
  assert.deepEqual([...clusterIps(status)], [['pve1', '10.10.0.1'], ['pve2', '10.10.0.2'], ['pve5', '10.10.0.5']]);
  assert.equal(clusterIps([{ id: 'cluster', name: 'lab', type: 'cluster', ip: '10.0.0.1' }]).size, 0, 'the cluster entry is not a node, whatever it carries');
  assert.equal(clusterIps([{ id: 'node/x', name: 'x', type: 'node', ip: '10.0.0.1' }]).get('x'), '10.0.0.1', 'a standalone remote: one node entry');
});

test('fillPdmClusterIps: the node of the same name under the same remote; no ip is ever guessed', () => {
  const byRemote = new Map([['dc1', new Map([['a', '10.1.0.1'], ['b', '10.1.0.2']])], ['dc2', new Map([['a', '10.2.0.1']])], ['dc3', new Map()]]);
  const rows = [node({ remote: 'dc1', node: 'a' }), node({ remote: 'dc1', node: 'b', ip_address: '10.7.7.7', ip_from: 'node network' }), node({ remote: 'dc1', node: 'zz' }),
    node({ remote: 'dc2', node: 'a' }), node({ remote: 'dc2', node: 'b' }), node({ remote: 'dc3', node: 'a' }), node({ remote: 'dc4', node: 'a' }), node({ remote: 'dc1', node: 'A' })];
  const out = fillPdmClusterIps(rows, byRemote);
  assert.deepEqual(out.map((r) => [r.remote, r.node, r.ip_address, r.ip_from]), [
    ['dc1', 'a', '10.1.0.1', 'cluster status'],
    ['dc1', 'b', '10.7.7.7', 'node network'],   // already has one: untouched
    ['dc1', 'zz', null, null],                   // not in the answer of its remote
    ['dc2', 'a', '10.2.0.1', 'cluster status'],  // the same node name under another remote is another node
    ['dc2', 'b', null, null],
    ['dc3', 'a', null, null],                    // an empty answer
    ['dc4', 'a', null, null],                    // no answer for the remote
    ['dc1', 'A', null, null],                    // the name is the name: no case-folding guess
  ]);
  assert.equal(rows[0].ip_address, null, 'the input is not changed');
  for (const odd of [null, undefined, {}, new Map([['dc1', null]]), new Map([['dc1', { a: '10.1.0.1' }]])]) assert.equal(fillPdmClusterIps([node({ remote: 'dc1', node: 'a' })], odd)[0].ip_address, null);
  assert.deepEqual(fillPdmClusterIps([], byRemote), []);
});

// A fake Datacenter Manager: the answer of each route by path (an Error is thrown, a function is called), every call counted. A route that is not listed answers null, like a soft read of a route that is not there.
const fakePdm = (answers, calls = []) => async (server, p, soft) => {
  calls.push(p);
  const a = answers[p];
  if (a instanceof Error) throw a;
  return typeof a === 'function' ? a() : a === undefined ? null : a;
};
const pnode = (remote, name, status = 'online') => ({ type: 'pve-node', id: `remote/${remote}/node/${name}`, node: name, status });   // an entry of /resources/list
const mgmt = (ip) => [iface({ iface: 'vmbr0', address: ip, gateway: ip.replace(/\.\d+$/, '.1') })];                                           // an answer of .../network
const cs = (...nodes) => [{ id: 'cluster', name: 'lab', type: 'cluster', nodes: nodes.length, quorate: true }, ...nodes.map(([name, ip, online = true], i) => ({ id: `node/${name}`, name, type: 'node', ip, online, nodeid: i + 1 }))];
const PDM_REMOTES = [
  { remote: 'multi', resources: [pnode('multi', 'a'), pnode('multi', 'b'), pnode('multi', 'c', 'offline'), pnode('multi', 'd')] },
  { remote: 'single', resources: [pnode('single', 's1')] },
  { remote: 'empty', resources: [pnode('empty', 'e1')] },
  { remote: 'bad', error: 'unreachable', resources: [pnode('bad', 'x1')] },
];
const PDM_ANSWERS = () => ({
  '/pve/remotes/multi/nodes/a/network': mgmt('10.0.0.1'),
  '/pve/remotes/multi/nodes/b/network': [iface({ iface: 'eno1', type: 'eth' })],     // no address
  '/pve/remotes/multi/nodes/d/network': new Error('HTTP 500'),
  '/pve/remotes/single/nodes/s1/network': null,                                       // the route is not there / not allowed
  '/pve/remotes/empty/nodes/e1/network': [],
  '/remotes/remote': [
    { id: 'multi', type: 'pve', nodes: [{ hostname: '10.0.0.50', fingerprint: 'AA' }] },   // one configured entry point, four nodes: not the address of any of them
    { id: 'single', type: 'pve', nodes: ['hostname=10.5.5.5,fingerprint=BB'] },
    { id: 'empty', type: 'pve', nodes: ['hostname=pve-empty.lab'] },                         // a name, not an address
  ],
  '/pve/remotes/multi/cluster-status': cs(['a', '10.9.0.1'], ['b', '10.9.0.2'], ['c', '10.9.0.3', false], ['other', '10.9.0.9']),   // d is not in it
  '/pve/remotes/single/cluster-status': cs(['s1', '10.8.8.8']),
  '/pve/remotes/empty/cluster-status': cs(['elsewhere', '10.7.0.1']),
});

test('pdmNodes: several remotes, each node from the best source that has it (network 4 > remote config 3 > cluster status 2); a node that no source names stays empty', async () => {
  const calls = [];
  const rows = await pdmNodes({ host: 'pdm.lab' }, PDM_REMOTES, fakePdm(PDM_ANSWERS(), calls));
  assert.deepEqual(rows.map((r) => [r.remote, r.node, r.ip_address, r.ip_from]), [
    ['multi', 'a', '10.0.0.1', 'node network'],            // the network route wins over the cluster-status entry (10.9.0.1)
    ['multi', 'b', '10.9.0.2', 'cluster status'],          // no address on its interfaces
    ['multi', 'c', '10.9.0.3', 'cluster status'],          // offline: never asked, but the cluster status lists it
    ['multi', 'd', null, null],                            // its network read failed and it is not in the cluster status: nothing is guessed, however many nodes there are
    ['single', 's1', '10.5.5.5', 'remote config'],         // the configured address of a single-node remote beats its cluster status (10.8.8.8)
    ['empty', 'e1', null, null],                           // a configured name is no address, and its cluster status does not list it
  ]);
  assert.ok(!rows.some((r) => r.remote === 'bad'), 'a remote that could not be read has no nodes');
  assert.ok(!calls.some((p) => p.includes('/bad/')), 'and is not asked');
  assert.ok(!calls.includes('/pve/remotes/multi/nodes/c/network') && !calls.includes('/pve/remotes/multi/nodes/c/status'), 'an offline node is not asked');
  assert.ok(rows.every((r) => r.ip_address === null || validIpv4(r.ip_address)));
});

test('pdmNodes: /remotes/remote once, cluster-status once per remote that still needs it, never one call per node', async () => {
  const calls = [];
  await pdmNodes({ host: 'pdm.lab' }, PDM_REMOTES, fakePdm(PDM_ANSWERS(), calls));
  const count = (p) => calls.filter((c) => c === p).length;
  assert.equal(count('/remotes/remote'), 1, 'read once');
  // multi (3 nodes without a network IP, one call), empty (still empty after the remote config: asked); single got its address from the remote config: its cluster-status is not read
  assert.deepEqual(calls.filter((c) => /\/cluster-status$/.test(c)).sort(), ['/pve/remotes/empty/cluster-status', '/pve/remotes/multi/cluster-status']);
  // the order of the sources: the network of every node first, then /remotes/remote, then the cluster status
  const at = (p) => calls.indexOf(p);
  assert.ok(Math.max(...calls.map((c, i) => (/\/network$/.test(c) ? i : -1))) < at('/remotes/remote'), 'the network routes come before the remote config');
  assert.ok(at('/remotes/remote') < at('/pve/remotes/multi/cluster-status') && at('/remotes/remote') < at('/pve/remotes/empty/cluster-status'), 'the remote config before the cluster status');
});

test('pdmNodes: a route is only read when some node of the relevant remote still has no IP', async () => {
  // every node has its network address: neither /remotes/remote nor any cluster-status
  let calls = [];
  const all = { '/pve/remotes/multi/nodes/a/network': mgmt('10.0.0.1'), '/pve/remotes/multi/nodes/b/network': mgmt('10.0.0.2'), '/pve/remotes/single/nodes/s1/network': mgmt('10.0.0.3') };
  let rows = await pdmNodes({}, [{ remote: 'multi', resources: [pnode('multi', 'a'), pnode('multi', 'b')] }, { remote: 'single', resources: [pnode('single', 's1')] }], fakePdm(all, calls));
  assert.deepEqual(rows.map((r) => r.ip_address), ['10.0.0.1', '10.0.0.2', '10.0.0.3']);
  assert.ok(!calls.includes('/remotes/remote') && !calls.some((c) => /cluster-status/.test(c)), calls.join(' '));
  // one remote complete, the other not: only the other one's cluster-status is read, and /remotes/remote once
  calls = [];
  rows = await pdmNodes({}, [{ remote: 'full', resources: [pnode('full', 'f1'), pnode('full', 'f2')] }, { remote: 'part', resources: [pnode('part', 'p1'), pnode('part', 'p2')] }], fakePdm({
    '/pve/remotes/full/nodes/f1/network': mgmt('10.1.0.1'), '/pve/remotes/full/nodes/f2/network': mgmt('10.1.0.2'), '/pve/remotes/part/nodes/p1/network': mgmt('10.2.0.1'),
    '/pve/remotes/part/cluster-status': cs(['p1', '10.2.9.1'], ['p2', '10.2.9.2']),
  }, calls));
  assert.deepEqual(rows.map(tag), [['full', 'f1', '10.1.0.1', 'node network'], ['full', 'f2', '10.1.0.2', 'node network'], ['part', 'p1', '10.2.0.1', 'node network'], ['part', 'p2', '10.2.9.2', 'cluster status']]);
  assert.deepEqual(calls.filter((c) => /cluster-status/.test(c)), ['/pve/remotes/part/cluster-status']);
  assert.equal(calls.filter((c) => c === '/remotes/remote').length, 1);
  // no node at all: nothing extra is read
  calls = [];
  assert.deepEqual(await pdmNodes({}, [], fakePdm({}, calls)), []); assert.deepEqual(calls, []);
  assert.deepEqual(await pdmNodes({}, null, fakePdm({}, calls)), []);
});

test('pdmNodes: the remotes\' cluster-status reads run together, not one after the other', async () => {
  let inFlight = 0; let peak = 0; const asked = [];
  const get = async (server, p) => {
    if (!/cluster-status$/.test(p)) return null;
    asked.push(p); inFlight++; peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 60)); inFlight--;
    return cs([p.split('/')[3] + '-n', '10.3.0.' + asked.length]);
  };
  const remotes = ['r1', 'r2', 'r3'].map((r) => ({ remote: r, resources: [pnode(r, r + '-n')] }));
  const t0 = Date.now(); const rows = await pdmNodes({}, remotes, get); const took = Date.now() - t0;
  assert.equal(peak, 3, 'three remotes in flight at once');
  assert.ok(took < 150, `about one wait, not three (took ${took} ms)`);
  assert.deepEqual(rows.map((r) => r.ip_from), ['cluster status', 'cluster status', 'cluster status']);
  assert.equal(asked.length, 3);
});

test('pdmNodes: every IP read is best effort; a failing route never loses the nodes (nor fails the discovery)', async () => {
  const boom = async () => { throw new Error('HTTP 500 secret-token-xyz'); };
  const rows = await pdmNodes({ host: 'pdm.lab' }, PDM_REMOTES, boom);
  assert.deepEqual(rows.map((r) => [r.remote, r.node, r.ip_address]), [['multi', 'a', null], ['multi', 'b', null], ['multi', 'c', null], ['multi', 'd', null], ['single', 's1', null], ['empty', 'e1', null]], 'the nodes are all there, without an IP');
  // only the cluster-status fails: what the other sources gave stays
  const a = PDM_ANSWERS(); for (const k of Object.keys(a)) if (/cluster-status/.test(k)) a[k] = new Error('HTTP 403');
  const rows2 = await pdmNodes({}, PDM_REMOTES, fakePdm(a));
  assert.deepEqual(rows2.map((r) => [r.node, r.ip_address, r.ip_from]), [['a', '10.0.0.1', 'node network'], ['b', null, null], ['c', null, null], ['d', null, null], ['s1', '10.5.5.5', 'remote config'], ['e1', null, null]]);
  // answers of another shape
  for (const odd of ['text', 5, {}, { data: [] }, [null, 'x', 5, []], true]) {
    const r3 = await pdmNodes({}, [{ remote: 'm', resources: [pnode('m', 'n1')] }], async () => odd);
    assert.equal(r3.length, 1); assert.equal(r3[0].ip_address, null, JSON.stringify(odd));
  }
  // a reader that is not async
  const sync = (server, p) => (/cluster-status$/.test(p) ? cs(['n1', '10.4.4.4']) : null);
  assert.equal((await pdmNodes({}, [{ remote: 'm', resources: [pnode('m', 'n1')] }], sync))[0].ip_address, '10.4.4.4');
});

test('pdmNodes: a remote id and a node name are encoded in the route', async () => {
  const calls = [];
  await pdmNodes({}, [{ remote: 'my remote', resources: [pnode('my remote', 'n 1')] }], fakePdm({}, calls));
  assert.ok(calls.includes('/pve/remotes/my%20remote/cluster-status'), calls.join(' '));
  assert.ok(calls.includes('/pve/remotes/my%20remote/nodes/n%201/network'));
});

test('pdmNodes + keepKnownIps: a stored better address stays when this run only read the cluster status (ranks)', async () => {
  const remotes = [{ remote: 'multi', resources: [pnode('multi', 'a'), pnode('multi', 'b'), pnode('multi', 'c')] }];
  const read = await pdmNodes({}, remotes, fakePdm({ '/pve/remotes/multi/cluster-status': cs(['a', '10.9.0.1'], ['b', '10.9.0.2'], ['c', '10.9.0.3']) }));   // every network route failed
  assert.deepEqual(read.map((r) => r.ip_from), ['cluster status', 'cluster status', 'cluster status']);
  const stored = [
    stored1({ remote: 'multi', node: 'a', ip_address: '10.0.0.1', ip_from: 'node network' }),   // better: kept
    stored1({ remote: 'multi', node: 'b', ip_address: '10.5.0.2', ip_from: 'remote config' }),  // better: kept
    stored1({ remote: 'multi', node: 'c', ip_address: '10.9.0.77', ip_from: 'cluster status' }), // same rank: replaced by the new reading
  ];
  assert.deepEqual(keepKnownIps(read, stored, NOW).map(tag), [['multi', 'a', '10.0.0.1', 'node network'], ['multi', 'b', '10.5.0.2', 'remote config'], ['multi', 'c', '10.9.0.3', 'cluster status']]);
  // a network address read now replaces any of them
  const now = await pdmNodes({}, remotes, fakePdm({ '/pve/remotes/multi/nodes/a/network': mgmt('10.0.0.8') }));
  assert.deepEqual(keepKnownIps(now, [stored[0]], NOW).map(tag)[0], ['multi', 'a', '10.0.0.8', 'node network']);
  // the 14 day expiry is unchanged: an expired stored address lets the cluster status through
  assert.deepEqual(keepKnownIps(read, [stored1({ remote: 'multi', node: 'a', ip_at: ago(IP_KEEP_MS + 1000) })], NOW).map(tag)[0], ['multi', 'a', '10.9.0.1', 'cluster status']);
});

// ================================================================================================ the host of a Proxmox VM: the node part
test('proxmoxNodePart: the text after the first " / ", else the string; "" for a missing node; null for nothing', () => {
  assert.equal(proxmoxNodePart('dc1 / pve1'), 'pve1');
  assert.equal(proxmoxNodePart('pve1'), 'pve1', 'a plain Proxmox VE node');
  assert.equal(proxmoxNodePart('dc1 / '), '', 'a VM without a node under a remote');
  assert.equal(proxmoxNodePart(''), '');
  assert.equal(proxmoxNodePart(null), null); assert.equal(proxmoxNodePart(undefined), null);
  assert.equal(proxmoxNodePart('dc1 / 10.1.2.3'), '10.1.2.3');
  assert.equal(proxmoxNodePart('10.1.2.3'), '10.1.2.3');
  assert.equal(proxmoxNodePart('dc1 / pve1 / x'), 'pve1 / x', 'the FIRST separator: a remote id cannot contain a slash');
  assert.equal(proxmoxNodePart('a/b'), 'a/b', 'no blanks around the slash: not the separator');
  assert.equal(proxmoxNodePart('dc1/ pve1'), 'dc1/ pve1');
  assert.equal(proxmoxNodePart(5), '5');
  // the inverse of proxmoxHostLabel, for every remote / node of the view
  for (const [remote, n] of [['', 'pve1'], ['dc1', 'pve1'], ['dc-x', 'x1'], ['remote_2', '10.1.2.3'], ['dc1', 'a.b.lab']]) assert.equal(proxmoxNodePart(proxmoxHostLabel(remote, n)), n, JSON.stringify([remote, n]));
  assert.equal(proxmoxNodePart(proxmoxHostLabel('dc1', null)), '');
  assert.equal(proxmoxNodePart(proxmoxHostLabel('', null)), null);
});

// The records the tests build: the pages Virtual Env. Records ("venv") and Servers ("elsewhere"), with promoted columns or, for a page without field roles, only `data`.
const short = require('../src/utils/shortName');
let rid = 0;
const venv = (o) => ({ id: ++rid, title: 'Virtual Env. Records', slug: 'virtual-env-records', hostname: null, vm_name: null, ip_address: null, department: null, location: null, asset_owner: null, data: {}, ...o });
const elsewhere = (o) => venv({ title: 'Servers', slug: 'servers', ...o });
const dep = (r) => r && (r.department || (r.data && r.data.Department) || null);

// What the Filled tab does for the host of a VM: the REAL describeHost (utils/hostRecords.js, the function discoveryController calls), over a real makeHostFinder, called the way the controller calls it.
// `records` build the finder (or give `finder`); `nodeIps` is the map the controller builds from proxmox_nodes; `sharedNames` / `sharedIps` the Sets of sharedHosts.
const NONE = { ip: null, ip_from: null, ip_via: null, tried: [], note: null };
function hostInfoOf({ typeKey = 'proxmox', host, serverId = 1, records = [], finder = null, nodeIps = new Map(), standalone = null, sharedNames = null, sharedIps = null }) {
  const f = finder || makeHostFinder(records);
  return describeHost({ typeKey, host, standalone, discovered: nodeIps && nodeIps.get(nodeIpKey(serverId, host)), sharedNames, sharedIps }, { find: f.find, isAmbiguous: f.isAmbiguous, detail });
}
const nodeIpMap = (...entries) => new Map(entries.map(([serverId, host, ip, from]) => [nodeIpKey(serverId, host), { ip, from }]));
const pickPart = ({ ip, ip_from: from, ip_via: via }) => ({ ip, from, via });
const hostRec = (o = {}) => venv({ hostname: 'pve1', ip_address: '10.0.0.9', department: 'Infra', location: 'DC1', asset_owner: 'pat', ...o });

test('the host of a Datacenter Manager VM is found by its node name: "dc1 / pve1" matches the record called pve1 (department, location, owner and IP come through)', () => {
  const rec = hostRec();
  const r = hostInfoOf({ host: 'dc1 / pve1', records: [rec] });
  assert.deepEqual([r.department, r.location, r.owner, r.record_page], ['Infra', 'DC1', 'pat', 'virtual-env-records']);
  assert.deepEqual([r.ip, r.ip_from], ['10.0.0.9', 'inventory record']);
  assert.deepEqual(r.tried, ['pve1'], 'what was looked for is the node, not "remote / node"');
  // what it was: the key was the whole label, which no record has
  assert.ok(!hostKeys({ name: 'dc1 / pve1' }).includes('pve1'));
  // a fully qualified node name matches the record called by its short name (hostKeys adds the short form)
  assert.equal(hostInfoOf({ host: 'dc1 / pve1.lab.local', records: [rec] }).department, 'Infra');
  // no record: nothing is invented
  assert.equal(hostInfoOf({ host: 'dc1 / pve1', records: [hostRec({ hostname: 'other', ip_address: '10.0.0.10' })] }).record_page, undefined);
});

test('hostInfo of a Datacenter Manager VM: an IPv4 node name, then the record IP, then the collected IP; the server address is never used', () => {
  const ips = nodeIpMap([1, 'dc1 / pve1', '10.2.2.2', 'cluster status']);
  // 1. a node named by its address
  assert.deepEqual(pickPart(hostInfoOf({ host: 'dc1 / 10.1.2.3', records: [venv({ ip_address: '10.1.2.3', department: 'Infra' })], nodeIps: nodeIpMap([1, 'dc1 / 10.1.2.3', '10.4.4.4', 'node network']) })), { ip: '10.1.2.3', from: 'host name', via: null });
  // 2. the record's IP beats the collected one
  assert.deepEqual(pickPart(hostInfoOf({ host: 'dc1 / pve1', records: [hostRec()], nodeIps: ips })), { ip: '10.0.0.9', from: 'inventory record', via: null });
  // 3. a record without an IP: the collected one, with its route; the record's details are still found
  const r3 = hostInfoOf({ host: 'dc1 / pve1', records: [hostRec({ ip_address: null })], nodeIps: ips });
  assert.deepEqual(pickPart(r3), { ip: '10.2.2.2', from: 'discovered', via: 'cluster status' }); assert.equal(r3.department, 'Infra');
  // no record: the collected one
  assert.deepEqual(pickPart(hostInfoOf({ host: 'dc1 / pve1', nodeIps: ips })), { ip: '10.2.2.2', from: 'discovered', via: 'cluster status' });
  // nothing known, and a Datacenter Manager has no standalone address (the controller passes null: proxmoxSingleHost is false for it)
  const standalone = proxmoxSingleHost({ pdm: true, nodes: 1, vmHosts: 1 }) ? '10.60.0.5' : null;
  assert.equal(standalone, null);
  assert.deepEqual(pickPart(hostInfoOf({ host: 'dc1 / pve1', standalone })), { ip: null, from: null, via: null });
});

test('hostInfo of a Proxmox VM: the collected node address finds a record that carries only the address', () => {
  const ips = nodeIpMap([1, 'dc1 / pve1', '10.0.0.7', 'node network'], [1, 'pve5', '10.0.0.8', 'node network']);
  const byAddress = venv({ ip_address: '10.0.0.7', department: 'Addr', location: 'DC1', asset_owner: 'pat' });
  const r = hostInfoOf({ host: 'dc1 / pve1', records: [byAddress], nodeIps: ips });
  assert.equal(r.department, 'Addr'); assert.deepEqual([r.ip, r.ip_from], ['10.0.0.7', 'inventory record']);
  // a plain Proxmox VE node too
  assert.equal(hostInfoOf({ host: 'pve5', records: [venv({ ip_address: '10.0.0.8', department: 'Plain' })], nodeIps: ips }).department, 'Plain');
  // the key of the address is the FULL host string: the same node name under another remote is another node, and keeps no address of this one
  const r2 = hostInfoOf({ host: 'dc2 / pve1', records: [byAddress], nodeIps: ips });
  assert.equal(r2.record_page, undefined); assert.equal(r2.ip, null);
  assert.equal(hostInfoOf({ host: 'dc1 / pve1', serverId: 2, nodeIps: ips }).ip, null, 'nor does another server');
});

test('hostInfo: a Datacenter Manager VM without a node has no host; the tried list never holds "remote / node" (findings 7 and 11)', () => {
  const everything = nodeIpMap([1, 'dc1 / ', '10.9.9.9', 'node network'], [1, '', '10.9.9.8', 'node network']);   // even an address stored under that very host string, and a record that carries it
  const rec = venv({ hostname: 'x', ip_address: '10.9.9.9', department: 'Infra' });
  assert.deepEqual(hostInfoOf({ host: 'dc1 / ', records: [rec], nodeIps: everything, standalone: '10.9.9.9' }), NONE, 'no name to look up: no host, nothing is shown (not the collected address, not the server address)');
  assert.deepEqual(hostInfoOf({ host: null }), NONE); assert.deepEqual(hostInfoOf({ host: '' }), NONE); assert.deepEqual(hostInfoOf({ host: undefined, nodeIps: everything }), NONE);
  assert.deepEqual(hostInfoOf({ host: 'dc1 / pve1' }).tried, ['pve1']);
  // a standalone Proxmox VE server: the node, then the server's address
  assert.deepEqual(hostInfoOf({ host: 'pve1', standalone: '10.0.0.200' }).tried, ['pve1', '10.0.0.200']);
  assert.deepEqual(hostInfoOf({ host: '10.0.0.200', standalone: '10.0.0.200' }).tried, ['10.0.0.200'], 'not twice');
  // VMware and Hyper-V keep the host string as it is, and "remote / " is just a name for them
  assert.deepEqual(hostInfoOf({ typeKey: 'vmware', host: 'dc1 / ' }).tried, ['dc1 / ']);
  // the notice of the modal: an empty tried list must not read "No record of the host ()"
  const modal = fs.readFileSync(path.join(__dirname, '../../frontend/src/components/AddToInventoryModal.jsx'), 'utf8');
  assert.ok(modal.includes('(info.host_tried && info.host_tried.length ? info.host_tried : [info.host_name])'), 'an empty host_tried falls back to the host string, as it always did');
  assert.ok(!modal.includes('(info.host_tried || [info.host_name])'));
});

test('hostLookup: VMware and Hyper-V (and a plain Proxmox VE node) are looked up exactly as before, over a grid', () => {
  const oldKeys = (h, standalone) => hostKeys({ name: h, standalone: !!standalone, serverHost: standalone });
  const oldTried = (h, standalone) => [h, ...(standalone && standalone !== h ? [standalone] : [])];
  const hosts = ['esx1', 'esx1.lab.local', '10.1.2.3', 'localhost.localdomain', 'dc1 / pve1', 'a / b / c', 'x/y', 'HV-01', 'dc1 / '];
  let n = 0;
  for (const typeKey of ['vmware', 'hyperv']) for (const h of hosts) for (const standalone of [null, '10.7.7.7', 'esx.lab:443', 'esx1', h]) for (const collectedIp of [null, undefined, '', '10.9.9.9']) {
    const L = hostLookup({ typeKey, host: h, collectedIp, standaloneIp: standalone, sharedNames: new Set([h.toLowerCase(), 'pve1', 'esx1']), sharedIps: new Set(['10.9.9.9']) }); n++;
    assert.equal(L.name, h, `${typeKey} ${h}: the whole host string, whatever it looks like`);
    assert.equal(L.shared, false, 'a shared Proxmox node name has no meaning for VMware or Hyper-V'); assert.equal(L.keyName, h);
    assert.deepEqual(L.ips, [], 'no collected address is used outside Proxmox'); assert.equal(L.ipShared, false, 'nor is a shared address a thing outside Proxmox');
    assert.deepEqual(L.tried, oldTried(h, standalone));
    assert.deepEqual(hostKeys({ name: L.name, standalone: !!standalone, serverHost: standalone, ips: L.ips }), oldKeys(h, standalone));
    assert.deepEqual(pickHostIp({ host: L.name, recordIp: '10.8.8.8', standaloneIp: standalone }), pickHostIp({ host: h, recordIp: '10.8.8.8', standaloneIp: standalone }));
  }
  // Proxmox, a host string without a separator and no collected address: also as before
  for (const h of ['pve1', 'pve1.lab.local', '10.1.2.3', 'localhost.localdomain']) for (const standalone of [null, '10.7.7.7', 'pve.lab']) {
    const L = hostLookup({ typeKey: 'proxmox', host: h, standaloneIp: standalone }); n++;
    assert.equal(L.name, h); assert.deepEqual(L.ips, []); assert.deepEqual(L.tried, oldTried(h, standalone));
    assert.deepEqual(hostKeys({ name: L.name, standalone: !!standalone, serverHost: standalone, ips: L.ips }), oldKeys(h, standalone));
  }
  assert.ok(n > 300);
  assert.doesNotThrow(() => hostLookup(), 'no argument at all does not throw');
  // only a Proxmox host takes the node part and the collected address
  assert.deepEqual(hostLookup({ typeKey: 'proxmox', host: 'dc1 / pve1', collectedIp: '10.0.0.7', standaloneIp: null }), { name: 'pve1', shared: false, keyName: 'pve1', ips: ['10.0.0.7'], ipShared: false, tried: ['pve1', '10.0.0.7'] }, 'what was tried: the node and its address');
  assert.deepEqual(hostLookup({ typeKey: 'proxmox', host: 'dc1 / pve1', collectedIp: null }), { name: 'pve1', shared: false, keyName: 'pve1', ips: [], ipShared: false, tried: ['pve1'] });
  assert.deepEqual(hostLookup({ typeKey: 'proxmox', host: 'pve1', collectedIp: '10.0.0.7', standaloneIp: '10.0.0.7' }).tried, ['pve1', '10.0.0.7'], 'the same address is not listed twice');
});

test('the Filled tab (discoveryController) looks a host up through describeHost: node part for the name, the address in ips, the full label for the stored node address', () => {
  assert.ok(CONTROLLER.includes('describeHost({ typeKey, host: v.host, standalone, discovered: nodeIps && nodeIps.get(nk), sharedNames: sh && sh.names, sharedIps: sh && sh.ips, ipNote: known ? nodeNotes.get(nk) : null, nodeKnown: canSet }, hostRecs)'), 'one pure function does the whole lookup, for the controller and the tests');
  assert.ok(CONTROLLER.includes('nodeIpKey(r.server_id, proxmoxHostLabel(r.remote, r.node))'), 'proxmox_nodes rows are keyed by the full label');
  assert.ok(!/hostKeys\(|hostLookup\(|hostNote\(|pickHostIp\(|skipAmbiguousNames/.test(CONTROLLER), 'no second copy of the lookup is left in the controller (finding 7): it is describeHost, in utils/hostRecords.js');
  const HOSTRECORDS = fs.readFileSync(path.join(__dirname, '../src/utils/hostRecords.js'), 'utf8');
  assert.ok(HOSTRECORDS.includes('hostLookup({ typeKey, host, collectedIp: d && d.ip, standaloneIp: standalone, sharedNames, sharedIps })'), 'the host is looked up through hostLookup');
  assert.ok(HOSTRECORDS.includes('name: L.keyName, standalone: !!standalone, serverHost: standalone, ips: L.ips'), 'the node part is the name (unless it is shared), the collected address is passed as ips');
  assert.ok(HOSTRECORDS.includes('pickHostIp({ host: L.name,'), 'the IPv4 test is on the node part');
  assert.ok(HOSTRECORDS.includes('tried: L.tried'), 'and so is the tried list');
  assert.ok(!/hostKeys\(\{ name: host[,\s]/.test(HOSTRECORDS), 'no lookup by the raw host string is left');
});

// ================================================================================================ a name that several hosts or records carry never picks a record
// The user's data: nodes called "pve" (the installer default) under several Datacenter Manager remotes and servers, and several Virtual Env. Records called "pve" too. Only the node's address can tell which is which.

test('makeHostFinder: three Virtual Env. records called pve with different IPs: the node\'s own address picks one, the name alone picks none', () => {
  for (const form of ['promoted columns', 'fields without a role']) {
    const mk = (ip, department) => (form === 'promoted columns' ? venv({ hostname: 'pve', ip_address: ip, department }) : venv({ data: { Name: 'pve', 'IP Address': ip, Department: department } }));
    const [a, b, c] = [mk('10.0.0.1', 'Infra'), mk('10.0.0.2', 'Dev'), mk('10.0.0.3', 'QA')];
    const finder = makeHostFinder([a, b, c]);
    // the node pve whose collected address is the second record's: that record
    const keys = hostKeys({ name: 'pve', ips: ['10.0.0.2'] });
    assert.equal(finder.find(keys, { skipAmbiguousNames: true }), b, form);
    assert.equal(dep(finder.find(keys, { skipAmbiguousNames: true })), 'Dev', form);
    // no address known: none (neither the first nor the last)
    assert.equal(finder.find(hostKeys({ name: 'pve' }), { skipAmbiguousNames: true }), null, form);
    assert.equal(finder.find(['pve', short('pve')], { skipAmbiguousNames: true }), null);
    // an address that no record carries: still none, whatever the name says
    assert.equal(finder.find(hostKeys({ name: 'pve', ips: ['10.0.0.99'] }), { skipAmbiguousNames: true }), null, form);
    // what it was: the name alone picked a record (the last one for a column, the first for a field without a role)
    assert.ok([a, c].includes(finder.find(['pve'])), 'without the option the name still picks one of them');
    assert.ok([a, c].includes(finder.find(['pve'], { skipAmbiguousNames: false })));
    assert.equal(finder.isAmbiguous('pve'), true);
    assert.equal(finder.isAmbiguous('PVE'), true, 'the key is compared in lower case');
  }
});

test('makeHostFinder: a unique node name and a unique record: matched by the name; the same record by its address too', () => {
  const r1 = venv({ hostname: 'pve1', ip_address: '10.0.0.1', department: 'Infra' }); const r2 = venv({ hostname: 'pve2', ip_address: '10.0.0.2' });
  const finder = makeHostFinder([r1, r2]);
  assert.equal(finder.find(hostKeys({ name: 'pve1' }), { skipAmbiguousNames: true }), r1);
  assert.equal(finder.find(hostKeys({ name: 'pve2', ips: ['10.0.0.9'] }), { skipAmbiguousNames: true }), r2, 'an address nobody has does not stop the name from finding its record');
  assert.equal(finder.find(hostKeys({ name: 'pve1.lab.local' }), { skipAmbiguousNames: true }), r1, 'by the short name');
  assert.equal(finder.find(hostKeys({ name: 'pve3', ips: ['10.0.0.2'] }), { skipAmbiguousNames: true }), r2, 'by the address');
  assert.equal(finder.isAmbiguous('pve1'), false);
  // one record that says its name in two fields, and under two names that share a short form, is still ONE record
  const one = venv({ hostname: 'web01.lab.local', vm_name: 'web01', data: { Name: 'web01', Host: 'WEB01', Alias: 'web01.lab.local' } });
  const f1 = makeHostFinder([one]);
  assert.equal(f1.find(['web01'], { skipAmbiguousNames: true }), one); assert.equal(f1.isAmbiguous('web01'), false); assert.equal(f1.isAmbiguous('web01.lab.local'), false);
});

test('makeHostFinder: a name carried as a short name, or as text, by another record is shared too; an IPv4 address is never a shared name', () => {
  const fq1 = venv({ hostname: 'pve.site1.lab' }); const fq2 = venv({ hostname: 'pve.site2.lab' });
  const f = makeHostFinder([fq1, fq2]);
  assert.equal(f.find(['pve'], { skipAmbiguousNames: true }), null, 'two hosts with the short name pve');
  assert.equal(f.find(['pve.site1.lab'], { skipAmbiguousNames: true }), fq1, 'but the full name is only one record\'s');
  const STRICT = { skipAmbiguousNames: true };
  const named = venv({ hostname: 'pve' }); const mentioned = venv({ data: { Cluster: 'pve' } });
  const f2 = makeHostFinder([named, mentioned]);
  assert.equal(f2.find(['pve'], STRICT), named, 'a record that only says pve in a field does not compete with the record called pve: the host and a VM record that says "Host = pve" are not two hosts');
  assert.equal(f2.isAmbiguous('pve'), false);
  assert.equal(f2.find(['pve']), named, 'and without the option it is the same record');
  const m1 = venv({ data: { Name: 'pve' } }); const m2 = venv({ data: { Host: 'pve' } });
  assert.equal(makeHostFinder([m1, m2]).find(['pve'], STRICT), null, 'two records that both only mention pve: neither is the host');
  assert.equal(makeHostFinder([m1, m2]).isAmbiguous('pve'), true);
  // an address that two Virtual Env. records mention (a host and a list of VMs on it, or a VIP) is carried by two records: it picks none, whichever of them was indexed first or last (finding 5)
  const host = venv({ hostname: 'pve5', data: { 'IP Address': '10.5.5.5' } }); const list = venv({ hostname: 'pve5-summary', data: { 'Host IP': '10.5.5.5' } });
  const f3 = makeHostFinder([host, list]);
  assert.equal(f3.find(['10.5.5.5'], STRICT), null, 'two records carry the address: neither is picked');
  assert.equal(makeHostFinder([list, host]).find(['10.5.5.5'], STRICT), null, 'in either order');
  assert.equal(f3.find(['10.5.5.5']), host, 'without the option the first one, as ever');
  assert.equal(f3.find(hostKeys({ name: 'pve5', ips: ['10.5.5.5'] }), STRICT), host, 'the name and the address both lead to the host: found by both');
  assert.equal(f3.isAmbiguous('10.5.5.5'), false, 'an address is not a name');
  // the ip_address of a record is stronger than a mention of it in some field of another record; two records with the same ip_address are two
  const x = venv({ ip_address: '10.6.6.6', data: { IP: '10.6.6.6' } }); const y = venv({ data: { Note: '10.6.6.6' } });
  assert.equal(makeHostFinder([x, y]).find(['10.6.6.6'], STRICT), x);
  assert.equal(makeHostFinder([y, x]).find(['10.6.6.6'], STRICT), x);
  assert.equal(makeHostFinder([venv({ ip_address: '10.6.6.7' }), venv({ ip_address: '10.6.6.7' })]).find(['10.6.6.7'], STRICT), null, 'a host and a VIP record with the same ip_address');
  assert.equal(makeHostFinder([venv({ ip_address: '10.6.6.7' }), elsewhere({ ip_address: '10.6.6.7', department: 'Servers' })]).find(['10.6.6.7'], STRICT).department, null, 'one on each page: the same host, the Virtual Env. one as always');
  // the host's default name is not a name; nothing in the finder changes that
  const lh1 = venv({ hostname: 'localhost.localdomain', ip_address: '10.7.7.7' });
  assert.equal(makeHostFinder([lh1]).find(['localhost.localdomain']), null);
});

test('makeHostFinder: a name that is ambiguous on Virtual Env. Records is not taken from another page either; the Virtual Env. record still wins when it is the only one', () => {
  const v1 = venv({ hostname: 'pve' }); const v2 = venv({ hostname: 'pve' }); const o1 = elsewhere({ hostname: 'pve', department: 'Servers page' });
  assert.equal(makeHostFinder([v1, v2, o1]).find(['pve'], { skipAmbiguousNames: true }), null);
  assert.equal(makeHostFinder([v1, o1]).find(['pve'], { skipAmbiguousNames: true }), v1, 'one on each page: the same host, the Virtual Env. one wins as always');
  const o2 = elsewhere({ hostname: 'pve' });
  assert.equal(makeHostFinder([v1, o1, o2]).find(['pve'], { skipAmbiguousNames: true }), v1, 'the other page is ambiguous, the Virtual Env. Records page is not');
  assert.equal(makeHostFinder([o1, o2]).find(['pve'], { skipAmbiguousNames: true }), null, 'two on the other page');
  assert.equal(makeHostFinder([o1]).find(['pve'], { skipAmbiguousNames: true }), o1);
  assert.equal(makeHostFinder([o1, o2]).isAmbiguous('pve'), true);
  // the address of a record on another page still finds it
  const oa = elsewhere({ hostname: 'pve', ip_address: '10.8.8.1' }); const ob = elsewhere({ hostname: 'pve', ip_address: '10.8.8.2' });
  assert.equal(makeHostFinder([oa, ob]).find(['10.8.8.2', 'pve'], { skipAmbiguousNames: true }), ob);
});

// The finder as it was before makeHostFinder (loadHostRecords at 3f5d5d1): without the option nothing may change for VMware Filled, ESXi Utilization and Hyper-V.
function oldFinder(recs) {
  const isV = (r) => /virtual[\s_-]*env/i.test(`${r.title} ${r.slug}`); const text = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '');
  const isDefaultName = (n) => /^localhost(\.|$)/i.test(String(n || '').trim());
  const index = () => ({ name: new Map(), short: new Map(), ip: new Map(), any: new Map() });
  const V = index(); const O = index();
  for (const r of recs) {
    const I = isV(r) ? V : O;
    for (const n of [r.hostname, r.vm_name]) if (n && !isDefaultName(n)) { I.name.set(String(n).toLowerCase(), r); I.short.set(short(n), r); }
    if (r.ip_address) I.ip.set(r.ip_address, r);
    if (I === V) for (const val of Object.values(r.data || {})) { const t = text(val); if (t && t.length <= 255 && !isDefaultName(t)) { if (!I.any.has(t)) I.any.set(t, r); const sn = short(t); if (!I.any.has(sn)) I.any.set(sn, r); } }
  }
  return (keys) => { const look = (I) => { for (const k of keys) { const r = I.name.get(k) || I.short.get(k) || I.ip.get(k) || I.any.get(k); if (r) return r; } return null; }; return look(V) || look(O); };
}

test('makeHostFinder: without skipAmbiguousNames it answers exactly as the finder of loadHostRecords did (a grid of random record sets)', () => {
  let seed = 12345; const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const words = ['pve', 'pve1', 'PVE1.lab.local', 'esx1', 'esx1.corp.local', 'localhost.localdomain', 'web 01', 'Web01', '10.0.0.1', '10.0.0.2', 'infra', ''];
  const ips = [null, null, '10.0.0.1', '10.0.0.2', '10.0.0.3'];
  const pick = (a) => a[rnd(a.length)];
  const keyPool = [...new Set(words.flatMap((w) => [w.toLowerCase(), short(w)]).concat(ips.filter(Boolean), ['nobody']))].filter(Boolean);
  let compared = 0;
  for (let round = 0; round < 60; round++) {
    const recs = Array.from({ length: 1 + rnd(7) }, () => (rnd(2) ? venv : elsewhere)({ hostname: pick(words) || null, vm_name: pick(words) || null, ip_address: pick(ips), data: { a: pick(words), b: pick(words) } }));
    const before = oldFinder(recs); const now = makeHostFinder(recs);
    for (let q = 0; q < 25; q++) {
      const keys = Array.from({ length: 1 + rnd(3) }, () => pick(keyPool));
      const want = before(keys);
      assert.equal(now.find(keys), want, JSON.stringify(keys)); assert.equal(now.find(keys, {}), want); assert.equal(now.find(keys, { skipAmbiguousNames: false }), want); assert.equal(now.find(keys, undefined), want); compared++;
      // with the option: a hit is either the same record or a skip, never a different record
      const skipped = now.find(keys, { skipAmbiguousNames: true });
      if (skipped) assert.ok(recs.includes(skipped));
    }
  }
  assert.ok(compared >= 1500);
  assert.deepEqual(makeHostFinder([]).find(['x'], { skipAmbiguousNames: true }), null); assert.equal(makeHostFinder(null).find([]), null); assert.equal(makeHostFinder([]).isAmbiguous(''), false);
});

test('sharedNodeNames: a lower-case node name carried by more than one host (server, remote); the same host seen twice is one', () => {
  const R = (server_id, remote, node) => ({ server_id, remote, node });
  // two nodes called pve under two remotes of one Datacenter Manager; pve1 under one remote only
  assert.deepEqual([...sharedNodeNames([R(1, '75110', 'pve'), R(1, '75111', 'pve'), R(1, '75110', 'pve1')])], ['pve']);
  // the node of proxmox_nodes and the host of its VMs are the same host (the query has them both)
  assert.deepEqual([...sharedNodeNames([R(1, '75110', 'pve'), R(1, '75110', 'pve'), R(1, '75110', 'PVE')])], [], 'one host, however often and in whichever letter case it is listed');
  // two servers, each with a node called pve ('' remote: a plain Proxmox VE server)
  assert.deepEqual([...sharedNodeNames([R(1, '', 'pve'), R(2, '', 'PVE')])], ['pve'], 'lower case');
  assert.deepEqual([...sharedNodeNames([R(1, '', 'pve'), R(1, '', 'pve2'), R(2, '', 'pve3')])], []);
  // the remote '' and a missing remote are the same
  assert.deepEqual([...sharedNodeNames([R(1, null, 'pve'), R(1, '', 'pve'), R(1, undefined, 'pve')])], []);
  assert.deepEqual([...sharedNodeNames([R(1, '', 'pve'), R(1, 'dc', 'pve')])], ['pve'], 'a plain node and a remote of the same name are two hosts');
  // addresses are not names, nothing and nothing at all
  assert.deepEqual([...sharedNodeNames([R(1, 'a', '10.0.0.1'), R(2, 'b', '10.0.0.1')])], []);
  assert.deepEqual([...sharedNodeNames([R(1, 'a', null), R(2, 'b', null), R(1, 'a', ''), R(2, 'b', ''), null, undefined])], []);
  for (const odd of [null, undefined, [], {}, 'x', 5]) assert.deepEqual([...sharedNodeNames(odd)], []);
  assert.ok(sharedNodeNames([R(1, 'a', 'pve'), R(2, 'b', 'pve')]) instanceof Set);
  // many hosts
  const many = []; for (let i = 0; i < 200; i++) many.push(R(1, 'r' + i, 'pve'), R(1, 'r' + i, 'unique' + i));
  assert.deepEqual([...sharedNodeNames(many)], ['pve']);
});

test('hostLookup: a shared Proxmox node name is not looked up by; the address and the tried list stay', () => {
  const sharedNames = sharedNodeNames([{ server_id: 1, remote: '75110', node: 'pve' }, { server_id: 1, remote: '75111', node: 'pve' }]);
  const L = hostLookup({ typeKey: 'proxmox', host: '75110 / pve', collectedIp: '10.0.0.2', sharedNames });
  assert.deepEqual(L, { name: 'pve', shared: true, keyName: '', ips: ['10.0.0.2'], ipShared: false, tried: ['pve', '10.0.0.2'] });
  assert.deepEqual(hostKeys({ name: L.keyName, ips: L.ips }), ['10.0.0.2'], 'only the node\'s address is a key');
  assert.deepEqual(hostKeys({ name: L.keyName, ips: [] }), [], 'no address known: no key at all');
  // a single-host server: its own address is still a key
  assert.deepEqual(hostKeys({ name: L.keyName, standalone: true, serverHost: '10.60.0.5:8006', ips: L.ips }), ['10.60.0.5', '10.0.0.2']);
  // a node whose name nobody else has
  assert.equal(hostLookup({ typeKey: 'proxmox', host: '75110 / pve7', sharedNames }).shared, false);
  assert.equal(hostLookup({ typeKey: 'proxmox', host: 'dc / PVE', sharedNames }).shared, true, 'compared in lower case');
  // never outside Proxmox, never without the set, never for "remote / "
  assert.equal(hostLookup({ typeKey: 'vmware', host: 'pve', sharedNames }).shared, false);
  assert.equal(hostLookup({ typeKey: 'hyperv', host: 'pve', sharedNames }).shared, false);
  assert.equal(hostLookup({ typeKey: 'proxmox', host: 'pve' }).shared, false);
  assert.equal(hostLookup({ typeKey: 'proxmox', host: 'pve', sharedNames: ['pve'] }).shared, false, 'a Set is required');
  assert.equal(hostLookup({ typeKey: 'proxmox', host: 'dc / ', sharedNames }).shared, false);
});

test('hostNote: one sentence, the address when it is known, that it could not be read when it is not', () => {
  assert.equal(hostNote({ name: 'pve', ip: null }), 'The node name "pve" is used by more than one host or record, so only the node\'s IP address can identify its record, and that address could not be read. Run discovery to read it.');
  assert.equal(hostNote({ name: 'pve', ip: '10.0.0.2' }), 'The node name "pve" is used by more than one host or record, so only the node\'s IP address can identify its record, and no record carries 10.0.0.2.');
  assert.equal(hostNote({ name: 'x'.repeat(300) }).indexOf('x'.repeat(101)), -1, 'a name is cut');
  assert.doesNotThrow(() => hostNote()); assert.equal(typeof hostNote({}), 'string');
});

test('the Filled tab with the user\'s data: nodes called pve under several remotes and servers, three Virtual Env. records called pve', () => {
  const a = venv({ hostname: 'pve', ip_address: '10.0.0.1', department: 'Infra', location: 'DC1', asset_owner: 'ann' });
  const b = venv({ hostname: 'pve', ip_address: '10.0.0.2', department: 'Dev', location: 'DC2', asset_owner: 'bob' });
  const c = venv({ hostname: 'pve', ip_address: '10.0.0.3', department: 'QA', location: 'DC3', asset_owner: 'cy' });
  const finder = makeHostFinder([a, b, c]);
  const sharedNames = sharedNodeNames([{ server_id: 1, remote: '75110', node: 'pve' }, { server_id: 1, remote: '75111', node: 'pve' }, { server_id: 2, remote: '', node: 'pve' }, { server_id: 1, remote: '75110', node: 'pve9' }]);
  const nodeIps = nodeIpMap([1, '75110 / pve', '10.0.0.2', 'node network'], [1, '75111 / pve', '10.0.0.77', 'cluster status']);
  // 75110 / pve was read as 10.0.0.2: record b, with its department, location, owner and IP
  const r1 = hostInfoOf({ host: '75110 / pve', finder, nodeIps, sharedNames });
  assert.deepEqual([r1.department, r1.location, r1.owner], ['Dev', 'DC2', 'bob']); assert.deepEqual([r1.ip, r1.ip_from], ['10.0.0.2', 'inventory record']); assert.equal(r1.note, null); assert.deepEqual(r1.tried, ['pve', '10.0.0.2']);
  // 75111 / pve was read as an address no record has: nothing is picked, and the note says what happened; the collected address is still shown
  const r2 = hostInfoOf({ host: '75111 / pve', finder, nodeIps, sharedNames });
  assert.equal(r2.record_page, undefined); assert.deepEqual([r2.ip, r2.ip_from, r2.ip_via], ['10.0.0.77', 'discovered', 'cluster status']);
  assert.match(r2.note, /"pve" is used by more than one host or record/); assert.match(r2.note, /no record carries 10\.0\.0\.77/);
  // a server whose address could not be read: none at all, and the note says the address could not be read
  const r3 = hostInfoOf({ host: '75112 / pve', finder, nodeIps, sharedNames: sharedNodeNames([{ server_id: 1, remote: '75112', node: 'pve' }, { server_id: 2, remote: '', node: 'pve' }]) });
  assert.equal(r3.record_page, undefined); assert.equal(r3.ip, null); assert.match(r3.note, /could not be read/);
  // a node name that only one host has, but that three records carry: not shared by hosts, shared by records: the same
  const r4 = hostInfoOf({ host: '75110 / pve', finder, sharedNames: new Set() });
  assert.equal(r4.record_page, undefined); assert.match(r4.note, /used by more than one host or record/);
  // a node nobody else has, and a record nobody else has: found by the name, no note
  const solo = venv({ hostname: 'pve9', ip_address: '10.9.9.9', department: 'Solo' });
  const r5 = hostInfoOf({ host: '75110 / pve9', finder: makeHostFinder([a, b, c, solo]), sharedNames });
  assert.equal(r5.department, 'Solo'); assert.equal(r5.note, null);
  // no record at all and a name nobody shares: no note (the existing "not found" notice says it)
  const r6 = hostInfoOf({ host: '75110 / pveX', finder, sharedNames });
  assert.equal(r6.record_page, undefined); assert.equal(r6.note, null);
  // VMware and Hyper-V: the same records, looked up by the host as it is, with no skipping and no note
  const esx = venv({ hostname: 'esx1', department: 'Infra' });
  for (const typeKey of ['vmware', 'hyperv']) {
    const r = hostInfoOf({ typeKey, host: 'pve', finder: makeHostFinder([a, b, c]), sharedNames });
    assert.ok(['Infra', 'QA'].includes(r.department), typeKey + ': the old behaviour, one of them'); assert.equal(r.note, null);
    assert.equal(hostInfoOf({ typeKey, host: 'esx1', finder: makeHostFinder([esx]) }).department, 'Infra');
  }
});

test('the Filled tab (discoveryController) loads the shared hosts once, from the servers that are on and the VMs that are seen, and returns host_note', () => {
  assert.ok(/const shared = typeKey === 'proxmox' \? sharedHosts\(\(await db\.query\(SHARED_HOSTS_SQL\)\)\.rows\) : null;/.test(CONTROLLER), 'only for Proxmox, built by the pure helper, one query');
  assert.ok(CONTROLLER.includes('const sh = shared && (s && s.enabled && !v.is_missing ? shared.live : shared.all);'), 'a VM that is there is judged by the hosts that are there; one that is gone or on a switched-off server by all of them');
  assert.ok(CONTROLLER.includes('SELECT id, host, enabled'), 'the server\'s enabled flag is read');
  assert.ok(SHARED_HOSTS_SQL.includes('FROM proxmox_nodes n JOIN proxmox_servers s ON s.id = n.server_id') && SHARED_HOSTS_SQL.includes('s.enabled AS live'), 'the nodes, live when their server is on');
  assert.ok(SHARED_HOSTS_SQL.includes('FROM proxmox_vms v JOIN proxmox_servers s ON s.id = v.server_id WHERE NOT v.is_template') && SHARED_HOSTS_SQL.includes("v.last_seen >= COALESCE(s.last_discovery_at, now()) - interval '1 minute'"), 'the hosts of the VMs that are not templates, live when seen in the last run (the test of the Missing filter)');
  assert.ok(/MISSING = "\(v\.last_seen < COALESCE\(s\.last_discovery_at, now\(\)\) - interval '1 minute'\)"/.test(CONTROLLER), 'the Missing filter is the opposite of that test');
  assert.ok(CONTROLLER.includes('host_note: hi.note') && CONTROLLER.includes('host_note: v.host_note'), 'host_note is on the rows and in the inventory defaults');
  const esxiUtil = fs.readFileSync(path.join(__dirname, '../src/controllers/esxiUtilizationController.js'), 'utf8');
  assert.ok(!/skipAmbiguousNames|describeHost/.test(esxiUtil), 'ESXi Utilization is unchanged');
  const HOSTRECORDS = fs.readFileSync(path.join(__dirname, '../src/utils/hostRecords.js'), 'utf8');
  assert.ok(HOSTRECORDS.includes("proxmox ? hostRecs.find(keys, { skipAmbiguousNames: true }) : hostRecs.find(keys)"), 'the option is only passed for Proxmox; VMware and Hyper-V call find(keys) as before');
  assert.equal(HOSTRECORDS.split('skipAmbiguousNames: true').length - 1, 1, 'one place');
  const { loadHostRecords } = require('../src/utils/hostRecords'); assert.equal(typeof loadHostRecords, 'function');
});

// ================================================================================================ the fixes of the independent review of the Datacenter Manager node addresses
const { failedRemoteIds, addressWarning } = P;
const SERVICE = fs.readFileSync(path.join(__dirname, '../src/services/proxmoxService.js'), 'utf8');
const roleless = (data, o = {}) => venv({ data, config: { fields: Object.keys(data).map((k) => ({ key: k, label: k })) }, ...o });   // a page without field roles: only the labels say what a field is

// ---- finding 1: a remote that could not be read keeps the nodes (and addresses) it had
test('failedRemoteIds: the remotes a Datacenter Manager listed with an error, once each, as proxmox_nodes stores them (finding 1)', () => {
  assert.deepEqual(failedRemoteIds([{ remote: 'a', error: 'refused' }, { remote: 'b', resources: [] }, { remote: 'a', error: 'again' }, { remote: 'c', error: 'x' }, null, {}, { remote: '', error: 'e' }, { remote: 'd', error: '' }]), ['a', 'c']);
  assert.deepEqual(failedRemoteIds(null), []); assert.deepEqual(failedRemoteIds(undefined), []); assert.deepEqual(failedRemoteIds('x'), []);
  assert.equal(failedRemoteIds([{ remote: 'r'.repeat(200), error: 'x' }])[0], 'r'.repeat(128), 'cut as nodeRow cuts the remote of the row');
  assert.equal(nodeRow('r'.repeat(200), { node: 'n' }).remote, failedRemoteIds([{ remote: 'r'.repeat(200), error: 'x' }])[0], 'the id that is kept is the id that was stored');
});

test('discover keeps the stored nodes of a remote that could not be read, and replaces every other remote and server as before (finding 1)', () => {
  assert.ok(SERVICE.includes('vms.failedRemotes = failedRemoteIds(remotes)'), 'the Datacenter Manager inventory names the remotes it could not read');
  assert.ok(SERVICE.includes("DELETE FROM proxmox_nodes WHERE server_id = $1 AND NOT (remote = ANY($2::text[]))', [serverId, keep]"), 'only the rows of the other remotes are replaced; a plain Proxmox VE server (no failed remote) still replaces them all');
  assert.ok(!SERVICE.includes("'DELETE FROM proxmox_nodes WHERE server_id = $1', [serverId]"), 'the unconditional delete is gone');
  assert.ok(SERVICE.includes('SET ip_address = NULL, ip_from = NULL, ip_at = NULL WHERE server_id = $1 AND remote = ANY($2::text[])') && SERVICE.includes('ip_at < $3'), 'an address of a kept row still lets go after IP_KEEP_MS');
  assert.ok(SERVICE.includes('ON CONFLICT (server_id, remote, node) DO NOTHING'), 'a node read again next to a kept row is not written twice');
  // the rows of a kept remote never come back in the answer, so keepKnownIps never sees them: the nodes of the other remotes are untouched by it
  const read = [nodeRow('ok', { node: 'a', status: 'online' }, null, [])];
  assert.deepEqual(keepKnownIps(read, [stored1({ remote: 'lab', node: 'pve1' }), stored1({ remote: 'ok', node: 'a', ip_address: '10.5.0.1' })], NOW).map(tag), [['ok', 'a', '10.5.0.1', 'node network']]);
});

// ---- finding 2: a login that may not read the address routes is told, once
const denied = (re, status = 403) => async (server, p) => { if (re.test(p)) throw new Error(`Proxmox rejected the API token (HTTP ${status}) token-secret-xyz`); return null; };
const LAB = [{ remote: 'lab', resources: [pnode('lab', 'a'), pnode('lab', 'b'), pnode('lab', 'c')] }, { remote: 'lab2', resources: [pnode('lab2', 'd')] }];

test('pdmNodes: a login that may not read the address routes adds ONE line to the warnings, counted per route (not per node), and the nodes are still returned (finding 2)', async () => {
  const warns = [];
  const rows = await pdmNodes({}, LAB, denied(/network$|cluster-status$|remotes\/remote$/), warns);
  assert.equal(rows.length, 4, 'the nodes are all there');
  assert.deepEqual(warns, ['node addresses: network not readable for 4 of 4 nodes (HTTP 403); cluster-status not readable for 2 of 2 remotes (HTTP 403); remote list not readable for 1 of 1 read (HTTP 403)']);
  assert.ok(!/secret|token/i.test(warns[0]), 'only the HTTP status is named, never the text of an error');
  // only the cluster-status is denied: the line says so and nothing else
  const w2 = [];   // the network routes and the remote list answer (without an address for c and d), only the cluster-status is denied
  await pdmNodes({}, LAB, async (server, p) => {
    if (/nodes\/(a|b)\/network$/.test(p)) return mgmt(p.includes('/a/') ? '10.0.0.1' : '10.0.0.2'); if (/network$/.test(p) || /remotes\/remote$/.test(p)) return [];
    if (/cluster-status$/.test(p)) throw new Error('Proxmox rejected the API token (HTTP 403)'); return null;
  }, w2);
  assert.deepEqual(w2, ['node addresses: cluster-status not readable for 2 of 2 remotes (HTTP 403)']);
  // some nodes readable, some not: how many of how many
  const w3 = [];
  await pdmNodes({}, LAB, async (server, p) => {
    if (/nodes\/a\/network$/.test(p)) return mgmt('10.0.0.1'); if (/nodes\/b\/network$/.test(p)) return mgmt('10.0.0.2');
    if (/nodes\/c\/network$/.test(p)) throw new Error('HTTP 500'); return null;
  }, w3);
  assert.match(w3[0], /^node addresses: network not readable for 2 of 4 nodes \(HTTP 500, no usable answer\)/);
  // the HTTP status of a soft read that answered nothing (a route that is not there) comes through the probe
  const w4 = []; await pdmNodes({}, LAB, async (server, p, soft, probe) => { if (/network$/.test(p)) { probe.status = 404; return null; } return null; }, w4);
  assert.match(w4[0], /network not readable for 4 of 4 nodes \(HTTP 404\)/);
  // a status that is not a number never reaches the line
  const w5 = []; await pdmNodes({}, LAB, async (server, p, soft, probe) => { if (probe) probe.status = '<script>'; return null; }, w5);
  assert.ok(!/script/.test(w5.join()), w5.join());
});

test('pdmNodes: no warning when every address read answered, none for a node that is down, none without an array; a warnings array that throws never loses the nodes (finding 2)', async () => {
  const w = [];
  const rows = await pdmNodes({}, [{ remote: 'full', resources: [pnode('full', 'f1'), pnode('full', 'f2', 'offline')] }], fakePdm({ '/pve/remotes/full/nodes/f1/network': mgmt('10.1.0.1'), '/remotes/remote': [], '/pve/remotes/full/cluster-status': cs(['f2', '10.1.0.2', false]) }), w);
  assert.deepEqual(w, []); assert.deepEqual(rows.map(tag), [['full', 'f1', '10.1.0.1', 'node network'], ['full', 'f2', '10.1.0.2', 'cluster status']]);
  assert.equal((await pdmNodes({}, LAB, denied(/./))).length, 4, 'no array: nothing to add the line to');
  assert.equal((await pdmNodes({}, LAB, denied(/./), Object.freeze([]))).length, 4, 'a frozen array: the push fails, the nodes are returned');
  assert.equal((await pdmNodes({}, LAB, denied(/./), 'text')).length, 4);
  // fetchPdmInventory hands the same array to pdmNodes, so the line ends up with the others in the server's last_error ("Read, but not everything: ...", which the Topology tab does not show as an error)
  assert.ok(SERVICE.includes('vms.nodes = await pdmNodes(server, remotes, pve, warnings, notes).catch(() => null)'));
  assert.ok(/const PARTIAL = \/\^Read, but not everything\//.test(fs.readFileSync(path.join(__dirname, '../src/services/topologyService.js'), 'utf8')));
});

test('addressWarning: null when every read answered, one sentence otherwise; unit and plural follow the counts', () => {
  assert.equal(addressWarning(null), null); assert.equal(addressWarning({}), null); assert.equal(addressWarning(undefined), null);
  assert.equal(addressWarning({ network: { asked: 3, failed: 0, why: new Set() }, cluster: { asked: 1, failed: 0, why: new Set() } }), null);
  assert.equal(addressWarning({ network: { asked: 1, failed: 1, why: new Set(['HTTP 403']) } }), 'node addresses: network not readable for 1 of 1 node (HTTP 403)');
  assert.equal(addressWarning({ network: { asked: 5, failed: 2, why: new Set(['no usable answer', 'HTTP 403']) }, cluster: { asked: 1, failed: 1, why: new Set(['HTTP 404']) } }), 'node addresses: network not readable for 2 of 5 nodes (HTTP 403, no usable answer); cluster-status not readable for 1 of 1 remote (HTTP 404)');
});

// ---- findings 3, 4, 5: how the node's name and address find its record
const STRICT = { skipAmbiguousNames: true };

test('finding 3: a unique node name finds its own record; an unrelated record that merely holds the node address in some field does not take its place', () => {
  // S2: a Virtual Env. page without field roles. pve2 has a field "Corosync peer IP = 10.0.0.5"; pve1 is the host (IP 10.0.0.5)
  const pve2 = roleless({ Name: 'pve2', 'Corosync peer IP': '10.0.0.5', Department: 'Dev', Location: 'DC2', 'Assigned User': 'bob' });
  const pve1 = roleless({ Name: 'pve1', 'IP Address': '10.0.0.5', Department: 'Infra', Location: 'DC1', 'Assigned User': 'ann' });
  const nodeIps = nodeIpMap([1, 'dc1 / pve1', '10.0.0.5', 'node network']);
  const r = hostInfoOf({ host: 'dc1 / pve1', records: [pve2, pve1], nodeIps });
  assert.deepEqual([r.department, r.location, r.owner], ['Infra', 'DC1', 'ann'], 'the host\'s own record, found by its name AND its address');
  assert.equal(makeHostFinder([pve2, pve1]).find(hostKeys({ name: 'pve1', ips: ['10.0.0.5'] })), pve2, 'what it was: the address was tried first and the first record that mentions it won');
  // the same without the host's own address in its record: the name decides, the address of somebody else's field does not
  const pve1b = roleless({ Name: 'pve1', 'IP Address': '10.0.0.1', Department: 'Infra', Location: 'DC1', 'Assigned User': 'ann' });
  assert.equal(hostInfoOf({ host: 'dc1 / pve1', records: [pve2, pve1b], nodeIps }).department, 'Infra');
  // S1: the host is on Servers; a VM record web01 on Virtual Env. says "Host IP Address = 10.0.0.5" (what Add to inventory writes)
  const host = elsewhere({ hostname: 'pve1', ip_address: '10.0.0.5', department: 'Infra', location: 'DC1', asset_owner: 'ann' });
  const web01 = roleless({ Name: 'web01', 'Host IP Address': '10.0.0.5', Department: 'Sales', Location: 'DC9', 'Assigned User': 'zed' }, { ip_address: '10.0.0.77' });
  const s1 = hostInfoOf({ host: 'dc1 / pve1', records: [web01, host], nodeIps });
  assert.deepEqual([s1.department, s1.location, s1.owner, s1.record_page], ['Infra', 'DC1', 'ann', 'servers'], 'found by both: the Servers record');
  assert.deepEqual(pickPart(s1), { ip: '10.0.0.5', from: 'inventory record', via: null }, 'and the Host IP is the host\'s, not the VM record\'s 10.0.0.77');
  assert.equal(makeHostFinder([web01, host]).find(hostKeys({ name: 'pve1', ips: ['10.0.0.5'] })), web01, 'what it was');
  // a unique name beats an address that some other record has as its ip_address
  const mine = hostRec({ hostname: 'pve1', ip_address: '10.0.0.9', department: 'Mine' }); const other = venv({ hostname: 'pve1-vip', ip_address: '10.0.0.5', department: 'Other' });
  assert.equal(hostInfoOf({ host: 'dc1 / pve1', records: [mine, other], nodeIps }).department, 'Mine');
  assert.equal(makeHostFinder([mine, other]).find(hostKeys({ name: 'pve1', ips: ['10.0.0.5'] })), other, 'what it was');
  // a node whose record is known only by its address (renamed in Proxmox) is still found by it
  assert.equal(hostInfoOf({ host: 'dc1 / renamed', records: [mine, other], nodeIps: nodeIpMap([1, 'dc1 / renamed', '10.0.0.5', 'node network']) }).department, 'Other');
  // the same host on two pages (Virtual Env. and Servers), both with its name and address: the Virtual Env. one, as always
  const v = venv({ hostname: 'pve1', ip_address: '10.0.0.5', department: 'V' }); const o = elsewhere({ hostname: 'pve1', ip_address: '10.0.0.5', department: 'O' });
  assert.equal(hostInfoOf({ host: 'dc1 / pve1', records: [o, v], nodeIps }).department, 'V');
  // two records on one page with the name AND the address: ambiguous, none
  assert.equal(hostInfoOf({ host: 'dc1 / pve1', records: [venv({ hostname: 'pve1', ip_address: '10.0.0.5' }), venv({ hostname: 'pve1', ip_address: '10.0.0.5' })], nodeIps }).record_page, undefined);
});

test('finding 4: the host\'s record and a VM record that says "Host = pve1" are not two hosts called pve1; with the node address the host\'s record on another page wins over a mention', () => {
  // the regression of skipAmbiguousNames: both on Virtual Env., no address known: the host's own record (it is the one that is called pve1), as before the rule
  const hostV = venv({ hostname: 'pve1', ip_address: '10.0.0.5', department: 'Infra' });
  const vmV = venv({ vm_name: 'web01', data: { Host: 'pve1' }, department: 'Sales' });
  assert.equal(hostInfoOf({ host: 'pve1', records: [hostV, vmV] }).department, 'Infra');
  assert.equal(hostInfoOf({ host: 'pve1', records: [vmV, hostV] }).department, 'Infra', 'whichever is first');
  assert.equal(hostInfoOf({ host: 'pve1', records: [hostV, vmV] }).note, null);
  // without an address a single Virtual Env. record that mentions the name in some field still wins over a record on another page (unchanged from before this change: any text of a record on that page may be the host's name)
  const hostO = elsewhere({ hostname: 'pve1', ip_address: '10.0.0.5', department: 'Infra' }); const mention = roleless({ Name: 'web01', Host: 'pve1', Department: 'Sales' });
  assert.equal(hostInfoOf({ host: 'pve1', records: [hostO, mention] }).department, 'Sales');
  assert.equal(makeHostFinder([hostO, mention]).find(['pve1']), mention, 'the same answer without the option');
  // ... but once the node's address is known, the record that has the name AND the address is the host's
  assert.equal(hostInfoOf({ host: 'dc1 / pve1', records: [hostO, mention], nodeIps: nodeIpMap([1, 'dc1 / pve1', '10.0.0.5', 'node network']) }).department, 'Infra');
});

test('finding 5: two hosts with the same collected address do not both get the record that carries it; two records with the same address pick none', () => {
  const rows = [{ server_id: 1, remote: 'siteA', node: 'pve', ip_address: '10.0.0.5' }, { server_id: 1, remote: 'siteB', node: 'pve', ip_address: '10.0.0.5' }];
  const sharedNames = sharedNodeNames(rows); const sharedIps = sharedNodeIps(rows);
  assert.deepEqual([...sharedNames], ['pve']); assert.deepEqual([...sharedIps], ['10.0.0.5']);
  const siteA = venv({ hostname: 'pve', ip_address: '10.0.0.5', department: 'SiteA' });
  const nodeIps = nodeIpMap([1, 'siteA / pve', '10.0.0.5', 'node network'], [1, 'siteB / pve', '10.0.0.5', 'node network']);
  for (const host of ['siteA / pve', 'siteB / pve']) {
    const r = hostInfoOf({ host, records: [siteA], nodeIps, sharedNames, sharedIps });
    assert.equal(r.record_page, undefined, host + ': neither name nor address says which site it is');
    assert.deepEqual(pickPart(r), { ip: '10.0.0.5', from: 'discovered', via: 'node network' }, 'the address that was read is still shown');
    assert.match(r.note, /"pve" is used by more than one host or record/); assert.match(r.note, /10\.0\.0\.5 is also the address of another host/);
    assert.deepEqual(r.tried, ['pve', '10.0.0.5']);
  }
  assert.equal(hostInfoOf({ host: 'siteB / pve', records: [siteA], nodeIps, sharedNames }).department, 'SiteA', 'what it was: siteB got siteA\'s record (the address alone found it)');
  // different names, the same address: each is found by its own name (the address no longer comes first)
  const rows2 = [{ server_id: 1, remote: 'r1', node: 'alpha', ip_address: '10.0.0.5' }, { server_id: 1, remote: 'r2', node: 'beta', ip_address: '10.0.0.5' }];
  const ips2 = sharedNodeIps(rows2); const names2 = sharedNodeNames(rows2);
  const alpha = venv({ hostname: 'alpha', ip_address: '10.0.0.5', department: 'A' }); const beta = venv({ hostname: 'beta', ip_address: '10.0.0.6', department: 'B' });
  const nodeIps2 = nodeIpMap([1, 'r1 / alpha', '10.0.0.5', 'node network'], [1, 'r2 / beta', '10.0.0.5', 'node network']);
  assert.equal(hostInfoOf({ host: 'r1 / alpha', records: [alpha, beta], nodeIps: nodeIps2, sharedNames: names2, sharedIps: ips2 }).department, 'A');
  assert.equal(hostInfoOf({ host: 'r2 / beta', records: [alpha, beta], nodeIps: nodeIps2, sharedNames: names2, sharedIps: ips2 }).department, 'B');
  assert.equal(hostInfoOf({ host: 'r2 / beta', records: [alpha, beta], nodeIps: nodeIps2, sharedNames: names2, sharedIps: ips2 }).note, null);
  // a host and its VIP carry the same ip_address: the node called like the host is found by name and address; a node with another name and that address only is ambiguous: none
  const hostR = venv({ hostname: 'pve1', ip_address: '10.0.0.5', department: 'Infra' }); const vip = venv({ hostname: 'pve-vip', ip_address: '10.0.0.5', department: 'Net' });
  assert.equal(hostInfoOf({ host: 'dc1 / pve1', records: [hostR, vip], nodeIps: nodeIpMap([1, 'dc1 / pve1', '10.0.0.5', 'node network']) }).department, 'Infra');
  assert.equal(hostInfoOf({ host: 'dc1 / pveX', records: [hostR, vip], nodeIps: nodeIpMap([1, 'dc1 / pveX', '10.0.0.5', 'node network']) }).record_page, undefined);
  assert.equal(makeHostFinder([hostR, vip]).find(['10.0.0.5']), vip, 'what it was: the one indexed last');
  // sharedNodeIps: a host listed twice is one, hosts without an address are skipped, odd input is nothing
  assert.deepEqual([...sharedNodeIps([{ server_id: 1, remote: 'a', node: 'x', ip_address: '10.1.1.1' }, { server_id: 1, remote: 'a', node: 'X', ip_address: '10.1.1.1' }, { server_id: 1, remote: 'a', node: 'y', ip_address: null }, { server_id: 2, remote: 'a', node: 'y', ip_address: null }])], []);
  assert.deepEqual([...sharedNodeIps([{ server_id: 1, remote: '', node: 'x', ip_address: '10.1.1.1' }, { server_id: 2, remote: '', node: 'x', ip_address: '10.1.1.1' }, { server_id: 3, remote: '', node: 'z', ip_address: '10.1.1.2' }])], ['10.1.1.1']);
  for (const odd of [null, undefined, [], {}, 'x', 5, [null, undefined, {}]]) assert.deepEqual([...sharedNodeIps(odd)], []);
});

test('hostLookup / hostNote: a shared collected address is not a key; the note says so (finding 5)', () => {
  const L = hostLookup({ typeKey: 'proxmox', host: 'siteB / pve', collectedIp: '10.0.0.5', sharedNames: new Set(['pve']), sharedIps: new Set(['10.0.0.5']) });
  assert.deepEqual(L, { name: 'pve', shared: true, keyName: '', ips: [], ipShared: true, tried: ['pve', '10.0.0.5'] });
  assert.deepEqual(hostKeys({ name: L.keyName, ips: L.ips }), [], 'no key at all');
  assert.equal(hostLookup({ typeKey: 'proxmox', host: 'siteB / pve9', collectedIp: '10.0.0.5', sharedIps: new Set(['10.0.0.5']) }).keyName, 'pve9', 'a name that is not shared is still looked up by');
  assert.deepEqual(hostLookup({ typeKey: 'proxmox', host: 'a / pve9', collectedIp: '10.0.0.6', sharedIps: new Set(['10.0.0.5']) }).ips, ['10.0.0.6'], 'another address is a key');
  assert.equal(hostLookup({ typeKey: 'proxmox', host: 'a / pve9', collectedIp: '10.0.0.5', sharedIps: ['10.0.0.5'] }).ipShared, false, 'a Set is required');
  assert.equal(hostNote({ name: 'pve', ip: '10.0.0.5', ipShared: true }), 'The node name "pve" is used by more than one host or record, so only the node\'s IP address can identify its record, and 10.0.0.5 is also the address of another host, so it cannot identify it either.');
  assert.equal(hostNote({ name: 'pve', ip: '10.0.0.5', ipShared: false }), hostNote({ name: 'pve', ip: '10.0.0.5' }));
  assert.equal(hostNote({ name: 'pve', ip: null, ipShared: true }), hostNote({ name: 'pve', ip: null }), 'no address: the old sentence');
});

test('makeHostFinder (strict): over a grid of random record sets a hit is always a record that carries a key', () => {
  let seed = 777; const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; }; const pick = (a) => a[rnd(a.length)];
  const names = ['pve', 'pve1', 'pve2.lab.local', 'esx1', 'web01', 'localhost.localdomain']; const ips = ['10.0.0.1', '10.0.0.2', '10.0.0.3'];
  let hits = 0; let nulls = 0;
  for (let round = 0; round < 150; round++) {
    const recs = Array.from({ length: 1 + rnd(6) }, () => (rnd(2) ? venv : elsewhere)({ hostname: rnd(3) ? pick(names) : null, ip_address: rnd(2) ? pick(ips) : null, data: rnd(2) ? { a: pick(names), b: pick([...names, ...ips]) } : {} }));
    const f = makeHostFinder(recs);
    for (let q = 0; q < 20; q++) {
      const keys = [...new Set(Array.from({ length: 1 + rnd(3) }, () => pick([...names, ...ips, 'pve2', 'nobody']).toLowerCase()))];
      const r = f.find(keys, STRICT);
      if (!r) { nulls++; continue; }
      hits++; assert.ok(recs.includes(r));
      const carries = keys.some((k) => [r.hostname, r.vm_name].some((n) => n && (String(n).toLowerCase() === k || short(n) === k)) || r.ip_address === k || Object.values(r.data || {}).some((x) => typeof x === 'string' && (x.trim().toLowerCase() === k || short(x) === k)));
      assert.ok(carries, JSON.stringify({ keys, r }));
      // a record that is found with the name keys alone is found with the addresses added whenever the addresses do not lead to another record that also has the name (the name decides)
      const nameKeys = keys.filter((k) => !/^\d/.test(k)); const withName = nameKeys.length ? f.find(nameKeys, STRICT) : null;
      if (withName && keys.length === nameKeys.length) assert.equal(f.find(keys, STRICT), withName);
    }
  }
  assert.ok(hits > 100 && nulls > 100, `a grid with hits and misses (${hits} / ${nulls})`);
  assert.equal(makeHostFinder([]).find(['10.0.0.1', 'pve'], STRICT), null); assert.equal(makeHostFinder(null).find(null, STRICT), null); assert.equal(makeHostFinder([venv({ hostname: 'x' })]).find([], STRICT), null);
});

// ---- finding 6: what is gone does not keep a name shared
test('sharedHosts: a host of a switched-off server, or of a VM no longer seen, does not keep a name or an address shared for the hosts that are there (finding 6)', () => {
  const N = (server_id, remote, node, ip_address, live = true) => ({ server_id, remote, node, ip_address, live });
  const rows = [N(1, '', 'pve', '10.0.0.1'), N(1, '', 'pve', null), N(2, '', 'pve', '10.0.0.1', false), N(2, '', 'pve', null, false), N(3, 'dc', 'node3', '10.0.0.3'), N(4, 'dc', 'node3', '10.0.0.4', false)];
  const s = sharedHosts(rows);
  assert.deepEqual([...s.live.names], [], 'server 2 is switched off: pve is only server 1\'s'); assert.deepEqual([...s.live.ips], []);
  assert.deepEqual([...s.all.names].sort(), ['node3', 'pve'], 'a VM that is gone itself is still judged by every host'); assert.deepEqual([...s.all.ips], ['10.0.0.1']);
  // two servers that are both on: shared, as before
  const on = sharedHosts([N(1, '', 'pve', '10.0.0.1'), N(2, '', 'pve', '10.0.0.2')]);
  assert.deepEqual([...on.live.names], ['pve']); assert.deepEqual([...on.all.names], ['pve']); assert.deepEqual([...on.live.ips], []);
  // the same node registered twice (as a remote and as a server), both on: counted twice, and so is its address; it cannot be told from two sites that both use the same name and address, so it fails closed: no record
  const twice = sharedHosts([N(1, 'dc1', 'pve1', '10.0.0.7'), N(2, '', 'pve1', '10.0.0.7')]);
  assert.deepEqual([...twice.live.names], ['pve1']); assert.deepEqual([...twice.live.ips], ['10.0.0.7']);
  for (const odd of [null, undefined, [], {}, 'x', [null, undefined]]) { const o = sharedHosts(odd); assert.deepEqual([...o.live.names, ...o.live.ips, ...o.all.names, ...o.all.ips], []); }
  // the SQL gives rows of this shape
  assert.match(SHARED_HOSTS_SQL, /^SELECT n\.server_id, n\.remote, n\.node, n\.ip_address, s\.enabled AS live FROM proxmox_nodes n/);
});

// ---- finding 7: the note and the early return are tested on the real function (describeHost), so a change to them cannot ship green
test('describeHost: the note is set exactly when no record was found and the node name could not tell (finding 7)', () => {
  const a = venv({ hostname: 'pve', ip_address: '10.0.0.1', department: 'Infra' }); const b = venv({ hostname: 'pve', ip_address: '10.0.0.2', department: 'Dev' });
  const shared = new Set(['pve']); const nodeIps = nodeIpMap([1, 'dc1 / pve', '10.0.0.2', 'node network'], [1, 'dc2 / pve', '10.0.0.77', 'node network']);
  const found = hostInfoOf({ host: 'dc1 / pve', records: [a, b], nodeIps, sharedNames: shared });
  assert.equal(found.department, 'Dev'); assert.equal(found.note, null, 'a record was found: no note, whatever the name');
  const notFound = hostInfoOf({ host: 'dc2 / pve', records: [a, b], nodeIps, sharedNames: shared });
  assert.equal(notFound.record_page, undefined); assert.match(notFound.note, /no record carries 10\.0\.0\.77\.$/, 'not found and the name could not tell: the note, with the address');
  assert.match(hostInfoOf({ host: 'dc3 / pve', records: [a, b], sharedNames: shared }).note, /could not be read\. Run discovery/, 'no address known');
  // not shared by hosts, but by records (full name)
  assert.match(hostInfoOf({ host: 'dc1 / pve', records: [a, b], sharedNames: new Set() }).note, /used by more than one host or record/);
  // not shared by hosts, and the full name is nobody's, but its SHORT name is two records': still the note (a fully qualified node name, records called by their site-qualified names)
  const s1 = venv({ hostname: 'pve.site1.lab' }); const s2 = venv({ hostname: 'pve.site2.lab' });
  const viaShort = hostInfoOf({ host: 'dc1 / pve.site3.lab', records: [s1, s2] });
  assert.equal(viaShort.record_page, undefined); assert.match(viaShort.note, /used by more than one host or record/);
  // nothing shared, nothing ambiguous, simply no record: no note (the "record not found" notice already says it)
  assert.equal(hostInfoOf({ host: 'dc1 / pve9', records: [a, b], nodeIps }).note, null);
  // VMware and Hyper-V never get a note, not even for a shared-looking name
  for (const typeKey of ['vmware', 'hyperv']) assert.equal(hostInfoOf({ typeKey, host: 'pve', records: [venv({ hostname: 'x' })], sharedNames: shared }).note, null);
  // the early return: no node name, no host (even when an address is stored under that host string, a record carries it, or the server is the host)
  assert.deepEqual(hostInfoOf({ host: 'dc1 / ', records: [venv({ ip_address: '10.9.9.9' })], nodeIps: nodeIpMap([1, 'dc1 / ', '10.9.9.9', 'node network']), standalone: '10.9.9.9' }), NONE);
  // the module that makes the call keeps the pieces apart
  const HOSTRECORDS = fs.readFileSync(path.join(__dirname, '../src/utils/hostRecords.js'), 'utf8');
  assert.ok(HOSTRECORDS.includes('if (!L.name) return none;') && HOSTRECORDS.includes('if (!host) return none;'));
});

// ---- finding 9: a record found by name supplies the host's IP also on a page without field roles (Proxmox only)
test('describeHost: on a page without field roles the IP in the record\'s IP field is the Host IP, as the department, location and owner come from their fields (finding 9, Proxmox)', () => {
  const rl = roleless({ Name: 'pvehost1', 'IP address': '10.16.0.1', Department: 'Dept-U', Location: 'L1', 'Assigned user': 'u1' });
  const nodeIps = nodeIpMap([1, 'pvehost1', '10.16.0.9', 'node network']);
  const r = hostInfoOf({ host: 'pvehost1', records: [rl], nodeIps });
  assert.deepEqual(pickPart(r), { ip: '10.16.0.1', from: 'inventory record', via: null }); assert.equal(r.department, 'Dept-U');
  // a field value that is not an IPv4 address is not a Host IP
  assert.deepEqual(pickPart(hostInfoOf({ host: 'pvehost1', records: [roleless({ Name: 'pvehost1', 'IP address': 'DHCP', Department: 'D' })], nodeIps })), { ip: '10.16.0.9', from: 'discovered', via: 'node network' });
  assert.deepEqual(pickPart(hostInfoOf({ host: 'pvehost1', records: [roleless({ Name: 'pvehost1', 'IP address': '10.16.0.1, 10.16.0.2', Department: 'D' })], nodeIps })), { ip: '10.16.0.9', from: 'discovered', via: 'node network' });
  // a promoted ip_address still wins
  assert.equal(hostInfoOf({ host: 'pvehost1', records: [roleless({ Name: 'pvehost1', 'IP address': '10.16.0.1' }, { ip_address: '10.16.0.5' })], nodeIps }).ip, '10.16.0.5');
  // VMware and Hyper-V are exactly as before: a record found on a page without roles gives no Host IP
  for (const typeKey of ['vmware', 'hyperv']) assert.deepEqual(pickPart(hostInfoOf({ typeKey, host: 'pvehost1', records: [rl] })), { ip: null, from: null, via: null }, typeKey);
});

// ------------------------------------------------------------------------------------------------ why a node has no address (proxmox_nodes.ip_note), and the address typed in from the Add dialog
test('keepKnownIps: a typed-in (manual) address is kept for good and stays above every discovered one', () => {
  const NOW2 = Date.UTC(2026, 11, 19); const OLD = NOW2 - 400 * 86400000;
  const stored = [{ remote: 'r1', node: 'pve', ip_address: '10.8.0.4', ip_from: 'manual', ip_at: new Date(OLD).toISOString() }, { remote: 'r2', node: 'pve', ip_address: '10.8.0.5', ip_from: 'manual', ip_at: null }];
  const out = keepKnownIps([node({ remote: 'r1', node: 'pve', ip_address: '10.9.9.9', ip_from: 'node network' }), node({ remote: 'r2', node: 'pve' }), node({ remote: 'r3', node: 'pve' })], stored, NOW2);
  assert.deepEqual(out.map(tag), [['r1', 'pve', '10.8.0.4', 'manual'], ['r2', 'pve', '10.8.0.5', 'manual'], ['r3', 'pve', null, null]]);
  assert.equal(new Date(out[0].ip_at).getTime(), OLD, 'a kept address keeps the time it was read');
  assert.equal(new Date(out[1].ip_at).getTime(), NOW2, 'one without a time is stamped now, never dropped');
  assert.deepEqual(keepKnownIps([node({ remote: 'r1', node: 'pve' })], [{ remote: 'r1', node: 'pve', ip_address: '10.8.0.4', ip_from: 'node network', ip_at: new Date(OLD).toISOString() }], NOW2).map(tag), [['r1', 'pve', null, null]], 'a discovered address that is old still expires');
  assert.ok(IP_RANK.manual > Math.max(...['node network', 'remote config', 'cluster status', 'server address'].map((k) => IP_RANK[k])));
});

test('hostNote: says why the address could not be read, and offers to type it in only when the dialog can', () => {
  const head = 'The node name "pve" is used by more than one host or record, so only the node\'s IP address can identify its record, and that address could not be read';
  assert.equal(hostNote({ name: 'pve', ip: null }), `${head}. Run discovery to read it.`, 'unchanged without a reason');
  assert.equal(hostNote({ name: 'pve', ip: null, ipNote: 'network HTTP 403; cluster-status HTTP 403' }), `${head} (network HTTP 403; cluster-status HTTP 403). Run discovery to read it.`);
  assert.equal(hostNote({ name: 'pve', ip: null, ipNote: 'network HTTP 403', canSet: true }), `${head} (network HTTP 403). Enter it below, or run discovery again.`);
  assert.equal(hostNote({ name: 'pve', ip: null, canSet: true }), `${head}. Enter it below, or run discovery again.`);
  assert.equal(hostNote({ name: 'pve', ip: '10.0.0.2', ipNote: 'x', canSet: true }), 'The node name "pve" is used by more than one host or record, so only the node\'s IP address can identify its record, and no record carries 10.0.0.2.', 'with an address the sentence is as before');
  assert.ok(hostNote({ name: 'pve', ip: null, ipNote: 'x'.repeat(900) }).length < 700, 'a reason is cut');
});

test('pdmNodes notes: why each node that still has no address has none (HTTP statuses and what was missing, never the text of an error)', async () => {
  // a login that may not read the address routes
  const n1 = new Map(); await pdmNodes({}, LAB, denied(/network$|cluster-status$|remotes\/remote$/), [], n1);
  assert.deepEqual([...n1.keys()].sort(), ['lab\u0001a', 'lab\u0001b', 'lab\u0001c', 'lab2\u0001d']);
  assert.equal(n1.get('lab\u0001a'), 'network HTTP 403; remote list HTTP 403; cluster-status HTTP 403');
  assert.ok(![...n1.values()].some((t) => /secret|token/i.test(t)), 'no text of an error');
  // the cluster status answered, but not for this node; a node that is down is said to be down
  const n2 = new Map();
  await pdmNodes({}, [{ remote: 'full', resources: [pnode('full', 'f1'), pnode('full', 'f2', 'offline'), pnode('full', 'f3')] }], fakePdm({ '/pve/remotes/full/nodes/f1/network': mgmt('10.1.0.1'), '/remotes/remote': [], '/pve/remotes/full/cluster-status': cs(['other', '10.1.0.9']) }), [], n2);
  assert.equal(n2.has('full\u0001f1'), false, 'a node with an address has no note');
  assert.equal(n2.get('full\u0001f2'), 'the node is offline; cluster-status has no address for this node');
  assert.equal(n2.get('full\u0001f3'), 'network no usable answer; cluster-status has no address for this node');
  // the remote was added with a host name: one node, no address from the config either
  const n3 = new Map();
  await pdmNodes({}, [{ remote: 'one', resources: [pnode('one', 'solo')] }], fakePdm({ '/pve/remotes/one/nodes/solo/network': [], '/remotes/remote': [{ id: 'one', type: 'pve', nodes: [{ hostname: 'solo.lab.local' }] }], '/pve/remotes/one/cluster-status': cs(['solo', null]) }), [], n3);
  assert.equal(n3.get('one\u0001solo'), 'network has no interface with a gateway; remote config is a host name, not an address; cluster-status has no address for this node');
  // no Map, a frozen Map, or a get that throws never loses the nodes
  assert.equal((await pdmNodes({}, LAB, denied(/./), [], null)).length, 4);
  assert.equal((await pdmNodes({}, LAB, denied(/./), [], 'text')).length, 4);
  assert.equal((await pdmNodes({}, LAB, async () => { throw new Error('HTTP 500 boom'); }, [], new Map())).length, 4);
});

test('discovery stores the reason and keeps a typed-in address: the service source', () => {
  assert.ok(/ip_at, ip_note, collected_at\) VALUES \(\$1,\$2,\$3,\$4,\$5,\$6,\$7,\$8,\$9,\$10,\$11,\$12,\$13,\$14,\$15, now\(\)\)/.test(SERVICE), 'the INSERT carries ip_note');
  assert.ok(SERVICE.includes("AND ip_from IS DISTINCT FROM $4") && SERVICE.includes("'manual']);"), 'a failed remote never clears a typed-in address');
  assert.ok(/ADD COLUMN IF NOT EXISTS ip_note VARCHAR\(255\)/.test(fs.readFileSync(path.join(__dirname, '../../db/proxmox_schema.sql'), 'utf8')));
  assert.ok(CONTROLLER.includes("ip_from = 'manual'") && CONTROLLER.includes("setNodeAddress"), 'the controller sets and clears it');
});
