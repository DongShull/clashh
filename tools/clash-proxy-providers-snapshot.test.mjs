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

function recordProviderAssignments(instance) {
  const events = [];
  let current = instance.providers;
  Object.defineProperty(instance, 'providers', {
    configurable: true,
    enumerable: true,
    get() { return current; },
    set(value) {
      events.push({
        names: value.map((item) => item.name),
        boundProfile: instance.providerRuntimeIdentity ? instance.providerRuntimeIdentity.profileId : null,
        boundSeq: instance.providerIdentityLoadSeq,
        loadSeq: instance.loadSeq,
        pageProfile: instance.currentProfileUid,
        connected: instance.client.getState() === 'connected',
        active: instance.active,
        alive: instance.alive
      });
      current = value;
    }
  });
  return events;
}

function createManualClient(initialState = 'connected') {
  const pending = [];
  const client = {
    state: initialState,
    getState() { return this.state; },
    request(method, params, timeout) {
      return new Promise((resolve, reject) => {
        pending.push({ method, params, timeout, resolve, reject });
      });
    }
  };
  return { client, pending };
}

const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

function nextRpc(pending, method) {
  const index = pending.findIndex((entry) => entry.method === method);
  assert.ok(index >= 0, 'expected pending RPC ' + method + ', got [' + pending.map((entry) => entry.method).join(', ') + ']');
  return pending.splice(index, 1)[0];
}

function lastRpc(pending, method) {
  for (let index = pending.length - 1; index >= 0; index--) {
    if (pending[index].method === method) return pending.splice(index, 1)[0];
  }
  assert.fail('expected pending RPC ' + method + ', got [' + pending.map((entry) => entry.method).join(', ') + ']');
}

function providerList(name, nodeCount) {
  return JSON.stringify([{
    name,
    vehicleType: 'HTTP',
    proxies: Array.from({ length: nodeCount }, (_, index) => name + '-node-' + index)
  }]);
}

const snapshotKernelA = { profileId: 'profile-a', configVersion: 'v1', configRevision: 1, runtimeToken: 'tok-a1' };
const snapshotKernelB = { profileId: 'profile-b', configVersion: 'v2', configRevision: 3, runtimeToken: 'tok-b3' };

test('provider snapshot: before-load and mid-load identity mismatches never expose rows or actions, then recover', async () => {
  for (const variant of ['before-load', 'rotate-during-list', 'rotate-after-list']) {
    let kernel = variant === 'before-load' ? snapshotKernelB : snapshotKernelA;
    const methods = [];
    let updates = 0;
    let rotated = false;
    const client = {
      getState() { return 'connected'; },
      async request(method) {
        methods.push(method);
        if (method === 15) return JSON.stringify(kernel);
        if (method === 4) {
          if (variant === 'rotate-during-list' && !rotated) {
            rotated = true;
            kernel = snapshotKernelB;
            return providerList('B-display', 1);
          }
          const payload = providerList(kernel.profileId === 'profile-a' ? 'A-display' : 'B-display', 1);
          if (variant === 'rotate-after-list' && !rotated) {
            rotated = true;
            kernel = snapshotKernelB;
          }
          return payload;
        }
        if (method === 7) { updates++; return '{"status":"ok"}'; }
        throw new Error('unexpected RPC ' + method);
      }
    };
    const { instance, toasts } = createSectionHarness(client, 'profile-a');
    instance.alive = true;
    const events = recordProviderAssignments(instance);

    await instance.loadProviders();
    const label = variant + ': ';
    assert.deepEqual(instance.providers, [], label + 'no unverified rows are retained');
    assert.equal(instance.providerRuntimeIdentity, null, label + 'no unverified binding');
    assert.equal(instance.providerIdentityLoadSeq, -1, label);
    assert.ok(events.every((event) => event.names.length === 0), label + 'no row list is ever assigned before full validation');
    assert.deepEqual(methods, variant === 'before-load' ? [15] : [15, 4, 15], label + 'bounded identity/list verification without retry loops');

    const staleItem = { name: 'A-display', vehicleType: 'HTTP' };
    const beforeUpdate = methods.length;
    await instance.updateProvider(staleItem);
    assert.deepEqual(methods.slice(beforeUpdate), [], label + 'actions stay disabled without a verified snapshot');
    assert.equal(updates, 0, label);
    assert.deepEqual(toasts, [], label);
    assert.equal(instance.updatingName, '', label);

    // Restoring a consistent kernel lets one explicit reload publish rows and binding together.
    kernel = snapshotKernelA;
    const beforeRecovery = methods.length;
    await instance.loadProviders();
    assert.deepEqual(methods.slice(beforeRecovery), [15, 4, 15], label + 'one bounded recovery load');
    assert.deepEqual(instance.providers.map((item) => item.name), ['A-display'], label);
    assert.deepEqual(instance.providerRuntimeIdentity, snapshotKernelA, label);
    assert.equal(instance.providerIdentityLoadSeq, instance.loadSeq, label);
    const published = events.filter((event) => event.names.length > 0);
    assert.ok(published.length > 0, label);
    for (const event of published) {
      assert.deepEqual(event.names, ['A-display'], label + 'only verified rows may be assigned');
      assert.equal(event.boundProfile, 'profile-a', label + 'binding is already installed when rows are assigned');
      assert.equal(event.boundSeq, event.loadSeq, label);
    }
  }
});

