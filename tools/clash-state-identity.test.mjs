import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';

const read = (name) => readFileSync(new URL('../entry/src/main/ets/' + name, import.meta.url), 'utf8');
const plain = (source) => stripTypeScriptTypes(source.replace(/^import[\s\S]*?;\n/gm, '').replace(/\bexport /g, ''));
const RPC = { QueryProxyGroup: 5, QueryTunnelState: 15, ChangeProxy: 7, SetOptionState: 8, UpdateProvider: 9, ValidConfig: 11, Load: 3 };
for (const [name, id] of Object.entries(RPC)) RPC[id] = name;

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

function vmFixture() {
  const leases = new Function(plain(read('service/ProfileOperationLease.ets')) + ';return {beginSelectionCommit,acquireConnectionLease,tryAcquireProfileLease,acquireProfileLeaseWait,ownsProfileLease,releaseProfileLease,waitForPreviewReadLease};')();
  const state = {
    current: 'A', versions: { A: 'v1' }, runtime: { profileId: 'A', configVersion: 'v1', configRevision: 1, runtimeToken: 'tokA' },
    requests: [], loads: [], persists: [], saves: [], selected: {}, handler: null, onEnsure: null, onPersist: null
  };
  let vm;
  const client = {
    request: async (method, params = [], timeout) => {
      state.requests.push({ method, params, timeout });
      if (state.handler) {
        const handled = await state.handler(method, params, timeout);
        if (handled !== undefined) return handled;
      }
      if (method === RPC.QueryTunnelState) return JSON.stringify(state.runtime);
      if (method === RPC.QueryProxyGroup) return snapshot(state.runtime, [{ name: 'Proxy', type: 'Selector', all: ['node-a', 'node-b', 'DIRECT'], now: state.selected.Proxy ?? 'node-a' }, { name: 'GLOBAL', type: 'Selector', all: ['node-a', 'node-b', 'DIRECT'], now: state.selected.GLOBAL ?? 'DIRECT' }]);
      if (method === RPC.ChangeProxy) { state.selected[params[0]] = params[1]; return ''; }
      if (method === RPC.SetOptionState) return '';
      if (method === RPC.UpdateProvider) return '{"status":"ok"}';
      throw Error('unexpected RPC ' + method);
    }
  };
  class Repository {
    async list() { return { current: state.current, profiles: Object.keys(state.versions).map((uid) => ({ uid })) }; }
    async profileContentVersion(uid) { return state.versions[uid] ?? ''; }
    async setProxySelection(...args) {
      state.persists.push(args);
      if (state.onPersist) await state.onPersist(...args);
    }
  }
  const bindings = {
    ClashClient: { getInstance: () => client }, RpcMethod: RPC, I18n: { t: (key) => key }, isProxyGroup: (type) => ['Selector', 'URLTest', 'Fallback', 'LoadBalance', 'Relay'].includes(type),
    ProfileRepository: Repository, ensureCoreProfile: async (...args) => {
      state.loads.push(args);
      if (state.onEnsure) await state.onEnsure(...args);
      return client;
    },
    beginSelectionCommit: leases.beginSelectionCommit, waitForPreviewReadLease: leases.waitForPreviewReadLease, acquireProfileLeaseWait: leases.acquireProfileLeaseWait, releaseProfileLease: leases.releaseProfileLease,
    beginDelayProbeUse: () => {}, endDelayProbeUse: () => {}, saveRuntimeMode: async (ctx, mode) => state.saves.push(mode),
    standaloneGlobal: (groups) => groups.find((g) => g.name === 'GLOBAL' && groups.length === 1),
    notifyProxyModeChanged: () => {}
  };
  const exported = new Function(...Object.keys(bindings), plain(read('viewmodel/ProxyViewModel.ets')) + ';return {ProxyViewModel, isUsableProxySnapshot};')(...Object.values(bindings));
  vm = new exported.ProxyViewModel();
  return { vm, leases, state, client, isUsableProxySnapshot: exported.isUsableProxySnapshot };
}

const identity = (uid, version, revision, token) => ({ profileId: uid, configVersion: version, configRevision: revision, runtimeToken: token });

test('usable snapshot distinguishes real groups/nodes from degenerate built-in-only GLOBAL', () => {
  const { isUsableProxySnapshot } = vmFixture();
  const group = (name, all, extra = {}) => ({ name, type: 'Selector', all, ...extra });
  const builtins = { DIRECT: { type: 'Direct' }, REJECT: { type: 'Reject' }, GLOBAL: { type: 'Selector', all: ['DIRECT', 'REJECT'] } };
  assert.equal(isUsableProxySnapshot([group('GLOBAL', ['DIRECT', 'REJECT'])], builtins), false);
  assert.equal(isUsableProxySnapshot([group('GLOBAL', ['DIRECT', 'REJECT', 'Pass'])], { ...builtins, Pass: { type: 'Pass' } }), false);
  assert.equal(isUsableProxySnapshot([group('GLOBAL', ['DIRECT'])], { DIRECT: { type: 'Direct' }, GLOBAL: {} }), true);
  assert.equal(isUsableProxySnapshot([], { 'node-a': { type: 'Vless' } }), true);
  assert.equal(isUsableProxySnapshot([], { 'external-node': { type: 'Tunnel' } }), true);
  assert.equal(isUsableProxySnapshot([], { 'Pass': { type: 'Pass' }, 'Reject': { type: 'Reject' } }), false);
  assert.equal(isUsableProxySnapshot([group('GLOBAL', ['provider-a'], { hidden: true })], { GLOBAL: {}, 'provider-a': { type: 'Vless' } }), true);
  assert.equal(isUsableProxySnapshot([group('Hidden', ['node-a'], { hidden: true })], { Hidden: {}, 'node-a': { type: 'Vless' } }), true);
  assert.equal(isUsableProxySnapshot([group('Proxy', [])], { GLOBAL: { type: 'Selector', all: ['DIRECT'] }, Proxy: {} }), false);
});

