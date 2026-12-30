import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';

const read = (name) => readFileSync(new URL('../entry/src/main/ets/' + name, import.meta.url), 'utf8');
const stripDecorators = (source) => source.replace(/@[A-Za-z_$][\w$]*(?:\([^)]*\))?[ \t]*/g, '');
const flush = async (rounds = 8) => {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
};
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

function extractClass(source, className, cutMarker) {
  const cut = source.indexOf(cutMarker);
  assert.ok(cut > 0, 'expected source marker: ' + cutMarker);
  let code = source.slice(0, cut);
  code = stripDecorators(code).replace('export struct ' + className + ' {', 'class ' + className + ' {');
  code += '\n}\n';
  return stripTypeScriptTypes(code);
}

function loadHomeClass(bindings) {
  let source = read('components/HomeProxySection.ets').replace(/^import[\s\S]*?;\n/gm, '');
  const code = extractClass(source, 'HomeProxySection', '  @Builder\n  private EmptyOverview');
  return new Function(...Object.keys(bindings), code + '\nreturn HomeProxySection;')(...Object.values(bindings));
}

function loadDesktopClass(bindings) {
  let source = read('desktop/ProxyPage.ets').replace(/^import[\s\S]*?;\n/gm, '');
  const code = extractClass(source, 'ProxyPage', '  @Builder\n  private ');
  return new Function(...Object.keys(bindings), code + '\nreturn ProxyPage;')(...Object.values(bindings));
}

function homeBindings(env) {
  class MockRows {
    constructor() {
      this.updateCalls = [];
      this.snapshotCalls = 0;
      this.previewCalls = 0;
      this.lastGroups = [];
    }
    setSeparateOverview() {}
    preview(body) {
      this.previewCalls++;
      return env.previewMode || null;
    }
    update(groups, proxies, expanded, testingGroups, delayOf, routes, storageKeyFor) {
      this.lastGroups = groups;
      this.updateCalls.push({ groups, proxies, expanded, testingGroups, delayOf, routes, storageKeyFor });
    }
    snapshot() {
      this.snapshotCalls++;
      return JSON.stringify(this.lastGroups.map((group) => group.name));
    }
    totalCount() { return 9; }
  }
  class MockVM {
    constructor() {
      this.groups = [];
      this.proxies = {};
      this.expanded = new Set();
      this.testingGroups = new Set();
      this.testing = new Set();
      this.mode = 'rule';
      this.loading = false;
      this.error = '';
      this.hasProfile = true;
      this.waitingForCore = false;
      this.profileKey = 'profile-1';
      this.profileCacheKey = '';
      this.matchTarget = '';
      this.onChange = null;
      this.refreshCalls = [];
      this.cancelRefreshCalls = 0;
      this.cancelDelayCalls = 0;
      this.delayCalls = [];
      this.groupTests = [];
      this.refreshImpl = async () => {};
      this.delayResult = 66;
    }
    async refresh(context, silent) {
      this.refreshCalls.push(silent);
      return await this.refreshImpl(silent);
    }
    cancelRefresh() { this.cancelRefreshCalls++; }
    cancelDelayTests() {
      this.cancelDelayCalls++;
      this.testing.clear();
      this.testingGroups.clear();
    }
    delayDisplay() { return { state: 'fresh', value: 66 }; }
    proxyForGroup(name, groupName) { return this.proxies[name]; }
    storageKeyFor(name, groupName) { return groupName ? groupName + '/' + name : name; }
    async testDelay(name, groupName) { this.delayCalls.push([name, groupName]); return this.delayResult; }
    async testGroup(group) { this.groupTests.push(group); return {}; }
    async selectProxy() {}
    async setMode() {}
    toggleGroup(name) {
      if (this.expanded.has(name)) this.expanded.delete(name);
      else this.expanded.add(name);
    }
    needsGlobalChoice() { return false; }
  }
  function mainProxyPlan(groups, proxies, mode) {
    const routes = new Map();
    for (const group of groups) routes.set(group.name, { exit: group.now || '' });
    return { groups, routes, main: groups.length ? groups[0].name : '' };
  }
  env.readProxyDisplay = env.readProxyDisplay || (async () => null);
  return {
    ProxyViewModel: MockVM,
    HomeProxyListDataSource: MockRows,
    mainProxyPlan,
    resolveHomeQuickProbe: new Function(stripTypeScriptTypes(read('viewmodel/HomeQuickProbe.ets').replace(/^import[^\n]+\n/gm, '').replace(/export /g, '')) + ';return resolveHomeQuickProbe;')(),
    readProxyDisplay: (...args) => env.readProxyDisplay(...args),
    saveProxyDisplay: (dir, key, body) => { env.saveCalls.push({ dir, key, body }); },
    preferences: {
      getPreferencesSync: () => ({ getSync: () => '', putSync() {}, deleteSync() {}, flush: async () => {} })
    },
    showClashToast() {},
    I18n: { t: (key, ...args) => key + (args.length ? ':' + args.join(',') : '') },
    DESKTOP_OVERVIEW_WIDTH: 600,
    DESKTOP_DEVICE: false,
    desktopActivate: () => false,
    groupDisplayName: (name) => name
  };
}