test('provider snapshot: normal load and update publish consistent rows with one update RPC and one toast', async () => {
  let nodeCount = 1;
  let updateRpcCount = 0;
  const client = {
    getState() { return 'connected'; },
    async request(method, params) {
      if (method === 15) return JSON.stringify(snapshotKernelA);
      if (method === 4) return providerList('shared', nodeCount);
      if (method === 7) {
        updateRpcCount++;
        assert.deepEqual(params, ['shared', JSON.stringify(snapshotKernelA)]);
        nodeCount = 2;
        return '{"status":"ok"}';
      }
      throw new Error('unexpected RPC ' + method);
    }
  };
  const { instance, updatedCalls, toasts } = createSectionHarness(client, 'profile-a');
  instance.alive = true;
  const events = recordProviderAssignments(instance);

  await instance.loadProviders();
  assert.equal(instance.providers[0].name, 'shared');
  assert.equal(instance.providers[0].nodeCount, 1);
  assert.deepEqual(instance.providerRuntimeIdentity, snapshotKernelA);
  assert.equal(instance.providerIdentityLoadSeq, instance.loadSeq);

  const displayed = instance.providers[0];
  await instance.updateProvider(displayed);
  assert.equal(updateRpcCount, 1, 'normal update sends exactly one UpdateProvider RPC');
  assert.deepEqual(updatedCalls, ['profile-a']);
  assert.deepEqual(toasts, ['config_provider_updated:shared'], 'normal update shows exactly one toast');
  assert.equal(instance.providers[0].name, 'shared');
  assert.equal(instance.providers[0].nodeCount, 2);
  assert.deepEqual(instance.providerRuntimeIdentity, snapshotKernelA);
  assert.equal(instance.providerIdentityLoadSeq, instance.loadSeq);
  assert.equal(instance.updatingName, '');
  const published = events.filter((event) => event.names.length > 0);
  assert.ok(published.length >= 2, 'initial load and update refresh both published rows');
  for (const event of published) {
    assert.deepEqual(event.names, ['shared']);
    assert.equal(event.boundProfile, 'profile-a');
    assert.equal(event.boundSeq, event.loadSeq);
  }
});

