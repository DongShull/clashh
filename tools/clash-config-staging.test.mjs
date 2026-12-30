// P1-1 regression: staged configuration writes must deliver every UTF-8 byte exactly once.
// Uses real ConfigStaging/CoreSession/ClashVpnAbility/ProfileRepository/ProfileInput code with
// only file I/O, kernel RPC and network transport stubbed. No personal subscription is read.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';

const read = (name) => readFileSync(new URL('../entry/src/main/ets/' + name, import.meta.url), 'utf8');
const plain = (source) => stripTypeScriptTypes(source.replace(/^import[\s\S]*?;\n/gm, '').replace(/^@Concurrent\s*$/gm, '').replace(/\bexport /g, ''));
const run = (file, names, bindings = {}) => new Function(...Object.keys(bindings), plain(read(file)) + ';return {' + names.join(',') + '};')(...Object.values(bindings));

const RPC = { ValidConfig: 11, Load: 3, SetOptionState: 25 };
const MiB = 1024 * 1024;
const I18n = {
  t: (key, ...args) => args.length === 0 ? key : key + args.map((value) => String(value)).join(',')
};
const util = { TextDecoder: { create: () => ({ decodeToString: (value) => new TextDecoder().decode(value) }) } };
const parseYaml = JSON.parse;
const input = run('service/ProfileInput.ets',
  ['inspectSubscriptionUrl', 'inspectConfigContent', 'inspectConfigContentAsync', 'subscriptionResponseIssue', 'checkDownloadSize', 'parseContentLength'],
  { I18n, parseYaml, taskpool: { execute: async (fn, ...args) => fn(...args) } });
const model = run('service/ShareLinkModel.ets',
  ['shareGroupName', 'JsonNode', 'NameRegistry', 'SHARE_SCHEMES', 'decodeBase64Text', 'isTruthy', 'parseQuery', 'parseShareLink', 'quote', 'safeDecode', 'splitAlpn', 'toPort'],
  { I18n, util });
const parser = run('service/ShareLinkParser.ets', ['convertShareLinks', 'isShareLinkPayload'], { I18n, ...model });
const { parseSubscriptionQuota } = run('service/SubscriptionPolicy.ets', ['parseSubscriptionQuota']);

function createMemoryIo() {
  const files = new Map();
  const dirs = new Set(['/fixture']);
  const calls = { open: [], write: [], close: [], unlink: [], access: [], mkdir: [] };
  const active = new Map();
  let nextFd = 1;
  const state = { policy: () => undefined, failOpen: false };
  const fileIo = {
    OpenMode: { CREATE: 1, TRUNC: 2, WRITE_ONLY: 4 },
    access: async (path) => {
      calls.access.push(path);
      return files.has(path) || dirs.has(path);
    },
    mkdir: async (path) => {
      calls.mkdir.push(path);
      dirs.add(path);
    },
    open: async (path, mode) => {
      calls.open.push(path);
      if (state.failOpen) throw new Error('injected open failure');
      const fd = nextFd++;
      active.set(fd, path);
      if ((mode & fileIo.OpenMode.TRUNC) !== 0 || !files.has(path)) files.set(path, []);
      return { fd, path };
    },
    write: async (fd, buffer) => {
      calls.write.push(buffer);
      if (!active.has(fd)) throw new Error('unknown fd');
      if (!(buffer instanceof ArrayBuffer)) throw new Error('expected ArrayBuffer');
      const bytes = Buffer.from(buffer);
      const path = active.get(fd);
      const raw = await state.policy(bytes.length, calls.write.length - 1, bytes, path);
      const n = raw === undefined ? bytes.length : raw;
      if (typeof n === 'number' && Number.isFinite(n) && n > 0) {
        const accepted = Math.min(bytes.length, Math.floor(n));
        const chunks = files.get(path) ?? [];
        chunks.push(Buffer.from(bytes.subarray(0, accepted)));
        files.set(path, chunks);
      }
      return n;
    },
    close: async (file) => {
      calls.close.push(file.fd);
      active.delete(file.fd);
    },
    unlink: async (path) => {
      calls.unlink.push(path);
      files.delete(path);
    },
    readText: async (path) => {
      if (!files.has(path)) throw new Error('missing ' + path);
      return Buffer.concat(files.get(path)).toString('utf8');
    }
  };
  return {
    fileIo, calls, state,
    addFile: (path, data) => files.set(path, [Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(String(data), 'utf8')]),
    hasFile: (path) => files.has(path),
    bytes: (path) => {
      const chunks = files.get(path);
      if (!chunks) throw new Error('missing ' + path);
      return Buffer.concat(chunks);
    },
    text: (path) => {
      const chunks = files.get(path);
      if (!chunks) throw new Error('missing ' + path);
      return Buffer.concat(chunks).toString('utf8');
    },
    listing: (dir = '/fixture/config-staging') => [...files.keys()].filter((path) => path.startsWith(dir + '/')).sort()
  };
}

function loadStaging(io) {
  return run('service/ConfigStaging.ets',
    ['CONFIG_STAGING_THRESHOLD', 'isValidConfigStagingToken', 'writeConfigStagingFile', 'deleteConfigStagingFile'],
    { fileIo: io.fileIo });
}

const OTHER_TOKEN = 'a'.repeat(32);
const OTHER_PATH = '/fixture/config-staging/' + OTHER_TOKEN + '.json';
const OTHER_BYTES = Buffer.from('other-owner-staging-节点', 'utf8');

function seedOther(io) {
  io.addFile(OTHER_PATH, OTHER_BYTES);
  return OTHER_PATH;
}

function assertOnlyOther(io, label) {
  assert.deepEqual(io.listing(), [OTHER_PATH], label + ': only the pre-existing staging file remains');
  assert.ok(io.bytes(OTHER_PATH).equals(OTHER_BYTES), label + ': pre-existing staging bytes untouched');
}

const MAIN_PAYLOAD = JSON.stringify({
  config: 'proxies:\n  - name: "节点🚀一"\n    type: direct\n    note: "中文引号“”与ASCII引号\\" 以及反斜杠\\\\与转义\\n\\u4e2d"\nrules:\n  - MATCH,DIRECT\n',
  extra: '表情😀🎉与€é和组合字符e\u0301'
}, null, 2);