function createHome() {
  const env = { saveCalls: [], previewMode: null, previewCalls: 0, readProxyDisplay: async () => null };
  const Page = loadHomeClass(homeBindings(env));
  const page = new Page();
  page.getUIContext = () => ({
    getHostContext: () => ({ cacheDir: '/synthetic-cache', uiContext: 'synthetic-ui' })
  });
  page.active = false;
  page.splitOverview = false;
  page.onRoute = () => {};
  page.onSelected = () => {};
  return { page, vm: page.vm, rows: page.rows, env };
}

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
    ensureDefaultCalls: 0,
    delayCalls: [],
    refreshImpl: null,
    delayImpl: null,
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
    ensureDefaultExpanded() {
      this.ensureDefaultCalls++;
      if (this.groups.length > 0) this.expanded.add(this.groups[0].name);
    },
    canProbe() { return true; },
    delayDisplay() { return { state: 'unknown', value: -1 }; },
    toggleGroup(name) {
      if (this.expanded.has(name)) this.expanded.delete(name);
      else this.expanded.add(name);
    },
    async testDelay(nodeName, groupName) {
      this.delayCalls.push([nodeName, groupName]);
      if (this.delayImpl) return await this.delayImpl(nodeName, groupName);
      return 77;
    },
    async testGroup(target) { this.testGroupCalls = (this.testGroupCalls || 0) + 1; this.lastGroupTarget = target; return {}; },
    async selectProxy() {},
    async setMode() {},
    async updateProvider() { return true; }
  };
}

function createDesktop() {
  let vmRef = null;
  const env = {
    providerRequests: 0,
    providerGate: null,
    providerRaw: JSON.stringify([
      { name: 'SubA', type: 'proxy', vehicleType: 'HTTP', proxies: ['n1'], updatedAt: '2025-01-01T00:00:00Z', subscriptionInfo: { upload: 1, download: 2, total: 10 } }
    ]),
    coreListeners: new Set()
  };
  const client = {
    getState: () => 1,
    async request(method, params, timeout) {
      if (method === 1) {
        const current = vmRef;
        return JSON.stringify({
          profileId: current ? current.profileKey : '',
          configVersion: current ? current.profileCacheKey : '',
          configRevision: 0,
          runtimeToken: 'runtime-1'
        });
      }
      env.providerRequests++;
      const gate = env.providerGate;
      const raw = env.providerRaw;
      if (gate) await gate.promise;
      return raw;
    }
  };
  const desktopCore = {
    state: () => ({ phase: 'connected', connections: 0, currentNode: '' }),
    isBusy: () => false,
    subscribe(listener) { env.coreListeners.add(listener); },
    unsubscribe(listener) { env.coreListeners.delete(listener); }
  };
  const bindings = {
    ClashClient: { getInstance: () => client },
    ClashClientState: { Connected: 1 },
    RpcMethod: { QueryTunnelState: 1, QueryProviders: 4 },
    parseProviderRuntimeIdentity: (raw) => {
      if (typeof raw !== 'string' || raw.trim().length === 0) return null;
      try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
        const profileId = typeof parsed.profileId === 'string' ? parsed.profileId : '';
        const configVersion = typeof parsed.configVersion === 'string' ? parsed.configVersion : '';
        const runtimeToken = typeof parsed.runtimeToken === 'string' ? parsed.runtimeToken : '';
        const configRevision = typeof parsed.configRevision === 'number' &&
          Number.isSafeInteger(parsed.configRevision) && parsed.configRevision >= 0 ? parsed.configRevision : -1;
        if (profileId.length === 0 || configVersion.length === 0 || runtimeToken.length === 0 || configRevision < 0) return null;
        return { profileId, configVersion, configRevision, runtimeToken };
      } catch (_) {
        return null;
      }
    },
    sameProviderRuntimeIdentity: (left, right) => {
      if (left === null || right === null) return false;
      return left.profileId === right.profileId && left.configVersion === right.configVersion &&
        left.configRevision === right.configRevision && left.runtimeToken === right.runtimeToken;
    },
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
  return { page, vm, env, desktopCore };
}

async function startDesktop(t, configure) {
  const f = createDesktop();
  if (configure) configure(f);
  t.after(() => { try { f.page.aboutToDisappear(); } catch (_) {} });
  f.page.active = true;
  f.page.aboutToAppear();
  await flush();
  return f;
}

test('mobile visible profile epoch invalidates preview, refreshes once and saves new display cache', async () => {
  const f = createHome();
  const { page, vm, rows, env } = f;
  vm.groups = [{ name: 'GroupA', all: ['nodeA'], now: 'nodeA', type: 'Selector' }];
  vm.profileCacheKey = 'key-1';
  vm.refreshImpl = async () => {
    vm.groups = [{ name: 'GroupB', all: ['nodeB'], now: 'nodeB', type: 'Selector' }];
    vm.proxies = { nodeB: { name: 'nodeB' } };
    vm.profileCacheKey = 'key-2';
    vm.error = '';
  };
  page.active = true;
  page.aboutToAppear();
  await flush();
  assert.equal(vm.refreshCalls.length, 1);
  assert.equal(vm.refreshCalls[0], true, 'existing groups use silent refresh');
  assert.equal(env.saveCalls.length, 1);
  assert.equal(env.saveCalls[0].key, 'key-2');

  page.showingSnapshot = true;
  const beforeSnapshotEpoch = page.snapshotEpoch;
  vm.refreshImpl = async () => {
    vm.groups = [{ name: 'GroupC', all: ['nodeC'], now: 'nodeC', type: 'Selector' }];
    vm.proxies = { nodeC: { name: 'nodeC' } };
    vm.profileCacheKey = 'key-3';
    vm.error = '';
  };
  page.onProfileEpochChanged();
  await flush();

  assert.ok(page.snapshotEpoch > beforeSnapshotEpoch, 'preview epoch advanced');
  assert.equal(page.showingSnapshot, false, 'old snapshot display removed');
  assert.equal(vm.refreshCalls.length, 2, 'only the epoch event triggers one extra refresh');
  assert.equal(vm.refreshCalls[1], true);
  assert.deepEqual(rows.updateCalls.at(-1).groups.map((g) => g.name), ['GroupC']);
  assert.equal(rows.updateCalls.at(-1).storageKeyFor('nodeC', 'GroupC'), 'GroupC/nodeC');
  assert.equal(env.saveCalls.at(-1).key, 'key-3');
  assert.ok(env.saveCalls.at(-1).body.includes('GroupC'));
  assert.equal(env.saveCalls.at(-1).dir, '/synthetic-cache');
});

