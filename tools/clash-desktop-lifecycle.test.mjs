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

const proxySource = read('desktop/ProxyPage.ets');
const shellSource = read('pages/DesktopShell.ets');
const entrySource = read('entryability/EntryAbility.ets');
const trafficSource = read('desktop/TrafficPage.ets');

function loadDesktopClass(bindings) {
  let source = proxySource.replace(/^import[\s\S]*?;\n/gm, '');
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
    runtimeToken: 'runtime-1',
    clientState: 1,
    clientListeners: new Set(),
    coreListeners: new Set(),
    coreSnapshot: { phase: 'connected', connections: 0, currentNode: '' },
    providerRaw: providerList('SubA'),
    viewsAssignments: [],
    bindingAssignments: [],
    timers: { nextId: 1, active: new Map(), setCalls: 0, clearCalls: 0 }
  };
  env.currentIdentity = () => ({
    profileId: vmRef.profileKey,
    configVersion: vmRef.profileCacheKey,
    configRevision: 0,
    runtimeToken: env.runtimeToken
  });
  const identityRaw = () => {
    const value = typeof env.identity === 'function' ? env.identity() : (env.identity || env.currentIdentity());
    return JSON.stringify(value);
  };
  env.identityRaw = identityRaw;
  const defaultRequest = async (method) => {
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
  const setIntervalImpl = (fn, ms) => {
    const id = env.timers.nextId++;
    env.timers.active.set(id, { fn, ms });
    env.timers.setCalls++;
    return id;
  };
  const clearIntervalImpl = (id) => {
    env.timers.active.delete(id);
    env.timers.clearCalls++;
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
    DELAY_FAIR_MS: 660,
    setInterval: setIntervalImpl,
    clearInterval: clearIntervalImpl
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
  return { page, vm, env, desktopCore, client };
}

function createAppStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  const listeners = new Map();
  return {
    get(key) { return values.get(key); },
    setOrCreate(key, value) {
      const had = values.has(key);
      const before = values.get(key);
      values.set(key, value);
      if (!had || !Object.is(before, value)) {
        for (const listener of Array.from(listeners.get(key) || [])) listener(value);
      }
      return true;
    },
    subscribe(key, listener) {
      if (!listeners.has(key)) listeners.set(key, new Set());
      listeners.get(key).add(listener);
      return () => { listeners.get(key)?.delete(listener); };
    },
    listenerCount(key) { return listeners.get(key)?.size || 0; }
  };
}

function createEntryHost(storage) {
  const start = entrySource.indexOf('  onForeground(): void {');
  const end = entrySource.indexOf('  /** 主窗口已显示时置顶；', start);
  assert.ok(start > 0 && end > start, 'entry lifecycle methods exist');
  const calls = { pause: 0, resume: 0, refreshAllCards: 0, releaseWarmCore: 0, backgroundKeeper: 0 };
  const autoCheck = {
    pause() { calls.pause++; },
    resume() { calls.resume++; }
  };
  const hilog = { info() {}, warn() {} };
  const i18n = { System: { getSystemLanguage: () => 'zh' } };
  const refreshAllCards = async () => { calls.refreshAllCards++; };
  const VpnControlService = {
    async isConnected() { return false; },
    async releaseWarmCore() { calls.releaseWarmCore++; }
  };
  const backgroundKeeper = { async start() { calls.backgroundKeeper++; } };
  const code = stripTypeScriptTypes('class Host {\n' + entrySource.slice(start, end) + '\n}');
  const Host = new Function('AppStorage', 'hilog', 'i18n', 'subscriptionAutoCheck', 'refreshAllCards',
    'VpnControlService', 'backgroundKeeper', 'TAG', code + '\nreturn Host;')(
    storage, hilog, i18n, autoCheck, refreshAllCards, VpnControlService, backgroundKeeper, 'LifecycleTest'
  );
  const host = new Host();
  host.desktopDesignPreview = true;
  host.privacyAccepted = false;
  host.desktopRevealPending = false;
  host.context = {};
  return { host, calls };
}

function loadProxyPageActiveMethod() {
  const start = shellSource.indexOf('  private proxyPageActive(): boolean {');
  const end = shellSource.indexOf('  @Builder', start);
  assert.ok(start > 0 && end > start, 'proxyPageActive method exists');
  const code = stripTypeScriptTypes('class Shell {\n' + shellSource.slice(start, end) + '\n}');
  const Shell = new Function(code + '\nreturn Shell;')();
  return Shell.prototype.proxyPageActive;
}

