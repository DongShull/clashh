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
  instance.active = true;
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

test('switching tabs (active=false without aboutToDisappear) suppresses stale update callbacks and returning reloads', async () => {
  for (const shouldFail of [false, true]) {
    const staleUpdate = deferred();
    const freshUpdate = deferred();
    let updateCall = 0;
    let currentList = JSON.stringify([{ name: 'prov-a', vehicleType: 'HTTP', proxies: ['a1'] }]);
    const client = {
      state: 'connected',
      getState() { return this.state; },
      request(method) {
        if (method === 4) return Promise.resolve(currentList);
        if (method === 7) {
          updateCall++;
          return updateCall === 1 ? staleUpdate.promise : freshUpdate.promise;
        }
        return Promise.resolve('');
      }
    };
    const { instance, updatedCalls, toasts } = createSectionHarness(client, 'profile-a');
    instance.aboutToAppear();
    await instance.loadProviders();
    assert.equal(instance.providers[0].nodeCount, 1);

    // 1. 在配置页发起更新并挂起，随后切走底部 Tab（不触发 aboutToDisappear）。
    const stalePromise = instance.updateProvider(instance.providers[0]);
    assert.equal(instance.updatingName, 'prov-a');
    instance.active = false;
    instance.onActiveChanged();
    assert.equal(instance.updatingName, '');

    // 2. 旧更新请求在离开配置页后晚到（成功或失败），不得触发回调。
    if (shouldFail) staleUpdate.reject(new Error('502 bad gateway'));
    else staleUpdate.resolve('{"status":"ok"}');
    await stalePromise;
    assert.deepEqual(updatedCalls, []);
    assert.deepEqual(toasts, []);

    // 3. 切回配置页，自动重新加载当前真实列表，并可再次正常更新和提示。
    currentList = JSON.stringify([{ name: 'prov-a', vehicleType: 'HTTP', proxies: ['a1', 'a2'] }]);
    instance.active = true;
    instance.onActiveChanged();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(instance.providers[0].nodeCount, 2);

    const freshPromise = instance.updateProvider(instance.providers[0]);
    currentList = JSON.stringify([{ name: 'prov-a', vehicleType: 'HTTP', proxies: ['a1', 'a2', 'a3'] }]);
    freshUpdate.resolve('{"status":"ok"}');
    await freshPromise;

    assert.equal(instance.providers[0].nodeCount, 3);
    assert.deepEqual(updatedCalls, ['profile-a']);
    assert.deepEqual(toasts, ['config_provider_updated:prov-a']);
  }
});

test('ProxyViewModel sends groupName for duplicate provider node names and isolates per-group delay results', async () => {
  const src = fs.readFileSync('entry/src/main/ets/viewmodel/ProxyViewModel.ets', 'utf8');
  const body = stripTypeScriptTypes(src, { mode: 'strip' })
    .replace(/^import\s+[\s\S]*?;\s*$/gm, '')
    .replace(/\bexport\s+(?=(?:const|function|class)\b)/g, '');
  const RpcMethod = { QueryProxyGroup: 3, HealthCheck: 6 };
  const calls = [];
  const client = {
    async request(method, params) {
      calls.push({ method, params });
      if (method === RpcMethod.QueryProxyGroup) {
        return JSON.stringify({
          mode: 'rule',
          ambiguousProxyNames: ['shared'],
          scopedProxies: {
            GroupA: { shared: {name:'shared',type:'Socks5',history:[{delay:21,time:Date.now()}]} },
            GroupB: { shared: {name:'shared',type:'Socks5',history:[{delay:88,time:Date.now()}]} }
          },
          proxies: {
            GroupA: { name: 'GroupA', type: 'Selector', now: 'shared', all: ['shared'] },
            GroupB: { name: 'GroupB', type: 'Selector', now: 'shared', all: ['shared'] },
            shared: { name: 'shared', type: 'Socks5', history: [{ delay: 999, time: Date.now() }] }
          }
        });
      }
      if (method === RpcMethod.HealthCheck) {
        const [name, groupName] = params;
        if (name === 'shared' && groupName === 'GroupA') return JSON.stringify({ delay: 21, failure: 'ok' });
        if (name === 'shared' && groupName === 'GroupB') return JSON.stringify({ delay: 88, failure: 'ok' });
        return JSON.stringify({ delay: -1, failure: 'ambiguous' });
      }
      return '';
    }
  };
  const { ProxyViewModel } = new Function(
    'I18n',
    'ClashClient',
    'RpcMethod',
    'isProxyGroup',
    'ProfileRepository',
    'ensureCoreProfile',
    'waitForPreviewReadLease',
    'releaseProfileLease',
    'beginDelayProbeUse',
    'endDelayProbeUse',
    'saveRuntimeMode',
    'notifyProxyModeChanged',
    body + '; return { ProxyViewModel };'
  )(
    { t: (k) => k },
    { getInstance: () => client },
    RpcMethod,
    (type) => type === 'Selector',
    class {},
    async () => client,
    async () => 1,
    () => {},
    () => {},
    () => {},
    async () => {},
    () => {}
  );

  const vm = new ProxyViewModel();
  vm.client = client;
  await vm.queryGroups();

  assert.deepEqual(vm.delayDisplay('shared', Date.now(), 'GroupA'), {state:'fresh',value:21});
  assert.deepEqual(vm.delayDisplay('shared', Date.now(), 'GroupB'), {state:'fresh',value:88});
  assert.deepEqual(vm.delayDisplay('shared', Date.now()), {state:'unknown',value:-1});
  await vm.testDelay('shared', 'GroupA');
  await vm.testDelay('shared', 'GroupB');

  const probeCalls = calls.filter((c) => c.method === RpcMethod.HealthCheck).map((c) => c.params);
  assert.deepEqual(probeCalls, [
    ['shared', 'GroupA'],
    ['shared', 'GroupB']
  ]);
  const now = Date.now();
  assert.deepEqual(vm.delayDisplay('shared', now, 'GroupA'), { state: 'fresh', value: 21 });
  assert.deepEqual(vm.delayDisplay('shared', now, 'GroupB'), { state: 'fresh', value: 88 });
});