test('mobile inactive profile change is dirty, invalidates preview and refreshes once on resume', async () => {
  const f = createHome();
  const { page, vm, rows, env } = f;
  const preview = deferred();
  env.previewMode = 'rule';
  env.readProxyDisplay = () => { env.previewCalls++; return preview.promise; };
  vm.groups = [];
  page.active = false;
  page.aboutToAppear();
  await flush();
  assert.equal(env.previewCalls, 1);
  assert.equal(vm.refreshCalls.length, 0, 'inactive page does not load');

  page.onProfileEpochChanged();
  page.onProfileEpochChanged();
  assert.equal(page.profileDirty, true);
  assert.equal(vm.refreshCalls.length, 0);
  preview.resolve('cached-display-body');
  await flush();
  assert.equal(page.showingSnapshot, false, 'preview invalidated by profile epoch cannot be published');
  assert.equal(rows.previewCalls, 0);
  assert.equal(page.profileDirty, true);

  vm.refreshImpl = async () => {
    vm.groups = [{ name: 'Fresh', all: ['n'], now: 'n', type: 'Selector' }];
    vm.profileCacheKey = 'fresh-key';
    vm.error = '';
  };
  page.active = true;
  page.onActiveChanged();
  await flush();
  assert.equal(vm.refreshCalls.length, 1, 'resume fills in the dirty refresh once');
  assert.equal(vm.refreshCalls[0], false, 'empty list uses non-silent refresh');
  assert.equal(page.profileDirty, false);
  assert.equal(page.showingSnapshot, false);
  assert.deepEqual(rows.updateCalls.at(-1).groups.map((g) => g.name), ['Fresh']);
  assert.equal(env.saveCalls.at(-1).key, 'fresh-key');
});

test('mobile coalesces profile events during an in-flight refresh and finishes with one final refresh', async () => {
  const f = createHome();
  const { page, vm, rows } = f;
  const gates = [];
  let callIndex = 0;
  vm.refreshImpl = () => {
    const index = callIndex++;
    return new Promise((resolve) => { gates[index] = resolve; });
  };
  page.active = true;
  page.aboutToAppear();
  await flush();
  assert.equal(vm.refreshCalls.length, 1);
  assert.equal(gates.length, 1);

  page.onProfileEpochChanged();
  page.onProfileEpochChanged();
  page.onProfileEpochChanged();
  assert.equal(vm.refreshCalls.length, 1, 'no concurrent refresh while first is pending');
  assert.equal(page.refreshInFlight, true);
  assert.equal(page.refreshQueued, true);
  assert.equal(page.profileDirty, false, 'visible in-flight event is coalesced into refreshQueued');

  gates[0]();
  await flush();
  assert.equal(vm.refreshCalls.length, 2, 'exactly one queued refresh starts');
  assert.equal(gates.length, 2);
  assert.equal(page.refreshInFlight, true);

  vm.groups = [{ name: 'FinalGroup', all: ['finalNode'], now: 'finalNode', type: 'Selector' }];
  vm.profileCacheKey = 'final-key';
  vm.error = '';
  vm.onChange(); // VM notification during refresh must not schedule another refresh.
  gates[1]();
  await flush();
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(vm.refreshCalls.length, 2, 'no additional refresh after final completion');
  assert.equal(page.refreshInFlight, false);
  assert.equal(page.refreshQueued, false);
  assert.equal(page.profileDirty, false);
  assert.deepEqual(rows.updateCalls.at(-1).groups.map((g) => g.name), ['FinalGroup']);
});

test('mobile refresh failure retains old groups and never writes display cache', async () => {
  const f = createHome();
  const { page, vm, rows, env } = f;
  vm.groups = [];
  vm.profileCacheKey = '';
  vm.refreshImpl = async () => { throw new Error('synthetic transport failure'); };
  page.active = true;
  page.aboutToAppear();
  await flush();
  assert.equal(page.lastRefreshFailed, true);
  assert.equal(rows.snapshotCalls, 0);
  assert.equal(env.saveCalls.length, 0);

  vm.refreshImpl = async () => {
    vm.groups = [{ name: 'Good', all: ['ok'], now: 'ok', type: 'Selector' }];
    vm.profileCacheKey = 'good-key';
    vm.error = '';
  };
  page.onProfileEpochChanged();
  await flush();
  assert.equal(env.saveCalls.length, 1);
  assert.equal(env.saveCalls[0].key, 'good-key');
  assert.equal(rows.snapshotCalls, 1);

  vm.refreshImpl = async () => {
    vm.groups = [{ name: 'Old', all: ['stale'], now: 'stale', type: 'Selector' }];
    vm.profileCacheKey = 'degraded-key';
    vm.error = 'synthetic query failure';
  };
  page.onProfileEpochChanged();
  await flush();
  assert.equal(rows.snapshotCalls, 1, 'degraded result is not snapshotted');
  assert.equal(env.saveCalls.length, 1, 'display cache is not overwritten');
  assert.equal(env.saveCalls[0].key, 'good-key');
  assert.equal(page.error, 'synthetic query failure');
});

test('mobile destroyed page cancels and ignores epoch/active/late refresh callbacks', async () => {
  const f = createHome();
  const { page, vm, rows, env } = f;
  const gate = deferred();
  vm.groups = [];
  vm.refreshImpl = () => gate.promise;
  page.active = true;
  page.aboutToAppear();
  await flush();
  assert.equal(vm.refreshCalls.length, 1);
  const cancels = vm.cancelRefreshCalls;
  page.aboutToDisappear();
  assert.ok(vm.cancelRefreshCalls > cancels);
  const updates = rows.updateCalls.length;
  const saves = env.saveCalls.length;

  page.onProfileEpochChanged();
  page.active = true;
  page.onActiveChanged();
  vm.groups = [{ name: 'Late', all: ['late'], now: 'late', type: 'Selector' }];
  vm.profileCacheKey = 'late-key';
  vm.error = '';
  gate.resolve();
  await flush();
  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.equal(vm.refreshCalls.length, 1);
  assert.equal(rows.updateCalls.length, updates);
  assert.equal(env.saveCalls.length, saves);
  assert.equal(page.profileDirty, false);
});

