import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

const root = new URL('../entry/src/main/ets/', import.meta.url);
const read = name => readFileSync(new URL(name, root), 'utf8');
const phoneSource = read('pages/ConfigurationPage.ets');
const desktopSource = read('desktop/ConfigPage.ets');
const inboxSource = read('service/ExternalImport.ets');

const tick = async (rounds = 8) => {
  for (let i = 0; i < rounds; i += 1) await new Promise(resolve => setImmediate(resolve));
};

function regexAllowed(prev) {
  return '([,=:[!&|?{};'.includes(prev);
}

/** Extract one real method body from an ArkUI .ets file by balanced braces, ignoring strings/regex/templates/comments. */
function extractMethod(source, name) {
  const start = source.search(new RegExp('^  (?:private |public )?(?:async )?' + name + '\\s*\\(', 'm'));
  if (start < 0) throw new Error('Missing method: ' + name);
  let i = source.indexOf('{', start);
  if (i < 0) throw new Error('Missing method body: ' + name);
  let depth = 0;
  let quote = '';
  let lineComment = false;
  let blockComment = false;
  let lastSig = '(';
  for (; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
    if (lineComment) { if (ch === '\n') lineComment = false; continue; }
    if (blockComment) { if (ch === '*' && next === '/') { blockComment = false; i += 1; } continue; }
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '/' && next === '/') { lineComment = true; i += 1; continue; }
    if (ch === '/' && next === '*') { blockComment = true; i += 1; continue; }
    if (ch === '/' && regexAllowed(lastSig)) {
      let inClass = false;
      i += 1;
      for (; i < source.length; i += 1) {
        const c = source[i];
        if (c === '\\') { i += 1; continue; }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) break;
      }
      lastSig = 'r';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; lastSig = 's'; continue; }
    if (ch === '{') { depth += 1; lastSig = '{'; continue; }
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
      lastSig = '}';
      continue;
    }
    if (!/\s/.test(ch)) lastSig = ch;
  }
  throw new Error('Unterminated method: ' + name);
}

function buildClass(source, methods, bindings) {
  const body = methods.map(name => extractMethod(source, name)).join('\n');
  const js = stripTypeScriptTypes('class FixturePage {\n' + body + '\n}');
  return new Function(...Object.keys(bindings), js + '\nreturn FixturePage;')(...Object.values(bindings));
}

