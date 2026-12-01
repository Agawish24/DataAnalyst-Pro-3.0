const dns = require('node:dns').promises;
const https = require('node:https');
const net = require('node:net');

const blocked = new net.BlockList();
[
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
].forEach(([address, prefix]) => blocked.addSubnet(address, prefix, 'ipv4'));

[
  ['::', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48],
  ['100::', 64], ['2001::', 23], ['2001:db8::', 32], ['2002::', 16],
  ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
].forEach(([address, prefix]) => blocked.addSubnet(address, prefix, 'ipv6'));

const isPublicAddress = (address, family = net.isIP(address)) => {
  if (family !== 4 && family !== 6) return false;
  return !blocked.check(address, family === 4 ? 'ipv4' : 'ipv6');
};

const parseWebhookUrl = (value) => {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Webhook URL must be a valid HTTPS URL');
  }
  const hostname = (url.hostname.startsWith('[') && url.hostname.endsWith(']')
    ? url.hostname.slice(1, -1)
    : url.hostname).toLowerCase();
  if (url.protocol !== 'https:' || !hostname || url.username || url.password) {
    throw new Error('Webhook URL must use HTTPS and must not contain credentials');
  }
  const literalFamily = net.isIP(hostname);
  if (literalFamily && !isPublicAddress(hostname, literalFamily)) {
    throw new Error('Webhook URL host is not publicly routable');
  }
  if (hostname === 'localhost' || hostname.endsWith('.localhost') ||
      hostname.endsWith('.local') || hostname.endsWith('.internal') ||
      hostname.endsWith('.test') || hostname.endsWith('.invalid') ||
      hostname.endsWith('.example')) {
    throw new Error('Webhook URL host is not publicly routable');
  }
  return { url, hostname };
};

const resolvePublicWebhookTarget = async (value) => {
  const { url, hostname } = parseWebhookUrl(value);
  const literalFamily = net.isIP(hostname);
  const addresses = literalFamily
    ? [{ address: hostname, family: literalFamily }]
    : await dns.lookup(hostname, { all: true, verbatim: true });

  if (!addresses.length || addresses.some(({ address, family }) => !isPublicAddress(address, family))) {
    throw new Error('Webhook URL must resolve only to public IP addresses');
  }

  // Pin the validated DNS result for this request to prevent DNS-rebinding between
  // validation and connection. Redirects are disabled by the caller.
  const selected = addresses[0];
  const agent = new https.Agent({
    keepAlive: false,
    lookup: (_host, options, callback) => {
      if (options && options.all) return callback(null, addresses);
      return callback(null, selected.address, selected.family);
    },
  });
  return { url: url.toString(), agent };
};

const fetchPublicHttps = async (axios, initialUrl, options = {}) => {
  let currentUrl = initialUrl;
  for (let redirects = 0; redirects <= 3; redirects++) {
    const target = await resolvePublicWebhookTarget(currentUrl);
    let response;
    try {
      response = await axios.get(target.url, {
        ...options,
        httpsAgent: target.agent,
        maxRedirects: 0,
        proxy: false,
        validateStatus: () => true,
      });
    } finally {
      target.agent.destroy();
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers?.location;
      if (!location) throw new Error('External URL returned a redirect without a location');
      if (redirects === 3) throw new Error('External URL exceeded the redirect limit');
      currentUrl = new URL(location, target.url).toString();
      continue;
    }
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`External URL returned HTTP ${response.status}`);
    }
    return response;
  }
  throw new Error('External URL exceeded the redirect limit');
};

module.exports = { isPublicAddress, parseWebhookUrl, resolvePublicWebhookTarget, fetchPublicHttps };
