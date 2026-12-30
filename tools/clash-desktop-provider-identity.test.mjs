import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';

const read = (name) => readFileSync(new URL('../entry/src/main/ets/' + name, import.meta.url), 'utf8');
const stripDecorators = (source) => source.replace(/@[A-Za-z_$][\w$]*(?:\([^)]*\))?[ \t]*/g, '');
const flush = async (rounds = 16) => {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
};
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};
const waitFor = async (predicate, label) => {
  for (let i = 0; i < 120; i++) {
    if (predicate()) return;
    await flush(1);
  }
  throw new Error('timed out waiting for ' + label);
};

function loadDesktopClass(bindings) {
  let source = read('desktop/ProxyPage.ets').replace(/^import[\s\S]*?;\n/gm, '');
  const cut = source.indexOf('  @Builder\n  private ');
  assert.ok(cut > 0, 'expected builder marker');
  let code = stripDecorators(source.slice(0, cut)).replace('export struct ProxyPage {', 'class ProxyPage {') + '\n}\n';
  code = stripTypeScriptTypes(code);
  return new Function(...Object.keys(bindings), code + '\nreturn ProxyPage;')(...Object.values(bindings));
}

function loadIdentityHelpers() {
  const source = read('service/ExternalProvider.ets');
  const start = source.indexOf('export function parseProviderRuntimeIdentity');
  const end = source.indexOf('export async function queryProviderRuntimeIdentity');
  assert.ok(start > 0 && end > start, 'identity helpers exist');
  const body = stripTypeScriptTypes(source.slice(start, end).replace(/export /g, ''));
  return new Function(body + '\nreturn { parseProviderRuntimeIdentity, sameProviderRuntimeIdentity };')();
}

const identityHelpers = loadIdentityHelpers();
const providerList = (...items) => JSON.stringify(items.map((item) => typeof item === 'string'
  ? { name: item, type: 'proxy', vehicleType: 'HTTP', proxies: ['n1'], updatedAt: '2025-01-01T00:00:00Z' }
  : { type: 'proxy', vehicleType: 'HTTP', proxies: ['n1'], updatedAt: '2025-01-01T00:00:00Z', ...item }));

function makeDesktopVM() {
  return {
    groups: [],
    proxies: {},
    mode: 'rule',
    loading: false,
    error: '',
    hasProfile: true,
    waitingForCore: false,
    profileKey: 'profile-1',
    profileCacheKey: 'key-1',
    expanded: new Set(),
    testing: new Set(),
    testingGroups: new Set(),
    onChange: null,
    refreshCalls: [],
    cancelRefreshCalls: 0,
    cancelDelayCalls: 0,
    updateProviderCalls: [],
    updateProviderImpl: null,
    setModeImpl: null,
    storageKeyFor(name, groupName) { return groupName ? groupName + '/' + name : name; },
    async refresh(context, silent, allowRetry) {
      this.refreshCalls.push({ context, silent, allowRetry });
      if (this.refreshImpl) return await this.refreshImpl();
    },
    cancelRefresh() { this.cancelRefreshCalls++; },
    cancelDelayTests() {
      this.cancelDelayCalls++;
      this.testing.clear();
      this.testingGroups.clear();
    },
    ensureDefaultExpanded() {},
    canProbe() { return true; },
    delayDisplay() { return { state: 'unknown', value: -1 }; },
    toggleGroup(name) {
      if (this.expanded.has(name)) this.expanded.delete(name);
      else this.expanded.add(name);
    },
    async testDelay() { return 77; },
    async testGroup() { return {}; },
    async selectProxy() {},
    async setMode(target) {
      if (this.setModeImpl) return await this.setModeImpl(target);
      this.mode = target;
    },
    async updateProvider(name) {
      this.updateProviderCalls.push(name);
      if (this.updateProviderImpl) return await this.updateProviderImpl(name);
      return true;
    },
    notify() { if (typeof this.onChange === 'function') this.onChange(); }
  };
}

function createDesktop() {
  let vmRef = null;
  const env = {
    requests: [],
    identity: null,
    clientState: 1,
    clientListeners: new Set(),
    coreListeners: new Set(),
    coreSnapshot: { phase: 'connected', connections: 0, currentNode: '' },
    providerRaw: providerList('SubA'),
    viewsAssignments: [],
    bindingAssignments: []
  };
  env.currentIdentity = () => ({
    profileId: vmRef.profileKey,
    configVersion: vmRef.profileCacheKey,
    configRevision: 0,
    runtimeToken: 'runtime-1'
  });
  const identityRaw = () => {
    const value = typeof env.identity === 'function' ? env.identity() : (env.identity || env.currentIdentity());
    return JSON.stringify(value);
  };
  const defaultRequest = async (method, params, timeout) => {
    if (method === 1) return identityRaw();
    if (method === 4) return env.providerRaw;
    throw new Error('unexpected RPC method ' + method);
  };
  env.defaultRequest = defaultRequest;
  env.requestImpl = defaultRequest;
  const client = {
    getState: () => env.clientState,
    onStateChange(listener) { env.clientListeners.add(listener); },
    offStateChange(listener) { env.clientListeners.delete(listener); },
    async request(method, params, timeout) {
      const call = { method, params: Array.from(params || []), timeout, index: env.requests.length };
      env.requests.push(call);
      return await env.requestImpl(method, params, timeout, call);
    }
  };
  const desktopCore = {
    state: () => ({ ...env.coreSnapshot }),
    isBusy: () => false,
    subscribe(listener) { env.coreListeners.add(listener); },
    unsubscribe(listener) { env.coreListeners.delete(listener); }
  };
  const bindings = {
    ClashClient: { getInstance: () => client },
    ClashClientState: { Connected: 1 },
    RpcMethod: { QueryTunnelState: 1, QueryProviders: 4 },
    parseProviderRuntimeIdentity: identityHelpers.parseProviderRuntimeIdentity,
    sameProviderRuntimeIdentity: identityHelpers.sameProviderRuntimeIdentity,
    L: (lang, zh, en) => zh,
    modeLabel: (mode) => mode,
    formatBytes: (value) => value + 'B',
    formatTime: (value) => String(value),
    displayError: (error) => String(error && error.message ? error.message : error),
    desktopCore,
    MULTIPLE_ACTIVE_EGRESSES: 'multiple',
    ProxyViewModel: class {},
    DELAY_GOOD_MS: 280,
    DELAY_FAIR_MS: 660
  };
  const Page = loadDesktopClass(bindings);
  Page.prototype.getUIContext = () => ({
    getHostContext: () => ({ cacheDir: '/synthetic-cache' }),
    showAlertDialog() {}
  });
  const page = new Page();
  const vm = makeDesktopVM();
  vmRef = vm;
  page.vm = vm;
  page.active = false;
  page.lang = 'zh';
  let viewsValue = page.providerViews;
  Object.defineProperty(page, 'providerViews', {
    configurable: true,
    get() { return viewsValue; },
    set(value) {
      viewsValue = value;
      env.viewsAssignments.push({
        names: (value || []).map((row) => row.name),
        binding: page.providerRuntimeIdentity ? { ...page.providerRuntimeIdentity } : null,
        loaded: page.providerLoaded,
        profileKey: page.providerProfileKey
      });
    }
  });
  let bindingValue = page.providerRuntimeIdentity;
  Object.defineProperty(page, 'providerRuntimeIdentity', {
    configurable: true,
    get() { return bindingValue; },
    set(value) {
      bindingValue = value;
      env.bindingAssignments.push(value ? { ...value } : null);
    }
  });
  const emitClientState = (state) => {
    env.clientState = state;
    for (const listener of Array.from(env.clientListeners)) listener(state);
  };
  const emitCore = (patch) => {
    env.coreSnapshot = { ...env.coreSnapshot, ...patch };
    for (const listener of Array.from(env.coreListeners)) listener(env.coreSnapshot);
  };
  return { page, vm, env, desktopCore, client, emitClientState, emitCore };
}

