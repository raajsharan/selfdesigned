// Minimal vSphere SOAP (vim25) client for hosts that have no REST API: a standalone ESXi 6.x host (root login) or an old vCenter.
// It signs in, reads every virtual machine and host with one property-collector query, and signs out. Read-only: nothing is changed on the host.
const { requestJson } = require('../utils/http');

const NS = 'xmlns:soapenc="http://schemas.xmlsoap.org/soap/encoding/" xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"';
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const unesc = (s) => String(s ?? '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/** One SOAP call. Returns the response body text; a SOAP fault becomes an Error (a login fault becomes "Authentication failed"). */
async function call(ctx, body) {
  const r = await requestJson(`${ctx.base}/sdk`, {
    method: 'POST', verifySsl: ctx.verifySsl, timeoutMs: 60000,
    headers: { 'Content-Type': 'text/xml; charset=utf-8', Accept: 'text/xml', SOAPAction: `"urn:vim25/${ctx.version}"`, ...(ctx.cookie ? { Cookie: ctx.cookie } : {}) },
    body: `<soapenv:Envelope ${NS}><soapenv:Body>${body}</soapenv:Body></soapenv:Envelope>`,
  });
  const text = r.text || '';
  const fault = text.match(/<faultstring>([\s\S]*?)<\/faultstring>/);
  if (fault) {
    const msg = unesc(fault[1]).trim();
    if (/incorrect user name or password|InvalidLogin|Cannot complete login/i.test(msg) || /<(?:\w+:)?InvalidLogin/.test(text)) throw new Error('Authentication failed (check username/password)');
    if (/NoPermission|permission to perform/i.test(msg)) throw new Error(`This account has no permission to read the inventory (${msg.slice(0, 120)})`);
    throw new Error(`vSphere error: ${msg.slice(0, 200)}`);
  }
  if (r.status >= 300) throw new Error(`vSphere SOAP request failed (HTTP ${r.status})`);
  const set = r.headers && r.headers['set-cookie'];
  if (set && set.length) { const c = set.map((x) => x.split(';')[0]).find((x) => /^vmware_soap_session=/i.test(x)); if (c) ctx.cookie = c; }
  return text;
}

/** vim25 API version the host speaks (newest listed), used in the SOAPAction header. */
async function apiVersion(base, verifySsl) {
  try { const v = await requestJson(`${base}/sdk/vimServiceVersions.xml`, { verifySsl, timeoutMs: 8000 }); const m = String(v.text || '').match(/<name>urn:vim25<\/name>\s*<version>([0-9.]+)<\/version>/); if (m) return m[1]; } catch { /* use the default below */ }
  return '6.0';
}

/** Signs in. Resolves to a context for the other calls. */
async function open(server, password) {
  const ctx = { base: `https://${server.host}`, verifySsl: server.verify_ssl, cookie: null, version: '6.0' };
  ctx.version = await apiVersion(ctx.base, ctx.verifySsl);
  const sc = await call(ctx, '<RetrieveServiceContent xmlns="urn:vim25"><_this type="ServiceInstance">ServiceInstance</_this></RetrieveServiceContent>');
  const moid = (tag) => { const m = sc.match(new RegExp(`<${tag} type="[^"]+">([^<]+)</${tag}>`)); return m ? m[1] : null; };
  ctx.sessionManager = moid('sessionManager'); ctx.propertyCollector = moid('propertyCollector'); ctx.viewManager = moid('viewManager'); ctx.rootFolder = moid('rootFolder');
  const about = sc.match(/<fullName>([^<]*)<\/fullName>/); ctx.fullName = about ? unesc(about[1]) : null;
  if (!ctx.sessionManager || !ctx.propertyCollector || !ctx.viewManager || !ctx.rootFolder) throw new Error('The host did not return the vSphere service content');
  await call(ctx, `<Login xmlns="urn:vim25"><_this type="SessionManager">${esc(ctx.sessionManager)}</_this><userName>${esc(server.username)}</userName><password>${esc(password)}</password></Login>`);
  return ctx;
}

async function close(ctx) { try { await call(ctx, `<Logout xmlns="urn:vim25"><_this type="SessionManager">${esc(ctx.sessionManager)}</_this></Logout>`); } catch { /* best effort */ } }

/** Property values of every object of `type` below the root folder: [{ moid, props: { 'path': { text, xml } } }]. */
async function retrieve(ctx, type, paths) {
  const view = (await call(ctx, `<CreateContainerView xmlns="urn:vim25"><_this type="ViewManager">${esc(ctx.viewManager)}</_this><container type="Folder">${esc(ctx.rootFolder)}</container><type>${type}</type><recursive>true</recursive></CreateContainerView>`))
    .match(/<returnval type="ContainerView">([^<]+)<\/returnval>/);
  if (!view) throw new Error('Could not list the inventory (no container view)');
  const out = [];
  try {
    let xml = await call(ctx, `<RetrievePropertiesEx xmlns="urn:vim25"><_this type="PropertyCollector">${esc(ctx.propertyCollector)}</_this><specSet><propSet><type>${type}</type><all>false</all>${paths.map((p) => `<pathSet>${p}</pathSet>`).join('')}</propSet>`
      + `<objectSet><obj type="ContainerView">${esc(view[1])}</obj><skip>true</skip><selectSet xsi:type="TraversalSpec"><name>traverseView</name><type>ContainerView</type><path>view</path><skip>false</skip></selectSet></objectSet></specSet><options><maxObjects>100</maxObjects></options></RetrievePropertiesEx>`);
    for (let guard = 0; guard < 500; guard++) {
      for (const o of xml.matchAll(/<objects>([\s\S]*?)<\/objects>/g)) {
        const id = o[1].match(/<obj type="[^"]+">([^<]+)<\/obj>/);
        if (!id) continue;
        const props = {};
        for (const p of o[1].matchAll(/<propSet><name>([^<]+)<\/name><val([^>]*)>([\s\S]*?)<\/val><\/propSet>/g)) props[p[1]] = { attrs: p[2], xml: p[3], text: unesc(p[3]) };
        out.push({ moid: id[1], props });
      }
      const token = xml.match(/<token>([^<]+)<\/token>/);
      if (!token) break;
      xml = await call(ctx, `<ContinueRetrievePropertiesEx xmlns="urn:vim25"><_this type="PropertyCollector">${esc(ctx.propertyCollector)}</_this><token>${token[1]}</token></ContinueRetrievePropertiesEx>`);
    }
  } finally {
    call(ctx, `<DestroyView xmlns="urn:vim25"><_this type="ContainerView">${esc(view[1])}</_this></DestroyView>`).catch(() => {});
  }
  return out;
}

/** Total size (GB, one decimal) of the virtual disks in a VM's device list; null when there is none. */
const diskGb = (dev) => {
  let bytes = 0;
  for (const m of String(dev || '').split(/(?=<VirtualDevice\b|<device\b)/)) {
    if (!/VirtualDisk/.test(m.slice(0, 200))) continue;
    const b = m.match(/<capacityInBytes>(\d+)<\/capacityInBytes>/); const k = m.match(/<capacityInKB>(\d+)<\/capacityInKB>/);
    bytes += b ? Number(b[1]) : k ? Number(k[1]) * 1024 : 0;
  }
  return bytes ? Math.round((bytes / 1073741824) * 10) / 10 : null;
};
const numOrNull = (p) => { const n = p && parseInt(p.text, 10); return Number.isFinite(n) ? n : null; };
const POWER = { poweredOn: 'POWERED_ON', poweredOff: 'POWERED_OFF', suspended: 'SUSPENDED' };   // the same words the REST path stores

const toNum = (p) => { const n = p && Number(p.text); return Number.isFinite(n) ? n : null; };
const toStr = (p, max = 128) => { const t = p && p.text ? String(p.text).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max) : ''; return t || null; };
const HOST_STAT_PATHS = ['summary.hardware.cpuMhz', 'summary.hardware.numCpuCores', 'summary.hardware.memorySize', 'summary.quickStats.overallCpuUsage', 'summary.quickStats.overallMemoryUsage', 'datastore', 'config.network.vnic',
  'summary.hardware.model', 'summary.hardware.vendor', 'summary.quickStats.uptime'];