function loadInbox(externalImportInbox, AppStorage, extra = {}) {
  const code = stripTypeScriptTypes(inboxSource
    .replace(/^import .*;$/gm, '')
    .replace(/\bexport /g, ''));
  return new Function('AppStorage', 'isHttpSubscription', 'normalizeProfileInput', 'isShareLinkPayload',
    code + ';return { ExternalImportInbox, parseExternalImport, IMPORT_EPOCH };')(
    AppStorage,
    s => /^https?:\/\//i.test(s),
    s => s.trim(),
    s => /^(?:ss|ssr|vmess|vless|trojan|hysteria2?|tuic|anytls):\/\//i.test(s));
}

function inspectSubscriptionUrl(raw) {
  const text = String(raw || '').trim();
  const match = /^(https?):\/\/([^\/?#\s]+)([^\s]*)$/i.exec(text);
  if (!match) return { valid: false, secure: false, host: '', reason: 'invalid_url' };
  const secure = match[1].toLowerCase() === 'https';
  const host = match[2].includes('@') ? match[2].slice(match[2].lastIndexOf('@') + 1) : match[2];
  return { valid: true, secure, host: host.replace(/:\d+$/, ''), reason: '' };
}

const isHttpSubscription = value => /^https?:\/\//i.test(value);
const normalizeProfileInput = value => String(value || '').trim();
const isShareLinkPayload = value => /^(?:ss|ssr|vmess|vless|trojan|hysteria2?|tuic|anytls):\/\//i.test(value);
const ProfileType = { Remote: 'remote', Local: 'local', Merge: 'merge', Script: 'script' };

const externalUri = link => 'clashbrobo://import?url=' + encodeURIComponent(link);
const SUB_A = 'https://example.invalid/sub-a?token=secretA';
const SUB_B = 'https://example.invalid/sub-b?token=secretB';
const NODE_B = 'vless://uuid-b@node.invalid:443?security=reality&pbk=secretB#nodeB';

function makeDialog() {
  const state = { calls: [], handler: async () => ({ index: 0 }) };
  state.show = (_ctx, options) => {
    state.calls.push(options);
    return state.handler(options);
  };
  return state;
}

function makeAppStorage() {
  const values = new Map();
  return {
    values,
    setOrCreate(key, value) { values.set(key, value); return true; },
    get(key) { return values.get(key); }
  };
}

function makePhone() {
  const storage = makeAppStorage();
  const { ExternalImportInbox, IMPORT_EPOCH } = loadInbox(null, storage);
  const inbox = new ExternalImportInbox();
  const dialog = makeDialog();
  const logs = [];
  const toasts = [];
  const logger = {
    error: (...args) => logs.push(args.join(' ')),
    warn: (...args) => logs.push(args.join(' ')),
    log: (...args) => logs.push(args.join(' '))
  };
  const profiles = [{ uid: 'existing', type: 'remote', name: 'Existing', url: 'https://existing.invalid/sub?token=existing', desc: 'old' }];
  const calls = {
    importedUrls: [], importedShares: [], metadata: [], activations: 0, pops: 0, pushes: 0, refreshLists: 0
  };
  let importFailure = null;
  let updateFailure = null;
  const repo = {
    async listForPresentation() {
      calls.refreshLists += 1;
      return { store: { profiles: profiles.map(p => ({ ...p })), current: 'existing' }, rescueUids: [], cleanupUids: [] };
    },
    takeIndexWarning() { return ''; },
    async importFromUrl(url, allowInsecureHttp) {
      if (importFailure) throw importFailure;
      calls.importedUrls.push({ url, allowInsecureHttp });
      const profile = { uid: 'imported-url-' + calls.importedUrls.length, type: 'remote', name: 'Imported URL', url };
      profiles.push(profile);
      return { ...profile };
    },
    async importFromShareLinks(raw) {
      if (importFailure) throw importFailure;
      calls.importedShares.push(raw);
      const profile = { uid: 'imported-share-' + calls.importedShares.length, type: 'local', name: 'Imported Share', url: '' };
      profiles.push(profile);
      return { ...profile };
    },
    async updateMetadata(uid, name, url, desc, allowInsecureHttp) {
      if (updateFailure) throw updateFailure;
      calls.metadata.push({ uid, name, url, desc, allowInsecureHttp });
      const profile = profiles.find(item => item.uid === uid);
      if (profile) { profile.name = name; profile.url = url; profile.desc = desc; }
    }
  };
  const I18n = { t: (key, ...args) => args.length ? key + ':' + args.join('|') : key };
  const L = (_lang, zh) => zh;
  const PhonePage = buildClass(phoneSource, [
    'redactSensitiveLog', 'onExternalImport', 'canHandleExternalImport', 'clearEditingFields',
    'onProfileDetailDisappear', 'confirmExternalImport', 'confirmExternalImportDialog',
    'aboutToAppear', 'aboutToDisappear', 'onActiveChanged', 'onForegroundChanged',
    'refresh', 'parseScanResult', 'scanQR', 'importFromUrl', 'describeImportFailure',
    'showImportFailure', 'openProfile', 'editingProfile', 'saveProfileMetadata', 'confirm', 'toast'
  ], {
    externalImportInbox: inbox, I18n, showClashDialog: dialog.show, showClashToast: (_ctx, message) => toasts.push(message),
    inspectSubscriptionUrl, isHttpSubscription, normalizeProfileInput, isShareLinkPayload,
    ProfileType, observeDestinationVisibility: () => {}, ShareLinkConvertError: class ShareLinkConvertError extends Error {},
    console: logger
  });
  const page = new PhonePage();
  Object.assign(page, {
    pageAlive: false, active: true, appForeground: true, loading: false, scanning: false,
    externalConfirming: false, profileDetailOpen: false, dialogDepth: 0,
    updatingUid: '', deletingUid: '', activatingProfile: false, savingMetadata: false,
    editingUid: '', editingName: '', editingUrl: '', editingDesc: '',
    swipeBusy: false, cleaningUid: '', recoveringUid: '', automaticChanging: false, pinChanging: false,
    refreshEpoch: 0, profileChangeEpoch: 0, profiles: [], currentUid: '', urlInput: '',
    rescueUids: [], cleanupUids: [], loadError: '', providerRefreshTick: 0,
    pathStack: {
      pushPathByName() { calls.pushes += 1; },
      pop() { calls.pops += 1; }
    },
    getUIContext: () => ({}),
    getRepository: () => repo,
    readQRCode: async () => null,
    activateProfile: async () => { calls.activations += 1; },
    redact: null
  });
  return {
    page, inbox, dialog, logs, toasts, calls, profiles, storage,
    setImportFailure: error => { importFailure = error; },
    setUpdateFailure: error => { updateFailure = error; }
  };
}

test('ExternalImportInbox keeps FIFO unique pending requests and notifies on every offer', () => {
  const storage = makeAppStorage();
  const { ExternalImportInbox, IMPORT_EPOCH } = loadInbox(null, storage);
  const inbox = new ExternalImportInbox();
  assert.equal(inbox.hasPending(), false);
  assert.equal(inbox.consume(), false);
  assert.equal(inbox.take(), '');
  assert.equal(inbox.offer(externalUri(SUB_A)), true);
  assert.equal(inbox.offer(externalUri(SUB_A)), true, 'duplicate offer is accepted and notifies again');
  assert.equal(inbox.pendingCount(), 1);
  assert.equal(inbox.offer(externalUri(SUB_B)), true);
  assert.equal(inbox.offer(externalUri(NODE_B)), true);
  assert.equal(inbox.pendingCount(), 3);
  assert.equal(inbox.peek(), SUB_A);
  assert.equal(inbox.consume(SUB_B), false, 'cannot consume a request that is not at the head');
  assert.equal(inbox.peek(), SUB_A);
  assert.equal(inbox.consume(SUB_A), true);
  assert.equal(inbox.peek(), SUB_B);
  assert.equal(inbox.take(), SUB_B);
  assert.equal(inbox.take(), NODE_B);
  assert.equal(inbox.hasPending(), false);
  assert.equal(storage.get('ClashH.externalImportEpoch'), 4);
  assert.equal(inbox.offer('clashbrobo://other?url=' + encodeURIComponent(SUB_A)), false);
  assert.equal(inbox.pendingCount(), 0);
});

test('phone scan cancel and scan failure both recheck pending import and never auto import', async () => {
  const h = makePhone();
  h.page.pageAlive = true;
  h.page.active = true;
  let scanResolve;
  h.page.readQRCode = () => new Promise(resolve => { scanResolve = resolve; });
  const scanning = h.page.scanQR();
  assert.equal(h.page.scanning, true);
  assert.equal(h.inbox.offer(externalUri(SUB_A)), true);
  h.page.onExternalImport();
  await tick(2);
  assert.equal(h.dialog.calls.length, 0, 'must not interrupt an active scan');
  assert.equal(h.inbox.pendingCount(), 1);
  assert.equal(h.calls.importedUrls.length, 0);
  let releaseScanDialog;
  h.dialog.handler = () => new Promise(resolve => { releaseScanDialog = resolve; });
  scanResolve(null);
  await scanning;
  await tick();
  assert.equal(h.page.scanning, false);
  assert.equal(h.dialog.calls.length, 1, 'cancel scan triggers confirmation');
  assert.equal(h.inbox.pendingCount(), 1, 'request waits for the user decision');
  assert.equal(h.calls.importedUrls.length, 0, 'confirmation never auto imports');
  const shown = JSON.stringify(h.dialog.calls[0]);
  assert.equal(shown.includes('example.invalid'), true);
  assert.equal(shown.includes('secretA'), false, 'dialog must not expose URL path/query');
  releaseScanDialog({ index: 0 });
  await tick();
  assert.equal(h.inbox.pendingCount(), 0, 'explicit cancel consumes the request');
  assert.equal(h.calls.importedUrls.length, 0);

  const failed = makePhone();
  failed.page.pageAlive = true;
  failed.page.readQRCode = async () => { throw new Error('scanner lost'); };
  await assert.rejects(failed.page.scanQR(), /scanner lost/);
  await tick();
  assert.equal(failed.page.scanning, false, 'finally clears scanning on abnormal exit');
  assert.equal(failed.inbox.offer(externalUri(SUB_A)), true);
  failed.dialog.handler = async () => ({ index: 0 });
  failed.page.onExternalImport();
  await tick();
  assert.equal(failed.dialog.calls.length, 1);
  assert.equal(failed.inbox.pendingCount(), 0);
});

test('phone editing blocks popup until profile detail exits, including save success', async () => {
  const h = makePhone();
  h.page.pageAlive = true;
  h.page.active = true;
  await h.page.refresh();
  h.page.openProfile(h.page.profiles[0]);
  assert.equal(h.page.editingUid, 'existing');
  assert.equal(h.page.profileDetailOpen, true);
  h.inbox.offer(externalUri(SUB_A));
  h.page.onExternalImport();
  await tick();
  assert.equal(h.dialog.calls.length, 0, 'must not interrupt/overwrite editing');
  assert.equal(h.inbox.pendingCount(), 1);
  h.page.onProfileDetailDisappear();
  await tick();
  assert.equal(h.page.editingUid, '');
  assert.equal(h.dialog.calls.length, 1);
  h.dialog.handler = async () => ({ index: 0 });
  await tick();
  assert.equal(h.inbox.pendingCount(), 0);

  const saved = makePhone();
  saved.page.pageAlive = true;
  saved.page.active = true;
  await saved.page.refresh();
  saved.page.openProfile(saved.page.profiles[0]);
  saved.page.editingName = 'Renamed';
  saved.inbox.offer(externalUri(SUB_B));
  saved.page.onExternalImport();
  await tick();
  assert.equal(saved.dialog.calls.length, 0);
  let releaseDialog;
  saved.dialog.handler = () => new Promise(resolve => { releaseDialog = resolve; });
  await saved.page.saveProfileMetadata();
  await tick();
  assert.equal(saved.calls.metadata.length, 1);
  assert.equal(saved.calls.metadata[0].name, 'Renamed');
  assert.equal(saved.page.editingUid, '');
  assert.equal(saved.page.profileDetailOpen, false);
  assert.equal(saved.page.savingMetadata, false);
  assert.equal(saved.calls.pops, 1);
  assert.equal(saved.dialog.calls.length, 1, 'save completion triggers pending confirmation');
  assert.equal(saved.calls.importedUrls.length, 0, 'save itself does not import');
  releaseDialog({ index: 0 });
  await tick();
  assert.equal(saved.inbox.pendingCount(), 0);
  assert.equal(saved.calls.importedUrls.length, 0);
});

test('phone background/foreground and page lifecycle consume queued requests without losing canceled dialogs', async () => {
  const h = makePhone();
  h.page.pageAlive = true;
  h.page.active = true;
  h.page.appForeground = false;
  h.inbox.offer(externalUri(SUB_A));
  h.page.onExternalImport();
  await tick();
  assert.equal(h.dialog.calls.length, 0, 'background must not show dialog');
  assert.equal(h.inbox.pendingCount(), 1);
  let releaseForegroundDialog;
  h.dialog.handler = () => new Promise(resolve => { releaseForegroundDialog = resolve; });
  h.page.appForeground = true;
  h.page.onForegroundChanged();
  await tick();
  assert.equal(h.dialog.calls.length, 1, 'foreground recovery consumes pending');
  assert.equal(h.inbox.pendingCount(), 1);
  h.page.appForeground = false;
  releaseForegroundDialog({ index: 0 });
  await tick();
  assert.equal(h.inbox.pendingCount(), 1, 'decision made while background is ignored');
  h.dialog.handler = async () => ({ index: 0 });
  h.page.appForeground = true;
  h.page.onForegroundChanged();
  await tick();
  assert.equal(h.inbox.pendingCount(), 0);
  // Simulate dialog being dismissed by lifecycle loss: cancel decision while background must not consume.
  h.dialog.handler = async () => { throw new Error('dialog_cancelled'); };
  const second = makePhone();
  second.page.pageAlive = true;
  second.page.active = true;
  second.inbox.offer(externalUri(SUB_B));
  let rejectDialog;
  second.dialog.handler = () => new Promise((_resolve, reject) => { rejectDialog = reject; });
  second.page.onExternalImport();
  await tick();
  assert.equal(second.dialog.calls.length, 1);
  second.page.appForeground = false;
  rejectDialog(new Error('dialog_cancelled'));
  await tick();
  assert.equal(second.inbox.pendingCount(), 1, 'lifecycle dismissal during background retains request');
  second.page.appForeground = true;
  second.dialog.handler = async () => ({ index: 0 });
  second.page.onForegroundChanged();
  await tick();
  assert.equal(second.dialog.calls.length, 2);
  assert.equal(second.inbox.pendingCount(), 0);

  const lifecycle = makePhone();
  lifecycle.inbox.offer(externalUri(SUB_A));
  lifecycle.page.aboutToAppear();
  await tick();
  assert.equal(lifecycle.dialog.calls.length, 1);
  lifecycle.dialog.handler = async () => ({ index: 0 });
  await tick();
  assert.equal(lifecycle.inbox.pendingCount(), 0);
  lifecycle.page.openProfile(lifecycle.page.profiles[0]);
  lifecycle.page.onProfileDetailDisappear();
  lifecycle.page.aboutToDisappear();
  lifecycle.inbox.offer(externalUri(SUB_B));
  lifecycle.page.onExternalImport();
  await tick();
  assert.equal(lifecycle.dialog.calls.length, 1, 'dead page does not consume');
  assert.equal(lifecycle.inbox.pendingCount(), 1);
  lifecycle.page.aboutToAppear();
  await tick();
  assert.equal(lifecycle.dialog.calls.length, 2, 'reappearing page consumes');
});

test('phone consecutive external requests are confirmed one by one without auto import or connection', async () => {
  const h = makePhone();
  h.page.pageAlive = true;
  h.page.active = true;
  await h.page.refresh();
  h.inbox.offer(externalUri(SUB_A));
  h.inbox.offer(externalUri(NODE_B));
  const decisions = [
    async () => ({ index: 1 }), // confirm the subscription URL
    async () => ({ index: 0 })  // explicitly cancel the node request
  ];
  h.dialog.handler = () => decisions.shift()();
  h.page.onExternalImport();
  await tick(30);
  assert.equal(h.dialog.calls.length, 2, 'both queued requests are presented separately');
  assert.equal(h.calls.importedUrls.length, 1);
  assert.equal(h.calls.importedUrls[0].url, SUB_A);
  assert.equal(h.calls.importedShares.length, 0, 'canceled node request is not imported');
  assert.equal(h.calls.activations, 0, 'external import never connects automatically');
  assert.equal(h.profiles.length, 2);
  assert.equal(h.profiles[1].uid, 'imported-url-1');
  assert.equal(h.inbox.pendingCount(), 0);
});

test('phone confirmation dialog unavailable or dismissed by lifecycle retains request for retry', async () => {
  const h = makePhone();
  h.page.pageAlive = true;
  h.page.active = true;
  h.inbox.offer(externalUri(SUB_A));
  h.dialog.handler = () => { throw new Error('dialog unavailable'); };
  h.page.onExternalImport();
  await tick();
  assert.equal(h.dialog.calls.length, 1);
  assert.equal(h.inbox.pendingCount(), 1, 'unavailable dialog does not consume');
  assert.equal(h.calls.importedUrls.length, 0);
  h.dialog.handler = async () => { throw new Error('dialog_cancelled'); };
  h.page.onExternalImport();
  await tick();
  assert.equal(h.dialog.calls.length, 2, 'pending request is retried after failure');
  assert.equal(h.inbox.pendingCount(), 0, 'explicit user-visible cancellation consumes');
  assert.equal(h.calls.importedUrls.length, 0);
});

test('phone failure logs redact subscription URLs, node links and sensitive query parameters', async () => {
  const h = makePhone();
  h.page.pageAlive = true;
  h.page.active = true;
  await h.page.refresh();
  h.setImportFailure(new Error('download failed for ' + SUB_A + ' ; ' + NODE_B + ' ; token=topsecret&uuid=abc'));
  h.inbox.offer(externalUri(SUB_A));
  h.dialog.handler = async () => ({ index: 1 });
  h.page.onExternalImport();
  await tick(30);
  assert.equal(h.calls.importedUrls.length, 0);
  assert.equal(h.inbox.pendingCount(), 0);
  const text = h.logs.join('\n') + '\n' + h.toasts.join('\n');
  assert.ok(h.logs.length > 0, 'failure path produced a diagnostic log');
  assert.equal(text.includes('secretA'), false);
  assert.equal(text.includes('secretB'), false);
  assert.equal(text.includes('uuid-b'), false);
  assert.equal(text.includes('topsecret'), false);
  assert.equal(text.includes('token=topsecret'), false);
  assert.equal(text.includes('example.invalid/sub-a'), false);
  assert.equal(text.includes('[redacted]'), true);
});

function makeDesktop(existingInbox) {
  const storage = makeAppStorage();
  const { ExternalImportInbox } = loadInbox(null, storage);
  const inbox = existingInbox || new ExternalImportInbox();
  const dialog = makeDialog();
  const profiles = [{ uid: 'existing', type: 'remote', name: 'Existing', url: 'https://existing.invalid/sub', desc: 'old' }];
  const calls = {
    list: 0, importFromUrl: [], importFromShareLinks: [], updateMetadata: [], setCurrent: 0,
    connects: 0, updated: []
  };
  let listGate = null;
  let updateFailure = null;
  let importFailure = null;
  const repo = {
    async listForPresentation() {
      calls.list += 1;
      if (listGate) await listGate.promise;
      return {
        store: { profiles: profiles.map(p => ({ ...p })), current: 'existing' },
        rescueUids: [], cleanupUids: []
      };
    },
    takeIndexWarning() { return ''; },
    async updateMetadata(uid, name, url, desc, allowInsecureHttp) {
      if (updateFailure) throw updateFailure;
      calls.updateMetadata.push({ uid, name, url, desc, allowInsecureHttp });
      const profile = profiles.find(p => p.uid === uid);
      if (profile) { profile.name = name; profile.url = url; profile.desc = desc; }
    },
    async importFromUrl(url, allowInsecureHttp) {
      if (importFailure) throw importFailure;
      calls.importFromUrl.push({ url, allowInsecureHttp });
      const profile = { uid: 'desktop-url-' + calls.importFromUrl.length, type: 'remote', name: 'Remote', url };
      profiles.push(profile);
      return { ...profile };
    },
    async importFromShareLinks(raw) {
      if (importFailure) throw importFailure;
      calls.importFromShareLinks.push(raw);
      const profile = { uid: 'desktop-share-' + calls.importFromShareLinks.length, type: 'local', name: 'Local', url: '' };
      profiles.push(profile);
      return { ...profile };
    },
    async setCurrent() { calls.setCurrent += 1; }
  };
  const L = (_lang, zh, _en) => zh;
  const DesktopPage = buildClass(desktopSource, [
    'onExternalImport', 'canHandleExternalImport', 'onForegroundChanged', 'confirmExternalImport',
    'confirmExternalImportDialog', 'aboutToAppear', 'aboutToDisappear', 'onRepositoryChanged',
    'onActiveChanged', 'notify', 'beginBusy', 'endBusy', 'canOperate', 'canSaveEdit',
    'findProfile', 'isRemote', 'refreshStore', 'confirmAction', 'httpRisk', 'shareFailureText',
    'openEdit', 'cancelEdit', 'cancelRuleDraft', 'cancelManualDraft', 'cancelParameterDraft',
    'saveMetadata', 'importRemoteUrl', 'importShareLinks'
  ], {
    externalImportInbox: inbox, L, showClashDialog: dialog.show,
    inspectSubscriptionUrl, ProfileType,
    displayError: error => String(error && error.message ? error.message : error),
    ShareLinkConvertError: class ShareLinkConvertError extends Error { constructor(message, errors = []) { super(message); this.errors = errors; } },
    sortProfilesForPresentation: list => list,
    desktopCore: { subscribe: () => {}, unsubscribe: () => {}, assertOfflineForRestore: async () => {} },
    console
  });
  const page = new DesktopPage();
  Object.assign(page, {
    lang: 'zh', dark: false, fontScale: 1, compact: false, active: true, appForeground: true,
    pageAlive: false, loaded: false, loading: true, refreshing: false, loadError: '',
    indexWarning: '', feedback: { kind: '', text: '' }, busy: '', busyUid: '',
    profiles: [], currentUid: '', rescueUids: [], cleanupUids: [], selectedUid: '',
    urlInput: '', shareInput: '', editingUid: '', editingName: '', editingDesc: '', editingUrl: '',
    editError: '', ruleDraftUid: '', draftVisible: false, draftSourceUid: '', parameterUid: '',
    importPane: '', refreshEpoch: 0, ruleEpoch: 0, externalConfirming: false, dialogDepth: 0,
    coreSnap: { phase: 'disconnected', profileId: '' },
    getUIContext: () => ({ getHostContext: () => ({ filesDir: '/fixture' }) }),
    p: () => ({ accent: 'accent', secondary: 'secondary', danger: 'danger' }),
    updateSelectedOverrideSummary: () => {},
    loadRulesFor: async () => {},
    clearPreview: () => {},
    clearRuleData: () => {},
    repo: () => repo
  });
  return {
    page, inbox, dialog, calls, profiles,
    holdNextList() {
      let release;
      listGate = { promise: new Promise(resolve => { release = resolve; }) };
      return () => { listGate = null; release(); };
    },
    setUpdateFailure(error) { updateFailure = error; },
    setImportFailure(error) { importFailure = error; }
  };
}

test('desktop cold start and background/tab lifecycle consume pending requests with one refresh per activation', async () => {
  const h = makeDesktop();
  h.inbox.offer(externalUri(SUB_A));
  let releaseDialog;
  h.dialog.handler = () => new Promise(resolve => { releaseDialog = resolve; });
  h.page.aboutToAppear();
  await tick(10);
  assert.equal(h.page.pageAlive, true);
  assert.equal(h.page.loaded, true);
  assert.equal(h.dialog.calls.length, 1, 'cold-start pending request prompts after initial load');
  assert.equal(h.calls.list, 1);
  releaseDialog({ index: 1 });
  await tick();
  assert.equal(h.inbox.pendingCount(), 0);
  assert.equal(h.calls.importFromUrl.length, 0);

  // Focus loss (background) preserves pending request; foreground retries.
  h.page.appForeground = false;
  h.inbox.offer(externalUri(SUB_B));
  h.page.onExternalImport();
  await tick(2);
  assert.equal(h.dialog.calls.length, 1, 'background does not show confirmation');
  h.dialog.handler = async () => ({ index: 1 });
  h.page.appForeground = true;
  h.page.onForegroundChanged();
  await tick();
  assert.equal(h.dialog.calls.length, 2);
  assert.equal(h.inbox.pendingCount(), 0);
  assert.equal(h.calls.list, 1, 'foreground prompt itself does not trigger a refresh loop');

  // Tab switch: another tab active -> request arrives -> switch back refreshes then prompts.
  h.page.active = false;
  h.inbox.offer(externalUri(NODE_B));
  h.page.onExternalImport();
  await tick(2);
  assert.equal(h.dialog.calls.length, 2, 'inactive tab does not handle imports');
  let releaseList = h.holdNextList();
  h.dialog.handler = async () => ({ index: 1 });
  h.page.active = true;
  h.page.onActiveChanged();
  await tick(2);
  assert.equal(h.page.refreshing, true);
  assert.equal(h.dialog.calls.length, 2, 'confirmation waits until tab refresh completes');
  assert.equal(h.calls.list, 2);
  releaseList();
  await tick(10);
  assert.equal(h.page.refreshing, false);
  assert.equal(h.dialog.calls.length, 3, 'pending request consumes after tab refresh');
  assert.equal(h.inbox.pendingCount(), 0);
  assert.equal(h.calls.list, 2, 'no event loop or duplicate refresh from import confirmation');
});

test('desktop edit cancellation and save success trigger pending confirmation without overwriting input', async () => {
  const h = makeDesktop();
  h.page.pageAlive = true;
  await h.page.refreshStore(true);
  h.page.openEdit('existing');
  h.page.editingName = 'Modified name';
  h.page.editingDesc = 'unsaved desc';
  h.inbox.offer(externalUri(SUB_A));
  h.page.onExternalImport();
  await tick();
  assert.equal(h.dialog.calls.length, 0, 'edit must not be interrupted');
  assert.equal(h.page.editingName, 'Modified name');
  assert.equal(h.page.editingDesc, 'unsaved desc');
  assert.equal(h.inbox.pendingCount(), 1);
  let releaseDialog;
  h.dialog.handler = () => new Promise(resolve => { releaseDialog = resolve; });
  h.page.cancelEdit();
  await tick();
  assert.equal(h.page.editingUid, '');
  assert.equal(h.dialog.calls.length, 1, 'cancel edit rechecks pending import');
  assert.equal(h.calls.importFromUrl.length, 0);
  releaseDialog({ index: 1 });
  await tick();
  assert.equal(h.inbox.pendingCount(), 0);
  assert.equal(h.calls.importFromUrl.length, 0);

  h.page.openEdit('existing');
  h.page.editingName = 'Saved name';
  h.inbox.offer(externalUri(SUB_B));
  h.page.onExternalImport();
  await tick();
  assert.equal(h.dialog.calls.length, 1, 'second edit blocks while active');
  let releaseSaveDialog;
  h.dialog.handler = () => new Promise(resolve => { releaseSaveDialog = resolve; });
  await h.page.saveMetadata();
  await tick(10);
  assert.equal(h.calls.updateMetadata.length, 1);
  assert.equal(h.calls.updateMetadata[0].name, 'Saved name');
  assert.equal(h.page.editingUid, '');
  assert.equal(h.page.busy, '');
  assert.equal(h.dialog.calls.length, 2, 'successful save triggers pending confirmation');
  assert.equal(h.calls.importFromUrl.length, 0, 'external request waits for explicit decision');
  const shown = JSON.stringify(h.dialog.calls[1]);
  assert.equal(shown.includes('example.invalid'), true);
  assert.equal(shown.includes('secretB'), false);
  releaseSaveDialog({ index: 1 });
  await tick();
  assert.equal(h.inbox.pendingCount(), 0);
  assert.equal(h.calls.importFromUrl.length, 0);
});

test('desktop edit failure/abnormal disappear retains pending request and queued requests stay separate', async () => {
  const h = makeDesktop();
  h.page.pageAlive = true;
  await h.page.refreshStore(true);
  h.page.openEdit('existing');
  h.page.editingName = 'Will fail';
  h.setUpdateFailure(new Error('disk full'));
  h.inbox.offer(externalUri(SUB_A));
  h.page.onExternalImport();
  let releaseDialog;
  h.dialog.handler = () => new Promise(resolve => { releaseDialog = resolve; });
  await h.page.saveMetadata();
  await tick(5);
  assert.equal(h.calls.updateMetadata.length, 0);
  assert.equal(h.page.editingUid, 'existing', 'failed save keeps editor open');
  assert.equal(h.dialog.calls.length, 0, 'failed save while editing does not popup');
  assert.equal(h.inbox.pendingCount(), 1);
  h.page.aboutToDisappear();
  h.page.onExternalImport();
  await tick();
  assert.equal(h.dialog.calls.length, 0, 'disappeared page does not popup/consume');
  assert.equal(h.inbox.pendingCount(), 1);
  // Switching back unmounts the old ConfigPage and mounts a fresh one; inbox survives while editor state does not.
  h.setUpdateFailure(null);
  const fresh = makeDesktop(h.inbox);
  let releaseFreshDialog;
  fresh.dialog.handler = () => new Promise(resolve => { releaseFreshDialog = resolve; });
  fresh.page.aboutToAppear();
  await tick(10);
  assert.equal(fresh.dialog.calls.length, 1, 'reappearing page consumes retained request');
  releaseFreshDialog({ index: 1 });
  await tick();
  assert.equal(h.inbox.pendingCount(), 0);

  const q = makeDesktop();
  q.page.pageAlive = true;
  await q.page.refreshStore(true);
  q.inbox.offer(externalUri(SUB_A));
  q.inbox.offer(externalUri(NODE_B));
  const decisions = [
    async () => ({ index: 0 }), // desktop confirm is index 0
    async () => ({ index: 1 })  // cancel the node request
  ];
  q.dialog.handler = () => decisions.shift()();
  q.page.onExternalImport();
  await tick(40);
  assert.equal(q.dialog.calls.length, 2);
  assert.equal(q.calls.importFromUrl.length, 1);
  assert.equal(q.calls.importFromUrl[0].url, SUB_A);
  assert.equal(q.calls.importFromShareLinks.length, 0);
  assert.equal(q.calls.setCurrent, 0, 'desktop external import does not switch current profile');
  assert.equal(q.calls.connects, 0, 'desktop external import does not connect core');
  assert.equal(q.profiles.length, 2);
  assert.equal(q.inbox.pendingCount(), 0);
});

test('desktop duplicate requests show one dialog, unavailable dialog retains request, and manual drafts recheck after cancel', async () => {
  const h = makeDesktop();
  h.page.pageAlive = true;
  await h.page.refreshStore(true);
  h.inbox.offer(externalUri(SUB_A));
  h.inbox.offer(externalUri(SUB_A));
  let rejectFirstDialog;
  h.dialog.handler = () => new Promise((_resolve, reject) => { rejectFirstDialog = reject; });
  h.page.onExternalImport();
  h.page.onExternalImport();
  await tick();
  assert.equal(h.dialog.calls.length, 1, 'duplicate pending request and concurrent checks dedupe to one dialog');
  rejectFirstDialog(new Error('dialog unavailable'));
  await tick();
  assert.equal(h.inbox.pendingCount(), 1, 'unavailable dialog never consumes request');
  assert.equal(h.calls.importFromUrl.length, 0);
  h.dialog.handler = () => { throw new Error('dialog unavailable'); };
  h.page.onExternalImport();
  await tick();
  assert.equal(h.dialog.calls.length, 2);
  assert.equal(h.inbox.pendingCount(), 1, 'synchronous dialog failure never consumes request');
  assert.equal(h.calls.importFromUrl.length, 0);
  h.dialog.handler = async () => ({ index: 1 });
  h.page.onExternalImport();
  await tick(10);
  assert.equal(h.dialog.calls.length, 3);
  assert.equal(h.inbox.pendingCount(), 0);
  assert.equal(h.calls.importFromUrl.length, 0);

  h.page.ruleDraftUid = 'existing';
  h.inbox.offer(externalUri(SUB_B));
  h.page.onExternalImport();
  await tick();
  assert.equal(h.inbox.pendingCount(), 1, 'rule draft blocks import prompt');
  h.page.cancelRuleDraft();
  await tick(5);
  assert.equal(h.inbox.pendingCount(), 0, 'rule draft cancel rechecks pending import');
  assert.equal(h.calls.importFromUrl.length, 0);
});