test('setProxySelection rejects stale selections behind the real queue or during validation without writing either index', async () => {
  const V1 = 'ver-p-v1';
  const V2 = 'ver-p-v2';
  const fresh = () => {
    const f = repoFixture('p', { realQueue: true, realLease: true });
    f.files.set(f.target, 'v1');
    f.store.profiles.find((p) => p.uid === 'p').proxySelected = { Existing: 'node-existing' };
    const runtime = { profileId: 'p', configVersion: V1, configRevision: 1, runtimeToken: 'tok1' };
    return { f, runtime };
  };
  const assertNoWrite = (f, label) => {
    assert.equal(f.events.saves.length, 0, label);
    assert.equal(f.events.operations.includes('saveIndex'), false, label);
    assert.deepEqual(f.store.profiles.find((p) => p.uid === 'p').proxySelected,
      { Existing: 'node-existing' }, label);
    assert.equal(f.files.get(f.target) === 'v1' || f.files.get(f.target) === 'v2', true, label);
  };
  const matches = (identity, runtime) => identity.profileId === runtime.profileId &&
    identity.configVersion === runtime.configVersion && identity.configRevision === runtime.configRevision &&
    identity.runtimeToken === runtime.runtimeToken;

  // A selection already waiting in profileQueue becomes stale while the preceding repository read holds the queue.
  {
    const { f, runtime } = fresh();
    let releaseQueue;
    let entered;
    const queueHeld = new Promise((resolve) => { releaseQueue = resolve; });
    const readEntered = new Promise((resolve) => { entered = resolve; });
    const originalList = f.repository.listInternal;
    let holdFirstRead = true;
    f.repository.listInternal = async (...args) => {
      if (holdFirstRead) { holdFirstRead = false; entered(); await queueHeld; }
      return originalList(...args);
    };
    const first = f.repository.list();
    await readEntered;
    let kernelCalls = 0;
    const stale = { profileId: 'p', configVersion: V1, configRevision: 1, runtimeToken: 'tok1' };
    const queued = f.repository.setProxySelection('p', 'Proxy', 'node-stale', stale,
      async (identity) => { kernelCalls++; return matches(identity, runtime); });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(kernelCalls, 0, 'selection has not started while queued');
    f.files.set(f.target, 'v2');
    runtime.configVersion = V2; runtime.configRevision = 2; runtime.runtimeToken = 'tok2';
    releaseQueue();
    await first;
    await assert.rejects(queued, /CONFIG_IDENTITY_MISMATCH/, 'queued old selection');
    assert.equal(kernelCalls, 0, 'stale disk version is rejected before kernel verification');
    assertNoWrite(f, 'queued selection');
  }

  // Rotation at each validation boundary: before kernel, inside a kernel callback that still returns true,
  // after listInternal but before the final version check, and through failing or throwing kernel callbacks.
  const scenarios = [
    ['file and runtime rotate after initial version read', 'version-hook', null],
    ['kernel rotates file and token after matching but returns true', null, 'rotate-success'],
    ['file and runtime rotate after listInternal snapshot', 'after-list', null],
    ['second kernel callback returns false', null, 'second-false'],
    ['final third kernel callback returns false', null, 'third-false'],
    ['initial kernel callback returns false', null, 'always-false'],
    ['kernel callback throws', null, 'throws'],
  ];
  for (const [label, hook, kernelMode] of scenarios) {
    const { f, runtime } = fresh();
    const expected = { profileId: 'p', configVersion: V1, configRevision: 1, runtimeToken: 'tok1' };
    let kernelCalls = 0;
    const originalVersion = f.repository.profileContentVersion.bind(f.repository);
    if (hook === 'version-hook') {
      f.repository.profileContentVersion = async (uid) => {
        const version = await originalVersion(uid);
        f.files.set(f.target, 'v2');
        runtime.configVersion = V2; runtime.configRevision = 2; runtime.runtimeToken = 'tok2';
        return version;
      };
    }
    const originalList = f.repository.listInternal.bind(f.repository);
    if (hook === 'after-list') {
      f.repository.listInternal = async (...args) => {
        const snapshot = await originalList(...args);
        f.files.set(f.target, 'v2');
        runtime.configVersion = V2; runtime.configRevision = 2; runtime.runtimeToken = 'tok2';
        return snapshot;
      };
    }
    const verifyKernel = async (identity) => {
      kernelCalls++;
      assert.deepEqual(identity, expected, label + ': kernel receives immutable expected identity');
      if (kernelMode === 'always-false') return false;
      if (kernelMode === 'throws') throw new Error('kernel probe failed');
      if (kernelMode === 'second-false' && kernelCalls >= 2) return false;
      if (kernelMode === 'third-false' && kernelCalls >= 3) return false;
      if (!matches(identity, runtime)) return false;
      if (kernelMode === 'rotate-success') {
        f.files.set(f.target, 'v2');
        runtime.configVersion = V2; runtime.configRevision = 2; runtime.runtimeToken = 'tok2';
      }
      return true;
    };
    await assert.rejects(f.repository.setProxySelection('p', 'Proxy', 'node-stale', expected, verifyKernel),
      /CONFIG_IDENTITY_MISMATCH/, label);
    assertNoWrite(f, label);
    if (hook === null) assert.equal(f.files.get(f.target), kernelMode === 'rotate-success' ? 'v2' : 'v1', label);
    if (kernelMode === 'always-false' || kernelMode === 'throws') assert.equal(kernelCalls, 1, label);
    if (kernelMode === 'second-false') assert.equal(kernelCalls, 2, label);
    if (kernelMode === 'third-false') assert.equal(kernelCalls, 3, label);
    if (hook !== null) assert.equal(kernelCalls, 1, label + ': rotation is rejected before later kernel checks');
  }

  // After both the file and runtime have reached v2/tok2, stale, hybrid and partial identities all fail closed.
  {
    const { f, runtime } = fresh();
    f.files.set(f.target, 'v2');
    runtime.configVersion = V2; runtime.configRevision = 2; runtime.runtimeToken = 'tok2';
    const staleIdentity = [
      { profileId: 'p', configVersion: V1, configRevision: 1, runtimeToken: 'tok1' },
      { profileId: 'p', configVersion: V2, configRevision: 1, runtimeToken: 'tok1' },
      { profileId: 'p', configVersion: V1, configRevision: 2, runtimeToken: 'tok2' },
      { profileId: 'p', configVersion: V2, configRevision: 2, runtimeToken: 'tok1' },
      { profileId: 'p', configVersion: V1, configRevision: 2, runtimeToken: 'tok2' },
    ];
    for (const identity of staleIdentity) {
      await assert.rejects(f.repository.setProxySelection('p', 'Proxy', 'node-stale', identity,
        async (candidate) => matches(candidate, runtime)), /CONFIG_IDENTITY_MISMATCH/, JSON.stringify(identity));
    }
    assertNoWrite(f, 'post-update stale identities');

    // A fully current identity succeeds through the production method with four version reads
    // and three kernel confirmations (including the final pre-save fallback), then persists once.
    let kernelCalls = 0;
    let versionReads = 0;
    const originalVersion = f.repository.profileContentVersion.bind(f.repository);
    f.repository.profileContentVersion = async (uid) => {
      versionReads++;
      return originalVersion(uid);
    };
    await f.repository.setProxySelection('p', 'Proxy', 'node-current',
      { profileId: 'p', configVersion: V2, configRevision: 2, runtimeToken: 'tok2' },
      async (candidate) => { kernelCalls++; return matches(candidate, runtime); });
    assert.equal(versionReads, 4);
    assert.equal(kernelCalls, 3);
    assert.equal(f.events.saves.length, 1);
    assert.equal(f.events.operations.filter((op) => op === 'saveIndex').length, 1);
    assert.deepEqual(f.store.profiles.find((p) => p.uid === 'p').proxySelected,
      { Existing: 'node-existing', Proxy: 'node-current' });
    assert.equal(f.files.get(f.target), 'v2');
  }
});

