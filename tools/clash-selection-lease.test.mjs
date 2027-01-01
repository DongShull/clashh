import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';

const read = (name) => readFileSync(new URL('../entry/src/main/ets/' + name, import.meta.url), 'utf8');
const plain = (source) => stripTypeScriptTypes(source.replace(/^import[\s\S]*?;\n/gm, '').replace(/\bexport /g, ''));
const RPC = { QueryProxyGroup: 5, QueryTunnelState: 15, ChangeProxy: 7, SetOptionState: 8, UpdateProvider: 9, ValidConfig: 11, Load: 3, StartLocalProxy: 26, StopLocalProxy: 27 };
for (const [name, id] of Object.entries(RPC)) RPC[id] = name;

const tick = async (rounds = 3) => { for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve)); };
const deferred = () => {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};
const leaseModule = () => new Function(plain(read('service/ProfileOperationLease.ets')) +
  ';return {tryAcquireProfileLease,acquireProfileLeaseWait,ownsProfileLease,releaseProfileLease,acquireConnectionLease,waitForPreviewReadLease};')();
const leaseHeld = (leases) => {
  const probe = leases.tryAcquireProfileLease();
  if (probe !== 0) { leases.releaseProfileLease(probe); return false; }
  return true;
};
function snapshot(identity, groups, leaves = {}) {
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
  return JSON.stringify({ ...identity, proxies });
}

test('real acquireProfileLeaseWait grants waiters FIFO and synchronously hands off to waiters before pending connection', async () => {
  const leases = leaseModule();
  const passive = leases.tryAcquireProfileLease(true);
  assert.notEqual(passive, 0);
  const pendingState = { settled: false };
  const pending = leases.acquireConnectionLease(500).then((token) => { pendingState.settled = true; return token; });
  const firstState = { settled: false };
  const secondState = { settled: false };
  const first = leases.acquireProfileLeaseWait(500).then((token) => { firstState.settled = true; return token; });
  const second = leases.acquireProfileLeaseWait(500).then((token) => { secondState.settled = true; return token; });
  await tick();
  assert.equal(pendingState.settled, false);
  assert.equal(firstState.settled, false);
  assert.equal(secondState.settled, false);

  leases.releaseProfileLease(passive);
  assert.equal(leases.tryAcquireProfileLease(), 0, 'released lease is already owned by the first waiter');
  await tick();
  assert.equal(firstState.settled, true);
  assert.equal(secondState.settled, false, 'second waiter waits behind the first');
  assert.equal(pendingState.settled, false, 'connection must not jump ahead of queued identity writers');
  const token1 = await first;
  assert.ok(token1 > 0 && leases.ownsProfileLease(token1));
  const staleProbe = leases.tryAcquireProfileLease();
  assert.equal(staleProbe, 0);
  leases.releaseProfileLease(token1);
  assert.equal(leases.ownsProfileLease(token1), false);
  assert.equal(leases.tryAcquireProfileLease(), 0, 'second waiter receives the lease synchronously');
  await tick();
  assert.equal(secondState.settled, true);
  assert.equal(pendingState.settled, false);
  const token2 = await second;
  assert.ok(token2 > 0 && token2 !== token1 && leases.ownsProfileLease(token2));
  leases.releaseProfileLease(token1);
  assert.equal(leases.ownsProfileLease(token2), true, 'stale release cannot drop a newer lease');
  leases.releaseProfileLease(token2);
  await tick();
  assert.equal(pendingState.settled, true, 'pending connection wakes only after all queued waiters');
  const connectionToken = await pending;
  assert.ok(connectionToken > 0 && leases.ownsProfileLease(connectionToken));
  leases.releaseProfileLease(connectionToken);
  assert.equal(leaseHeld(leases), false);
});

test('waiter timeout removes only its own FIFO slot and stale release never wakes waiters', async () => {
  const leases = leaseModule();
  const held = leases.tryAcquireProfileLease();
  assert.notEqual(held, 0);
  const staleState = { settled: false };
  const stale = leases.acquireProfileLeaseWait(500).then((token) => { staleState.settled = true; return token; });
  const timedOut = await leases.acquireProfileLeaseWait(15);
  assert.equal(timedOut, 0, 'a waiter behind a busy lease times out with zero');
  leases.releaseProfileLease(held + 999);
  await tick();
  assert.equal(staleState.settled, false, 'foreign token release must not grant or disturb waiters');
  assert.equal(leases.ownsProfileLease(held), true);
  leases.releaseProfileLease(held);
  await tick();
  assert.equal(staleState.settled, true, 'the longer-lived waiter still receives the lease after the short waiter expires');
  const staleToken = await stale;
  assert.ok(staleToken > 0 && leases.ownsProfileLease(staleToken));
  leases.releaseProfileLease(staleToken);
  assert.equal(leaseHeld(leases), false);
});