function createCoreHarness(options) {
  const io = options.io;
  const staging = options.staging ?? loadStaging(io);
  const calls = [];
  const connectorCalls = [];
  let connected = options.connected === true;
  const handler = options.handler ?? (() => { throw new Error('unexpected kernel RPC'); });
  const client = {
    getState: () => {
      calls.push('getState');
      if (options.getStateError) throw options.getStateError;
      return connected ? 1 : 0;
    },
    connect: async (context) => {
      calls.push('connect');
      if (options.connectError) throw options.connectError;
      connected = true;
    },
    request: async (method, params, timeout) => {
      calls.push({ method, params, timeout });
      return handler(method, params, timeout);
    }
  };
  const connector = async (currentClient, context) => {
    connectorCalls.push({ context });
    if (options.connectorError) throw options.connectorError;
    await currentClient.connect(context);
  };
  const funcs = new Function(
    'ClashClient', 'ClashClientState', 'I18n', 'RpcMethod', 'isProfileRestoreInProgress',
    'tryAcquireProfileLease', 'releaseProfileLease', 'ownsProfileLease', 'vpnExtension',
    'CONFIG_STAGING_THRESHOLD', 'writeConfigStagingFile', 'deleteConfigStagingFile',
    plain(read('service/CoreSession.ets')) + ';return {validateConfigInCore,setCorePreviewConnector};'
  )(
    { getInstance: () => client }, { Connected: 1 }, { t: (key) => key }, RPC,
    () => options.restoreInProgress === true, () => 1, () => {}, () => options.ownsLease !== false,
    {
      startVpnExtensionAbility: async (want) => {
        calls.push({ startPreview: want });
        if (options.startError) throw options.startError;
      }
    },
    options.threshold ?? 200000, staging.writeConfigStagingFile, staging.deleteConfigStagingFile
  );
  funcs.setCorePreviewConnector(options.mode === 'desktop' ? connector : null);
  return { ...funcs, calls, connectorCalls, client, staging };
}

function createVpnFixture(io, staging, threshold = staging.CONFIG_STAGING_THRESHOLD) {
  const effects = { updates: [], dns: [], laps: [] };
  let updateHandler = async () => '{"status":"valid"}';
  const updateConfig = async (raw) => {
    effects.updates.push(raw);
    return updateHandler(raw);
  };
  const optionsSignature = (state) => JSON.stringify([state.mode ?? '', state.mixedPort ?? 0, state.domesticDirect !== false, state.mtu ?? 1400]);
  const updateDns = async (dns) => { effects.dns.push(dns); };
  class ClashVpnService {
    constructor(context) { this.context = context; }
  }
  class VpnMutationQueue {}
  class MonthlyTrafficRecorder {
    constructor(context) { this.context = context; }
  }
  const source = read('entryability/ClashVpnAbility.ets');
  const start = source.indexOf('export class ClashVpnServiceImpl');
  assert.ok(start >= 0, 'production ClashVpnServiceImpl class must exist');
  const Ability = new Function(
    'ClashVpnService', 'VpnMutationQueue', 'MonthlyTrafficRecorder', 'getRuntimeIdentity', 'hilog', 'TAG',
    'I18n', 'RpcMethod', 'deviceInfo', 'updateDns',
    'CONFIG_STAGING_THRESHOLD', 'writeConfigStagingFile', 'deleteConfigStagingFile', 'updateConfig',
    'optionsSignature', 'localizeCoreError',
    plain(source.slice(start)) + ';return ClashVpnServiceImpl;'
  )(
    ClashVpnService, VpnMutationQueue, MonthlyTrafficRecorder, () => '',
    { info: () => {}, warn: () => {}, error: () => {} }, 'ClashVpnAbility', I18n, RPC,
    { get deviceType() { return '2in1'; } }, updateDns,
    threshold, staging.writeConfigStagingFile, staging.deleteConfigStagingFile, updateConfig,
    optionsSignature, (message) => message
  );
  const ability = new Ability({ filesDir: '/fixture' });
  Object.assign(ability, {
    coreInitialized: true, loadedProfileId: 'A', loadedConfigVersion: 'v1', configRevision: 1,
    loadedRuntimeToken: 'tokA',
    optionState: { mode: 'rule', mixedPort: 7890, dns: 'dns://fixture', domesticDirect: false, mtu: 1400 },
    appliedDnsOverride: 'old-dns', running: false
  });
  return {
    ability, effects, optionsSignature,
    setUpdateHandler: (fn) => { updateHandler = fn; }
  };
}

function createHttpFixture() {
  const net = { body: '', status: 200, networkError: undefined, requests: [] };
  const http = {
    RequestMethod: { GET: 'GET' },
    createHttp: () => {
      const events = new Map();
      net.requests.push(events);
      return {
        on: (name, fn) => events.set(name, fn),
        destroy: () => {},
        requestInStream: async () => {
          if (net.networkError) throw net.networkError;
          events.get('headersReceive')?.({ 'subscription-userinfo': 'upload=0;download=0;total=1024;expire=2000000000' });
          const bytes = new TextEncoder().encode(net.body);
          events.get('dataReceive')?.(bytes.buffer);
          return net.status;
        }
      };
    }
  };
  return Object.assign(net, { http });
}

const OLD_CONTENT = JSON.stringify({ proxies: [{ name: 'old-node', type: 'direct' }], rules: ['MATCH,DIRECT'] }, null, 2);
const Q_CONTENT = JSON.stringify({ proxies: [{ name: 'q-node', type: 'direct' }], rules: ['MATCH,DIRECT'] }, null, 2);