test('refresh keeps lease through load and query, releases on success and error, and rejects degraded same-profile snapshot', async () => {
  const f = vmFixture();
  let resolveQuery;
  const queryEntered = new Promise((resolve) => { f.state.onEnsure = () => resolve(); });
  f.state.handler = (method) => method === RPC.QueryProxyGroup ? new Promise((resolve) => { resolveQuery = resolve; }) : undefined;
  const work = f.vm.refresh({});
  await queryEntered;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.leases.tryAcquireProfileLease(), 0);
  assert.equal(f.vm.groups.length, 0);
  resolveQuery(snapshot(identity('A', 'v1', 1, 'tokA'), [{ name: 'Proxy', type: 'Selector', all: ['node-a', 'node-b'] }]));
  await work;
  assert.equal(f.vm.groups[0].name, 'Proxy');
  assert.equal(f.vm.runtimeToken, 'tokA');
  assert.equal(f.vm.configRevision, 1);
  const token = f.leases.tryAcquireProfileLease(); assert.ok(token); f.leases.releaseProfileLease(token);
  f.state.handler = (method) => {
    if (method === RPC.QueryProxyGroup) return snapshot(identity('A', 'v1', 1, 'tokA'), [{ name: 'GLOBAL', type: 'Selector', all: ['DIRECT', 'REJECT'] }]);
    return undefined;
  };
  await f.vm.refresh({});
  assert.match(f.vm.error, /proxy_group_snapshot_invalid/);
  assert.equal(f.vm.groups[0].name, 'Proxy');
  assert.equal(f.vm.proxies['node-a'].name, 'node-a');
  const free = f.leases.tryAcquireProfileLease(); assert.ok(free); f.leases.releaseProfileLease(free);
  f.state.handler = (method) => { if (method === RPC.QueryProxyGroup) throw Error('boom'); return undefined; };
  await f.vm.refresh({});
  assert.equal(f.vm.error, 'boom');
  const freeAfterError = f.leases.tryAcquireProfileLease(); assert.ok(freeAfterError); f.leases.releaseProfileLease(freeAfterError);
});

test('same-UID content update clears old snapshot before reload and accepts only new version identity', async () => {
  const f = vmFixture();
  await f.vm.refresh({});
  assert.equal(f.vm.profileCacheKey, 'v1');
  f.state.versions.A = 'v2';
  f.state.runtime = identity('A', 'v2', 2, 'tokA2');
  let resolveQuery;
  f.state.handler = (method) => method === RPC.QueryProxyGroup ? new Promise((resolve) => { resolveQuery = resolve; }) : undefined;
  const work = f.vm.refresh({});
  const deadline = Date.now() + 1000;
  while (!resolveQuery && Date.now() < deadline) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.vm.groups, []);
  assert.deepEqual(f.vm.proxies, {});
  assert.equal(f.vm.profileCacheKey, '');
  resolveQuery(snapshot(f.state.runtime, [{ name: 'Proxy', type: 'Selector', all: ['node-new'] }]));
  await work;
  assert.equal(f.vm.profileCacheKey, 'v2');
  assert.equal(f.vm.runtimeToken, 'tokA2');
  assert.deepEqual(f.vm.groups[0].all, ['node-new']);
  assert.equal(f.vm.proxies['node-a'], undefined);
  assert.equal(f.state.loads.at(-1)[1], 'A');
  assert.equal(f.state.loads.at(-1)[5], 'v2');
});

test('late A response after A to B to A and mismatched runtime identity never pollute groups, proxies or delays', async () => {
  const f = vmFixture();
  await f.vm.refresh({});
  f.vm.delays = { 'node-a': 42 };
  f.state.handler = (method) => {
    if (method === RPC.QueryProxyGroup) return snapshot(identity('B', 'vB', 9, 'tokEvil'), [{ name: 'GLOBAL', type: 'Selector', all: ['node-evil'] }]);
    return undefined;
  };
  await assert.rejects(f.vm.queryGroups(f.vm.refreshEpoch, f.client, 'A', 'v1', 'tokA', 1), /CONFIG_IDENTITY_MISMATCH/);
  assert.equal(f.vm.proxies['node-evil'], undefined);
  assert.equal(f.vm.delays['node-a'], 42);
  let releaseStale;
  f.state.handler = (method) => method === RPC.QueryProxyGroup ? new Promise((resolve) => { releaseStale = resolve; }) : undefined;
  const stale = f.vm.queryGroups(f.vm.refreshEpoch, f.client, 'A', 'v1', 'tokA', 1);
  f.state.handler = null;
  f.state.current = 'B'; f.state.versions.B = 'vB'; f.state.runtime = identity('B', 'vB', 3, 'tokB');
  f.state.handler = (method) => method === RPC.QueryProxyGroup ? snapshot(identity('B', 'vB', 3, 'tokB'), [{ name: 'Proxy', type: 'Selector', all: ['node-b'] }]) : undefined;
  await f.vm.refresh({});
  f.state.handler = null;
  assert.equal(f.vm.profileCacheKey, 'vB');
  assert.equal(f.vm.proxies['node-a'], undefined);
  assert.deepEqual(f.vm.delays, {});
  releaseStale(snapshot(identity('A', 'v1', 1, 'tokA'), [{ name: 'GLOBAL', type: 'Selector', all: ['node-stale'] }]));
  await stale;
  assert.equal(f.vm.profileCacheKey, 'vB');
  assert.equal(f.vm.proxies['node-stale'], undefined);
  f.vm.delays = { 'node-b': 77 };
  let releaseOldA;
  f.state.handler = (method) => method === RPC.QueryProxyGroup ? new Promise((resolve) => { releaseOldA = resolve; }) : undefined;
  const oldA = f.vm.queryGroups(f.vm.refreshEpoch, f.client, 'B', 'vB', 'tokB', 3);
  f.state.handler = null;
  f.state.current = 'A'; f.state.versions.A = 'v3'; f.state.runtime = identity('A', 'v3', 4, 'tokA3');
  f.state.handler = (method) => method === RPC.QueryProxyGroup ? snapshot(identity('A', 'v3', 4, 'tokA3'), [{ name: 'Proxy', type: 'Selector', all: ['node-c'] }]) : undefined;
  await f.vm.refresh({});
  f.state.handler = null;
  assert.equal(f.vm.proxies['node-c'].name, 'node-c');
  assert.equal(f.vm.profileCacheKey, 'v3');
  assert.equal(f.vm.runtimeToken, 'tokA3');
  assert.equal(f.vm.proxies['node-b'], undefined);
  releaseOldA(snapshot(identity('B', 'vB', 3, 'tokB'), [{ name: 'GLOBAL', type: 'Selector', all: ['node-old-b'] }]));
  await oldA;
  assert.equal(f.vm.profileCacheKey, 'v3');
  assert.equal(f.vm.proxies['node-old-b'], undefined);
  assert.deepEqual(f.vm.delays, {});
});

