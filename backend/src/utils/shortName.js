/**
 * A host name without its domain, for matching: "web01.lab.local" -> "web01".
 * Only a name that LOOKS like a fully qualified host name is cut: its first word is dotted labels whose LAST label starts with a letter (the domain: "local",
 * "com", "münchen.de"), with an optional ":port", and anything after a space ("web01.lab.local - primary") is a comment. Middle labels may start with a digit
 * ("web01.2024.local", "srv01.3m.com"). Anything else is a display name and is kept whole (lower case, spaces collapsed):
 *  - "R80.40-FW-34.102", "R80.30-MDS-Mgmt-33.192" and "ubuntu-22.04-template" used to be cut at the first dot to "r80" / "ubuntu-22", so every VM of a
 *    series had the same key and "matched" whichever inventory record came last: their last label starts with a digit;
 *  - "10.99.97.17HAFreshInstall" and an IP address have no domain either (cutting them gave "10" for all of them).
 * A display name whose last dotted part starts with a letter ("win2019.core", "R80.x") cannot be told from a host name and is still cut.
 */
const HOST = /^[^\s.:]+(?:\.[\p{L}\p{N}][\p{L}\p{N}_-]*)*\.\p{L}[\p{L}\p{N}_-]*(?::\d{1,5})?$/u;

module.exports = (n) => {
  const s = String(n || '').normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ').replace(/\.$/, '');
  if (/^\d+\./.test(s)) return s;
  const head = s.split(' ')[0];
  return HOST.test(head) ? head.split('.')[0] : s;
};
