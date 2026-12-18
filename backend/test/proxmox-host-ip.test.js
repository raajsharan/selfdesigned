// The "Host IP Address" of the Proxmox Filled tab: how the IP of a node is picked from what Proxmox says, how a known IP is kept, and which address the Filled tab shows. Pure node:test: no database, no network.
//   npm run test:proxmox-host-ip
const test = require('node:test');
const assert = require('node:assert/strict');

// Nothing in this file may reach a real database: should something query by mistake, the connection is refused.
process.env.DB_NAME = 'inv_unit_test_never_connected'; delete process.env.DATABASE_URL;
process.env.DB_HOST = '127.0.0.1'; process.env.DB_PORT = '1'; process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'unused';

const { _internals: P } = require('../src/services/proxmoxService');
const { pickHostIp, proxmoxHostLabel, proxmoxHostSql, nodeIpKey, proxmoxSingleHost } = require('../src/utils/hostIp');

const { validIpv4, pickNetworkIp, clusterIps, remoteHostname, parseRemoteNodes, remoteConfigIp, fillPveIps, fillPdmIps, keepKnownIps, nodeRow, IP_RANK, IP_KEEP_MS, pveNodes } = P;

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
  assert.deepEqual(Object.keys(IP_RANK).sort((x, y) => IP_RANK[y] - IP_RANK[x]), ['node network', 'remote config', 'cluster status', 'server address']);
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
  assert.ok(CONTROLLER.includes('nodeIps.get(nodeIpKey(v.server_id, h))'), 'a VM looks its host up with the host string of the view');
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
