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
  const RpcMethod = { QueryProviders: 4, UpdateProvider: 7, QueryTunnelState: 15 };
  const I18n = {
    t: (key, ...args) => `${key}:${args.join(',')}`
  };
  const Harness = new Function(
    'ClashClientState',
    'RpcMethod',
    'I18n',
    'queryExternalProviders',
    'runGuardedProviderUpdate',
    'queryProviderRuntimeIdentity',
    methodsJs + '; return Harness;'
  )(ClashClientState, RpcMethod, I18n, ep.queryExternalProviders, ep.runGuardedProviderUpdate, ep.queryProviderRuntimeIdentity);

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
  instance.providerRuntimeIdentity = null;
  instance.providerIdentityLoadSeq = -1;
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
    let currentIdentity = { profileId: 'profile-a', configVersion: 'v1', configRevision: 1, runtimeToken: 'tok-1' };
    const client = {
      state: 'connected',
      getState() { return this.state; },
      request(method) {
        if (method === 4) return Promise.resolve(currentList);
        if (method === 15) return Promise.resolve(JSON.stringify(currentIdentity));
        if (method === 7) return pendingUpdate.promise;
        return Promise.resolve('');
      }
    };
    const { instance, updatedCalls, toasts } = createSectionHarness(client, 'profile-a');
    instance.aboutToAppear();
    await instance.loadProviders();
    assert.equal(instance.providers[0].name, 'prov-a');
    assert.deepEqual(instance.providerRuntimeIdentity, currentIdentity);

    // 在配置 A 中发起更新并挂起。
    const updatePromise = instance.updateProvider(instance.providers[0]);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(instance.updatingName, 'prov-a');

    // 切换至配置 B：旧行与绑定必须同步撤销，再加载与 B 身份一致的列表。
    currentList = JSON.stringify([{ name: 'prov-b', vehicleType: 'HTTP', proxies: ['b1', 'b2'] }]);
    currentIdentity = { profileId: 'profile-b', configVersion: 'v2', configRevision: 0, runtimeToken: 'tok-b' };
    instance.currentProfileUid = 'profile-b';
    instance.onProfileChanged();
    assert.deepEqual(instance.providers, [], 'profile switch revokes old rows synchronously');
    assert.equal(instance.providerRuntimeIdentity, null, 'profile switch revokes binding synchronously');
    await instance.loadProviders();
    assert.equal(instance.providers[0].name, 'prov-b');
    assert.deepEqual(instance.providerRuntimeIdentity, currentIdentity);
    assert.equal(instance.providerIdentityLoadSeq, instance.loadSeq);
    assert.equal(instance.updatingName, '');

    // 让配置 A 的旧请求返回成功或失败。
    if (shouldFail) pendingUpdate.reject(new Error('503 upstream error'));
    else pendingUpdate.resolve('{"status":"ok"}');
    await updatePromise;

    assert.equal(instance.providers[0].name, 'prov-b');
    assert.deepEqual(instance.providerRuntimeIdentity, currentIdentity, 'stale response cannot clear the new binding');
    assert.equal(instance.providerIdentityLoadSeq, instance.loadSeq);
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
        if (method === 15) return Promise.resolve(JSON.stringify({ profileId: 'profile-a', configVersion: 'v1', configRevision: 1, runtimeToken: 'tok-1' }));
        if (method === 7) return pendingUpdate.promise;
        return Promise.resolve('');
      }
    };
    const { instance, updatedCalls, toasts, ClashClientState } = createSectionHarness(client, 'profile-a');
    instance.aboutToAppear();
    await instance.loadProviders();

    const updatePromise = instance.updateProvider(instance.providers[0]);
    await new Promise((r) => setTimeout(r, 0));
    client.state = ClashClientState.Disconnected;

    if (shouldFail) pendingUpdate.reject(new Error('socket closed'));
    else pendingUpdate.resolve('{"status":"ok"}');
    await updatePromise;

    assert.deepEqual(updatedCalls, []);
    assert.deepEqual(toasts, []);
    assert.deepEqual(instance.providers, [], 'disconnect revokes displayed rows once observed');
    assert.equal(instance.providerRuntimeIdentity, null);
    assert.equal(instance.providerIdentityLoadSeq, -1);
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
        if (method === 15) return Promise.resolve(JSON.stringify({ profileId: 'profile-a', configVersion: 'v1', configRevision: 1, runtimeToken: 'tok-1' }));
        if (method === 7) return pendingUpdate.promise;
        return Promise.resolve('');
      }
    };
    const { instance, updatedCalls, toasts } = createSectionHarness(client, 'profile-a');
    instance.aboutToAppear();
    await instance.loadProviders();

    const updatePromise = instance.updateProvider(instance.providers[0]);
    await new Promise((r) => setTimeout(r, 0));
    instance.aboutToDisappear();
    assert.deepEqual(instance.providers, [], 'destroying the page revokes displayed rows synchronously');
    assert.equal(instance.providerRuntimeIdentity, null);
    assert.equal(instance.providerIdentityLoadSeq, -1);

    if (shouldFail) pendingUpdate.reject(new Error('timeout'));
    else pendingUpdate.resolve('{"status":"ok"}');
    await updatePromise;

    assert.equal(instance.updatingName, '');
    assert.deepEqual(instance.providers, []);
    assert.equal(instance.providerRuntimeIdentity, null);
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
        if (method === 15) return Promise.resolve(JSON.stringify({ profileId: 'profile-a', configVersion: 'v1', configRevision: 1, runtimeToken: 'tok-1' }));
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
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(instance.updatingName, 'prov-a');
    instance.active = false;
    instance.onActiveChanged();
    assert.equal(instance.updatingName, '');
    assert.deepEqual(instance.providers, [], 'leaving the tab revokes displayed rows synchronously');
    assert.equal(instance.providerRuntimeIdentity, null);
    assert.equal(instance.providerIdentityLoadSeq, -1);

    // 2. 旧更新请求在离开配置页后晚到（成功或失败），不得触发回调。
    if (shouldFail) staleUpdate.reject(new Error('502 bad gateway'));
    else staleUpdate.resolve('{"status":"ok"}');
    await stalePromise;
    assert.deepEqual(instance.providers, []);
    assert.equal(instance.providerRuntimeIdentity, null);
    assert.deepEqual(updatedCalls, []);
    assert.deepEqual(toasts, []);

    // 3. 切回配置页，自动重新加载当前真实列表，并可再次正常更新和提示。
    currentList = JSON.stringify([{ name: 'prov-a', vehicleType: 'HTTP', proxies: ['a1', 'a2'] }]);
    instance.active = true;
    instance.onActiveChanged();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(instance.providers[0].nodeCount, 2);
    assert.ok(instance.providerRuntimeIdentity !== null, 'returning to the tab rebinds a verified identity');
    assert.equal(instance.providerRuntimeIdentity.profileId, 'profile-a');
    assert.equal(instance.providerIdentityLoadSeq, instance.loadSeq);

    const freshPromise = instance.updateProvider(instance.providers[0]);
    currentList = JSON.stringify([{ name: 'prov-a', vehicleType: 'HTTP', proxies: ['a1', 'a2', 'a3'] }]);
    freshUpdate.resolve('{"status":"ok"}');
    await freshPromise;

    assert.equal(instance.providers[0].nodeCount, 3);
    assert.equal(instance.providerRuntimeIdentity.profileId, 'profile-a');
    assert.equal(instance.providerIdentityLoadSeq, instance.loadSeq);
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
  // A readback repeats the original measurement, not a fresh sample of 123 ms.
  let historyAt = Date.now() - 1000;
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
            shared: { name: 'shared', type: 'Socks5', history: [{ delay: 123, time: historyAt }] }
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
  historyAt = Date.now() + 1000;
  await vm.queryGroups();
  assert.deepEqual(vm.delayDisplay('shared',historyAt,'GroupB'),{state:'fresh',value:123});
});

