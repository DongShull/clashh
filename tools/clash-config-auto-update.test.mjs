// UI-1 regression: a dirty subscription URL must never control the saved address,
// while a saved URL change keeps the repository reset policy (auto-check off).
// Loads the real ConfigurationPage slices, ProfileInput policy, presentation helper
// and filesystem-backed ProfileRepository; tests use deterministic barriers only.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, existsSync, openSync, writeSync, fsyncSync, closeSync, renameSync, copyFileSync, unlinkSync, statSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const read = (name) => readFileSync(new URL('../entry/src/main/ets/' + name, import.meta.url), 'utf8');
const resource = (loc) => JSON.parse(readFileSync(new URL('../entry/src/main/resources/' + loc + '/element/string.json', import.meta.url), 'utf8')).string;
const plain = (source) => stripTypeScriptTypes(source.replace(/^import[\s\S]*?;\n/gm, '').replace(/^@Concurrent\s*$/gm, '').replace(/\bexport /g, ''));
const profileType = { Remote: 'remote', Local: 'local' };

function translator(loc) {
  const map = new Map(resource(loc).map((entry) => [entry.name, entry.value]));
  return { t(key, ...args) {
    let value = map.get(key) ?? key;
    for (const arg of args) value = value.replace('%s', String(arg));
    return value;
  } };
}

const I18nZh = translator('zh_CN');
const I18nEn = translator('en_US');
const { inspectSubscriptionUrl } = new Function('I18n', plain(read('service/ProfileInput.ets')) + ';return {inspectSubscriptionUrl};')(I18nZh);
const { canAutomaticallyCheck } = new Function('ProfileType', 'inspectSubscriptionUrl',
  plain(read('service/SubscriptionPresentation.ets')) + ';return {canAutomaticallyCheck};')(profileType, inspectSubscriptionUrl);
const pageSource = read('pages/ConfigurationPage.ets');
// Same production slices as the handoff harness: the toggle business method and
// the edit/save slice (including openProfile, editingProfile and saveMetadata).
const toggleSlice = pageSource.slice(pageSource.indexOf('  async toggleAutomatic('), pageSource.indexOf('  subscriptionText('));
const editSlice = pageSource.slice(pageSource.indexOf('  openProfile(profile: Profile): void {'), pageSource.indexOf('  confirm(message:'));
assert.ok(toggleSlice.includes('async toggleAutomatic('));
assert.ok(editSlice.includes('editingProfile():'));
assert.ok(editSlice.includes('async saveProfileMetadata('));
const pageMethods = toggleSlice + '\n' + editSlice;
const leaseSource = plain(read('service/ProfileOperationLease.ets'));
const policySource = plain(read('service/SubscriptionPolicy.ets'));
const repoSource = plain(read('service/ProfileRepository.ets'));

function pageClass(I18n) {
  const code = stripTypeScriptTypes('class Page {\n' + pageMethods + '\n}');
  return new Function('I18n', 'ProfileType', 'canAutomaticallyCheck', 'inspectSubscriptionUrl', 'showClashDialog',
    code + ';\nreturn Page;')(I18n, profileType, canAutomaticallyCheck, inspectSubscriptionUrl, async () => ({ index: 1 }));
}

class TextEncoder { encodeInto(value) { return Buffer.from(value); } }

function fileIoFor() {
  const fds = new Map();
  return {
    OpenMode: { WRITE_ONLY: 1, CREATE: 2, TRUNC: 4 },
    access: (path) => existsSync(path),
    readText: (path) => readFileSync(path, 'utf8'),
    copyFile: (from, to) => copyFileSync(from, to),
    rename: (from, to) => renameSync(from, to),
    unlink: (path) => unlinkSync(path),
    stat: (path) => statSync(path),
    mkdir: (path) => mkdirSync(path, { recursive: true }),
    open: (path) => { const fd = openSync(path, 'w'); fds.set(fd, path); return { fd }; },
    write: (fd, data) => writeSync(fd, Buffer.from(data)),
    fsync: (fd) => fsyncSync(fd),
    close: (file) => { if (fds.has(file.fd)) { closeSync(file.fd); fds.delete(file.fd); } }
  };
}