/** The IPv4 addresses of a host's VMkernel network interfaces, vmk0 (normally the management interface) first: how a host is tied to its inventory record by IP. */
function vnicIps(xml) {
  const nics = String(xml || '').split(/(?=<HostVirtualNic\b)/).filter((x) => /^<HostVirtualNic\b/.test(x))
    .map((seg) => ({ dev: (seg.match(/<device>([^<]+)<\/device>/) || [])[1] || '', ip: (seg.match(/<ipAddress>(\d{1,3}(?:\.\d{1,3}){3})<\/ipAddress>/) || [])[1] }));
  return [...new Set(nics.filter((n) => n.ip).sort((a, b) => a.dev.localeCompare(b.dev, 'en', { numeric: true })).map((n) => n.ip))];
}

/** Capacity and current usage per host: [{ moid, cpu_mhz_total, cpu_mhz_used, mem_mb_total, mem_mb_used, datastores: [{ id, name, type, capacity, free }], ips, model, vendor, uptime_s }]. */
async function collectHostStats(ctx) {
  const hosts = await retrieve(ctx, 'HostSystem', HOST_STAT_PATHS);
  const ds = await retrieve(ctx, 'Datastore', ['summary.name', 'summary.type', 'summary.capacity', 'summary.freeSpace']);
  const dsById = new Map(ds.map((d) => [d.moid, { id: d.moid, name: d.props['summary.name'] ? d.props['summary.name'].text : d.moid, type: d.props['summary.type'] ? d.props['summary.type'].text : null,
    capacity: toNum(d.props['summary.capacity']), free: toNum(d.props['summary.freeSpace']) }]));
  return hosts.map((h) => {
    const p = h.props; const mhz = toNum(p['summary.hardware.cpuMhz']); const cores = toNum(p['summary.hardware.numCpuCores']); const mem = toNum(p['summary.hardware.memorySize']);
    const refs = p.datastore ? [...p.datastore.xml.matchAll(/<ManagedObjectReference[^>]*>([^<]+)<\/ManagedObjectReference>/g)].map((m) => m[1]) : [];
    return {
      moid: h.moid, cpu_mhz_total: mhz !== null && cores !== null ? mhz * cores : null, cpu_mhz_used: toNum(p['summary.quickStats.overallCpuUsage']),
      mem_mb_total: mem !== null ? Math.round(mem / 1048576) : null, mem_mb_used: toNum(p['summary.quickStats.overallMemoryUsage']),
      datastores: refs.map((r) => dsById.get(r)).filter((d) => d && d.capacity),
      ips: vnicIps(p['config.network.vnic'] && p['config.network.vnic'].xml),
      model: toStr(p['summary.hardware.model']), vendor: toStr(p['summary.hardware.vendor']),   // "PowerEdge R430", "Dell Inc."
      uptime_s: (() => { const u = toNum(p['summary.quickStats.uptime']); return u !== null && u >= 0 ? Math.round(u) : null; })(),   // seconds since the host booted
    };
  });
}