const boundIdentity = { profileId: 'profile-a', configVersion: 'v1', configRevision: 3, runtimeToken: 'tok-1' };

/** 可逐条挂起/释放 RPC 响应的确定性夹具，不依赖定时器；真实调用点仍需经 createSectionHarness。 */
function createManualRpcClient() {
  let state = 'connected';
  const calls = [];
  const waiters = [];
  return {
    calls,
    getState() {
      return state;
    },
    setState(nextState) {
      state = nextState;
    },
    request(method, params, timeout) {
      const index = calls.length;
      let resolveRpc;
      let rejectRpc;
      const promise = new Promise((resolve, reject) => {
        resolveRpc = resolve;
        rejectRpc = reject;
      });
      const call = {
        index,
        method,
        params: params ?? [],
        timeout,
        promise,
        resolve: resolveRpc,
        reject: rejectRpc
      };
      calls.push(call);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (index >= waiters[i].index) {
          const waiter = waiters.splice(i, 1)[0];
          waiter.resolve(call);
        }
      }
      return promise;
    },
    waitForCall(index) {
      if (calls.length > index) return Promise.resolve(calls[index]);
      return new Promise((resolve) => waiters.push({ index, resolve }));
    }
  };
}

/** 通过真实 loadProviders 发布一版列表，逐阶段释放身份→列表→最终身份 RPC。 */
async function loadPublishedProviders(instance, client, startIndex, identity, payload) {
  const loading = instance.loadProviders();
  const identityCall = await client.waitForCall(startIndex);
  assert.equal(identityCall.method, 15, 'load should start with identity query');
  identityCall.resolve(JSON.stringify(identity));
  const listCall = await client.waitForCall(startIndex + 1);
  assert.equal(listCall.method, 4, 'load should query providers after initial identity');
  listCall.resolve(payload);
  const confirmCall = await client.waitForCall(startIndex + 2);
  assert.equal(confirmCall.method, 15, 'load should recheck identity after providers');
  confirmCall.resolve(JSON.stringify(identity));
  await loading;
  return startIndex + 3;
}

const sameProviderPayload = JSON.stringify([{ name: 'same', vehicleType: 'HTTP', proxies: ['a1'] }]);

test('provider publication token binds row keys and rejects stale, forged, or wrong-generation rows', async () => {
  const client = createManualRpcClient();
  const { instance, updatedCalls, toasts } = createSectionHarness(client, 'profile-a');
  instance.alive = true;
  let nextCall = await loadPublishedProviders(instance, client, 0, boundIdentity, sameProviderPayload);
  const oldRow = instance.providers[0];
  const oldToken = oldRow.publicationToken;
  assert.ok(oldToken > 0, 'published rows carry a positive publication token');
  assert.notEqual(ep.providerRowKey(oldRow), ep.providerRowKey({ ...oldRow, publicationToken: oldToken + 1 }),
    'ForEach row key must change across publication generations');

  // 相同 UID 重载发布同名新行：旧行即使仍携带旧代次标记也不再被当前列表持有。
  nextCall = await loadPublishedProviders(instance, client, nextCall, boundIdentity, sameProviderPayload);
  const freshRow = instance.providers[0];
  const freshToken = freshRow.publicationToken;
  assert.notEqual(freshRow, oldRow, 'reload publishes a new row object even with identical payload');
  assert.ok(freshToken > oldToken);
  assert.equal(instance.providers.length, 1);

  const beforeStaleClicks = client.calls.length;
  await instance.updateProvider(oldRow);
  await instance.updateProvider(oldRow, oldToken);
  const forgedClone = { ...freshRow };
  await instance.updateProvider(forgedClone, freshToken);
  const forgedWithoutToken = { ...freshRow, publicationToken: undefined };
  await instance.updateProvider(forgedWithoutToken, freshToken);
  await instance.updateProvider(freshRow, oldToken);
  assert.equal(client.calls.length, beforeStaleClicks, 'stale/forged row or mismatched closure token must not send any RPC');
  assert.equal(client.calls.some((call) => call.method === 7), false);
  assert.equal(instance.providers.length, 1);
  assert.equal(instance.providers[0], freshRow);
  assert.equal(instance.publicationToken, freshToken);
  assert.deepEqual(instance.providerRuntimeIdentity, boundIdentity);
  assert.deepEqual(updatedCalls, []);
  assert.deepEqual(toasts, []);
});

