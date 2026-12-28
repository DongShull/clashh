import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

function loadTs(path) {
  const src = fs.readFileSync(path, 'utf8');
  const js = stripTypeScriptTypes(src, { mode: 'strip' });
  const exports = {};
  const rewritten = js
    .replace(/export\s+async\s+function\s+([A-Za-z0-9_]+)/g, 'const $1 = exports.$1 = async function $1')
    .replace(/export\s+function\s+([A-Za-z0-9_]+)/g, 'const $1 = exports.$1 = function $1')
    .replace(/export\s+const\s+([A-Za-z0-9_]+)\s*=/g, 'const $1 = exports.$1 =');
  new Function('exports', rewritten)(exports);
  return exports;
}

const ep = loadTs('entry/src/main/ets/service/ExternalProvider.ets');

test('parseExternalProviders filters Compatible/empty entries, normalizes fields, and sorts by name', () => {
  const raw = JSON.stringify([
    {
      name: 'default',
      type: 'proxy',
      vehicleType: 'Compatible',
      proxies: ['DIRECT']
    },
    {
      name: 'local-file',
      type: 'proxy',
      vehicleType: 'File',
      proxies: ['hk-1', 'hk-2'],
      updatedAt: '2026-12-28T08:00:00Z'
    },
    {
      name: 'airport-a',
      type: 'proxy',
      vehicleType: 'HTTP',
      proxies: ['jp-1', 'sg-1', 'us-1'],
      updatedAt: '2026-12-28T09:30:00Z',
      subscriptionInfo: { Upload: 512, Download: 1024, Total: 10240, Expire: 1800000000 }
    },
    { name: '   ', vehicleType: 'HTTP', proxies: [] }
  ]);

  const list = ep.parseExternalProviders(raw);
  assert.equal(list.length, 2);
  assert.equal(list[0].name, 'airport-a');
  assert.equal(list[0].nodeCount, 3);
  assert.equal(list[0].vehicleType, 'HTTP');
  assert.equal(ep.isProviderUpdatable(list[0]), true);
  assert.deepEqual(list[0].subscriptionInfo, {
    upload: 512,
    download: 1024,
    total: 10240,
    expire: 1800000000
  });
  assert.ok(list[0].updatedAt > 0);

  assert.equal(list[1].name, 'local-file');
  assert.equal(list[1].nodeCount, 2);
  assert.equal(list[1].subscriptionInfo, null);
  assert.equal(ep.isProviderUpdatable(list[1]), false);
});

test('parseExternalProviders handles malformed or empty payloads gracefully', () => {
  assert.deepEqual(ep.parseExternalProviders(''), []);
  assert.deepEqual(ep.parseExternalProviders('{not-json'), []);
  assert.deepEqual(ep.parseExternalProviders('{}'), []);
});

test('formatProviderBytes and providerRowKey reflect quota and node changes', () => {
  assert.equal(ep.formatProviderBytes(0), '0 B');
  assert.equal(ep.formatProviderBytes(512), '512 B');
  assert.equal(ep.formatProviderBytes(1536), '1.5 KB');
  assert.equal(ep.formatProviderBytes(2 * 1024 * 1024 * 1024), '2.0 GB');

  const a = {
    name: 'sub',
    type: 'proxy',
    vehicleType: 'HTTP',
    nodeCount: 5,
    updatedAt: 1700000000000,
    subscriptionInfo: { upload: 10, download: 20, total: 100, expire: 1800000000 }
  };
  const b = { ...a, nodeCount: 6 };
  assert.notEqual(ep.providerRowKey(a), ep.providerRowKey(b));
});

test('queryExternalProviders skips RPC when disconnected and returns parsed list when connected', async () => {
  let called = 0;
  const client = {
    async request(method) {
      called++;
      assert.equal(method, 4);
      return JSON.stringify([
        { name: 'default', vehicleType: 'Compatible', proxies: ['DIRECT'] },
        { name: 'sub-a', vehicleType: 'HTTP', proxies: ['hk-1'] }
      ]);
    }
  };
  assert.deepEqual(await ep.queryExternalProviders(client, false, 4), []);
  assert.equal(called, 0);

  const list = await ep.queryExternalProviders(client, true, 4);
  assert.equal(called, 1);
  assert.equal(list.length, 1);
  assert.equal(list[0].name, 'sub-a');
});

test('ConfigurationPage, ProxyProvidersSection, and ClashVpnAbility wire QueryProviders and UpdateProvider cleanly', () => {
  const configPage = fs.readFileSync('entry/src/main/ets/pages/ConfigurationPage.ets', 'utf8');
  assert.ok(configPage.includes('ProxyProvidersSection'));

  const section = fs.readFileSync('entry/src/main/ets/components/ProxyProvidersSection.ets', 'utf8');
  assert.ok(section.includes('RpcMethod.QueryProviders'));
  assert.ok(section.includes('RpcMethod.UpdateProvider'));

  const vpnAbility = fs.readFileSync('entry/src/main/ets/entryability/ClashVpnAbility.ets', 'utf8');
  assert.ok(vpnAbility.includes('case RpcMethod.QueryProviders:'));
  assert.ok(vpnAbility.includes('case RpcMethod.UpdateProvider:'));
  assert.ok(vpnAbility.includes('updateExternalProvider'));
});