const proxyPageActiveMethod = loadProxyPageActiveMethod();

function createShellLifecycle() {
  const desktop = createDesktop();
  const { page, vm, env } = desktop;
  const storage = createAppStorage();
  const entry = createEntryHost(storage);
  const shell = { activeTab: 'proxy', appForeground: true, proxyPageActive: proxyPageActiveMethod };
  let mounted = false;
  const applyActive = () => {
    const desired = shell.proxyPageActive();
    if (page.active === desired) return;
    page.active = desired;
    if (mounted) page.handleActiveChange();
  };
  const unsubscribe = storage.subscribe('ClashH.appForeground', (value) => {
    shell.appForeground = value;
    applyActive();
  });
  const mount = () => {
    if (mounted) throw new Error('already mounted');
    page.active = shell.proxyPageActive();
    page.aboutToAppear();
    mounted = true;
    return page;
  };
  const destroy = () => {
    if (!mounted) return;
    page.aboutToDisappear();
    mounted = false;
    unsubscribe();
  };
  return { ...desktop, storage, host: entry.host, entryCalls: entry.calls, shell, mount, destroy, isMounted: () => mounted };
}

const methods = (env) => env.requests.map((call) => call.method);
const nonEmptyAssignments = (env) => env.viewsAssignments.filter((entry) => entry.names.length > 0);