test('stale A-to-B profile switch row never updates and preserves the published B publication', async () => {
  const identityB = { profileId: 'profile-b', configVersion: 'v2', configRevision: 4, runtimeToken: 'tok-b' };
  const client = createManualRpcClient();
  const { instance, updatedCalls, toasts } = createSectionHarness(client, 'profile-a');
  instance.alive = true;
  let nextCall = await loadPublishedProviders(instance, client, 0, boundIdentity, sameProviderPayload);
  const oldRow = instance.providers[0];
  const oldToken = oldRow.publicationToken;

  instance.currentProfileUid = identityB.profileId;
  let switchLoad = null;
  const realLoad = instance.loadProviders.bind(instance);
  instance.loadProviders = (...args) => {
    const promise = realLoad(...args);
    switchLoad = promise;
    return promise;
  };
  instance.onProfileChanged();
  assert.deepEqual(instance.providers, [], 'profile switch revokes old rows synchronously');
  assert.equal(instance.providerRuntimeIdentity, null);
  assert.ok(switchLoad, 'profile switch triggers a real reload');
  const bPayload = JSON.stringify([{ name: 'same', vehicleType: 'HTTP', proxies: ['b1'] }]);
  const bIdentityCall = await client.waitForCall(nextCall);
  assert.equal(bIdentityCall.method, 15);
  bIdentityCall.resolve(JSON.stringify(identityB));
  const bListCall = await client.waitForCall(nextCall + 1);
  assert.equal(bListCall.method, 4);
  bListCall.resolve(bPayload);
  const bConfirmCall = await client.waitForCall(nextCall + 2);
  assert.equal(bConfirmCall.method, 15);
  bConfirmCall.resolve(JSON.stringify(identityB));
  await switchLoad;
  nextCall += 3;
  const newRow = instance.providers[0];
  const newToken = newRow.publicationToken;
  assert.notEqual(newRow, oldRow);
  assert.equal(newRow.name, oldRow.name, 'B publishes a same-name row to catch name-only lookup');
  assert.ok(newToken > oldToken);
  assert.deepEqual(instance.providerRuntimeIdentity, identityB);

  const beforeStale = client.calls.length;
  await instance.updateProvider(oldRow);
  await instance.updateProvider(oldRow, oldToken);
  assert.equal(client.calls.length, beforeStale, 'stale A closure must not issue preflight or UpdateProvider on B');
  assert.equal(client.calls.length, nextCall);
  assert.equal(client.calls.some((call) => call.method === 7), false);
  assert.equal(instance.providers[0], newRow);
  assert.equal(instance.publicationToken, newToken);
  assert.deepEqual(instance.providerRuntimeIdentity, identityB);
  assert.equal(instance.providerIdentityLoadSeq, instance.loadSeq);
  assert.deepEqual(updatedCalls, []);
  assert.deepEqual(toasts, []);
});

test('in-flight update is canceled after awaited identity when the row is removed or republished', async () => {
  for (const variant of ['in-flight-removed', 'in-flight-republished']) {
    const client = createManualRpcClient();
    const { instance, updatedCalls, toasts } = createSectionHarness(client, 'profile-a');
    instance.alive = true;
    let nextCall = await loadPublishedProviders(instance, client, 0, boundIdentity, sameProviderPayload);
    const oldRow = instance.providers[0];
    const oldToken = oldRow.publicationToken;
    const updating = instance.updateProvider(oldRow, oldToken);
    const preflight = await client.waitForCall(nextCall);
    assert.equal(preflight.method, 15);
    assert.equal(instance.updatingName, 'same');
    assert.equal(instance.updatingPublicationToken, oldToken);

    const refreshedPayload = variant === 'in-flight-removed' ? JSON.stringify([]) : sameProviderPayload;
    nextCall = await loadPublishedProviders(instance, client, nextCall + 1, boundIdentity, refreshedPayload);
    const refreshedRows = instance.providers;
    const refreshedToken = instance.publicationToken;
    assert.ok(refreshedToken > oldToken, variant + ': refresh publishes a newer generation');
    if (variant === 'in-flight-removed') {
      assert.deepEqual(refreshedRows, []);
    } else {
      assert.equal(refreshedRows.length, 1);
      assert.notEqual(refreshedRows[0], oldRow);
      assert.equal(refreshedRows[0].name, oldRow.name);
    }
    const refreshedRow = refreshedRows[0];
    assert.deepEqual(instance.providerRuntimeIdentity, boundIdentity);
    assert.equal(instance.providerIdentityLoadSeq, instance.loadSeq);

    preflight.resolve(JSON.stringify(boundIdentity));
    await updating;

    assert.equal(client.calls.some((call) => call.method === 7), false,
      variant + ': stale update must not send UpdateProvider');
    assert.equal(client.calls.length, nextCall, variant + ': no callback RPC after preflight');
    assert.equal(instance.providers.length, refreshedRows.length);
    if (variant === 'in-flight-republished') assert.equal(instance.providers[0], refreshedRow);
    assert.equal(instance.publicationToken, refreshedToken);
    assert.deepEqual(instance.providerRuntimeIdentity, boundIdentity,
      variant + ': stale callback must not revoke refreshed binding');
    assert.equal(instance.providerIdentityLoadSeq, instance.loadSeq);
    assert.equal(instance.updatingName, '');
    assert.equal(instance.updatingPublicationToken, 0);
    assert.deepEqual(updatedCalls, []);
    assert.deepEqual(toasts, []);
  }
});

test('provider list captures identity, clears it during load, and sends bound identity on update', async () => {
  const calls = [];
  let list = JSON.stringify([{ name: 'prov-a', vehicleType: 'HTTP', proxies: ['a1'] }]);
  const client = {
    state: 'connected',
    getState() { return this.state; },
    async request(method, params, timeout) {
      calls.push({ method, params, timeout });
      if (method === 15) return JSON.stringify(boundIdentity);
      if (method === 4) return list;
      if (method === 7) {
        list = JSON.stringify([{ name: 'prov-a', vehicleType: 'HTTP', proxies: ['a1', 'a2'] }]);
        return '{"status":"ok"}';
      }
      throw new Error('unexpected RPC ' + method);
    }
  };
  const { instance, updatedCalls, toasts } = createSectionHarness(client, 'profile-a');
  instance.alive = true;
  const loading = instance.loadProviders();
  assert.equal(instance.providerRuntimeIdentity, null, 'a new load invalidates the previous binding immediately');
  assert.equal(instance.providerIdentityLoadSeq, -1);
  await loading;
  assert.deepEqual(instance.providerRuntimeIdentity, boundIdentity);
  assert.equal(instance.providerIdentityLoadSeq, instance.loadSeq);
  assert.deepEqual(calls.map((c) => [c.method, c.params, c.timeout]), [
    [15, [], 5000],
    [4, [], 5000],
    [15, [], 5000]
  ]);

  await instance.updateProvider(instance.providers[0]);
  const updates = calls.filter((c) => c.method === 7);
  assert.deepEqual(updates, [{ method: 7, params: ['prov-a', JSON.stringify(boundIdentity)], timeout: 30000 }]);
  const checks = calls.filter((c) => c.method === 15);
  assert.equal(checks.length, 6, 'pre/post identity checks for initial load and refreshed list, plus update preflight and post-update confirmation');
  assert.ok(checks.every((c) => c.params.length === 0 && c.timeout === 5000));
  assert.equal(instance.providers[0].nodeCount, 2);
  assert.deepEqual(instance.providerRuntimeIdentity, boundIdentity);
  assert.deepEqual(updatedCalls, ['profile-a']);
  assert.deepEqual(toasts, ['config_provider_updated:prov-a']);
});