function createRepositoryFixture({ io, staging, core, net }) {
  const target = '/fixture/profiles/p.yaml';
  const qTarget = '/fixture/profiles/q.yaml';
  const files = new Map([[target, OLD_CONTENT], [qTarget, Q_CONTENT]]);
  let store = {
    profiles: [
      { uid: 'p', type: 'remote', url: 'https://fixture.invalid/p', name: 'P', updated: 1 },
      { uid: 'q', type: 'local', name: 'Q', updated: 1 }
    ],
    current: 'q'
  };
  const events = { validates: [], loads: [], writes: [], saves: [], operations: [] };
  const app = new Map();
  let saved;
  let nextDownload = OLD_CONTENT;
  const AppStorage = { get: (key) => app.get(key), setOrCreate: (key, value) => app.set(key, value) };
  const repoFileIo = {
    readText: async (path) => {
      if (!files.has(path)) throw new Error('missing ' + path);
      return files.get(path);
    },
    unlink: async (path) => { files.delete(path); }
  };
  const Queue = class { async run(fn) { return await fn(); } };
  const lease = { tryAcquireProfileLease: () => 1, ownsProfileLease: () => true, releaseProfileLease: () => {} };
  const Repo = new Function(
    'lease', 'ProfileOperationQueue', 'I18n', 'ProfileType', 'fileIo', 'ensureCoreProfile', 'isProfileRestoreInProgress',
    'inspectSubscriptionUrl', 'validateConfigInCore', 'profileContentKey', 'AppStorage', 'inspectConfigContentAsync',
    'util', 'http', 'parseSubscriptionQuota', 'inspectConfigContent', 'subscriptionResponseIssue',
    'checkDownloadSize', 'parseContentLength', 'convertShareLinks', 'isShareLinkPayload', 'sanitizeLogPayload',
    'const tryAcquireProfileLease=lease.tryAcquireProfileLease;const ownsProfileLease=lease.ownsProfileLease;const releaseProfileLease=lease.releaseProfileLease;' +
      plain(read('service/ProfileRepository.ets')) + ';return ProfileRepository;'
  )(
    lease, Queue, I18n, { Remote: 'remote', Local: 'local' }, repoFileIo,
    async (...args) => { events.loads.push(args); events.operations.push('Load'); },
    () => false,
    (url) => input.inspectSubscriptionUrl(url),
    async (...args) => { events.validates.push(args); return core.validateConfigInCore(...args); },
    async (uid, content) => 'ver-' + uid + '-' + content.length,
    AppStorage,
    input.inspectConfigContentAsync,
    util, net.http, parseSubscriptionQuota, input.inspectConfigContent, input.subscriptionResponseIssue,
    input.checkDownloadSize, input.parseContentLength, parser.convertShareLinks, parser.isShareLinkPayload,
    (message) => 'sanitized'
  );
  const repository = new Repo({ filesDir: '/fixture', applicationInfo: { name: 'com.example.clashh' } });
  repository.newUid = () => 'import-new';
  repository.listInternal = async () => structuredClone({ profiles: store.profiles, current: store.current });
  repository.ensureSubscriptionUrl = () => {};
  repository.saveNewProfile = async (profile, content) => {
    saved = { profile, content };
    events.saves.push('saveNewProfile');
  };
  repository.exists = async (path) => files.has(path);
  repository.readTextIfExists = async (path) => files.get(path);
  repository.writeText = async (path, value) => {
    events.writes.push(path);
    files.set(path, value);
  };
  repository.removeQuietly = async (path) => { files.delete(path); };
  repository.writeProfileContent = async (uid, content) => {
    events.writes.push('primary:' + uid);
    files.set(uid === 'p' ? target : qTarget, content);
  };
  repository.saveIndex = async (next) => {
    events.operations.push('saveIndex');
    events.saves.push(structuredClone(next));
    store = structuredClone(next);
  };
  function seedRescue(uid = 'p') {
    const base = '/fixture/profiles/' + uid + '.yaml';
    files.set(base + '.last-good', 'older-good-节点');
    files.set(base + '.last-good.commit', 'commit-1');
    files.set(base + '.last-good.applied', files.get(base));
    store.profiles.find((profile) => profile.uid === uid).updateCommitId = 'commit-1';
  }
  function useFakeDownload(value) {
    nextDownload = value;
    repository.download = async (...args) => {
      events.operations.push('Download');
      events.downloadArgs = args;
      return nextDownload;
    };
  }
  return {
    repository, files, events, app, target, qTarget, seedRescue, useFakeDownload,
    saved: () => saved,
    get store() { return store; }
  };
}

function makeSizedConfig(totalBytes) {
  const prefix = '{"proxies":[{"name":"bulk","type":"direct"}],"rules":["MATCH,DIRECT"],"padding":"';
  const suffix = '"}';
  const padding = totalBytes - Buffer.byteLength(prefix) - Buffer.byteLength(suffix);
  assert.ok(padding > 0);
  const content = prefix + 'a'.repeat(padding) + suffix;
  assert.equal(Buffer.byteLength(content, 'utf8'), totalBytes);
  return content;
}

test('staging writes every raw UTF-8 byte across consecutive short writes at multi-byte boundaries', async () => {
  const io = createMemoryIo();
  seedOther(io);
  const staging = loadStaging(io);
  const expected = Buffer.from(MAIN_PAYLOAD, 'utf8');
  const marker = '节点🚀一';
  const markerStart = expected.indexOf(Buffer.from(marker, 'utf8'));
  assert.ok(markerStart > 0);
  const markerLength = Buffer.byteLength(marker, 'utf8');
  const cuts = [];
  for (let index = 1; index < markerLength; index++) cuts.push(markerStart + index);
  const pattern = [1, 1, 2, 1, 3, 7, 1, 32, 5, 1, 257, 2];
  let writtenTotal = 0;
  let cutIndex = 0;
  let patternIndex = 0;
  io.state.policy = (partLength) => {
    const end = writtenTotal + partLength;
    while (cutIndex < cuts.length && cuts[cutIndex] <= writtenTotal) cutIndex++;
    if (cutIndex < cuts.length && cuts[cutIndex] < end) {
      const n = cuts[cutIndex] - writtenTotal;
      cutIndex++;
      writtenTotal += n;
      return n;
    }
    if (cutIndex < cuts.length && cuts[cutIndex] === end) cutIndex++;
    const n = Math.min(partLength, pattern[patternIndex++ % pattern.length]);
    writtenTotal += n;
    return n;
  };
  const token = await staging.writeConfigStagingFile('/fixture', MAIN_PAYLOAD);
  assert.match(token, /^[0-9a-f]{32}$/);
  assert.equal(staging.isValidConfigStagingToken(token), true);
  assert.equal(cutIndex, cuts.length, 'every byte boundary inside the multi-byte sample was exercised');
  assert.ok(io.calls.write.length > cuts.length);
  assert.ok(io.calls.write.every((buffer) => buffer instanceof ArrayBuffer));
  assert.equal(new Set(io.calls.write).size, io.calls.write.length, 'each write receives an independent ArrayBuffer');
  const actual = io.bytes('/fixture/config-staging/' + token + '.json');
  assert.ok(actual.equals(expected), 'staged bytes match TextEncoder/Buffer UTF-8 output exactly');
  assert.equal(new TextDecoder().decode(actual), MAIN_PAYLOAD);
  assert.deepEqual(io.listing(), [OTHER_PATH, '/fixture/config-staging/' + token + '.json'].sort());
  assert.ok(io.bytes(OTHER_PATH).equals(OTHER_BYTES), 'successful write: pre-existing staging bytes untouched');
  assert.equal(io.calls.open.length, 1);
  assert.equal(io.calls.close.length, 1);
  assert.equal(io.calls.unlink.length, 0);

  const loneIo = createMemoryIo();
  const loneStaging = loadStaging(loneIo);
  const lone = 'A\ud800B\udc00C🚀';
  const loneToken = await loneStaging.writeConfigStagingFile('/fixture', lone);
  assert.ok(loneIo.bytes('/fixture/config-staging/' + loneToken + '.json').equals(Buffer.from(lone, 'utf8')));
});

