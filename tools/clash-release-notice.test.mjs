import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

const root = new URL('../entry/src/main/ets/', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');
const plain = text => stripTypeScriptTypes(
  text.replace(/^import[\s\S]*?from\s+'[^']+';\s*$/gm, '').replace(/\bexport /g, '')
);
const DAY_MS = 24 * 60 * 60 * 1000;

function flushMicrotasks(turns = 12) {
  let p = Promise.resolve();
  for (let i = 0; i < turns; i += 1) p = p.then(() => undefined);
  return p;
}

function createStorageEnv(options = {}) {
  const persisted = new Map(Object.entries(options.persisted || {}));
  const app = new Map(Object.entries(options.app || {}));
  const persistedKeys = new Set();
  const writes = [];
  const persistCalls = [];
  const uiReady = options.uiReady || { value: true };
  const strictPersist = options.strictPersist === true;

  const AppStorage = {
    get(key) { return app.get(key); },
    setOrCreate(key, value) {
      app.set(key, value);
      if (persistedKeys.has(key)) {
        persisted.set(key, value);
        writes.push({ key, value, source: 'setOrCreate' });
      }
      return value;
    }
  };

  const PersistentStorage = {
    persistProp(key, defaultValue) {
      persistCalls.push({ key, defaultValue, uiReady: uiReady.value });
      if (strictPersist && !uiReady.value) throw new Error('PersistentStorage unavailable before UI');
      persistedKeys.add(key);
      let value;
      if (app.has(key)) {
        // SDK d.ts behavior: an existing AppStorage value overwrites the persisted file.
        value = app.get(key);
        persisted.set(key, value);
        writes.push({ key, value, source: 'existingAppStorage' });
      } else if (persisted.has(key)) {
        value = persisted.get(key);
      } else {
        value = defaultValue;
        persisted.set(key, value);
        writes.push({ key, value, source: 'default' });
      }
      app.set(key, value);
      return value;
    }
  };

  return {
    app, persisted, writes, persistCalls, uiReady, strictPersist,
    AppStorage, PersistentStorage,
    seedMirror(key, value) { app.set(key, value); },
    snapshot() { return Object.fromEntries(persisted); }
  };
}

function createReleaseRuntime(options = {}) {
  const clock = options.clock || { now: 1_000_000 };
  const storage = createStorageEnv(options);
  const requests = [];
  let destroyed = 0;
  let respond = options.respond || (async () => ({ responseCode: 500, result: '' }));
  let installedVersion = options.installed || '0.4.1';
  const http = {
    RequestMethod: { GET: 'GET' },
    HttpDataType: { STRING: 'string' },
    createHttp() {
      return {
        async request(url, config) {
          requests.push({ url, config });
          return await respond(url, config);
        },
        destroy() { destroyed += 1; }
      };
    }
  };
  const bundleManager = {
    BundleFlag: { GET_BUNDLE_INFO_DEFAULT: 0 },
    getBundleInfoForSelfSync(flag) {
      if (options.bundleFail) throw new Error('bundle unavailable');
      return { versionName: installedVersion };
    }
  };
  const FakeDate = { now: () => clock.now };
  const code = plain(read('service/AppReleaseCheck.ets'));
  const factory = new Function(
    'http', 'bundleManager', 'PersistentStorage', 'AppStorage', 'Date',
    code + ';return { newerReleaseTag, initReleaseCheck, checkAppRelease, setReleaseAutoCheck, ignoreReleaseTag, releaseCheckUiUnavailable };'
  );
  const service = factory(http, bundleManager, storage.PersistentStorage, storage.AppStorage, FakeDate);
  return {
    clock, storage, requests, service,
    get destroyed() { return destroyed; },
    set respond(fn) { respond = fn; },
    set installedVersion(value) { installedVersion = value; },
    release(tag, extra = {}) {
      return { responseCode: 200, result: JSON.stringify({ tag_name: tag, draft: false, prerelease: false, ...extra }) };
    },
    state() { return JSON.parse(storage.persisted.get('ClashH.releaseState')); }
  };
}

function persistedState(overrides = {}) {
  return JSON.stringify({
    autoCheck: true,
    lastCheckAt: 0,
    ignoredTag: '',
    newTag: '',
    status: '',
    ...overrides
  });
}

test('P2-4 persists confirmed release and restores it within throttle after restart without AppStorage defaults overwriting storage', async () => {
  const clock = { now: 2_000_000 };
  const first = createReleaseRuntime({ clock });
  // HomePage / DesktopShell decorators may materialize AppStorage mirror keys before initialization.
  first.storage.seedMirror('ClashH.releaseAutoCheck', false);
  first.storage.seedMirror('ClashH.lastReleaseCheckAt', 0);
  first.storage.seedMirror('ClashH.ignoredReleaseTag', '');
  first.storage.seedMirror('ClashH.newReleaseTag', '');
  first.storage.seedMirror('ClashH.releaseCheckStatus', '');
  first.service.initReleaseCheck();
  assert.equal(first.storage.persistCalls.length, 1);
  assert.equal(first.storage.persistCalls[0].key, 'ClashH.releaseState');
  first.service.setReleaseAutoCheck(true);
  first.respond = async () => first.release('v0.4.2');
  await first.service.checkAppRelease(false);
  assert.equal(first.requests.length, 1);
  assert.equal(first.storage.app.get('ClashH.newReleaseTag'), 'v0.4.2');
  assert.equal(first.storage.app.get('ClashH.releaseCheckStatus'), 'new');
  const saved = first.storage.snapshot();
  const savedState = JSON.parse(saved['ClashH.releaseState']);
  assert.equal(savedState.autoCheck, true);
  assert.equal(savedState.newTag, 'v0.4.2');
  assert.equal(savedState.status, 'new');
  assert.equal(savedState.lastCheckAt, clock.now);

  // Restart inside the 24h throttle window with fresh UI storage holding old decorator defaults.
  clock.now += 60_000;
  const second = createReleaseRuntime({ clock, persisted: saved });
  for (const [key, value] of [
    ['ClashH.releaseAutoCheck', false],
    ['ClashH.lastReleaseCheckAt', 0],
    ['ClashH.ignoredReleaseTag', ''],
    ['ClashH.newReleaseTag', ''],
    ['ClashH.releaseCheckStatus', '']
  ]) second.storage.seedMirror(key, value);
  second.respond = async () => second.release('v0.4.3');
  second.service.initReleaseCheck();
  assert.equal(second.storage.app.get('ClashH.releaseAutoCheck'), true);
  assert.equal(second.storage.app.get('ClashH.newReleaseTag'), 'v0.4.2');
  assert.equal(second.storage.app.get('ClashH.releaseCheckStatus'), 'new');
  assert.equal(second.storage.app.get('ClashH.lastReleaseCheckAt'), clock.now - 60_000);
  assert.equal(second.storage.snapshot()['ClashH.releaseState'], saved['ClashH.releaseState']);
  await second.service.checkAppRelease(false);
  assert.equal(second.requests.length, 0, 'automatic check stays throttled after restart');

  // Manual check bypasses the throttle and updates the persisted result.
  await second.service.checkAppRelease(true);
  assert.equal(second.requests.length, 1);
  assert.equal(second.storage.app.get('ClashH.newReleaseTag'), 'v0.4.3');
  assert.equal(second.state().newTag, 'v0.4.3');
  assert.equal(second.state().lastCheckAt, clock.now);
});

test('P2-4 failures preserve the previous valid prompt and last success timestamp, and allow immediate automatic retry', async () => {
  const clock = { now: 200_000_000 };
  const oldLast = clock.now - DAY_MS - 1000;
  const runtime = createReleaseRuntime({
    clock,
    persisted: { 'ClashH.releaseState': persistedState({ lastCheckAt: oldLast, newTag: 'v0.4.2', status: 'new' }) }
  });
  runtime.service.initReleaseCheck();
  assert.equal(runtime.storage.app.get('ClashH.newReleaseTag'), 'v0.4.2');

  runtime.respond = async () => { throw new Error('offline'); };
  await runtime.service.checkAppRelease(false);
  assert.equal(runtime.requests.length, 1);
  assert.equal(runtime.storage.app.get('ClashH.releaseCheckStatus'), 'failed');
  assert.equal(runtime.storage.app.get('ClashH.newReleaseTag'), 'v0.4.2');
  assert.equal(runtime.storage.app.get('ClashH.lastReleaseCheckAt'), oldLast);
  assert.equal(runtime.state().newTag, 'v0.4.2');
  assert.equal(runtime.state().lastCheckAt, oldLast);

  runtime.respond = async () => ({ responseCode: 200, result: 'not-json' });
  await runtime.service.checkAppRelease(false);
  assert.equal(runtime.requests.length, 2, 'parse failure must not start the throttle window');
  assert.equal(runtime.storage.app.get('ClashH.releaseCheckStatus'), 'failed');
  assert.equal(runtime.storage.app.get('ClashH.newReleaseTag'), 'v0.4.2');
  assert.equal(runtime.state().lastCheckAt, oldLast);

  runtime.respond = async () => ({ responseCode: 503, result: 'unavailable' });
  await runtime.service.checkAppRelease(false);
  assert.equal(runtime.requests.length, 3, 'HTTP failure retries immediately');
  assert.equal(runtime.storage.app.get('ClashH.releaseCheckStatus'), 'failed');
  assert.equal(runtime.storage.app.get('ClashH.newReleaseTag'), 'v0.4.2');
  assert.equal(runtime.state().lastCheckAt, oldLast);

  runtime.respond = async () => runtime.release('v0.4.3');
  await runtime.service.checkAppRelease(false);
  assert.equal(runtime.requests.length, 4);
  assert.equal(runtime.storage.app.get('ClashH.newReleaseTag'), 'v0.4.3');
  assert.equal(runtime.storage.app.get('ClashH.releaseCheckStatus'), 'new');
  assert.equal(runtime.state().lastCheckAt, clock.now);

  await runtime.service.checkAppRelease(false);
  assert.equal(runtime.requests.length, 4, 'successful check starts the 24h throttle window');
  await runtime.service.checkAppRelease(true);
  assert.equal(runtime.requests.length, 5, 'manual check bypasses throttle');
});

test('P2-4 clears stale prompts after app upgrade or invalid/ignored state while new versions still show after ignoring', async () => {
  const clock = { now: 8_000_000 };

  // Installed version has caught up with the saved release.
  let runtime = createReleaseRuntime({
    clock, installed: '0.4.2',
    persisted: { 'ClashH.releaseState': persistedState({ lastCheckAt: clock.now, newTag: 'v0.4.2', status: 'new' }) }
  });
  runtime.service.initReleaseCheck();
  assert.equal(runtime.storage.app.get('ClashH.newReleaseTag'), '');
  assert.equal(runtime.storage.app.get('ClashH.releaseCheckStatus'), 'current');
  assert.equal(runtime.state().newTag, '');
  assert.equal(runtime.state().status, 'current');

  // Stored release tag is malformed or no longer a stable release.
  runtime = createReleaseRuntime({
    clock, installed: '0.4.1',
    persisted: { 'ClashH.releaseState': persistedState({ newTag: 'v0.4.2-beta', status: 'new' }) }
  });
  runtime.service.initReleaseCheck();
  assert.equal(runtime.storage.app.get('ClashH.newReleaseTag'), '');
  assert.equal(runtime.storage.app.get('ClashH.releaseCheckStatus'), '');
  assert.equal(runtime.state().newTag, '');

  // Persisted state says the currently announced tag was already ignored.
  runtime = createReleaseRuntime({
    clock, installed: '0.4.1',
    persisted: { 'ClashH.releaseState': persistedState({ ignoredTag: 'v0.4.2', newTag: 'v0.4.2', status: 'new' }) }
  });
  runtime.service.initReleaseCheck();
  assert.equal(runtime.storage.app.get('ClashH.newReleaseTag'), '');
  assert.equal(runtime.storage.app.get('ClashH.ignoredReleaseTag'), 'v0.4.2');
  assert.equal(runtime.state().newTag, '');
  assert.equal(runtime.state().status, '');

  // Runtime ignore clears the prompt and persists the ignored tag.
  runtime = createReleaseRuntime({
    clock, installed: '0.4.1',
    persisted: { 'ClashH.releaseState': persistedState({ lastCheckAt: 0, newTag: 'v0.4.2', status: 'new' }) }
  });
  runtime.service.initReleaseCheck();
  assert.equal(runtime.storage.app.get('ClashH.newReleaseTag'), 'v0.4.2');
  runtime.service.ignoreReleaseTag('v0.4.2');
  assert.equal(runtime.storage.app.get('ClashH.ignoredReleaseTag'), 'v0.4.2');
  assert.equal(runtime.storage.app.get('ClashH.newReleaseTag'), '');
  assert.equal(runtime.storage.app.get('ClashH.releaseCheckStatus'), '');
  assert.equal(runtime.state().ignoredTag, 'v0.4.2');
  assert.equal(runtime.state().newTag, '');

  runtime.respond = async () => runtime.release('v0.4.2');
  await runtime.service.checkAppRelease(false);
  assert.equal(runtime.requests.length, 1);
  assert.equal(runtime.storage.app.get('ClashH.newReleaseTag'), '');
  assert.notEqual(runtime.storage.app.get('ClashH.releaseCheckStatus'), 'new');

  clock.now += DAY_MS + 1;
  runtime.respond = async () => runtime.release('v0.4.3');
  await runtime.service.checkAppRelease(false);
  assert.equal(runtime.requests.length, 2);
  assert.equal(runtime.storage.app.get('ClashH.newReleaseTag'), 'v0.4.3');
  assert.equal(runtime.storage.app.get('ClashH.releaseCheckStatus'), 'new');
  assert.equal(runtime.state().ignoredTag, 'v0.4.2');
  assert.equal(runtime.state().newTag, 'v0.4.3');

  // A successful check reporting no newer release clears any stale old prompt.
  runtime = createReleaseRuntime({
    clock,
    persisted: { 'ClashH.releaseState': persistedState({ lastCheckAt: clock.now - DAY_MS - 1, newTag: 'v0.4.2', status: 'new' }) }
  });
  runtime.service.initReleaseCheck();
  runtime.respond = async () => runtime.release('v0.4.1');
  await runtime.service.checkAppRelease(false);
  assert.equal(runtime.storage.app.get('ClashH.newReleaseTag'), '');
  assert.equal(runtime.storage.app.get('ClashH.releaseCheckStatus'), 'current');
  assert.equal(runtime.state().newTag, '');
});

test('P2-4 honors auto-check switch, manual checks, in-flight dedupe and safe skip before UI persistence is ready', async () => {
  const clock = { now: 6_000_000 };
  const runtime = createReleaseRuntime({ clock, strictPersist: true, uiReady: { value: false } });
  await runtime.service.checkAppRelease(false);
  assert.equal(runtime.requests.length, 0, 'not-ready storage safely skips automatic checks');
  assert.equal(runtime.storage.persistCalls.length, 1);
  assert.equal(runtime.storage.persistCalls[0].uiReady, false);

  runtime.storage.uiReady.value = true;
  runtime.service.initReleaseCheck();
  assert.equal(runtime.storage.app.get('ClashH.releaseAutoCheck'), false);
  runtime.respond = async () => runtime.release('v0.4.2');
  await runtime.service.checkAppRelease(false);
  assert.equal(runtime.requests.length, 0, 'auto check stays off until enabled');

  runtime.service.setReleaseAutoCheck(true);
  let resolveResponse;
  runtime.respond = () => new Promise(resolve => { resolveResponse = resolve; });
  const first = runtime.service.checkAppRelease(false);
  const duplicate = runtime.service.checkAppRelease(true);
  assert.equal(runtime.requests.length, 1);
  assert.equal(runtime.storage.app.get('ClashH.releaseCheckStatus'), 'checking');
  runtime.service.setReleaseAutoCheck(false);
  resolveResponse(runtime.release('v0.4.2'));
  await Promise.all([first, duplicate]);
  assert.equal(runtime.destroyed, 1);
  assert.equal(runtime.storage.app.get('ClashH.newReleaseTag'), 'v0.4.2');
  assert.equal(runtime.storage.app.get('ClashH.releaseCheckStatus'), 'new');
  assert.equal(runtime.storage.app.get('ClashH.releaseAutoCheck'), false);
  assert.equal(runtime.state().autoCheck, false, 'toggling off while checking persists after completion');

  const requestCount = runtime.requests.length;
  await runtime.service.checkAppRelease(false);
  assert.equal(runtime.requests.length, requestCount, 'auto off blocks automatic checks');
  runtime.respond = async () => runtime.release('v0.4.2');
  await runtime.service.checkAppRelease(true);
  assert.equal(runtime.requests.length, requestCount + 1, 'manual check works while auto is off');
});

// DesktopKit and AppReleaseNotice pure helpers execute the real production code.
const kit = new Function(
  plain(read('desktop/DesktopKit.ets')) + ';return { palette, L, normalizePrefs, DEFAULT_DESKTOP_PREFS, FONT_CHOICES };'
)();
const noticeSource = read('components/AppReleaseNotice.ets');
const noticeHelpers = new Function(
  'L', plain(noticeSource.slice(0, noticeSource.indexOf('@Component'))) +
  ';return { releaseNoticeVisible, releaseNoticeFontSize, releaseNoticeCopy, releaseNoticeAvailable };'
)(kit.L);

const zhResources = JSON.parse(readFileSync(new URL('../resources/zh_CN/element/string.json', root), 'utf8')).string;
const enResources = JSON.parse(readFileSync(new URL('../resources/en_US/element/string.json', root), 'utf8')).string;
const resourceValue = (list, name) => list.find(item => item.name === name)?.value;

function luminance(hex) {
  const linear = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}
function contrast(a, b) {
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

test('P3-1 notice copy matches existing Chinese/English resources and desktop follows custom language, palette and font scale', () => {
  const keys = {
    auto: 'release_auto', autoHint: 'release_auto_hint', checkNow: 'release_check_now',
    checking: 'release_checking', current: 'release_current', failed: 'release_failed',
    view: 'release_view', ignore: 'release_ignore', linkFailed: 'experience_link_failed'
  };
  for (const [key, resource] of Object.entries(keys)) {
    assert.equal(noticeHelpers.releaseNoticeCopy('zh', key), resourceValue(zhResources, resource), key + ' zh');
    assert.equal(noticeHelpers.releaseNoticeCopy('en', key), resourceValue(enResources, resource), key + ' en');
  }
  assert.equal(noticeHelpers.releaseNoticeAvailable('zh', 'v0.4.2'),
    resourceValue(zhResources, 'release_available').replace('%s', 'v0.4.2'));
  assert.equal(noticeHelpers.releaseNoticeAvailable('en', 'v0.4.2'),
    resourceValue(enResources, 'release_available').replace('%s', 'v0.4.2'));
  assert.equal(noticeHelpers.releaseNoticeAvailable('zh', 'v0.4.2'), '新版本 v0.4.2 可用');
  assert.equal(noticeHelpers.releaseNoticeAvailable('en', 'v0.4.2'), 'New version v0.4.2 available');

  assert.equal(noticeHelpers.releaseNoticeVisible('', '', false), false);
  assert.equal(noticeHelpers.releaseNoticeVisible('v0.4.2', '', false), true);
  assert.equal(noticeHelpers.releaseNoticeVisible('v0.4.2', 'v0.4.2', false), false);
  assert.equal(noticeHelpers.releaseNoticeVisible('v0.4.3', 'v0.4.2', false), true);
  assert.equal(noticeHelpers.releaseNoticeVisible('v0.4.2', 'v0.4.2', true), true);

  for (const scale of [0.9, 1.0, 1.1, 1.25]) {
    assert.equal(noticeHelpers.releaseNoticeFontSize(15, scale), Math.round(15 * scale));
    assert.equal(noticeHelpers.releaseNoticeFontSize(13, scale), Math.round(13 * scale));
  }
  assert.equal(noticeHelpers.releaseNoticeFontSize(15, 0), 15);
  assert.equal(noticeHelpers.releaseNoticeFontSize(15, Number.NaN), 15);
  assert.equal(noticeHelpers.releaseNoticeFontSize(15, 1.25), 19);

  for (const dark of [false, true]) {
    const p = kit.palette(dark);
    assert.ok(contrast(p.text, p.accentSoft) >= 7, 'notice primary copy');
    assert.ok(contrast(p.secondary, p.accentSoft) >= 4.5, 'notice secondary copy');
    assert.ok(contrast(p.accentStrong, p.accentSoft) >= 4.5, 'notice available copy');
    assert.ok(contrast(p.accent, p.accentSoft) >= 4.5, 'notice action copy');
    assert.ok(contrast(p.warning, p.accentSoft) >= 4.5, 'notice failure copy');
  }
  const desktopStart = noticeSource.indexOf('@Builder private desktopNotice()');
  const mobileStart = noticeSource.indexOf('@Builder private mobileNotice()');
  assert.ok(desktopStart > 0 && mobileStart > desktopStart);
  const desktopBuilder = noticeSource.slice(desktopStart, mobileStart);
  const mobileBuilder = noticeSource.slice(mobileStart);
  assert.doesNotMatch(desktopBuilder, /\$r\('app\.string/);
  assert.doesNotMatch(desktopBuilder, /\$r\('sys\.color/);
  assert.match(desktopBuilder, /desktopPalette\(\)/);
  assert.match(desktopBuilder, /releaseNoticeCopy\(this\.lang/);
  assert.match(desktopBuilder, /releaseNoticeAvailable\(this\.lang/);
  assert.match(desktopBuilder, /desktopFont\(/);
  assert.match(desktopBuilder, /setReleaseAutoCheck\(value\)/);
  assert.match(desktopBuilder, /ignoreReleaseTag\(this\.newTag\)/);
  assert.match(mobileBuilder, /\$r\('app\.string\.release_auto'\)/);
  assert.match(mobileBuilder, /\$r\('sys\.color\.comp_background_primary'\)/);
  assert.match(mobileBuilder, /\$r\('app\.string\.release_available'/);
  assert.match(mobileBuilder, /ignoreReleaseTag\(this\.newTag\)/);
  assert.match(noticeSource, /@Prop desktop: boolean = false;/);
  assert.match(noticeSource, /@Prop lang: string = 'zh';/);
  assert.match(noticeSource, /@Prop dark: boolean = false;/);
  assert.match(noticeSource, /@Prop fontScale: number = 1\.0;/);
  assert.match(noticeSource, /@StorageProp\('ClashH\.newReleaseTag'\)/);
  assert.doesNotMatch(noticeSource, /@StorageLink/);
});

test('P3-2 desktop shell banner takes natural height, page area takes remaining weight, and desktop entries pass prefs', () => {
  const shell = read('pages/DesktopShell.ets');
  const buildStart = shell.indexOf('  build() {');
  assert.ok(buildStart > 0);
  const shellBuild = shell.slice(buildStart);
  assert.match(shellBuild, /if \(this\.updateTag\.length > 0 && this\.updateTag !== this\.ignoredUpdateTag\) \{\s*AppReleaseNotice\(\{\s*desktop: true,\s*lang: this\.lang\(\),\s*dark: this\.darkMode\(\),\s*fontScale: this\.prefs\.fontSize\s*\}\)\s*\}/);
  const noticeIndex = shellBuild.indexOf('AppReleaseNotice({');
  const contentWeightIndex = shellBuild.indexOf('.layoutWeight(1).constraintSize({ minHeight: 0 })');
  assert.ok(noticeIndex > 0 && contentWeightIndex > noticeIndex, 'banner precedes weighted content column');
  assert.match(shellBuild, /\}\.width\('100%'\)\.layoutWeight\(1\)\.constraintSize\(\{ minHeight: 0 \}\)\s*\}\.width\('100%'\)\.constraintSize\(\{ maxWidth: 1240 \}\)\.height\('100%'\)/);
  const bannerBlock = shellBuild.slice(0, shellBuild.indexOf('if (!this.loaded)'));
  assert.doesNotMatch(bannerBlock, /\.height\('100%'\)/, 'banner wrapper must not reserve fixed height');
  assert.match(shellBuild, /OverviewPage\(\{ lang: this\.lang\(\), dark: this\.darkMode\(\), fontScale: this\.prefs\.fontSize/);
  assert.match(shellBuild, /MonitorPage\(\{ lang: this\.lang\(\), dark: this\.darkMode\(\), fontScale: this\.prefs\.fontSize/);
  assert.match(shellBuild, /SettingsPage\(\{ lang: this\.lang\(\), dark: this\.darkMode\(\), fontScale: this\.prefs\.fontSize/);

  const settings = read('desktop/SettingsPage.ets');
  assert.match(settings, /AppReleaseNotice\(\{ controls: true, desktop: true, lang: this\.lang, dark: this\.dark, fontScale: this\.fontScale \}\)/);
  const about = read('pages/AboutPage.ets');
  assert.doesNotMatch(about, /AppReleaseNotice\(/);
  assert.match(read('pages/SettingsPage.ets'), /AppReleaseNotice\(\{ controls: true \}\)/);
  assert.doesNotMatch(about, /desktop: true/);
  const home = read('pages/HomePage.ets');
  assert.match(home, /if \(this\.updateTag\.length > 0 && this\.updateTag !== this\.ignoredUpdateTag\) \{ AppReleaseNotice\(\) \}/);

  // All desktop page roots still fill their allocated content box and use Scroll/weighted panes for reachability.
  for (const page of ['OverviewPage', 'ProxyPage', 'ConfigPage', 'TrafficPage', 'SettingsPage']) {
    const source = read('desktop/' + page + '.ets');
    const componentStart = source.indexOf('export struct ' + page);
    assert.ok(componentStart > 0, page + ' exports the page struct');
    const buildStart = source.indexOf('  build() {', componentStart);
    assert.ok(buildStart > componentStart, page + ' declares build');
    const rootBuild = source.slice(buildStart);
    assert.match(rootBuild, /Scroll\(\)/, page + ' uses a Scroll root');
    assert.match(rootBuild, /\.height\('100%'\)/, page + ' fills allocated content height');
    assert.match(rootBuild, /\.width\('100%'\)/, page + ' fills allocated content width');
  }
  const monitor = read('desktop/MonitorPage.ets');
  const monitorBuild = monitor.slice(monitor.lastIndexOf('  build() {'));
  assert.match(monitorBuild, /\.layoutWeight\(1\)/, 'MonitorPage panes share the remaining vertical space');
});

// Load the real EntryAbility class with SDK modules replaced by in-memory stubs.
function createEntryAbilityHarness(options = {}) {
  const clock = options.clock || { now: 1_000_000 };
  const runtime = createReleaseRuntime({
    clock,
    persisted: options.persisted || { 'ClashH.releaseState': persistedState() },
    strictPersist: true,
    uiReady: { value: false },
    installed: options.installed || '0.4.1'
  });
  runtime.respond = options.respond || (async () => runtime.release('v0.4.2'));
  let accepted = options.accepted === true;
  const calls = { init: 0, check: 0, unavailable: 0, resume: 0, pause: 0 };
  const handlers = new Map();
  const fakeContext = {
    filesDir: '/tmp/clashh-test-files',
    cacheDir: '/tmp/clashh-test-cache',
    resourceManager: {},
    config: { colorMode: options.dark ? 0 : 1 },
    eventHub: {
      on(name, handler) { handlers.set(name, handler); },
      off(name, handler) { if (handlers.get(name) === handler) handlers.delete(name); }
    }
  };
  const deviceInfo = {
    deviceType: options.deviceType || 'phone',
    sdkApiVersion: 23,
    apiAvailable: () => false
  };
  const stageState = { loads: [], mainWindow: null };
  const mainWindow = {
    setWindowLimits: async () => ({ minWidth: 960, minHeight: 620 }),
    maximize: async () => undefined,
    setWindowSystemBarProperties: async () => undefined,
    getWindowStatus: () => 0,
    restore: async () => undefined,
    showWindow: async () => undefined,
    getUIContext: () => ({ getHostContext: () => fakeContext, getApplicationContext: () => fakeContext })
  };
  stageState.mainWindow = mainWindow;
  const makeStage = () => ({
    getMainWindowSync() { return mainWindow; },
    loadContent(path, callback) { stageState.loads.push({ path, callback }); return Promise.resolve(); },
    removeStartingWindow() { return Promise.resolve(); }
  });
  const stubs = {
    UIAbility: class {},
    hilog: { info() {}, warn() {}, error() {} },
    setTimeout: () => 1,
    clearTimeout: () => undefined,
    deviceInfo,
    hasAcceptedPrivacy: () => accepted,
    PRIVACY_ACCEPTED_EVENT: 'privacy-accepted',
    I18n: { init() {} },
    AppStorage: runtime.storage.AppStorage,
    externalImportInbox: { offer() { return false; } },
    AppState: { init() {} },
    setCorePreviewConnector() {},
    connectDesktopLocalCore() {},
    setBackupExtraOfflineGuard() {},
    desktopCore: { init() {}, assertOfflineForRestore: async () => true, setFinalTrafficSample() {}, currentGeneration: () => 0, dispose() {} },
    desktopTrafficLedger: { start: async () => undefined, stop: async () => undefined, finalSampleBeforeDisconnect: async () => undefined },
    subscriptionAutoCheck: { resume() { calls.resume += 1; }, pause() { calls.pause += 1; } },
    backgroundKeeper: { setCancelObserver() {}, dispose() {}, start: async () => undefined },
    recoverVpnIfNeeded: async () => undefined,
    VpnSessionStore: class { async write() {} },
    VpnControlService: { isConnected: async () => false, releaseWarmCore: async () => undefined, toggle: async () => undefined },
    pushBusyToForms: async () => undefined,
    refreshAllCards: async () => undefined,
    desktopPlatformService: { setWindowRevealHandler() {}, init: async () => undefined, onMainWindowDestroyed: async () => undefined, dispose() {} },
    fileIo: { OpenMode: {}, open: async () => ({ fd: 0 }), write: async () => undefined, close: async () => undefined },
    connection: { NetBearType: { BEARER_VPN: 0 }, createNetConnection: () => ({ on() {}, register() {} }) },
    vpnExtension: { createVpnObserver: () => ({ onAuthorizationResult() {} }) },
    rpc: {},
    window: { PixelUnit: { VP: 'vp' }, WindowStatusType: { UNDEFINED: 0, MINIMIZE: 1 } },
    ConfigurationConstant: { ColorMode: { COLOR_MODE_DARK: 0, COLOR_MODE_LIGHT: 1 } },
    i18n: { System: { getSystemLanguage: () => options.systemLanguage || 'zh-CN' } },
    breakpointSystem: { start() {}, stop() {} },
    initReleaseCheck() { calls.init += 1; runtime.service.initReleaseCheck(); },
    checkAppRelease(manual = false) { calls.check += 1; return runtime.service.checkAppRelease(manual); },
    releaseCheckUiUnavailable() { calls.unavailable += 1; runtime.service.releaseCheckUiUnavailable(); }
  };
  const raw = read('entryability/EntryAbility.ets')
    .replace('export default class EntryAbility', 'class EntryAbility');
  const js = stripTypeScriptTypes(raw.replace(/^import[\s\S]*?from\s+'[^']+';\s*$/gm, ''));
  const EntryAbility = new Function('stubs', 'with (stubs) { ' + js + '; return EntryAbility; }')(stubs);
  const ability = new EntryAbility();
  ability.context = fakeContext;
  ability.startPrivacyBusiness = () => {};
  ability.startDesktopPlatform = () => {};
  return {
    ability, runtime, calls, handlers, deviceInfo, stageState, makeStage, clock,
    setAccepted(value) { accepted = value; },
    async runOnCreate() { ability.onCreate({}, { lastExitReason: 0 }); },
    async runWindowReady() {
      const stage = makeStage();
      ability.onWindowStageCreate(stage);
      const loaded = stageState.loads[stageState.loads.length - 1];
      runtime.storage.uiReady.value = true;
      loaded.callback({ code: 0 });
      await flushMicrotasks();
      return loaded;
    }
  };
}

test('P2-4 EntryAbility defers PersistentStorage until loadContent success and collapses pre-ready automatic triggers', async () => {
  const harness = createEntryAbilityHarness({
    accepted: true, deviceType: 'phone',
    persisted: { 'ClashH.releaseState': persistedState({ autoCheck: true, lastCheckAt: 0 }) }
  });
  await harness.runOnCreate();
  assert.equal(harness.calls.init, 0, 'onCreate must not initialize PersistentStorage');
  assert.equal(harness.calls.check, 0);
  // Foreground/config events before UI is ready only record a pending automatic check.
  harness.ability.onForeground();
  harness.ability.onPrivacyAccepted();
  harness.ability.onForeground();
  assert.equal(harness.calls.check, 0, 'no automatic check before UI is ready');
  assert.equal(harness.runtime.requests.length, 0);

  const loaded = await harness.runWindowReady();
  assert.equal(loaded.path, 'pages/Index');
  assert.equal(harness.runtime.storage.persistCalls.length, 1);
  assert.equal(harness.runtime.storage.persistCalls[0].uiReady, true);
  assert.equal(harness.calls.init, 1);
  assert.equal(harness.calls.check, 1, 'pending automatic check fires once after ready');
  assert.equal(harness.runtime.requests.length, 1);
  assert.equal(harness.runtime.storage.app.get('ClashH.newReleaseTag'), 'v0.4.2');

  // A later foreground calls checkAppRelease but the service throttle prevents duplicate network work.
  harness.ability.onForeground();
  await flushMicrotasks();
  assert.equal(harness.calls.check, 2);
  assert.equal(harness.runtime.requests.length, 1);

  // Destroying the window makes the UI instance unavailable; the next window re-initializes and restores state.
  harness.ability.onWindowStageDestroy();
  assert.equal(harness.calls.unavailable, 1);
  harness.ability.onForeground();
  assert.equal(harness.calls.check, 2, 'foreground after window destroy waits for the new UI');
  const secondLoad = await harness.runWindowReady();
  assert.equal(secondLoad.path, 'pages/Index');
  assert.equal(harness.calls.init, 2);
  assert.equal(harness.calls.check, 3);
  assert.equal(harness.runtime.requests.length, 1, 'restored valid result remains throttled after recreating UI');
  assert.equal(harness.runtime.storage.app.get('ClashH.newReleaseTag'), 'v0.4.2');
  harness.ability.onWindowStageDestroy();
});

test('P2-4 EntryAbility keeps privacy authorization on both phone and desktop and initializes after UI ready', async () => {
  for (const deviceType of ['phone', '2in1']) {
    const harness = createEntryAbilityHarness({
      accepted: false, deviceType,
      persisted: { 'ClashH.releaseState': persistedState({ autoCheck: true, lastCheckAt: 0 }) }
    });
    await harness.runOnCreate();
    harness.ability.onForeground();
    assert.equal(harness.calls.init, 0);
    assert.equal(harness.calls.check, 0);
    const loaded = await harness.runWindowReady();
    assert.equal(loaded.path, 'pages/PrivacyConsent', 'privacy gate precedes both phone and desktop entry pages');
    assert.equal(harness.calls.init, 1, deviceType + ' initializes release persistence once UI is ready');
    assert.equal(harness.calls.check, 0, deviceType + ' must not auto-check before privacy consent');
    assert.equal(harness.runtime.requests.length, 0);

    harness.setAccepted(true);
    harness.ability.onPrivacyAccepted();
    await flushMicrotasks();
    assert.equal(harness.calls.check, 1, deviceType + ' triggers check after privacy acceptance');
    assert.equal(harness.runtime.requests.length, 1);
    assert.equal(harness.runtime.storage.app.get('ClashH.newReleaseTag'), 'v0.4.2');
    harness.ability.onWindowStageDestroy();
  }

  // Once consent already exists, desktop launches its real shell and initializes only after its callback.
  const desktop = createEntryAbilityHarness({
    accepted: true, deviceType: '2in1',
    persisted: { 'ClashH.releaseState': persistedState({ autoCheck: true, lastCheckAt: 0 }) }
  });
  await desktop.runOnCreate();
  assert.equal(desktop.calls.init, 0);
  desktop.ability.onForeground();
  assert.equal(desktop.calls.check, 0);
  const desktopLoad = await desktop.runWindowReady();
  assert.equal(desktopLoad.path, 'pages/DesktopShell');
  assert.equal(desktop.calls.init, 1);
  assert.equal(desktop.calls.check, 1);
  assert.equal(desktop.runtime.requests.length, 1);
  desktop.ability.onWindowStageDestroy();
});