test('desktop shell and ProxyPage declare the foreground-to-active binding and keep the ClashBorbo brand', () => {
  assert.match(shellSource, /@StorageProp\('ClashH\.appForeground'\)\s+private appForeground: boolean = true;/);
  assert.match(shellSource, /ProxyPage\(\{[^\n]*active: this\.proxyPageActive\(\)/);
  assert.match(proxySource, /@Prop @Watch\('handleActiveChange'\) active: boolean = true;/);
  assert.match(shellSource, /Text\('ClashBorbo'\)/);
  const active = proxyPageActiveMethod;
  assert.equal(active.call({ activeTab: 'proxy', appForeground: true }), true);
  assert.equal(active.call({ activeTab: 'proxy', appForeground: false }), false);
  assert.equal(active.call({ activeTab: 'traffic', appForeground: true }), false);
});

test('background before mount never starts refresh or ticker; missing foreground key defaults active and foreground begins work', async (t) => {
  const f = createShellLifecycle();
  t.after(() => f.destroy());
  assert.equal(f.storage.get('ClashH.appForeground'), undefined);
  f.vm.refreshImpl = async () => { f.vm.profileKey = 'pA'; f.vm.profileCacheKey = 'kA'; f.vm.error = ''; };

  f.host.onBackground();
  assert.equal(f.storage.get('ClashH.appForeground'), false);
  assert.equal(f.shell.appForeground, false);
  assert.equal(f.page.active, false);
  assert.equal(f.entryCalls.pause, 1);
  assert.equal(f.entryCalls.releaseWarmCore, 0, 'desktop background keeps local proxy/VPN service alive');
  assert.equal(f.entryCalls.backgroundKeeper, 0);

  f.mount();
  await flush();
  assert.equal(f.vm.refreshCalls.length, 0, 'background mount must not refresh');
  assert.deepEqual(f.env.requests, []);
  assert.equal(f.env.timers.active.size, 0, 'background mount must not start ticker');
  assert.equal(f.env.timers.setCalls, 0);
  assert.deepEqual(f.page.providerViews, []);
  assert.equal(f.page.providerRuntimeIdentity, null);
  assert.equal(f.env.coreListeners.size, 1);
  assert.equal(f.env.clientListeners.size, 1);

  f.host.onForeground();
  await waitFor(() => f.page.providerLoaded, 'foreground initial providers');
  assert.equal(f.storage.get('ClashH.appForeground'), true);
  assert.equal(f.shell.appForeground, true);
  assert.equal(f.page.active, true);
  assert.equal(f.vm.refreshCalls.length, 1);
  assert.deepEqual(methods(f.env), [1, 4, 1]);
  assert.deepEqual(f.page.providerViews.map((row) => row.name), ['SubA']);
  assert.equal(f.env.timers.active.size, 1);
  assert.equal(Array.from(f.env.timers.active.values())[0].ms, 30000);
  assert.equal(f.env.coreListeners.size, 1);
  assert.equal(f.env.clientListeners.size, 1);
  assert.equal(f.entryCalls.releaseWarmCore, 0);
});

test('late provider list from background is dropped and foreground refreshes the latest identity before publishing', async (t) => {
  const f = createShellLifecycle();
  t.after(() => f.destroy());
  let refreshCount = 0;
  f.vm.refreshImpl = async () => {
    refreshCount++;
    if (refreshCount === 1) {
      f.vm.profileKey = 'pA';
      f.vm.profileCacheKey = 'kA';
    } else {
      f.vm.profileKey = 'pB';
      f.vm.profileCacheKey = 'kB';
      f.env.runtimeToken = 'runtime-B';
    }
    f.vm.error = '';
  };
  const oldListGate = deferred();
  let listCalls = 0;
  f.env.requestImpl = async (method) => {
    if (method === 1) return f.env.identityRaw();
    if (method === 4) {
      listCalls++;
      if (listCalls === 1) return await oldListGate.promise;
      return providerList('FreshB');
    }
    throw new Error('unexpected RPC method ' + method);
  };

  f.mount();
  await waitFor(() => listCalls === 1, 'first provider list in flight');
  assert.deepEqual(methods(f.env), [1, 4]);
  assert.equal(f.page.providerLoading, true);

  f.host.onBackground();
  assert.equal(f.page.active, false);
  assert.equal(f.env.timers.active.size, 0);
  assert.equal(f.page.providerLoading, false, 'background cancels loading state');
  assert.deepEqual(f.page.providerViews, []);
  assert.equal(f.page.providerRuntimeIdentity, null);
  assert.equal(f.page.providerLoaded, false);
  assert.equal(nonEmptyAssignments(f.env).length, 0);
  assert.ok(f.vm.cancelRefreshCalls >= 1);
  assert.ok(f.vm.cancelDelayCalls >= 1);

  f.host.onForeground();
  await waitFor(() => f.vm.refreshCalls.length === 2, 'foreground merged groups refresh');
  await flush();
  assert.equal(f.vm.profileKey, 'pB');
  assert.equal(listCalls, 1, 'queued provider reload waits for the old task instead of running parallel chains');
  assert.equal(nonEmptyAssignments(f.env).length, 0);

  oldListGate.resolve(providerList('OldStale'));
  await waitFor(() => listCalls === 2 && f.page.providerLoaded, 'fresh provider list after stale response');
  await flush();
  assert.deepEqual(nonEmptyAssignments(f.env).map((entry) => entry.names), [['FreshB']]);
  assert.deepEqual(f.page.providerViews.map((row) => row.name), ['FreshB']);
  assert.deepEqual(f.page.providerRuntimeIdentity, {
    profileId: 'pB', configVersion: 'kB', configRevision: 0, runtimeToken: 'runtime-B'
  });
  assert.deepEqual(methods(f.env), [1, 4, 1, 4, 1]);
  assert.equal(f.env.timers.active.size, 1);
  assert.equal(f.env.coreListeners.size, 1);
  assert.equal(f.env.clientListeners.size, 1);
});

test('late provider update response in background neither publishes a success notice nor reloads stale rows', async (t) => {
  const f = createShellLifecycle();
  t.after(() => f.destroy());
  f.vm.refreshImpl = async () => { f.vm.profileKey = 'pA'; f.vm.profileCacheKey = 'kA'; f.vm.error = ''; };
  f.mount();
  await waitFor(() => f.page.providerLoaded, 'initial providers');
  const oldRow = f.page.providerViews[0];
  const oldToken = oldRow.publicationToken;
  assert.equal(f.page.canUpdateProvider(oldRow), true);
  assert.equal(f.vm.updateProviderCalls.length, 0);

  const updateGate = deferred();
  f.vm.updateProviderImpl = async () => await updateGate.promise;
  f.env.providerRaw = providerList({ name: 'SubA', proxies: ['n1', 'n2'] });
  f.env.requests.length = 0;
  const pending = f.page.updateProviderResource(oldRow);
  await waitFor(() => f.vm.updateProviderCalls.length === 1, 'update provider in flight');
  assert.equal(f.page.updatingProvider, 'SubA');
  assert.deepEqual(methods(f.env), [1]);
  const requestCountAtBackground = f.env.requests.length;

  f.host.onBackground();
  assert.equal(f.page.active, false);
  assert.equal(f.page.updatingProvider, '');
  assert.equal(f.page.providerLoading, false);
  assert.deepEqual(f.page.providerViews, []);
  assert.equal(f.page.providerRuntimeIdentity, null);
  assert.equal(f.page.providerLoaded, false);
  assert.equal(f.page.actionNotice, '');
  assert.equal(f.page.actionError, '');
  assert.equal(f.page.canUpdateProvider(oldRow), false);

  updateGate.resolve(true);
  await pending;
  await flush();
  assert.equal(f.page.actionNotice, '', 'late update success must not surface in background');
  assert.equal(f.page.actionError, '');
  assert.equal(f.page.updatingProvider, '');
  assert.deepEqual(f.page.providerViews, []);
  assert.equal(f.page.providerRuntimeIdentity, null);
  assert.equal(f.page.providerLoaded, false);
  assert.equal(f.env.requests.length, requestCountAtBackground, 'stale update performs no post-verify or reload RPC');
  assert.deepEqual(nonEmptyAssignments(f.env).map((entry) => entry.names), [['SubA']], 'only the pre-background publication exists');

  f.host.onForeground();
  await waitFor(() => f.page.providerLoaded && f.page.providerViews[0]?.nodeCountText === '2', 'recovered provider data');
  await flush();
  assert.equal(f.page.actionNotice, '');
  assert.equal(f.page.actionError, '');
  assert.equal(f.page.updatingProvider, '');
  assert.deepEqual(f.page.providerViews.map((row) => row.name), ['SubA']);
  assert.equal(f.page.canUpdateProvider(oldRow), false, 'old row publication remains revoked after resume');
  assert.equal(f.page.canUpdateProvider(f.page.providerViews[0]), true);
  assert.ok(f.page.providerViews[0].publicationToken > oldToken);
  assert.equal(f.env.timers.active.size, 1);
  assert.equal(f.env.coreListeners.size, 1);
  assert.equal(f.env.clientListeners.size, 1);
});

test('destroy during an in-flight provider load removes timers and listeners and ignores the late response', async (t) => {
  const f = createShellLifecycle();
  t.after(() => f.destroy());
  f.vm.refreshImpl = async () => { f.vm.profileKey = 'pA'; f.vm.profileCacheKey = 'kA'; f.vm.error = ''; };
  const listGate = deferred();
  let listCalls = 0;
  f.env.requestImpl = async (method) => {
    if (method === 1) return f.env.identityRaw();
    if (method === 4) {
      listCalls++;
      return await listGate.promise;
    }
    throw new Error('unexpected RPC method ' + method);
  };
  f.mount();
  await waitFor(() => listCalls === 1, 'provider load in flight before destroy');
  assert.equal(f.env.timers.active.size, 1);
  assert.equal(f.env.coreListeners.size, 1);
  assert.equal(f.env.clientListeners.size, 1);
  assert.equal(f.storage.listenerCount('ClashH.appForeground'), 1);

  f.destroy();
  assert.equal(f.page.disposed, true);
  assert.equal(f.page.tickerId, -1);
  assert.equal(f.page.coreListener, null);
  assert.equal(f.page.clientStateListener, null);
  assert.equal(f.page.vm.onChange, null);
  assert.equal(f.env.timers.active.size, 0);
  assert.equal(f.env.coreListeners.size, 0);
  assert.equal(f.env.clientListeners.size, 0);
  assert.equal(f.storage.listenerCount('ClashH.appForeground'), 0);
  assert.deepEqual(f.page.providerViews, []);
  assert.equal(f.page.providerRuntimeIdentity, null);
  assert.equal(f.page.providerLoading, false);

  const requestsAtDestroy = f.env.requests.length;
  listGate.resolve(providerList('LateAfterDestroy'));
  await flush();
  assert.equal(nonEmptyAssignments(f.env).length, 0);
  assert.deepEqual(f.page.providerViews, []);
  assert.equal(f.page.providerRuntimeIdentity, null);
  assert.equal(f.page.providerLoaded, false);
  assert.equal(f.page.providerLoading, false);
  assert.equal(f.env.requests.length, requestsAtDestroy);

  f.host.onBackground();
  f.host.onForeground();
  f.host.onBackground();
  await flush();
  assert.equal(f.vm.refreshCalls.length, 1, 'destroyed page must not be reactivated by host events');
  assert.equal(f.env.timers.active.size, 0);
  assert.equal(f.env.coreListeners.size, 0);
  assert.equal(f.env.clientListeners.size, 0);
  assert.equal(f.storage.listenerCount('ClashH.appForeground'), 0);
});

test('repeated foreground/background cycles keep one listener and timer per active period, refresh on resume and clean up', async (t) => {
  const f = createShellLifecycle();
  t.after(() => f.destroy());
  let generation = 0;
  f.vm.refreshImpl = async () => {
    generation++;
    f.vm.profileKey = 'p' + generation;
    f.vm.profileCacheKey = 'k' + generation;
    f.vm.error = '';
  };
  f.mount();
  await waitFor(() => f.page.providerLoaded, 'initial active period');
  await flush();
  let previousSets = f.env.timers.setCalls;
  let previousClears = f.env.timers.clearCalls;
  let previousCancelRefresh = f.vm.cancelRefreshCalls;
  let previousCancelDelay = f.vm.cancelDelayCalls;
  let expectedRefreshCalls = 1;
  let expectedNonEmpty = 1;
  assert.equal(nonEmptyAssignments(f.env).length, expectedNonEmpty);

  for (let cycle = 0; cycle < 6; cycle++) {
    const oldRow = f.page.providerViews[0];
    assert.equal(f.page.canUpdateProvider(oldRow), true);
    f.host.onBackground();
    assert.equal(f.page.active, false);
    assert.equal(f.env.timers.active.size, 0);
    assert.equal(f.env.timers.setCalls, previousSets);
    assert.equal(f.env.timers.clearCalls, previousClears + 1);
    assert.equal(f.page.updatingProvider, '');
    assert.equal(f.page.providerLoading, false);
    assert.deepEqual(f.page.providerViews, []);
    assert.equal(f.page.providerRuntimeIdentity, null);
    assert.equal(f.page.canUpdateProvider(oldRow), false);
    assert.equal(f.vm.cancelRefreshCalls, previousCancelRefresh + 1);
    assert.equal(f.vm.cancelDelayCalls, previousCancelDelay + 1);
    assert.equal(f.env.coreListeners.size, 1);
    assert.equal(f.env.clientListeners.size, 1);

    f.host.onForeground();
    f.host.onForeground();
    await waitFor(() => f.page.providerLoaded && f.page.providerRuntimeIdentity?.profileId === 'p' + (cycle + 2), 'cycle resume ' + cycle);
    await flush();
    expectedRefreshCalls++;
    expectedNonEmpty++;
    assert.equal(f.vm.refreshCalls.length, expectedRefreshCalls);
    assert.equal(f.env.timers.setCalls, previousSets + 1, 'each active period opens exactly one ticker');
    assert.equal(f.env.timers.active.size, 1);
    assert.equal(Array.from(f.env.timers.active.values())[0].ms, 30000);
    assert.equal(f.env.coreListeners.size, 1);
    assert.equal(f.env.clientListeners.size, 1, 'no duplicate client listeners');
    assert.equal(f.storage.listenerCount('ClashH.appForeground'), 1);
    assert.deepEqual(nonEmptyAssignments(f.env).map((entry) => entry.names), Array.from({ length: expectedNonEmpty }, () => ['SubA']));
    assert.deepEqual(f.page.providerViews.map((row) => row.name), ['SubA']);
    assert.equal(f.page.providerRuntimeIdentity.profileId, 'p' + (cycle + 2));
    assert.equal(f.page.updatingProvider, '');
    assert.equal(f.page.actionNotice, '');
    assert.equal(f.page.actionError, '');
    previousSets = f.env.timers.setCalls;
    previousClears = f.env.timers.clearCalls;
    previousCancelRefresh = f.vm.cancelRefreshCalls;
    previousCancelDelay = f.vm.cancelDelayCalls;
  }

  const oldRowBeforeDestroy = f.page.providerViews[0];
  f.destroy();
  assert.equal(f.page.disposed, true);
  assert.equal(f.env.timers.active.size, 0);
  assert.equal(f.page.tickerId, -1);
  assert.equal(f.env.coreListeners.size, 0);
  assert.equal(f.env.clientListeners.size, 0);
  assert.equal(f.page.vm.onChange, null);
  assert.deepEqual(f.page.providerViews, []);
  assert.equal(f.page.providerRuntimeIdentity, null);
  assert.equal(f.page.providerLoading, false);
  assert.equal(f.page.updatingProvider, '');
  assert.equal(f.page.canUpdateProvider(oldRowBeforeDestroy), false);
  f.host.onBackground();
  f.host.onForeground();
  f.host.onBackground();
  await flush();
  assert.equal(f.vm.refreshCalls.length, expectedRefreshCalls, 'destroyed page ignores later host events');
  assert.equal(f.env.timers.active.size, 0);
  assert.equal(f.env.coreListeners.size, 0);
  assert.equal(f.env.clientListeners.size, 0);
  assert.equal(f.storage.listenerCount('ClashH.appForeground'), 0);
  assert.deepEqual(nonEmptyAssignments(f.env).map((entry) => entry.names), Array.from({ length: expectedNonEmpty }, () => ['SubA']));
});

const kitSource = read('desktop/DesktopKit.ets');
const lStart = kitSource.indexOf('export function L(');
const lEnd = kitSource.indexOf('export function clampNumber', lStart);
assert.ok(lStart > 0 && lEnd > lStart, 'real translation helper exists');
const realL = new Function(stripTypeScriptTypes(kitSource.slice(lStart, lEnd).replace('export ', '')) + '\nreturn L;')();
const headerHelpLine = trafficSource.split('\n').find((line) => line.includes("DesktopHelpTip({ message: L(this.lang, '仅统计本机 ClashBorbo"));
assert.ok(headerHelpLine, 'inline traffic scope help exists in the production header');
const headerScopeExpression = headerHelpLine.slice(
  headerHelpLine.indexOf('message: ') + 'message: '.length,
  headerHelpLine.indexOf(', title: ')
);
const headerScopeFor = (lang) => new Function('L', 'return function() { return ' + headerScopeExpression + '; };')(realL).call({ lang });

function sliceMethod(source, startMarker, endMarker, label) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0 && end > start, 'production method slice: ' + label);
  return source.slice(start, end);
}