function startDesktop(t, configure) {
  const f = createDesktop();
  if (configure) configure(f);
  t.after(() => { try { f.page.aboutToDisappear(); } catch (_) {} });
  f.page.active = true;
  f.page.aboutToAppear();
  return f;
}

const methods = (env) => env.requests.map((call) => call.method);
const nonEmptyAssignments = (env) => env.viewsAssignments.filter((entry) => entry.names.length > 0);

test('desktop verified provider load and normal update perform one RPC chain and one success notice', async (t) => {
  const f = startDesktop(t, ({ vm }) => {
    vm.profileKey = 'profile-1';
    vm.profileCacheKey = '';
    vm.refreshImpl = async () => { vm.profileKey = 'pA'; vm.profileCacheKey = 'kA'; vm.error = ''; };
  });
  await flush();
  const { page, vm, env } = f;
  assert.deepEqual(methods(env), [1, 4, 1]);
  assert.deepEqual(env.requests.map((call) => call.timeout), [5000, 8000, 5000]);
  assert.deepEqual(page.providerViews.map((row) => row.name), ['SubA']);
  assert.deepEqual(page.providerRuntimeIdentity, { profileId: 'pA', configVersion: 'kA', configRevision: 0, runtimeToken: 'runtime-1' });
  assert.equal(page.providerLoaded, true);
  assert.equal(page.providerLoading, false);
  assert.equal(page.providerError, '');
  assert.equal(nonEmptyAssignments(env).length, 1);
  assert.notEqual(nonEmptyAssignments(env)[0].binding, null);
  const oldRow = page.providerViews[0];
  const oldToken = oldRow.publicationToken;
  assert.ok(oldToken > 0);
  assert.equal(page.canUpdateProvider(oldRow), true);

  vm.updateProviderImpl = async (name) => {
    env.providerRaw = providerList({ name, proxies: ['n1', 'n2'] });
    return true;
  };
  env.requests.length = 0;
  await page.updateProviderResource(oldRow);
  await flush();
  assert.deepEqual(vm.updateProviderCalls, ['SubA']);
  assert.deepEqual(methods(env), [1, 1, 1, 4, 1]);
  assert.deepEqual(env.requests.map((call) => call.timeout), [5000, 5000, 5000, 8000, 5000]);
  assert.ok(page.actionNotice.includes('资源更新成功') && page.actionNotice.includes('SubA'));
  assert.equal(page.actionError, '');
  assert.equal(page.updatingProvider, '');
  assert.equal(page.providerViews[0].nodeCountText, '2');
  assert.ok(page.providerViews[0].publicationToken > oldToken);
  assert.equal(page.providerViews[0] !== oldRow, true);
  assert.equal(page.canUpdateProvider(oldRow), false, 'old row publication token cannot update');
  assert.equal(page.canUpdateProvider(page.providerViews[0]), true);
  assert.deepEqual(page.providerRuntimeIdentity, { profileId: 'pA', configVersion: 'kA', configRevision: 0, runtimeToken: 'runtime-1' });
});

test('desktop provider load fails closed on invalid or mismatched preflight identity without QueryProviders', async () => {
  const cases = [
    '',
    '{}',
    '{"profileId":"pA","configVersion":"kA","configRevision":0}',
    JSON.stringify({ profileId: 'other', configVersion: 'kA', configRevision: 0, runtimeToken: 'runtime-1' }),
    JSON.stringify({ profileId: 'pA', configVersion: 'other', configRevision: 0, runtimeToken: 'runtime-1' })
  ];
  for (const raw of cases) {
    const f = createDesktop();
    f.vm.refreshImpl = async () => { f.vm.profileKey = 'pA'; f.vm.profileCacheKey = 'kA'; };
    f.env.providerRaw = providerList('WrongList');
    f.env.requestImpl = async (method) => {
      if (method === 1) return raw;
      if (method === 4) return f.env.providerRaw;
      return '';
    };
    f.page.active = true;
    f.page.aboutToAppear();
    await flush();
    assert.deepEqual(methods(f.env), [1], 'no QueryProviders for ' + raw);
    assert.deepEqual(f.page.providerViews, []);
    assert.equal(f.page.providerRuntimeIdentity, null);
    assert.equal(f.page.providerLoaded, false);
    assert.equal(f.page.providerLoading, false);
    assert.ok(f.page.providerError.length > 0);
    assert.equal(nonEmptyAssignments(f.env).length, 0);
    const forged = { name: 'WrongList', kind: 'proxy', vehicle: 'HTTP', nodeCountText: '1', updatedText: '', trafficText: '', publicationToken: 1 };
    assert.equal(f.page.canUpdateProvider(forged), false);
    await f.page.updateProviderResource(forged);
    assert.equal(f.vm.updateProviderCalls.length, 0);
    assert.deepEqual(methods(f.env), [1]);
    f.page.aboutToDisappear();
  }
});