test('provider snapshot: post-load rotation and same-UID reload revoke rows and actions until refresh recovers', async () => {
  let kernel = snapshotKernelA;
  let nodeCount = 1;
  const methods = [];
  let updates = 0;
  const client = {
    getState() { return 'connected'; },
    async request(method) {
      methods.push(method);
      if (method === 15) return JSON.stringify(kernel);
      if (method === 4) return providerList('shared', nodeCount);
      if (method === 7) { updates++; return '{"status":"ok"}'; }
      throw new Error('unexpected RPC ' + method);
    }
  };
  const { instance, toasts } = createSectionHarness(client, 'profile-a');
  instance.alive = true;
  await instance.loadProviders();
  assert.equal(instance.providers[0].nodeCount, 1);
  assert.deepEqual(instance.providerRuntimeIdentity, snapshotKernelA);
  const firstItem = instance.providers[0];

  // Same UID reload with a new config revision/token invalidates the old binding before any update RPC.
  kernel = { ...snapshotKernelA, configRevision: 2, runtimeToken: 'tok-a2' };
  let before = methods.length;
  await instance.updateProvider(firstItem);
  assert.deepEqual(methods.slice(before), [15], 'only identity preflight runs');
  assert.equal(updates, 0);
  assert.deepEqual(toasts, []);
  assert.deepEqual(instance.providers, []);
  assert.equal(instance.providerRuntimeIdentity, null);
  assert.equal(instance.providerIdentityLoadSeq, -1);

  nodeCount = 3;
  before = methods.length;
  await instance.loadProviders();
  assert.deepEqual(methods.slice(before), [15, 4, 15]);
  assert.equal(instance.providers[0].nodeCount, 3);
  assert.deepEqual(instance.providerRuntimeIdentity, kernel);
  assert.equal(instance.providerIdentityLoadSeq, instance.loadSeq);
  const reloadedItem = instance.providers[0];

  // Same UID reload changing configVersion but keeping revision/token must also invalidate.
  kernel = { ...kernel, configVersion: 'v1-r2' };
  before = methods.length;
  await instance.updateProvider(reloadedItem);
  assert.deepEqual(methods.slice(before), [15]);
  assert.equal(updates, 0);
  assert.deepEqual(toasts, []);
  assert.deepEqual(instance.providers, []);
  assert.equal(instance.providerRuntimeIdentity, null);
  assert.equal(instance.providerIdentityLoadSeq, -1);

  // Restore identity, then rotate to a different profile after the list was loaded.
  kernel = snapshotKernelA;
  await instance.loadProviders();
  assert.equal(instance.providers.length, 1);
  kernel = snapshotKernelB;
  before = methods.length;
  await instance.updateProvider(instance.providers[0]);
  assert.deepEqual(methods.slice(before), [15]);
  assert.equal(updates, 0);
  assert.deepEqual(toasts, []);
  assert.deepEqual(instance.providers, [], 'post-load profile rotation revokes visible rows');
  assert.equal(instance.providerRuntimeIdentity, null);
  assert.equal(instance.providerIdentityLoadSeq, -1);
  assert.equal(instance.updatingName, '');
});

test('provider snapshot: A to B to A switches ignore delayed B rows and publish only the latest A list', async () => {
  const { client, pending } = createManualClient();
  const { instance, toasts } = createSectionHarness(client, 'profile-a');
  instance.alive = true;
  const events = recordProviderAssignments(instance);

  const initial = instance.loadProviders();
  let request = nextRpc(pending, 15);
  request.resolve(JSON.stringify(snapshotKernelA));
  await flushMicrotasks();
  request = nextRpc(pending, 4);
  request.resolve(providerList('A-initial', 1));
  await flushMicrotasks();
  request = nextRpc(pending, 15);
  request.resolve(JSON.stringify(snapshotKernelA));
  await initial;
  assert.deepEqual(instance.providers.map((item) => item.name), ['A-initial']);
  assert.deepEqual(instance.providerRuntimeIdentity, snapshotKernelA);

  // Switch to B: the synchronous profile change clears rows/binding and starts a B load.
  instance.currentProfileUid = 'profile-b';
  instance.onProfileChanged();
  assert.deepEqual(instance.providers, []);
  assert.equal(instance.providerRuntimeIdentity, null);
  let bIdentity = nextRpc(pending, 15);
  bIdentity.resolve(JSON.stringify(snapshotKernelB));
  await flushMicrotasks();
  const delayedBList = nextRpc(pending, 4);

  // Switch back to A before B's list returns.
  instance.currentProfileUid = 'profile-a';
  instance.onProfileChanged();
  assert.deepEqual(instance.providers, []);
  assert.equal(instance.providerRuntimeIdentity, null);
  const aIdentity = nextRpc(pending, 15);

  // Delayed B list arrives while A's identity query is still pending: it must neither publish nor clear.
  delayedBList.resolve(providerList('B-display', 2));
  await flushMicrotasks();
  assert.deepEqual(instance.providers, []);
  assert.equal(instance.providerRuntimeIdentity, null);
  assert.deepEqual(pending, [], 'delayed B list must not issue a confirmation RPC');

  aIdentity.resolve(JSON.stringify(snapshotKernelA));
  await flushMicrotasks();
  const aList = nextRpc(pending, 4);
  aList.resolve(providerList('A-recovered', 2));
  await flushMicrotasks();
  const aConfirm = nextRpc(pending, 15);
  aConfirm.resolve(JSON.stringify(snapshotKernelA));
  await flushMicrotasks();

  assert.equal(pending.length, 0);
  assert.deepEqual(instance.providers.map((item) => item.name), ['A-recovered']);
  assert.equal(instance.providers[0].nodeCount, 2);
  assert.deepEqual(instance.providerRuntimeIdentity, snapshotKernelA);
  assert.equal(instance.providerIdentityLoadSeq, instance.loadSeq);
  assert.deepEqual(toasts, []);
  const nonEmpty = events.filter((event) => event.names.length > 0);
  assert.ok(nonEmpty.some((event) => event.names[0] === 'A-initial'));
  assert.ok(nonEmpty.some((event) => event.names[0] === 'A-recovered'));
  assert.ok(nonEmpty.every((event) => event.names[0].startsWith('A-')), 'B rows are never assigned');
  assert.ok(nonEmpty.some((event) => event.names[0] === 'A-recovered' && event.boundProfile === 'profile-a'));
});

