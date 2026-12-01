const dns = require('dns').promises;
const net = require('net');
const https = require('https');

const isPublicIPv4 = (address) => {
  const octets = address.split('.').map(Number);
  if (octets.length !== 4 || octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const a = octets[0], b = octets[1], third = octets[2];
  return !(
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19 || b === 51)) ||
    (a === 203 && b === 0 && third === 113)
  );
};

const isPublicAddress = (address) => {
  const family = net.isIP(address);
  if (family === 4) return isPublicIPv4(address);
  if (family !== 6) return false;
  const normalized = address.toLowerCase();
  if (normalized.startsWith('::ffff:')) return isPublicIPv4(normalized.slice(7));
  return /^[23]/.test(normalized) &&
    !normalized.startsWith('2001:db8:') &&
    !normalized.startsWith('2002:');
};

const resolvePublicWebhookTarget = async (rawUrl) => {
  let target;
  try { target = new URL(rawUrl); } catch { throw new Error('Webhook URL is invalid'); }
  if (target.protocol !== 'https:' || target.username || target.password || (target.port && target.port !== '443')) {
    throw new Error('Webhook URL must be HTTPS on the standard port and cannot include credentials');
  }
  const hostname = target.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (hostname === 'localhost' || hostname.endsWith('.localhost') ||
      hostname.endsWith('.local') || hostname.endsWith('.internal')) {
    throw new Error('Webhook destination is not publicly routable');
  }
  const addresses = net.isIP(hostname)
    ? [{ address: hostname, family: net.isIP(hostname) }]
    : await dns.lookup(hostname, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(item => !isPublicAddress(item.address))) {
    throw new Error('Webhook destination resolves to a non-public address');
  }
  return { target, address: addresses[0] };
};

const createPinnedHttpsAgent = (address) => new https.Agent({
  lookup: (_hostname, _options, callback) => callback(null, address.address, address.family),
});

module.exports = { isPublicAddress, resolvePublicWebhookTarget, createPinnedHttpsAgent };