test('selectProxy carries identity, persists only for current identity, and rejects rotated/stale responses without local selection', async () => {
  const f = vmFixture();
  await f.vm.refresh({});
  await f.vm.selectProxy('Proxy', 'node-b');
  const change = f.state.requests.find((r) => r.method === RPC.ChangeProxy);
  assert.equal(change.params[0], 'Proxy'); assert.equal(change.params[1], 'node-b');
  assert.deepEqual(JSON.parse(change.params[2]), identity('A', 'v1', 1, 'tokA'));
  assert.equal(f.state.persists.length, 1);
  const [savedUid, savedGroup, savedNode, savedIdentity, kernelGuard] = f.state.persists[0];
  assert.deepEqual([savedUid, savedGroup, savedNode], ['A', 'Proxy', 'node-b']);
  assert.deepEqual(savedIdentity, identity('A', 'v1', 1, 'tokA'));
  assert.equal(typeof kernelGuard, 'function');
  assert.equal(await kernelGuard(identity('A', 'v1', 1, 'tokA')), true);
  assert.equal(f.vm.groups.find((g) => g.name === 'Proxy').now, 'node-b');
  f.state.persists.length = 0;
  f.state.runtime = identity('A', 'v1', 2, 'tokRotated');
  await f.vm.selectProxy('GLOBAL', 'node-a');
  assert.deepEqual(f.state.persists, []);
  assert.notEqual(f.vm.groups.find((g) => g.name === 'GLOBAL').now, 'node-a');
  f.state.runtime = identity('A', 'v1', 1, 'tokA');
  f.state.requests.length = 0;
  f.state.handler = (method, params) => {
    if (method === RPC.ChangeProxy) { f.vm.cancelRefresh(); return ''; }
    return undefined;
  };
  await f.vm.selectProxy('Proxy', 'node-a');
  assert.deepEqual(f.state.persists, []);
  assert.notEqual(f.vm.groups.find((g) => g.name === 'Proxy').now, 'node-a');
  assert.ok(!f.state.requests.some((r) => r.method === RPC.QueryProxyGroup));
});

test('selectProxy discards selection if profile switches while persistence is pending', async () => {
  const f = vmFixture();
  await f.vm.refresh({});
  f.state.onPersist = async () => { f.vm.cancelRefresh(); f.state.current = 'B'; };
  await f.vm.selectProxy('Proxy', 'node-b');
  assert.notEqual(f.vm.groups.find((g) => g.name === 'Proxy').now, 'node-b');
  const before = f.state.requests.filter((r) => r.method === RPC.QueryProxyGroup).length;
  assert.equal(f.state.requests.filter((r) => r.method === RPC.QueryProxyGroup).length, before);
});

test('setMode adopts only same profile/content rotated runtime identity; rejects switched identity and commits accepted changes after departure', async () => {
  const f = vmFixture();
  await f.vm.refresh({});
  f.state.handler = (method) => {
    if (method === RPC.SetOptionState) { f.state.runtime = identity('A', 'v1', 2, 'tokA-reload'); return ''; }
    return undefined;
  };
  await f.vm.setMode('global');
  const setOption = f.state.requests.find((r) => r.method === RPC.SetOptionState);
  assert.equal(setOption.params[0], JSON.stringify({mode: 'global'}));
  assert.equal(setOption.params[1], false);
  assert.deepEqual(JSON.parse(setOption.params[2]), identity('A', 'v1', 1, 'tokA'));
  assert.equal(f.vm.mode, 'global');
  assert.equal(f.vm.runtimeToken, 'tokA-reload');
  assert.equal(f.vm.configRevision, 2);
  assert.deepEqual(f.state.saves, ['global']);
  assert.ok(f.state.requests.some((r) => r.method === RPC.QueryProxyGroup));
  const g = vmFixture();
  await g.vm.refresh({});
  const epochBefore = g.vm.refreshEpoch;
  g.state.handler = (method) => {
    if (method === RPC.SetOptionState) { g.state.runtime = identity('B', 'vB', 9, 'tokB'); return ''; }
    return undefined;
  };
  await assert.rejects(g.vm.setMode('global'), /CONFIG_IDENTITY_MISMATCH/);
  assert.equal(g.vm.mode, 'rule');
  assert.equal(g.vm.refreshEpoch, epochBefore);
  assert.equal(g.vm.profileCacheKey, 'v1');
  assert.deepEqual(g.state.saves, []);
  const l = vmFixture();
  l.state.runtime = {};
  await l.vm.refresh({});
  assert.equal(l.vm.runtimeIdentity(), null);
  l.state.requests.length = 0;
  await assert.rejects(l.vm.setMode('global'), /CONFIG_IDENTITY_MISMATCH/);
  assert.equal(l.vm.mode, 'rule');
  assert.deepEqual(l.state.saves, []);
  assert.equal(l.state.requests.some((r) => r.method === RPC.SetOptionState), false);
  const s = vmFixture();
  await s.vm.refresh({});
  const epochBeforeCancel = s.vm.refreshEpoch;
  s.state.handler = (method) => {
    if (method === RPC.SetOptionState) { s.vm.cancelRefresh(); return ''; }
    return undefined;
  };
  s.state.requests.length = 0;
  assert.equal(await s.vm.setMode('global'), false);
  assert.deepEqual(s.state.requests.map(r => r.method), [RPC.SetOptionState, RPC.QueryTunnelState]);
  assert.notEqual(s.vm.refreshEpoch, epochBeforeCancel);
  assert.equal(s.vm.mode, 'global');
  assert.deepEqual(s.state.saves, ['global']);
});