test('provider update stays silent without a verified list-bound identity', async () => {
  const provider = { name: 'prov-a', vehicleType: 'HTTP' };
  const scenarios = [
    { name: 'never loaded', load: false, identity: boundIdentity },
    { name: 'profile mismatch on load', load: true, identity: { ...boundIdentity, profileId: 'profile-b' } },
    { name: 'kernel exposes no identity', load: true, identity: null },
    { name: 'malformed JSON', load: true, identity: '{not-json' },
    { name: 'missing runtimeToken', load: true, identity: { ...boundIdentity, runtimeToken: '' } },
    { name: 'missing configVersion', load: true, identity: { ...boundIdentity, configVersion: '' } },
    { name: 'negative revision', load: true, identity: { ...boundIdentity, configRevision: -1 } },
    { name: 'fractional revision', load: true, identity: { ...boundIdentity, configRevision: 1.5 } },
    { name: 'string revision', load: true, identity: { ...boundIdentity, configRevision: '3' } },
    { name: 'missing revision', load: true, identity: { ...boundIdentity, configRevision: undefined } }
  ];
  for (const scenario of scenarios) {
    const methods = [];
    const client = {
      getState() { return 'connected'; },
      async request(method) {
        methods.push(method);
        if (method === 15) return typeof scenario.identity === 'string' ? scenario.identity : JSON.stringify(scenario.identity);
        if (method === 4) return JSON.stringify([{ name: 'prov-a', vehicleType: 'HTTP', proxies: ['a1'] }]);
        return '{"status":"ok"}';
      }
    };
    const { instance, updatedCalls, toasts } = createSectionHarness(client, 'profile-a');
    instance.alive = true;
    if (scenario.load) {
      await instance.loadProviders();
      assert.deepEqual(instance.providers, [], scenario.name + ': unverified server list must not be displayed');
    }
    assert.equal(instance.providerRuntimeIdentity, null, scenario.name);
    assert.equal(instance.providerIdentityLoadSeq, -1, scenario.name);
    const before = methods.length;
    await instance.updateProvider(provider);
    assert.deepEqual(methods.slice(before).filter((m) => m === 7), [], scenario.name + ': unbound update must not send UpdateProvider');
    assert.equal(instance.updatingName, '', scenario.name);
    assert.deepEqual(updatedCalls, [], scenario.name);
    assert.deepEqual(toasts, [], scenario.name);
  }
});

test('provider binding is invalidated by lifecycle changes and rejects identity rotation before and after RPC', async () => {
  const calls = [];
  let identity = boundIdentity;
  let pendingUpdate = null;
  let list = JSON.stringify([{ name: 'prov-a', vehicleType: 'HTTP', proxies: ['a1'] }]);
  const client = {
    state: 'connected',
    getState() { return this.state; },
    async request(method, params, timeout) {
      calls.push({ method, params, timeout });
      if (method === 15) return JSON.stringify(identity);
      if (method === 4) return list;
      if (method === 7) return pendingUpdate.promise;
      throw new Error('unexpected RPC ' + method);
    }
  };
  const { instance, updatedCalls, toasts } = createSectionHarness(client, 'profile-a');
  instance.alive = true;
  await instance.loadProviders();
  assert.deepEqual(instance.providerRuntimeIdentity, boundIdentity);
  assert.equal(instance.providers[0].nodeCount, 1);

  // Rotation after the list was bound blocks preflight before UpdateProvider and revokes the stale rows.
  identity = { ...boundIdentity, configRevision: 4, runtimeToken: 'tok-rotated' };
  const beforePreflight = calls.length;
  await instance.updateProvider(instance.providers[0]);
  assert.deepEqual(calls.slice(beforePreflight).map((c) => c.method), [15], 'only the preflight identity query is allowed');
  assert.equal(calls.some((c) => c.method === 7), false);
  assert.equal(instance.providerRuntimeIdentity, null, 'rotated identity revokes the outdated binding');
  assert.equal(instance.providerIdentityLoadSeq, -1);
  assert.deepEqual(instance.providers, [], 'rotated identity revokes the outdated rows');
  assert.equal(instance.updatingName, '');
  assert.deepEqual(updatedCalls, []);
  assert.deepEqual(toasts, []);

  // Rotation while UpdateProvider is in flight fails the post-update confirmation.
  identity = boundIdentity;
  await instance.loadProviders();
  assert.deepEqual(instance.providerRuntimeIdentity, boundIdentity);
  const displayed = instance.providers[0];
  pendingUpdate = deferred();
  const updating = instance.updateProvider(displayed);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(calls.filter((c) => c.method === 7).length, 1);
  identity = { ...boundIdentity, runtimeToken: 'tok-rotated' };
  pendingUpdate.resolve('{"status":"ok"}');
  await updating;
  assert.equal(instance.updatingName, '');
  assert.deepEqual(instance.providers, [], 'stale update cannot keep or publish rows after rotation');
  assert.equal(instance.providerRuntimeIdentity, null);
  assert.equal(instance.providerIdentityLoadSeq, -1);
  assert.deepEqual(updatedCalls, []);
  assert.deepEqual(toasts, ['config_provider_update_failed:CONFIG_IDENTITY_MISMATCH']);

  // Leaving the tab and switching profile both revoke the displayed rows and identity.
  identity = boundIdentity;
  await instance.loadProviders();
  assert.deepEqual(instance.providerRuntimeIdentity, boundIdentity);
  assert.equal(instance.providers.length, 1);
  const displayedAfterReload = instance.providers[0];
  instance.active = false;
  instance.onActiveChanged();
  assert.equal(instance.providerRuntimeIdentity, null);
  assert.equal(instance.providerIdentityLoadSeq, -1);
  assert.deepEqual(instance.providers, [], 'leaving the tab revokes old rows synchronously');
  instance.active = true;
  const beforeUnbound = calls.length;
  await instance.updateProvider(displayedAfterReload);
  assert.deepEqual(calls.slice(beforeUnbound), [], 'returning to the tab requires a fresh bound list before any update');
  assert.deepEqual(instance.providers, []);
  assert.equal(instance.providerRuntimeIdentity, null);

  await instance.loadProviders();
  assert.deepEqual(instance.providerRuntimeIdentity, boundIdentity);
  assert.equal(instance.providers.length, 1);
  identity = { ...boundIdentity, profileId: 'profile-b', configVersion: 'v2', configRevision: 0, runtimeToken: 'tok-b' };
  list = JSON.stringify([{ name: 'prov-b', vehicleType: 'HTTP', proxies: ['b1', 'b2', 'b3'] }]);
  instance.currentProfileUid = 'profile-b';
  instance.onProfileChanged();
  assert.equal(instance.providerRuntimeIdentity, null, 'profile switch unbinds synchronously');
  assert.equal(instance.providerIdentityLoadSeq, -1);
  assert.deepEqual(instance.providers, [], 'profile switch revokes old rows synchronously');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(instance.providers[0].name, 'prov-b');
  assert.deepEqual(instance.providerRuntimeIdentity, { ...boundIdentity, profileId: 'profile-b', configVersion: 'v2', configRevision: 0, runtimeToken: 'tok-b' });

  instance.aboutToDisappear();
  assert.equal(instance.providerRuntimeIdentity, null);
  assert.equal(instance.providerIdentityLoadSeq, -1);
  assert.deepEqual(instance.providers, [], 'destroying the component revokes old rows');
});