test('provider snapshot: out-of-order same-profile list responses cannot overwrite newer published rows', async () => {
  const { client, pending } = createManualClient();
  const { instance } = createSectionHarness(client, 'profile-a');
  instance.alive = true;
  const events = recordProviderAssignments(instance);

  const initial = instance.loadProviders();
  let request = nextRpc(pending, 15);
  request.resolve(JSON.stringify(snapshotKernelA));
  await flushMicrotasks();
  request = nextRpc(pending, 4);
  request.resolve(providerList('A-initial', 1));
  await flushMicrotasks();
  request = nextRpc(pending, 15);
  request.resolve(JSON.stringify(snapshotKernelA));
  await initial;

  // Older load reaches its list RPC first but remains pending.
  const olderLoad = instance.loadProviders();
  request = nextRpc(pending, 15);
  request.resolve(JSON.stringify(snapshotKernelA));
  await flushMicrotasks();
  const olderList = nextRpc(pending, 4);

  // Newer load completes fully and publishes.
  const newerLoad = instance.loadProviders();
  assert.deepEqual(instance.providers, []);
  assert.equal(instance.providerRuntimeIdentity, null);
  request = nextRpc(pending, 15);
  request.resolve(JSON.stringify(snapshotKernelA));
  await flushMicrotasks();
  const newerList = nextRpc(pending, 4);
  newerList.resolve(providerList('A-new', 2));
  await flushMicrotasks();
  request = nextRpc(pending, 15);
  request.resolve(JSON.stringify(snapshotKernelA));
  await newerLoad;
  assert.deepEqual(instance.providers.map((item) => item.name), ['A-new']);
  assert.equal(instance.providers[0].nodeCount, 2);
  const publishedSeq = instance.providerIdentityLoadSeq;
  assert.equal(publishedSeq, instance.loadSeq);

  // The older list returns late with stale rows; it must not confirm or overwrite.
  olderList.resolve(providerList('A-old', 7));
  await flushMicrotasks();
  await olderLoad;
  assert.equal(pending.length, 0, 'stale load must not issue a confirmation RPC');
  assert.deepEqual(instance.providers.map((item) => item.name), ['A-new']);
  assert.equal(instance.providers[0].nodeCount, 2);
  assert.deepEqual(instance.providerRuntimeIdentity, snapshotKernelA);
  assert.equal(instance.providerIdentityLoadSeq, publishedSeq);
  assert.equal(instance.providerIdentityLoadSeq, instance.loadSeq);
  const nonEmpty = events.filter((event) => event.names.length > 0);
  assert.ok(nonEmpty.every((event) => event.names[0] !== 'A-old'), 'stale rows are never assigned');
  assert.ok(nonEmpty.some((event) => event.names[0] === 'A-new'));
});
test('provider snapshot: disconnect, background tab, and destruction revoke rows and suppress late load publish', async () => {
  for (const variant of ['disconnect', 'background', 'destroy']) {
    let updates = 0;
    const client = {
      state: 'connected',
      getState() { return this.state; },
      async request(method) {
        if (method === 4) return providerList('A-display', 1);
        if (method === 15) return JSON.stringify(snapshotKernelA);
        if (method === 7) { updates++; return '{"status":"ok"}'; }
        throw new Error('unexpected RPC ' + method);
      }
    };
    const { instance, toasts, ClashClientState } = createSectionHarness(client, 'profile-a');
    instance.aboutToAppear();
    await instance.loadProviders();
    assert.equal(instance.providers[0].name, 'A-display');
    assert.deepEqual(instance.providerRuntimeIdentity, snapshotKernelA);
    assert.equal(instance.providerIdentityLoadSeq, instance.loadSeq);
    const displayed = instance.providers[0];

    if (variant === 'disconnect') {
      client.state = ClashClientState.Disconnected;
      await instance.updateProvider(displayed);
      assert.equal(updates, 0, 'disconnect blocks update before RPC');
      assert.deepEqual(toasts, []);
      assert.deepEqual(instance.providers, [], 'disconnect revokes stale display');
      assert.equal(instance.providerRuntimeIdentity, null);
      assert.equal(instance.providerIdentityLoadSeq, -1);
      assert.equal(instance.updatingName, '');
    } else if (variant === 'background') {
      instance.active = false;
      instance.onActiveChanged();
      assert.deepEqual(instance.providers, [], 'background revokes stale display synchronously');
      assert.equal(instance.providerRuntimeIdentity, null);
      assert.equal(instance.providerIdentityLoadSeq, -1);
      assert.equal(instance.updatingName, '');
      await instance.updateProvider(displayed);
      assert.equal(updates, 0, 'background tab blocks update before RPC');
      assert.deepEqual(toasts, []);
      assert.deepEqual(instance.providers, []);
      assert.equal(instance.providerRuntimeIdentity, null);

      instance.active = true;
      instance.onActiveChanged();
      await flushMicrotasks();
      assert.equal(instance.providers.length, 1, 'foregrounding reloads the verified list');
      assert.equal(instance.providers[0].name, 'A-display');
      assert.deepEqual(instance.providerRuntimeIdentity, snapshotKernelA);
      assert.equal(instance.providerIdentityLoadSeq, instance.loadSeq);
    } else {
      instance.aboutToDisappear();
      assert.equal(instance.alive, false);
      assert.deepEqual(instance.providers, [], 'destruction revokes stale display synchronously');
      assert.equal(instance.providerRuntimeIdentity, null);
      assert.equal(instance.providerIdentityLoadSeq, -1);
      await instance.updateProvider(displayed);
      assert.equal(updates, 0, 'destroyed component cannot update');
      assert.deepEqual(toasts, []);
      assert.deepEqual(instance.providers, []);
      assert.equal(instance.providerRuntimeIdentity, null);
    }

    // A load whose identity response arrives after invalidation must not query the list or publish.
    const manual = createManualClient();
    const { instance: lateInstance } = createSectionHarness(manual.client, 'profile-a');
    lateInstance.alive = true;
    const lateLoad = lateInstance.loadProviders();
    const lateIdentity = nextRpc(manual.pending, 15);
    if (variant === 'disconnect') {
      manual.client.state = 'disconnected';
    } else if (variant === 'background') {
      lateInstance.active = false;
      lateInstance.onActiveChanged();
    } else {
      lateInstance.aboutToDisappear();
    }
    lateIdentity.resolve(JSON.stringify(snapshotKernelA));
    await flushMicrotasks();
    await lateLoad;
    assert.equal(manual.pending.length, 0, variant + ': invalidated load stops before QueryProviders');
    assert.deepEqual(lateInstance.providers, [], variant + ': late load must not publish');
    assert.equal(lateInstance.providerRuntimeIdentity, null, variant);
    assert.equal(lateInstance.providerIdentityLoadSeq, -1, variant);

    if (variant === 'background') {
      lateInstance.active = true;
      lateInstance.onActiveChanged();
      let request = nextRpc(manual.pending, 15);
      request.resolve(JSON.stringify(snapshotKernelA));
      await flushMicrotasks();
      request = nextRpc(manual.pending, 4);
      request.resolve(providerList('A-recovered', 2));
      await flushMicrotasks();
      request = nextRpc(manual.pending, 15);
      request.resolve(JSON.stringify(snapshotKernelA));
      await flushMicrotasks();
      assert.equal(manual.pending.length, 0);
      assert.deepEqual(lateInstance.providers.map((item) => item.name), ['A-recovered']);
      assert.equal(lateInstance.providers[0].nodeCount, 2);
      assert.deepEqual(lateInstance.providerRuntimeIdentity, snapshotKernelA);
      assert.equal(lateInstance.providerIdentityLoadSeq, lateInstance.loadSeq);
    }
  }
});