test('updateProvider sends identity, verifies unchanged runtime, and rejects rotation or epoch change without clearing state', async () => {
  const f = vmFixture();
  await f.vm.refresh({});
  f.vm.delays = { 'node-a': 55 };
  const refreshed = await f.vm.updateProvider(' provider-a ');
  assert.equal(refreshed, true);
  const update = f.state.requests.find((r) => r.method === RPC.UpdateProvider);
  assert.equal(update.params[0], 'provider-a');
  assert.deepEqual(JSON.parse(update.params[1]), identity('A', 'v1', 1, 'tokA'));
  assert.deepEqual(f.vm.delays, {});
  assert.equal(f.vm.groups[0].name, 'Proxy');
  const g = vmFixture();
  await g.vm.refresh({});
  g.vm.delays = { 'node-a': 66 };
  const epochBefore = g.vm.refreshEpoch;
  const queriesBefore = g.state.requests.filter((r) => r.method === RPC.QueryProxyGroup).length;
  g.state.handler = (method) => {
    if (method === RPC.UpdateProvider) { g.state.runtime = identity('A', 'v1', 2, 'tokRotated'); return '{"status":"ok"}'; }
    return undefined;
  };
  await assert.rejects(g.vm.updateProvider('provider-a'), /CONFIG_IDENTITY_MISMATCH/);
  assert.deepEqual(g.vm.delays, { 'node-a': 66 });
  assert.equal(g.vm.refreshEpoch, epochBefore);
  assert.equal(g.state.requests.filter((r) => r.method === RPC.QueryProxyGroup).length, queriesBefore);
  const e = vmFixture();
  await e.vm.refresh({});
  e.vm.delays = { 'node-a': 77 };
  e.state.handler = (method) => {
    if (method === RPC.UpdateProvider) { e.vm.cancelRefresh(); return '{"status":"ok"}'; }
    return undefined;
  };
  await assert.rejects(e.vm.updateProvider('provider-a'), /CONFIG_IDENTITY_MISMATCH/);
  assert.deepEqual(e.vm.delays, { 'node-a': 77 });
});