test('desktop provider load rejects identity rotation between QueryProviders and post verification then recovers', async () => {
  const f = createDesktop();
  f.vm.refreshImpl = async () => { f.vm.profileKey = 'pA'; f.vm.profileCacheKey = 'kA'; };
  let tunnelCalls = 0;
  f.env.requestImpl = async (method) => {
    if (method === 1) {
      tunnelCalls++;
      return JSON.stringify({
        profileId: 'pA', configVersion: 'kA', configRevision: 0,
        runtimeToken: tunnelCalls === 1 ? 'runtime-1' : 'runtime-rotated'
      });
    }
    if (method === 4) return providerList('ListA');
    return '';
  };
  f.page.active = true;
  f.page.aboutToAppear();
  await flush();
  assert.deepEqual(methods(f.env), [1, 4, 1]);
  assert.deepEqual(f.page.providerViews, []);
  assert.equal(f.page.providerRuntimeIdentity, null);
  assert.equal(f.page.providerLoaded, false);
  assert.equal(f.page.providerLoading, false);
  assert.ok(f.page.providerError.includes('读取期间'));
  assert.equal(nonEmptyAssignments(f.env).length, 0);

  f.env.requestImpl = f.env.defaultRequest;
  f.env.providerRaw = providerList('Recovered');
  await f.page.loadProviders();
  await flush();
  assert.deepEqual(f.page.providerViews.map((row) => row.name), ['Recovered']);
  assert.equal(f.page.providerRuntimeIdentity.runtimeToken, 'runtime-1');
  assert.equal(f.page.canUpdateProvider(f.page.providerViews[0]), true);
  f.page.aboutToDisappear();
});

test('desktop before-load and during-load profile switches never display stale providers', async () => {
  const before = createDesktop();
  const refreshGates = [];
  let refreshCalls = 0;
  before.vm.refreshImpl = () => {
    const index = refreshCalls++;
    const gate = deferred();
    refreshGates[index] = gate;
    return gate.promise.then(() => {
      if (index === 0) { before.vm.profileKey = 'pA'; before.vm.profileCacheKey = 'kA'; }
      else { before.vm.profileKey = 'pB'; before.vm.profileCacheKey = 'kB'; }
    });
  };
  before.env.providerRaw = providerList('SubA');
  before.page.active = true;
  before.page.aboutToAppear();
  await flush();
  assert.equal(refreshCalls, 1);
  assert.deepEqual(methods(before.env), []);
  before.page.handleProfileChange();
  assert.equal(before.page.providerViews.length, 0);
  refreshGates[0].resolve();
  await flush();
  assert.equal(refreshCalls, 2);
  assert.deepEqual(before.env.providerViews || before.page.providerViews, []);
  assert.deepEqual(methods(before.env), []);
  before.env.providerRaw = providerList('SubB');
  refreshGates[1].resolve();
  await flush();
  assert.deepEqual(before.page.providerViews.map((row) => row.name), ['SubB']);
  assert.equal(before.page.providerRuntimeIdentity.profileId, 'pB');
  assert.equal(before.page.providerRuntimeIdentity.configVersion, 'kB');
  assert.deepEqual(nonEmptyAssignments(before.env).map((entry) => entry.names), [['SubB']]);
  before.page.aboutToDisappear();

  const during = createDesktop();
  let phase = 'A';
  const pqGate = deferred();
  during.vm.refreshImpl = async () => {
    if (phase === 'A') { during.vm.profileKey = 'pA'; during.vm.profileCacheKey = 'kA'; }
    else { during.vm.profileKey = 'pB'; during.vm.profileCacheKey = 'kB'; }
  };
  during.env.providerRaw = providerList('SubA');
  let queryProvidersCalls = 0;
  during.env.requestImpl = async (method, params, timeout, call) => {
    if (method === 4) {
      queryProvidersCalls++;
      if (queryProvidersCalls === 1) {
        await pqGate.promise;
        return providerList('SubA');
      }
    }
    return await during.env.defaultRequest(method, params, timeout, call);
  };
  during.page.active = true;
  during.page.aboutToAppear();
  await waitFor(() => queryProvidersCalls === 1, 'first QueryProviders in flight');
  assert.equal(during.page.providerLoading, true);
  assert.deepEqual(during.page.providerViews, []);
  phase = 'B';
  during.env.providerRaw = providerList('SubB');
  during.vm.profileKey = 'pB';
  during.vm.profileCacheKey = 'kB';
  during.page.handleProfileChange();
  await flush();
  assert.deepEqual(during.page.providerViews, []);
  assert.equal(during.page.providerRuntimeIdentity, null);
  assert.deepEqual(methods(during.env), [1, 4], 'B provider load waits for old task/reload boundary');
  pqGate.resolve();
  await flush();
  assert.deepEqual(during.page.providerViews.map((row) => row.name), ['SubB']);
  assert.equal(during.page.providerRuntimeIdentity.profileId, 'pB');
  assert.equal(during.page.providerRuntimeIdentity.configVersion, 'kB');
  assert.deepEqual(methods(during.env), [1, 4, 1, 4, 1]);
  assert.deepEqual(nonEmptyAssignments(during.env).map((entry) => entry.names), [['SubB']]);
  assert.equal(during.page.providerLoading, false);
  during.page.aboutToDisappear();
});

