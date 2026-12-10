// A plain host name or IPv4 address: no scheme, path, credentials or port in the host; never loopback / link-local (metadata) addresses.
const HOST_RE = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const blockedHost = (h) => /^(localhost|0\.0\.0\.0|127\.|169\.254\.)/i.test(h);
const validHost = (h) => typeof h === 'string' && h.length <= 255 && HOST_RE.test(h) && !blockedHost(h);
module.exports = { HOST_RE, blockedHost, validHost };