test('mobile group header testGroup forwards current group and skips when error visible', async () => {
  const f = createHome();
  const { page, vm } = f;
  const group = { name: 'Auto', all: ['n1', 'n2'], now: 'n1', type: 'URLTest' };
  vm.groups = [group];
  page.error = '';
  page.testGroup('Auto');
  assert.equal(vm.groupTests.length, 1);
  assert.equal(vm.groupTests[0], group, 'batch test uses the current group object');
  page.error = 'blocked';
  page.testGroup('Auto');
  assert.equal(vm.groupTests.length, 1);
});

test('desktop visible profile epoch refreshes groups then providers and clears old profile display state', async (t) => {
  const f = await startDesktop(t, ({ page, vm }) => {
    vm.groups = [{ name: 'G1', all: ['a'], now: 'a', type: 'Selector' }];
    vm.refreshImpl = async () => {
      vm.groups = [{ name: 'G1', all: ['a', 'b'], now: 'a', type: 'Selector' }];
      vm.profileKey = 'p1';
      vm.profileCacheKey = 'key-1';
      vm.error = '';
    };
  });
  const { page, vm, env } = f;
  assert.equal(vm.refreshCalls.length, 1);
  assert.equal(vm.refreshCalls[0].silent, false);
  assert.equal(vm.refreshCalls[0].allowRetry, true);
  assert.equal(env.providerRequests, 1);
  assert.equal(page.providerLoaded, true);
  assert.equal(page.providerProfileKey, 'p1');
  assert.deepEqual(page.providerViews.map((v) => v.name), ['SubA']);
  assert.ok(page.expandedKeys.includes('G1'));
  assert.ok(vm.ensureDefaultCalls >= 1);

  page.testingKeys = ['G1/a'];
  page.vmTestingGroups = ['G1'];
  page.pendingTestNode = 'a';
  page.pendingGroupName = 'G1';
  page.actionNotice = 'old notice';
  page.actionError = 'old error';
  vm.testing.add('G1/a');
  vm.testingGroups.add('G1');
  const cancelsBefore = vm.cancelDelayCalls;
  const ensuresBefore = vm.ensureDefaultCalls;
  env.providerRaw = JSON.stringify([
    { name: 'SubB', type: 'proxy', vehicleType: 'HTTP', proxies: ['c'], updatedAt: '2025-02-02T00:00:00Z' }
  ]);
  vm.refreshImpl = async () => {
    vm.groups = [{ name: 'G2', all: ['c'], now: 'c', type: 'Selector' }];
    vm.profileKey = 'p1';
    vm.profileCacheKey = 'key-2';
    vm.error = '';
  };
  page.handleProfileChange();
  assert.equal(page.providerViews.length, 0, 'old provider list removed immediately');
  assert.equal(page.providerLoaded, false);
  assert.equal(page.providerLoading, false);
  assert.equal(page.testingKeys.length, 0);
  assert.equal(page.vmTestingGroups.length, 0);
  assert.equal(page.pendingTestNode, '');
  assert.equal(page.pendingGroupName, '');
  assert.equal(page.expandedKeys.length, 0);
  assert.equal(vm.expanded.size, 0);
  assert.equal(page.autoExpandedProfile, '');
  assert.equal(page.actionNotice, '');
  assert.equal(page.actionError, '');
  assert.ok(vm.cancelDelayCalls > cancelsBefore);
  assert.ok(vm.cancelRefreshCalls > 0);
  await flush();

  assert.equal(vm.refreshCalls.length, 2);
  assert.equal(env.providerRequests, 2);
  assert.deepEqual(page.groupsView.map((g) => g.name), ['G2']);
  assert.deepEqual(page.providerViews.map((v) => v.name), ['SubB']);
  assert.equal(page.providerProfileKey, 'p1');
  assert.ok(page.expandedKeys.includes('G2'));
  assert.ok(vm.ensureDefaultCalls > ensuresBefore);
  assert.equal(page.testingKeys.length, 0);
  assert.equal(page.vmTestingGroups.length, 0);
  assert.equal(page.providerLoading, false);
  assert.equal(page.refreshingGroups, false);
  assert.equal(page.providerTask, null);
  assert.equal(page.groupsTask, null);
});