function repoSystem(current = 'p') {
  const leases = leaseModule();
  const target = '/fixture/profiles/p.yaml';
  const qTarget = '/fixture/profiles/q.yaml';
  const files = new Map([[target, 'v1'], [qTarget, 'v-q']]);
  let store = { profiles: [
    { uid: 'p', type: 'local', name: 'P', updated: 1 },
    { uid: 'q', type: 'local', name: 'Q', updated: 1 }
  ], current };
  const events = { saves: [], operations: [], timeline: [], versionReads: 0 };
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
    async () => {}, () => false, (url) => ({ valid: /^https:\/\//i.test(url), secure: /^https:\/\//i.test(url) }),
    async () => ({ valid: true, errorKind: '', message: '', transient: false }),
    async (uid, content) => 'ver-' + uid + '-' + content,
    AppStorage, async (content) => ({ valid: typeof content === 'string' && content.length > 0, groupCount: 1 })
  );
  function makeInstance(tag) {
    const repository = new Repo({ filesDir: '/fixture' });
    repository.newUid = () => 'txn-' + tag;
    repository.listInternal = async () => structuredClone({ profiles: store.profiles, current: store.current });
    repository.ensureSubscriptionUrl = () => {};
    repository.exists = async (path) => files.has(path);
    repository.readTextIfExists = async (path) => files.get(path);
    repository.writeText = async (path, value) => { files.set(path, value); };
    repository.removeQuietly = async (path) => { files.delete(path); };
    repository.saveIndex = async (nextStore) => {
      events.operations.push('saveIndex:' + tag);
      events.timeline.push('saveIndex');
      events.saves.push({ tag, store: structuredClone(nextStore) });
      store = structuredClone(nextStore);
    };
    const originalVersion = repository.profileContentVersion.bind(repository);
    repository.profileContentVersion = async (uid) => {
      events.versionReads++;
      events.timeline.push('version');
      return originalVersion(uid);
    };
    return repository;
  }
  return { leases, files, events, target, qTarget, makeInstance, get store() { return store; } };
}

test('real selection commit keeps its lease through final kernel confirmation while real ProxyViewModel.setMode waits without rotating identity', async () => {
  const f = repoSystem('p');
  const repository = f.makeInstance('p');
  const expected = { profileId: 'p', configVersion: 'ver-p-v1', configRevision: 1, runtimeToken: 'tok1' };
  const runtime = { ...expected };
  const k3Entered = deferred();
  const releaseK3 = deferred();
  let kernelCalls = 0;
  const matches = (identity) => identity.profileId === runtime.profileId && identity.configVersion === runtime.configVersion &&
    identity.configRevision === runtime.configRevision && identity.runtimeToken === runtime.runtimeToken;
  const selection = repository.setProxySelection('p', 'Proxy', 'node-old', expected, async (identity) => {
    kernelCalls++;
    f.events.timeline.push('k' + kernelCalls);
    assert.deepEqual(identity, expected);
    if (kernelCalls === 3) { k3Entered.resolve(); await releaseK3.promise; }
    return matches(identity);
  });
  const selectionOutcome = selection.then(() => ({ ok: true }), (error) => ({ ok: false, error }));
  const entered = await Promise.race([k3Entered.promise.then(() => ({ entered: true })), selectionOutcome]);
  assert.equal(entered.entered, true, entered.error ? entered.error.stack : 'selection must reach third kernel confirmation');
  assert.equal(f.events.saves.length, 0);
  assert.equal(f.events.timeline.includes('saveIndex'), false);
  assert.equal(leaseHeld(f.leases), true, 'selection holds the real shared lease while awaiting kernel confirmation');

  const requests = [];
  let rotations = 0;
  const client = {
    request: async (method, params = [], timeout) => {
      f.events.timeline.push('rpc:' + RPC[method]);
      requests.push({ method, params, timeout });
      if (method === RPC.SetOptionState) {
        assert.equal(leaseHeld(f.leases), true, 'mode reload must hold the lease after selection release');
        f.events.timeline.push('rotate');
        rotations++;
        runtime.runtimeToken = 'tok2'; runtime.configRevision = 2;
        return '';
      }
      if (method === RPC.QueryTunnelState) return JSON.stringify(runtime);
      if (method === RPC.QueryProxyGroup) return snapshot(runtime, [
        { name: 'Proxy', type: 'Selector', all: ['node-a', 'node-b', 'DIRECT'], now: 'node-old' },
        { name: 'GLOBAL', type: 'Selector', all: ['node-a', 'node-b', 'DIRECT'], now: 'DIRECT' }
      ]);
      throw Error('unexpected RPC ' + method);
    }
  };
  const bindings = {
    ClashClient: { getInstance: () => client },
    RpcMethod: RPC,
    I18n: { t: (key) => key },
    isProxyGroup: (type) => ['Selector', 'URLTest', 'Fallback', 'LoadBalance', 'Relay'].includes(type),
    ProfileRepository: class {},
    ensureCoreProfile: async () => client,
    waitForPreviewReadLease: f.leases.waitForPreviewReadLease,
    acquireProfileLeaseWait: f.leases.acquireProfileLeaseWait,
    releaseProfileLease: f.leases.releaseProfileLease,
    beginDelayProbeUse: () => {},
    endDelayProbeUse: () => {},
    saveRuntimeMode: async () => {},
    standaloneGlobal: (groups) => groups.find((group) => group.name === 'GLOBAL' && groups.length === 1),
    notifyProxyModeChanged: () => {}
  };
  const exported = new Function(...Object.keys(bindings), plain(read('viewmodel/ProxyViewModel.ets')) + ';return {ProxyViewModel};')(...Object.values(bindings));
  const vm = new exported.ProxyViewModel();
  Object.assign(vm, { client, repository, profileUid: 'p', profileCacheKey: 'ver-p-v1', runtimeToken: 'tok1', configRevision: 1 });
  let modeSettled = false;
  const modeWork = vm.setMode('global');
  const modeOutcome = modeWork.then(() => { modeSettled = true; return { ok: true }; }, (error) => { modeSettled = true; return { ok: false, error }; });
  await tick(6);
  assert.equal(modeSettled, false, 'setMode waits in acquireProfileLeaseWait while selection holds the lease');
  assert.equal(rotations, 0, 'no mode reload or runtime identity rotation is inserted during selection confirmation');
  assert.equal(requests.length, 0, 'setMode sends no SetOptionState before obtaining the lease');
  assert.equal(f.events.saves.length, 0, 'selection has not saved while blocked at k3');
  assert.equal(runtime.runtimeToken, 'tok1');
  assert.equal(f.leases.tryAcquireProfileLease(), 0, 'queued setMode does not steal the held lease');

  releaseK3.resolve();
  const selectionResult = await selectionOutcome;
  assert.equal(selectionResult.ok, true, selectionResult.error ? selectionResult.error.stack : 'selection should commit');
  assert.equal(f.events.saves.length, 1);
  assert.equal(f.store.current, 'p');
  assert.deepEqual(f.store.profiles.find((profile) => profile.uid === 'p').proxySelected, { Proxy: 'node-old' });
  const modeResult = await modeOutcome;
  assert.equal(modeResult.ok, true, modeResult.error ? modeResult.error.stack : 'mode should succeed after selection');
  assert.equal(rotations, 1);
  assert.equal(vm.mode, 'global');
  assert.equal(vm.runtimeToken, 'tok2');
  assert.equal(vm.configRevision, 2);
  assert.equal(f.events.versionReads, 4);
  assert.equal(kernelCalls, 3);
  assert.deepEqual(requests.map((request) => request.method), [RPC.SetOptionState, RPC.QueryTunnelState, RPC.QueryProxyGroup]);
  assert.deepEqual(JSON.parse(requests[0].params[0]), { mode: 'global' });
  assert.equal(requests[0].params[1], false);
  assert.deepEqual(JSON.parse(requests[0].params[2]), expected);
  assert.equal(requests[0].timeout, 35000);
  const timeline = f.events.timeline;
  const k3Index = timeline.indexOf('k3');
  const saveIndex = timeline.indexOf('saveIndex');
  const setIndex = timeline.indexOf('rpc:SetOptionState');
  const rotateIndex = timeline.indexOf('rotate');
  const qtsIndex = timeline.indexOf('rpc:QueryTunnelState');
  const groupIndex = timeline.indexOf('rpc:QueryProxyGroup');
  assert.ok(k3Index >= 0 && saveIndex > k3Index, 'index save happens only after final kernel confirmation returns');
  assert.ok(setIndex > saveIndex, 'mode reload occurs only after selection releases its lease');
  assert.ok(rotateIndex > setIndex && rotateIndex < qtsIndex && qtsIndex < groupIndex,'mode adopts rotated runtime identity before queryGroups');
  assert.ok(timeline.filter((entry) => entry === 'saveIndex').length === 1);
  assert.equal(leaseHeld(f.leases), false);
});

test('module-level switch epoch is shared across repository instances and rejects an old A selection after A to B to A without writing the index', async () => {
  const f = repoSystem('p');
  const repoA = f.makeInstance('A');
  const repoB = f.makeInstance('B');
  const repoC = f.makeInstance('C');
  const holdEntered = deferred();
  const releaseHold = deferred();
  const originalList = repoA.listInternal;
  let holdFirst = true;
  repoA.listInternal = async () => {
    if (holdFirst) { holdFirst = false; holdEntered.resolve(); await releaseHold.promise; }
    return originalList();
  };
  const hold = repoA.list();
  await holdEntered.promise;
  const switchB = repoB.setCurrent('q').then(() => ({ ok: true }), (error) => ({ ok: false, error }));
  const switchA = repoB.setCurrent('p').then(() => ({ ok: true }), (error) => ({ ok: false, error }));
  const expected = { profileId: 'p', configVersion: 'ver-p-v1', configRevision: 1, runtimeToken: 'tok1' };
  let kernelCalls = 0;
  const selection = repoC.setProxySelection('p', 'Proxy', 'node-old', expected, async () => { kernelCalls++; return true; })
    .then(() => ({ ok: true }), (error) => ({ ok: false, error }));
  await tick();
  assert.equal(f.store.current, 'p', 'all queued switches and old selection are still waiting behind the held read');
  assert.equal(f.events.saves.length, 0);
  releaseHold.resolve();
  const heldResult = await hold.then(() => ({ ok: true }), (error) => ({ ok: false, error }));
  assert.equal(heldResult.ok, true, heldResult.error ? heldResult.error.stack : 'held read');
  const downB = await switchB;
  assert.equal(downB.ok, true, downB.error ? downB.error.stack : 'switch to B');
  const backA = await switchA;
  assert.equal(backA.ok, true, backA.error ? backA.error.stack : 'switch back to A');
  const selected = await selection;
  assert.equal(selected.ok, false, 'old selection must be rejected after switching A to B and back to A');
  assert.match(selected.error.message, /CONFIG_IDENTITY_MISMATCH/);
  assert.equal(f.store.current, 'p');
  assert.deepEqual(f.events.saves.map((entry) => entry.store.current), ['q', 'p'], 'only the two real switches write the index');
  assert.deepEqual(f.events.operations, ['saveIndex:B', 'saveIndex:B'], 'old selection on another instance performs no saveIndex');
  assert.equal(f.store.profiles.find((profile) => profile.uid === 'p').proxySelected, undefined);
  assert.equal(kernelCalls, 0, 'shared epoch rejects before kernel verification');
  assert.equal(f.events.versionReads, 0, 'shared epoch rejects before content version reads');
  assert.equal(Object.prototype.hasOwnProperty.call(f.store, 'proxySelected'), false);
});

const OLD_SETTINGS = { mixedPort: 7890, dns: '', mode: 'rule', domesticDirect: true, mtu: 1400, ipv6: false };
const NEXT_SETTINGS = { mixedPort: 8890, dns: '1.1.1.1', mode: 'global', domesticDirect: false, mtu: 1400, ipv6: false };
const persisted = (settings) => { const { mtu, ...rest } = settings; return { ...rest, desktopMtu: mtu }; };

function desktopFixture(options = {}) {
  const leases = leaseModule();
  const map = persisted(OLD_SETTINGS);
  const events = [];
  const requests = [];
  const records = [];
  let writes = 0;
  let setCalls = 0;
  const identity = { profileId: 'p', configVersion: 'ver-p-v1', configRevision: 0, runtimeToken: 'runtime-0' };
  const waiter = { settled: false, token: 0, promise: null };
  const spawnWaiter = () => {
    if (waiter.promise) return waiter.promise;
    waiter.promise = leases.acquireProfileLeaseWait(1000).then((token) => {
      waiter.settled = true; waiter.token = token; events.push('waiter'); return token;
    });
    return waiter.promise;
  };
  const preferences = { async getPreferences() { return {
    async get(key, fallback) { return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : fallback; },
    async put(key, value) { writes++; map[key] = value; },
    async flush() {}
  }; } };
  const client = {
    getState: () => 'connected',
    request: async (method, params = [], timeout = 0) => {
      if (options.spawnWaiterOnQts && method === RPC.QueryTunnelState) spawnWaiter();
      events.push('rpc:' + RPC[method]);
      records.push({ name: 'rpc:' + RPC[method], leaseHeld: leaseHeld(leases), waiterSettled: waiter.settled });
      requests.push({ method, params, timeout });
      if (method === RPC.QueryTunnelState) return JSON.stringify({ ...identity, running: true, localRunning: false });
      if (method === RPC.SetOptionState) {
        setCalls++;
        if (options.rejectFirst && setCalls === 1) throw Error('reload failure');
        if (options.failRollback && setCalls === 2) throw Error('rollback failure');
        identity.runtimeToken = 'runtime-' + setCalls;
        identity.configRevision = setCalls;
        return '{"status":"ok"}';
      }
      if (method === RPC.StartLocalProxy) {
        if (options.failStartLocal) throw Error('local start failure');
        return JSON.stringify({ running: true, mixedPort: NEXT_SETTINGS.mixedPort, profileId: 'p', startedAt: 123 });
      }
      if (method === RPC.StopLocalProxy) return '{}';
      throw Error('unexpected RPC ' + method);
    }
  };
  class FakeRepository {
    constructor(context) { this.context = context; }
    async list() {
      events.push('repo.list');
      records.push({ name: 'repo.list', leaseHeld: leaseHeld(leases), waiterSettled: waiter.settled });
      return { current: 'p', profiles: [{ uid: 'p', name: 'Profile P' }] };
    }
  }
  const bindings = {
    ClashClient: { getInstance: () => client },
    ClashClientState: { Connected: 'connected' },
    RpcMethod: RPC,
    preferences,
    errorText: (error) => error?.message ?? String(error),
    acquireProfileLeaseWait: leases.acquireProfileLeaseWait,
    releaseProfileLease: leases.releaseProfileLease,
    ensureCoreProfile: async (...args) => {
      const leaseToken = args[4];
      assert.ok(leaseToken > 0 && leases.ownsProfileLease(leaseToken), 'ensureCoreProfile runs under the connectLocal lease');
      events.push('ensure');
      records.push({ name: 'ensure', leaseHeld: leaseHeld(leases), waiterSettled: waiter.settled, leaseToken });
      return client;
    },
    resetWarmUp: () => {
      events.push('resetWarmUp');
      records.push({ name: 'resetWarmUp', leaseHeld: leaseHeld(leases), waiterSettled: waiter.settled });
    },
    VpnControlService: { isConnecting: () => false },
    ProfileRepository: FakeRepository,
    loadRuntimeSettings: async () => { events.push('loadRuntimeSettings'); return { ...OLD_SETTINGS }; },
    detachDesktopLocalCoreClient: () => {
      events.push('detach');
      records.push({ name: 'detach', leaseHeld: leaseHeld(leases), waiterSettled: waiter.settled });
    },
    isDesktopLocalHostSuspended: () => false,
    isOwnVpnActive: () => false,
    reattachRunningTun: async () => {},
    releaseDesktopLocalHostForTun: async () => {},
    resumeDesktopLocalHostAfterTun: async () => {}
  };
  const serviceClass = new Function(...Object.keys(bindings), plain(read('desktop/DesktopCoreService.ets')) + ';return DesktopCoreService;')(...Object.values(bindings));
  const service = new serviceClass();
  service.context = {};
  if (options.phase !== 'disconnected') { service.snapshot.phase = 'connected'; service.snapshot.kind = 'tun'; }
  service.refreshOnce = async () => {
    events.push('refresh');
    records.push({ name: 'refresh', leaseHeld: leaseHeld(leases), waiterSettled: waiter.settled });
    service.patch({ phase: 'connected' });
  };
  return { leases, service, map, events, requests, records, identity, waiter, spawnWaiter, writes: () => writes };
}

test('real applyDesktopSettings waits for the lease and holds it through QTS, SetOptionState and refresh until a waiter is granted', async () => {
  const h = desktopFixture({ spawnWaiterOnQts: true });
  const external = h.leases.tryAcquireProfileLease();
  assert.notEqual(external, 0);
  let workSettled = false;
  const work = h.service.applyDesktopSettings(NEXT_SETTINGS, true);
  const outcome = work.then(() => { workSettled = true; return { ok: true }; }, (error) => { workSettled = true; return { ok: false, error }; });
  await tick();
  assert.equal(workSettled, false, 'settings write waits behind the selection lease');
  assert.equal(h.requests.length, 0, 'no QTS/SetOptionState is sent while waiting for lease');
  assert.equal(h.writes(), 0, 'preferences cannot change before acquiring the reload lease');
  h.leases.releaseProfileLease(external);
  const result = await outcome;
  assert.equal(result.ok, true, result.error ? result.error.stack : 'settings reload');
  assert.deepEqual(h.map, persisted(NEXT_SETTINGS));
  assert.deepEqual(h.requests.map((request) => request.method), [RPC.QueryTunnelState, RPC.SetOptionState]);
  assert.equal(h.requests[0].timeout, 5000);
  assert.equal(h.requests[1].timeout, 30000);
  assert.deepEqual(h.requests[1].params, [JSON.stringify(NEXT_SETTINGS), false,
    JSON.stringify({ profileId: 'p', configVersion: 'ver-p-v1', configRevision: 0, runtimeToken: 'runtime-0' })]);
  assert.ok(h.records.every((record) => record.leaseHeld), 'QTS, SetOptionState and refresh all observe the lease held');
  const waiterToken = await h.waiter.promise;
  assert.ok(waiterToken > 0 && h.leases.ownsProfileLease(waiterToken));
  assert.equal(h.events.includes('waiter'), true);
  assert.ok(h.events.indexOf('rpc:QueryTunnelState') < h.events.indexOf('rpc:SetOptionState'));
  assert.ok(h.events.indexOf('rpc:SetOptionState') < h.events.indexOf('refresh'));
  assert.ok(h.events.indexOf('refresh') < h.events.indexOf('waiter'), 'waiter receives lease only after final confirmation and refresh');
  h.leases.releaseProfileLease(waiterToken);
  assert.equal(leaseHeld(h.leases), false);
});

test('real applyDesktopSettings keeps one lease across failure rollback QTS and SetOptionState until rollback and refresh finish', async () => {
  const h = desktopFixture({ rejectFirst: true, spawnWaiterOnQts: true });
  const result = await h.service.applyDesktopSettings(NEXT_SETTINGS, true).then(() => ({ ok: true }), (error) => ({ ok: false, error }));
  assert.equal(result.ok, false);
  assert.match(result.error.message, /DESKTOP_SETTINGS_RESTORED/);
  assert.deepEqual(h.map, persisted(OLD_SETTINGS));
  assert.deepEqual(h.requests.map((request) => request.method),
    [RPC.QueryTunnelState, RPC.SetOptionState, RPC.QueryTunnelState, RPC.SetOptionState]);
  assert.ok(h.records.every((record) => record.leaseHeld), 'rollback QTS, SetOptionState and refresh remain under the same lease');
  assert.deepEqual(JSON.parse(h.requests[3].params[0]), OLD_SETTINGS);
  assert.deepEqual(JSON.parse(h.requests[1].params[2]), JSON.parse(h.requests[3].params[2]));
  const waiterToken = await h.waiter.promise;
  assert.ok(waiterToken > 0 && h.leases.ownsProfileLease(waiterToken));
  assert.deepEqual(h.events, ['rpc:QueryTunnelState', 'rpc:SetOptionState', 'rpc:QueryTunnelState', 'rpc:SetOptionState', 'refresh', 'waiter']);
  h.leases.releaseProfileLease(waiterToken);
  assert.equal(leaseHeld(h.leases), false);
});

test('real connectLocal waits for the lease and holds it through list, ensureCoreProfile, QTS, SetOptionState, StartLocalProxy and refresh; failure path also releases it', async () => {
  const h = desktopFixture({ phase: 'disconnected', spawnWaiterOnQts: true });
  const external = h.leases.tryAcquireProfileLease();
  assert.notEqual(external, 0);
  const work = h.service.connectLocal();
  await tick();
  assert.equal(h.requests.length, 0);
  assert.equal(h.events.length, 0, 'no list, load, identity read or option write occurs before lease');
  assert.equal(h.service.snapshot.phase, 'connecting');
  h.leases.releaseProfileLease(external);
  await work;
  assert.equal(h.service.snapshot.phase, 'connected');
  assert.equal(h.service.snapshot.kind, 'local');
  assert.equal(h.service.snapshot.port, NEXT_SETTINGS.mixedPort);
  assert.equal(h.service.snapshot.profileId, 'p');
  const ensureRecord = h.records.find((record) => record.name === 'ensure');
  assert.ok(ensureRecord && ensureRecord.leaseHeld && ensureRecord.leaseToken > 0);
  assert.equal(h.leases.ownsProfileLease(ensureRecord.leaseToken), false, 'connectLocal releases its token after success');
  assert.ok(h.records.every((record) => record.leaseHeld));
  assert.deepEqual(h.requests.map((request) => request.method), [RPC.QueryTunnelState, RPC.SetOptionState, RPC.StartLocalProxy]);
  assert.deepEqual(JSON.parse(h.requests[1].params[2]), { profileId: 'p', configVersion: 'ver-p-v1', configRevision: 0, runtimeToken: 'runtime-0' });
  const waiterToken = await h.waiter.promise;
  assert.ok(waiterToken > 0 && h.leases.ownsProfileLease(waiterToken));
  assert.deepEqual(h.events, ['repo.list', 'ensure', 'rpc:QueryTunnelState', 'loadRuntimeSettings', 'rpc:SetOptionState', 'rpc:StartLocalProxy', 'refresh', 'waiter']);
  h.leases.releaseProfileLease(waiterToken);
  assert.equal(leaseHeld(h.leases), false);

  const failed = desktopFixture({ phase: 'disconnected', spawnWaiterOnQts: true, failStartLocal: true });
  await failed.service.connectLocal();
  assert.equal(failed.service.snapshot.phase, 'error');
  assert.ok(failed.records.some((record) => record.name === 'rpc:StopLocalProxy'));
  assert.ok(failed.records.every((record) => record.leaseHeld), 'failure cleanup and stop RPC still run under the connect lease');
  const failedWaiter = await failed.waiter.promise;
  assert.ok(failedWaiter > 0 && failed.leases.ownsProfileLease(failedWaiter));
  assert.deepEqual(failed.events.slice(-4), ['rpc:StopLocalProxy', 'detach', 'resetWarmUp', 'waiter']);
  failed.leases.releaseProfileLease(failedWaiter);
  assert.equal(leaseHeld(failed.leases), false);
});

function settingsFixture(options = {}) {
  const leases = leaseModule();
  const events = [];
  const requests = [];
  const saves = [];
  const toasts = [];
  const waiter = { settled: false, token: 0, promise: null };
  const spawnWaiter = () => {
    if (waiter.promise) return waiter.promise;
    waiter.promise = leases.acquireProfileLeaseWait(1000).then((token) => {
      waiter.settled = true; waiter.token = token; events.push('waiter'); return token;
    });
    return waiter.promise;
  };
  const identity = { profileId: 'p', configVersion: 'ver-p-v1', configRevision: 1, runtimeToken: 'tok1' };
  const client = {
    getState: () => 'connected',
    request: async (method, params = [], timeout = 0) => {
      events.push('rpc:' + RPC[method]);
      requests.push({ method, params, timeout, leaseHeld: leaseHeld(leases), waiterSettled: waiter.settled });
      if (method === RPC.QueryTunnelState) {
        if (options.spawnWaiterOnQts) spawnWaiter();
        return JSON.stringify(identity);
      }
      if (method === RPC.SetOptionState) {
        if (options.failSet) throw Error('set option failed');
        return '';
      }
      throw Error('unexpected RPC ' + method);
    }
  };
  const source = read('pages/SettingsPage.ets');
  const toggleStart = source.indexOf('  async toggleDomesticDirect(): Promise<void> {');
  const applyStart = source.indexOf('  private async applyCoreSettings(): Promise<boolean> {');
  const methodsEnd = source.indexOf('  private toast(message: string): void {');
  assert.ok(toggleStart >= 0 && applyStart > toggleStart && methodsEnd > applyStart, 'SettingsPage lease method anchors exist');
  const classSource = 'class SettingsPageLeaseHarness {\n' + source.slice(toggleStart, methodsEnd) + '\n}';
  const Harness = new Function('ClashClientState', 'I18n', 'RpcMethod', 'KEY_DOMESTIC_DIRECT',
    'acquireProfileLeaseWait', 'releaseProfileLease', stripTypeScriptTypes(classSource) + ';return SettingsPageLeaseHarness;')(
    { Connected: 'connected' }, { t: (key, ...args) => key + '(' + args.join(',') + ')' }, RPC, 'KEY_DOMESTIC_DIRECT',
    leases.acquireProfileLeaseWait, leases.releaseProfileLease);
  const page = new Harness();
  page.client = client;
  page.domesticDirect = false;
  page.runtimeMode = 'rule';
  page.mixedPort = 7890;
  page.customDns = '1.1.1.1';
  page.saveKey = async (key, value) => { saves.push([key, value]); events.push('save:' + value); return true; };
  page.pageText = (key) => 't:' + key;
  page.toast = (message) => { toasts.push(message); events.push('toast'); };
  return { leases, page, events, requests, saves, toasts, waiter, spawnWaiter, identity };
}

test('SettingsPage toggleDomesticDirect waits for the lease and holds it across QTS and SetOptionState with identity JSON', async () => {
  const h = settingsFixture({ spawnWaiterOnQts: true });
  const external = h.leases.tryAcquireProfileLease();
  assert.notEqual(external, 0);
  let workSettled = false;
  const work = h.page.toggleDomesticDirect();
  const outcome = work.then(() => { workSettled = true; return { ok: true }; }, (error) => { workSettled = true; return { ok: false, error }; });
  await tick();
  assert.equal(workSettled, false, 'toggle waits for the selection lease before QTS');
  assert.equal(h.requests.length, 0);
  assert.deepEqual(h.saves, [['KEY_DOMESTIC_DIRECT', true]], 'UI preference is saved before waiting for lease');
  assert.equal(h.page.domesticDirect, true);
  h.leases.releaseProfileLease(external);
  const result = await outcome;
  assert.equal(result.ok, true, result.error ? result.error.stack : 'toggle success');
  assert.deepEqual(h.requests.map((request) => request.method), [RPC.QueryTunnelState, RPC.SetOptionState]);
  assert.equal(h.requests[0].timeout, 5000);
  assert.deepEqual(h.requests[0].params, []);
  assert.equal(h.requests[1].timeout, 30000);
  assert.deepEqual(h.requests[1].params, [JSON.stringify({ domesticDirect: true }), false, JSON.stringify(h.identity)]);
  assert.ok(h.requests.every((request) => request.leaseHeld));
  assert.equal(h.page.domesticDirect, true);
  assert.deepEqual(h.toasts, ['t:settings_domestic_enabledt:settings_domestic_rule_only']);
  assert.deepEqual(h.events, ['save:true', 'rpc:QueryTunnelState', 'rpc:SetOptionState', 'toast', 'waiter']);
  const waiterToken = await h.waiter.promise;
  assert.ok(waiterToken > 0 && h.leases.ownsProfileLease(waiterToken));
  h.leases.releaseProfileLease(waiterToken);
  assert.equal(leaseHeld(h.leases), false);
});

test('SettingsPage applyCoreSettings waits for the lease and holds it across QTS identity parsing and SetOptionState', async () => {
  const h = settingsFixture({ spawnWaiterOnQts: true });
  const external = h.leases.tryAcquireProfileLease();
  assert.notEqual(external, 0);
  let workSettled = false;
  const work = h.page['applyCoreSettings']();
  const outcome = work.then(() => { workSettled = true; return { ok: true }; }, (error) => { workSettled = true; return { ok: false, error }; });
  await tick();
  assert.equal(workSettled, false, 'applyCoreSettings waits for the selection lease');
  assert.equal(h.requests.length, 0);
  h.leases.releaseProfileLease(external);
  const result = await outcome;
  assert.equal(result.ok, true, result.error ? result.error.stack : 'apply core settings');
  assert.deepEqual(h.requests.map((request) => request.method), [RPC.QueryTunnelState, RPC.SetOptionState]);
  assert.equal(h.requests[0].timeout, 5000);
  assert.equal(h.requests[1].timeout, 30000);
  assert.deepEqual(h.requests[1].params, [JSON.stringify({ mixedPort: 7890, dns: '1.1.1.1' }), false, JSON.stringify(h.identity)]);
  assert.ok(h.requests.every((request) => request.leaseHeld));
  assert.deepEqual(h.toasts, []);
  assert.deepEqual(h.events, ['rpc:QueryTunnelState', 'rpc:SetOptionState', 'waiter']);
  const waiterToken = await h.waiter.promise;
  assert.ok(waiterToken > 0 && h.leases.ownsProfileLease(waiterToken));
  h.leases.releaseProfileLease(waiterToken);
  assert.equal(leaseHeld(h.leases), false);
});

test('SettingsPage toggleDomesticDirect rolls back preference on SetOptionState failure and still releases its wait lease', async () => {
  const h = settingsFixture({ spawnWaiterOnQts: true, failSet: true });
  await h.page.toggleDomesticDirect();
  assert.equal(h.page.domesticDirect, false);
  assert.deepEqual(h.saves, [['KEY_DOMESTIC_DIRECT', true], ['KEY_DOMESTIC_DIRECT', false]]);
  assert.equal(h.toasts.length, 1);
  assert.match(h.toasts[0], /set option failed/);
  assert.deepEqual(h.requests.map((request) => request.method), [RPC.QueryTunnelState, RPC.SetOptionState]);
  assert.ok(h.requests.every((request) => request.leaseHeld));
  const waiterToken = await h.waiter.promise;
  assert.ok(waiterToken > 0 && h.leases.ownsProfileLease(waiterToken));
  assert.ok(h.events.indexOf('rpc:SetOptionState') < h.events.indexOf('waiter'));
  h.leases.releaseProfileLease(waiterToken);
  assert.equal(leaseHeld(h.leases), false);
});

test('desktop rollback reads the previously committed mode after taking the lease, including offline saves', async () => {
  for (const offline of [true, false]) {
    const h = desktopFixture({ phase: offline ? 'disconnected' : 'connected', rejectFirst: true });
    const external = h.leases.tryAcquireProfileLease();
    const work = h.service.applyDesktopSettings(NEXT_SETTINGS, !offline);
    await tick();
    assert.equal(h.writes(), 0);
    h.map.mode = 'direct';
    h.leases.releaseProfileLease(external);
    if (offline) {
      await work;
      assert.equal(h.map.mode, 'global');
      assert.equal(h.requests.length, 0);
    } else {
      await assert.rejects(work, /DESKTOP_SETTINGS_RESTORED/);
      assert.equal(h.map.mode, 'direct');
      assert.equal(JSON.parse(h.requests.at(-1).params[0]).mode, 'direct');
    }
    assert.equal(leaseHeld(h.leases), false);
  }
});