test('staging skips an existing token without overwriting its owner and covers the 1 MiB crossing', async () => {
  const io = createMemoryIo();
  const staging = loadStaging(io);
  const existing = '12345678000000018000000080000000';
  const existingPath = '/fixture/config-staging/' + existing + '.json';
  io.addFile(existingPath, 'existing-owner');
  const realNow = Date.now;
  const realRandom = Math.random;
  Date.now = () => 0x12345678;
  Math.random = () => 0.5;
  try {
    const token = await staging.writeConfigStagingFile('/fixture', MAIN_PAYLOAD);
    assert.equal(token, '12345678000000028000000080000000');
    assert.equal(io.text(existingPath), 'existing-owner');
    assert.ok(io.bytes('/fixture/config-staging/' + token + '.json').equals(Buffer.from(MAIN_PAYLOAD, 'utf8')));
    assert.deepEqual(io.listing(), [existingPath, '/fixture/config-staging/' + token + '.json'].sort());
    await staging.deleteConfigStagingFile('/fixture', token);
    assert.equal(io.text(existingPath), 'existing-owner');
    assert.deepEqual(io.listing(), [existingPath]);
  } finally {
    Date.now = realNow;
    Math.random = realRandom;
  }
  // A deterministic scalar byte allowance makes the 256 KiB copy chunk cross the 1 MiB boundary.
  const bigIo = createMemoryIo();
  const bigStaging = loadStaging(bigIo);
  bigIo.state.policy = (length) => Math.min(length, 263000);
  const bigPayload = JSON.stringify({ config: '节点🚀"' + 'a'.repeat(1050000) });
  const bigToken = await bigStaging.writeConfigStagingFile('/fixture', bigPayload);
  assert.ok(bigIo.bytes('/fixture/config-staging/' + bigToken + '.json').equals(Buffer.from(bigPayload, 'utf8')));
});

test('staging rejects zero/invalid progress and exceptions with generic errors, cleaning only its own token', async () => {
  const cases = [
    { label: 'zero progress after partial write', policy: (length, index) => index === 0 ? 5 : 0, writes: 2 },
    { label: 'zero progress immediately', policy: () => 0, writes: 1 },
    { label: 'negative progress', policy: (length, index) => index === 0 ? 5 : -2, writes: 2 },
    { label: 'NaN progress', policy: (length, index) => index === 0 ? 5 : NaN, writes: 2 },
    { label: 'Infinity progress', policy: (length, index) => index === 0 ? 5 : Infinity, writes: 2 },
    { label: 'fractional progress', policy: (length, index) => index === 0 ? 5 : 1.5, writes: 2 },
    { label: 'string progress', policy: (length, index) => index === 0 ? 5 : '3', writes: 2 },
    { label: 'oversized progress', policy: (length) => length + 1, writes: 1 },
    { label: 'write throws before progress', policy: () => { throw new Error('disk secret 节点'); }, writes: 1 },
    { label: 'write throws after partial progress', policy: (length, index) => { if (index === 0) return 5; throw new Error('disk secret 节点'); }, writes: 2 },
    { label: 'open throws', failOpen: true, writes: 0 }
  ];
  for (const item of cases) {
    const io = createMemoryIo();
    seedOther(io);
    const staging = loadStaging(io);
    if (item.failOpen) io.state.failOpen = true;
    else io.state.policy = item.policy;
    await assert.rejects(staging.writeConfigStagingFile('/fixture', MAIN_PAYLOAD), (error) => {
      assert.equal(error.message, 'CONFIG_STAGING_WRITE_FAILED', item.label);
      return true;
    }, item.label);
    assert.equal(io.calls.write.length, item.writes, item.label + ': write attempts');
    assert.equal(io.calls.open.length, 1, item.label + ': opened once');
    assert.equal(io.calls.close.length, item.failOpen ? 0 : 1, item.label + ': fd closed');
    if (item.failOpen) {
      assert.equal(io.calls.unlink.length, 0, item.label + ': never opened so never unlinked');
    } else {
      assert.equal(io.calls.unlink.length, 1, item.label + ': own partial token unlinked once');
      assert.match(io.calls.unlink[0], /^\/fixture\/config-staging\/[0-9a-f]{32}\.json$/);
    }
    assertOnlyOther(io, item.label);
  }
  const io = createMemoryIo();
  seedOther(io);
  const staging = loadStaging(io);
  const before = io.calls.access.length;
  await assert.rejects(staging.writeConfigStagingFile('', MAIN_PAYLOAD), /CONFIG_STAGING_UNAVAILABLE/);
  await assert.rejects(staging.writeConfigStagingFile('/fixture', undefined), /CONFIG_STAGING_UNAVAILABLE/);
  assert.equal(io.calls.access.length, before, 'invalid arguments never touch the filesystem');
  await staging.deleteConfigStagingFile('/fixture', '../' + OTHER_TOKEN);
  await staging.deleteConfigStagingFile('/fixture', OTHER_TOKEN.toUpperCase());
  await staging.deleteConfigStagingFile('/fixture', OTHER_TOKEN.slice(0, 31));
  await staging.deleteConfigStagingFile('', OTHER_TOKEN);
  assert.equal(io.calls.unlink.length, 0);
  assertOnlyOther(io, 'cleanup contract');
});