test('desktop out-of-order provider responses cannot overwrite a newer verified publication', async (t) => {
  const f = startDesktop(t, ({ vm }) => {
    vm.profileKey = 'profile-1';
    vm.profileCacheKey = '';
    vm.refreshImpl = async () => { vm.profileKey = 'p1'; vm.profileCacheKey = 'k1'; };
  });
  await flush();
  const { page, env } = f;
  assert.deepEqual(page.providerViews.map((row) => row.name), ['SubA']);
  const gate1 = deferred();
  const gate2 = deferred();
  let providerCalls = 0;
  env.requestImpl = async (method, params, timeout, call) => {
    if (method === 4) {
      providerCalls++;
      const gate = providerCalls === 1 ? gate1 : providerCalls === 2 ? gate2 : null;
      if (gate) {
        await gate.promise;
        return providerList(providerCalls === 1 ? 'OldStale' : 'Newer');
      }
    }
    return await env.defaultRequest(method, params, timeout, call);
  };
  const first = page.loadProvidersOnce();
  await waitFor(() => providerCalls === 1, 'first concurrent QueryProviders');
  const second = page.loadProvidersOnce();
  await waitFor(() => providerCalls === 2, 'second concurrent QueryProviders');
  gate2.resolve();
  await flush();
  assert.deepEqual(page.providerViews.map((row) => row.name), ['Newer']);
  const tokenAfterSecond = page.providerPublicationToken;
  const identityAfterSecond = { ...page.providerRuntimeIdentity };
  const stateCallsAfterSecond = methods(env).filter((method) => method === 1).length;
  gate1.resolve();
  await Promise.all([first, second]);
  await flush();
  assert.deepEqual(page.providerViews.map((row) => row.name), ['Newer'], 'late old response discarded');
  assert.equal(page.providerPublicationToken, tokenAfterSecond);
  assert.deepEqual(page.providerRuntimeIdentity, identityAfterSecond);
  assert.equal(methods(env).filter((method) => method === 1).length, stateCallsAfterSecond, 'stale request does not issue post-verification');
  assert.equal(page.providerLoading, false);
});

test('desktop same-name providers across A to B to A cannot reuse stale update permission and raced B result is discarded', async (t) => {
  let token = 'runtime-A1';
  const f = startDesktop(t, ({ vm, env }) => {
    vm.profileKey = 'profile-1';
    vm.profileCacheKey = '';
    vm.refreshImpl = async () => { vm.profileKey = 'pA'; vm.profileCacheKey = 'kA'; };
    env.identity = () => ({ profileId: vm.profileKey, configVersion: vm.profileCacheKey, configRevision: 0, runtimeToken: token });
    env.providerRaw = providerList({ name: 'Shared', proxies: ['a1'] });
  });
  await flush();
  const { page, vm, env } = f;
  assert.deepEqual(page.providerViews.map((row) => row.name), ['Shared']);
  const oldRowA = page.providerViews[0];
  assert.equal(page.canUpdateProvider(oldRowA), true);

  token = 'runtime-B';
  vm.refreshImpl = async () => { vm.profileKey = 'pB'; vm.profileCacheKey = 'kB'; };
  env.providerRaw = providerList({ name: 'Shared', proxies: ['b1'] });
  page.handleProfileChange();
  assert.deepEqual(page.providerViews, []);
  assert.equal(page.providerRuntimeIdentity, null);
  assert.equal(page.providerLoaded, false);
  assert.equal(page.canUpdateProvider(oldRowA), false);
  await flush();
  assert.deepEqual(page.providerViews.map((row) => row.name), ['Shared']);
  const rowB = page.providerViews[0];
  assert.notEqual(rowB, oldRowA);
  assert.deepEqual(page.providerRuntimeIdentity, { profileId: 'pB', configVersion: 'kB', configRevision: 0, runtimeToken: 'runtime-B' });
  assert.equal(page.canUpdateProvider(oldRowA), false);
  assert.equal(page.canUpdateProvider(rowB), true);
  const requestCount = env.requests.length;
  const updateCount = vm.updateProviderCalls.length;
  await page.updateProviderResource(oldRowA);
  await flush();
  assert.equal(env.requests.length, requestCount, 'stale same-name row sends no preflight RPC');
  assert.equal(vm.updateProviderCalls.length, updateCount, 'stale same-name row sends no UpdateProvider RPC');
  assert.deepEqual(page.providerViews.map((row) => row.name), ['Shared']);

  token = 'runtime-A2';
  vm.refreshImpl = async () => { vm.profileKey = 'pA'; vm.profileCacheKey = 'kA'; };
  env.providerRaw = providerList({ name: 'Shared', proxies: ['a2', 'a3'] });
  page.handleProfileChange();
  await flush();
  assert.equal(page.providerViews.length, 1);
  const rowA2 = page.providerViews[0];
  assert.equal(rowA2.nodeCountText, '2');
  assert.deepEqual(page.providerRuntimeIdentity, { profileId: 'pA', configVersion: 'kA', configRevision: 0, runtimeToken: 'runtime-A2' });
  assert.equal(page.canUpdateProvider(oldRowA), false);
  assert.equal(page.canUpdateProvider(rowB), false);
  assert.equal(page.canUpdateProvider(rowA2), true);

  // A (runtime-A2) -> B pending provider query -> back to A before B returns.
  const bGate = deferred();
  const baseRequest = env.requestImpl;
  let gatedCalls = 0;
  env.requestImpl = async (method, params, timeout, call) => {
    if (method === 4) {
      gatedCalls++;
      if (gatedCalls === 1) {
        await bGate.promise;
        return providerList('B-Late');
      }
    }
    return await baseRequest(method, params, timeout, call);
  };
  const assignmentsBeforeRace = env.viewsAssignments.length;
  token = 'runtime-B2';
  vm.refreshImpl = async () => { vm.profileKey = 'pB'; vm.profileCacheKey = 'kB'; };
  page.handleProfileChange();
  await waitFor(() => gatedCalls === 1, 'B provider query pending');
  assert.deepEqual(page.providerViews, []);
  assert.equal(page.providerRuntimeIdentity, null);
  assert.deepEqual(methods(env).slice(-2), [1, 4]);
  token = 'runtime-A3';
  vm.refreshImpl = async () => { vm.profileKey = 'pA'; vm.profileCacheKey = 'kA'; };
  env.providerRaw = providerList('A-Return');
  page.handleProfileChange();
  await flush();
  assert.deepEqual(page.providerViews, [], 'still waiting on stale B task before returning to A');
  assert.equal(page.providerRuntimeIdentity, null);
  bGate.resolve();
  await flush();
  assert.deepEqual(page.providerViews.map((row) => row.name), ['A-Return']);
  assert.deepEqual(page.providerRuntimeIdentity, { profileId: 'pA', configVersion: 'kA', configRevision: 0, runtimeToken: 'runtime-A3' });
  const raceAssignments = env.viewsAssignments.slice(assignmentsBeforeRace).filter((entry) => entry.names.length > 0);
  assert.deepEqual(raceAssignments.map((entry) => entry.names), [['A-Return']]);
  assert.equal(raceAssignments.every((entry) => entry.binding !== null && entry.binding.runtimeToken === 'runtime-A3'), true);
  assert.equal(page.providerLoading, false);
});

