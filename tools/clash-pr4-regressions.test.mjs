import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';

const root = new URL('../entry/src/main/ets/', import.meta.url);
const readEts = (rel) => readFileSync(new URL(rel, root), 'utf8');
const stripImportsAndExports = (src) =>
  stripTypeScriptTypes(src.replace(/^import[\s\S]*?;\n/gm, '').replace(/^export /gm, ''));

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const flushMicrotasks = async (rounds = 8) => {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
};

// --- Finding 1: offline testDelay vs concurrent startCore ---
function extractMethod(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `missing marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `missing end marker: ${endMarker}`);
  return source.slice(start, end);
}

test('offline testDelay does not clear socket protection while startCore is awaiting getTunFd', async () => {
  const src = readEts('entryability/ClashVpnAbility.ets');
  const startCoreSrc = extractMethod(src, '  private async startCore(): Promise<string> {', '\n  private async confirmSocketProtection(');
  const testDelaySrc = extractMethod(src, '  private async testDelay(proxyName: string', '\n  private async testDelayBatch(');
  const clearProtSrc = extractMethod(src, '  private async clearProtectionIfVpnGone(', '\n  /**\n   * 单帧 RPC 分发');
  const events = [];
  const vpnQuery = deferred();
  const tunFdDeferred = deferred();

  const Impl = new Function(
    'TAG', 'I18n', 'hilog', 'AppState', 'DEFAULT_TEST_URL',
    'isOwnVpnActive', 'installSocketProtection', 'pauseSocketProtection',
    'startListener', 'listenerStartStatus', 'startTun', 'getTunDiagnostics',
    'asyncTestDelay', 'waitForNetworkEvidence', 'stopTun', 'stopListener', 'LiveTrafficTrend',
    stripTypeScriptTypes(`
      class PerAppProxyStore { async read() { return { mode: 'all', bundles: [] }; } }
      class FakeSuper { async stopVpn() {} }
      class Impl extends FakeSuper {
        optionState = {};
        running = false;
        startInProgress = false;
        lifecycleEpoch = 0;
        startedAt = 0;
        lastMonthlyObservation = 0;
        monthlyTimer = -1;
        monthlyAppliedProfileId = 'p1';
        trafficSessionAnchor = null;
        monthlyTraffic = { async load() {}, begin() {}, observe() {}, suspend() {}, dispose() {} };
        async init() {}
        async getTunFd() { return -1; }
        async protectProcess() {}
        readNativeConnectionCounters() { return { up: 0, down: 0 }; }
        async waitForNativeTunnel() {}
        async writeSessionAnchor() {}
        confirmSocketProtection() {}
        captureMonthlyTraffic() {}
        captureLiveTrafficTrend() {}
        ${startCoreSrc}
        ${testDelaySrc}
        ${clearProtSrc}
      }
    `) + '\nreturn Impl;'
  )(
    '[ClashVpnAbility]',
    { t: (k) => k },
    { info: () => {}, warn: () => {} },
    { setCoreRunning: () => {} },
    'http://example.invalid',
    () => vpnQuery.promise,
    () => { events.push('installSocketProtection'); return true; },
    (clear) => { events.push(`pauseSocketProtection(${String(clear)})`); },
    () => true,
    () => ({ ok: true }),
    () => true,
    () => '',
    async () => { events.push('asyncTestDelay'); return '{"delay":42,"failure":"ok","elapsedMs":42,"phase":"complete"}'; },
    async (fn) => await fn(),
    () => {},
    () => {},
    class {}
  );

  // Inject closures cleanly via prototype override on the created instance.
  const svc = new Impl();
  svc.getTunFd = () => tunFdDeferred.promise;
  svc.protectProcess = async () => { events.push('protectProcess'); };

  const probePromise = svc.testDelay('fixture');
  await flushMicrotasks();

  const startPromise = svc.startCore();
  await flushMicrotasks();
  assert.deepEqual(events, ['installSocketProtection']);

  // Now isOwnVpnActive returns false while startCore is paused in getTunFd.
  vpnQuery.resolve(false);
  await probePromise;

  // Complete startCore.
  tunFdDeferred.resolve(17);
  await startPromise;

  assert.equal(svc.running, true);
  assert.equal(svc.startInProgress, false);
  assert.deepEqual(events, ['installSocketProtection', 'asyncTestDelay', 'protectProcess']);
  if (svc.monthlyTimer >= 0) clearInterval(svc.monthlyTimer);
});

test('fully offline testDelay pauses socket protection and completes probe', async () => {
  const src = readEts('entryability/ClashVpnAbility.ets');
  const testDelaySrc = extractMethod(src, '  private async testDelay(proxyName: string', '\n  private async testDelayBatch(');
  const events = [];
  const Impl = new Function(
    'hilog', 'DEFAULT_TEST_URL', 'isOwnVpnActive', 'pauseSocketProtection', 'asyncTestDelay',
    stripTypeScriptTypes(`
      class Impl {
        running = false;
        startInProgress = false;
        lifecycleEpoch = 0;
        ${testDelaySrc}
      }
    `) + '\nreturn Impl;'
  )(
    { info: () => {}, warn: () => {} },
    'http://example.invalid',
    async () => false,
    (clear) => { events.push(`pauseSocketProtection(${String(clear)})`); },
    async () => { events.push('asyncTestDelay'); return '{"delay":55,"failure":"ok","elapsedMs":55,"phase":"complete"}'; }
  );
  const svc = new Impl();
  const raw = await svc.testDelay('fixture');
  assert.match(raw, /55/);
  assert.deepEqual(events, ['pauseSocketProtection(true)', 'asyncTestDelay']);
});

test('failed startCore resets startInProgress immediately during teardown so offline testDelay is not bypassed', async () => {
  const src = readEts('entryability/ClashVpnAbility.ets');
  const startCoreSrc = extractMethod(src, '  private async startCore(): Promise<string> {', '\n  private async confirmSocketProtection(');
  const testDelaySrc = extractMethod(src, '  private async testDelay(proxyName: string', '\n  private async testDelayBatch(');
  const clearProtSrc = extractMethod(src, '  private async clearProtectionIfVpnGone(', '\n  /**\n   * 单帧 RPC 分发');
  const teardownPoll = deferred();
  const events = [];

  const Impl = new Function(
    'TAG', 'I18n', 'hilog', 'AppState', 'DEFAULT_TEST_URL',
    'isOwnVpnActive', 'installSocketProtection', 'pauseSocketProtection',
    'startListener', 'listenerStartStatus', 'startTun', 'getTunDiagnostics',
    'asyncTestDelay', 'waitForNetworkEvidence', 'stopTun', 'stopListener',
    stripTypeScriptTypes(`
      class PerAppProxyStore { async read() { return { mode: 'all', bundles: [] }; } }
      class FakeSuper { async stopVpn() {} }
      class Impl extends FakeSuper {
        optionState = {};
        running = false;
        startInProgress = false;
        lifecycleEpoch = 0;
        startedAt = 0;
        lastMonthlyObservation = 0;
        monthlyTimer = -1;
        monthlyAppliedProfileId = 'p1';
        trafficSessionAnchor = null;
        monthlyTraffic = { async load() {}, begin() {}, observe() {}, suspend() {}, dispose() {} };
        async init() {}
        async getTunFd() { throw new Error('user_cancelled_vpn'); }
        async protectProcess() {}
        readNativeConnectionCounters() { return { up: 0, down: 0 }; }
        async waitForNativeTunnel() {}
        async writeSessionAnchor() {}
        confirmSocketProtection() {}
        captureMonthlyTraffic() {}
        ${startCoreSrc}
        ${testDelaySrc}
        ${clearProtSrc}
      }
    `) + '\nreturn Impl;'
  )(
    '[ClashVpnAbility]',
    { t: (k) => k },
    { info: () => {}, warn: () => {} },
    { setCoreRunning: () => {} },
    'http://example.invalid',
    async () => false,
    () => { events.push('installSocketProtection'); return true; },
    (clear) => { events.push(`pauseSocketProtection(${String(clear)})`); },
    () => true,
    () => ({ ok: true }),
    () => true,
    () => '',
    async () => { events.push('asyncTestDelay'); return '{"delay":30,"failure":"ok","elapsedMs":30,"phase":"complete"}'; },
    async () => teardownPoll.promise,
    () => {},
    () => {}
  );

  const svc = new Impl();
  const startPromise = svc.startCore();
  await flushMicrotasks();
  assert.equal(svc.startInProgress, false, 'startInProgress must be false while awaiting teardown check');

  // Offline probe arriving during failed start teardown checks isOwnVpnActive() and unblocks protection.
  const raw = await svc.testDelay('fixture');
  assert.match(raw, /30/);
  teardownPoll.resolve(true);
  await assert.rejects(startPromise, /user_cancelled_vpn/);
  assert.ok(events.indexOf('pauseSocketProtection(true)') < events.indexOf('asyncTestDelay'));
});

// --- Finding 3: BackgroundKeeper stale rollback must not cancel newer session B ---
function loadBackgroundKeeper(mockBtm, timers) {
  const src = readEts('service/BackgroundKeeper.ets');
  const body = stripImportsAndExports(src).replace('export const backgroundKeeper = new BackgroundKeeper();', '');
  const fn = new Function(
    'wantAgent', 'backgroundTaskManager', 'notificationManager', 'deviceInfo',
    'I18n', 'ClashClient', 'ClashClientState', 'RpcMethod', 'AppStorage',
    'setInterval', 'clearInterval',
    body + '\nreturn { backgroundKeeper };'
  );
  return fn(
    {
      getWantAgent: async () => ({}),
      OperationType: { START_ABILITY: 1 },
      WantAgentFlags: { UPDATE_PRESENT_FLAG: 1 }
    },
    mockBtm,
    {
      publish: async () => {},
      ContentType: { NOTIFICATION_CONTENT_SYSTEM_LIVE_VIEW: 1 },
      SlotType: { LIVE_VIEW: 1 }
    },
    { sdkApiVersion: 21, apiAvailable: () => false },
    { t: (k) => k },
    { getInstance: () => ({ getState: () => 0, request: async () => '{}' }) },
    { Connected: 1 },
    { QueryTrafficNow: 1 },
    { get: () => false },
    timers.setInterval,
    timers.clearInterval
  ).backgroundKeeper;
}

test('BackgroundKeeper late start A cancels only its own taskId and keeps B and timer alive', async () => {
  const startA = deferred();
  const startB = deferred();
  const starts = [startA.promise, startB.promise];
  const stopAllCalls = [];
  const stopIdCalls = [];
  let timerSeq = 1;
  const activeTimers = new Set();

  const keeper = loadBackgroundKeeper({
    on: () => {},
    off: () => {},
    startBackgroundRunning: async () => starts.shift(),
    stopBackgroundRunning: async (_ctx, taskId) => {
      if (taskId === undefined) stopAllCalls.push(taskId);
      else stopIdCalls.push(taskId);
    }
  }, {
    setInterval: () => {
      const id = timerSeq++;
      activeTimers.add(id);
      return id;
    },
    clearInterval: (id) => { activeTimers.delete(id); }
  });

  const ctx = { applicationInfo: { name: 'com.example.clashh' } };
  const promiseA = keeper.start(ctx, true);
  await flushMicrotasks();

  await keeper.stop(ctx);
  assert.equal(stopAllCalls.length, 1);

  const promiseB = keeper.start(ctx, true);
  await flushMicrotasks();
  startB.resolve({ notificationId: 20, continuousTaskId: 202 });
  await promiseB;
  assert.equal(keeper.isActive(), true);
  assert.equal(activeTimers.size, 1);

  // Late A resolves with its own taskId 101.
  startA.resolve({ notificationId: 10, continuousTaskId: 101 });
  await promiseA;

  assert.equal(keeper.isActive(), true);
  assert.equal(activeTimers.size, 1);
  assert.equal(stopAllCalls.length, 1, 'stale A must not invoke no-ID stopBackgroundRunning');
  assert.deepEqual(stopIdCalls, [101], 'stale A must cancel only its own taskId');
});


test('BackgroundKeeper serializes new start behind Ability-wide stop and retains only the new session', async () => {
  const a = deferred(), stopping = deferred();
  let starts = 0, stops = 0, next = 0;
  const activeTimers = new Set();
  const keeper = loadBackgroundKeeper({
    on() {}, off() {},
    startBackgroundRunning: async () => ++starts === 1 ? a.promise : {notificationId:20, continuousTaskId:202},
    stopBackgroundRunning: async (_, id) => { stops++; if (id === undefined) return stopping.promise; }
  }, {setInterval(){activeTimers.add(++next);return next;},clearInterval(id){activeTimers.delete(id);}});
  const ctx = {applicationInfo:{name:'test'}};
  const old = keeper.start(ctx,true);
  await flushMicrotasks();
  const stop = keeper.stop(ctx);
  await flushMicrotasks();
  const nextStart = keeper.start(ctx,true);
  await flushMicrotasks();
  assert.equal(starts,1,'unscoped stop must settle before new start');
  stopping.resolve();
  await Promise.all([stop,nextStart]);
  assert.equal(keeper.isActive(),true);
  assert.equal(activeTimers.size,1);
  a.resolve({notificationId:10,continuousTaskId:101});
  await old;
  assert.equal(keeper.isActive(),true);
  assert.equal(activeTimers.size,1);
  assert.equal(stops,2,'old task rollback is scoped to A');
});

test('BackgroundKeeper ignores late continuousTaskCancel from stale task A while processing cancel for active B', async () => {
  let cancelListener = null;
  const observedCancels = [];
  let nextTaskId = 101;
  const keeper = loadBackgroundKeeper({
    on: (ev, cb) => { if (ev === 'continuousTaskCancel') cancelListener = cb; },
    off: () => { cancelListener = null; },
    startBackgroundRunning: async () => ({ notificationId: 20, continuousTaskId: nextTaskId++ }),
    stopBackgroundRunning: async () => {}
  }, { setInterval: () => 1, clearInterval: () => {} });

  keeper.setCancelObserver((id, reason) => { observedCancels.push([id, reason]); });
  const ctx = { applicationInfo: { name: 'com.example.clashh' } };
  // Start and stop A (101); delayed cancel arriving while idle must be ignored.
  await keeper.start(ctx, true);
  await keeper.stop(ctx);
  cancelListener({ id: 101, reason: 1 });
  assert.deepEqual(observedCancels, [], 'delayed cancel after intentional stop must not fire observer');

  // Start B (102); late cancel for old task 101 must be ignored.
  await keeper.start(ctx, true);
  assert.equal(keeper.isActive(), true);
  cancelListener({ id: 101, reason: 1 });
  assert.equal(keeper.isActive(), true);
  assert.deepEqual(observedCancels, []);

  // Genuine cancel callback for active task 102 must deactivate B and notify observer.
  cancelListener({ id: 102, reason: 2 });
  assert.equal(keeper.isActive(), false);
  assert.deepEqual(observedCancels, [[102, 2]]);
});

test('BackgroundKeeper late start A without taskId never cancels active B, but cancels when idle', async () => {
  const startA = deferred();
  const startB = deferred();
  const starts = [startA.promise, startB.promise];
  let stopAllCount = 0;

  const keeper = loadBackgroundKeeper({
    on: () => {},
    off: () => {},
    startBackgroundRunning: async () => starts.shift(),
    stopBackgroundRunning: async () => { stopAllCount++; }
  }, { setInterval: () => 1, clearInterval: () => {} });

  const ctx = { applicationInfo: { name: 'com.example.clashh' } };
  const pA = keeper.start(ctx, true);
  await flushMicrotasks();
  await keeper.stop(ctx);
  const pB = keeper.start(ctx, true);
  await flushMicrotasks();
  startB.resolve({ notificationId: 20 });
  await pB;
  startA.resolve({ notificationId: 10 });
  await pA;

  assert.equal(keeper.isActive(), true);
  assert.equal(stopAllCount, 1);

  // Now test idle rollback without B: no-ID stopBackgroundRunning MUST run.
  const idleA = deferred();
  let idleStops = 0;
  const idleKeeper = loadBackgroundKeeper({
    on: () => {},
    off: () => {},
    startBackgroundRunning: async () => idleA.promise,
    stopBackgroundRunning: async () => { idleStops++; }
  }, { setInterval: () => 1, clearInterval: () => {} });
  const pIdleA = idleKeeper.start(ctx, true);
  await flushMicrotasks();
  await idleKeeper.stop(ctx);
  idleA.resolve({ notificationId: 30 });
  await pIdleA;
  assert.equal(idleStops, 2);
});

// --- Finding 4: MonthlyTrafficRecorder suspend on disconnect vs dispose on destroy ---
function loadMonthlyRecorder(fileIo, timers) {
  const src = readEts('service/MonthlyTrafficRecorder.ets');
  const body = stripImportsAndExports(src);
  return new Function(
    'fileIo', 'setTimeout', 'clearTimeout',
    body + '\nreturn { MonthlyTrafficRecorder, localTrafficMonth };'
  )(fileIo, timers.setTimeout, timers.clearTimeout);
}

test('MonthlyTrafficRecorder survives ordinary disconnect suspend and records on reconnect', async () => {
  const now = Date.now();
  let readCount = 0;
  let failRead = true;
  const pendingTimers = new Map();
  let timerSeq = 1;
  let written = '';
  const timers = {
    setTimeout: (fn, ms) => {
      const id = timerSeq++;
      pendingTimers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => { pendingTimers.delete(id); }
  };
  const { MonthlyTrafficRecorder, localTrafficMonth } = loadMonthlyRecorder({
    OpenMode: { WRITE_ONLY: 1, CREATE: 2, TRUNC: 4 },
    async access() { return true; },
    async readText() {
      readCount++;
      if (failRead) throw new Error('transient EIO');
      return JSON.stringify({ version: 2, month: localTrafficMonth(now), rows: [], gaps: [] });
    },
    async open() { return { fd: 3 }; },
    async write(_fd, data) { written = data; },
    async fsync() {},
    async close() {},
    async rename() {},
    async unlink() {}
  }, timers);

  const recorder = new MonthlyTrafficRecorder({ filesDir: '/tmp/fixture' });
  await recorder.load();
  assert.equal(readCount, 1);
  assert.equal(pendingTimers.size, 1, 'retry timer should be scheduled after transient read error');

  // Ordinary disconnect: suspend cancels retry timer without permanently disposing recorder.
  recorder.suspend();
  assert.equal(pendingTimers.size, 0, 'suspend must clear pending load retry timer');

  // Disk recovers; reconnect calls load(), begin(), observe().
  failRead = false;
  await recorder.load();
  assert.equal(readCount, 2);
  recorder.begin('p1', { up: 0, down: 0 }, now);
  recorder.observe('p1', { up: 100, down: 200 }, now + 1000);
  const snap = recorder.currentSnapshot(now + 1000);
  assert.deepEqual(snap.rows, [{ profileId: 'p1', upload: 100, download: 200 }]);

  // Flush persists bytes.
  await recorder.flush();
  assert.equal(JSON.parse(written).rows[0].upload, 100);
  assert.equal(JSON.parse(written).rows[0].download, 200);

  // Final destroy: dispose prevents any further load().
  recorder.dispose();
  await recorder.load();
  assert.equal(readCount, 2);
});

test('MonthlyTrafficRecorder retries failed write when active and pauses retry timers while suspended', async () => {
  const now = Date.now();
  let failWrite = true;
  let written = '';
  const pendingTimers = new Map();
  let timerSeq = 1;
  const timers = {
    setTimeout: (fn, ms) => {
      const id = timerSeq++;
      pendingTimers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => { pendingTimers.delete(id); }
  };
  const { MonthlyTrafficRecorder } = loadMonthlyRecorder({
    OpenMode: { WRITE_ONLY: 1, CREATE: 2, TRUNC: 4 },
    async access() { return false; },
    async readText() { throw new Error('unused'); },
    async open() { return { fd: 3 }; },
    async write(_fd, data) {
      if (failWrite) throw new Error('ENOSPC transient');
      written = data;
    },
    async fsync() {},
    async close() {},
    async rename() {},
    async unlink() {}
  }, timers);

  const recorder = new MonthlyTrafficRecorder({ filesDir: '/tmp/fixture' });
  await recorder.load();
  recorder.begin('p1', { up: 0, down: 0 }, now);
  recorder.observe('p1', { up: 50, down: 60 }, now + 1000);

  // Trigger initial write timer -> fails -> schedules retry timer.
  const firstEntry = [...pendingTimers.entries()][0];
  pendingTimers.delete(firstEntry[0]);
  firstEntry[1].fn();
  await flushMicrotasks();
  assert.equal(pendingTimers.size, 1, 'failed write must schedule a retry');

  // Retry succeeds once disk recovers.
  failWrite = false;
  const retryEntry = [...pendingTimers.entries()][0];
  pendingTimers.delete(retryEntry[0]);
  retryEntry[1].fn();
  await flushMicrotasks();
  assert.equal(JSON.parse(written).rows[0].upload, 50);
  assert.equal(pendingTimers.size, 0, 'no more timers once write succeeds');

  // Failure after suspend must NOT re-arm retry timers while stopped.
  failWrite = true;
  recorder.observe('p1', { up: 80, down: 90 }, now + 2000);
  const nextEntry = [...pendingTimers.entries()][0];
  pendingTimers.delete(nextEntry[0]);
  nextEntry[1].fn();
  recorder.suspend();
  await flushMicrotasks();
  assert.equal(pendingTimers.size, 0, 'suspended recorder must not re-arm retry timers');
});

test('MonthlyTrafficRecorder in-flight load failure after suspend does not arm retry timer', async () => {
  const readDeferred = deferred();
  const pendingTimers = new Map();
  let timerSeq = 1;
  const { MonthlyTrafficRecorder } = loadMonthlyRecorder({
    OpenMode: { WRITE_ONLY: 1, CREATE: 2, TRUNC: 4 },
    async access() { return true; },
    readText() { return readDeferred.promise; },
    async open() { return { fd: 3 }; },
    async write() {},
    async fsync() {},
    async close() {},
    async rename() {},
    async unlink() {}
  }, {
    setTimeout: (fn, ms) => { const id = timerSeq++; pendingTimers.set(id, { fn, ms }); return id; },
    clearTimeout: (id) => { pendingTimers.delete(id); }
  });

  const recorder = new MonthlyTrafficRecorder({ filesDir: '/tmp/fixture' });
  const loadPromise = recorder.load();
  await flushMicrotasks();
  recorder.suspend();
  readDeferred.reject(new Error('transient'));
  await loadPromise;
  assert.equal(pendingTimers.size, 0);
});

test('MonthlyTrafficRecorder concurrent load awaits in-flight read and dispose blocks timer resurrection', async () => {
  const now = Date.now();
  const readDeferred = deferred();
  const pendingTimers = new Map();
  let timerSeq = 1;
  const { MonthlyTrafficRecorder, localTrafficMonth } = loadMonthlyRecorder({
    OpenMode: { WRITE_ONLY: 1, CREATE: 2, TRUNC: 4 },
    async access() { return true; },
    readText() { return readDeferred.promise; },
    async open() { return { fd: 3 }; },
    async write() {},
    async fsync() {},
    async close() {},
    async rename() {},
    async unlink() {}
  }, {
    setTimeout: (fn, ms) => { const id = timerSeq++; pendingTimers.set(id, { fn, ms }); return id; },
    clearTimeout: (id) => { pendingTimers.delete(id); }
  });

  const recorder = new MonthlyTrafficRecorder({ filesDir: '/tmp/fixture' });
  const firstLoad = recorder.load();
  await flushMicrotasks();
  recorder.suspend();

  let secondResolved = false;
  const secondLoad = recorder.load().then(() => { secondResolved = true; });
  await flushMicrotasks();
  assert.equal(secondResolved, false, 'reconnect load() must await in-flight readSaved()');

  readDeferred.resolve(JSON.stringify({ version: 2, month: localTrafficMonth(now), rows: [], gaps: [] }));
  await Promise.all([firstLoad, secondLoad]);
  assert.equal(secondResolved, true);

  // After dispose(), begin/observe across month rollover must never arm writeTimer.
  recorder.dispose();
  recorder.begin('p1', { up: 0, down: 0 }, now + 40 * 24 * 3600 * 1000);
  recorder.observe('p1', { up: 100, down: 200 }, now + 40 * 24 * 3600 * 1000 + 1000);
  assert.equal(pendingTimers.size, 0, 'disposed recorder must never schedule timers');
});

// --- Merge verification: ProxyViewModel.selectProxy & setMode offline wake + UID guard + GLOBAL preselection ---
test('ProxyViewModel wakes offline core for GLOBAL preselection and mode switch, and blocks stale profile writes', async () => {
  const planSrc = stripImportsAndExports(readEts('viewmodel/MainProxyPlan.ets'));
  const leaseSrc = stripImportsAndExports(readEts('service/ProfileOperationLease.ets'));
  const vmSrc = stripImportsAndExports(readEts('viewmodel/ProxyViewModel.ets'));
  const waiting = deferred();
  const saved = [], requested = [], persistedModes = [];
  let wakeCalls = 0, current = 'profile-1', version = 'pv1', mode = 'rule', revision = 1;
  let token = 'token1', selected = 'DIRECT';
  let shouldWait = false;
  let switchEpoch = 0;
  const identity = () => ({profileId:current,configVersion:version,runtimeToken:token,configRevision:revision});
  const proxies = () => ({GLOBAL:{name:'GLOBAL',type:'Selector',now:selected,all:['DIRECT','ExitA']},
    DIRECT:{name:'DIRECT',type:'Direct'},ExitA:{name:'ExitA',type:'Socks5'}});
  const liveClient = {getState:()=> 'connected', async request(method, params) {
    requested.push([method,params]);
    if (method === 'QueryTunnelState') return JSON.stringify(identity());
    if (method === 'QueryProxyGroup') return JSON.stringify({...identity(),mode,proxies:proxies()});
    if (method === 'ChangeProxy') {
      assert.deepEqual(JSON.parse(params[2]),identity());
      selected=params[1]; return '{"status":"ok"}';
    }
    if (method === 'SetOptionState') {
      assert.deepEqual(JSON.parse(params[2]),identity());
      mode=JSON.parse(params[0]).mode; revision++; token='token'+revision; return '{"status":"ok"}';
    }
    throw Error(method);
  }};
  const offlineClient={getState:()=> 'disconnected', request(){throw Error('must wake core first');}};
  class Repo {
    async list(){return {current,profiles:[{uid:current,proxySelected:{GLOBAL:selected==='DIRECT'?'':selected}}]};}
    async profileContentVersion(uid){return uid===current?version:'';}
    selectionSwitchEpoch(){return switchEpoch;}
    async setProxySelection(uid,group,name,expected,guard){
      assert.deepEqual(expected,identity());assert.equal(await guard(expected),true);saved.push([uid,group,name]);
    }
  }
  const {ProxyViewModel} = new Function('I18n','ClashClient','RpcMethod','isProxyGroup','ensureCoreProfile','saveRuntimeMode',
    'notifyProxyModeChanged','ProfileRepository',leaseSrc+'\n'+planSrc+'\n'+vmSrc+'\nreturn {ProxyViewModel};')(
    {t:k=>k},{getInstance:()=>offlineClient},
    {ChangeProxy:'ChangeProxy',QueryProxyGroup:'QueryProxyGroup',SetOptionState:'SetOptionState',QueryTunnelState:'QueryTunnelState'},
    t=>t==='Selector',async (_ctx,uid,_force,_reload,_lease,expected,onLoaded)=>{
      if(shouldWait){wakeCalls++;await waiting.promise;}
      else if(typeof onLoaded==='function'){wakeCalls++;revision++;token='token'+revision;onLoaded();}
      assert.equal(expected,version); assert.equal(uid,'profile-1');
      return liveClient;
    },async (_ctx,m)=>{persistedModes.push(m);},()=>{},Repo);
  const vm=new ProxyViewModel();
  await vm.refresh({});
  vm.client=offlineClient;
  assert.equal(await vm.selectProxy('GLOBAL','ExitA'),true);
  assert.equal(wakeCalls,1);
  assert.deepEqual(saved,[['profile-1','GLOBAL','ExitA']]);
  assert.equal(vm.savedGlobal,'ExitA');
  vm.client=offlineClient;
  assert.equal(await vm.setMode('global'),true);
  assert.equal(wakeCalls,2);
  assert.equal(vm.mode,'global');
  assert.equal(vm.groups.find(g=>g.name==='GLOBAL')?.now,'ExitA');
  assert.deepEqual(persistedModes,['global']);
  const count=requested.filter(([method])=>method==='ChangeProxy').length;
  shouldWait=true;
  vm.client=offlineClient;
  const stale=vm.selectProxy('GLOBAL','ExitA');
  await flushMicrotasks();
  vm.profileUid='profile-2';vm.savedGlobal='NewExit';switchEpoch++;
  waiting.resolve();
  assert.equal(await stale,false);
  assert.equal(requested.filter(([method])=>method==='ChangeProxy').length,count);
  assert.equal(saved.length,1);
  assert.equal(vm.savedGlobal,'NewExit');
});