test('desktop inactive profile changes stay dirty and refresh once after active resumes', async (t) => {
  const f = await startDesktop(t, ({ vm }) => {
    vm.groups = [{ name: 'G1', all: ['a'], now: 'a', type: 'Selector' }];
    vm.refreshImpl = async () => {
      vm.groups = [{ name: 'G1', all: ['a', 'b'], now: 'a', type: 'Selector' }];
      vm.profileKey = 'p1';
      vm.profileCacheKey = 'key-1';
      vm.error = '';
    };
  });
  const { page, vm, env } = f;
  assert.equal(vm.refreshCalls.length, 1);
  assert.equal(env.providerRequests, 1);

  page.active = false;
  page.handleActiveChange();
  await flush();
  assert.equal(page.tickerId, -1);
  assert.equal(vm.cancelRefreshCalls > 0, true);
  page.testingKeys = ['G1/a'];
  page.expandedKeys = ['G1'];
  page.vmTestingGroups = ['G1'];
  vm.testing.add('G1/a');
  vm.testingGroups.add('G1');
  vm.expanded.add('G1');

  env.providerRaw = JSON.stringify([{ name: 'SubB', type: 'proxy', vehicleType: 'HTTP', proxies: ['c'] }]);
  vm.refreshImpl = async () => {
    vm.groups = [{ name: 'G2', all: ['c'], now: 'c', type: 'Selector' }];
    vm.profileKey = 'p2';
    vm.profileCacheKey = 'key-2';
    vm.error = '';
  };
  page.handleProfileChange();
  page.handleProfileChange();
  await flush();
  assert.equal(vm.refreshCalls.length, 1, 'inactive page must not refresh groups');
  assert.equal(env.providerRequests, 1, 'inactive page must not reload providers');
  assert.equal(page.profileRefreshDirty, true);
  assert.equal(page.groupsReloadQueued, false);
  assert.equal(page.providerViews.length, 0);
  assert.equal(page.testingKeys.length, 0);
  assert.equal(page.vmTestingGroups.length, 0);
  assert.equal(page.expandedKeys.length, 0);
  assert.equal(vm.expanded.size, 0);

  page.active = true;
  page.handleActiveChange();
  await flush();
  assert.equal(vm.refreshCalls.length, 2);
  assert.equal(env.providerRequests, 2);
  assert.deepEqual(page.groupsView.map((g) => g.name), ['G2']);
  assert.deepEqual(page.providerViews.map((v) => v.name), ['SubB']);
  assert.equal(page.providerProfileKey, 'p2');
  assert.ok(page.expandedKeys.includes('G2'));
  assert.equal(page.profileRefreshDirty, false);
  assert.equal(page.testingKeys.length, 0);
  assert.equal(page.vmTestingGroups.length, 0);
  await flush();
  assert.equal(vm.refreshCalls.length, 2);
  assert.equal(env.providerRequests, 2);
});

test('desktop coalesces profile events during refresh, discards stale generation and loads providers once after final refresh', async (t) => {
  const f = createDesktop();
  const { page, vm, env } = f;
  t.after(() => { try { page.aboutToDisappear(); } catch (_) {} });
  const gates = [];
  let callIndex = 0;
  vm.refreshImpl = () => {
    const index = callIndex++;
    return new Promise((resolve) => {
      gates[index] = () => {
        if (index === 0) {
          vm.groups = [{ name: 'StaleG', all: ['stale'], now: 'stale', type: 'Selector' }];
          vm.profileCacheKey = 'key-stale';
          vm.profileKey = 'p-old';
        } else {
          vm.groups = [{ name: 'FinalG', all: ['final'], now: 'final', type: 'Selector' }];
          vm.profileCacheKey = 'key-final';
          vm.profileKey = 'p-final';
        }
        vm.error = '';
        resolve();
      };
    });
  };
  page.active = true;
  page.aboutToAppear();
  await flush();
  assert.equal(vm.refreshCalls.length, 1);
  assert.equal(gates.length, 1);
  assert.equal(env.providerRequests, 0, 'providers wait for groups success');

  env.providerRaw = JSON.stringify([{ name: 'SubFinal', type: 'proxy', vehicleType: 'HTTP', proxies: ['final'] }]);
  page.handleProfileChange();
  page.handleProfileChange();
  assert.equal(vm.refreshCalls.length, 1, 'no concurrent groups refresh');
  assert.equal(page.groupsReloadQueued, true);
  assert.equal(env.providerRequests, 0);

  gates[0]();
  await flush();
  assert.equal(vm.refreshCalls.length, 2, 'stale generation triggers exactly one queued final refresh');
  assert.equal(gates.length, 2);
  assert.equal(env.providerRequests, 0);
  assert.deepEqual(page.groupsView, [], 'stale generation result is not published');

  gates[1]();
  await flush();
  assert.equal(vm.refreshCalls.length, 2);
  assert.equal(env.providerRequests, 1, 'only final successful refresh loads providers');
  assert.deepEqual(page.groupsView.map((g) => g.name), ['FinalG']);
  assert.deepEqual(page.providerViews.map((v) => v.name), ['SubFinal']);
  assert.equal(page.providerProfileKey, 'p-final');
  assert.equal(page.providerLoaded, true);
  assert.equal(page.providerLoading, false);
  assert.equal(page.groupsTask, null);
  assert.equal(page.providerTask, null);
  assert.equal(page.providerReloadRequested, false);
  assert.equal(page.profileRefreshDirty, false);
});

test('desktop failed refresh shows error and skips provider reload without publishing stale provider data', async (t) => {
  const f = await startDesktop(t, ({ vm }) => {
    vm.groups = [{ name: 'G1', all: ['a'], now: 'a', type: 'Selector' }];
    vm.refreshImpl = async () => {
      vm.groups = [{ name: 'G1', all: ['a', 'b'], now: 'a', type: 'Selector' }];
      vm.profileKey = 'p1';
      vm.profileCacheKey = 'key-1';
      vm.error = '';
    };
  });
  const { page, vm, env } = f;
  assert.equal(env.providerRequests, 1);
  assert.equal(page.providerLoaded, true);

  vm.refreshImpl = async () => {
    vm.groups = [{ name: 'Stale', all: ['old'], now: 'old', type: 'Selector' }];
    vm.profileCacheKey = 'degraded';
    vm.error = 'synthetic group failure';
  };
  page.handleProfileChange();
  await flush();
  assert.equal(vm.refreshCalls.length, 2);
  assert.equal(env.providerRequests, 1, 'failed group refresh does not call providers');
  assert.equal(page.vmError, 'synthetic group failure');
  assert.equal(page.refreshError, '');
  assert.equal(page.providerViews.length, 0, 'old profile provider list not restored');
  assert.equal(page.providerLoaded, false);
  assert.equal(page.providerLoading, false);
  assert.equal(page.groupsTask, null);

  vm.refreshImpl = async () => { throw new Error('synthetic throw'); };
  page.handleProfileChange();
  await flush();
  assert.equal(vm.refreshCalls.length, 3);
  assert.equal(page.refreshError, 'synthetic throw');
  assert.equal(env.providerRequests, 1);
  assert.equal(page.providerViews.length, 0);
  assert.equal(page.providerLoaded, false);
  assert.equal(page.providerLoading, false);
});