test('provider identity parsing enforces all four bounded fields and guarded updates reject null or rotated identity', async () => {
  assert.deepEqual(ep.parseProviderRuntimeIdentity(JSON.stringify(boundIdentity)), boundIdentity);
  for (const raw of ['', 'null', '[]', '{}', '{bad', { ...boundIdentity }, JSON.stringify({ ...boundIdentity, profileId: '' }),
    JSON.stringify({ ...boundIdentity, configVersion: '' }), JSON.stringify({ ...boundIdentity, runtimeToken: '' }),
    JSON.stringify({ ...boundIdentity, configRevision: -1 }), JSON.stringify({ ...boundIdentity, configRevision: 1.5 }),
    JSON.stringify({ ...boundIdentity, configRevision: '3' }), JSON.stringify({ ...boundIdentity, configRevision: undefined })]) {
    assert.equal(ep.parseProviderRuntimeIdentity(raw), null, 'must reject ' + String(raw));
  }

  const trace = [];
  let checkIdentity = boundIdentity;
  const request = async (method, params, timeout) => {
    trace.push({ method, params, timeout });
    if (method === 15) return JSON.stringify(checkIdentity);
    if (method === 7) return '{"status":"ok"}';
    throw new Error('unexpected RPC ' + method);
  };
  let refreshed = 0;
  const ok = await ep.runGuardedProviderUpdate(request, 7, 'prov-a', () => true, async () => { refreshed++; }, boundIdentity, 15);
  assert.deepEqual(ok, { applied: true, ok: true, errorMessage: '' });
  assert.equal(refreshed, 1);
  assert.deepEqual(trace, [
    { method: 7, params: ['prov-a', JSON.stringify(boundIdentity)], timeout: 30000 },
    { method: 15, params: [], timeout: 5000 }
  ]);

  const noCalls = [];
  const denied = await ep.runGuardedProviderUpdate(async (...args) => { noCalls.push(args); return '{"status":"ok"}'; },
    7, 'prov-a', () => true, async () => {}, null, 15);
  assert.deepEqual(denied, { applied: true, ok: false, errorMessage: 'CONFIG_IDENTITY_MISMATCH' });
  assert.deepEqual(noCalls, []);

  checkIdentity = { ...boundIdentity, runtimeToken: 'tok-new' };
  refreshed = 0;
  const rotatedTrace = [];
  const rotated = await ep.runGuardedProviderUpdate(async (method, params) => {
    rotatedTrace.push(method);
    return method === 15 ? JSON.stringify(checkIdentity) : '{"status":"ok"}';
  }, 7, 'prov-a', () => true, async () => { refreshed++; }, boundIdentity, 15);
  assert.deepEqual(rotated, { applied: true, ok: false, errorMessage: 'CONFIG_IDENTITY_MISMATCH' });
  assert.deepEqual(rotatedTrace, [7, 15]);
  assert.equal(refreshed, 0);

  const beforeCalls = [];
  const staleBefore = await ep.runGuardedProviderUpdate(async (...args) => { beforeCalls.push(args); return '{"status":"ok"}'; },
    7, 'prov-a', () => false, async () => {}, boundIdentity, 15);
  assert.deepEqual(staleBefore, { applied: false, ok: false, errorMessage: '' });
  assert.deepEqual(beforeCalls, []);

  let invocations = 0;
  const callsAfterRace = [];
  const raced = await ep.runGuardedProviderUpdate(async (method) => {
    callsAfterRace.push(method);
    if (method === 7) { invocations++; return 'ok'; }
    return JSON.stringify(boundIdentity);
  }, 7, 'prov-a', () => invocations === 0, async () => {}, boundIdentity, 15);
  assert.deepEqual(raced, { applied: false, ok: false, errorMessage: '' });
  assert.deepEqual(callsAfterRace, [7], 'stale guard skips the post-update identity query and refresh');

  refreshed = 0;
  const failed = await ep.runGuardedProviderUpdate(async () => { throw new Error('upstream refused'); },
    7, 'prov-a', () => true, async () => { refreshed++; }, boundIdentity, 15);
  assert.deepEqual(failed, { applied: true, ok: false, errorMessage: 'upstream refused' });
  assert.equal(refreshed, 0);
});

