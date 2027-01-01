import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';

const read = name => readFileSync(new URL('../entry/src/main/ets/service/' + name, import.meta.url), 'utf8');
const model = read('PerAppProxy.ts');
const store = read('PerAppProxyStore.ets').replace(/import [^;]+;/g, '');
const load = new Function('fileIo', stripTypeScriptTypes((model + '\n' + store).replace(/^export /gm, '')) +
  '\nreturn { parseBundleInput, applyPerAppToVpnConfig, PerAppProxyStore, COMMON_HARMONY_APPS };');
const { parseBundleInput, applyPerAppToVpnConfig, COMMON_HARMONY_APPS } = load();
const bundles = ['com.example.one', 'org.example.two'];

test('preset names and pasted lists use the same validation and stable deduplication', () => {
  const names = COMMON_HARMONY_APPS.map(app => app.bundleName);
  assert.deepEqual(parseBundleInput(names.join('；')), { valid: names, invalid: [] });
  assert.deepEqual(parseBundleInput(' com.example.one，bad\norg.example.two;com.example.one bad ../file '),
    { valid: bundles, invalid: ['bad', '../file'] });
  assert.equal(parseBundleInput('a.bbbb a.bbbbb com.' + 'x'.repeat(125)).valid.length, 1);
});

test('switching VPN scope preserves unrelated overrides and clears stale filters', () => {
  const vpn = { mtu: 1400 };
  applyPerAppToVpnConfig(vpn, { mode: 'allow', bundles });
  assert.deepEqual(vpn.trustedApplications, bundles);
  applyPerAppToVpnConfig(vpn, { mode: 'bypass', bundles });
  assert.equal(vpn.trustedApplications, undefined);
  assert.deepEqual(vpn.blockedApplications, bundles);
  for (const mode of ['all', 'unknown', 'allow']) {
    applyPerAppToVpnConfig(vpn, { mode, bundles: mode === 'allow' ? ['bad'] : bundles });
    assert.equal(JSON.stringify(vpn), '{"mtu":1400}');
  }
});

test('store rejects invalid or oversized input before normalization and preserves last save on failure', async () => {
  const files = new Map();
  const io = {
    OpenMode: {}, open: async fd => ({ fd }), close: async () => {}, fsync: async () => {},
    write: async (path, data) => { files.set(path, data); return data.length; },
    rename: async (from, to) => files.set(to, files.get(from)),
    readText: async path => files.get(path)
  };
  const { PerAppProxyStore } = load(io);
  const settings = new PerAppProxyStore({ filesDir: '/files' });
  assert.deepEqual(await settings.read(), { mode: 'all', bundles: [] });
  for (const mode of ['allow', 'bypass']) await assert.rejects(settings.write({ mode, bundles: [] }));
  await assert.rejects(settings.write({ mode: 'allow', bundles: ['bad'] }));
  const full = Array.from({ length: 256 }, (_, i) => 'com.example.app' + i);
  await assert.rejects(settings.write({ mode: 'allow', bundles: [...full, 'org.example.extra'] }));
  await settings.write({ mode: 'allow', bundles: full });
  io.write = async () => 0;
  await assert.rejects(settings.write({ mode: 'bypass', bundles }), /SHORT_WRITE/);
  assert.deepEqual(await settings.read(), { mode: 'allow', bundles: full });
  files.set('/files/per_app_proxy.json', '{');
  assert.deepEqual(await settings.read(), { mode: 'all', bundles: [] });
});