test('ConfigurationPage, ProxyProvidersSection, ProxyViewModel, and ClashVpnAbility wire active state and group-scoped delay probes', () => {
  const configPage = fs.readFileSync('entry/src/main/ets/pages/ConfigurationPage.ets', 'utf8');
  assert.ok(configPage.includes('ProxyProvidersSection'));
  assert.ok(configPage.includes('active: this.active && this.appForeground'));
  assert.ok(configPage.includes('currentProfileUid: this.currentUid'));

  const section = fs.readFileSync('entry/src/main/ets/components/ProxyProvidersSection.ets', 'utf8');
  assert.ok(section.includes('ClashClientState'));
  assert.ok(!section.includes('ConnectionState'));
  assert.ok(section.includes('RpcMethod.QueryProviders'));
  assert.ok(section.includes('RpcMethod.UpdateProvider'));

  const vm = fs.readFileSync('entry/src/main/ets/viewmodel/ProxyViewModel.ets', 'utf8');
  assert.ok(vm.includes('delayScopeKey'));
  assert.ok(vm.includes('groupName.length > 0 ? [name, groupName] : [name]'));

  const vpnAbility = fs.readFileSync('entry/src/main/ets/entryability/ClashVpnAbility.ets', 'utf8');
  assert.ok(vpnAbility.includes('case RpcMethod.QueryProviders:'));
  assert.ok(vpnAbility.includes('case RpcMethod.UpdateProvider:'));
  assert.ok(vpnAbility.includes('updateExternalProvider'));
  assert.ok(vpnAbility.includes("'group-name'"));
});

test('independent: ordinary single physical node in two groups preserves core history', async () => {
  const src = fs.readFileSync('entry/src/main/ets/viewmodel/ProxyViewModel.ets', 'utf8');
  const body = stripTypeScriptTypes(src, { mode: 'strip' })
    .replace(/^import\s+[\s\S]*?;\s*$/gm, '')
    .replace(/\bexport\s+(?=(?:const|function|class)\b)/g, '');
  const RpcMethod = { QueryProxyGroup: 3, HealthCheck: 6 };
  const calls = [];
  const client = {
    async request(method, params) {
      calls.push({ method, params });
      if (method === RpcMethod.QueryProxyGroup) {
        return JSON.stringify({
          mode: 'rule',
          ambiguousProxyNames: [],
          proxies: {
            GroupA: { name: 'GroupA', type: 'Selector', now: 'shared', all: ['shared'] },
            GroupB: { name: 'GroupB', type: 'Selector', now: 'shared', all: ['shared'] },
            shared: { name: 'shared', type: 'Socks5', history: [{ delay: 123, time: Date.now() }] }
          }
        });
      }
      if (method === RpcMethod.HealthCheck) {
        const [name, groupName] = params;
        if (name === 'shared' && groupName === 'GroupA') return JSON.stringify({ delay: 21, failure: 'ok' });
        if (name === 'shared' && groupName === 'GroupB') return JSON.stringify({ delay: 88, failure: 'ok' });
        return JSON.stringify({ delay: -1, failure: 'ambiguous' });
      }
      return '';
    }
  };
  const { ProxyViewModel } = new Function(
    'I18n',
    'ClashClient',
    'RpcMethod',
    'isProxyGroup',
    'ProfileRepository',
    'ensureCoreProfile',
    'waitForPreviewReadLease',
    'releaseProfileLease',
    'beginDelayProbeUse',
    'endDelayProbeUse',
    'saveRuntimeMode',
    'notifyProxyModeChanged',
    body + '; return { ProxyViewModel };'
  )(
    { t: (k) => k },
    { getInstance: () => client },
    RpcMethod,
    (type) => type === 'Selector',
    class {},
    async () => client,
    async () => 1,
    () => {},
    () => {},
    () => {},
    async () => {},
    () => {}
  );

  const vm = new ProxyViewModel();
  vm.client = client;
  await vm.queryGroups();

  const now=Date.now();
  const actualA=vm.delayDisplay('shared',now,'GroupA'),actualB=vm.delayDisplay('shared',now,'GroupB');
  assert.deepEqual(actualA,{state:'fresh',value:123});
  assert.deepEqual(actualB,{state:'fresh',value:123});
  await vm.testDelay('shared','GroupA');
  assert.deepEqual(vm.delayDisplay('shared',Date.now(),'GroupB'),{state:'fresh',value:21});
});