test('normal current row update sends one UpdateProvider, notifies once, toasts once, and accepts its own reread', async () => {
  const client = createManualRpcClient();
  const { instance, updatedCalls, toasts } = createSectionHarness(client, 'profile-a');
  instance.alive = true;
  let nextCall = await loadPublishedProviders(instance, client, 0, boundIdentity, sameProviderPayload);
  const oldRow = instance.providers[0];
  const oldToken = oldRow.publicationToken;
  const refreshedPayload = JSON.stringify([{ name: 'same', vehicleType: 'HTTP', proxies: ['a1', 'a2'] }]);

  const updating = instance.updateProvider(oldRow, oldToken);
  const preflight = await client.waitForCall(nextCall);
  assert.equal(preflight.method, 15);
  preflight.resolve(JSON.stringify(boundIdentity));

  const updateCall = await client.waitForCall(nextCall + 1);
  assert.equal(updateCall.method, 7);
  assert.deepEqual(updateCall.params, ['same', JSON.stringify(boundIdentity)]);
  assert.equal(updateCall.timeout, 30000);
  updateCall.resolve('{"status":"ok"}');

  // runGuardedProviderUpdate 在 UpdateProvider 返回后再次查询身份。
  const postConfirmation = await client.waitForCall(nextCall + 2);
  assert.equal(postConfirmation.method, 15);
  postConfirmation.resolve(JSON.stringify(boundIdentity));

  // onUpdated 自身发起重读：onProvidersUpdated 先通知一次，随后发布新代次。
  const reloadIdentity = await client.waitForCall(nextCall + 3);
  assert.equal(reloadIdentity.method, 15);
  assert.deepEqual(updatedCalls, ['profile-a']);
  reloadIdentity.resolve(JSON.stringify(boundIdentity));
  const reloadList = await client.waitForCall(nextCall + 4);
  assert.equal(reloadList.method, 4);
  reloadList.resolve(refreshedPayload);
  const reloadConfirm = await client.waitForCall(nextCall + 5);
  assert.equal(reloadConfirm.method, 15);
  reloadConfirm.resolve(JSON.stringify(boundIdentity));
  await updating;

  assert.deepEqual(client.calls.map((call) => call.method), [15, 4, 15, 15, 7, 15, 15, 4, 15]);
  assert.equal(client.calls.filter((call) => call.method === 7).length, 1);
  assert.equal(instance.providers.length, 1);
  const refreshedRow = instance.providers[0];
  assert.notEqual(refreshedRow, oldRow);
  assert.equal(refreshedRow.nodeCount, 2);
  assert.ok(refreshedRow.publicationToken > oldToken, 'own reread publishes a new generation');
  assert.equal(instance.publicationToken, refreshedRow.publicationToken);
  assert.deepEqual(instance.providerRuntimeIdentity, boundIdentity);
  assert.equal(instance.providerIdentityLoadSeq, instance.loadSeq);
  assert.equal(instance.updatingName, '');
  assert.equal(instance.updatingPublicationToken, 0);
  assert.deepEqual(updatedCalls, ['profile-a'], 'normal update notifies exactly once');
  assert.deepEqual(toasts, ['config_provider_updated:same'], 'own reread is accepted as one success toast');
});

test('external republish while UpdateProvider is in flight cancels both success and error callbacks without clearing the new list', async () => {
  for (const outcome of ['ok', 'error']) {
    const client = createManualRpcClient();
    const { instance, updatedCalls, toasts } = createSectionHarness(client, 'profile-a');
    instance.alive = true;
    let nextCall = await loadPublishedProviders(instance, client, 0, boundIdentity, sameProviderPayload);
    const oldRow = instance.providers[0];
    const oldToken = oldRow.publicationToken;
    const updating = instance.updateProvider(oldRow, oldToken);
    const preflight = await client.waitForCall(nextCall);
    assert.equal(preflight.method, 15);
    preflight.resolve(JSON.stringify(boundIdentity));
    const updateCall = await client.waitForCall(nextCall + 1);
    assert.equal(updateCall.method, 7);

    // 外部发布在 UpdateProvider 尚未返回时完成并发布了新代次。
    const refreshStart = client.calls.length;
    assert.equal(refreshStart, nextCall + 2);
    const republishedPayload = JSON.stringify([{ name: 'same', vehicleType: 'HTTP', proxies: ['a1', 'a2'] }]);
    nextCall = await loadPublishedProviders(instance, client, refreshStart, boundIdentity, republishedPayload);
    const newRow = instance.providers[0];
    const newToken = newRow.publicationToken;
    assert.ok(newToken > oldToken);
    assert.deepEqual(instance.providerRuntimeIdentity, boundIdentity);
    assert.equal(instance.providerIdentityLoadSeq, instance.loadSeq);

    if (outcome === 'ok') updateCall.resolve('{"status":"ok"}');
    else updateCall.reject(new Error('503 upstream error'));
    await updating;

    assert.equal(client.calls.length, nextCall, outcome + ': old return must not issue callback RPCs');
    assert.equal(client.calls.some((call) => call.method === 7), true, 'only the original UpdateProvider RPC exists');
    assert.deepEqual(instance.providers, [newRow]);
    assert.equal(instance.publicationToken, newToken);
    assert.deepEqual(instance.providerRuntimeIdentity, boundIdentity, outcome + ': stale callback keeps refreshed binding');
    assert.equal(instance.providerIdentityLoadSeq, instance.loadSeq);
    assert.equal(instance.updatingName, '');
    assert.equal(instance.updatingPublicationToken, 0);
    assert.deepEqual(updatedCalls, []);
    assert.deepEqual(toasts, []);
  }
});

test('external republish during post-update confirmation cancels success callbacks and preserves the new publication', async () => {
  const client = createManualRpcClient();
  const { instance, updatedCalls, toasts } = createSectionHarness(client, 'profile-a');
  instance.alive = true;
  let nextCall = await loadPublishedProviders(instance, client, 0, boundIdentity, sameProviderPayload);
  const oldRow = instance.providers[0];
  const oldToken = oldRow.publicationToken;
  const updating = instance.updateProvider(oldRow, oldToken);
  const preflight = await client.waitForCall(nextCall);
  assert.equal(preflight.method, 15);
  preflight.resolve(JSON.stringify(boundIdentity));
  const updateCall = await client.waitForCall(nextCall + 1);
  assert.equal(updateCall.method, 7);
  updateCall.resolve('{"status":"ok"}');
  const postConfirmation = await client.waitForCall(nextCall + 2);
  assert.equal(postConfirmation.method, 15);

  // UpdateProvider 已成功返回，但其返回后的身份确认仍在等待；外部刷新先发布新列表。
  const refreshStart = client.calls.length;
  assert.equal(refreshStart, nextCall + 3);
  const republishedPayload = JSON.stringify([{ name: 'same', vehicleType: 'HTTP', proxies: ['a1', 'a2'] }]);
  nextCall = await loadPublishedProviders(instance, client, refreshStart, boundIdentity, republishedPayload);
  const newRow = instance.providers[0];
  const newToken = newRow.publicationToken;
  assert.ok(newToken > oldToken);

  postConfirmation.resolve(JSON.stringify(boundIdentity));
  await updating;

  assert.equal(client.calls.length, nextCall);
  assert.equal(client.calls[refreshStart - 1], postConfirmation);
  assert.deepEqual(instance.providers, [newRow]);
  assert.equal(instance.publicationToken, newToken);
  assert.deepEqual(instance.providerRuntimeIdentity, boundIdentity);
  assert.equal(instance.providerIdentityLoadSeq, instance.loadSeq);
  assert.equal(instance.updatingName, '');
  assert.equal(instance.updatingPublicationToken, 0);
  assert.deepEqual(updatedCalls, []);
  assert.deepEqual(toasts, []);
});