test('CoreSession phone and desktop cold starts validate staged bytes, then delete only the current token', async () => {
  const content = JSON.stringify({
    proxies: [
      { name: '节点🚀“引号”\\n转义', type: 'direct', server: 'fixture.invalid' },
      { name: 'emoji😀🎉', type: 'direct', server: 'fixture.invalid' }
    ],
    'proxy-groups': [{ name: '策略组', type: 'select', proxies: ['节点🚀“引号”\\n转义', 'emoji😀🎉'] }],
    rules: ['MATCH,策略组']
  }, null, 2);
  const expected = Buffer.from(content, 'utf8');
  for (const mode of ['phone', 'desktop']) {
    const io = createMemoryIo();
    seedOther(io);
    const staging = loadStaging(io);
    io.state.policy = (length, index) => index === 0 ? Math.min(length, 7) : (index === 1 ? Math.min(length, 2) : length);
    const observations = [];
    const core = createCoreHarness({
      io, staging, mode, threshold: 64,
      handler: (method, params, timeout) => {
        assert.equal(method, RPC.ValidConfig);
        assert.equal(timeout, 30000);
        const envelope = JSON.parse(params[0]);
        assert.deepEqual(Object.keys(envelope).sort(), ['configVersion', 'contentStaging', 'profileId']);
        assert.equal('content' in envelope, false, 'staged envelope must not inline content');
        assert.equal(envelope.profileId, 'p');
        assert.equal(envelope.configVersion, 'v2');
        assert.match(envelope.contentStaging, /^[0-9a-f]{32}$/);
        const staged = io.bytes('/fixture/config-staging/' + envelope.contentStaging + '.json');
        assert.ok(staged.equals(expected), mode + ': staged content bytes exact');
        observations.push(envelope);
        return '{"status":"valid"}';
      }
    });
    const context = { filesDir: '/fixture', applicationInfo: { name: 'com.example.clashh' } };
    const verdict = await core.validateConfigInCore(context, content, 'p', 'v2', 0, false);
    assert.deepEqual(verdict, { valid: true, errorKind: '', message: '', transient: false }, mode);
    assert.equal(observations.length, 1);
    const kinds = core.calls.map((call) => typeof call === 'string' ? call : ('startPreview' in call ? 'startPreview' : 'rpc'));
    if (mode === 'phone') {
      assert.deepEqual(kinds, ['getState', 'startPreview', 'connect', 'rpc']);
      const want = core.calls.find((call) => typeof call === 'object' && 'startPreview' in call).startPreview;
      assert.equal(want.abilityName, 'ClashVpnAbility');
      assert.equal(want.bundleName, 'com.example.clashh');
      assert.equal(want.parameters.previewOnly, true);
      assert.equal(typeof want.parameters.requestId, 'number');
      assert.deepEqual(core.connectorCalls, []);
    } else {
      assert.deepEqual(kinds, ['getState', 'connect', 'rpc']);
      assert.equal(core.connectorCalls.length, 1);
      assert.equal(core.connectorCalls[0].context, context);
    }
    const rpc = core.calls.find((call) => typeof call === 'object' && 'method' in call);
    assert.equal(rpc.method, RPC.ValidConfig);
    assert.equal(core.calls.some((call) => typeof call === 'object' && call.method === RPC.Load), false);
    assert.equal(io.calls.open.length, 1);
    assert.ok(io.calls.write.length >= 3, mode + ': exercised multiple staged writes');
    assert.match(io.calls.unlink[0], /^\/fixture\/config-staging\/[0-9a-f]{32}\.json$/);
    assertOnlyOther(io, mode + ' validation');
  }
});

test('CoreSession rejects unavailable preview hosts and short-write failures without RPC or collateral cleanup', async () => {
  const content = JSON.stringify({ proxies: [{ name: '节点🚀', type: 'direct' }], padding: 'x'.repeat(300) });
  const unavailableCases = [
    { label: 'phone preview start denied', mode: 'phone', options: { startError: new Error('system dialog denied') } },
    { label: 'phone preview connection failed', mode: 'phone', options: { connectError: new Error('socket refused') }, connectError: true },
    { label: 'desktop connector unavailable', mode: 'desktop', options: { connectorError: new Error('host missing') } },
    { label: 'state query failed', mode: 'phone', options: { getStateError: new Error('ipc down') } }
  ];
  for (const item of unavailableCases) {
    const io = createMemoryIo();
    seedOther(io);
    const staging = loadStaging(io);
    const core = createCoreHarness({ io, staging, mode: item.mode, threshold: 64, handler: () => '{"status":"valid"}', ...item.options });
    const context = { filesDir: '/fixture', applicationInfo: { name: 'com.example.clashh' } };
    const verdict = await core.validateConfigInCore(context, content, 'p', 'v1');
    assert.deepEqual(verdict, { valid: false, errorKind: 'core_unavailable', message: 'logs_core_unavailable', transient: true }, item.label);
    assert.equal(core.calls.some((call) => typeof call === 'object' && 'method' in call), false, item.label + ': no kernel RPC');
    assert.equal(io.calls.open.length, 0, item.label + ': no staging write');
    assertOnlyOther(io, item.label);
  }
  {
    const io = createMemoryIo();
    seedOther(io);
    const staging = loadStaging(io);
    const core = createCoreHarness({ io, staging, mode: 'phone', threshold: 64, connected: true, handler: () => '{"status":"valid"}' });
    const verdict = await core.validateConfigInCore({ filesDir: '', applicationInfo: { name: 'com.example.clashh' } }, content, 'p', 'v1');
    assert.deepEqual(verdict, { valid: false, errorKind: 'core_unavailable', message: 'CONFIG_STAGING_UNAVAILABLE', transient: true });
    assert.equal(io.calls.open.length, 0);
    assertOnlyOther(io, 'missing homeDir');
  }
  const failurePolicies = [
    { label: 'zero progress', policy: (length, index) => index === 0 ? 7 : 0, writes: 2 },
    { label: 'throw after partial', policy: (length, index) => { if (index === 0) return 5; throw new Error('disk secret 节点'); }, writes: 2 }
  ];
  for (const item of failurePolicies) {
    const io = createMemoryIo();
    seedOther(io);
    const staging = loadStaging(io);
    io.state.policy = item.policy;
    let rpcCalls = 0;
    const core = createCoreHarness({
      io, staging, mode: 'phone', threshold: 64,
      handler: () => { rpcCalls++; return '{"status":"valid"}'; }
    });
    const verdict = await core.validateConfigInCore({ filesDir: '/fixture', applicationInfo: { name: 'com.example.clashh' } }, content, 'p', 'v1');
    assert.deepEqual(verdict, { valid: false, errorKind: 'core_unavailable', message: 'CONFIG_STAGING_WRITE_FAILED', transient: true }, item.label);
    assert.equal(rpcCalls, 0, item.label + ': invalid staged data must never reach kernel');
    assert.equal(io.calls.write.length, item.writes);
    assert.equal(io.calls.close.length, 1);
    assert.equal(io.calls.unlink.length, 1);
    assert.match(io.calls.unlink[0], /^\/fixture\/config-staging\/[0-9a-f]{32}\.json$/);
    assert.equal(JSON.stringify(verdict).includes('节点'), false);
    assertOnlyOther(io, item.label);
  }
});