function makeTrafficCopyPage(lang) {
  const methodsCode = [
    sliceMethod(trafficSource, '  private async loadProfiles(): Promise<void> {', '  private async pickImportFile(): Promise<void> {', 'loadProfiles and refreshNow'),
    sliceMethod(trafficSource, '  private friendlyImportError(error: Object | null | undefined): string {', '  private async exportLedger(): Promise<void> {', 'friendlyImportError'),
    sliceMethod(trafficSource, '  private statusText(): string {', '  private friendlyStorageError(): string {', 'statusText'),
    sliceMethod(trafficSource, '  private metricItems(): TrafficMetricItem[] {', '  private metricKey(item: TrafficMetricItem): string {', 'metricItems'),
    sliceMethod(trafficSource, '  private headerSubtitle(): string {', '  @Builder\n  private header() {', 'headerSubtitle')
  ].join('\n');
  let profileListCalls = 0;
  let sampleCalls = 0;
  class ProfileRepository {
    async list() {
      profileListCalls++;
      return { profiles: [] };
    }
  }
  const desktopTrafficLedger = {
    async sampleNow() { sampleCalls++; }
  };
  const displayError = (error) => error && error.message ? error.message : String(error);
  const errorText = (error) => error instanceof Error ? error.message : String(error);
  const formatBytes = (value) => value + 'B';
  const bindings = { L: realL, displayError, errorText, formatBytes, ProfileRepository, desktopTrafficLedger };
  const code = stripTypeScriptTypes('class TrafficCopyPage {\n' + methodsCode + '\n}');
  const TrafficCopyPage = new Function(...Object.keys(bindings), code + '\nreturn TrafficCopyPage;')(...Object.values(bindings));
  const page = new TrafficCopyPage();
  page.lang = lang;
  page.context = {};
  page.state = {
    loaded: true,
    sampling: true,
    lastSampleError: '',
    historyError: '',
    storageError: '',
    corePhase: 'connected',
    doc: { profileNames: {} }
  };
  page.refreshing = false;
  page.importing = false;
  page.exporting = false;
  page.clearing = false;
  page.actionMessage = '';
  page.actionError = '';
  page.totals = () => ({ download: 1024, upload: 2048 });
  page.p = () => ({ text: '#111111' });
  return {
    page,
    getProfileListCalls: () => profileListCalls,
    getSampleCalls: () => sampleCalls
  };
}

