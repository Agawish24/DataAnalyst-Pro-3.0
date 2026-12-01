const test = require('node:test');
const assert = require('node:assert/strict');
const { isPublicAddress, parseWebhookUrl, resolvePublicWebhookTarget } = require('../src/utils/webhookSecurity');

test('accepts public IP addresses', () => {
  assert.equal(isPublicAddress('8.8.8.8', 4), true);
  assert.equal(isPublicAddress('2606:4700:4700::1111', 6), true);
});

test('rejects private, loopback, link-local, reserved, and mapped addresses', () => {
  for (const address of [
    '0.0.0.0', '10.1.2.3', '100.64.0.1', '127.0.0.1', '169.254.1.1',
    '172.16.0.1', '192.168.1.1', '198.18.0.1', '203.0.113.10',
    '224.0.0.1', '::', '::1', '::ffff:127.0.0.1', 'fc00::1',
    'fe80::1', 'ff02::1', '2001:db8::1',
  ]) assert.equal(isPublicAddress(address), false, address);
});

test('requires HTTPS and rejects credentialed or local host URLs', () => {
  for (const value of [
    'http://example.com/hook',
    'https://user:pass@example.com/hook',
    'https://localhost/hook',
    'https://service.local/hook',
    'https://127.0.0.1/hook',
    'https://[::1]/hook',
    'not a url',
  ]) assert.throws(() => parseWebhookUrl(value));
  assert.equal(parseWebhookUrl('https://hooks.example.net/path').hostname, 'hooks.example.net');
});

test('rejects loopback IP literals before dispatch', async () => {
  await assert.rejects(resolvePublicWebhookTarget('https://127.0.0.1/hook'));
  await assert.rejects(resolvePublicWebhookTarget('https://[::1]/hook'));
});

test('pins a public IP literal to the validated HTTPS agent', async () => {
  const target = await resolvePublicWebhookTarget('https://8.8.8.8/hook');
  assert.equal(target.url, 'https://8.8.8.8/hook');
  assert.equal(typeof target.agent.options.lookup, 'function');
  target.agent.destroy();
});