test('ClashVpnAbility stages the complete UpdateConfigRequest for the native kernel and preserves exact bytes', async () => {
  const rawConfig = [
    'proxies:',
    '  - name: "节点🚀一"',
    '    type: direct',
    '    note: "引号\\"与反斜杠\\\\与转义\\n以及😀🎉和“中文引号”"',
    'rules:',
    '  - MATCH,DIRECT',
    ''
  ].join('\n');
  const request = {
    config: rawConfig,
    mode: 'rule',
    dns: 'dns://fixture',
    'profile-id': 'p',
    'config-version': 'ver-2',
    'config-revision': 2,
    params: { mixedPort: 7890 }
  };
  const encodedRequest = JSON.stringify(request);
  assert.ok(encodedRequest.length > 64);
  const expected = Buffer.from(encodedRequest, 'utf8');
  const io = createMemoryIo();
  seedOther(io);
  const staging = loadStaging(io);
  const marker = Buffer.from('节点', 'utf8');
  const cutAt = expected.indexOf(marker) + 1;
  assert.ok(cutAt > 1);
  io.state.policy = (length, index) => index === 0 ? Math.min(length, cutAt) : Math.min(length, 131);
  const vpn = createVpnFixture(io, staging, 64);
  const observations = [];
  vpn.setUpdateHandler(async (nativeRequest) => {
    const envelope = JSON.parse(nativeRequest);
    assert.deepEqual(Object.keys(envelope), ['configStaging']);
    const path = '/fixture/config-staging/' + envelope.configStaging + '.json';
    assert.ok(io.hasFile(path), 'staged request exists while native update runs');
    const bytes = io.bytes(path);
    assert.ok(bytes.equals(expected), 'native update receives exact staged UpdateConfigRequest bytes');
    observations.push({ envelope, bytes });
    return '{"status":"valid"}';
  });
  const result = await vpn.ability.applyLoadedConfig(encodedRequest, 'p', 'rule', (label) => vpn.effects.laps.push(label), false, undefined, 'ver-2', 2);
  assert.equal(result, '{"status":"ok"}');
  assert.equal(observations.length, 1);
  assert.equal(vpn.effects.updates.length, 1);
  assert.deepEqual(Object.keys(JSON.parse(vpn.effects.updates[0])), ['configStaging']);
  assert.deepEqual(JSON.parse(observations[0].bytes.toString('utf8')), request);
  assert.deepEqual(vpn.effects.laps, ['nativeUpdate']);
  assert.deepEqual(vpn.effects.dns, ['dns://fixture']);
  assert.equal(vpn.ability.appliedConfigRequest, encodedRequest);
  assert.equal(vpn.ability.loadedProfileId, 'p');
  assert.equal(vpn.ability.loadedConfigVersion, 'ver-2');
  assert.equal(vpn.ability.configRevision, 2);
  assert.equal(vpn.ability.appliedDnsOverride, 'dns://fixture');
  assert.equal(vpn.ability.loadedOptionsSig, vpn.optionsSignature(vpn.ability.optionState));
  assert.match(io.calls.unlink[0], /^\/fixture\/config-staging\/[0-9a-f]{32}\.json$/);
  assertOnlyOther(io, 'native update success');
});

test('ClashVpnAbility failure paths never apply partial bytes and delete only the current staged token', async () => {
  const request = {
    config: 'proxies:\n  - name: "节点🚀一"\n    note: "引号\\"反斜杠\\\\转义\\n😀"\nrules:\n  - MATCH,DIRECT\n',
    'profile-id': 'p',
    'config-version': 'ver-fail',
    'config-revision': 7,
    params: { mixedPort: 7890, dns: 'dns://fixture' }
  };
  const encodedRequest = JSON.stringify(request);
  assert.ok(encodedRequest.length > 64);
  const expected = Buffer.from(encodedRequest, 'utf8');
  const cases = [
    { label: 'short write zero progress', policy: (length, index) => index === 0 ? 5 : 0, stageWrites: 2, updateCalls: 0 },
    { label: 'short write throws mid-file', policy: (length, index) => { if (index === 0) return 5; throw new Error('disk secret 节点'); }, stageWrites: 2, updateCalls: 0 },
    { label: 'kernel reports invalid staged config', policy: () => undefined, stageWrites: 1, updateCalls: 1, kernel: '{"status":"invalid","error":"parser rejected"}' },
    { label: 'native update throws', policy: () => undefined, stageWrites: 1, updateCalls: 1, throwUpdate: new Error('native update transport failed') }
  ];
  for (const item of cases) {
    const io = createMemoryIo();
    seedOther(io);
    const staging = loadStaging(io);
    io.state.policy = item.policy;
    const vpn = createVpnFixture(io, staging, 64);
    const beforeOption = vpn.ability.optionState;
    let observedBytes = null;
    if (item.kernel || item.throwUpdate) {
      vpn.setUpdateHandler(async (nativeRequest) => {
        const envelope = JSON.parse(nativeRequest);
        assert.deepEqual(Object.keys(envelope), ['configStaging']);
        observedBytes = io.bytes('/fixture/config-staging/' + envelope.configStaging + '.json');
        if (item.throwUpdate) throw item.throwUpdate;
        return item.kernel;
      });
    }
    await assert.rejects(vpn.ability.applyLoadedConfig(encodedRequest, 'p', 'rule', () => {}, false, undefined, 'ver-fail', 7), (error) => {
      if (item.probeOnly) return true;
      if (item.kernel) assert.match(error.message, /vpn_profile_load_failed/);
      else if (item.throwUpdate) assert.equal(error.message, 'native update transport failed');
      else assert.equal(error.message, 'CONFIG_STAGING_WRITE_FAILED');
      return true;
    }, item.label);
    assert.equal(vpn.effects.updates.length, item.updateCalls, item.label + ': native calls');
    if (observedBytes) assert.ok(observedBytes.equals(expected), item.label + ': complete staged bytes handed to native');
    assert.equal(vpn.ability.loadedProfileId, 'A');
    assert.equal(vpn.ability.loadedConfigVersion, 'v1');
    assert.equal(vpn.ability.configRevision, 1);
    assert.equal(vpn.ability.loadedRuntimeToken, 'tokA');
    assert.equal(vpn.ability.appliedDnsOverride, 'old-dns');
    assert.equal(vpn.ability.optionState, beforeOption);
    assert.equal(vpn.ability.appliedConfigRequest, '', item.label + ': applied request untouched');
    assert.deepEqual(vpn.effects.dns, []);
    assert.deepEqual(vpn.effects.laps, []);
    if (item.updateCalls === 0) assert.equal(io.calls.open.length, 1);
    else assert.equal(io.calls.open.length, 1);
    assert.match(io.calls.unlink[0], /^\/fixture\/config-staging\/[0-9a-f]{32}\.json$/);
    assertOnlyOther(io, item.label);
  }
});