test('traffic page real methods keep ClashBorbo copy consistent in English and Chinese and preserve legacy export identifiers', async () => {
  const enHarness = makeTrafficCopyPage('en');
  const enPage = enHarness.page;
  const enCopy = [
    enPage.statusText(),
    headerScopeFor('en'),
    enPage.headerSubtitle(),
    ...enPage.metricItems().map((item) => item.detail),
    enPage.friendlyImportError(new Error('TRAFFIC_IMPORT_UNSUPPORTED_FORMAT'))
  ];
  enPage.state = { ...enPage.state, sampling: false };
  await enPage.refreshNow();
  enCopy.push(enPage.actionMessage);
  assert.equal(enHarness.getProfileListCalls(), 1);
  assert.equal(enHarness.getSampleCalls(), 1);
  assert.equal(enCopy[0], 'Sampling live local ClashBorbo totals and per-connection counters');
  assert.ok(enCopy[1].startsWith('Only traffic actually handled by the local ClashBorbo core is counted'));
  assert.ok(enCopy[1].includes('excludes traffic bypassing ClashBorbo'));
  assert.equal(enCopy[2], 'Persistent ledger for traffic handled by ClashBorbo on this device');
  assert.equal(enCopy[3], 'Total download in range');
  assert.equal(enCopy[4], 'Total upload in range');
  assert.equal(enCopy[5], 'Upload + download · ClashBorbo only');
  assert.equal(enCopy[6], 'The selected file is not a ClashBorbo traffic-ledger export or compatible legacy ledger; nothing was imported. (TRAFFIC_IMPORT_UNSUPPORTED_FORMAT)');
  assert.equal(enCopy[7], 'Sampling is paused; recorded history remains available and resumes after ClashBorbo connects.');

  const zhHarness = makeTrafficCopyPage('zh');
  const zhPage = zhHarness.page;
  const zhCopy = [
    zhPage.statusText(),
    headerScopeFor('zh'),
    zhPage.headerSubtitle(),
    ...zhPage.metricItems().map((item) => item.detail),
    zhPage.friendlyImportError(new Error('TRAFFIC_IMPORT_UNSUPPORTED_FORMAT'))
  ];
  zhPage.state = { ...zhPage.state, sampling: false };
  await zhPage.refreshNow();
  zhCopy.push(zhPage.actionMessage);
  assert.equal(zhHarness.getProfileListCalls(), 1);
  assert.equal(zhHarness.getSampleCalls(), 1);
  assert.equal(zhCopy[0], '正在采样 · 本机 ClashBorbo 内核真实总量与连接累计');
  assert.ok(zhCopy[1].includes('本机 ClashBorbo 内核实际接管'));
  assert.ok(zhCopy[1].includes('绕过 ClashBorbo 的直连'));
  assert.equal(zhCopy[2], '本机 ClashBorbo 接管流量的历史账本与归因边界');
  assert.equal(zhCopy[3], '所选范围下行总量');
  assert.equal(zhCopy[4], '所选范围上行总量');
  assert.equal(zhCopy[5], '上下行合计 · 仅 ClashBorbo');
  assert.equal(zhCopy[6], '所选文件不是 ClashBorbo 流量账本导出或兼容的旧账本格式，未导入。 (TRAFFIC_IMPORT_UNSUPPORTED_FORMAT)');
  assert.equal(zhCopy[7], '当前未在采样；历史账本仍可查看。连接 ClashBorbo 后会自动继续记录。');

  for (const text of [...enCopy, ...zhCopy]) {
    assert.equal(/\bClashH\b/.test(text), false, 'user-visible traffic copy must not mix the old brand: ' + text);
  }
  for (const text of [enCopy[0], enCopy[1], enCopy[2], enCopy[5], enCopy[6], enCopy[7],
    zhCopy[0], zhCopy[1], zhCopy[2], zhCopy[5], zhCopy[6], zhCopy[7]]) {
    assert.ok(text.includes('ClashBorbo'), text);
  }

  assert.match(trafficSource, /options\.newFileNames = \['ClashBorbo-traffic-' \+ this\.fileStamp\(Date\.now\(\)\) \+ '\.json'\];/);
  assert.match(trafficSource, /options\.fileSuffixChoices = \['ClashBorbo traffic\|\.json'\];/);
  const withoutLegacyExportNames = trafficSource
    .replace("options.newFileNames = ['ClashBorbo-traffic-' + this.fileStamp(Date.now()) + '.json'];", '')
    .replace("options.fileSuffixChoices = ['ClashBorbo traffic|.json'];", '');
  assert.equal(withoutLegacyExportNames.includes('ClashH'), false, 'only the historical export identifiers retain ClashH in TrafficPage');
});