/** Name and connection state of every host: [{ host: moid, name, connection_state }]. The fallback when a vCenter's REST host list cannot be read. Read-only. */
async function fetchHostList(server, password) {
  const ctx = await open(server, password);
  try {
    return (await retrieve(ctx, 'HostSystem', ['name', 'runtime.connectionState'])).map((h) => ({ host: h.moid, name: h.props.name ? h.props.name.text : h.moid,
      connection_state: h.props['runtime.connectionState'] ? h.props['runtime.connectionState'].text : null }));
  } finally { await close(ctx); }
}

/** Host capacity / usage only (used for a vCenter that was read through REST). Read-only. */
async function fetchHostStats(server, password) {
  const ctx = await open(server, password);
  try { return await collectHostStats(ctx); } finally { await close(ctx); }
}

/** { vms, hosts } in the shape the discovery code stores. */
async function fetchInventory(server, password) {
  const ctx = await open(server, password);
  try {
    const hostObjs = await retrieve(ctx, 'HostSystem', ['name', 'runtime.connectionState', 'runtime.powerState']);
    const hostName = new Map(hostObjs.map((h) => [h.moid, h.props.name ? h.props.name.text : null]));
    const dcs = await retrieve(ctx, 'Datacenter', ['name']);
    const datacenter = dcs.length === 1 && dcs[0].props.name ? dcs[0].props.name.text : null;   // one datacenter (always the case on a standalone host)
    const vmObjs = await retrieve(ctx, 'VirtualMachine', ['name', 'runtime.powerState', 'runtime.host', 'guest.ipAddress', 'guest.hostName', 'guest.guestFullName', 'guest.toolsStatus', 'config.guestFullName',
      'config.hardware.numCPU', 'config.hardware.memoryMB', 'config.hardware.device', 'snapshot.rootSnapshotList', 'config.template']);
    const vms = vmObjs.filter((v) => !(v.props['config.template'] && v.props['config.template'].text === 'true')).map((v) => {
      const p = v.props; const dev = p['config.hardware.device'] ? p['config.hardware.device'].xml : '';
      const macs = [...new Set([...dev.matchAll(/<macAddress>([^<]+)<\/macAddress>/g)].map((m) => m[1].toLowerCase()))];
      const ip = p['guest.ipAddress'] && p['guest.ipAddress'].text;
      const hostRef = p['runtime.host'] ? p['runtime.host'].text.trim() : null;
      const os = (p['guest.guestFullName'] && p['guest.guestFullName'].text) || (p['config.guestFullName'] && p['config.guestFullName'].text) || null;
      const snaps = p['snapshot.rootSnapshotList'] ? (p['snapshot.rootSnapshotList'].xml.match(/<snapshot type="VirtualMachineSnapshot"/g) || []).length : 0;
      return {
        moid: v.moid, name: p.name ? p.name.text : v.moid, power_state: p['runtime.powerState'] ? POWER[p['runtime.powerState'].text] || p['runtime.powerState'].text : null,
        ip_address: ip && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) ? ip : null, mac_addresses: macs, guest_os: os,
        guest_hostname: p['guest.hostName'] && p['guest.hostName'].text ? p['guest.hostName'].text.slice(0, 255) : null,
        disk_gb: diskGb(dev),
        cpu_count: numOrNull(p['config.hardware.numCPU']), memory_mb: numOrNull(p['config.hardware.memoryMB']),
        host_name: hostRef ? hostName.get(hostRef) || null : null, cluster: null, datacenter, folder: null,
        tools_status: p['guest.toolsStatus'] ? p['guest.toolsStatus'].text : null, snapshot_count: snaps,
      };
    });
    const hosts = hostObjs.map((h) => ({ moid: h.moid, name: h.props.name ? h.props.name.text : h.moid,
      state: (h.props['runtime.connectionState'] && h.props['runtime.connectionState'].text) || (h.props['runtime.powerState'] && h.props['runtime.powerState'].text) || null, cluster: null, datacenter }));
    // Capacity is optional (the inventory above is what matters), but why it is missing is kept so ESXi Utilization can say so.
    let hostStats = []; let hostStatsError = null; try { hostStats = await collectHostStats(ctx); } catch (e) { hostStatsError = String(e.message).slice(0, 200); }
    return { vms, hosts, hostStats, hostStatsError, about: ctx.fullName };
  } finally { await close(ctx); }
}

/** Sign in and out only. Resolves to the product name, e.g. "VMware ESXi 6.7.0 build-14320388". */
async function test(server, password) { const ctx = await open(server, password); const name = ctx.fullName; await close(ctx); return name; }

module.exports = { fetchInventory, fetchHostStats, fetchHostList, test, esc, unesc, diskGb, vnicIps };