test('repository import accepts 1.1, 8.1 and 9.99 MiB configs after real staged kernel validation', async () => {
  for (const sizeMiB of [1.1, 8.1, 9.99]) {
    const size = Math.round(sizeMiB * MiB);
    const content = makeSizedConfig(size);
    const expected = Buffer.from(content, 'utf8');
    const io = createMemoryIo();
    seedOther(io);
    const staging = loadStaging(io);
    io.state.policy = (length, index) => index === 0 ? Math.min(length, 4097) : length;
    let validationCount = 0;
    const core = createCoreHarness({
      io, staging, mode: 'phone', threshold: 64,
      handler: (method, params, timeout) => {
        assert.equal(method, RPC.ValidConfig);
        assert.equal(timeout, 30000);
        const envelope = JSON.parse(params[0]);
        assert.deepEqual(Object.keys(envelope).sort(), ['configVersion', 'contentStaging', 'profileId']);
        assert.equal(envelope.profileId, 'import-' + String(sizeMiB).replace('.', '_'));
        assert.equal(envelope.configVersion, '');
        assert.equal('content' in envelope, false);
        const staged = io.bytes('/fixture/config-staging/' + envelope.contentStaging + '.json');
        assert.ok(staged.equals(expected), sizeMiB + ' MiB staged bytes exact');
        validationCount++;
        return '{"status":"valid"}';
      }
    });
    const net = createHttpFixture();
    net.body = content;
    const repo = createRepositoryFixture({ io, staging, core, net });
    const uid = 'import-' + String(sizeMiB).replace('.', '_');
    repo.repository.newUid = () => uid;
    const profile = await repo.repository.importFromUrlInternal('https://fixture.invalid/sub/synthetic');
    assert.equal(profile.uid, uid);
    assert.equal(profile.extra.total, 1024);
    assert.equal(repo.saved().profile.uid, uid);
    assert.equal(repo.saved().content, content);
    assert.equal(repo.saved().content.length, size);
    assert.equal(validationCount, 1, sizeMiB + ' MiB: one kernel validation');
    assert.equal(net.requests.length, 1);
    assert.equal(core.calls.some((call) => typeof call === 'object' && 'method' in call && call.method === RPC.Load), false);
    assert.equal(io.calls.open.length, 1);
    assert.ok(io.calls.write.length > 1, sizeMiB + ' MiB: multiple staged writes');
    assert.ok(io.calls.write.every((buffer) => buffer instanceof ArrayBuffer));
    assert.equal(new Set(io.calls.write).size, io.calls.write.length);
    assert.match(io.calls.unlink[0], /^\/fixture\/config-staging\/[0-9a-f]{32}\.json$/);
    assertOnlyOther(io, sizeMiB + ' MiB import');
  }
});

test('repository import rejects 10.01 MiB before staging, kernel validation, or saving', async () => {
  const size = Math.round(10.01 * MiB);
  const content = makeSizedConfig(size);
  assert.ok(size > 10 * MiB);
  const io = createMemoryIo();
  seedOther(io);
  const staging = loadStaging(io);
  let rpcCalls = 0;
  const core = createCoreHarness({
    io, staging, mode: 'phone', threshold: 64,
    handler: () => { rpcCalls++; return '{"status":"valid"}'; }
  });
  const net = createHttpFixture();
  net.body = content;
  const repo = createRepositoryFixture({ io, staging, core, net });
  await assert.rejects(repo.repository.importFromUrlInternal('https://fixture.invalid/sub/synthetic'), (error) => {
    assert.match(error.message, /profile_download_too_large/);
    return true;
  });
  assert.equal(rpcCalls, 0);
  assert.equal(net.requests.length, 1, 'oversize response is not retried with another UA');
  assert.equal(repo.saved(), undefined);
  assert.equal(repo.events.saves.length, 0);
  assert.equal(repo.events.writes.length, 0);
  assert.equal(io.calls.open.length, 0);
  assert.equal(io.calls.write.length, 0);
  assertOnlyOther(io, '10.01 MiB rejection');
});

test('repository import does not save kernel-invalid or kernel-unavailable configs and leaves owner staging untouched', async () => {
  {
    const invalid = JSON.stringify({
      proxies: [{ name: 'not-a-protocol', type: 'not-a-protocol', note: '节点🚀' + 'x'.repeat(120) }],
      rules: ['MATCH,DIRECT']
    }, null, 2);
    const expected = Buffer.from(invalid, 'utf8');
    const io = createMemoryIo();
    seedOther(io);
    const staging = loadStaging(io);
    let rpcCalls = 0;
    const core = createCoreHarness({
      io, staging, mode: 'phone', threshold: 64,
      handler: (method, params) => {
        assert.equal(method, RPC.ValidConfig);
        rpcCalls++;
        const envelope = JSON.parse(params[0]);
        const staged = io.bytes('/fixture/config-staging/' + envelope.contentStaging + '.json');
        assert.ok(staged.equals(expected));
        return JSON.stringify({ status: 'invalid', error: 'proxy 1: unsupport proxy type: not-a-protocol', errorKind: 'invalid', transient: false });
      }
    });
    const net = createHttpFixture();
    net.body = invalid;
    const repo = createRepositoryFixture({ io, staging, core, net });
    await assert.rejects(repo.repository.importFromUrlInternal('https://fixture.invalid/sub/synthetic'), (error) => {
      assert.equal(error.errorKind, 'invalid');
      assert.equal(error.transient, false);
      assert.match(error.message, /not-a-protocol/);
      return true;
    });
    assert.equal(repo.saved(), undefined);
    assert.equal(repo.events.saves.length, 0);
    assert.equal(repo.events.writes.length, 0);
    assert.equal(repo.events.loads.length, 0);
    assert.ok(rpcCalls >= 1);
    assert.equal(net.requests.length, rpcCalls, 'each synthetic UA request was validated once');
    assert.equal(io.calls.open.length, rpcCalls);
    assert.equal(io.calls.unlink.length, rpcCalls);
    assert.ok(io.calls.unlink.every((path) => /^\/fixture\/config-staging\/[0-9a-f]{32}\.json$/.test(path)));
    assertOnlyOther(io, 'invalid protocol import');
  }
  {
    const valid = JSON.stringify({ proxies: [{ name: 'node', type: 'direct' }], rules: ['MATCH,DIRECT'] });
    const io = createMemoryIo();
    seedOther(io);
    const staging = loadStaging(io);
    let rpcCalls = 0;
    const core = createCoreHarness({
      io, staging, mode: 'phone', threshold: 64, startError: new Error('system dialog denied'),
      handler: () => { rpcCalls++; return '{"status":"valid"}'; }
    });
    const net = createHttpFixture();
    net.body = valid;
    const repo = createRepositoryFixture({ io, staging, core, net });
    await assert.rejects(repo.repository.importFromUrlInternal('https://fixture.invalid/sub/synthetic'), (error) => {
      assert.equal(error.errorKind, 'core_unavailable');
      assert.equal(error.transient, true);
      assert.equal(error.message, 'subscription_failed_retained [core_unavailable]');
      return true;
    });
    assert.equal(rpcCalls, 0);
    assert.equal(net.requests.length, 1, 'unavailable kernel is transient and not retried as bad content');
    assert.equal(repo.saved(), undefined);
    assert.equal(repo.events.saves.length, 0);
    assert.equal(io.calls.open.length, 0);
    assertOnlyOther(io, 'kernel unavailable import');
  }
});