test('desktop discards stale in-flight provider response, discards new response after destroy and ignores later events', async (t) => {
  const f = createDesktop();
  const { page, vm, env } = f;
  t.after(() => { try { page.aboutToDisappear(); } catch (_) {} });
  const oldGate = deferred();
  env.providerGate = oldGate;
  vm.groups = [{ name: 'G1', all: ['a'], now: 'a', type: 'Selector' }];
  vm.refreshImpl = async () => {
    vm.groups = [{ name: 'G1', all: ['a', 'b'], now: 'a', type: 'Selector' }];
    vm.profileKey = 'p1';
    vm.profileCacheKey = 'key-1';
    vm.error = '';
  };
  page.active = true;
  page.aboutToAppear();
  await flush();
  assert.equal(vm.refreshCalls.length, 1);
  assert.equal(env.providerRequests, 1);
  assert.equal(page.providerLoading, true);
  assert.equal(page.providerViews.length, 0);

  const newGate = deferred();
  env.providerGate = newGate;
  env.providerRaw = JSON.stringify([{ name: 'SubNew', type: 'proxy', vehicleType: 'HTTP', proxies: ['c'] }]);
  vm.refreshImpl = async () => {
    vm.groups = [{ name: 'G2', all: ['c'], now: 'c', type: 'Selector' }];
    vm.profileKey = 'p2';
    vm.profileCacheKey = 'key-2';
    vm.error = '';
  };
  page.handleProfileChange();
  await flush();
  assert.equal(vm.refreshCalls.length, 2);
  assert.equal(env.providerRequests, 1, 'old provider request still pending');
  assert.equal(page.providerViews.length, 0);

  oldGate.resolve();
  await flush();
  assert.equal(env.providerRequests, 2, 'new provider request starts after old task settles');
  assert.equal(page.providerViews.length, 0, 'old response epoch mismatched and discarded');
  assert.equal(page.providerLoaded, false);
  assert.equal(page.providerProfileKey, '');
  assert.equal(page.providerLoading, true);

  page.aboutToDisappear();
  const versionAfterDispose = page.viewVersion;
  const refreshCountAfterDispose = vm.refreshCalls.length;
  newGate.resolve();
  await flush();
  assert.equal(page.providerViews.length, 0, 'late provider response after destroy is ignored');
  assert.equal(page.providerLoaded, false);
  assert.equal(page.providerLoading, false);
  assert.equal(page.viewVersion, versionAfterDispose);
  assert.equal(page.providerTask, null);

  page.handleProfileChange();
  page.active = true;
  page.handleActiveChange();
  await flush();
  assert.equal(vm.refreshCalls.length, refreshCountAfterDispose);
  assert.equal(env.providerRequests, 2);
});

test('desktop profile epoch clears old test display and stale node delay result cannot publish', async (t) => {
  const f = await startDesktop(t, ({ vm }) => {
    vm.groups = [{ name: 'G1', all: ['dup'], now: 'dup', type: 'Selector' }];
    vm.refreshImpl = async () => {
      vm.groups = [{ name: 'G1', all: ['dup'], now: 'dup', type: 'Selector' }];
      vm.profileKey = 'p1';
      vm.profileCacheKey = 'key-1';
      vm.error = '';
    };
  });
  const { page, vm, env } = f;
  const delayGate = deferred();
  vm.delayImpl = () => delayGate.promise;
  vm.expanded.add('G1');
  vm.testing.add('G1/dup');
  vm.testingGroups.add('G1');
  page.syncViewState();
  assert.deepEqual(page.testingKeys, ['G1/dup']);
  assert.deepEqual(page.vmTestingGroups, ['G1']);
  assert.deepEqual(page.expandedKeys, ['G1']);

  vm.testing.clear();
  vm.testingGroups.clear();
  page.syncViewState();
  const pendingTest = page.testNode('G1', 'dup');
  await flush(2);
  assert.equal(page.pendingTestNode, 'dup');
  assert.deepEqual(vm.delayCalls.at(-1), ['dup', 'G1']);
  page.testingKeys = ['G1/dup'];
  page.vmTestingGroups = ['G1'];

  const nextRefresh = deferred();
  vm.refreshImpl = async () => {
    vm.groups = [{ name: 'G2', all: ['dup'], now: 'dup', type: 'Selector' }];
    vm.profileKey = 'p2';
    vm.profileCacheKey = 'key-2';
    vm.error = '';
    await nextRefresh.promise;
  };
  env.providerRaw = JSON.stringify([{ name: 'SubB', type: 'proxy', vehicleType: 'HTTP', proxies: ['dup'] }]);
  page.handleProfileChange();
  assert.equal(page.pendingTestNode, '');
  assert.equal(page.testingKeys.length, 0);
  assert.equal(page.vmTestingGroups.length, 0);
  assert.equal(page.expandedKeys.length, 0);
  assert.equal(page.autoExpandedProfile, '');
  assert.equal(page.displayProfileCacheKey, 'key-1');
  assert.equal(page.actionNotice, '');

  delayGate.resolve(321);
  await pendingTest;
  await flush();
  assert.equal(page.actionNotice, '', 'stale delay result from old profile cannot publish');
  assert.equal(page.pendingTestNode, '');
  assert.deepEqual(page.testingKeys, []);
  assert.deepEqual(page.vmTestingGroups, []);

  nextRefresh.resolve();
  await flush();
  assert.deepEqual(page.groupsView.map((g) => g.name), ['G2']);
  assert.equal(page.displayProfileCacheKey, 'key-2');
  assert.equal(page.autoExpandedProfile, 'p2');
  assert.deepEqual(page.expandedKeys, ['G2']);
  assert.deepEqual(page.testingKeys, []);
  assert.deepEqual(page.vmTestingGroups, []);
  assert.equal(page.providerProfileKey, 'p2');
  assert.equal(page.actionNotice, '');
});