test('provider snapshot: same-name provider on another profile cannot receive or clear a stale update result', async () => {
  for (const outcome of ['success', 'failure']) {
    const pendingUpdate = deferred();
    let identity = snapshotKernelA;
    let list = providerList('shared', 1);
    let updateCalls = 0;
    const client = {
      getState() { return 'connected'; },
      request(method) {
        if (method === 15) return Promise.resolve(JSON.stringify(identity));
        if (method === 4) return Promise.resolve(list);
        if (method === 7) { updateCalls++; return pendingUpdate.promise; }
        return Promise.resolve('');
      }
    };
    const { instance, updatedCalls, toasts } = createSectionHarness(client, 'profile-a');
    instance.alive = true;
    const events = recordProviderAssignments(instance);
    await instance.loadProviders();
    assert.equal(instance.providers[0].name, 'shared');
    assert.equal(instance.providers[0].nodeCount, 1);
    assert.deepEqual(instance.providerRuntimeIdentity, snapshotKernelA);
    const staleItem = instance.providers[0];

    const updating = instance.updateProvider(staleItem);
    await flushMicrotasks();
    assert.equal(updateCalls, 1);
    assert.equal(instance.updatingName, 'shared');

    // Same-named provider on profile B loads while profile A's update RPC is still pending.
    identity = snapshotKernelB;
    list = providerList('shared', 3);
    instance.currentProfileUid = 'profile-b';
    instance.onProfileChanged();
    assert.deepEqual(instance.providers, [], 'profile switch revokes A rows synchronously');
    assert.equal(instance.providerRuntimeIdentity, null);
    await instance.loadProviders();
    assert.equal(instance.providers[0].name, 'shared');
    assert.equal(instance.providers[0].nodeCount, 3);
    assert.deepEqual(instance.providerRuntimeIdentity, snapshotKernelB);
    const boundSeq = instance.providerIdentityLoadSeq;
    assert.equal(boundSeq, instance.loadSeq);

    if (outcome === 'success') pendingUpdate.resolve('{"status":"ok"}');
    else pendingUpdate.reject(new Error('old profile failed'));
    await updating;

    assert.equal(instance.updatingName, '');
    assert.equal(instance.providers.length, 1);
    assert.equal(instance.providers[0].name, 'shared');
    assert.equal(instance.providers[0].nodeCount, 3, 'stale A update must not clear or revert B rows');
    assert.deepEqual(instance.providerRuntimeIdentity, snapshotKernelB);
    assert.equal(instance.providerIdentityLoadSeq, boundSeq);
    assert.equal(instance.loadSeq, boundSeq);
    assert.deepEqual(updatedCalls, [], 'stale A update must not trigger B callbacks');
    assert.deepEqual(toasts, [], 'stale A update must not toast on B');
    const published = events.filter((event) => event.names.length > 0);
    assert.ok(published.some((event) => event.boundProfile === 'profile-b'));
    for (const event of published) {
      assert.deepEqual(event.names, ['shared']);
      assert.equal(event.boundSeq, event.loadSeq);
      assert.equal(event.boundProfile, event.pageProfile);
    }
  }
});

