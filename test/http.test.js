// Run with: node --test test/*.test.js
const test = require('node:test');
const assert = require('node:assert');
const { T, makePlugin } = require('./_stub');

test('bad ports and paths resolve null instead of throwing', async () => {
  assert.strictEqual(await T.httpRequest(70000, { path: '/' }), null);
  assert.strictEqual(await T.httpRequest(23119.5, { path: '/' }), null);
  assert.strictEqual(await T.httpRequest(1, { path: '/a path with spaces' }), null);
  assert.strictEqual(await T.bbtRpc(70000, 'user.groups', []), null);
});

test('port validation, including saved settings', async () => {
  for (const ok of [1, 23119, 65535]) assert.ok(T.isValidPort(ok));
  for (const bad of [0, 65536, 23119.5, NaN, '23119']) assert.ok(!T.isValidPort(bad));
  const p = await makePlugin(23119);
  p.savedData = { zoteroPort: 99999 };
  await p.loadSettings();
  assert.strictEqual(p.settings.zoteroPort, 23119);
});
