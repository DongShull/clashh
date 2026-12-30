import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';

const read = (name) => readFileSync(new URL('../entry/src/main/ets/' + name, import.meta.url), 'utf8');
const plain = (source) => stripTypeScriptTypes(source.replace(/^import[\s\S]*?;\n/gm, '').replace(/\bexport /g, ''));
const RPC = { QueryProxyGroup: 5, HealthCheck: 6, QueryTunnelState: 15, ChangeProxy: 7, SetOptionState: 8, UpdateProvider: 9, ValidConfig: 11, Load: 3 };
for (const [name, id] of Object.entries(RPC)) RPC[id] = name;

const identity = (uid, version, revision, token, extra = {}) =>
  ({ profileId: uid, configVersion: version, configRevision: revision, runtimeToken: token, ...extra });
const deferred = () => {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

function snapshot(identityValue, groups, leaves = {}) {
  const proxies = {};
  for (const [name, type] of Object.entries(leaves)) proxies[name] = { name, type, history: [] };
  for (const group of groups) {
    const all = Array.isArray(group.all) ? group.all.slice() : ['node-a', 'node-b', 'DIRECT'];
    for (const member of all) {
      if (!(member in proxies) && !groups.some((g) => g.name === member)) {
        proxies[member] = { name: member, type: member === 'DIRECT' ? 'Direct' : member === 'REJECT' ? 'Reject' : 'Vless', history: [] };
      }
    }
    proxies[group.name] = { ...group, all };
  }
  return JSON.stringify({ ...identityValue, proxies });
}

const defaultGroups = (state) => [
  { name: 'Proxy', type: 'Selector', all: ['node-a', 'node-b', 'DIRECT'], now: state.selected.Proxy ?? 'node-a' },
  { name: 'Media', type: 'Selector', all: ['node-a', 'node-b', 'DIRECT'], now: state.selected.Media ?? 'node-a' },
  { name: 'GLOBAL', type: 'Selector', all: ['node-a', 'node-b', 'DIRECT'], now: state.selected.GLOBAL ?? 'DIRECT' }
];

/**
 * Loads the real ProxyViewModel, ProfileRepository, ProfileOperationQueue and
 * ProfileOperationLease from production sources and shares one real lease.
 * Only the platform kernel/file system boundary is replaced by deterministic
 * in-memory objects and explicit deferred barriers.
 */
function createHarness(options = {}) {
  const leases = new Function(plain(read('service/ProfileOperationLease.ets')) +
    ';return {beginSelectionCommit,acquireConnectionLease,tryAcquireProfileLease,acquireProfileLeaseWait,ownsProfileLease,releaseProfileLease,waitForPreviewReadLease};')();
  const target = '/fixture/profiles/p.yaml';
  const qTarget = '/fixture/profiles/q.yaml';
  const files = new Map([[target, options.pContent ?? 'v1'], [qTarget, options.qContent ?? 'q-other']]);
  let store = { profiles: [
    { uid: 'p', type: 'remote', url: 'https://example.invalid/p', name: 'P', updated: 1 },
    { uid: 'q', type: 'local', name: 'Q', updated: 1 }
  ], current: options.current ?? 'p' };
  options.prepareStore?.(store);
  const events = { validate: [], loads: [], writes: [], saves: [], operations: [], timeline: [] };
  const app = new Map();
  const AppStorage = { get: (key) => app.get(key), setOrCreate: (key, value) => app.set(key, value) };
  const io = {
    readText: async (path) => { if (!files.has(path)) throw Error('missing ' + path); return files.get(path); },
    unlink: async (path) => { files.delete(path); }
  };
  const Queue = new Function(plain(read('service/SubscriptionPolicy.ets')) + ';return ProfileOperationQueue;')();
  const Repo = new Function(
    'lease', 'ProfileOperationQueue', 'I18n', 'ProfileType', 'fileIo', 'ensureCoreProfile', 'isProfileRestoreInProgress',
    'inspectSubscriptionUrl', 'validateConfigInCore', 'profileContentKey', 'AppStorage', 'inspectConfigContentAsync',
    'const tryAcquireProfileLease=lease.tryAcquireProfileLease;const ownsProfileLease=lease.ownsProfileLease;const releaseProfileLease=lease.releaseProfileLease;' +
    plain(read('service/ProfileRepository.ets')) + ';return ProfileRepository;'
  )(
    leases, Queue, { t: (key) => key }, { Remote: 'remote', Local: 'local' }, io,
    async (...args) => { events.loads.push(args); events.operations.push('Load'); },
    () => false, (url) => ({ valid: /^https:\/\//i.test(url), secure: /^https:\/\//i.test(url) }),
    async (...args) => { events.validate.push(args); events.operations.push('ValidConfig'); return { valid: true, errorKind: '', message: '', transient: false }; },
    async (uid, content) => 'ver-' + uid + '-' + content,
    AppStorage,
    async (content) => ({ valid: typeof content === 'string' && content.length > 0 && content !== 'broken', groupCount: 2 })
  );
  Repo.prototype.newUid = () => 'txn-new';
  Repo.prototype.listInternal = async () => structuredClone({ profiles: store.profiles, current: store.current });
  Repo.prototype.ensureSubscriptionUrl = () => {};
  Repo.prototype.download = async (...args) => { events.operations.push('Download'); return 'new'; };
  Repo.prototype.exists = async (path) => files.has(path);
  Repo.prototype.readTextIfExists = async (path) => files.get(path);
  Repo.prototype.writeText = async (path, value) => { events.writes.push(path); files.set(path, value); };
  Repo.prototype.removeQuietly = async (path) => { files.delete(path); };
  Repo.prototype.writeProfileContent = async (uid, body) => {
    events.writes.push('primary:' + uid);
    files.set(uid === 'p' ? target : qTarget, body);
  };
  Repo.prototype.saveIndex = async (nextStore) => {
    events.operations.push('saveIndex');
    events.timeline.push('saveIndex');
    events.saves.push(structuredClone(nextStore));
    if (state.failSave) throw Error('disk');
    store = structuredClone(nextStore);
  };

  const state = {
    runtime: identity('p', 'ver-p-v1', 1, 'tok-p-1'),
    requests: [], loads: [], persists: [], saves: [], modeWrites: [], modeNotifies: 0,
    selected: {}, handler: null, onEnsure: null, onSaveRuntimeMode: null,
    acquireCalls: [], beforeAcquire: null, notifies: 0, failSave: false,
    groups: options.groups ?? defaultGroups, leaves: options.leaves ?? {}
  };
  const client = {
    request: async (method, params = [], timeout) => {
      state.requests.push({ method, params, timeout });
      if (state.handler) {
        const handled = await state.handler(method, params, timeout);
        if (handled !== undefined) return handled;
      }
      if (method === RPC.QueryTunnelState) return JSON.stringify(state.runtime);
      if (method === RPC.QueryProxyGroup) return snapshot(state.runtime, state.groups(state), state.leaves);
      if (method === RPC.ChangeProxy) { state.selected[params[0]] = params[1]; return ''; }
      if (method === RPC.SetOptionState) return '';
      if (method === RPC.UpdateProvider) return '{"status":"ok"}';
      throw Error('unexpected RPC ' + method);
    }
  };
  const acquireProfileLeaseWait = async (timeoutMs, allowConnectionWait) => {
    state.acquireCalls.push(timeoutMs);
    if (state.beforeAcquire) {
      const gate = state.beforeAcquire;
      state.beforeAcquire = null;
      gate.entered?.resolve();
      await gate.promise;
    }
    return leases.acquireProfileLeaseWait(timeoutMs, allowConnectionWait);
  };
  const bindings = {
    ClashClient: { getInstance: () => client }, RpcMethod: RPC, I18n: { t: (key) => key },
    isProxyGroup: (type) => ['Selector', 'URLTest', 'Fallback', 'LoadBalance', 'Relay'].includes(type),
    ProfileRepository: Repo,
    ensureCoreProfile: async (...args) => {
      state.loads.push(args);
      if (state.onEnsure) await state.onEnsure(...args);
      return client;
    },
    beginSelectionCommit: leases.beginSelectionCommit,
    waitForPreviewReadLease: (isCurrent, pause, maxAttempts) =>
      leases.waitForPreviewReadLease(isCurrent, async () => { await new Promise((resolve) => setImmediate(resolve)); }, maxAttempts),
    acquireProfileLeaseWait,
    releaseProfileLease: leases.releaseProfileLease,
    ownsProfileLease: leases.ownsProfileLease,
    beginDelayProbeUse: () => {}, endDelayProbeUse: () => {},
    saveRuntimeMode: async (ctx, mode) => {
      state.saves.push(mode);
      if (state.onSaveRuntimeMode) await state.onSaveRuntimeMode(mode);
    },
    standaloneGlobal: (groups) => groups.find((g) => g.name === 'GLOBAL' && groups.length === 1),
    notifyProxyModeChanged: () => { state.modeNotifies++; }
  };
  const exported = new Function(...Object.keys(bindings),
    plain(read('viewmodel/ProxyViewModel.ets')) + ';return {ProxyViewModel};')(...Object.values(bindings));
  const newViewModel = () => {
    const model = new exported.ProxyViewModel();
    model.onChange = () => { state.notifies++; };
    return model;
  };
  const vm = newViewModel();
  const context = { filesDir: '/fixture' };
  const leaseFree = () => {
    const probe = leases.tryAcquireProfileLease(false);
    if (probe !== 0) leases.releaseProfileLease(probe);
    return probe !== 0;
  };
  const count = (method) => state.requests.filter((r) => r.method === method).length;
  return {
    vm, newViewModel, context, leases, leaseFree, files, target, qTarget, events, state, client, count,
    get store() { return store; },
    get repository() { return vm.repository; }
  };
}

async function readyHarness(options = {}) {
  const h = createHarness(options);
  await h.vm.refresh(h.context, true, false);
  assert.equal(h.leaseFree(), true, 'initial refresh must release its read lease');
  h.state.notifies = 0;
  h.state.acquireCalls.length = 0;
  return h;
}

function savedSelection(h) {
  return h.store.profiles.find((p) => p.uid === 'p').proxySelected;
}

// ---------------------------------------------------------------------------
// P1-2: mode commands keep the identity captured at invocation across waits.
// ---------------------------------------------------------------------------

test('setMode waiting on the lease is invalidated by cancelRefresh with zero RPC/save and stays usable', async () => {
  const h = await readyHarness();
  const { vm, state, leases } = h;
  vm.mode = 'rule';
  state.notifies = 0;
  const groupsBefore = vm.groups.map((g) => ({ name: g.name, now: g.now }));
  const proxiesBefore = JSON.stringify(vm.proxies);
  const held = leases.tryAcquireProfileLease(false);
  assert.notEqual(held, 0);
  const pending = vm.setMode('direct');
  assert.deepEqual(state.acquireCalls, [30000], 'setMode waits on the exclusive profile lease');
  vm.cancelRefresh();
  const epochAfterCancel = vm.refreshEpoch;
  leases.releaseProfileLease(held);
  await assert.rejects(pending, /CONFIG_IDENTITY_MISMATCH/);
  assert.equal(h.count(RPC.SetOptionState), 0);
  assert.deepEqual(state.saves, []);
  assert.equal(state.modeNotifies, 0);
  assert.equal(vm.mode, 'rule');
  assert.equal(vm.loading, false);
  assert.equal(vm.waitingForCore, false);
  assert.equal(vm.error, '');
  assert.equal(vm.refreshEpoch, epochAfterCancel);
  assert.equal(vm.profileUid, 'p');
  assert.equal(vm.profileCacheKey, 'ver-p-v1');
  assert.equal(vm.runtimeToken, 'tok-p-1');
  assert.equal(vm.configRevision, 1);
  assert.deepEqual(vm.groups.map((g) => ({ name: g.name, now: g.now })), groupsBefore);
  assert.equal(JSON.stringify(vm.proxies), proxiesBefore);
  assert.equal(state.notifies, 0, 'no new page notification from the invalidated mode request');
  assert.equal(h.leaseFree(), true, 'queued mode waiter releases the granted lease after rejecting');

  await vm.setMode('global');
  assert.equal(h.count(RPC.SetOptionState), 1, 'the next user intent is usable and executes once');
  assert.deepEqual(state.saves, ['global']);
  assert.equal(state.modeNotifies, 1);
  assert.equal(vm.mode, 'global');
  assert.equal(h.leaseFree(), true);
});

test('setMode queued behind a silent refresh that adopts B never sends a request or persists and later works on B', async () => {
  const h = await readyHarness();
  const { vm, state, leases } = h;
  vm.mode = 'rule';
  h.store.current = 'q';
  h.files.set(h.qTarget, 'v2');
  state.runtime = identity('q', 'ver-q-v2', 2, 'tok-q-2');
  const gate = deferred();
  const entered = deferred();
  state.onEnsure = async () => { entered.resolve(); await gate.promise; };
  const refreshing = vm.refresh(h.context, true, false);
  await entered.promise;
  state.onEnsure = null;
  assert.equal(h.leaseFree(), false, 'silent refresh holds the real profile lease while loading');
  const pending = vm.setMode('direct');
  assert.deepEqual(state.acquireCalls, [30000]);
  gate.resolve();
  await refreshing;
  await assert.rejects(pending, /CONFIG_IDENTITY_MISMATCH/);
  assert.equal(h.count(RPC.SetOptionState), 0);
  assert.deepEqual(state.saves, []);
  assert.equal(state.modeNotifies, 0);
  assert.equal(vm.mode, 'rule', 'B adopted by the refresh is not overwritten by the stale mode intent');
  assert.equal(vm.profileUid, 'q');
  assert.equal(vm.profileCacheKey, 'ver-q-v2');
  assert.equal(vm.runtimeToken, 'tok-q-2');
  assert.equal(vm.configRevision, 2);
  assert.ok(vm.groups.some((g) => g.name === 'Proxy'));
  assert.equal(vm.loading, false);
  assert.equal(vm.waitingForCore, false);
  assert.equal(vm.error, '');
  assert.equal(h.leaseFree(), true);

  await vm.setMode('global');
  assert.equal(h.count(RPC.SetOptionState), 1);
  const sent = state.requests.filter((r) => r.method === RPC.SetOptionState)[0];
  assert.equal(sent.params[0], JSON.stringify({ mode: 'global' }));
  assert.equal(sent.params[1], false);
  assert.deepEqual(JSON.parse(sent.params[2]), identity('q', 'ver-q-v2', 2, 'tok-q-2'));
  assert.deepEqual(state.saves, ['global']);
  assert.equal(vm.mode, 'global');
  assert.equal(h.leaseFree(), true);
});

test('a normal setMode succeeds exactly once and adopts the rotated runtime token/revision', async () => {
  const h = await readyHarness();
  const { vm, state } = h;
  const proxyKeysBefore = Object.keys(vm.proxies).sort();
  const tunnelCountBefore = h.count(RPC.QueryTunnelState);
  state.handler = (method, params) => {
    if (method === RPC.SetOptionState) {
      assert.equal(params[0], JSON.stringify({ mode: 'direct' }));
      assert.equal(params[1], false);
      assert.deepEqual(JSON.parse(params[2]), identity('p', 'ver-p-v1', 1, 'tok-p-1'));
      state.runtime = identity('p', 'ver-p-v1', 2, 'tok-p-2');
      return '';
    }
    return undefined;
  };
  await vm.setMode('direct');
  assert.equal(h.count(RPC.SetOptionState), 1);
  assert.equal(h.count(RPC.QueryTunnelState) - tunnelCountBefore, 1, 'the reload is confirmed once');
  assert.deepEqual(state.saves, ['direct']);
  assert.equal(state.modeNotifies, 1);
  assert.equal(vm.mode, 'direct');
  assert.equal(vm.loading, false);
  assert.equal(vm.waitingForCore, false);
  assert.equal(vm.error, '');
  assert.equal(vm.profileUid, 'p');
  assert.equal(vm.profileCacheKey, 'ver-p-v1');
  assert.equal(vm.runtimeToken, 'tok-p-2');
  assert.equal(vm.configRevision, 2);
  assert.deepEqual(Object.keys(vm.proxies).sort(), proxyKeysBefore);
  assert.equal(vm.groups.find((g) => g.name === 'Proxy').now, 'node-a');
  assert.equal(h.leaseFree(), true);

  // The adopted identity authorizes the next operation with the rotated fields.
  state.handler = null;
  await vm.selectProxy('Proxy', 'node-b');
  const change = state.requests.find((r) => r.method === RPC.ChangeProxy);
  assert.deepEqual(JSON.parse(change.params[2]), identity('p', 'ver-p-v1', 2, 'tok-p-2'));
  assert.equal(savedSelection(h).Proxy, 'node-b');
  assert.equal(h.leaseFree(), true);
});

test('refresh legally adopts a same-UID content-update reload with new version, token and revision', async () => {
  const h = await readyHarness();
  const { vm, state } = h;
  const oldProxyKeys = Object.keys(vm.proxies);
  h.files.set(h.target, 'v2');
  state.runtime = identity('p', 'ver-p-v2', 2, 'tok-p-v2');
  state.selected.Proxy = 'node-b';
  await vm.refresh(h.context, true, false);
  assert.equal(vm.profileUid, 'p');
  assert.equal(vm.profileCacheKey, 'ver-p-v2');
  assert.equal(vm.runtimeToken, 'tok-p-v2');
  assert.equal(vm.configRevision, 2);
  assert.equal(vm.groups.find((g) => g.name === 'Proxy').now, 'node-b');
  assert.ok(vm.proxies['node-b']);
  assert.deepEqual(Object.keys(vm.proxies).sort(), oldProxyKeys.sort());
  assert.equal(vm.error, '');
  assert.equal(h.leaseFree(), true);
  assert.equal(h.count(RPC.QueryProxyGroup), 2);

  // The updated content identity is the one used by later selections and passes repo verification.
  await vm.selectProxy('Proxy', 'DIRECT');
  assert.equal(savedSelection(h).Proxy, 'DIRECT');
  assert.equal(state.selected.Proxy, 'DIRECT');
  assert.equal(vm.groups.find((g) => g.name === 'Proxy').now, 'DIRECT');
});

test('A→B→A while setMode waits cannot revive the old intent even when the final identity matches A', async () => {
  const h = await readyHarness();
  const { vm, state } = h;
  const gate = deferred();
  const entered = deferred();
  state.beforeAcquire = { promise: gate.promise, entered };
  const pending = vm.setMode('global');
  await entered.promise;

  h.store.current = 'q';
  h.files.set(h.qTarget, 'v2');
  state.runtime = identity('q', 'ver-q-v2', 2, 'tok-q-2');
  await vm.refresh(h.context, true, false);
  assert.equal(vm.profileUid, 'q');
  assert.equal(vm.runtimeToken, 'tok-q-2');

  h.store.current = 'p';
  state.runtime = identity('p', 'ver-p-v1', 1, 'tok-p-1');
  await vm.refresh(h.context, true, false);
  assert.equal(vm.profileUid, 'p');
  assert.equal(vm.profileCacheKey, 'ver-p-v1');
  assert.equal(vm.runtimeToken, 'tok-p-1');
  assert.equal(vm.configRevision, 1);
  assert.equal(vm.groups.find((g) => g.name === 'Proxy').now, 'node-a');

  gate.resolve();
  await assert.rejects(pending, /CONFIG_IDENTITY_MISMATCH/);
  assert.equal(h.count(RPC.SetOptionState), 0);
  assert.deepEqual(state.saves, []);
  assert.equal(state.modeNotifies, 0);
  assert.notEqual(vm.mode, 'global');
  assert.equal(vm.profileUid, 'p');
  assert.equal(vm.runtimeToken, 'tok-p-1');
  assert.equal(h.leaseFree(), true);

  await vm.setMode('rule');
  assert.equal(h.count(RPC.SetOptionState), 1);
  assert.deepEqual(state.saves, ['rule']);
  assert.equal(vm.mode, 'rule');
  assert.equal(h.leaseFree(), true);
});

test('a kernel rejection of SetOptionState rolls back with no mode or preference persistence and releases the lease', async () => {
  const h = await readyHarness();
  const { vm, state } = h;
  vm.mode = 'rule';
  const groupsBefore = vm.groups.map((g) => ({ name: g.name, now: g.now }));
  state.handler = (method) => {
    if (method === RPC.SetOptionState) throw Error('kernel rejected mode');
    return undefined;
  };
  await assert.rejects(vm.setMode('global'), /kernel rejected mode/);
  assert.equal(h.count(RPC.SetOptionState), 1);
  assert.deepEqual(state.saves, []);
  assert.equal(state.modeNotifies, 0);
  assert.equal(vm.mode, 'rule');
  assert.equal(vm.loading, false);
  assert.equal(vm.waitingForCore, false);
  assert.equal(vm.error, '');
  assert.equal(vm.profileUid, 'p');
  assert.equal(vm.profileCacheKey, 'ver-p-v1');
  assert.equal(vm.runtimeToken, 'tok-p-1');
  assert.equal(vm.configRevision, 1);
  assert.deepEqual(vm.groups.map((g) => ({ name: g.name, now: g.now })), groupsBefore);
  assert.equal(h.leaseFree(), true);

  state.handler = null;
  await vm.setMode('global');
  assert.equal(h.count(RPC.SetOptionState), 2);
  assert.deepEqual(state.saves, ['global']);
  assert.equal(vm.mode, 'global');
  assert.equal(h.leaseFree(), true);
});

test('setMode with a mismatched post-reload identity does not report success or persist', async () => {
  const h = await readyHarness();
  const { vm, state } = h;
  vm.mode = 'rule';
  state.handler = (method) => {
    if (method === RPC.SetOptionState) return '';
    if (method === RPC.QueryTunnelState) return JSON.stringify(identity('q', 'ver-q-v2', 2, 'tok-q-2'));
    return undefined;
  };
  await assert.rejects(vm.setMode('global'), /CONFIG_IDENTITY_MISMATCH/);
  assert.equal(h.count(RPC.SetOptionState), 1);
  assert.deepEqual(state.saves, []);
  assert.equal(state.modeNotifies, 0);
  assert.equal(vm.mode, 'rule');
  assert.equal(vm.profileUid, 'p');
  assert.equal(vm.runtimeToken, 'tok-p-1');
  assert.equal(vm.configRevision, 1);
  assert.equal(h.leaseFree(), true);
});

test('setMode waiting for the lease times out without sending, leaves the holder intact and later remains usable', async (t) => {
  const h = await readyHarness();
  const { vm, state, leases } = h;
  const initialMode = vm.mode;
  const held = leases.tryAcquireProfileLease(false);
  assert.notEqual(held, 0);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let pending;
  try {
    pending = vm.setMode('global');
    assert.deepEqual(state.acquireCalls, [30000]);
    t.mock.timers.tick(30000);
    await assert.rejects(pending, /rpc_request_timeout/);
  } finally {
    t.mock.timers.reset();
  }
  assert.equal(h.count(RPC.SetOptionState), 0);
  assert.deepEqual(state.saves, []);
  assert.equal(state.modeNotifies, 0);
  assert.equal(vm.mode, initialMode);
  assert.equal(leases.ownsProfileLease(held), true, 'the timeout must not release another holder');
  assert.equal(leases.ownsProfileLease(held + 1000), false);
  leases.releaseProfileLease(held);
  assert.equal(h.leaseFree(), true);

  await vm.setMode('global');
  assert.equal(h.count(RPC.SetOptionState), 1);
  assert.deepEqual(state.saves, ['global']);
  assert.equal(vm.mode, 'global');
  assert.equal(h.leaseFree(), true);
});

test('consecutive mode switches with delayed preference write keep the last intent and use the newest identity', async () => {
  const h = await readyHarness();
  const { vm, state } = h;
  state.handler = (method, params) => {
    if (method === RPC.SetOptionState) {
      state.modeWrites.push(params.map((p) => p));
      const next = state.modeWrites.length + 1;
      state.runtime = identity('p', 'ver-p-v1', next, 'tok-p-' + next, { mode: JSON.parse(params[0]).mode });
      return '';
    }
    return undefined;
  };
  const firstWrite = deferred();
  const firstWriteEntered = deferred();
  state.onSaveRuntimeMode = async (mode) => {
    if (mode === 'direct') {
      firstWriteEntered.resolve();
      await firstWrite.promise;
    }
  };
  const first = vm.setMode('direct');
  await firstWriteEntered.promise;
  assert.equal(vm.mode, 'direct');
  assert.deepEqual(state.saves, ['direct']);
  assert.equal(h.leaseFree(), false, 'readers cannot overtake the delayed preference write');
  assert.equal(state.modeWrites.length, 1);

  const second = vm.setMode('global');
  await new Promise(setImmediate);
  assert.equal(state.modeWrites.length, 1);
  firstWrite.resolve();
  await second;
  assert.equal(state.modeWrites.length, 2);
  assert.equal(state.modeWrites[0][0], JSON.stringify({ mode: 'direct' }));
  assert.deepEqual(JSON.parse(state.modeWrites[0][2]), identity('p', 'ver-p-v1', 1, 'tok-p-1'));
  assert.equal(state.modeWrites[1][0], JSON.stringify({ mode: 'global' }));
  assert.deepEqual(JSON.parse(state.modeWrites[1][2]), identity('p', 'ver-p-v1', 2, 'tok-p-2'));
  assert.equal(vm.mode, 'global');
  assert.equal(vm.runtimeToken, 'tok-p-3');
  assert.equal(vm.configRevision, 3);
  assert.deepEqual(state.saves, ['direct', 'global']);
  assert.equal(state.modeNotifies, 2);

  await first;
  assert.equal(vm.mode, 'global', 'the earlier delayed save completion cannot overwrite the last intent');
  assert.equal(vm.runtimeToken, 'tok-p-3');
  assert.equal(vm.configRevision, 3);
  assert.equal(state.modeWrites.length, 2);
  assert.deepEqual(state.saves, ['direct', 'global']);
  assert.equal(h.leaseFree(), true);
});

// ---------------------------------------------------------------------------
// P2-1: selection ordering, rollback, group isolation, preselect and repo switch.
// ---------------------------------------------------------------------------

test('rapid same-group selection: blocked node-b confirmation cannot overwrite later DIRECT in kernel, UI, index or reload', async () => {
  const h = await readyHarness();
  const { vm, state, events } = h;
  const block = deferred();
  const entered = deferred();
  let tunnelCalls = 0;
  const changes = [];
  state.handler = (method, params) => {
    if (method === RPC.ChangeProxy) {
      changes.push([params[0], params[1]]);
      state.selected[params[0]] = params[1];
      return '';
    }
    if (method === RPC.QueryTunnelState) {
      tunnelCalls++;
      if (tunnelCalls === 1) {
        entered.resolve();
        return block.promise.then(() => JSON.stringify(state.runtime));
      }
    }
    return undefined;
  };
  let firstDone = false;
  const first = vm.selectProxy('Proxy', 'node-b');
  first.then(() => { firstDone = true; });
  await entered.promise;
  assert.deepEqual(changes, [['Proxy', 'node-b']]);
  assert.equal(state.selected.Proxy, 'node-b', 'the kernel accepted the first ChangeProxy');
  assert.equal(vm.groups.find((g) => g.name === 'Proxy').now, 'node-a', 'UI waits for confirmation');
  assert.equal(events.saves.length, 0, 'nothing persisted before confirmation');

  await vm.selectProxy('Proxy', 'DIRECT');
  assert.equal(firstDone, false, 'the old confirmation is still blocked while the new selection finishes');
  assert.deepEqual(changes, [['Proxy', 'node-b'], ['Proxy', 'DIRECT']]);
  assert.equal(state.selected.Proxy, 'DIRECT');
  assert.equal(vm.groups.find((g) => g.name === 'Proxy').now, 'DIRECT');
  assert.equal(vm.groups.find((g) => g.name === 'Media').now, 'node-a');
  assert.deepEqual(savedSelection(h), { Proxy: 'DIRECT' });
  assert.equal(events.saves.length, 1);
  assert.equal(events.saves[0].profiles.find((p) => p.uid === 'p').proxySelected.Proxy, 'DIRECT');
  assert.equal(events.saves[0].current, 'p');
  const queryCountBeforeRelease = h.count(RPC.QueryProxyGroup);

  block.resolve();
  await first;
  assert.equal(firstDone, true);
  assert.equal(state.selected.Proxy, 'DIRECT');
  assert.equal(vm.groups.find((g) => g.name === 'Proxy').now, 'DIRECT', 'late node-b completion cannot pollute display');
  assert.deepEqual(savedSelection(h), { Proxy: 'DIRECT' });
  assert.equal(events.saves.length, 1, 'the stale request must not write node-b after DIRECT');
  assert.ok(events.saves.every((s) => s.profiles.find((p) => p.uid === 'p').proxySelected.Proxy === 'DIRECT'));
  assert.deepEqual(changes, [['Proxy', 'node-b'], ['Proxy', 'DIRECT']]);
  assert.equal(h.count(RPC.QueryProxyGroup), queryCountBeforeRelease, 'stale completion issues no refreshing snapshot');
  assert.equal(h.leaseFree(), true);
  assert.deepEqual(await h.repository.list().then((s) => s.profiles.find((p) => p.uid === 'p').proxySelected), { Proxy: 'DIRECT' });

  state.handler = null;
  const reloaded = h.newViewModel();
  const savesBeforeReload = events.saves.length;
  await reloaded.refresh(h.context, true, false);
  assert.equal(reloaded.profileUid, 'p');
  assert.equal(reloaded.groups.find((g) => g.name === 'Proxy').now, 'DIRECT');
  assert.equal(events.saves.length, savesBeforeReload, 'reload is read-only and preserves the DIRECT index');
});

test('rapid same-group selection: when the second ChangeProxy fails, the accepted first result is restored from kernel state', async () => {
  const h = await readyHarness();
  const { vm, state, events } = h;
  const block = deferred();
  const entered = deferred();
  let tunnelCalls = 0;
  const changes = [];
  state.handler = (method, params) => {
    if (method === RPC.ChangeProxy) {
      changes.push([params[0], params[1]]);
      if (params[1] === 'DIRECT') return Promise.reject(Error('kernel rejected direct'));
      state.selected[params[0]] = params[1];
      return '';
    }
    if (method === RPC.QueryTunnelState) {
      tunnelCalls++;
      if (tunnelCalls === 1) {
        entered.resolve();
        return block.promise.then(() => JSON.stringify(state.runtime));
      }
    }
    return undefined;
  };
  const first = vm.selectProxy('Proxy', 'node-b');
  await entered.promise;
  await assert.rejects(vm.selectProxy('Proxy', 'DIRECT'), /kernel rejected direct/);
  assert.equal(state.selected.Proxy, 'node-b', 'the rejected second selection leaves the kernel at node-b');
  assert.equal(events.saves.length, 0, 'failed second selection writes nothing');
  assert.equal(vm.groups.find((g) => g.name === 'Proxy').now, 'node-a');
  block.resolve();
  await first;
  assert.deepEqual(changes, [['Proxy', 'node-b'], ['Proxy', 'DIRECT']]);
  assert.equal(state.selected.Proxy, 'node-b');
  assert.equal(vm.groups.find((g) => g.name === 'Proxy').now, 'node-b', 'UI reflects the kernel actual node-b');
  assert.deepEqual(savedSelection(h), { Proxy: 'node-b' });
  assert.equal(events.saves.length, 1);
  assert.equal(events.saves[0].profiles.find((p) => p.uid === 'p').proxySelected.Proxy, 'node-b');
  assert.equal(h.leaseFree(), true);
});

test('different groups do not block or overwrite each other: Media finishes while Proxy ChangeProxy is in flight', async () => {
  const h = await readyHarness();
  const { vm, state, events } = h;
  const block = deferred();
  const entered = deferred();
  const changes = [];
  state.handler = (method, params) => {
    if (method === RPC.ChangeProxy) {
      changes.push([params[0], params[1]]);
      if (params[0] === 'Proxy') {
        entered.resolve();
        return block.promise.then(() => { state.selected.Proxy = params[1]; return ''; });
      }
      state.selected[params[0]] = params[1];
      return '';
    }
    return undefined;
  };
  const proxyWork = vm.selectProxy('Proxy', 'node-b');
  await entered.promise;
  assert.deepEqual(changes, [['Proxy', 'node-b']]);
  await vm.selectProxy('Media', 'node-b');
  assert.equal(state.selected.Media, 'node-b');
  assert.equal(vm.groups.find((g) => g.name === 'Media').now, 'node-b');
  assert.equal(vm.groups.find((g) => g.name === 'Proxy').now, 'node-a');
  assert.deepEqual(savedSelection(h), { Media: 'node-b' });
  assert.equal(events.saves.length, 1);
  assert.equal(events.saves[0].profiles.find((p) => p.uid === 'p').proxySelected.Proxy, undefined);

  block.resolve();
  await proxyWork;
  assert.deepEqual(changes, [['Proxy', 'node-b'], ['Media', 'node-b']]);
  assert.equal(state.selected.Proxy, 'node-b');
  assert.equal(state.selected.Media, 'node-b');
  assert.equal(vm.groups.find((g) => g.name === 'Proxy').now, 'node-b');
  assert.equal(vm.groups.find((g) => g.name === 'Media').now, 'node-b');
  assert.deepEqual(savedSelection(h), { Media: 'node-b', Proxy: 'node-b' });
  assert.equal(events.saves.length, 2, 'each group persisted exactly once, neither clobbered the other');
  assert.equal(events.saves[1].profiles.find((p) => p.uid === 'p').proxySelected.Media, 'node-b');
  assert.equal(h.leaseFree(), true);
});

test('same-named nodes are selected, displayed and persisted independently per group', async () => {
  const h = await readyHarness({
    groups: (state) => [
      { name: 'Proxy', type: 'Selector', all: ['node-a', 'shared', 'DIRECT'], now: state.selected.Proxy ?? 'node-a' },
      { name: 'Media', type: 'Selector', all: ['node-a', 'shared', 'DIRECT'], now: state.selected.Media ?? 'node-a' },
      { name: 'GLOBAL', type: 'Selector', all: ['shared', 'node-a', 'DIRECT'], now: state.selected.GLOBAL ?? 'DIRECT' }
    ]
  });
  const { vm, state, events } = h;
  const now = (group) => vm.groups.find((g) => g.name === group).now;
  await vm.selectProxy('Proxy', 'shared');
  assert.equal(state.selected.Proxy, 'shared');
  assert.equal(state.selected.Media, undefined);
  assert.equal(now('Proxy'), 'shared');
  assert.equal(now('Media'), 'node-a');
  assert.equal(now('GLOBAL'), 'DIRECT');
  assert.deepEqual(savedSelection(h), { Proxy: 'shared' });

  await vm.selectProxy('Media', 'shared');
  assert.equal(state.selected.Proxy, 'shared');
  assert.equal(state.selected.Media, 'shared');
  assert.equal(now('Proxy'), 'shared');
  assert.equal(now('Media'), 'shared');
  assert.deepEqual(savedSelection(h), { Proxy: 'shared', Media: 'shared' });
  assert.equal(events.saves.length, 2);
  assert.deepEqual(events.saves[1].profiles.find((p) => p.uid === 'p').proxySelected, { Proxy: 'shared', Media: 'shared' });

  await vm.selectProxy('Media', 'node-a');
  assert.equal(state.selected.Media, 'node-a');
  assert.equal(now('Proxy'), 'shared', 'changing one same-named node must not touch the other group');
  assert.equal(now('Media'), 'node-a');
  assert.deepEqual(savedSelection(h), { Proxy: 'shared', Media: 'node-a' });
  assert.equal(events.saves.length, 3);
  assert.equal(h.leaseFree(), true);
});

test('GLOBAL preselection from the saved index survives other group selections and later GLOBAL edits', async () => {
  const h = createHarness({
    prepareStore: (store) => { store.profiles.find((p) => p.uid === 'p').proxySelected = { GLOBAL: 'node-b' }; }
  });
  h.state.selected.GLOBAL = 'node-b';
  await h.vm.refresh(h.context, true, false);
  const { vm, state, events } = h;
  const now = (group) => vm.groups.find((g) => g.name === group).now;
  assert.equal(now('GLOBAL'), 'node-b');
  assert.equal(vm.savedGlobal, 'node-b');
  assert.equal(vm.needsGlobalChoice(), false, 'a saved valid GLOBAL choice is already preselected');
  state.notifies = 0;

  await vm.selectProxy('Proxy', 'node-b');
  assert.equal(now('Proxy'), 'node-b');
  assert.equal(now('GLOBAL'), 'node-b', 'selecting the same node name in Proxy leaves GLOBAL preselection alone');
  assert.equal(vm.savedGlobal, 'node-b');
  assert.deepEqual(savedSelection(h), { GLOBAL: 'node-b', Proxy: 'node-b' });

  await vm.selectProxy('GLOBAL', 'node-a');
  assert.equal(state.selected.GLOBAL, 'node-a');
  assert.equal(now('GLOBAL'), 'node-a');
  assert.equal(vm.savedGlobal, 'node-a');
  assert.deepEqual(savedSelection(h), { GLOBAL: 'node-a', Proxy: 'node-b' });
  assert.equal(events.saves.length, 2);

  state.handler = null;
  const reloaded = h.newViewModel();
  await reloaded.refresh(h.context, true, false);
  assert.equal(reloaded.savedGlobal, 'node-a');
  assert.equal(reloaded.needsGlobalChoice(), false);
  assert.equal(reloaded.groups.find((g) => g.name === 'GLOBAL').now, 'node-a');
  assert.equal(reloaded.groups.find((g) => g.name === 'Proxy').now, 'node-b');
  assert.equal(events.saves.length, 2);
});

test('standalone GLOBAL requires a first choice and persists it once', async () => {
  const h = await readyHarness({
    groups: (state) => [{ name: 'GLOBAL', type: 'Selector', all: ['node-a', 'node-b', 'DIRECT'], now: state.selected.GLOBAL ?? 'DIRECT' }]
  });
  const { vm, state, events } = h;
  assert.equal(vm.needsGlobalChoice(), true, 'no saved choice means GLOBAL must be preselected by the user');
  await vm.selectProxy('GLOBAL', 'node-b');
  assert.equal(state.selected.GLOBAL, 'node-b');
  assert.equal(vm.groups.find((g) => g.name === 'GLOBAL').now, 'node-b');
  assert.equal(vm.savedGlobal, 'node-b');
  assert.equal(vm.needsGlobalChoice(), false);
  assert.deepEqual(savedSelection(h), { GLOBAL: 'node-b' });
  assert.equal(events.saves.length, 1);
  assert.equal(h.leaseFree(), true);
});

test('p→q during in-flight ChangeProxy keeps kernel identity, writes no selection and does not pollute UI', async () => {
  const h = await readyHarness();
  const { vm, state, events } = h;
  const block = deferred();
  const entered = deferred();
  const changes = [];
  state.handler = (method, params) => {
    if (method === RPC.ChangeProxy) {
      changes.push([params[0], params[1]]);
      entered.resolve();
      return block.promise.then(() => { state.selected[params[0]] = params[1]; return ''; });
    }
    return undefined;
  };
  const epochBefore = vm.refreshEpoch;
  const uidBefore = vm.profileUid;
  const runtimeBefore = JSON.stringify(state.runtime);
  const pending = vm.selectProxy('Proxy', 'node-b');
  await entered.promise;
  await h.repository.setCurrent('q');
  assert.equal(events.saves.length, 1);
  assert.deepEqual(events.saves[0].current, 'q');
  assert.equal(events.saves[0].profiles.find((p) => p.uid === 'p').proxySelected, undefined);
  assert.equal(h.store.current, 'q');
  assert.equal(JSON.stringify(state.runtime), runtimeBefore, 'repository-only switch keeps the kernel identity');
  assert.equal(vm.refreshEpoch, epochBefore, 'selection does not call the page cancel path');
  const queryBeforeRelease = h.count(RPC.QueryProxyGroup);

  block.resolve();
  await pending;
  assert.deepEqual(changes, [['Proxy', 'node-b']]);
  assert.equal(state.runtime.runtimeToken, 'tok-p-1');
  assert.equal(state.selected.Proxy, 'node-b', 'the remote ChangeProxy itself executed on the still-running kernel');
  assert.equal(events.saves.length, 1, 'no extra selection write for p while index is on q');
  assert.equal(events.saves[0].current, 'q');
  assert.equal(events.saves[0].profiles.find((p) => p.uid === 'p').proxySelected, undefined);
  assert.equal(h.store.current, 'q');
  assert.equal(savedSelection(h), undefined);
  assert.equal(vm.groups.find((g) => g.name === 'Proxy').now, 'node-a', 'stale p selection must not update display');
  assert.equal(vm.profileUid, uidBefore);
  assert.equal(vm.refreshEpoch, epochBefore);
  assert.equal(h.count(RPC.QueryProxyGroup), queryBeforeRelease);
  assert.equal(state.notifies, 0);
  assert.equal(h.leaseFree(), true);
});

test('p→q→p during in-flight ChangeProxy cannot revive the old selection epoch: no extra write or dirty display', async () => {
  const h = await readyHarness();
  const { vm, state, events } = h;
  const block = deferred();
  const entered = deferred();
  const changes = [];
  state.handler = (method, params) => {
    if (method === RPC.ChangeProxy) {
      changes.push([params[0], params[1]]);
      entered.resolve();
      return block.promise.then(() => { state.selected[params[0]] = params[1]; return ''; });
    }
    return undefined;
  };
  const epochBefore = vm.refreshEpoch;
  const runtimeBefore = JSON.stringify(state.runtime);
  const pending = vm.selectProxy('Proxy', 'node-b');
  await entered.promise;
  await h.repository.setCurrent('q');
  assert.equal(events.saves.length, 1);
  await h.repository.setCurrent('p');
  assert.equal(events.saves.length, 2, 'only the two index current changes were saved');
  assert.equal(h.store.current, 'p');
  assert.equal(savedSelection(h), undefined);
  assert.equal(JSON.stringify(state.runtime), runtimeBefore);
  assert.equal(vm.refreshEpoch, epochBefore, 'repository round trip did not cancel or reload the page VM');
  const queryBeforeRelease = h.count(RPC.QueryProxyGroup);

  block.resolve();
  await pending;
  assert.deepEqual(changes, [['Proxy', 'node-b']]);
  assert.equal(state.selected.Proxy, 'node-b');
  assert.equal(events.saves.length, 2, 'returning to p must not make the old captured switch epoch valid again');
  assert.equal(events.saves[1].current, 'p');
  assert.equal(events.saves[1].profiles.find((p) => p.uid === 'p').proxySelected, undefined);
  assert.equal(savedSelection(h), undefined);
  assert.equal(vm.groups.find((g) => g.name === 'Proxy').now, 'node-a');
  assert.equal(h.count(RPC.QueryProxyGroup), queryBeforeRelease);
  assert.equal(state.notifies, 0);
  assert.equal(vm.refreshEpoch, epochBefore);
  assert.equal(h.leaseFree(), true);
});

test('a normal selection with no repository switch writes exactly once and the reloaded VM keeps it', async () => {
  const h = await readyHarness();
  const { vm, state, events } = h;
  const requestCountBefore = h.count(RPC.ChangeProxy);
  await vm.selectProxy('Proxy', 'node-b');
  const change = state.requests.filter((r) => r.method === RPC.ChangeProxy).slice(requestCountBefore);
  assert.equal(change.length, 1);
  assert.deepEqual(change[0].params.slice(0, 2), ['Proxy', 'node-b']);
  assert.deepEqual(JSON.parse(change[0].params[2]), identity('p', 'ver-p-v1', 1, 'tok-p-1'));
  assert.equal(state.selected.Proxy, 'node-b');
  assert.equal(vm.groups.find((g) => g.name === 'Proxy').now, 'node-b');
  assert.deepEqual(savedSelection(h), { Proxy: 'node-b' });
  assert.equal(events.saves.length, 1, 'one selection means exactly one index write');
  assert.equal(events.saves[0].current, 'p');
  assert.equal(h.store.current, 'p');
  assert.equal(h.leaseFree(), true);

  state.handler = null;
  const reloaded = h.newViewModel();
  await reloaded.refresh(h.context, true, false);
  assert.equal(reloaded.profileUid, 'p');
  assert.equal(reloaded.groups.find((g) => g.name === 'Proxy').now, 'node-b');
  assert.equal(events.saves.length, 1);
});

for (const reason of ['cancel', 'repository round trip']) {
  test('queued second ChangeProxy never leaves the VM after ' + reason, async () => {
    const h = await readyHarness();
    const { vm, state } = h;
    const gate = deferred();
    state.handler = async (method) => {
      if (method === RPC.ChangeProxy) await gate.promise;
    };
    const first = vm.selectProxy('Proxy', 'node-b');
    const next = vm.selectProxy('Proxy', 'DIRECT');
    assert.equal(h.count(RPC.ChangeProxy), 1);
    if (reason === 'cancel') vm.cancelRefresh();
    else {
      await h.repository.setCurrent('q');
      await h.repository.setCurrent('p');
    }
    const writes = h.events.saves.length;
    gate.resolve();
    assert.deepEqual(await Promise.all([first, next]), [false, false]);
    assert.equal(h.count(RPC.ChangeProxy), 1);
    assert.equal(h.events.saves.length, writes);
    assert.equal(state.selected.Proxy, 'node-b');
    await vm.refresh(h.context);
    assert.equal(vm.groups.find(g => g.name === 'Proxy').now, 'node-b');
    assert.equal(await vm.selectProxy('Proxy', 'DIRECT'), true);
    assert.equal(savedSelection(h).Proxy, 'DIRECT');
  });
}

test('mode wait observes repository-only p → q → p, even without a VM refresh', async () => {
  const h = await readyHarness();
  const token = h.leases.tryAcquireProfileLease();
  const pending = h.vm.setMode('direct');
  try {
    await h.repository.setCurrent('q', token);
    await h.repository.setCurrent('p', token);
  } finally {
    h.leases.releaseProfileLease(token);
  }
  await assert.rejects(pending, /CONFIG_IDENTITY_MISMATCH/);
  assert.equal(h.count(RPC.SetOptionState), 0);
  assert.deepEqual(h.state.saves, []);
  assert.equal(h.state.modeNotifies, 0);
  assert.equal(h.leaseFree(), true);
  assert.equal(await h.vm.setMode('global'), true);
});

for (const scenario of ['same page', 'another page', 'second rejected']) {
  test('late mode readback respects the last confirmed switch on ' + scenario, async () => {
    const h = await readyHarness();
    const { vm, state } = h;
    const entered = deferred(), gate = deferred();
    let firstRead = true;
    state.handler = async (method, params) => {
      if (method === RPC.SetOptionState) {
        const { mode } = JSON.parse(params[0]);
        if (mode === 'global' && scenario === 'second rejected') throw Error('rejected');
        state.runtime = { ...state.runtime, mode, runtimeToken: mode, configRevision: state.runtime.configRevision + 1 };
      }
      if (method === RPC.QueryProxyGroup && firstRead) {
        const raw = snapshot(state.runtime, state.groups(state));
        firstRead = false;
        entered.resolve();
        await gate.promise;
        return raw;
      }
    };
    const first = vm.setMode('direct');
    await entered.promise;
    assert.ok(h.leaseFree());
    const current = scenario === 'another page' ? h.newViewModel() : vm;
    if (current !== vm) {
      vm.cancelRefresh();
      await current.refresh(h.context);
    }
    const rejected = scenario === 'second rejected';
    if (rejected) await assert.rejects(current.setMode('global'), /rejected/);
    else assert.equal(await current.setMode('global'), true);
    gate.resolve();
    assert.equal(await first, rejected);
    const expected = rejected ? 'direct' : 'global';
    assert.equal(current.mode, expected);
    assert.deepEqual(state.saves, rejected ? ['direct'] : ['direct', 'global']);
    assert.equal(state.modeNotifies, 1);
  });
}

test('real preferences writes are ordered even when opening the first store stalls or flush fails', async () => {
  const gate = deferred(), entered = deferred();
  const writes = [];
  let persisted = '', opened = 0;
  const preferences = { async getPreferences() {
    if (++opened === 1) { entered.resolve(); await gate.promise; }
    let pending;
    return {
      async put(key, value) { assert.equal(key, 'mode'); pending = value; writes.push(value); },
      async flush() { if (pending === 'rule') throw Error('storage'); persisted = pending; },
      async get(key, fallback) { return key === 'mode' ? persisted : fallback; }
    };
  }};
  const api = new Function('preferences', 'deviceInfo', plain(read('service/RuntimeSettings.ets')) +
    ';return {saveRuntimeMode, loadRuntimeSettings};')(preferences, {deviceType:'phone'});
  const first = api.saveRuntimeMode({}, 'direct');
  await entered.promise;
  const second = api.saveRuntimeMode({}, 'global');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(opened, 1);
  gate.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(writes, ['direct', 'global']);
  assert.equal((await api.loadRuntimeSettings({})).mode, 'global');
  const failed = api.saveRuntimeMode({}, 'rule');
  const retry = api.saveRuntimeMode({}, 'direct');
  await assert.rejects(failed, /storage/);
  await retry;
  assert.equal((await api.loadRuntimeSettings({})).mode, 'direct');
});

for (const source of ['other group', 'probe']) {
  test('full readback from ' + source + ' cannot revert a newer group choice', async () => {
    const h = await readyHarness();
    const { vm, state } = h;
    const entered = deferred(), gate = deferred();
    state.handler = async (method) => {
      if (method !== RPC.QueryProxyGroup) return;
      state.handler = null;
      const old = snapshot(state.runtime, state.groups(state));
      entered.resolve();
      await gate.promise;
      return old;
    };
    const pending = source === 'probe' ? vm.refreshAfterProbes(vm.delayGroupRun) : vm.selectProxy('Proxy', 'node-b');
    await entered.promise;
    await vm.selectProxy('Media', 'DIRECT');
    const now = () => vm.groups.find(g => g.name === 'Media').now;
    assert.equal(now(), 'DIRECT');
    gate.resolve();
    await pending;
    assert.equal(now(), 'DIRECT');
    assert.equal(vm.proxies.Media.now, 'DIRECT');
    assert.equal(savedSelection(h).Media, 'DIRECT');
    if (source === 'other group') assert.equal(savedSelection(h).Proxy, 'node-b');
  });
}

test('cross-VM reload waits for accepted choices, while an earlier stale mode intent is rejected', async () => {
  const h = await readyHarness();
  const other = h.newViewModel();
  await other.refresh(h.context);
  const gate = deferred(), entered = deferred(), wait = deferred();
  h.state.handler = async (method, params) => {
    if (method === RPC.ChangeProxy) {
      h.state.selected.Proxy = params[1]; // host mutation finished, response still in transit
      await gate.promise;
      return '';
    }
    if (method === RPC.SetOptionState) {
      h.state.selected.Proxy = savedSelection(h)?.Proxy ?? 'node-a';
      h.state.runtime = identity('p', 'ver-p-v1', 2, 'tok-p-2', { mode: 'global' });
    }
  };
  const first = h.vm.selectProxy('Proxy', 'node-b');
  const queued = h.vm.selectProxy('Proxy', 'DIRECT');
  h.state.beforeAcquire = { promise: wait.promise, entered };
  const pendingMode = h.vm.setMode('direct');
  await entered.promise;
  const reload = other.setMode('global');
  await new Promise(setImmediate);
  assert.equal(h.count(RPC.SetOptionState), 0);
  assert.equal(h.state.selected.Proxy, 'node-b');
  gate.resolve();
  await Promise.all([first, queued]);
  assert.equal(await reload, true);
  wait.resolve();
  await assert.rejects(pendingMode, /CONFIG_IDENTITY_MISMATCH/);
  assert.deepEqual(h.state.saves, ['global']);
  assert.equal(h.count(RPC.SetOptionState), 1);
  assert.equal(h.count(RPC.ChangeProxy), 2);
  assert.equal(savedSelection(h).Proxy, 'DIRECT');
  assert.equal(h.state.selected.Proxy, 'DIRECT');
  assert.ok(h.leaseFree());
});

test('leaving during host confirmation commits mode once without waking the old view', async () => {
  const h = await readyHarness();
  const entered = deferred(), gate = deferred();
  h.state.handler = async (method) => {
    if (method === RPC.SetOptionState) {
      h.state.runtime = identity('p', 'ver-p-v1', 2, 'rotated', { mode: 'direct' });
    }
    if (method === RPC.QueryTunnelState) {
      entered.resolve();
      await gate.promise;
    }
  };
  const reads = h.count(RPC.QueryProxyGroup);
  const work = h.vm.setMode('direct');
  await entered.promise;
  h.vm.cancelRefresh();
  gate.resolve();
  assert.equal(await work, false);
  assert.equal(h.state.notifies, 0);
  assert.equal(h.count(RPC.QueryProxyGroup), reads);
  assert.deepEqual(h.state.saves, ['direct']);
  assert.equal(h.state.modeNotifies, 1);
  await h.vm.refresh(h.context);
  assert.equal(h.vm.mode, 'direct');
  assert.equal(h.vm.runtimeToken, 'rotated');
  assert.ok(h.leaseFree());
});

test('a real connection lease waits for flush but does not wait for group readback', async () => {
  const h = await readyHarness();
  const flushing = deferred(), persist = deferred(), reading = deferred(), display = deferred();
  let disk = 'rule';
  const preferences = { async getPreferences() {
    let pending;
    return {
      async get(k, fallback) { return k === 'mode' ? disk : fallback; },
      async put(k, value) { assert.equal(k, 'mode'); pending = value; },
      async flush() { flushing.resolve(); await persist.promise; disk = pending; }
    };
  }};
  const api = new Function('preferences', 'deviceInfo', plain(read('service/RuntimeSettings.ets')) +
    ';return {saveRuntimeMode,loadRuntimeSettings};')(preferences, { deviceType: 'phone' });
  h.state.onSaveRuntimeMode = mode => api.saveRuntimeMode(h.context, mode);
  h.state.handler = async (method) => {
    if (method === RPC.SetOptionState) h.state.runtime.mode = 'direct';
    if (method === RPC.QueryProxyGroup) { reading.resolve(); await display.promise; }
  };
  const mode = h.vm.setMode('direct');
  assert.equal(await Promise.race([
    flushing.promise.then(() => 'flush'), reading.promise.then(() => 'groups')
  ]), 'flush', 'list latency must not defer the mode commit');
  let acquired = false;
  const connection = h.leases.acquireConnectionLease(2000).then(token => { acquired = true; return token; });
  await new Promise(setImmediate);
  assert.equal(acquired, false);
  assert.equal(disk, 'rule');
  persist.resolve();
  await reading.promise;
  const token = await connection;
  assert.ok(h.leases.ownsProfileLease(token));
  assert.equal((await api.loadRuntimeSettings(h.context)).mode, 'direct');
  h.leases.releaseProfileLease(token);
  display.resolve();
  assert.equal(await mode, true);
  assert.equal(h.vm.mode, disk);
});

test('same UID body replacement while a probe waits cannot measure the new target, fresh retry succeeds', async () => {
  const h = await readyHarness();
  const held = h.leases.tryAcquireProfileLease();
  const old = h.vm.testDelay('node-a', 'Proxy');
  const loads = h.state.loads.length;
  h.files.set(h.target, 'v2');
  h.state.runtime = identity('p', 'ver-p-v2', 2, 'replacement');
  h.leases.releaseProfileLease(held);
  await old;
  assert.equal(h.state.loads.length, loads);
  assert.equal(h.count(RPC.HealthCheck), 0);
  assert.equal(h.vm.testing.size, 0);
  assert.equal(h.vm.delayDisplay('node-a', Date.now(), 'Proxy').state, 'unknown');
  await h.vm.refresh(h.context);
  h.state.handler = (method) => method === RPC.HealthCheck ? '{"delay":36,"failure":"ok"}' : undefined;
  assert.equal(await h.vm.testDelay('node-a', 'Proxy'), 36);
  assert.equal(h.state.loads.at(-1)[5], 'ver-p-v2');
  assert.equal(h.count(RPC.HealthCheck), 1);
  assert.ok(h.leaseFree());
});

test('a restarted preview may rotate its identity only for a verified same-body Load', async () => {
  const h = await readyHarness();
  h.state.runtime = identity('p', 'ver-p-v1', 2, 'unexpected');
  h.state.handler = (method) => method === RPC.HealthCheck ? '{"delay":19,"failure":"ok"}' : undefined;
  await h.vm.testDelay('node-a', 'Proxy');
  assert.equal(h.count(RPC.HealthCheck), 0);
  h.state.onEnsure = (...args) => {
    assert.equal(args[5], 'ver-p-v1');
    assert.ok(h.leases.ownsProfileLease(args[4]));
    h.state.runtime = identity('p', 'ver-p-v1', 3, 'restored');
    args[6]();
  };
  assert.equal(await h.vm.testDelay('node-a', 'Proxy'), 19);
  assert.equal(h.count(RPC.HealthCheck), 1);
  assert.equal(h.vm.runtimeToken, 'restored');
  assert.equal(h.vm.testing.size, 0);
  assert.ok(h.leaseFree());
});

test('the seventh probe rechecks the live runtime after waiting for a slot and never measures a replacement profile', async () => {
  const names = Array.from({length:7}, (_, i) => 'member-' + i);
  const h = await readyHarness({groups: () => [{name:'Main', type:'Selector', now:names[0], all:names}]});
  const gate = deferred(), started = deferred();
  const measured = [];
  h.state.handler = async (method, params) => {
    if (method !== RPC.HealthCheck) return;
    measured.push(params[0]);
    if (measured.length === 6) started.resolve();
    await gate.promise;
    return '{"delay":42,"failure":"ok"}';
  };
  const work = h.vm.testGroup(h.vm.groups[0]);
  await started.promise;
  h.state.runtime = identity('p', 'ver-p-v2', 2, 'rotated');
  gate.resolve();
  await work;
  assert.deepEqual(measured, names.slice(0, 6));
  assert.equal(h.vm.testing.size, 0);
  assert.equal(h.vm.testingGroups.size, 0);
  assert.ok(h.leaseFree());
});
