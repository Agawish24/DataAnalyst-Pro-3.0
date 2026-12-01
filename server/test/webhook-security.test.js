const test = require('node:test');
const assert = require('node:assert/strict');
const dns = require('node:dns').promises;
const { isPublicAddress, resolvePublicWebhookTarget } = require('../src/utils/webhookSecurity');

test('public address classifier rejects private and reserved IPv4 ranges', () => {
  for (const ip of ['0.0.0.0', '10.0.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '192.168.1.1', '100.64.0.1', '224.0.0.1', '203.0.113.10']) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
  assert.equal(isPublicAddress('8.8.8.8'), true);
});

test('public address classifier rejects non-global IPv6 ranges', () => {
  for (const ip of ['::', '::1', 'fc00::1', 'fe80::1', 'ff02::1', '::ffff:127.0.0.1', '2001:db8::1', '2002:7f00:1::']) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
  assert.equal(isPublicAddress('2606:4700:4700::1111'), true);
});

test('webhook URL must use HTTPS on standard port without credentials', async () => {
  await assert.rejects(resolvePublicWebhookTarget('http://8.8.8.8'), /HTTPS/);
  await assert.rejects(resolvePublicWebhookTarget('https://user:pass@example.com'), /credentials/);
  await assert.rejects(resolvePublicWebhookTarget('https://example.com:8443'), /standard port/);
  const result = await resolvePublicWebhookTarget('https://8.8.8.8/hook');
  assert.equal(result.target.protocol, 'https:');
  assert.equal(result.address.address, '8.8.8.8');
});

test('webhook URL blocks loopback, metadata, and local hostnames', async () => {
  await assert.rejects(resolvePublicWebhookTarget('https://127.0.0.1/hook'), /non-public/);
  await assert.rejects(resolvePublicWebhookTarget('https://169.254.169.254/latest/meta-data'), /non-public/);
  await assert.rejects(resolvePublicWebhookTarget('https://localhost/hook'), /not publicly routable/);
  await assert.rejects(resolvePublicWebhookTarget('https://service.internal/hook'), /not publicly routable/);
});

test('webhook URL rejects hostnames with any private DNS answer', async () => {
  const originalLookup = dns.lookup;
  dns.lookup = async () => [
    { address: '8.8.8.8', family: 4 },
    { address: '10.0.0.5', family: 4 },
  ];
  try {
    await assert.rejects(resolvePublicWebhookTarget('https://attacker.example/hook'), /non-public/);
  } finally {
    dns.lookup = originalLookup;
  }
});