function fixture(options = {}) {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'clashh-ui1-'));
  const profilesDir = join(dir, 'profiles');
  if (!options.dir) {
    mkdirSync(profilesDir);
    const profiles = options.profiles ?? [
      { uid: 'p', name: 'P', type: 'remote', url: 'https://example.invalid/old', autoUpdate: false,
        file: 'p.yaml', updated: 1, lastCheckAt: 111, lastCheckResult: 'unchanged',
        extra: { upload: 1, download: 2, total: 100, expire: 200 } }
    ];
    writeFileSyncFallback(join(profilesDir, 'index.json'), JSON.stringify({ current: profiles[0].uid, profiles }));
  }
  const fileIo = fileIoFor();
  const PathModule = { join, dirname: (p) => p.slice(0, p.lastIndexOf('/')) };
  const ProfileOperationQueue = new Function(policySource + ';return ProfileOperationQueue;')();
  const leases = new Function(leaseSource + ';return {tryAcquireProfileLease, ownsProfileLease, releaseProfileLease, acquireConnectionLease, waitForPreviewReadLease};')();
  const Repo = new Function('fileIo', 'util', 'ProfileOperationQueue', 'ProfileType', 'I18n', 'inspectSubscriptionUrl',
    'tryAcquireProfileLease', 'ownsProfileLease', 'releaseProfileLease', 'isProfileRestoreInProgress',
    repoSource + ';return ProfileRepository;')(
    fileIo, { TextEncoder }, ProfileOperationQueue, profileType, I18nZh, inspectSubscriptionUrl,
    leases.tryAcquireProfileLease, leases.ownsProfileLease, leases.releaseProfileLease, () => false);
  const repo = new Repo({ filesDir: dir });
  repo.listInternal = async () => JSON.parse(fileIo.readText(join(profilesDir, 'index.json')));
  return { dir, profilesDir, fileIo, leases, repo };
}

function writeFileSyncFallback(path, text) {
  // Node fs is already imported selectively above; dynamic import is unnecessary.
  const fd = openSync(path, 'w');
  try { writeSync(fd, text); } finally { closeSync(fd); }
}

function createUi(fx, lang = 'zh_CN') {
  const I18n = translator(lang);
  const Page = pageClass(I18n);
  const toasts = [];
  const calls = { pop: 0, push: 0, refresh: 0, external: 0 };
  const ui = Object.assign(new Page(), {
    editingUid: '', editingUrl: '', editingName: '', editingDesc: '',
    profileChangeEpoch: 0, profileDetailOpen: false, profiles: [],
    automaticChanging: false, savingMetadata: false, recoveringUid: '',
    pendingAutomaticTarget: undefined,
    getRepository: () => fx.repo,
    onExternalImport: () => { calls.external += 1; },
    toast: (message) => { toasts.push(message); },
    clearEditingFields() { this.editingUid = ''; this.editingName = ''; this.editingUrl = ''; this.editingDesc = ''; },
    pathStack: {
      pushPathByName: () => { calls.push += 1; },
      pop: () => { calls.pop += 1; }
    },
    async refresh() {
      calls.refresh += 1;
      this.profiles = (await this.getRepository().list()).profiles;
    }
  });
  return { ui, I18n, toasts, calls };
}

