// The operating system of a Proxmox guest, in words.
//
// Proxmox keeps only a coarse setting for it: the `ostype` of the guest's config ("win11", "l26", "ubuntu" ...), not the system that is really installed. The
// exact system (name and version) is known only to the QEMU guest agent of a running guest (agent/get-osinfo: "Windows Server 2019 Standard", "Ubuntu 22.04.3 LTS").
// So the discovery stores both (proxmox_vms.os_type = the setting, proxmox_vms.guest_os = what the agent said, kept while the guest is stopped), and what the pages show
// (proxmoxOsSql) is the agent's name when there is one, else the setting in words, else nothing: "-" is true, the guest was never started with an agent and its OS Type
// was never set in Proxmox.

// QEMU `ostype` (Proxmox's own wording, qm.conf) and LXC `ostype`. "other" is "unspecified": it says nothing, so it shows nothing.
const QEMU_OS = {
  wxp: 'Windows XP', w2k: 'Windows 2000', w2k3: 'Windows 2003', w2k8: 'Windows Vista/2008', wvista: 'Windows Vista', win7: 'Windows 7/2008 R2',
  win8: 'Windows 8/2012/2012 R2', win10: 'Windows 10/2016/2019', win11: 'Windows 11/2022/2025',
  l24: 'Linux 2.4 kernel', l26: 'Linux (2.6 - 6.x kernel)', solaris: 'Solaris',
};
const LXC_OS = {
  debian: 'Debian', devuan: 'Devuan', ubuntu: 'Ubuntu', centos: 'CentOS', fedora: 'Fedora', opensuse: 'openSUSE', archlinux: 'Arch Linux', alpine: 'Alpine Linux',
  gentoo: 'Gentoo', nixos: 'NixOS', unmanaged: 'Linux (unmanaged)',
};
const SETTING_OS = { ...QEMU_OS, ...LXC_OS };

const clean = (s) => String(s === null || s === undefined ? '' : s).replace(/\s+/g, ' ').trim();

/** The `ostype` setting in words. "other"/empty: null. A value this list does not know (a newer Proxmox) is shown as it is. */
function settingOs(ostype) {
  const k = clean(ostype).toLowerCase();
  if (!k || k === 'other') return null;
  return SETTING_OS[k] || clean(ostype);
}

/**
 * What the guest agent said (agent/get-osinfo, `{ result: {...} }` or the result itself) as one line: its "pretty-name" ("Ubuntu 22.04.3 LTS", "Windows Server 2019 Standard"),
 * else its name and version. null when it said nothing usable.
 */
function agentOs(answer) {
  const info = answer && typeof answer === 'object' ? (answer.result && typeof answer.result === 'object' ? answer.result : answer) : null;
  if (!info) return null;
  let text = clean(info['pretty-name']);
  if (!text) { const name = clean(info.name); const ver = clean(info['version-id'] || info.version); text = name && ver && !name.toLowerCase().includes(ver.toLowerCase()) ? `${name} ${ver}` : name; }
  return text ? text.slice(0, 255) : null;
}

/** Is the QEMU guest agent switched on in the guest's config (`agent: 1`, `agent: enabled=1,type=virtio`)? Without it a call to the agent can only fail, and a failed call costs a wait. */
function agentEnabled(agent) {
  if (agent === true || agent === 1) return true;
  const s = clean(agent).toLowerCase();
  return !!s && /(^|,)(enabled=)?(1|true|yes|on)(,|$)/.test(s);
}

/** The text a page shows for a guest: the agent's, else the setting in words, else null. */
const osText = (ostype, guestOs) => clean(guestOs) || settingOs(ostype);

const lit = (s) => `'${String(s).replace(/'/g, "''")}'`;
/**
 * The same as osText, as an SQL expression over the two columns (the lists are SQL views): `proxmoxOsSql('v.os_type', 'v.guest_os')`. The columns are given by the caller's code, never by a user.
 * The labels come from the tables above, so the page and the JavaScript cannot differ.
 */
function proxmoxOsSql(typeCol, guestCol) {
  const whens = Object.entries(SETTING_OS).map(([k, v]) => `WHEN ${lit(k)} THEN ${lit(v)}`).join(' ');
  return `COALESCE(NULLIF(btrim(${guestCol}), ''), CASE lower(btrim(COALESCE(${typeCol}, ''))) WHEN '' THEN NULL WHEN 'other' THEN NULL ${whens} ELSE btrim(${typeCol}) END)`;
}

module.exports = { QEMU_OS, LXC_OS, settingOs, agentOs, agentEnabled, osText, proxmoxOsSql };