test('home quick probe reuses scoped single-node measurement and refuses stale profile or selected target', async () => {
 const {page, vm} = createHome();
 page.active = true;
 vm.profileCacheKey = 'fixture-content';
 vm.groups = [{name:'Main',type:'Selector',now:'Auto',all:['Auto']},
  {name:'Auto',type:'URLTest',now:'HK',all:['HK','JP']}];
 vm.proxies = {Main:vm.groups[0],Auto:vm.groups[1],HK:{type:'Vless'},JP:{type:'Shadowsocks'}};
 const plan = {groups:vm.groups,routes:new Map(),main:'Main'};
 const target = page.quickProbeState(plan);
 assert.equal(target.name,'HK'); assert.equal(target.group,'Auto');
 page.runQuickProbe(target.key);
 await flush();
 assert.deepEqual(vm.delayCalls,[['HK','Auto']]);
 vm.groups[1].now='JP';
 page.runQuickProbe(target.key);
 assert.equal(vm.delayCalls.length,1,'stale click ignored after selection changes');
 const next=page.quickProbeState(plan);
 page.runQuickProbe(next.key);
 await flush();
 assert.deepEqual(vm.delayCalls,[['HK','Auto'],['JP','Auto']]);
 vm.profileKey='new-config'; page.runQuickProbe(next.key);
 assert.equal(vm.delayCalls.length,2,'profile switch invalidates old shortcut');
 page.refreshInFlight=true; assert.equal(page.quickProbeState(plan).key,'');
 page.refreshInFlight=false;page.quickSelectionInFlight=1;assert.equal(page.quickProbeState(plan).key,'');
 page.quickSelectionInFlight=0;vm.mode='direct';assert.equal(page.quickProbeState(plan).key,'');
});

test('mobile tab deactivation does not impersonate a loading proxy list; initial preview still can load', async () => {
  const {page,vm}=createHome();
  vm.groups=[{name:'Main',all:['n'],now:'n',type:'Selector'}];
  vm.profileCacheKey='good';
  page.active=true;
  page.previewPending=false;
  page.aboutToAppear();
  await flush();
  assert.equal(page.groupCount,1);
  assert.equal(page.showProxyLoading(),false);
  page.active=false;
  page.onActiveChanged();
  assert.equal(page.showProxyLoading(),false,'outgoing page stays visually stable');
  assert.equal(vm.cancelRefreshCalls,1);
  assert.equal(vm.cancelDelayCalls,1);
  const gate=deferred();
  vm.refreshImpl=()=>gate.promise;
  page.active=true;
  page.onActiveChanged();
  assert.equal(vm.refreshCalls.at(-1),true,'existing list refresh is silent');
  assert.equal(page.showProxyLoading(),false,'return does not flash loading');
  gate.resolve();
  await flush();
  page.previewPending=true;
  assert.equal(page.showProxyLoading(),true,'cold-start preview readiness is separate from tab activity');
  page.previewPending=false;
  page.loading=true;
  assert.equal(page.showProxyLoading(),true,'actual loading remains visible');
  page.loading=false;
  page.switching=true;
  assert.equal(page.showProxyLoading(),true,'actual mode switch remains visible');
  assert.match(read('components/HomeProxySection.ets'),/else if \(this\.showProxyLoading\(\)\)/);
  assert.match(read('pages/HomePage.ets'),/previewPending: !this\.previewReady/);
});

test('quick probe follows a scoped provider leaf, not its top-level namesake group', async () => {
  const { page, vm } = createHome();
  page.active = true;
  vm.profileCacheKey = 'fixture-content';
  vm.mode = 'global';
  vm.groups = [
    { name: 'GLOBAL', type: 'Selector', now: 'Main', all: ['Main'] },
    { name: 'Main', type: 'Selector', now: 'Target', all: ['Target'] },
    { name: 'Target', type: 'Selector', now: 'OtherNode', all: ['OtherNode'] }
  ];
  vm.proxies = { GLOBAL: vm.groups[0], Main: vm.groups[1], Target: vm.groups[2], OtherNode: {type:'Vless'} };
  let scoped = { name:'Target', type:'Socks5' };
  vm.proxyForGroup = (name, group) => group === 'Main' && name === 'Target' ? scoped : vm.proxies[name];
  const probe = page.quickProbeState({ main: 'GLOBAL' });
  page.runQuickProbe(probe.key);
  await flush();
  assert.deepEqual(vm.delayCalls, [['Target', 'Main']]);
  scoped = undefined;
  assert.equal(page.quickProbeState({ main: 'GLOBAL' }).key, '');
  page.runQuickProbe(probe.key);
  assert.equal(vm.delayCalls.length, 1);
});

for (const outcome of ['success', 'failure']) {
  test('home IP details stay hidden after a late ' + outcome + ' and reopen on demand', async () => {
    const source = read('pages/HomePage.ets');
    const bind = source.slice(source.indexOf('    this.checker.onChange ='), source.indexOf('    this.vm.onStateChange ='));
    const toggle = source.slice(source.indexOf('  private toggleIpCheck():'), source.indexOf('  @Builder\n  private HomeOverview'));
    const Home = new Function('I18n', stripTypeScriptTypes('class Home { bind(){' + bind + '}\n' + toggle + '}') +
      ';return Home;')({ t: k => k });
    const exit = read('service/ExitIp.ets');
    const result = deferred();
    let calls = 0;
    const Checker = new Function('queryExitIp', stripTypeScriptTypes(
      exit.slice(exit.indexOf('export class ExitCheckState')).replace(/export /g, '')) +
      ';return ExitChecker;')(() => { calls++; return result.promise; });
    const page = new Home();
    page.checker = new Checker();
    page.ipResult = page.checker.state ?? {busy:false,failed:false,checked:[],backup:false};
    page.isMounted = true;
    page.bind();
    page.checker.reset();
    page.toggleIpCheck();
    assert.ok(page.ipExpanded && page.ipResult.busy);
    page.toggleIpCheck();
    assert.equal(page.ipExpanded, false);
    if (outcome === 'failure') result.reject(Error('offline'));
    else result.resolve({ip:'192.0.2.1'});
    await flush();
    assert.equal(page.ipResult.busy, false);
    assert.equal(page.ipResult.failed, outcome === 'failure');
    assert.equal(page.ipExpanded, false);
    page.toggleIpCheck();
    assert.equal(page.ipExpanded, true);
    assert.equal(calls, 1);
    page.checker.reset();
    assert.equal(page.ipExpanded, false);
  });
}