test('external republish during onUpdated reread wins over the stale self-reload and suppresses the success toast', async () => {
  const client = createManualRpcClient();
  const { instance, updatedCalls, toasts } = createSectionHarness(client, 'profile-a');
  instance.alive = true;
  let nextCall = await loadPublishedProviders(instance, client, 0, boundIdentity, sameProviderPayload);
  const oldRow = instance.providers[0];
  const oldToken = oldRow.publicationToken;
  const updating = instance.updateProvider(oldRow, oldToken);
  const preflight = await client.waitForCall(nextCall);
  assert.equal(preflight.method, 15);
  preflight.resolve(JSON.stringify(boundIdentity));
  const updateCall = await client.waitForCall(nextCall + 1);
  assert.equal(updateCall.method, 7);
  updateCall.resolve('{"status":"ok"}');
  const postConfirmation = await client.waitForCall(nextCall + 2);
  assert.equal(postConfirmation.method, 15);
  postConfirmation.resolve(JSON.stringify(boundIdentity));

  // 更新成功自身 onUpdated 发起重读，其身份查询挂起；此时外部刷新启动并先完成发布。
  const ownReloadIdentity = await client.waitForCall(nextCall + 3);
  assert.equal(ownReloadIdentity.method, 15);
  assert.deepEqual(updatedCalls, ['profile-a'], 'legitimate update completion notifies before external replacement');
  const externalStart = client.calls.length;
  assert.equal(externalStart, nextCall + 4);
  const externalPayload = JSON.stringify([{ name: 'same', vehicleType: 'HTTP', proxies: ['a1', 'a2', 'a3'] }]);
  nextCall = await loadPublishedProviders(instance, client, externalStart, boundIdentity, externalPayload);
  const externalRow = instance.providers[0];
  const externalToken = externalRow.publicationToken;
  assert.ok(externalToken > oldToken);
  assert.equal(externalRow.nodeCount, 3);

  ownReloadIdentity.resolve(JSON.stringify(boundIdentity));
  await updating;

  assert.equal(client.calls.length, nextCall, 'stale self-reload must stop after its identity query');
  assert.equal(client.calls.some((call, index) => index === nextCall - 1 && call.method === 15), true);
  assert.deepEqual(instance.providers, [externalRow], 'stale self-reload must not clear external publication');
  assert.equal(instance.publicationToken, externalToken);
  assert.deepEqual(instance.providerRuntimeIdentity, boundIdentity);
  assert.equal(instance.providerIdentityLoadSeq, instance.loadSeq);
  assert.equal(instance.updatingName, '');
  assert.equal(instance.updatingPublicationToken, 0);
  assert.deepEqual(updatedCalls, ['profile-a']);
  assert.deepEqual(toasts, [], 'external replacement must suppress the stale success toast');
});

test('ordinary UpdateProvider RPC error keeps the list with one failure toast, then recovery refresh allows a normal update', async () => {
  const client = createManualRpcClient();
  const { instance, updatedCalls, toasts } = createSectionHarness(client, 'profile-a');
  instance.alive = true;
  let nextCall = await loadPublishedProviders(instance, client, 0, boundIdentity, sameProviderPayload);
  const oldRow = instance.providers[0];
  const oldToken = oldRow.publicationToken;
  const updating = instance.updateProvider(oldRow, oldToken);
  const preflight = await client.waitForCall(nextCall);
  assert.equal(preflight.method, 15);
  preflight.resolve(JSON.stringify(boundIdentity));
  const updateCall = await client.waitForCall(nextCall + 1);
  assert.equal(updateCall.method, 7);
  updateCall.reject(new Error('503 upstream error'));
  await updating;

  assert.deepEqual(client.calls.map((call) => call.method), [15, 4, 15, 15, 7]);
  assert.equal(client.calls.filter((call) => call.method === 7).length, 1);
  assert.deepEqual(instance.providers, [oldRow], 'ordinary RPC error keeps the current published row');
  assert.equal(instance.publicationToken, oldToken);
  assert.deepEqual(instance.providerRuntimeIdentity, boundIdentity);
  assert.equal(instance.providerIdentityLoadSeq, instance.loadSeq);
  assert.equal(instance.updatingName, '');
  assert.equal(instance.updatingPublicationToken, 0);
  assert.deepEqual(updatedCalls, []);
  assert.deepEqual(toasts, ['config_provider_update_failed:503 upstream error']);

  // 恢复刷新发布新列表后，同一行可再次正常更新。
  nextCall = await loadPublishedProviders(instance, client, client.calls.length, boundIdentity,
    JSON.stringify([{ name: 'same', vehicleType: 'HTTP', proxies: ['a1', 'a2'] }]));
  const recoveryRow = instance.providers[0];
  const recoveryToken = recoveryRow.publicationToken;
  assert.ok(recoveryToken > oldToken);
  const recoveryUpdate = instance.updateProvider(recoveryRow, recoveryToken);
  const recoveryPreflight = await client.waitForCall(nextCall);
  assert.equal(recoveryPreflight.method, 15);
  recoveryPreflight.resolve(JSON.stringify(boundIdentity));
  const recoveryCall = await client.waitForCall(nextCall + 1);
  assert.equal(recoveryCall.method, 7);
  recoveryCall.resolve('{"status":"ok"}');
  const recoveryConfirm = await client.waitForCall(nextCall + 2);
  assert.equal(recoveryConfirm.method, 15);
  recoveryConfirm.resolve(JSON.stringify(boundIdentity));
  const reloadIdentity = await client.waitForCall(nextCall + 3);
  assert.equal(reloadIdentity.method, 15);
  reloadIdentity.resolve(JSON.stringify(boundIdentity));
  const reloadList = await client.waitForCall(nextCall + 4);
  assert.equal(reloadList.method, 4);
  reloadList.resolve(JSON.stringify([{ name: 'same', vehicleType: 'HTTP', proxies: ['a1', 'a2', 'a3'] }]));
  const reloadConfirm = await client.waitForCall(nextCall + 5);
  assert.equal(reloadConfirm.method, 15);
  reloadConfirm.resolve(JSON.stringify(boundIdentity));
  await recoveryUpdate;

  assert.equal(client.calls.filter((call) => call.method === 7).length, 2, 'one failed attempt plus one recovered update');
  assert.equal(instance.providers[0].nodeCount, 3);
  assert.equal(instance.providers[0].publicationToken, instance.publicationToken);
  assert.ok(instance.providers[0].publicationToken > recoveryToken);
  assert.deepEqual(instance.providerRuntimeIdentity, boundIdentity);
  assert.equal(instance.providerIdentityLoadSeq, instance.loadSeq);
  assert.equal(instance.updatingName, '');
  assert.deepEqual(updatedCalls, ['profile-a']);
  assert.deepEqual(toasts, ['config_provider_update_failed:503 upstream error', 'config_provider_updated:same']);
});

