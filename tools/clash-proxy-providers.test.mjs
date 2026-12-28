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

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * 提取 ProxyProvidersSection 的真实生命周期与 RPC 更新方法，
 * 以便用可控模拟客户端复现配置切换、断连和页面销毁时的晚到响应。
 */
function createSectionHarness(client, initialProfileUid = 'profile-a') {
  const src = fs.readFileSync('entry/src/main/ets/components/ProxyProvidersSection.ets', 'utf8');
  const start = src.indexOf('  aboutToAppear(): void {');
  const end = src.indexOf('  private quotaLine(');
  assert.ok(start > 0 && end > start, 'ProxyProvidersSection lifecycle slice should exist');
  const methodsTs = 'class Harness {\n' + src.slice(start, end) + '\n}';
  const methodsJs = stripTypeScriptTypes(methodsTs, { mode: 'strip' });
  const ClashClientState = {
    Disconnected: 'disconnected',
    Connecting: 'connecting',
    Connected: 'connected'
  };
  const RpcMethod = { QueryProviders: 4, UpdateProvider: 7 };
  const I18n = {
    t: (key, ...args) => `${key}:${args.join(',')}`
  };
  const Harness = new Function(
    'ClashClientState',
    'RpcMethod',
    'I18n',
    'queryExternalProviders',
    'runGuardedProviderUpdate',
    methodsJs + '; return Harness;'
  )(ClashClientState, RpcMethod, I18n, ep.queryExternalProviders, ep.runGuardedProviderUpdate);

  const instance = new Harness();
  const updatedCalls = [];
  const toasts = [];
  instance.refreshEpoch = 0;
  instance.currentProfileUid = initialProfileUid;
  instance.onProvidersUpdated = () => { updatedCalls.push(instance.currentProfileUid); };
  instance.onToast = (msg) => { toasts.push(msg); };
  instance.providers = [];
  instance.updatingName = '';
  instance.client = client;
  instance.loadSeq = 0;
  instance.updateSeq = 0;
  instance.alive = false;
  return { instance, updatedCalls, toasts, ClashClientState, RpcMethod };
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
  const request = async (method) => {
    called++;
    assert.equal(method, 4);
    return JSON.stringify([
      { name: 'default', vehicleType: 'Compatible', proxies: ['DIRECT'] },
      { name: 'sub-a', vehicleType: 'HTTP', proxies: ['hk-1'] }
    ]);
  };
  assert.deepEqual(await ep.queryExternalProviders(request, false, 4), []);
  assert.equal(called, 0);

  const list = await ep.queryExternalProviders(request, true, 4);
  assert.equal(called, 1);
  assert.equal(list.length, 1);
  assert.equal(list[0].name, 'sub-a');
});

test('switching profiles suppresses stale provider update success and failure callbacks', async () => {
  for (const shouldFail of [false, true]) {
    const pendingUpdate = deferred();
    let currentList = JSON.stringify([{ name: 'prov-a', vehicleType: 'HTTP', proxies: ['a1'] }]);
    const client = {
      state: 'connected',
      getState() { return this.state; },
      request(method) {
        if (method === 4) return Promise.resolve(currentList);
        if (method === 7) return pendingUpdate.promise;
        return Promise.resolve('');
      }
    };
    const { instance, updatedCalls, toasts } = createSectionHarness(client, 'profile-a');
    instance.aboutToAppear();
    await instance.loadProviders();
    assert.equal(instance.providers[0].name, 'prov-a');

    // 在配置 A 中发起更新并挂起。
    const updatePromise = instance.updateProvider(instance.providers[0]);
    assert.equal(instance.updatingName, 'prov-a');

    // 切换至配置 B 并刷新列表。
    currentList = JSON.stringify([{ name: 'prov-b', vehicleType: 'HTTP', proxies: ['b1', 'b2'] }]);
    instance.currentProfileUid = 'profile-b';
    instance.onProfileChanged();
    await instance.loadProviders();
    assert.equal(instance.providers[0].name, 'prov-b');
    assert.equal(instance.updatingName, '');

    // 让配置 A 的旧请求返回成功或失败。
    if (shouldFail) pendingUpdate.reject(new Error('503 upstream error'));
    else pendingUpdate.resolve('{"status":"ok"}');
    await updatePromise;

    assert.equal(instance.providers[0].name, 'prov-b');
    assert.deepEqual(updatedCalls, []);
    assert.deepEqual(toasts, []);
  }
});