test('desktop same-UID reload and mode switch revoke publication and old row permissions immediately', async (t) => {
  const f = startDesktop(t, ({ vm }) => {
    vm.profileKey = 'profile-1';
    vm.profileCacheKey = '';
    vm.refreshImpl = async () => { vm.profileKey = 'pA'; vm.profileCacheKey = 'k1'; };
  });
  await flush();
  const { page, vm, env } = f;
  const oldRow = page.providerViews[0];
  assert.equal(page.canUpdateProvider(oldRow), true);
  vm.profileCacheKey = '';
  vm.notify();
  assert.deepEqual(page.providerViews, []);
  assert.equal(page.providerRuntimeIdentity, null);
  assert.equal(page.providerLoaded, false);
  assert.equal(page.canUpdateProvider(oldRow), false);

  vm.profileCacheKey = 'k2';
  env.providerRaw = providerList('SubA2');
  await page.loadProviders();
  await flush();
  assert.deepEqual(page.providerViews.map((row) => row.name), ['SubA2']);
  const newRow = page.providerViews[0];
  assert.deepEqual(page.providerRuntimeIdentity, { profileId: 'pA', configVersion: 'k2', configRevision: 0, runtimeToken: 'runtime-1' });
  assert.ok(newRow.publicationToken > oldRow.publicationToken);
  assert.equal(page.canUpdateProvider(oldRow), false);
  assert.equal(page.canUpdateProvider(newRow), true);

  const modeGate = deferred();
  vm.setModeImpl = async (target) => { vm.mode = target; await modeGate.promise; };
  const modePromise = page.applyMode('global');
  assert.deepEqual(page.providerViews, []);
  assert.equal(page.providerRuntimeIdentity, null);
  assert.equal(page.providerLoaded, false);
  assert.equal(page.canUpdateProvider(newRow), false);
  modeGate.resolve();
  await modePromise;
  await flush();
  assert.deepEqual(page.providerViews, []);
  assert.equal(page.providerRuntimeIdentity, null);
  assert.equal(page.canUpdateProvider(newRow), false);
  await page.loadProviders();
  await flush();
  assert.deepEqual(page.providerViews.map((row) => row.name), ['SubA2']);
  assert.equal(page.canUpdateProvider(page.providerViews[0]), true);
});

test('desktop client disconnection revokes providers and discards an in-flight update result', async (t) => {
  const f = startDesktop(t, ({ vm }) => {
    vm.profileKey = 'profile-1';
    vm.profileCacheKey = '';
    vm.refreshImpl = async () => { vm.profileKey = 'pA'; vm.profileCacheKey = 'kA'; };
  });
  await flush();
  const { page, vm, env, emitClientState } = f;
  assert.deepEqual(page.providerViews.map((row) => row.name), ['SubA']);
  const oldRow = page.providerViews[0];
  assert.equal(env.clientListeners.size, 1);
  emitClientState(0);
  assert.deepEqual(page.providerViews, []);
  assert.equal(page.providerRuntimeIdentity, null);
  assert.equal(page.providerLoaded, false);
  assert.equal(page.canUpdateProvider(oldRow), false);

  emitClientState(1);
  assert.deepEqual(page.providerViews, [], 'reconnect alone does not republish old list');
  await page.loadProviders();
  await flush();
  assert.deepEqual(page.providerViews.map((row) => row.name), ['SubA']);
  const freshRow = page.providerViews[0];

  const updateGate = deferred();
  vm.updateProviderImpl = async () => { await updateGate.promise; return true; };
  env.requests.length = 0;
  const updatePromise = page.updateProviderResource(freshRow);
  await waitFor(() => vm.updateProviderCalls.length === 1, 'in-flight UpdateProvider');
  assert.equal(page.updatingProvider, 'SubA');
  assert.deepEqual(methods(env), [1]);
  emitClientState(0);
  assert.deepEqual(page.providerViews, []);
  assert.equal(page.providerRuntimeIdentity, null);
  assert.equal(page.updatingProvider, '');
  assert.equal(page.canUpdateProvider(freshRow), false);
  updateGate.resolve();
  await updatePromise;
  await flush();
  assert.equal(page.actionNotice, '');
  assert.equal(page.actionError, '');
  assert.equal(methods(env).filter((method) => method === 4).length, 0, 'no provider reload after disconnect');
  assert.deepEqual(page.providerViews, []);
  assert.equal(page.providerRuntimeIdentity, null);
  assert.equal(page.providerLoading, false);
});