test('disconnect, background, and destroy still revoke rows, bindings, and pending update callbacks deterministically', async () => {
  for (const variant of ['disconnect', 'background', 'destroy']) {
    for (const shouldFail of [false, true]) {
      const client = createManualRpcClient();
      const { instance, updatedCalls, toasts } = createSectionHarness(client, 'profile-a');
      instance.alive = true;
      let nextCall = await loadPublishedProviders(instance, client, 0, boundIdentity, sameProviderPayload);
      const row = instance.providers[0];
      const token = row.publicationToken;
      const updating = instance.updateProvider(row, token);
      const preflight = await client.waitForCall(nextCall);
      assert.equal(preflight.method, 15);
      preflight.resolve(JSON.stringify(boundIdentity));
      const updateCall = await client.waitForCall(nextCall + 1);
      assert.equal(updateCall.method, 7);

      if (variant === 'disconnect') {
        client.setState('disconnected');
      } else if (variant === 'background') {
        instance.active = false;
        instance.onActiveChanged();
        assert.deepEqual(instance.providers, [], 'background revokes rows synchronously');
        assert.equal(instance.providerRuntimeIdentity, null);
        assert.equal(instance.providerIdentityLoadSeq, -1);
      } else {
        instance.aboutToDisappear();
        assert.deepEqual(instance.providers, [], 'destroy revokes rows synchronously');
        assert.equal(instance.providerRuntimeIdentity, null);
        assert.equal(instance.providerIdentityLoadSeq, -1);
      }

      if (shouldFail) updateCall.reject(new Error('socket closed'));
      else updateCall.resolve('{"status":"ok"}');
      await updating;

      assert.deepEqual(instance.providers, [], variant + ': rows revoked on late callback');
      assert.equal(instance.providerRuntimeIdentity, null, variant + ': binding revoked');
      assert.equal(instance.providerIdentityLoadSeq, -1, variant + ': identity load binding cleared');
      assert.equal(instance.updatingName, '');
      assert.equal(instance.updatingPublicationToken, 0);
      assert.deepEqual(updatedCalls, [], variant + ': no update notification');
      assert.deepEqual(toasts, [], variant + ': no toast');
    }
  }

  // 退后台撤销后再次回到前台并发布新列表，旧在途更新晚到仍不得清掉新列表。
  const client = createManualRpcClient();
  const { instance, updatedCalls, toasts } = createSectionHarness(client, 'profile-a');
  instance.alive = true;
  let nextCall = await loadPublishedProviders(instance, client, 0, boundIdentity, sameProviderPayload);
  const oldRow = instance.providers[0];
  const oldToken = oldRow.publicationToken;
  const oldUpdating = instance.updateProvider(oldRow, oldToken);
  const preflight = await client.waitForCall(nextCall);
  assert.equal(preflight.method, 15);
  preflight.resolve(JSON.stringify(boundIdentity));
  const updateCall = await client.waitForCall(nextCall + 1);
  assert.equal(updateCall.method, 7);

  instance.active = false;
  instance.onActiveChanged();
  assert.deepEqual(instance.providers, []);
  assert.equal(instance.providerRuntimeIdentity, null);

  instance.active = true;
  let returnedLoad = null;
  const realLoad = instance.loadProviders.bind(instance);
  instance.loadProviders = (...args) => {
    const promise = realLoad(...args);
    returnedLoad = promise;
    return promise;
  };
  instance.onActiveChanged();
  assert.ok(returnedLoad, 'returning to foreground triggers a real reload');
  const idCall = await client.waitForCall(5);
  assert.equal(idCall.method, 15);
  idCall.resolve(JSON.stringify(boundIdentity));
  const listCall = await client.waitForCall(6);
  assert.equal(listCall.method, 4);
  listCall.resolve(JSON.stringify([{ name: 'same', vehicleType: 'HTTP', proxies: ['a1', 'a2'] }]));
  const confirmCall = await client.waitForCall(7);
  assert.equal(confirmCall.method, 15);
  confirmCall.resolve(JSON.stringify(boundIdentity));
  await returnedLoad;
  const newRow = instance.providers[0];
  const newToken = newRow.publicationToken;
  assert.ok(newToken > oldToken);

  updateCall.resolve('{"status":"ok"}');
  await oldUpdating;
  assert.deepEqual(instance.providers, [newRow], 'old callback must not clear foreground-republished list');
  assert.equal(instance.publicationToken, newToken);
  assert.deepEqual(instance.providerRuntimeIdentity, boundIdentity);
  assert.equal(instance.providerIdentityLoadSeq, instance.loadSeq);
  assert.equal(instance.updatingName, '');
  assert.deepEqual(updatedCalls, []);
  assert.deepEqual(toasts, []);
});

test('out-of-order same-profile list returns publish only the newest generation and keep its token', async () => {
  const client = createManualRpcClient();
  const { instance, updatedCalls, toasts } = createSectionHarness(client, 'profile-a');
  instance.alive = true;
  const firstLoad = instance.loadProviders();
  let call = await client.waitForCall(0);
  assert.equal(call.method, 15);
  call.resolve(JSON.stringify(boundIdentity));
  const staleListCall = await client.waitForCall(1);
  assert.equal(staleListCall.method, 4);

  const secondLoad = instance.loadProviders();
  call = await client.waitForCall(2);
  assert.equal(call.method, 15);
  call.resolve(JSON.stringify(boundIdentity));
  call = await client.waitForCall(3);
  assert.equal(call.method, 4);
  call.resolve(JSON.stringify([{ name: 'newest', vehicleType: 'HTTP', proxies: ['n1', 'n2'] }]));
  call = await client.waitForCall(4);
  assert.equal(call.method, 15);
  call.resolve(JSON.stringify(boundIdentity));
  await secondLoad;
  const newestRow = instance.providers[0];
  const newestToken = newestRow.publicationToken;
  assert.equal(newestRow.name, 'newest');

  staleListCall.resolve(JSON.stringify([{ name: 'stale', vehicleType: 'HTTP', proxies: ['s1'] }]));
  await firstLoad;

  assert.deepEqual(client.calls.map((entry) => entry.method), [15, 4, 15, 4, 15],
    'superseded load stops without final identity query');
  assert.deepEqual(instance.providers, [newestRow]);
  assert.equal(instance.publicationToken, newestToken);
  assert.equal(newestRow.name, 'newest');
  assert.deepEqual(instance.providerRuntimeIdentity, boundIdentity);
  assert.equal(instance.providerIdentityLoadSeq, instance.loadSeq);
  assert.deepEqual(updatedCalls, []);
  assert.deepEqual(toasts, []);
});