test('disconnecting suppresses stale provider update success and failure callbacks', async () => {
  for (const shouldFail of [false, true]) {
    const pendingUpdate = deferred();
    const client = {
      state: 'connected',
      getState() { return this.state; },
      request(method) {
        if (method === 4) return Promise.resolve(JSON.stringify([{ name: 'prov-a', vehicleType: 'HTTP', proxies: ['a1'] }]));
        if (method === 7) return pendingUpdate.promise;
        return Promise.resolve('');
      }
    };
    const { instance, updatedCalls, toasts, ClashClientState } = createSectionHarness(client, 'profile-a');
    instance.aboutToAppear();
    await instance.loadProviders();

    const updatePromise = instance.updateProvider(instance.providers[0]);
    client.state = ClashClientState.Disconnected;

    if (shouldFail) pendingUpdate.reject(new Error('socket closed'));
    else pendingUpdate.resolve('{"status":"ok"}');
    await updatePromise;

    assert.deepEqual(updatedCalls, []);
    assert.deepEqual(toasts, []);
  }
});

test('aboutToDisappear suppresses stale provider update success and failure callbacks', async () => {
  for (const shouldFail of [false, true]) {
    const pendingUpdate = deferred();
    const client = {
      state: 'connected',
      getState() { return this.state; },
      request(method) {
        if (method === 4) return Promise.resolve(JSON.stringify([{ name: 'prov-a', vehicleType: 'HTTP', proxies: ['a1'] }]));
        if (method === 7) return pendingUpdate.promise;
        return Promise.resolve('');
      }
    };
    const { instance, updatedCalls, toasts } = createSectionHarness(client, 'profile-a');
    instance.aboutToAppear();
    await instance.loadProviders();

    const updatePromise = instance.updateProvider(instance.providers[0]);
    instance.aboutToDisappear();

    if (shouldFail) pendingUpdate.reject(new Error('timeout'));
    else pendingUpdate.resolve('{"status":"ok"}');
    await updatePromise;

    assert.equal(instance.updatingName, '');
    assert.deepEqual(updatedCalls, []);
    assert.deepEqual(toasts, []);
  }
});

test('ConfigurationPage, ProxyProvidersSection, and ClashVpnAbility wire ClashClientState and provider RPCs cleanly', () => {
  const configPage = fs.readFileSync('entry/src/main/ets/pages/ConfigurationPage.ets', 'utf8');
  assert.ok(configPage.includes('ProxyProvidersSection'));
  assert.ok(configPage.includes('currentProfileUid: this.currentUid'));

  const section = fs.readFileSync('entry/src/main/ets/components/ProxyProvidersSection.ets', 'utf8');
  assert.ok(section.includes('ClashClientState'));
  assert.ok(!section.includes('ConnectionState'));
  assert.ok(section.includes('RpcMethod.QueryProviders'));
  assert.ok(section.includes('RpcMethod.UpdateProvider'));

  const vpnAbility = fs.readFileSync('entry/src/main/ets/entryability/ClashVpnAbility.ets', 'utf8');
  assert.ok(vpnAbility.includes('case RpcMethod.QueryProviders:'));
  assert.ok(vpnAbility.includes('case RpcMethod.UpdateProvider:'));
  assert.ok(vpnAbility.includes('updateExternalProvider'));
});
