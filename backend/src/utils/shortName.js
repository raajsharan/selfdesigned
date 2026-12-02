/**
 * A name without its domain, for matching: "web01.lab.local" -> "web01". A name that starts with a number and a dot
 * ("10.99.97.17HAFreshInstall", an IP address) has no domain and is kept whole: cutting it at the first dot gave "10" for all of them,
 * so every such name matched every other one.
 */
module.exports = (n) => { const s = String(n || '').trim().toLowerCase(); return /^\d+\./.test(s) ? s : s.split('.')[0]; };