test('non-current subscription update with invalid protocol keeps old content, index and rescue after real staging', async () => {
  const invalidProtocol = JSON.stringify({
    proxies: [{ name: 'not-a-protocol', type: 'not-a-protocol', note: '节点🚀' + 'x'.repeat(300) }],
    rules: ['MATCH,DIRECT']
  }, null, 2);
  const expected = Buffer.from(invalidProtocol, 'utf8');
  const io = createMemoryIo();
  seedOther(io);
  const staging = loadStaging(io);
  let rpcCalls = 0;
  const core = createCoreHarness({
    io, staging, mode: 'desktop', threshold: 64,
    handler: (method, params) => {
      assert.equal(method, RPC.ValidConfig);
      rpcCalls++;
      const envelope = JSON.parse(params[0]);
      assert.equal(envelope.profileId, 'p');
      assert.equal(envelope.configVersion, 'ver-p-' + invalidProtocol.length);
      const staged = io.bytes('/fixture/config-staging/' + envelope.contentStaging + '.json');
      assert.ok(staged.equals(expected));
      return JSON.stringify({ status: 'invalid', error: 'proxy 1: unsupport proxy type: not-a-protocol', errorKind: 'invalid', transient: false });
    }
  });
  const net = createHttpFixture();
  const repo = createRepositoryFixture({ io, staging, core, net });
  repo.seedRescue('p');
  repo.useFakeDownload(invalidProtocol);
  await assert.rejects(repo.repository.update({ uid: 'p' }), (error) => {
    assert.equal(error.errorKind, 'invalid');
    assert.equal(error.transient, false);
    assert.match(error.message, /not-a-protocol/);
    assert.match(error.message, /\[invalid\]/);
    return true;
  });
  assert.equal(rpcCalls, 1);
  assert.equal(io.calls.open.length, 1);
  assert.ok(io.calls.write.length >= 1);
  assert.match(io.calls.unlink[0], /^\/fixture\/config-staging\/[0-9a-f]{32}\.json$/);
  assertOnlyOther(io, 'non-current invalid protocol update');
  assert.equal(repo.files.get(repo.target), OLD_CONTENT);
  assert.equal(repo.files.get(repo.target + '.last-good'), 'older-good-节点');
  assert.equal(repo.files.get(repo.target + '.last-good.commit'), 'commit-1');
  assert.equal(repo.files.get(repo.target + '.last-good.applied'), OLD_CONTENT);
  assert.equal(repo.files.get(repo.qTarget), Q_CONTENT);
  assert.equal(repo.store.current, 'q');
  const updatedP = repo.store.profiles.find((profile) => profile.uid === 'p');
  assert.equal(updatedP.lastCheckResult, 'failed-retained');
  assert.equal(updatedP.updated, 1);
  assert.equal(updatedP.updateCommitId, 'commit-1');
  assert.equal(repo.store.profiles.find((profile) => profile.uid === 'q').updated, 1);
  assert.equal(repo.events.writes.length, 0);
  assert.equal(repo.events.loads.length, 0);
  assert.equal(repo.events.saves.length, 1, 'only the failure check status index is saved');
  assert.equal(repo.app.get('ClashH.profileChangeEpoch'), undefined);
  assert.equal(repo.events.operations.some((operation) => operation === 'Load'), false);
  assert.equal(core.calls.some((call) => typeof call === 'object' && 'method' in call && call.method === RPC.Load), false);
});

test('non-current subscription update with staging write failure is transient and keeps all old data untouched', async () => {
  const nextContent = JSON.stringify({
    proxies: [{ name: 'next-node', type: 'direct', note: '节点🚀' + 'y'.repeat(300) }],
    rules: ['MATCH,DIRECT']
  }, null, 2);
  assert.ok(nextContent.length > 64);
  const io = createMemoryIo();
  seedOther(io);
  const staging = loadStaging(io);
  io.state.policy = (length, index) => index === 0 ? 5 : 0;
  let rpcCalls = 0;
  const core = createCoreHarness({
    io, staging, mode: 'desktop', threshold: 64,
    handler: () => { rpcCalls++; return '{"status":"valid"}'; }
  });
  const net = createHttpFixture();
  const repo = createRepositoryFixture({ io, staging, core, net });
  repo.seedRescue('p');
  repo.useFakeDownload(nextContent);
  await assert.rejects(repo.repository.update({ uid: 'p' }), (error) => {
    assert.equal(error.errorKind, 'core_unavailable');
    assert.equal(error.transient, true);
    assert.equal(error.message, 'subscription_failed_retained [core_unavailable]');
    return true;
  });
  assert.equal(rpcCalls, 0, 'partial staged bytes never reach ValidConfig');
  assert.equal(io.calls.write.length, 2);
  assert.equal(io.calls.close.length, 1);
  assert.equal(io.calls.unlink.length, 1);
  assert.match(io.calls.unlink[0], /^\/fixture\/config-staging\/[0-9a-f]{32}\.json$/);
  assertOnlyOther(io, 'non-current staging failure update');
  assert.equal(repo.files.get(repo.target), OLD_CONTENT);
  assert.equal(repo.files.get(repo.target + '.last-good'), 'older-good-节点');
  assert.equal(repo.files.get(repo.target + '.last-good.commit'), 'commit-1');
  assert.equal(repo.files.get(repo.target + '.last-good.applied'), OLD_CONTENT);
  assert.equal(repo.files.get(repo.qTarget), Q_CONTENT);
  assert.equal(repo.store.current, 'q');
  const updatedP = repo.store.profiles.find((profile) => profile.uid === 'p');
  assert.equal(updatedP.lastCheckResult, undefined);
  assert.equal(updatedP.lastCheckAt, undefined);
  assert.equal(updatedP.updated, 1);
  assert.equal(updatedP.updateCommitId, 'commit-1');
  assert.equal(repo.events.saves.length, 0);
  assert.equal(repo.events.writes.length, 0);
  assert.equal(repo.events.loads.length, 0);
  assert.equal(repo.app.get('ClashH.profileChangeEpoch'), undefined);
  assert.equal(repo.events.operations.some((operation) => operation === 'Load'), false);
});