test('provider snapshot: a stale refresh returning late cannot clear the rows and binding published by an update', async () => {
  const { client, pending } = createManualClient();
  const { instance, updatedCalls, toasts } = createSectionHarness(client, 'profile-a');
  instance.alive = true;
  const events = recordProviderAssignments(instance);

  const initial = instance.loadProviders();
  let request = nextRpc(pending, 15);
  request.resolve(JSON.stringify(snapshotKernelA));
  await flushMicrotasks();
  request = nextRpc(pending, 4);
  request.resolve(providerList('shared', 1));
  await flushMicrotasks();
  request = nextRpc(pending, 15);
  request.resolve(JSON.stringify(snapshotKernelA));
  await initial;
  assert.equal(instance.providers[0].nodeCount, 1);
  assert.deepEqual(instance.providerRuntimeIdentity, snapshotKernelA);
  const displayed = instance.providers[0];

  const updating = instance.updateProvider(displayed);
  await flushMicrotasks();
  const preflight = nextRpc(pending, 15);
  preflight.resolve(JSON.stringify(snapshotKernelA));
  await flushMicrotasks();
  const updateRpc = nextRpc(pending, 7);
  assert.deepEqual(updateRpc.params, ['shared', JSON.stringify(snapshotKernelA)]);

  // A refresh begins while UpdateProvider is pending: it clears old rows and awaits identity/list.
  const staleLoad = instance.loadProviders();
  assert.deepEqual(instance.providers, []);
  assert.equal(instance.providerRuntimeIdentity, null);
  const staleIdentity = nextRpc(pending, 15);
  staleIdentity.resolve(JSON.stringify(snapshotKernelA));
  await flushMicrotasks();
  const staleList = nextRpc(pending, 4);

  // UpdateProvider succeeds and its post-update refresh publishes the new list.
  updateRpc.resolve('{"status":"ok"}');
  await flushMicrotasks();
  const postConfirm = nextRpc(pending, 15);
  postConfirm.resolve(JSON.stringify(snapshotKernelA));
  await flushMicrotasks();
  const refreshIdentity = nextRpc(pending, 15);
  refreshIdentity.resolve(JSON.stringify(snapshotKernelA));
  await flushMicrotasks();
  const refreshList = lastRpc(pending, 4);
  refreshList.resolve(providerList('shared', 2));
  await flushMicrotasks();
  const refreshConfirm = nextRpc(pending, 15);
  refreshConfirm.resolve(JSON.stringify(snapshotKernelA));
  await flushMicrotasks();
  await updating;

  assert.equal(instance.providers[0].name, 'shared');
  assert.equal(instance.providers[0].nodeCount, 2);
  assert.deepEqual(instance.providerRuntimeIdentity, snapshotKernelA);
  const publishedSeq = instance.providerIdentityLoadSeq;
  assert.equal(publishedSeq, instance.loadSeq);
  assert.deepEqual(updatedCalls, ['profile-a']);
  assert.deepEqual(toasts, ['config_provider_updated:shared'], 'update fires one normal toast');

  // The earlier refresh's old list arrives last: it must not clear or overwrite published rows.
  staleList.resolve(providerList('shared', 9));
  await flushMicrotasks();
  await staleLoad;
  assert.equal(pending.length, 0, 'stale refresh must not issue confirmation RPC');
  assert.equal(instance.providers.length, 1);
  assert.equal(instance.providers[0].name, 'shared');
  assert.equal(instance.providers[0].nodeCount, 2, 'stale refresh cannot overwrite update-published rows');
  assert.deepEqual(instance.providerRuntimeIdentity, snapshotKernelA);
  assert.equal(instance.providerIdentityLoadSeq, publishedSeq);
  assert.equal(instance.loadSeq, publishedSeq);
  assert.equal(instance.updatingName, '');
  const published = events.filter((event) => event.names.length > 0);
  assert.ok(published.length >= 2);
  assert.ok(published.every((event) => event.names[0] === 'shared' && event.boundProfile === 'profile-a'));
  assert.ok(published.every((event) => event.boundSeq === event.loadSeq));
});