test('desktop core disconnect and silent client state change via VM notify revoke publication', async (t) => {
  const f = startDesktop(t, ({ vm }) => {
    vm.profileKey = 'profile-1';
    vm.profileCacheKey = '';
    vm.refreshImpl = async () => { vm.profileKey = 'pA'; vm.profileCacheKey = 'kA'; };
  });
  await flush();
  const { page, vm, env, emitCore } = f;
  const oldRow = page.providerViews[0];
  env.clientState = 0;
  vm.notify();
  assert.deepEqual(page.providerViews, []);
  assert.equal(page.providerRuntimeIdentity, null);
  assert.equal(page.canUpdateProvider(oldRow), false);
  env.clientState = 1;
  await page.loadProviders();
  await flush();
  assert.equal(page.canUpdateProvider(page.providerViews[0]), true);

  const beforeCoreRow = page.providerViews[0];
  emitCore({ phase: 'disconnected', connections: 0, currentNode: '' });
  assert.equal(page.corePhase, 'disconnected');
  assert.deepEqual(page.providerViews, []);
  assert.equal(page.providerRuntimeIdentity, null);
  assert.equal(page.providerLoaded, false);
  assert.equal(page.canUpdateProvider(beforeCoreRow), false);
  emitCore({ phase: 'connected', connections: 0, currentNode: '' });
  assert.deepEqual(page.providerViews, [], 'reconnected core does not restore old rows');
  assert.equal(page.canUpdateProvider(beforeCoreRow), false);
});

test('desktop background tab revokes providers and ignores late load and update results', async (t) => {
  const f = startDesktop(t, ({ vm }) => {
    vm.profileKey = 'profile-1';
    vm.profileCacheKey = '';
    vm.refreshImpl = async () => { vm.profileKey = 'pA'; vm.profileCacheKey = 'kA'; };
  });
  await flush();
  const { page, vm, env } = f;
  const oldRow = page.providerViews[0];
  const loadGate = deferred();
  const baseRequest = env.requestImpl;
  let gatedProviderCalls = 0;
  env.requestImpl = async (method, params, timeout, call) => {
    if (method === 4) {
      gatedProviderCalls++;
      if (gatedProviderCalls === 1) {
        await loadGate.promise;
        return providerList('LateBackground');
      }
    }
    return await baseRequest(method, params, timeout, call);
  };
  env.requests.length = 0;
  const loadPromise = page.loadProviders();
  await waitFor(() => gatedProviderCalls === 1, 'manual provider load in flight');
  assert.equal(page.providerLoading, true);
  assert.equal(page.canUpdateProvider(oldRow), false, 'loading blocks update even while old verified list visible');
  assert.deepEqual(page.providerViews.map((row) => row.name), ['SubA']);
  page.active = false;
  page.handleActiveChange();
  assert.deepEqual(page.providerViews, []);
  assert.equal(page.providerRuntimeIdentity, null);
  assert.equal(page.providerLoading, false);
  assert.equal(page.providerLoaded, false);
  assert.equal(page.canUpdateProvider(oldRow), false);
  loadGate.resolve();
  await loadPromise;
  await flush();
  assert.deepEqual(page.providerViews, []);
  assert.equal(page.providerRuntimeIdentity, null);
  assert.equal(nonEmptyAssignments(env).some((entry) => entry.names.includes('LateBackground')), false);
  assert.equal(page.providerLoading, false);

  env.requestImpl = baseRequest;
  env.providerRaw = providerList('Restored');
  page.active = true;
  page.handleActiveChange();
  await flush();
  assert.deepEqual(page.providerViews.map((row) => row.name), ['Restored']);
  assert.equal(page.providerRuntimeIdentity.profileId, 'pA');
  const restoredRow = page.providerViews[0];
  assert.equal(page.canUpdateProvider(restoredRow), true);

  const updateGate = deferred();
  vm.updateProviderImpl = async () => { await updateGate.promise; return true; };
  env.requests.length = 0;
  const updatePromise = page.updateProviderResource(restoredRow);
  await waitFor(() => vm.updateProviderCalls.length === 1, 'backgrounded update in flight');
  page.active = false;
  page.handleActiveChange();
  assert.deepEqual(page.providerViews, []);
  assert.equal(page.providerRuntimeIdentity, null);
  assert.equal(page.updatingProvider, '');
  assert.equal(page.canUpdateProvider(restoredRow), false);
  updateGate.resolve();
  await updatePromise;
  await flush();
  assert.equal(page.actionNotice, '');
  assert.equal(methods(env).filter((method) => method === 4).length, 0);
  assert.deepEqual(page.providerViews, []);
  assert.equal(page.providerRuntimeIdentity, null);
});

