// The ManageEngine agent state of an asset, the way /software-status works it out. Pure: no database, no network.
const shortName = require('../../utils/shortName');

const macKey = (m) => String(m || '').toUpperCase().replace(/[^0-9A-F]/g, '');

/** Lookup of Endpoint Central computers the way softwareStatus builds it: by short name, by IP and by MAC (a later computer with the same key wins). */
function agentIndex(agents) {
  const byName = new Map(); const byIp = new Map(); const byMac = new Map();
  for (const a of agents || []) {
    const n = shortName(a.name); if (n) byName.set(n, a);
    if (a.ip_address) byIp.set(a.ip_address, a);
    const m = macKey(a.mac_address); if (m) byMac.set(m, a);
  }
  return {
    /** MAC first, then host name, then name, then IP (what softwareStatus does); an empty key never matches. */
    find(rec) {
      const m = macKey(rec.mac_address); const h = shortName(rec.hostname); const v = shortName(rec.vm_name);
      return (m && byMac.get(m)) || (h && byName.get(h)) || (v && byName.get(v)) || (rec.ip_address && byIp.get(rec.ip_address)) || null;
    },
  };
}

/**
 * The ManageEngine state of an applicable asset: 'healthy' | 'down' | 'failed' | 'installed' | 'not_installed' | 'not_checked' (the states of /software-status).
 * `agent` = the Endpoint Central computer that matched (or null), `ecUsable` = Endpoint Central answered, `local` = the me_agent_status row ({ installed, error, checked }).
 */
function meState(agent, ecUsable, local) {
  if (agent && agent.status !== 'Unknown') return agent.status === 'Live' ? 'healthy' : 'down';
  if (local.error) return 'failed';
  if (local.installed) return 'installed';
  if (ecUsable || local.checked) return 'not_installed';
  return 'not_checked';
}

/** "Managed" = the agent is there: installed (our own check) or healthy (Endpoint Central says it is live). */
const isManaged = (state) => state === 'installed' || state === 'healthy';

module.exports = { macKey, agentIndex, meState, isManaged };