test('cancelled home selection does not show a success toast or trigger an IP check', async () => {
  const {page, vm} = createHome();
  page.active = true;
  vm.groups = [{name:'Main',type:'Selector',now:'A',all:['A','B']}];
  const messages = [];
  page.toast = text => messages.push(text);
  page.onSelected = () => messages.push('selected');
  page.scheduleViewSync = () => {};
  vm.selectProxy = async () => false;
  await page.selectProxy('Main', 'B');
  assert.deepEqual(messages, []);
  assert.equal(page.quickSelectionInFlight, 0);
  vm.selectProxy = async () => { vm.groups[0].now = 'B'; return true; };
  await page.selectProxy('Main', 'B');
  assert.deepEqual(messages, ['selected', 'proxy_selected:B']);
});

test('real route planning publishes a nested provider leaf to the home card and notification', async () => {
  const bindings = homeBindings({saveCalls: []});
  bindings.mainProxyPlan = new Function(stripTypeScriptTypes(
    read('viewmodel/MainProxyPlan.ets').replace(/^import[^\n]+\n/gm, '').replace(/export /g, '')) +
    ';return mainProxyPlan;')();
  const Page = loadHomeClass(bindings);
  const page = new Page();
  page.getUIContext = () => ({getHostContext: () => ({cacheDir: '/synthetic-cache'})});
  page.active = true;
  const vm = page.vm;
  vm.mode = 'global';
  vm.profileCacheKey = 'v1';
  vm.groups = [['GLOBAL','Outer'],['Outer','Inner'],['Inner','Target'],['Target','OtherNode'],['Another','Target']]
    .map(([name,now]) => ({name,now,all:[now],type:'Selector'}));
  vm.proxies = Object.fromEntries(vm.groups.map(g => [g.name,g]));
  vm.proxies.OtherNode = {type:'Vless'};
  const members = {Inner:{name:'Target',type:'Socks5'},Another:{name:'Target',type:'Vless'}};
  vm.proxyForGroup = (name, group) => name === 'Target' ? members[group] : vm.proxies[name];
  const exits = [];
  const source = read('pages/HomePage.ets');
  const callbacks = source.slice(source.indexOf('        onSelected: () => {'), source.indexOf('        onQuickProbeChange:'));
  const home = {routeKey:'',checker:{reset(){}},isMounted:true,routeUpdateSeq:0};
  page.onRoute = new Function('backgroundKeeper', 'return ' + stripTypeScriptTypes('({' + callbacks + '});'))
    .call(home, {setExit: value => exits.push(value)}).onRoute;
  page.syncViewState();
  await flush();
  assert.equal(home.routeExit, 'Target');
  assert.deepEqual(exits, ['Target']);
  assert.deepEqual(page.cachedPlan.groups.map(g => g.name), ['GLOBAL','Outer','Inner']);
  assert.equal(page.quickProbeState(page.cachedPlan).group, 'Inner');
  delete members.Inner;
  vm.proxies = {...vm.proxies};
  page.syncViewState();
  await flush();
  assert.equal(home.routeExit, '');
  assert.equal(page.quickProbeState(page.cachedPlan).key, '');
});

test('a successful home selection schedules one automatic IP check that survives the 16ms route refresh', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const source = read('pages/HomePage.ets');
  const callbacks = source.slice(source.indexOf('        onSelected: () => {'), source.indexOf('        onQuickProbeChange:'));
  const exit = read('service/ExitIp.ets');
  let calls = 0;
  const Checker = new Function('queryExitIp', stripTypeScriptTypes(
    exit.slice(exit.indexOf('export class ExitCheckState')).replace(/export /g, '')) +
    ';return ExitChecker;')(async () => { calls++; return {ip:'192.0.2.1'}; });
  const home = {checker: new Checker(), state:{connected:true}, autoCheckExitIp:true, routeKey:'',isMounted:true,routeUpdateSeq:0};
  const {page,vm} = createHome();
  Object.assign(page, new Function('backgroundKeeper','I18n','return ' + stripTypeScriptTypes('({' + callbacks + '});'))
    .call(home, {setExit(){}}, {t:k=>k}));
  page.active = true;
  vm.groups = [{name:'Main',type:'Selector',now:'A',all:['A','B']}];
  vm.selectProxy = async (_,name) => {
    vm.groups[0].now = name;
    page.scheduleViewSync();
    return true;
  };
  page.syncViewState();
  await page.selectProxy('Main','B');
  t.mock.timers.tick(16);
  await flush();
  assert.equal(home.routeExit,'B');
  t.mock.timers.tick(433);
  assert.equal(calls,0);
  t.mock.timers.tick(1);
  assert.equal(calls,1);
  home.autoCheckExitIp = false;
  await page.selectProxy('Main','A');
  t.mock.timers.tick(600);
  assert.equal(calls,1);
  home.autoCheckExitIp = true;
  home.state.connected = false;
  await page.selectProxy('Main','B');
  t.mock.timers.tick(600);
  assert.equal(calls,1);
});