test('desktop destroy revokes providers, unsubscribes listeners and ignores late load and update', async () => {
  const f = createDesktop();
  f.vm.refreshImpl = async () => { f.vm.profileKey = 'pA'; f.vm.profileCacheKey = 'kA'; };
  const gate = deferred();
  let gated = 0;
  f.env.requestImpl = async (method, params, timeout, call) => {
    if (method === 4) {
      gated++;
      if (gated === 1) {
        await gate.promise;
        return providerList('LateDestroyed');
      }
    }
    return await f.env.defaultRequest(method, params, timeout, call);
  };
  f.page.active = true;
  f.page.aboutToAppear();
  await waitFor(() => gated === 1, 'initial load before destroy');
  assert.equal(f.page.providerLoading, true);
  assert.equal(f.env.clientListeners.size, 1);
  assert.equal(f.env.coreListeners.size, 1);
  f.page.aboutToDisappear();
  assert.equal(f.page.disposed, true);
  assert.deepEqual(f.page.providerViews, []);
  assert.equal(f.page.providerRuntimeIdentity, null);
  assert.equal(f.page.providerLoading, false);
  assert.equal(f.page.providerLoaded, false);
  assert.equal(f.env.clientListeners.size, 0);
  assert.equal(f.env.coreListeners.size, 0);
  const version = f.page.viewVersion;
  gate.resolve();
  await flush();
  assert.equal(f.page.viewVersion, version);
  assert.deepEqual(f.page.providerViews, []);
  assert.equal(f.page.providerRuntimeIdentity, null);
  assert.equal(f.page.providerTask, null);
  assert.equal(nonEmptyAssignments(f.env).length, 0);

  const g = createDesktop();
  g.vm.refreshImpl = async () => { g.vm.profileKey = 'pA'; g.vm.profileCacheKey = 'kA'; };
  g.page.active = true;
  g.page.aboutToAppear();
  await flush();
  const row = g.page.providerViews[0];
  assert.equal(g.page.canUpdateProvider(row), true);
  const updateGate = deferred();
  g.vm.updateProviderImpl = async () => { await updateGate.promise; return true; };
  g.env.requests.length = 0;
  const updatePromise = g.page.updateProviderResource(row);
  await waitFor(() => g.vm.updateProviderCalls.length === 1, 'update before destroy');
  g.page.aboutToDisappear();
  assert.deepEqual(g.page.providerViews, []);
  assert.equal(g.page.providerRuntimeIdentity, null);
  assert.equal(g.page.updatingProvider, '');
  assert.equal(g.page.canUpdateProvider(row), false);
  const versionAfterDestroy = g.page.viewVersion;
  updateGate.resolve();
  await updatePromise;
  await flush();
  assert.equal(g.page.actionNotice, '');
  assert.equal(g.env.requests.filter((call) => call.method === 4).length, 0);
  assert.deepEqual(g.page.providerViews, []);
  assert.equal(g.page.providerRuntimeIdentity, null);
  assert.equal(g.page.viewVersion, versionAfterDestroy);
});

test('desktop update preflight blocks mismatched or missing kernel identity without UpdateProvider RPC', async (t) => {
  const f = startDesktop(t, ({ vm }) => {
    vm.profileKey = 'profile-1';
    vm.profileCacheKey = '';
    vm.refreshImpl = async () => { vm.profileKey = 'pA'; vm.profileCacheKey = 'kA'; };
  });
  await flush();
  const { page, vm, env } = f;
  const row = page.providerViews[0];
  page.actionNotice = 'stale';
  env.requests.length = 0;
  env.identity = () => ({ profileId: 'pA', configVersion: 'kA', configRevision: 0, runtimeToken: 'runtime-changed' });
  await page.updateProviderResource(row);
  await flush();
  assert.equal(vm.updateProviderCalls.length, 0, 'no UpdateProvider RPC on rotated identity');
  assert.deepEqual(methods(env), [1]);
  assert.equal(env.requests[0].timeout, 5000);
  assert.equal(env.requests.filter((call) => call.method === 4).length, 0);
  assert.deepEqual(page.providerViews, []);
  assert.equal(page.providerRuntimeIdentity, null);
  assert.equal(page.providerLoaded, false);
  assert.equal(page.updatingProvider, '');
  assert.equal(page.actionNotice, '');
  assert.ok(page.actionError.includes('更新前校验失败'));
  assert.equal(page.canUpdateProvider(row), false);

  for (const invalid of ['', '{}', '{"profileId":"pA","configVersion":"kA","configRevision":0}']) {
    const g = createDesktop();
    g.vm.refreshImpl = async () => { g.vm.profileKey = 'pA'; g.vm.profileCacheKey = 'kA'; };
    g.page.active = true;
    g.page.aboutToAppear();
    await flush();
    const gRow = g.page.providerViews[0];
    g.env.requests.length = 0;
    g.env.requestImpl = async (method) => method === 1 ? invalid : g.env.providerRaw;
    await g.page.updateProviderResource(gRow);
    await flush();
    assert.equal(g.vm.updateProviderCalls.length, 0);
    assert.deepEqual(methods(g.env), [1]);
    assert.deepEqual(g.page.providerViews, []);
    assert.equal(g.page.providerRuntimeIdentity, null);
    assert.ok(g.page.actionError.includes('更新前校验失败'));
    g.page.aboutToDisappear();
  }
});

test('desktop update guards unbound/stale rows and preserves verified list for ordinary RPC errors', async (t) => {
  const f = startDesktop(t, ({ vm }) => {
    vm.profileKey = 'profile-1';
    vm.profileCacheKey = '';
    vm.refreshImpl = async () => { vm.profileKey = 'pA'; vm.profileCacheKey = 'kA'; };
  });
  await flush();
  const { page, vm, env } = f;
  const row = page.providerViews[0];
  const staleRow = { ...row, publicationToken: row.publicationToken + 1000 };
  env.requests.length = 0;
  page.actionNotice = 'sentinel';
  await page.updateProviderResource(staleRow);
  assert.equal(env.requests.length, 0);
  assert.equal(vm.updateProviderCalls.length, 0);
  assert.equal(page.actionNotice, 'sentinel');
  page.providerLoading = true;
  await page.updateProviderResource(row);
  page.providerLoading = false;
  assert.equal(env.requests.length, 0);
  assert.equal(vm.updateProviderCalls.length, 0);
  assert.equal(page.canUpdateProvider({ ...row, publicationToken: 0 }), false);

  vm.updateProviderImpl = async () => { throw new Error('provider HTTP 503'); };
  env.requests.length = 0;
  await page.updateProviderResource(row);
  await flush();
  assert.equal(vm.updateProviderCalls.length, 1);
  assert.deepEqual(methods(env), [1]);
  assert.deepEqual(page.providerViews.map((item) => item.name), ['SubA']);
  assert.deepEqual(page.providerRuntimeIdentity, { profileId: 'pA', configVersion: 'kA', configRevision: 0, runtimeToken: 'runtime-1' });
  assert.equal(page.updatingProvider, '');
  assert.equal(page.actionNotice, '');
  assert.ok(page.actionError.includes('更新资源失败') && page.actionError.includes('provider HTTP 503'));
  assert.equal(page.canUpdateProvider(page.providerViews[0]), true);
});

