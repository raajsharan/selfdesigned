// Which servers are being discovered right now (per page: vmware, proxmox, hyperv): the Topology tab shows "Running" for them.
// The count per server matters: two requests for the same server may overlap (they share one run on VMware), and the first one to finish must not clear the other.
const active = new Map();   // 'vmware:12' -> number of discoveries in flight

const key = (type, id) => `${type}:${id}`;

/** Wraps a service's discover(serverId): the server counts as running from the call until it settles. */
function track(type, discover) {
  return async function tracked(serverId, ...rest) {
    const k = key(type, serverId);
    active.set(k, (active.get(k) || 0) + 1);
    try { return await discover(serverId, ...rest); }
    finally { const n = (active.get(k) || 1) - 1; if (n > 0) active.set(k, n); else active.delete(k); }
  };
}

const isRunning = (type, id) => active.has(key(type, id));

module.exports = { track, isRunning };