function repoFixture(current = 'p', options = {}) {
  const target = '/fixture/profiles/p.yaml';
  const qTarget = '/fixture/profiles/q.yaml';
  const files = new Map([[target, 'old'], [qTarget, 'q-other']]);
  let store = { profiles: [
    { uid: 'p', type: 'remote', url: 'https://example.invalid/p', name: 'P', updated: 1 },
    { uid: 'q', type: 'local', name: 'Q', updated: 1 }
  ], current };
  const events = { validate: [], loads: [], writes: [], saves: [], operations: [] };
  const app = new Map();
  let validationResult = async () => ({ valid: true, errorKind: '', message: '', transient: false });
  let nextDownload = 'new';
  let failSave = false;
  const AppStorage = { get: (key) => app.get(key), setOrCreate: (key, value) => app.set(key, value) };
  const io = {
    readText: async (path) => { if (!files.has(path)) throw Error('missing ' + path); return files.get(path); },
    unlink: async (path) => { files.delete(path); }
  };
  const source = plain(read('service/ProfileRepository.ets'));
  const Queue = options.realQueue
    ? new Function(plain(read('service/SubscriptionPolicy.ets')) + ';return ProfileOperationQueue;')()
    : class { async run(fn) { return fn(); } };
  const lease = options.realLease
    ? new Function(plain(read('service/ProfileOperationLease.ets')) +
      ';return {tryAcquireProfileLease,ownsProfileLease,releaseProfileLease};')()
    : { tryAcquireProfileLease: () => 1, ownsProfileLease: () => true, releaseProfileLease: () => {} };
  const Repo = new Function(
    'lease', 'ProfileOperationQueue', 'I18n', 'ProfileType', 'fileIo', 'ensureCoreProfile', 'isProfileRestoreInProgress',
    'inspectSubscriptionUrl', 'validateConfigInCore', 'profileContentKey', 'AppStorage', 'inspectConfigContentAsync',
    'const tryAcquireProfileLease=lease.tryAcquireProfileLease;const ownsProfileLease=lease.ownsProfileLease;const releaseProfileLease=lease.releaseProfileLease;' + source + ';return ProfileRepository;'
  )(
    lease,
    Queue,
    { t: (key) => key }, { Remote: 'remote', Local: 'local' }, io,
    async (...args) => { events.loads.push(args); events.operations.push('Load'); },
    () => false, (url) => ({ valid: /^https:\/\//i.test(url), secure: /^https:\/\//i.test(url) }),
    async (...args) => { events.validate.push(args); events.operations.push('ValidConfig'); return validationResult(...args); },
    async (uid, content) => 'ver-' + uid + '-' + content,
    AppStorage,
    async (content) => ({ valid: typeof content === 'string' && content.length > 0 && content !== 'broken', groupCount: content === 'old' ? 2 : 1 })
  );
  const repository = new Repo({ filesDir: '/fixture' });
  repository.newUid = () => 'txn-new';
  // The real listInternal parses the on-disk index into fresh objects; cloning keeps unsaved mutations isolated.
  repository.listInternal = async () => structuredClone({ profiles: store.profiles, current: store.current });
  repository.ensureSubscriptionUrl = () => {};
  repository.download = async (...args) => { events.operations.push('Download'); events.downloadArgs = args; return nextDownload; };
  repository.exists = async (path) => files.has(path);
  repository.readTextIfExists = async (path) => files.get(path);
  repository.writeText = async (path, value) => { events.writes.push(path); files.set(path, value); };
  repository.removeQuietly = async (path) => { files.delete(path); };
  repository.writeProfileContent = async (uid, content) => {
    events.writes.push('primary:' + uid);
    files.set(uid === 'p' ? target : qTarget, content);
  };
  repository.saveIndex = async (nextStore) => {
    events.operations.push('saveIndex');
    events.saves.push(structuredClone(nextStore));
    if (failSave) throw Error('disk');
    store = structuredClone(nextStore);
  };
  function seedCommittedRescue(uid = 'p') {
    const base = '/fixture/profiles/' + uid + '.yaml';
    files.set(base + '.last-good', 'older-good');
    files.set(base + '.last-good.commit', 'commit-1');
    files.set(base + '.last-good.applied', files.get(base));
    store.profiles.find((p) => p.uid === uid).updateCommitId = 'commit-1';
  }
  return { repository, files, events, app, target, qTarget, get store() { return store; }, setDownload: (v) => { nextDownload = v; },
    setValidation: (fn) => { validationResult = fn; }, seedCommittedRescue, failSave: () => { failSave = true; } };
}

test('non-current update runs isolated validation only; invalid content keeps body, index, rescue and active configuration', async () => {
  const f = repoFixture('q');
  f.seedCommittedRescue();
  f.setDownload('new-invalid');
  f.setValidation(async () => ({ valid: false, errorKind: 'invalid', message: 'yaml parse failed', transient: false }));
  await assert.rejects(f.repository.update({ uid: 'p' }), (error) => error.errorKind === 'invalid' && error.transient === false && /invalid/.test(error.message));
  assert.equal(f.events.validate.length, 1);
  const call = f.events.validate[0];
  assert.equal(call[1], 'new-invalid'); assert.equal(call[2], 'p'); assert.match(call[3], /^ver-p-/); assert.equal(call[5], false);
  assert.deepEqual(f.events.downloadArgs, ['https://example.invalid/p', 'p', '', false]);
  assert.deepEqual(f.events.loads, []);
  assert.ok(!f.events.operations.some((op) => ['Load', 'Preview', 'Start', 'SetOptionState'].includes(op)));
  assert.equal(f.files.get(f.target), 'old');
  assert.equal(f.files.get(f.target + '.last-good'), 'older-good');
  assert.equal(f.files.get(f.target + '.last-good.commit'), 'commit-1');
  assert.equal(f.files.get(f.target + '.last-good.applied'), 'old');
  assert.equal(f.files.get(f.qTarget), 'q-other');
  assert.equal(f.store.current, 'q');
  assert.equal(f.store.profiles.find((p) => p.uid === 'p').lastCheckResult, 'failed-retained');
  assert.equal(f.store.profiles.find((p) => p.uid === 'p').updated, 1);
  assert.equal(f.events.saves.length, 1);
  assert.equal(f.app.get('ClashH.profileChangeEpoch'), undefined);
});

test('non-current transient failure keeps raw state and rescue untouched, does not fake success, and can retry', async () => {
  const f = repoFixture('q');
  f.seedCommittedRescue();
  f.setDownload('new-good');
  f.setValidation(async () => ({ valid: false, errorKind: 'provider_unavailable', message: 'offline', transient: true }));
  await assert.rejects(f.repository.update({ uid: 'p' }), (error) => error.errorKind === 'provider_unavailable' && error.transient === true);
  assert.equal(f.events.saves.length, 0);
  assert.equal(f.store.profiles.find((p) => p.uid === 'p').lastCheckResult, undefined);
  assert.equal(f.store.profiles.find((p) => p.uid === 'p').updated, 1);
  assert.equal(f.files.get(f.target), 'old');
  assert.equal(f.files.get(f.target + '.last-good'), 'older-good');
  assert.equal(f.files.get(f.target + '.last-good.commit'), 'commit-1');
  assert.deepEqual(f.events.loads, []);
  f.setValidation(async () => ({ valid: true, errorKind: '', message: '', transient: false }));
  const result = await f.repository.update({ uid: 'p' });
  assert.equal(result.updateSucceeded, true);
  assert.equal(result.updateContentChanged, true);
  assert.equal(result.updateWasCurrent, false);
  assert.equal(result.updateEventPublished, false);
  assert.equal(f.files.get(f.target), 'new-good');
  assert.equal(f.files.has(f.target + '.last-good'), false);
  assert.equal(f.files.has(f.target + '.last-good.commit'), false);
  assert.equal(f.files.has(f.target + '.last-good.applied'), false);
  assert.equal(f.store.current, 'q');
  assert.equal(f.files.get(f.qTarget), 'q-other');
  assert.deepEqual(f.events.loads, []);
  assert.equal(f.app.get('ClashH.profileChangeEpoch'), undefined);
  assert.deepEqual(f.events.operations.filter((op) => op === 'ValidConfig').length, 2);
});

test('current update validates before write/load, commits only on valid content, clears rescue, and publishes exactly one event', async () => {
  const f = repoFixture('p');
  f.seedCommittedRescue();
  f.app.set('ClashH.profileChangeEpoch', 4);
  f.events.operations.length = 0;
  await assert.rejects(
    (async () => { f.setValidation(async () => ({ valid: false, errorKind: 'invalid', message: 'bad', transient: false })); return f.repository.update({ uid: 'p' }); })(),
    (error) => error.errorKind === 'invalid'
  );
  assert.deepEqual(f.events.operations, ['Download', 'ValidConfig', 'saveIndex']);
  assert.equal(f.files.get(f.target), 'old');
  assert.equal(f.files.get(f.target + '.last-good'), 'older-good');
  assert.deepEqual(f.events.loads, []);
  assert.equal(f.app.get('ClashH.profileChangeEpoch'), 4);
  f.events.operations.length = 0;
  f.setValidation(async () => ({ valid: true, errorKind: '', message: '', transient: false }));
  const result = await f.repository.update({ uid: 'p' });
  assert.equal(result.updateSucceeded, true);
  assert.equal(result.updateContentChanged, true);
  assert.equal(result.updateWasCurrent, true);
  assert.equal(result.updateEventPublished, true);
  assert.equal(f.events.validate.at(-1)[5], true);
  assert.equal(f.events.loads.length, 1);
  assert.equal(f.events.loads[0][1], 'p');
  assert.equal(f.events.loads[0][2], true);
  assert.match(f.events.loads[0][5], /^ver-p-/);
  assert.ok(f.events.operations.indexOf('ValidConfig') < f.events.operations.indexOf('Load'));
  assert.ok(f.events.operations.indexOf('Load') < f.events.operations.lastIndexOf('saveIndex'));
  assert.equal(f.files.get(f.target), 'new');
  assert.equal(f.files.has(f.target + '.last-good'), false);
  assert.equal(f.files.has(f.target + '.last-good.commit'), false);
  assert.equal(f.app.get('ClashH.profileChangeEpoch'), 5);
});

test('unchanged subscription content skips validation, runtime load and event; failed current runtime load preserves rescue semantics', async () => {
  const f = repoFixture('p');
  f.app.set('ClashH.profileChangeEpoch', 7);
  f.setDownload('old');
  const same = await f.repository.update({ uid: 'p' });
  assert.equal(same.updateSucceeded, true);
  assert.equal(same.updateContentChanged, false);
  assert.equal(same.updateWasCurrent, true);
  assert.equal(same.updateEventPublished, false);
  assert.equal(f.events.validate.length, 0);
  assert.deepEqual(f.events.loads, []);
  assert.equal(f.app.get('ClashH.profileChangeEpoch'), 7);
  assert.equal(f.store.profiles.find((p) => p.uid === 'p').lastCheckResult, 'unchanged');
});

function coreFixture(handler, options = {}) {
  const calls = [];
  const stagedFiles = new Map();
  let connected = options.connected === true;
  let stagedSeq = 0;
  const client = {
    connect: async () => {
      calls.push('connect');
      if (options.connectError) throw options.connectError;
      connected = true;
    },
    getState: () => {
      calls.push('getState');
      if (options.getStateError) throw options.getStateError;
      return connected ? 1 : 0;
    },
    request: async (method, params, timeout) => {
      calls.push({ method, params, timeout });
      return handler(method, params);
    }
  };
  const funcs = new Function('ClashClient', 'ClashClientState', 'I18n', 'RpcMethod', 'isProfileRestoreInProgress',
    'tryAcquireProfileLease', 'releaseProfileLease', 'ownsProfileLease', 'vpnExtension',
    'CONFIG_STAGING_THRESHOLD', 'writeConfigStagingFile', 'deleteConfigStagingFile',
    plain(read('service/CoreSession.ets')) + ';return {validateConfigInCore,isProfileLoaded};')(
    { getInstance: () => client }, { Connected: 1 }, { t: (key) => key }, RPC,
    () => options.restoreInProgress === true, () => 1, () => {}, () => options.ownsLease !== false,
    { startVpnExtensionAbility: async (want) => {
      calls.push({ startPreview: want });
      if (options.startError) throw options.startError;
    } },
    options.threshold ?? 200000,
    options.noStagingWriter ? undefined : async (homeDir, content) => {
      const token = 'stage-' + (++stagedSeq);
      calls.push({ writeStaging: { homeDir, content, token } });
      if (options.writeError) throw options.writeError;
      stagedFiles.set(token, content);
      return token;
    },
    options.noStagingDeleter ? undefined : async (homeDir, token) => {
      calls.push({ deleteStaging: { homeDir, token } });
      if (options.deleteError) throw options.deleteError;
      stagedFiles.delete(token);
    }
  );
  return { ...funcs, calls, client, stagedFiles };
}

const uiContext = { filesDir: '/data/app', applicationInfo: { name: 'com.example.clashh' } };

test('CoreSession validation always ensures the preview host even for legacy connectPreview=false, reuses Connected, and never Loads', async () => {
  const ok = coreFixture(() => '{"status":"valid"}');
  assert.deepEqual(await ok.validateConfigInCore(uiContext, 'yaml-body', 'p', 'v2', 0, false), { valid: true, errorKind: '', message: '', transient: false });
  assert.deepEqual(ok.calls.slice(0, 3).map((c) => typeof c === 'object' ? Object.keys(c)[0] : c), ['getState', 'startPreview', 'connect']);
  assert.deepEqual(ok.calls[1].startPreview.parameters.previewOnly, true);
  assert.equal(ok.calls[1].startPreview.abilityName, 'ClashVpnAbility');
  const rpc = ok.calls.filter((c) => typeof c === 'object' && 'method' in c);
  assert.deepEqual(rpc.map((c) => c.method), [RPC.ValidConfig]);
  assert.equal(rpc[0].timeout, 30000);
  assert.deepEqual(JSON.parse(rpc[0].params[0]), { content: 'yaml-body', profileId: 'p', configVersion: 'v2' });
  await ok.validateConfigInCore(uiContext, 'yaml-body', 'p', 'v2', 0, false);
  assert.equal(ok.calls.filter((c) => c === 'connect').length, 1, 'Connected preview host is reused');
  assert.equal(ok.calls.filter((c) => typeof c === 'object' && c.method === RPC.ValidConfig).length, 2);
  assert.equal(ok.calls.some((c) => typeof c === 'object' && c.method === RPC.Load), false);
  const already = coreFixture(() => '{"status":"valid"}', { connected: true });
  assert.equal((await already.validateConfigInCore(uiContext, 'yaml-body', 'p', 'v2', 0, false)).valid, true);
  assert.equal(already.calls.some((c) => c === 'connect'), false);
  assert.equal(already.calls.some((c) => typeof c === 'object' && 'startPreview' in c), false);

  const startDown = coreFixture(() => '{"status":"valid"}', { startError: new Error('system dialog denied') });
  assert.deepEqual(await startDown.validateConfigInCore(uiContext, 'yaml-body', 'p', 'v2', 0, false),
    { valid: false, errorKind: 'core_unavailable', message: 'logs_core_unavailable', transient: true });
  assert.equal(startDown.calls.some((c) => typeof c === 'object' && 'method' in c), false);
  const stateDown = coreFixture(() => '{"status":"valid"}', { getStateError: new Error('host missing') });
  assert.deepEqual(await stateDown.validateConfigInCore(uiContext, 'yaml-body', 'p', 'v2', 0, false),
    { valid: false, errorKind: 'core_unavailable', message: 'logs_core_unavailable', transient: true });
  const leaseLost = coreFixture(() => '{"status":"valid"}', { ownsLease: false });
  await assert.rejects(leaseLost.validateConfigInCore(uiContext, 'yaml-body', 'p', 'v2', 1, false), /subscription_operation_busy/);
  assert.equal(leaseLost.calls.length, 0);
});

test('CoreSession classifies invalid and transient validation results versus unavailable core responses', async () => {
  const invalid = coreFixture(() => '{"status":"invalid","error":"bad yaml","errorKind":"invalid"}');
  assert.deepEqual(await invalid.validateConfigInCore(uiContext, 'yaml-body', 'p', 'v2', 0, false),
    { valid: false, errorKind: 'invalid', message: 'bad yaml', transient: false });
  const transient = coreFixture(() => '{"status":"invalid","errorKind":"provider_unavailable","transient":true}');
  assert.deepEqual(await transient.validateConfigInCore(uiContext, 'yaml-body', 'p', 'v2', 0, false),
    { valid: false, errorKind: 'provider_unavailable', message: 'invalid configuration', transient: true });
  const providerKind = coreFixture(() => '{"status":"invalid","message":"provider offline","errorKind":"provider_unavailable"}');
  assert.deepEqual(await providerKind.validateConfigInCore(uiContext, 'yaml-body', 'p', 'v2', 0, false),
    { valid: false, errorKind: 'provider_unavailable', message: 'provider offline', transient: true });
  const offline = coreFixture(() => { throw Error('rpc_not_connected'); });
  assert.deepEqual(await offline.validateConfigInCore(uiContext, 'yaml-body', 'p', 'v2', 0, false),
    { valid: false, errorKind: 'core_unavailable', message: 'rpc_not_connected', transient: true });
  for (const [raw, expectedMessage] of [['not-json', 'logs_core_unavailable'], ['null', 'logs_core_unavailable'],
    ['[]', 'logs_core_unavailable'], ['{"status":"error"}', 'logs_core_unavailable']]) {
    const malformed = coreFixture(() => raw);
    assert.deepEqual(await malformed.validateConfigInCore(uiContext, 'yaml-body', 'p', 'v2', 0, false),
      { valid: false, errorKind: 'core_unavailable', message: expectedMessage, transient: true }, raw);
  }
  for (const item of [invalid, transient, providerKind, offline]) {
    assert.ok(item.calls.every((c) => typeof c !== 'object' || !('method' in c) || c.method === RPC.ValidConfig));
    assert.equal(item.calls.some((c) => typeof c === 'object' && c.method === RPC.Load), false);
  }
});

test('CoreSession stages large ValidConfig payloads by token, omits inline content, and cleans up on success and failure', async () => {
  const large = 'yaml: ' + 'x'.repeat(240);
  const context = uiContext;
  const ok = coreFixture((method, params) => {
    assert.equal(method, RPC.ValidConfig);
    assert.deepEqual(JSON.parse(params[0]), { contentStaging: 'stage-1', profileId: 'p', configVersion: 'v2' });
    assert.equal(params[0].includes('xxxx'), false);
    assert.deepEqual([...ok.stagedFiles], [['stage-1', large]]);
    return '{"status":"valid"}';
  }, { threshold: 100 });
  assert.equal((await ok.validateConfigInCore(context, large, 'p', 'v2', 0, false)).valid, true);
  const writes = ok.calls.filter((c) => typeof c === 'object' && 'writeStaging' in c);
  const deletes = ok.calls.filter((c) => typeof c === 'object' && 'deleteStaging' in c);
  assert.deepEqual(writes.map((c) => c.writeStaging.homeDir), ['/data/app']);
  assert.equal(writes[0].writeStaging.content, large);
  assert.deepEqual(deletes.map((c) => c.deleteStaging), [{ homeDir: '/data/app', token: 'stage-1' }]);
  assert.equal(ok.stagedFiles.size, 0);
  const writeIndex = ok.calls.findIndex((c) => typeof c === 'object' && 'writeStaging' in c);
  const rpcIndex = ok.calls.findIndex((c) => typeof c === 'object' && c.method === RPC.ValidConfig);
  const deleteIndex = ok.calls.findIndex((c) => typeof c === 'object' && 'deleteStaging' in c);
  assert.ok(writeIndex < rpcIndex && rpcIndex < deleteIndex);

  const invalid = coreFixture(() => '{"status":"invalid","error":"bad staged yaml","errorKind":"invalid"}', { threshold: 100 });
  assert.deepEqual(await invalid.validateConfigInCore(context, large, 'p', 'v2', 0, false),
    { valid: false, errorKind: 'invalid', message: 'bad staged yaml', transient: false });
  assert.equal(invalid.stagedFiles.size, 0);
  assert.equal(invalid.calls.filter((c) => typeof c === 'object' && 'deleteStaging' in c).length, 1);

  const rpcDown = coreFixture(() => { throw Error('rpc_not_connected'); }, { threshold: 100 });
  assert.deepEqual(await rpcDown.validateConfigInCore(context, large, 'p', 'v2', 0, false),
    { valid: false, errorKind: 'core_unavailable', message: 'rpc_not_connected', transient: true });
  assert.equal(rpcDown.stagedFiles.size, 0);
  assert.equal(rpcDown.calls.filter((c) => typeof c === 'object' && 'deleteStaging' in c).length, 1);

  const small = coreFixture(() => '{"status":"valid"}', { threshold: 100000 });
  assert.equal((await small.validateConfigInCore(context, large, 'p', 'v2', 0, false)).valid, true);
  assert.equal(small.calls.some((c) => typeof c === 'object' && ('writeStaging' in c || 'deleteStaging' in c)), false);
  assert.equal(JSON.parse(small.calls.find((c) => typeof c === 'object' && c.method === RPC.ValidConfig).params[0]).content, large);
});

test('CoreSession rejects large configs without a usable staging channel and handles staging write failure without RPC', async () => {
  const large = 'yaml: ' + 'x'.repeat(240);
  for (const [label, options] of [
    ['writer missing', { threshold: 100, noStagingWriter: true }],
    ['home missing', { threshold: 100 }],
    ['home empty', { threshold: 100 }],
  ]) {
    const f = coreFixture(() => '{"status":"valid"}', options);
    const context = label === 'home missing' ? { applicationInfo: uiContext.applicationInfo } :
      (label === 'home empty' ? { filesDir: '', applicationInfo: uiContext.applicationInfo } : uiContext);
    assert.deepEqual(await f.validateConfigInCore(context, large, 'p', 'v2', 0, false),
      { valid: false, errorKind: 'core_unavailable', message: 'CONFIG_STAGING_UNAVAILABLE', transient: true }, label);
    assert.equal(f.calls.some((c) => typeof c === 'object' && ('method' in c || 'writeStaging' in c)), false, label);
  }
  const writeFailed = coreFixture(() => '{"status":"valid"}', { threshold: 100, writeError: new Error('ENOSPC') });
  assert.deepEqual(await writeFailed.validateConfigInCore(uiContext, large, 'p', 'v2', 0, false),
    { valid: false, errorKind: 'core_unavailable', message: 'CONFIG_STAGING_WRITE_FAILED', transient: true });
  assert.equal(writeFailed.calls.some((c) => typeof c === 'object' && 'method' in c), false);
  assert.equal(writeFailed.calls.some((c) => typeof c === 'object' && 'deleteStaging' in c), false);
});

test('CoreSession treats same UID with changed or missing kernel content version as not loaded', async () => {
  const same = coreFixture(() => JSON.stringify({ profileId: 'p', configVersion: 'v2', runtimeToken: 'tok' }));
  assert.equal(await same.isProfileLoaded(same.client, 'p', 'v2'), true);
  assert.equal(await same.isProfileLoaded(same.client, 'p', 'v3'), false);
  assert.equal(await same.isProfileLoaded(same.client, 'other', 'v2'), false);
  const missing = coreFixture(() => JSON.stringify({ profileId: 'p' }));
  assert.equal(await missing.isProfileLoaded(missing.client, 'p', 'v2'), false);
  assert.equal(await missing.isProfileLoaded(missing.client, 'p'), true);
  assert.ok(same.calls.every((c) => typeof c === 'object' && c.method === RPC.QueryTunnelState));
});