function indexOf(fx) {
  return JSON.parse(fx.fileIo.readText(join(fx.profilesDir, 'index.json')));
}
function saved(fx, uid = 'p') {
  return indexOf(fx).profiles.find((profile) => profile.uid === uid);
}
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
async function settle(ui) {
  for (let i = 0; i < 500; i++) {
    if (!ui.automaticChanging && !ui.savingMetadata) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('UI did not settle');
}
function spySetAutomatic(fx) {
  const calls = [];
  const original = fx.repo.setAutomatic.bind(fx.repo);
  fx.repo.setAutomatic = async (uid, enabled) => {
    calls.push({ uid, enabled });
    return original(uid, enabled);
  };
  return calls;
}
function gateList(fx, phase = 'before') {
  const original = fx.repo.list.bind(fx.repo);
  const entered = deferred();
  const release = deferred();
  const state = { calls: 0 };
  fx.repo.list = async (...args) => {
    state.calls += 1;
    if (state.calls === 1 && phase === 'before') {
      entered.resolve();
      await release.promise;
    }
    const result = await original(...args);
    if (state.calls === 1 && phase === 'after') {
      entered.resolve();
      await release.promise;
    }
    return result;
  };
  return { entered: entered.promise, release: () => release.resolve(), state, releasePromise: release.promise };
}

test('handoff normal disk scenario: dirty toggle stays off on old URL; save resets new URL to off', async () => {
  const fx = fixture();
  const { ui, I18n, toasts } = createUi(fx);
  ui.clearEditingFields = () => {};
  ui.editingUid = 'p';
  ui.editingUrl = 'https://example.invalid/new';
  ui.editingName = 'P';
  ui.editingDesc = '';
  ui.profileChangeEpoch = 0;
  ui.profileDetailOpen = true;
  ui.profiles = indexOf(fx).profiles;
  ui.recoveringUid = '';
  ui.toast = (message) => toasts.push(message);

  await ui.toggleAutomatic(ui.editingProfile());
  assert.equal(ui.editingProfile().url, 'https://example.invalid/old');
  assert.equal(ui.editingProfile().autoUpdate, false);
  assert.equal(saved(fx).autoUpdate, false);
  assert.deepEqual(toasts, [I18n.t('subscription_auto_save_first_hint')]);
  assert.equal(ui.automaticChanging, false);

  await ui.saveProfileMetadata();
  assert.equal(ui.editingProfile().url, 'https://example.invalid/new');
  assert.equal(ui.editingProfile().autoUpdate, false);
  assert.equal(saved(fx).url, 'https://example.invalid/new');
  assert.equal(saved(fx).autoUpdate, false);
  assert.equal(toasts.at(-1), I18n.t('config_metadata_saved_auto_reset'));
  assert.match(toasts.at(-1), /重新进入|reopen/);
  assert.equal(ui.editingUrl, 'https://example.invalid/new');

  // The no-op clearEditingFields fixture keeps the detail open; the new URL is now usable.
  await ui.toggleAutomatic(ui.editingProfile());
  assert.equal(saved(fx).autoUpdate, true);
  assert.equal(ui.editingProfile().autoUpdate, true);
});

test('Toggle onChange and direct business guard both reject a dirty URL before touching repository', async () => {
  const fx = fixture();
  const { ui, I18n, toasts } = createUi(fx);
  await ui.refresh();
  ui.openProfile(ui.profiles[0]);
  ui.editingUrl = 'https://example.invalid/dirty';
  const before = fx.fileIo.readText(join(fx.profilesDir, 'index.json'));
  let listCalls = 0;
  const originalList = fx.repo.list.bind(fx.repo);
  fx.repo.list = async (...args) => { listCalls += 1; return originalList(...args); };
  const writes = spySetAutomatic(fx);

  ui.onAutomaticSwitchChanged(true);
  assert.equal(toasts.at(-1), I18n.t('subscription_auto_save_first_hint'));
  ui.onAutomaticSwitchChanged(false);
  assert.equal(toasts.at(-1), I18n.t('subscription_auto_save_first_hint'));
  await ui.toggleAutomatic(ui.editingProfile());
  assert.equal(toasts.at(-1), I18n.t('subscription_auto_save_first_hint'));
  await ui.toggleAutomatic(ui.editingProfile(), true);
  assert.equal(toasts.at(-1), I18n.t('subscription_auto_save_first_hint'));

  assert.equal(listCalls, 0, 'dirty URL must not issue a repository list request for the saved profile');
  assert.deepEqual(writes, []);
  assert.equal(fx.fileIo.readText(join(fx.profilesDir, 'index.json')), before);
  assert.equal(ui.automaticChanging, false);
});

test('URL edit arriving while list is in flight is rejected by recheck; no write occurs', async () => {
  const fx = fixture();
  const { ui, I18n, toasts } = createUi(fx);
  await ui.refresh();
  ui.openProfile(ui.profiles[0]);
  const gate = gateList(fx, 'after');
  const writes = spySetAutomatic(fx);
  const pending = ui.toggleAutomatic(ui.editingProfile(), true);
  await gate.entered;
  assert.equal(ui.automaticChanging, true, 'guard should be held while list is awaiting');
  ui.editingUrl = 'https://example.invalid/changed-while-pending';
  gate.release();
  await pending;
  assert.equal(ui.automaticChanging, false);
  assert.equal(toasts.at(-1), I18n.t('subscription_auto_save_first_hint'));
  assert.deepEqual(writes, []);
  assert.equal(saved(fx).autoUpdate, false);
});

test('clean and unchanged URL toggles immediately; address change and change-back restore availability', async () => {
  const fx = fixture();
  const { ui, I18n, toasts } = createUi(fx);
  await ui.refresh();
  ui.openProfile(ui.profiles[0]);

  // Whitespace-only difference is not a dirty URL and keeps the saved profile target.
  ui.editingUrl = '  https://example.invalid/old  ';
  ui.onAutomaticSwitchChanged(true);
  await settle(ui);
  assert.equal(saved(fx).autoUpdate, true);
  assert.equal(ui.profiles[0].autoUpdate, true);

  // Change away blocks both directions; change back to the saved URL allows disabling it.
  ui.editingUrl = 'https://example.invalid/other';
  ui.onAutomaticSwitchChanged(false);
  assert.equal(toasts.at(-1), I18n.t('subscription_auto_save_first_hint'));
  assert.equal(saved(fx).autoUpdate, true);
  ui.editingUrl = 'https://example.invalid/old';
  ui.onAutomaticSwitchChanged(false);
  await settle(ui);
  assert.equal(saved(fx).autoUpdate, false);
  assert.equal(ui.automaticChanging, false);
});

test('explicit requested target is saved even if repository state changed while list was pending', async () => {
  const fx = fixture();
  const { ui } = createUi(fx);
  await ui.refresh();
  ui.openProfile(ui.profiles[0]);
  const gate = gateList(fx, 'before');
  ui.onAutomaticSwitchChanged(true);
  await gate.entered;
  assert.equal(ui.automaticChanging, true);
  // Another surface enables the same saved profile, so current repo state is already true.
  await fx.repo.setAutomatic('p', true);
  assert.equal(saved(fx).autoUpdate, true);
  const writes = spySetAutomatic(fx);
  gate.release();
  await settle(ui);
  assert.deepEqual(writes, [{ uid: 'p', enabled: true }]);
  assert.equal(saved(fx).autoUpdate, true, 'must save requested true, not invert already-true state to false');
  assert.equal(ui.automaticChanging, false);
});

test('saving changed URL persists reset and clears old check data; new page reopens with false then enables', async () => {
  const fx = fixture();
  const { ui, I18n, toasts, calls } = createUi(fx);
  await ui.refresh();
  // Seed enabled state on the old URL through the real repository.
  ui.openProfile(ui.profiles[0]);
  ui.onAutomaticSwitchChanged(true);
  await settle(ui);
  assert.equal(saved(fx).autoUpdate, true);
  ui.editingUrl = 'https://example.invalid/new';
  await ui.saveProfileMetadata();
  const persisted = saved(fx);
  assert.equal(persisted.url, 'https://example.invalid/new');
  assert.equal(persisted.autoUpdate, false);
  assert.equal(persisted.lastCheckAt, undefined);
  assert.equal(persisted.lastCheckResult, undefined);
  assert.equal(persisted.extra, undefined);
  assert.equal(toasts.at(-1), I18n.t('config_metadata_saved_auto_reset'));
  assert.notEqual(toasts.at(-1), I18n.t('config_metadata_saved'));
  assert.equal(calls.pop, 1);
  assert.equal(ui.profileDetailOpen, false);
  assert.equal(ui.editingUid, '');
  assert.equal(ui.savingMetadata, false);

  // Fresh page and repository instances read the persisted false state from disk.
  const fresh = fixture({ dir: fx.dir });
  const reopened = createUi(fresh);
  await reopened.ui.refresh();
  reopened.ui.openProfile(reopened.ui.profiles[0]);
  assert.equal(reopened.ui.editingProfile().url, 'https://example.invalid/new');
  assert.equal(reopened.ui.editingProfile().autoUpdate, false);
  reopened.ui.onAutomaticSwitchChanged(true);
  await settle(reopened.ui);
  assert.equal(saved(fresh).autoUpdate, true);
  assert.equal(reopened.ui.editingProfile().autoUpdate, true);
});

test('saving unchanged URL preserves auto-check true and uses ordinary saved toast', async () => {
  const fx = fixture();
  const { ui, I18n, toasts } = createUi(fx);
  await ui.refresh();
  ui.openProfile(ui.profiles[0]);
  ui.onAutomaticSwitchChanged(true);
  await settle(ui);
  assert.equal(saved(fx).autoUpdate, true);
  ui.editingName = 'Renamed';
  ui.editingUrl = 'https://example.invalid/old';
  await ui.saveProfileMetadata();
  assert.equal(saved(fx).name, 'Renamed');
  assert.equal(saved(fx).autoUpdate, true);
  assert.equal(saved(fx).lastCheckAt, 111);
  assert.equal(toasts.at(-1), I18n.t('config_metadata_saved'));
  assert.notEqual(toasts.at(-1), I18n.t('config_metadata_saved_auto_reset'));
});

test('save failure keeps dirty URL blocked and old auto state; corrected retry resets new URL', async () => {
  const fx = fixture();
  const { ui, I18n, toasts, calls } = createUi(fx);
  await ui.refresh();
  ui.openProfile(ui.profiles[0]);
  ui.onAutomaticSwitchChanged(true);
  await settle(ui);
  assert.equal(saved(fx).autoUpdate, true);

  ui.editingName = '';
  ui.editingUrl = 'https://example.invalid/new';
  await ui.saveProfileMetadata();
  assert.equal(ui.savingMetadata, false);
  assert.equal(calls.pop, 0);
  assert.match(toasts.at(-1), new RegExp(I18n.t('config_save_failed').split('%s')[0]));
  assert.equal(saved(fx).url, 'https://example.invalid/old');
  assert.equal(saved(fx).autoUpdate, true);
  assert.equal(ui.editingUrl, 'https://example.invalid/new');
  ui.onAutomaticSwitchChanged(true);
  assert.equal(toasts.at(-1), I18n.t('subscription_auto_save_first_hint'));
  assert.equal(saved(fx).autoUpdate, true);

  ui.editingName = 'P';
  await ui.saveProfileMetadata();
  assert.equal(saved(fx).url, 'https://example.invalid/new');
  assert.equal(saved(fx).autoUpdate, false);
  assert.equal(toasts.at(-1), I18n.t('config_metadata_saved_auto_reset'));
  assert.equal(calls.pop, 1);
});

test('HTTPS to HTTP: risky save requires confirmation, resets authorization, and HTTP cannot enable auto-check', async () => {
  const fx = fixture();
  const { ui, I18n, toasts, calls } = createUi(fx);
  await ui.refresh();
  ui.openProfile(ui.profiles[0]);
  ui.onAutomaticSwitchChanged(true);
  await settle(ui);
  assert.equal(saved(fx).autoUpdate, true);

  ui.editingUrl = 'http://example.invalid/insecure';
  // Dirty guard blocks both request directions before risk confirmation or save.
  ui.onAutomaticSwitchChanged(false);
  assert.equal(toasts.at(-1), I18n.t('subscription_auto_save_first_hint'));
  ui.onAutomaticSwitchChanged(true);
  assert.equal(toasts.at(-1), I18n.t('subscription_auto_save_first_hint'));
  assert.equal(saved(fx).autoUpdate, true);

  const confirmations = [];
  ui.confirm = async (message) => { confirmations.push(message); return false; };
  await ui.saveProfileMetadata();
  assert.deepEqual(confirmations, [I18n.t('config_http_risk_import')]);
  assert.equal(toasts.at(-1), I18n.t('config_edit_cancelled'));
  assert.equal(saved(fx).url, 'https://example.invalid/old');
  assert.equal(saved(fx).autoUpdate, true);
  assert.equal(calls.pop, 0);
  assert.equal(ui.editingUrl, 'http://example.invalid/insecure');

  ui.confirm = async (message) => { confirmations.push(message); return true; };
  await ui.saveProfileMetadata();
  assert.deepEqual(confirmations, [I18n.t('config_http_risk_import'), I18n.t('config_http_risk_import')]);
  assert.equal(saved(fx).url, 'http://example.invalid/insecure');
  assert.equal(saved(fx).autoUpdate, false);
  assert.equal(toasts.at(-1), I18n.t('config_metadata_saved_auto_reset'));
  assert.equal(canAutomaticallyCheck(saved(fx)), false);

  // After reopening, an HTTP profile reports the existing HTTPS-only restriction and writes nothing.
  ui.openProfile(ui.profiles[0]);
  const before = fx.fileIo.readText(join(fx.profilesDir, 'index.json'));
  ui.onAutomaticSwitchChanged(true);
  assert.equal(toasts.at(-1), I18n.t('subscription_auto_https_only'));
  await ui.toggleAutomatic(ui.editingProfile(), true);
  assert.equal(toasts.at(-1), I18n.t('subscription_auto_https_only'));
  assert.equal(fx.fileIo.readText(join(fx.profilesDir, 'index.json')), before);
});

test('HTTP to HTTPS requires save first, resets false, then new HTTPS address can be enabled', async () => {
  const fx = fixture({ profiles: [
    { uid: 'p', name: 'P', type: 'remote', url: 'http://example.invalid/old', autoUpdate: false, file: 'p.yaml', updated: 1 }
  ] });
  const { ui, I18n, toasts } = createUi(fx);
  await ui.refresh();
  ui.openProfile(ui.profiles[0]);
  ui.editingUrl = 'https://example.invalid/secure';
  ui.onAutomaticSwitchChanged(true);
  assert.equal(toasts.at(-1), I18n.t('subscription_auto_save_first_hint'));
  assert.equal(saved(fx).url, 'http://example.invalid/old');
  assert.equal(saved(fx).autoUpdate, false);

  // Even though old saved HTTP is clean, the saved HTTP entry itself cannot be enabled.
  ui.editingUrl = 'http://example.invalid/old';
  ui.onAutomaticSwitchChanged(true);
  assert.equal(toasts.at(-1), I18n.t('subscription_auto_https_only'));
  assert.equal(saved(fx).autoUpdate, false);

  ui.editingUrl = 'https://example.invalid/secure';
  await ui.saveProfileMetadata();
  assert.equal(saved(fx).url, 'https://example.invalid/secure');
  assert.equal(saved(fx).autoUpdate, false);
  assert.equal(toasts.at(-1), I18n.t('config_metadata_saved_auto_reset'));
  ui.openProfile(ui.profiles[0]);
  ui.onAutomaticSwitchChanged(true);
  await settle(ui);
  assert.equal(saved(fx).autoUpdate, true);
});

test('invalid URLs and local profiles keep existing restrictions and do not write', async () => {
  const fx = fixture({ profiles: [
    { uid: 'p', name: 'P', type: 'remote', url: 'https://example.invalid/old', autoUpdate: true, file: 'p.yaml', updated: 1 },
    { uid: 'bad', name: 'Bad', type: 'remote', url: 'https://', autoUpdate: false, file: 'bad.yaml', updated: 1 },
    { uid: 'l', name: 'Local', type: 'local', autoUpdate: false, file: 'l.yaml', updated: 1 }
  ] });
  const { ui, I18n, toasts } = createUi(fx);
  await ui.refresh();

  // Saved invalid URL cannot be toggled.
  ui.openProfile(ui.profiles.find((profile) => profile.uid === 'bad'));
  const beforeBad = fx.fileIo.readText(join(fx.profilesDir, 'index.json'));
  await ui.toggleAutomatic(ui.editingProfile(), true);
  assert.equal(toasts.at(-1), I18n.t('subscription_auto_https_only'));
  assert.equal(fx.fileIo.readText(join(fx.profilesDir, 'index.json')), beforeBad);

  // Invalid dirty text on a valid saved URL is rejected at save without changing old authorization.
  ui.openProfile(ui.profiles.find((profile) => profile.uid === 'p'));
  ui.editingUrl = 'not-a-url';
  await ui.saveProfileMetadata();
  assert.equal(toasts.at(-1), I18n.t('profile_url_https_required'));
  assert.equal(saved(fx, 'p').url, 'https://example.invalid/old');
  assert.equal(saved(fx, 'p').autoUpdate, true);
  assert.equal(ui.profileDetailOpen, true);
  ui.editingUrl = 'https://';
  await ui.saveProfileMetadata();
  assert.equal(toasts.at(-1), I18n.t('profile_url_missing_host'));
  assert.equal(saved(fx, 'p').url, 'https://example.invalid/old');
  assert.equal(ui.editingUrl, 'https://');

  // Local profile toggle is rejected without write, while metadata name save stays allowed.
  ui.openProfile(ui.profiles.find((profile) => profile.uid === 'l'));
  const beforeLocal = fx.fileIo.readText(join(fx.profilesDir, 'index.json'));
  ui.onAutomaticSwitchChanged(true);
  assert.equal(toasts.at(-1), I18n.t('subscription_auto_https_only'));
  await ui.toggleAutomatic(ui.editingProfile(), true);
  assert.equal(toasts.at(-1), I18n.t('subscription_auto_https_only'));
  assert.equal(fx.fileIo.readText(join(fx.profilesDir, 'index.json')), beforeLocal);
  ui.editingName = 'Local renamed';
  await ui.saveProfileMetadata();
  assert.equal(saved(fx, 'l').name, 'Local renamed');
  assert.equal(saved(fx, 'l').type, 'local');
  assert.equal(saved(fx, 'l').autoUpdate, false);
});

test('rapid repeated switch taps and concurrent direct calls perform one serialized write', async () => {
  const fx = fixture();
  const { ui } = createUi(fx);
  await ui.refresh();
  ui.openProfile(ui.profiles[0]);
  const gate = gateList(fx, 'before');
  const writes = spySetAutomatic(fx);
  ui.onAutomaticSwitchChanged(true);
  assert.equal(ui.automaticChanging, true);
  ui.onAutomaticSwitchChanged(true);
  const direct = ui.toggleAutomatic(ui.editingProfile(), false);
  await gate.entered;
  // While the first list is gated, a direct toggle must be a no-op because the guard is set.
  await direct;
  assert.equal(ui.automaticChanging, true);
  assert.deepEqual(writes, []);
  gate.release();
  await settle(ui);
  assert.deepEqual(writes, [{ uid: 'p', enabled: true }]);
  assert.equal(saved(fx).autoUpdate, true);
  assert.equal(ui.automaticChanging, false);
});

test('double save while metadata update is pending is ignored and pops only once', async () => {
  const fx = fixture();
  const { ui, calls, toasts, I18n } = createUi(fx);
  await ui.refresh();
  ui.openProfile(ui.profiles[0]);
  ui.editingUrl = 'https://example.invalid/new';
  const originalUpdate = fx.repo.updateMetadata.bind(fx.repo);
  const entered = deferred();
  const release = deferred();
  let updates = 0;
  fx.repo.updateMetadata = async (...args) => {
    updates += 1;
    const result = await originalUpdate(...args);
    entered.resolve();
    await release.promise;
    return result;
  };
  const first = ui.saveProfileMetadata();
  await entered.promise;
  assert.equal(ui.savingMetadata, true);
  const second = ui.saveProfileMetadata();
  await second;
  assert.equal(updates, 1);
  assert.equal(calls.pop, 0);
  release.resolve();
  await first;
  assert.equal(updates, 1);
  assert.equal(calls.pop, 1);
  assert.equal(saved(fx).url, 'https://example.invalid/new');
  assert.equal(saved(fx).autoUpdate, false);
  assert.equal(toasts.at(-1), I18n.t('config_metadata_saved_auto_reset'));
  assert.equal(ui.savingMetadata, false);
});

test('detail Toggle wiring and zh/en resource copy explain save-first and reset behavior', () => {
  const toggleAt = pageSource.indexOf("Toggle({ type: ToggleType.Switch, isOn: this.editingProfile()?.autoUpdate === true })");
  assert.ok(toggleAt > 0);
  const detailStart = pageSource.lastIndexOf("if (this.editingProfile()?.type === ProfileType.Remote) {", toggleAt);
  assert.ok(detailStart > 0);
  const detail = pageSource.slice(detailStart, toggleAt + 900);
  assert.match(detail, /Text\(this\.hasUnsavedSubscriptionUrl\(this\.editingProfile\(\)\) \?\s*\$r\('app\.string\.subscription_auto_save_first_hint'\)/);
  assert.match(detail, /\.enabled\([^)]*!this\.hasUnsavedSubscriptionUrl\(this\.editingProfile\(\)\) &&\s*this\.editingProfile\(\) !== undefined && canAutomaticallyCheck\(this\.editingProfile\(\) as Profile\)\)/);
  assert.match(detail, /\.onChange\(\(enabled: boolean\) => \{\s*this\.onAutomaticSwitchChanged\(enabled\);/);
  assert.match(detail, /Toggle\(\{ type: ToggleType\.Switch, isOn: this\.editingProfile\(\)\?\.autoUpdate === true \}\)/);

  const base = Object.fromEntries(resource('base').map((entry) => [entry.name, entry.value]));
  const zh = Object.fromEntries(resource('zh_CN').map((entry) => [entry.name, entry.value]));
  const en = Object.fromEntries(resource('en_US').map((entry) => [entry.name, entry.value]));
  for (const key of ['subscription_auto_save_first_hint', 'config_metadata_saved_auto_reset']) {
    assert.equal(typeof base[key], 'string');
    assert.ok(base[key].length > 0);
    assert.equal(base[key], zh[key]);
    assert.equal(typeof en[key], 'string');
    assert.ok(en[key].length > 0);
    assert.notEqual(en[key], zh[key]);
    assert.doesNotMatch(en[key], /[\u4e00-\u9fff]/);
  }
  assert.match(zh.subscription_auto_save_first_hint, /先保存新地址/);
  assert.match(en.subscription_auto_save_first_hint, /Save the new URL first/);
  assert.match(zh.subscription_auto_save_first_hint, /自动检查/);
  assert.match(en.subscription_auto_save_first_hint, /auto-check/);
  assert.match(zh.config_metadata_saved_auto_reset, /重置为关闭/);
  assert.match(zh.config_metadata_saved_auto_reset, /重新进入/);
  assert.match(en.config_metadata_saved_auto_reset, /reset to off/);
  assert.match(en.config_metadata_saved_auto_reset, /reopen this profile/);
});

test('English UI hint and reset toast use English localized copy', async () => {
  const fx = fixture();
  const { ui, I18n, toasts } = createUi(fx, 'en_US');
  await ui.refresh();
  ui.openProfile(ui.profiles[0]);
  ui.editingUrl = 'https://example.invalid/new';
  ui.onAutomaticSwitchChanged(true);
  assert.equal(toasts.at(-1), I18n.t('subscription_auto_save_first_hint'));
  assert.match(toasts.at(-1), /Save the new URL first/);
  await ui.saveProfileMetadata();
  assert.equal(toasts.at(-1), I18n.t('config_metadata_saved_auto_reset'));
  assert.match(toasts.at(-1), /reset to off/);
  assert.equal(saved(fx).autoUpdate, false);
});

test('metadata edit preserves pin ordering and desktop override while resetting stale subscription authorization', async () => {
  const fx=fixture({profiles:[{uid:'p',name:'P',type:'remote',url:'https://example.invalid/old',
    autoUpdate:true,file:'p.yaml',updated:1,pinnedAt:1234,desktopRuleOverride:'fixture'}]});
  await fx.repo.updateMetadata('p','Renamed','https://example.invalid/new','notes',false);
  const updated=saved(fx,'p');
  assert.equal(updated.name,'Renamed');
  assert.equal(updated.pinnedAt,1234);
  assert.equal(updated.desktopRuleOverride,'fixture');
  assert.equal(updated.autoUpdate,false);
});