test('desktop update rejects CONFIG_IDENTITY_MISMATCH from VM, post-verify rotation and reload rotation', async (t) => {
  const make = () => startDesktop(t, ({ vm }) => {
    vm.profileKey = 'profile-1';
    vm.profileCacheKey = '';
    vm.refreshImpl = async () => { vm.profileKey = 'pA'; vm.profileCacheKey = 'kA'; };
  });
  const a = make();
  await flush();
  const rowA = a.page.providerViews[0];
  a.vm.updateProviderImpl = async () => { throw new Error('CONFIG_IDENTITY_MISMATCH'); };
  a.env.requests.length = 0;
  await a.page.updateProviderResource(rowA);
  await flush();
  assert.equal(a.vm.updateProviderCalls.length, 1);
  assert.deepEqual(methods(a.env), [1]);
  assert.deepEqual(a.page.providerViews, []);
  assert.equal(a.page.providerRuntimeIdentity, null);
  assert.equal(a.page.updatingProvider, '');
  assert.equal(a.page.actionNotice, '');
  assert.ok(a.page.actionError.includes('更新资源失败') && a.page.actionError.includes('CONFIG_IDENTITY_MISMATCH'));
  assert.equal(a.page.canUpdateProvider(rowA), false);

  const b = make();
  await flush();
  const rowB = b.page.providerViews[0];
  b.vm.updateProviderImpl = async () => true;
  let tunnelCalls = 0;
  b.env.requestImpl = async (method) => {
    if (method === 1) {
      tunnelCalls++;
      return JSON.stringify({
        profileId: 'pA', configVersion: 'kA', configRevision: 0,
        runtimeToken: tunnelCalls === 1 ? 'runtime-1' : 'runtime-2'
      });
    }
    if (method === 4) return b.env.providerRaw;
    return '';
  };
  b.env.requests.length = 0;
  await b.page.updateProviderResource(rowB);
  await flush();
  assert.equal(b.vm.updateProviderCalls.length, 1);
  assert.deepEqual(methods(b.env), [1, 1]);
  assert.deepEqual(b.page.providerViews, []);
  assert.equal(b.page.providerRuntimeIdentity, null);
  assert.equal(b.page.updatingProvider, '');
  assert.equal(b.page.actionNotice, '');
  assert.ok(b.page.actionError.includes('更新后校验失败'));
  assert.equal(b.page.canUpdateProvider(rowB), false);

  const c = make();
  await flush();
  const rowC = c.page.providerViews[0];
  c.vm.updateProviderImpl = async () => true;
  let reloadTunnelCalls = 0;
  c.env.requestImpl = async (method) => {
    if (method === 1) {
      reloadTunnelCalls++;
      return JSON.stringify({
        profileId: 'pA', configVersion: 'kA', configRevision: 0,
        runtimeToken: reloadTunnelCalls <= 2 ? 'runtime-1' : 'runtime-3'
      });
    }
    if (method === 4) return providerList('ReloadFresh');
    return '';
  };
  c.env.requests.length = 0;
  await c.page.updateProviderResource(rowC);
  await flush();
  assert.equal(c.vm.updateProviderCalls.length, 1);
  assert.deepEqual(methods(c.env), [1, 1, 1, 4, 1]);
  assert.deepEqual(c.page.providerViews, []);
  assert.equal(c.page.providerRuntimeIdentity, null);
  assert.equal(c.page.updatingProvider, '');
  assert.equal(c.page.actionNotice, '');
  assert.ok(c.page.actionError.includes('更新回读期间'));
  assert.equal(c.page.canUpdateProvider(rowC), false);
});

test('desktop in-flight update across profile switch cannot show success or overwrite the new profile list', async (t) => {
  const f = startDesktop(t, ({ vm }) => {
    vm.profileKey = 'profile-1';
    vm.profileCacheKey = '';
    vm.refreshImpl = async () => { vm.profileKey = 'pA'; vm.profileCacheKey = 'kA'; };
  });
  await flush();
  const { page, vm, env } = f;
  const oldRow = page.providerViews[0];
  const updateGate = deferred();
  vm.updateProviderImpl = async () => { await updateGate.promise; return true; };
  let targetProfile = 'A';
  vm.refreshImpl = async () => {
    if (targetProfile === 'A') { vm.profileKey = 'pA'; vm.profileCacheKey = 'kA'; }
    else { vm.profileKey = 'pB'; vm.profileCacheKey = 'kB'; }
  };
  const updatePromise = page.updateProviderResource(oldRow);
  await waitFor(() => vm.updateProviderCalls.length === 1, 'update pending before profile switch');
  vm.profileKey = 'pB';
  vm.profileCacheKey = 'kB';
  targetProfile = 'B';
  env.providerRaw = providerList('SubB');
  page.handleProfileChange();
  assert.deepEqual(page.providerViews, []);
  assert.equal(page.providerRuntimeIdentity, null);
  assert.equal(page.updatingProvider, '');
  assert.equal(page.canUpdateProvider(oldRow), false);
  await flush();
  assert.deepEqual(page.providerViews.map((row) => row.name), ['SubB']);
  assert.equal(page.providerRuntimeIdentity.profileId, 'pB');
  assert.equal(page.providerRuntimeIdentity.configVersion, 'kB');
  assert.equal(page.providerViews[0].publicationToken > oldRow.publicationToken, true);
  const newRow = page.providerViews[0];
  const requestsBeforeRelease = env.requests.length;
  updateGate.resolve();
  await updatePromise;
  await flush();
  assert.equal(page.actionNotice, '');
  assert.deepEqual(page.providerViews.map((row) => row.name), ['SubB']);
  assert.deepEqual(page.providerRuntimeIdentity, { profileId: 'pB', configVersion: 'kB', configRevision: 0, runtimeToken: 'runtime-1' });
  assert.equal(page.providerViews[0], newRow);
  assert.equal(page.canUpdateProvider(newRow), true);
  assert.equal(page.canUpdateProvider(oldRow), false);
  assert.equal(env.requests.length, requestsBeforeRelease, 'stale update completion issues no post/preflight RPC');
});
