// P1-1 regression: real ProfileRepository formal config/index writes under deterministic short writes.
// Only test fixtures live here; production modules are loaded verbatim (imports stripped, real methods executed).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { posix } from 'node:path';
import test from 'node:test';

const read = (name) => readFileSync(new URL('../entry/src/main/ets/' + name, import.meta.url), 'utf8');
const plain = (source) => stripTypeScriptTypes(source
  .replace(/^import[\s\S]*?;\n/gm, '')
  .replace(/^@Concurrent\s*$/gm, '')
  .replace(/\bexport /g, ''));

const I18n = {
  t(key, ...args) {
    return args.length === 0 ? key : key + '(' + args.map((value) => String(value)).join(',') + ')';
  }
};
const parseYaml = JSON.parse;
const taskpool = { execute: async (fn, ...args) => fn(...args) };
const loadModule = (file, names, bindings = {}) => new Function(...Object.keys(bindings),
  plain(read(file)) + ';return {' + names.join(',') + '};')(...Object.values(bindings));

const input = loadModule('service/ProfileInput.ets', [
  'inspectConfigContent', 'inspectConfigContentAsync', 'parseConfigContentAsync',
  'inspectIndexContent', 'inspectSubscriptionUrl', 'parseContentLength',
  'planIndexRecovery', 'subscriptionResponseIssue', 'checkDownloadSize'
], { I18n, parseYaml, taskpool });
const policy = loadModule('service/SubscriptionPolicy.ets',
  ['ProfileOperationQueue', 'parseSubscriptionQuota', 'shouldCheckSubscription']);
const diag = loadModule('service/DiagSanitize.ets', ['sanitizeLogPayload']);
const repoSource = plain(read('service/ProfileRepository.ets'));
const leaseSource = plain(read('service/ProfileOperationLease.ets'));
const makeLease = () => new Function(leaseSource +
  ';return {tryAcquireProfileLease, ownsProfileLease, releaseProfileLease};')();

const FILES_DIR = '/virtual/files';
const PROFILES_DIR = FILES_DIR + '/profiles';
const INDEX_PATH = PROFILES_DIR + '/index.json';
const INDEX_TMP = INDEX_PATH + '.tmp';
const INDEX_BAK = INDEX_PATH + '.bak';
const MAX_CONFIG_SIZE = 10 * 1024 * 1024;
const MAX_INDEX_FILE_SIZE = 1024 * 1024;

class TestTextEncoder {
  encodeInto(value) {
    const byteLength = Buffer.byteLength(value, 'utf8');
    return { read: value.length, written: byteLength, byteLength };
  }
}
const util = {
  TextEncoder: TestTextEncoder,
  TextDecoder: { create: () => ({ decodeToString: (bytes) => Buffer.from(bytes).toString('utf8') }) }
};

function ioError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// Deterministic in-memory HarmonyOS fileIo. Every valid written byte is kept so tests can
// compare the published file byte-for-byte; invalid write counts append nothing and are returned verbatim.
function createMemoryIo() {
  const files = new Map();
  const dirs = new Set();
  const fds = new Map();
  let nextFd = 1000;
  const norm = (value) => posix.normalize(String(value));
  const materialize = (entry) => Buffer.concat(entry.chunks, entry.length);
  const putBuffer = (path, buffer) => { files.set(norm(path), { chunks: [buffer], length: buffer.length }); };
  const addParentDirs = (filePath) => {
    let dir = posix.dirname(norm(filePath));
    while (dir && dir !== '/' && !dirs.has(dir)) { dirs.add(dir); dir = posix.dirname(dir); }
  };
  const record = (event) => { const item = { seq: io.events.length, ...event }; io.events.push(item); return item; };
  const resolvePath = (pathOrFd) => {
    if (typeof pathOrFd === 'number') {
      const open = fds.get(pathOrFd);
      if (!open) throw ioError(13900009, 'EBADF ' + pathOrFd);
      return open.path;
    }
    return norm(pathOrFd);
  };
  const io = {
    OpenMode: { READ_ONLY: 0, WRITE_ONLY: 1, CREATE: 2, TRUNC: 4 },
    events: [],
    writeCallCount: 0,
    writePolicy: null,
    fsyncHook: null,
    renameHook: null,
    copyFileHook: null,
    unlinkHook: null,
    resetHooks() { this.writePolicy = null; this.fsyncHook = null; this.renameHook = null; this.copyFileHook = null; this.unlinkHook = null; },
    addFile(path, content) {
      const buffer = Buffer.isBuffer(content) ? Buffer.from(content) : Buffer.from(String(content), 'utf8');
      addParentDirs(path);
      putBuffer(path, buffer);
    },
    setFile(path, content) { this.addFile(path, content); },
    remove(path) { files.delete(norm(path)); },
    has(path) { return files.has(norm(path)); },
    get(path) {
      const entry = files.get(norm(path));
      if (!entry) throw ioError(13900002, 'ENOENT ' + path);
      return materialize(entry);
    },
    text(path) { return this.get(path).toString('utf8'); },
    allPaths() { return [...files.keys()].sort(); },
    names(dir) {
      const root = norm(dir);
      return [...files.keys()].filter((path) => posix.dirname(path) === root)
        .map((path) => posix.basename(path)).sort();
    },
    fdCount() { return fds.size; },
    async access(path) { const value = norm(path); return files.has(value) || dirs.has(value); },
    async mkdir(path) { addParentDirs(norm(path) + '/x'); dirs.add(norm(path)); },
    async readText(path) {
      const entry = files.get(norm(path));
      if (!entry) throw ioError(13900002, 'ENOENT ' + path);
      return materialize(entry).toString('utf8');
    },
    async stat(pathOrFd) {
      const path = resolvePath(pathOrFd);
      const entry = files.get(path);
      if (!entry) throw ioError(13900002, 'ENOENT ' + path);
      return { size: entry.length };
    },
    async open(path, mode) {
      const target = norm(path);
      const exists = files.has(target);
      const writable = (mode & this.OpenMode.WRITE_ONLY) !== 0;
      const creates = (mode & this.OpenMode.CREATE) !== 0;
      const truncates = (mode & this.OpenMode.TRUNC) !== 0;
      if (!writable && !exists) throw ioError(13900002, 'ENOENT ' + target);
      if (writable) {
        if (!exists && !creates) throw ioError(13900002, 'ENOENT ' + target);
        if (truncates || !exists) { addParentDirs(target); files.set(target, { chunks: [], length: 0 }); }
      }
      const fd = nextFd++;
      fds.set(fd, { path: target });
      record({ op: 'open', path: target, fd });
      return { fd };
    },
    async write(fd, buffer) {
      const open = fds.get(fd);
      if (!open) throw ioError(13900009, 'EBADF ' + fd);
      const bytes = buffer instanceof ArrayBuffer ? new Uint8Array(buffer)
        : ArrayBuffer.isView(buffer) ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
        : new Uint8Array(buffer);
      const entry = files.get(open.path);
      if (!entry) throw ioError(13900002, 'ENOENT ' + open.path);
      const call = this.writeCallCount++;
      const info = { path: open.path, offset: entry.length, length: bytes.length, call };
      let count = bytes.length;
      let event = null;
      try {
        if (this.writePolicy) {
          const decision = this.writePolicy(info);
          if (decision !== undefined) {
            count = decision !== null && typeof decision === 'object' && Object.prototype.hasOwnProperty.call(decision, 'value')
              ? decision.value : decision;
          }
        }
      } catch (error) {
        event = record({ op: 'write', ...info, requested: bytes.length, returned: undefined, written: 0, threw: true, error: error.message });
        throw error;
      }
      const before = entry.length;
      const valid = typeof count === 'number' && Number.isFinite(count) && Number.isInteger(count) &&
        count > 0 && count <= bytes.length;
      if (valid) {
        entry.chunks.push(Buffer.from(bytes.subarray(0, count)));
        entry.length += count;
      }
      record({ op: 'write', ...info, requested: bytes.length, returned: count, written: entry.length - before });
      return count;
    },
    async fsync(fd) {
      const open = fds.get(fd);
      if (!open) throw ioError(13900009, 'EBADF ' + fd);
      const event = record({ op: 'fsync', path: open.path, size: files.get(open.path)?.length ?? 0 });
      if (this.fsyncHook) {
        try { await this.fsyncHook(event); } catch (error) { event.failed = true; event.error = error.message; throw error; }
      }
    },
    async close(file) {
      const fd = typeof file === 'number' ? file : file?.fd;
      const open = fds.get(fd);
      if (!open) throw ioError(13900009, 'EBADF ' + fd);
      fds.delete(fd);
      record({ op: 'close', fd, path: open.path });
    },
    async rename(from, to) {
      const source = norm(from); const target = norm(to);
      const event = record({ op: 'rename', from: source, to: target });
      if (this.renameHook) {
        try { await this.renameHook({ from: source, to: target }); } catch (error) { event.failed = true; event.error = error.message; throw error; }
      }
      if (!files.has(source)) { event.failed = true; throw ioError(13900002, 'ENOENT ' + source); }
      if (files.has(target)) { event.failed = true; event.code = 13900015; throw ioError(13900015, 'EEXIST ' + target); }
      files.set(target, files.get(source)); files.delete(source);
    },
    async copyFile(from, to) {
      const source = resolvePath(from); const target = norm(to);
      const event = record({ op: 'copyFile', from: source, to: target });
      if (this.copyFileHook) {
        try { await this.copyFileHook({ from: source, to: target }); } catch (error) { event.failed = true; event.error = error.message; throw error; }
      }
      const entry = files.get(source);
      if (!entry) { event.failed = true; throw ioError(13900002, 'ENOENT ' + source); }
      addParentDirs(target);
      putBuffer(target, Buffer.from(materialize(entry)));
    },
    async unlink(path) {
      const target = norm(path);
      const event = record({ op: 'unlink', path: target });
      if (this.unlinkHook) {
        try { await this.unlinkHook({ path: target }); } catch (error) { event.failed = true; event.error = error.message; throw error; }
      }
      if (!files.has(target)) { event.failed = true; throw ioError(13900002, 'ENOENT ' + target); }
      files.delete(target);
    },
    async listFile(dir) {
      const root = norm(dir);
      if (!dirs.has(root)) throw ioError(13900002, 'ENOENT ' + root);
      return [...files.keys()].filter((path) => posix.dirname(path) === root).map((path) => posix.basename(path)).sort();
    }
  };
  return io;
}

function snapshotFiles(io) {
  const result = {};
  for (const path of io.allPaths()) result[path] = io.get(path).toString('base64');
  return result;
}

function makeProfile(uid, name, url) {
  return {
    uid, type: 'remote', name: name ?? '节点配置', file: uid + '.yaml',
    url: url ?? 'https://example.invalid/sub/' + uid,
    updated: 1, autoUpdate: false, lastCheckAt: 111, lastCheckResult: 'unchanged',
    extra: { upload: 1, download: 2, total: 1000, expire: 2000 }
  };
}

const NODE_NAME = '节点一 🇨🇳';
function configFor(tag, extra = '') {
  return JSON.stringify({
    proxies: [{ name: NODE_NAME, type: 'ss', server: 'example.invalid', port: 8388, cipher: 'aes-128-gcm', password: 'synthetic' }],
    'proxy-groups': [{ name: '选择-🚀', type: 'select', proxies: [NODE_NAME] }],
    note: '中文-' + tag + ' 🚀🌏 "引号" 反斜杠\\ 换行\n 制表\t ' + extra
  });
}

const SUB_URL = 'https://example.invalid/sub/synthetic';

function buildHarness(io, buildOptions = {}) {
  io.resetHooks();
  const lease = makeLease();
  const gateBindings = {
    tryAcquireProfileLease: lease.tryAcquireProfileLease,
    ownsProfileLease: lease.ownsProfileLease,
    releaseProfileLease: lease.releaseProfileLease
  };
  const gate = loadModule('service/BackupRestoreGate.ets',
    ['isProfileRestoreInProgress', 'beginProfileRestore', 'endProfileRestore'], gateBindings);
  const controls = {
    uidSeq: 0,
    downloadContent: '',
    downloadCalls: [],
    runtimeCalls: [],
    warmUps: 0,
    warmResets: 0,
    validateCalls: [],
    ensureCoreHook: null,
    validateHook: null,
    http: buildOptions.http ?? null
  };
  const http = buildOptions.http ?? {
    RequestMethod: { GET: 'GET' },
    createHttp() { throw new Error('unexpected transport call without a test http stub'); }
  };
  const repoBindings = {
    clearProfileCache: async () => {},
    profileContentKey: async () => '',
    common: {},
    util,
    BusinessError: class BusinessError extends Error {},
    fileIo: io,
    http,
    I18n,
    ProfileType: { Remote: 'remote', Local: 'local' },
    convertShareLinks: (raw) => ({ yaml: raw, count: 1, firstName: 'share' }),
    isShareLinkPayload: () => false,
    ...input,
    ProfileOperationQueue: policy.ProfileOperationQueue,
    parseSubscriptionQuota: policy.parseSubscriptionQuota,
    shouldCheckSubscription: policy.shouldCheckSubscription,
    ensureCoreProfile: async (context, uid, ...rest) => {
      controls.runtimeCalls.push({ uid, args: rest });
      if (controls.ensureCoreHook) return controls.ensureCoreHook({ uid, args: rest, context });
      return undefined;
    },
    awaitWarmUp: async () => { controls.warmUps += 1; },
    resetWarmUp: () => { controls.warmResets += 1; },
    validateDesktopDraft: async () => {},
    loadDesktopDraftRules: async () => {},
    validateConfigInCore: async (...args) => {
      controls.validateCalls.push(args);
      if (controls.validateHook) return controls.validateHook(...args);
      return { valid: true, errorKind: '', message: '', transient: false };
    },
    ...gate,
    VpnControlService: { isConnecting: () => false, waitForProfileRestoreIdle: async () => {} },
    VpnSessionStore: class VpnSessionStore {
      async read() { return { desired: false, profileId: '' }; }
      async write() {}
    },
    isOwnVpnActive: async () => false,
    sanitizeLogPayload: diag.sanitizeLogPayload,
    validBackupProfile: (value) => !!value && typeof value === 'object' && typeof value.uid === 'string',
    tryAcquireProfileLease: lease.tryAcquireProfileLease,
    ownsProfileLease: lease.ownsProfileLease,
    releaseProfileLease: lease.releaseProfileLease,
    applyDesktopRuleOverride: () => {},
    validDesktopRuleOverride: (value) => value === undefined || Array.isArray(value),
    applyDesktopConfigOverride: () => {},
    validDesktopConfigOverride: (value) => value === undefined || (typeof value === 'object' && value !== null && !Array.isArray(value)),
    sanitizeSubscriptionConfig: () => {},
    loadDesktopDraftMixedPort: async () => ({}),
    recordRetiredTrafficProfiles: (old, removed, at) => {
      const list = Array.isArray(old) ? old.slice() : [];
      for (const item of removed ?? []) {
        if (!list.some((entry) => entry && entry.uid === item.uid)) {
          list.push({ uid: item.uid, name: item.name, upload: item.extra?.upload ?? 0, download: item.extra?.download ?? 0, retiredAt: at });
        }
      }
      return list;
    }
  };
  const Repo = new Function(...Object.keys(repoBindings),
    repoSource + ';return ProfileRepository;')(...Object.values(repoBindings));
  const repo = new Repo({ filesDir: FILES_DIR, cacheDir: '/virtual/cache' });
  repo.newUid = () => 'id-' + (++controls.uidSeq);
  if (!buildOptions.realTransport) {
    repo.requestSubscription = async (url, userAgent) => {
      controls.downloadCalls.push({ url, userAgent });
      const value = controls.downloadContent;
      return typeof value === 'function' ? value(url, userAgent) : value;
    };
  }
  const harness = {
    io, repo, controls,
    setDownload(value) { controls.downloadContent = value; },
    reopen() { return buildHarness(io, {}); }
  };
  return harness;
}

function createHarness(options = {}) {
  const io = options.io ?? createMemoryIo();
  if (!options.io && options.files) {
    for (const [path, content] of Object.entries(options.files)) io.addFile(path, content);
  }
  return buildHarness(io, options);
}

function seeded(entries, options = {}) {
  const io = createMemoryIo();
  for (const entry of entries) {
    io.addFile(PROFILES_DIR + '/' + entry.profile.file, entry.content);
  }
  const store = { profiles: entries.map((entry) => JSON.parse(JSON.stringify(entry.profile))), current: options.current ?? entries[0].profile.uid };
  const text = JSON.stringify(store);
  io.addFile(INDEX_PATH, text);
  if (options.withBackup) io.addFile(INDEX_BAK, options.backupText ?? text);
  return createHarness({ io });
}

async function expectReject(promise, pattern) {
  await assert.rejects(promise, (error) => {
    assert.match(String(error?.message ?? error), pattern);
    return true;
  });
}

function assertProfileBytes(target, uid, content) {
  const path = PROFILES_DIR + '/' + uid + '.yaml';
  assert.equal(target.io.has(path), true, path + ' must exist');
  const expected = Buffer.from(content, 'utf8');
  const actual = target.io.get(path);
  assert.equal(actual.length, expected.length, uid + ' byte length');
  assert.equal(Buffer.compare(actual, expected), 0, uid + ' bytes must match UTF-8 exactly');
}

test('新导入在每次仅写 1 字节时逐字节完整落盘，fsync 后 rename 发布，重开 listInternal/list 读回', async () => {
  const h = createHarness();
  const content = configFor('逐字节短写');
  const byteLength = Buffer.byteLength(content, 'utf8');
  assert.ok(byteLength > 120);
  h.io.writePolicy = ({ length }) => Math.min(1, length);
  h.setDownload(content);
  const profile = await h.repo.importFromUrl(SUB_URL);
  assert.equal(profile.uid, 'id-1');
  assert.equal(profile.type, 'remote');
  assert.equal(profile.file, 'id-1.yaml');
  const targetPath = PROFILES_DIR + '/id-1.yaml';
  const targetTmp = targetPath + '.tmp';
  assertProfileBytes(h, 'id-1', content);
  assert.equal(h.io.has(targetTmp), false);
  assert.equal(h.io.has(INDEX_TMP), false);
  const indexBytes = h.io.get(INDEX_PATH);
  const store = JSON.parse(indexBytes.toString('utf8'));
  assert.equal(store.current, 'id-1');
  assert.deepEqual(store.profiles, [JSON.parse(JSON.stringify(profile))]);
  const targetWrites = h.io.events.filter((event) => event.op === 'write' && event.path === targetTmp);
  const indexWrites = h.io.events.filter((event) => event.op === 'write' && event.path === INDEX_TMP);
  assert.ok(targetWrites.length > 1);
  assert.equal(targetWrites.reduce((sum, event) => sum + event.written, 0), byteLength);
  assert.ok(targetWrites.every((event) => event.written === 1));
  assert.ok(indexWrites.length > 1);
  assert.equal(indexWrites.reduce((sum, event) => sum + event.written, 0), indexBytes.length);
  const targetFsyncs = h.io.events.filter((event) => event.op === 'fsync' && event.path === targetTmp);
  assert.equal(targetFsyncs.length, 1);
  assert.equal(targetFsyncs[0].size, byteLength);
  const targetPublish = h.io.events.find((event) => event.op === 'rename' && !event.failed && event.from === targetTmp && event.to === targetPath);
  assert.ok(targetPublish);
  assert.ok(targetPublish.seq > targetFsyncs[0].seq);
  assert.ok(targetPublish.seq > targetWrites[targetWrites.length - 1].seq);
  const indexFsyncs = h.io.events.filter((event) => event.op === 'fsync' && event.path === INDEX_TMP);
  assert.equal(indexFsyncs.length, 1);
  assert.equal(indexFsyncs[0].size, indexBytes.length);
  const indexPublish = h.io.events.find((event) => event.op === 'rename' && !event.failed && event.from === INDEX_TMP && event.to === INDEX_PATH);
  assert.ok(indexPublish);
  assert.ok(indexPublish.seq > indexFsyncs[0].seq);
  assert.ok(indexPublish.seq > indexWrites[indexWrites.length - 1].seq);
  assert.equal(h.io.fdCount(), 0);
  const reopened = h.reopen();
  const internal = await reopened.repo.listInternal();
  assert.deepEqual(internal, store);
  assert.deepEqual(await reopened.repo.list(), store);
  const snapshot = await reopened.repo.snapshotForBackup(MAX_CONFIG_SIZE);
  assert.equal(snapshot.entries.length, 1);
  assert.equal(snapshot.entries[0].content, content);
  assertProfileBytes(reopened, 'id-1', content);
});

test('原 P1-1 的 12 字节短写场景：多字节正文与主索引都重试补全并完整发布', async () => {
  const h = createHarness();
  const content = configFor('十二字节短写', 'UTF-8 中文与 emoji 🚀🌏 必须跨写入边界完整保留');
  assert.ok(Buffer.byteLength(content, 'utf8') > 64);
  h.io.writePolicy = ({ length }) => Math.min(12, length);
  h.setDownload(content);
  const profile = await h.repo.importFromUrl(SUB_URL);
  const targetPath = PROFILES_DIR + '/' + profile.uid + '.yaml';
  const targetTmp = targetPath + '.tmp';
  assertProfileBytes(h, profile.uid, content);
  const indexBytes = h.io.get(INDEX_PATH);
  assert.ok(indexBytes.length > 64);
  const targetWrites = h.io.events.filter((event) => event.op === 'write' && event.path === targetTmp);
  const indexWrites = h.io.events.filter((event) => event.op === 'write' && event.path === INDEX_TMP);
  assert.ok(targetWrites.length > 1);
  assert.ok(targetWrites.some((event) => event.written < event.requested), '正文必须实际经历短写');
  assert.equal(targetWrites.reduce((sum, event) => sum + event.written, 0), Buffer.byteLength(content, 'utf8'));
  assert.ok(indexWrites.length > 1);
  assert.ok(indexWrites.some((event) => event.written < event.requested), '索引必须实际经历短写');
  assert.equal(indexWrites.reduce((sum, event) => sum + event.written, 0), indexBytes.length);
  const store = JSON.parse(indexBytes.toString('utf8'));
  assert.equal(store.current, profile.uid);
  assert.equal(store.profiles[0].file, profile.file);
  assert.equal(h.io.has(INDEX_TMP), false);
  const reopened = h.reopen();
  const listed = await reopened.repo.listInternal();
  assert.deepEqual(listed, store);
  const snapshot = await reopened.repo.snapshotForBackup(MAX_CONFIG_SIZE);
  assert.equal(snapshot.entries[0].content, content);
});

test('超过 256KiB 分块边界的大文件含中文/emoji/转义，在连续短写下逐字节一致且重开读回', async () => {
  const h = createHarness();
  const fill = '中文节点🚀🌏"\\\n\t'.repeat(12000);
  const content = JSON.stringify({
    proxies: [{ name: NODE_NAME, type: 'ss', server: 'example.invalid', port: 8388 }],
    'proxy-groups': [{ name: '大文件组-🚀', type: 'select', proxies: [NODE_NAME] }],
    note: fill
  });
  const byteLength = Buffer.byteLength(content, 'utf8');
  assert.ok(byteLength > 256 * 1024 + 4096);
  const pattern = [1, 2, 7, 101, 4093, 11, 509];
  h.io.writePolicy = ({ call, length }) => Math.min(length, pattern[call % pattern.length]);
  h.setDownload(content);
  const profile = await h.repo.importFromUrl(SUB_URL);
  const targetPath = PROFILES_DIR + '/' + profile.uid + '.yaml';
  const targetTmp = targetPath + '.tmp';
  assertProfileBytes(h, profile.uid, content);
  const targetWrites = h.io.events.filter((event) => event.op === 'write' && event.path === targetTmp);
  assert.ok(targetWrites.length > 50);
  assert.ok(targetWrites.some((event) => event.written < event.requested));
  assert.equal(targetWrites.reduce((sum, event) => sum + event.written, 0), byteLength);
  const indexBytes = h.io.get(INDEX_PATH);
  const store = JSON.parse(indexBytes.toString('utf8'));
  assert.equal(store.current, profile.uid);
  assert.equal(store.profiles.length, 1);
  const reopened = h.reopen();
  assert.deepEqual(await reopened.repo.listInternal(), store);
  const snapshot = await reopened.repo.snapshotForBackup(MAX_CONFIG_SIZE);
  assert.equal(snapshot.entries[0].content, content);
  assertProfileBytes(reopened, profile.uid, content);
  assert.equal(reopened.io.fdCount(), 0);
});

test('正文写入返回零进展/负值/NaN/Infinity/非整数/越界/非数值/undefined 时拒绝、清理并不覆盖旧数据', async () => {
  const oldContent = configFor('旧数据');
  const newContent = configFor('被拒绝的新数据');
  const invalidCases = [
    ['零进展 0', () => 0],
    ['负值 -1', () => -1],
    ['NaN', () => Number.NaN],
    ['Infinity', () => Infinity],
    ['负 Infinity', () => -Infinity],
    ['非整数 0.5', () => 0.5],
    ['非整数 1.5', () => 1.5],
    ['越界 length + 1', ({ length }) => length + 1],
    ['非数值字符串', () => '1'],
    ['null', () => null],
    ['undefined', () => ({ value: undefined })]
  ];
  for (const [label, invalidResult] of invalidCases) {
    const h = seeded([{ profile: makeProfile('p1', '旧订阅'), content: oldContent }]);
    const oldStore = JSON.parse(h.io.text(INDEX_PATH));
    const before = snapshotFiles(h.io);
    const newTmp = PROFILES_DIR + '/id-1.yaml.tmp';
    h.io.writePolicy = (info) => info.path === newTmp ? invalidResult(info) : undefined;
    h.setDownload(newContent);
    await assert.rejects(h.repo.importFromUrl(SUB_URL), (error) => {
      assert.match(error.message, /profile_repo_write_failed\(profile_write_incomplete\)/, label);
      return true;
    }, label);
    assert.deepEqual(snapshotFiles(h.io), before, label + ': 失败后不能留下新正文/临时文件或改动旧文件');
    assert.equal(h.io.has(PROFILES_DIR + '/id-1.yaml'), false, label);
    assert.equal(h.io.events.filter((event) => event.op === 'fsync' && event.path === newTmp).length, 0, label);
    assert.equal(h.io.events.filter((event) => event.op === 'rename' && event.to === PROFILES_DIR + '/id-1.yaml').length, 0, label);
    assert.equal(h.io.fdCount(), 0, label + ': 失败路径必须关闭句柄');
    assertProfileBytes(h, 'p1', oldContent);
    assert.deepEqual(JSON.parse(h.io.text(INDEX_PATH)), oldStore);
    const reopened = h.reopen();
    assert.deepEqual(await reopened.repo.listInternal(), oldStore, label + ': 重开不得出现新导入');
    assertProfileBytes(reopened, 'p1', oldContent);
  }
});

test('正文写到一半抛异常时关闭句柄、清理临时文件、不 fsync 不发布并保留旧数据', async () => {
  const h = seeded([{ profile: makeProfile('p1', '旧订阅'), content: configFor('异常前旧数据') }], { withBackup: true });
  const oldStore = JSON.parse(h.io.text(INDEX_PATH));
  const before = snapshotFiles(h.io);
  const newTmp = PROFILES_DIR + '/id-1.yaml.tmp';
  let calls = 0;
  h.io.writePolicy = ({ length }) => {
    calls += 1;
    if (calls === 1) return Math.min(2, length);
    throw new Error('io stalled mid-write');
  };
  h.setDownload(configFor('异常新数据'));
  await assert.rejects(h.repo.importFromUrl(SUB_URL), (error) => {
    assert.match(error.message, /profile_repo_write_failed\(io stalled mid-write\)/);
    return true;
  });
  const newWrites = h.io.events.filter((event) => event.op === 'write' && event.path === newTmp);
  assert.ok(newWrites.length >= 2);
  assert.equal(newWrites[0].written, 2);
  assert.equal(newWrites[newWrites.length - 1].threw, true);
  assert.equal(h.io.events.filter((event) => event.op === 'fsync' && event.path === newTmp).length, 0);
  assert.deepEqual(snapshotFiles(h.io), before);
  assert.equal(h.io.has(newTmp), false);
  assert.equal(h.io.has(PROFILES_DIR + '/id-1.yaml'), false);
  assert.equal(h.io.fdCount(), 0);
  const reopened = h.reopen();
  assert.deepEqual(await reopened.repo.listInternal(), oldStore);
});

test('正文 fsync 失败时拒绝发布、清理完整写入的临时文件并保留旧索引与正文', async () => {
  const h = seeded([{ profile: makeProfile('p1', '旧订阅'), content: configFor('fsync旧数据') }], { withBackup: true });
  const oldStore = JSON.parse(h.io.text(INDEX_PATH));
  const before = snapshotFiles(h.io);
  const newTmp = PROFILES_DIR + '/id-1.yaml.tmp';
  h.io.fsyncHook = ({ path }) => { if (path === newTmp) throw new Error('fsync device lost'); };
  h.setDownload(configFor('fsync新数据'));
  await assert.rejects(h.repo.importFromUrl(SUB_URL), (error) => {
    assert.match(error.message, /profile_repo_write_failed\(fsync device lost\)/);
    return true;
  });
  const fsyncEvent = h.io.events.find((event) => event.op === 'fsync' && event.path === newTmp);
  assert.ok(fsyncEvent && fsyncEvent.failed === true);
  assert.equal(fsyncEvent.size, Buffer.byteLength(configFor('fsync新数据'), 'utf8'), '即使所有字节已写完，fsync 失败也不能视为成功');
  assert.equal(h.io.events.filter((event) => event.op === 'rename' && event.to === PROFILES_DIR + '/id-1.yaml').length, 0);
  assert.deepEqual(snapshotFiles(h.io), before);
  assert.equal(h.io.has(newTmp), false);
  assert.equal(h.io.fdCount(), 0);
  const reopened = h.reopen();
  assert.deepEqual(await reopened.repo.listInternal(), oldStore);
});

const indexFailureCases = [
  {
    name: '主索引短写零进展',
    install(io) { io.writePolicy = ({ path }) => path === INDEX_TMP ? 0 : undefined; }
  },
  {
    name: '主索引写到一半抛异常',
    install(io) {
      let calls = 0;
      io.writePolicy = ({ path, length }) => {
        if (path !== INDEX_TMP) return undefined;
        calls += 1;
        if (calls === 1) return Math.min(5, length);
        throw new Error('index write stalled');
      };
    }
  },
  {
    name: '主索引 fsync 失败',
    install(io) { io.fsyncHook = ({ path }) => { if (path === INDEX_TMP) throw new Error('index fsync failed'); }; }
  },
  {
    name: '主索引 rename 直接失败',
    install(io) {
      io.renameHook = ({ from, to }) => {
        if (from === INDEX_TMP && to === INDEX_PATH) { const error = new Error('index rename failed'); error.code = 5; throw error; }
      };
    }
  },
  {
    name: '主索引 rename 回退 rename 失败',
    install(io) {
      let attempts = 0;
      io.renameHook = ({ from, to }) => {
        if (from === INDEX_TMP && to === INDEX_PATH) {
          attempts += 1;
          if (attempts === 2) { const error = new Error('index fallback rename failed'); error.code = 5; throw error; }
        }
      };
    }
  }
];

for (const failure of indexFailureCases) {
  test('新导入时' + failure.name + '：清理本次新正文与临时文件，旧主索引/.bak/正文不变，重开不误导入', async () => {
    const oldContent = configFor('索引失败前旧数据');
    const h = seeded([{ profile: makeProfile('p1', '旧订阅'), content: oldContent }], { withBackup: true });
    const before = snapshotFiles(h.io);
    const oldStore = JSON.parse(h.io.text(INDEX_PATH));
    const oldMainBytes = h.io.get(INDEX_PATH);
    const oldBackupBytes = h.io.get(INDEX_BAK);
    failure.install(h.io);
    h.setDownload(configFor('索引失败时新导入'));
    await expectReject(h.repo.importFromUrl(SUB_URL), /profile_repo_index_save_failed/);
    assert.deepEqual(snapshotFiles(h.io), before, failure.name + ': 旧文件必须完好且无新 yaml/index.json.tmp 等残留');
    assert.equal(h.io.has(PROFILES_DIR + '/id-1.yaml'), false);
    assert.equal(h.io.has(PROFILES_DIR + '/id-1.yaml.tmp'), false);
    assert.equal(h.io.has(INDEX_TMP), false);
    assert.equal(Buffer.compare(h.io.get(INDEX_PATH), oldMainBytes), 0);
    assert.equal(Buffer.compare(h.io.get(INDEX_BAK), oldBackupBytes), 0);
    assert.deepEqual(JSON.parse(h.io.text(INDEX_PATH)), oldStore);
    assertProfileBytes(h, 'p1', oldContent);
    assert.equal(h.io.fdCount(), 0);
    if (failure.name === '主索引 rename 回退 rename 失败') {
      assert.ok(h.io.events.some((event) => event.op === 'copyFile' && !event.failed && event.from === INDEX_BAK && event.to === INDEX_PATH),
        '回退删除主索引后失败时必须从 .bak 恢复主索引');
    }
    const reopened = h.reopen();
    const listed = await reopened.repo.listInternal();
    assert.deepEqual(listed, oldStore);
    assertProfileBytes(reopened, 'p1', oldContent);
    const snapshot = await reopened.repo.snapshotForBackup(MAX_CONFIG_SIZE);
    assert.equal(snapshot.entries.length, 1);
    assert.equal(snapshot.entries[0].content, oldContent);
  });
}

test('主索引超过 1MiB 大小上限时拒绝保存且不触碰已有索引、.bak 和正文', async () => {
  const oldContent = configFor('索引上限旧数据');
  const h = seeded([{ profile: makeProfile('p1', '旧订阅'), content: oldContent }], { withBackup: true });
  const before = snapshotFiles(h.io);
  const eventsBefore = h.io.events.length;
  const oldStore = JSON.parse(h.io.text(INDEX_PATH));
  const oversizedStore = {
    current: 'p1',
    profiles: oldStore.profiles,
    retiredTrafficProfiles: [{ uid: 'retired', name: 'x'.repeat(MAX_INDEX_FILE_SIZE + 64), retiredAt: 1 }]
  };
  assert.ok(Buffer.byteLength(JSON.stringify(oversizedStore), 'utf8') > MAX_INDEX_FILE_SIZE);
  await expectReject(h.repo.saveIndex(oversizedStore), /profile_repo_too_large/);
  assert.deepEqual(snapshotFiles(h.io), before);
  assert.equal(h.io.events.length, eventsBefore, '超限拒绝必须发生在任何文件写入之前');
  assert.equal(h.io.fdCount(), 0);
  const reopened = h.reopen();
  assert.deepEqual(await reopened.repo.listInternal(), oldStore);
  assertProfileBytes(reopened, 'p1', oldContent);
});

test('超过 10MiB 的订阅正文在写盘前被大小限制拒绝，不产生孤立 yaml/tmp 或写入', async () => {
  const h = createHarness();
  const oversized = '{"proxies":[{"name":"big","type":"ss"}],"pad":"' + 'x'.repeat(MAX_CONFIG_SIZE) + '"}';
  assert.ok(oversized.length > MAX_CONFIG_SIZE);
  h.setDownload(oversized);
  await expectReject(h.repo.importFromUrl(SUB_URL), /profile_repo_too_large/);
  assert.deepEqual(h.io.allPaths(), []);
  assert.equal(h.io.events.filter((event) => event.op === 'write' || event.op === 'rename' || event.op === 'fsync').length, 0);
  assert.equal(h.io.fdCount(), 0);
  assert.ok(h.controls.downloadCalls.length >= 1);
  const reopened = h.reopen();
  const listed = await reopened.repo.listInternal();
  assert.deepEqual(listed, { profiles: [], current: '' });
});

test('更新当前订阅短写成功：新正文逐字节正确、.bak 保留旧正文、last-good 事务文件清理、重开读回', async () => {
  const oldContent = configFor('当前订阅旧版');
  const newContent = configFor('当前订阅新版 🚀', '多字节与转义 "quote" \\ slash');
  const h = seeded([{ profile: makeProfile('p1', '节点配置'), content: oldContent }]);
  const oldStore = JSON.parse(h.io.text(INDEX_PATH));
  h.setDownload(newContent);
  h.io.writePolicy = ({ length }) => Math.min(length, 37);
  const updated = await h.repo.update(oldStore.profiles[0]);
  assert.equal(updated.uid, 'p1');
  assert.equal(updated.updateSucceeded, true);
  assert.equal(updated.updateContentChanged, true);
  assert.equal(updated.updateWasCurrent, true);
  assert.equal(updated.lastCheckResult, 'updated');
  const targetPath = PROFILES_DIR + '/p1.yaml';
  const backupPath = targetPath + '.bak';
  assertProfileBytes(h, 'p1', newContent);
  assert.equal(h.io.has(backupPath), true);
  assert.equal(Buffer.compare(h.io.get(backupPath), Buffer.from(oldContent, 'utf8')), 0);
  for (const suffix of ['.last-good', '.last-good.commit', '.last-good.applied', '.tmp', '.tmp-write', '.tmp-rollback']) {
    assert.equal(h.io.has(targetPath + suffix), false, '更新提交后不得残留 ' + suffix);
  }
  assert.equal(h.io.has(INDEX_TMP), false);
  const indexText = h.io.text(INDEX_PATH);
  const persisted = JSON.parse(indexText);
  assert.equal(persisted.current, 'p1');
  assert.equal(persisted.profiles.length, 1);
  assert.equal(persisted.profiles[0].uid, 'p1');
  assert.equal(persisted.profiles[0].lastCheckResult, 'updated');
  assert.equal(persisted.profiles[0].file, 'p1.yaml');
  assert.match(persisted.profiles[0].updateCommitId, /^id-\d+$/);
  assert.equal(h.io.has(INDEX_BAK), true);
  assert.deepEqual(JSON.parse(h.io.text(INDEX_BAK)), oldStore);
  assert.equal(h.io.fdCount(), 0);
  assert.equal(h.controls.runtimeCalls.length, 1);
  assert.equal(h.controls.runtimeCalls[0].uid, 'p1');
  assert.equal(h.controls.runtimeCalls[0].args[0], true);
  assert.equal(h.controls.runtimeCalls[0].args[1], false);
  assert.equal(typeof h.controls.runtimeCalls[0].args[2], 'number');
  assert.equal(typeof h.controls.runtimeCalls[0].args[3], 'string');
  const reopened = h.reopen();
  const listed = await reopened.repo.listInternal();
  assert.deepEqual(listed, persisted);
  const snapshot = await reopened.repo.snapshotForBackup(MAX_CONFIG_SIZE);
  assert.equal(snapshot.current, 'p1');
  assert.equal(snapshot.entries[0].content, newContent);
  assert.equal(Buffer.compare(reopened.io.get(backupPath), Buffer.from(oldContent, 'utf8')), 0, '重开后 .bak 仍保留旧正文');
});

test('更新非当前订阅成功：只更新目标正文、.bak 和索引，不切换当前也不重载内核', async () => {
  const oldCurrent = configFor('当前配置保持');
  const oldOther = configFor('非当前旧版');
  const newOther = configFor('非当前新版 🌏', '中文/emoji/转义保持');
  const h = seeded([
    { profile: makeProfile('p1', '当前订阅'), content: oldCurrent },
    { profile: makeProfile('p2', '非当前订阅'), content: oldOther }
  ], { current: 'p1' });
  const storeBefore = JSON.parse(h.io.text(INDEX_PATH));
  h.setDownload(newOther);
  const updated = await h.repo.update(storeBefore.profiles[1]);
  assert.equal(updated.uid, 'p2');
  assert.equal(updated.updateSucceeded, true);
  assert.equal(updated.updateContentChanged, true);
  assert.equal(updated.updateWasCurrent, false);
  assert.equal(updated.lastCheckResult, 'updated');
  assert.equal(h.controls.runtimeCalls.length, 0, '非当前订阅更新不能调用当前内核重载');
  assertProfileBytes(h, 'p2', newOther);
  assertProfileBytes(h, 'p1', oldCurrent);
  const p2Path = PROFILES_DIR + '/p2.yaml';
  assert.equal(h.io.has(p2Path + '.bak'), true);
  assert.equal(Buffer.compare(h.io.get(p2Path + '.bak'), Buffer.from(oldOther, 'utf8')), 0);
  for (const suffix of ['.last-good', '.last-good.commit', '.last-good.applied', '.tmp']) {
    assert.equal(h.io.has(p2Path + suffix), false);
  }
  assert.equal(h.io.has(PROFILES_DIR + '/p1.yaml.bak'), false, '非当前配置更新不能改动另一个配置的正文/备份');
  const persisted = JSON.parse(h.io.text(INDEX_PATH));
  assert.equal(persisted.current, 'p1');
  assert.equal(persisted.profiles.length, 2);
  assert.equal(persisted.profiles.find((item) => item.uid === 'p1').lastCheckResult, 'unchanged');
  assert.equal(persisted.profiles.find((item) => item.uid === 'p2').lastCheckResult, 'updated');
  const reopened = h.reopen();
  const listed = await reopened.repo.listInternal();
  assert.deepEqual(listed, persisted);
  const snapshot = await reopened.repo.snapshotForBackup(MAX_CONFIG_SIZE);
  assert.equal(snapshot.current, 'p1');
  assert.equal(snapshot.entries.find((entry) => entry.profile.uid === 'p1').content, oldCurrent);
  assert.equal(snapshot.entries.find((entry) => entry.profile.uid === 'p2').content, newOther);
  assert.equal(reopened.io.fdCount(), 0);
});

for (const blockBackupRestore of [false, true]) {
  test('更新写失败回滚（' + (blockBackupRestore ? '阻断 .bak 恢复，由 last-good 恢复' : '由 .bak 恢复') + '）：旧正文与索引保留、last-good 清理、重开读回旧数据', async () => {
    const oldContent = configFor('回滚旧配置');
    const newContent = configFor('回滚新配置');
    const h = seeded([{ profile: makeProfile('p1', '节点配置'), content: oldContent }]);
    const originalStore = JSON.parse(h.io.text(INDEX_PATH));
    h.setDownload(newContent);
    const targetPath = PROFILES_DIR + '/p1.yaml';
    const targetTmp = targetPath + '.tmp';
    const backupPath = targetPath + '.bak';
    let targetRenameAttempts = 0;
    h.io.renameHook = ({ from, to }) => {
      if (from === targetTmp && to === targetPath) {
        targetRenameAttempts += 1;
        if (targetRenameAttempts === 2) throw new Error('simulated target publish failure');
      }
    };
    if (blockBackupRestore) {
      h.io.copyFileHook = ({ from, to }) => {
        if (from === backupPath && to === targetPath && targetRenameAttempts === 2) throw new Error('simulated backup restore failure');
        return undefined;
      };
    }
    await expectReject(h.repo.update(originalStore.profiles[0]), /subscription_failed_retained/);
    assert.ok(targetRenameAttempts >= (blockBackupRestore ? 3 : 2));
    if (blockBackupRestore) {
      assert.ok(h.io.events.some((event) => event.op === 'copyFile' && event.failed && event.from === backupPath && event.to === targetPath),
        '必须真实触发 .bak 恢复失败场景');
    }
    assertProfileBytes(h, 'p1', oldContent);
    assert.equal(h.io.has(backupPath), true);
    assert.equal(Buffer.compare(h.io.get(backupPath), Buffer.from(oldContent, 'utf8')), 0);
    for (const suffix of ['.last-good', '.last-good.commit', '.last-good.applied', '.tmp', '.tmp-write', '.tmp-rollback']) {
      assert.equal(h.io.has(targetPath + suffix), false);
    }
    assert.equal(h.io.has(INDEX_TMP), false);
    const persisted = JSON.parse(h.io.text(INDEX_PATH));
    assert.equal(persisted.current, 'p1');
    assert.equal(persisted.profiles.length, 1);
    assert.equal(persisted.profiles[0].uid, 'p1');
    assert.equal(persisted.profiles[0].lastCheckResult, 'failed-retained');
    assert.equal(persisted.profiles[0].updateCommitId, undefined);
    assert.equal(h.controls.runtimeCalls.length, 0, '正文尚未发布成功时不能重载内核');
    assert.equal(h.io.fdCount(), 0);
    const reopened = h.reopen();
    assert.deepEqual(await reopened.repo.listInternal(), persisted);
    const snapshot = await reopened.repo.snapshotForBackup(MAX_CONFIG_SIZE);
    assert.equal(snapshot.current, 'p1');
    assert.equal(snapshot.entries[0].content, oldContent);
  });
}

test('更新新正文后主索引失败会回滚旧正文、重建旧索引并重新加载旧内核，清理 last-good', async () => {
  const oldContent = configFor('索引提交失败旧配置');
  const newContent = configFor('索引提交失败新配置');
  const h = seeded([{ profile: makeProfile('p1', '节点配置'), content: oldContent }]);
  const oldStore = JSON.parse(h.io.text(INDEX_PATH));
  const oldMainBytes = h.io.get(INDEX_PATH);
  h.setDownload(newContent);
  let failedFirstIndexWrite = false;
  h.io.writePolicy = ({ path }) => {
    if (path === INDEX_TMP && !failedFirstIndexWrite) {
      failedFirstIndexWrite = true;
      throw new Error('transient index write failure');
    }
    return undefined;
  };
  await expectReject(h.repo.update(oldStore.profiles[0]), /subscription_failed_retained/);
  assert.equal(failedFirstIndexWrite, true);
  const targetPath = PROFILES_DIR + '/p1.yaml';
  const backupPath = targetPath + '.bak';
  assertProfileBytes(h, 'p1', oldContent);
  assert.equal(Buffer.compare(h.io.get(backupPath), Buffer.from(oldContent, 'utf8')), 0);
  for (const suffix of ['.last-good', '.last-good.commit', '.last-good.applied', '.tmp', '.tmp-write', '.tmp-rollback']) {
    assert.equal(h.io.has(targetPath + suffix), false);
  }
  assert.equal(h.io.has(INDEX_TMP), false);
  const persisted = JSON.parse(h.io.text(INDEX_PATH));
  assert.equal(persisted.current, 'p1');
  assert.equal(persisted.profiles.length, 1);
  assert.equal(persisted.profiles[0].uid, 'p1');
  assert.equal(persisted.profiles[0].lastCheckResult, 'failed-retained');
  assert.equal(persisted.profiles[0].updateCommitId, undefined);
  assert.equal(h.io.has(INDEX_BAK), true);
  assert.equal(Buffer.compare(h.io.get(INDEX_BAK), oldMainBytes), 0, '索引 .bak 保留提交前的旧索引');
  assert.equal(h.io.fdCount(), 0);
  assert.equal(h.controls.runtimeCalls.length, 2, '先加载新正文，再在回滚后加载旧正文');
  assert.equal(h.controls.runtimeCalls[0].uid, 'p1');
  assert.equal(h.controls.runtimeCalls[0].args.length, 4);
  assert.equal(h.controls.runtimeCalls[0].args[0], true);
  assert.equal(h.controls.runtimeCalls[0].args[1], false);
  assert.equal(typeof h.controls.runtimeCalls[0].args[3], 'string');
  assert.equal(h.controls.runtimeCalls[1].uid, 'p1');
  assert.equal(h.controls.runtimeCalls[1].args.length, 3);
  assert.equal(h.controls.runtimeCalls[1].args[0], true);
  assert.equal(h.controls.runtimeCalls[1].args[1], false);
  const reopened = h.reopen();
  assert.deepEqual(await reopened.repo.listInternal(), persisted);
  const snapshot = await reopened.repo.snapshotForBackup(MAX_CONFIG_SIZE);
  assert.equal(snapshot.entries[0].content, oldContent);
});

test('recoverLastGood：内核校验失败保留 last-good/标记并拒绝；解除失败后恢复旧正文、清理快照并可重开读回', async () => {
  const oldContent = configFor('救援旧配置');
  const failedContent = configFor('损坏前新配置');
  const profile = makeProfile('p1', '待救援配置');
  const h = seeded([{ profile, content: oldContent }], { current: 'p1' });
  const targetPath = PROFILES_DIR + '/p1.yaml';
  const lastGoodPath = targetPath + '.last-good';
  const commitPath = lastGoodPath + '.commit';
  const appliedPath = lastGoodPath + '.applied';
  const oldStore = JSON.parse(h.io.text(INDEX_PATH));
  h.io.setFile(targetPath, '{broken');
  h.io.setFile(lastGoodPath, oldContent);
  h.io.setFile(commitPath, 'stale-transaction');
  h.io.setFile(appliedPath, failedContent);
  h.controls.ensureCoreHook = ({ args }) => { if (args[1] === true) throw new Error('offline kernel rejected preview'); };
  await expectReject(h.repo.recoverLastGood('p1'), /subscription_rescue_failed/);
  assertProfileBytes(h, 'p1', oldContent);
  assert.equal(h.io.text(lastGoodPath), oldContent, '救援校验失败必须保留 last-good 快照以便重试');
  assert.equal(h.io.text(commitPath), 'stale-transaction');
  assert.equal(h.io.text(appliedPath), failedContent);
  assert.equal(h.io.has(targetPath + '.tmp'), false);
  assert.deepEqual(JSON.parse(h.io.text(INDEX_PATH)), oldStore, '救援失败不得提交索引修改');
  h.controls.ensureCoreHook = null;
  await h.repo.recoverLastGood('p1');
  assertProfileBytes(h, 'p1', oldContent);
  for (const prefix of [lastGoodPath, commitPath, appliedPath]) assert.equal(h.io.has(prefix), false, '救援成功后清理 ' + prefix);
  assert.equal(h.io.has(targetPath + '.tmp'), false);
  assert.equal(h.io.has(INDEX_TMP), false);
  const persisted = JSON.parse(h.io.text(INDEX_PATH));
  assert.equal(persisted.current, 'p1');
  assert.equal(persisted.profiles.length, 1);
  assert.equal(persisted.profiles[0].uid, 'p1');
  assert.equal(persisted.profiles[0].lastCheckResult, 'failed-retained');
  assert.equal(persisted.profiles[0].updateCommitId, undefined);
  assert.equal(h.controls.runtimeCalls.length, 2);
  assert.ok(h.controls.runtimeCalls.every((call) => call.uid === 'p1'));
  assert.deepEqual(h.controls.runtimeCalls[0].args.slice(0, 2), [true, true]);
  assert.deepEqual(h.controls.runtimeCalls[1].args.slice(0, 2), [true, true]);
  assert.equal(h.io.fdCount(), 0);
  const reopened = h.reopen();
  const listed = await reopened.repo.listInternal();
  assert.deepEqual(listed, persisted);
  const snapshot = await reopened.repo.snapshotForBackup(MAX_CONFIG_SIZE);
  assert.equal(snapshot.entries[0].content, oldContent);
  assertProfileBytes(reopened, 'p1', oldContent);
});

test('recoverLastGood 拒绝路径穿越 uid，不读写/删除 profiles 目录外文件', async () => {
  const oldContent = configFor('目录内旧配置');
  const outsideContent = configFor('目录外文件');
  const h = seeded([{ profile: makeProfile('p1'), content: oldContent }], { current: 'p1' });
  const outside = FILES_DIR + '/secret.yaml';
  const outsideLastGood = outside + '.last-good';
  h.io.addFile(outside, outsideContent);
  h.io.addFile(outsideLastGood, outsideContent);
  const before = snapshotFiles(h.io);
  await expectReject(h.repo.recoverLastGood('../secret'), /profile_repo_not_found/);
  assert.deepEqual(snapshotFiles(h.io), before);
  assert.equal(h.io.text(outside), outsideContent);
  assert.equal(h.io.text(outsideLastGood), outsideContent);
  assert.equal(h.io.has(outside + '.tmp'), false);
  const reopened = h.reopen();
  assert.deepEqual(await reopened.repo.listInternal(), JSON.parse(h.io.text(INDEX_PATH)));
});

test('setProxySelection 在 5 字节连续短写下完整保存节点选择，正文不变、索引可解析且重开读回', async () => {
  const content = configFor('节点选择旧正文');
  const profile = makeProfile('p1', '节点选择配置');
  const h = seeded([{ profile, content }], { current: 'p1' });
  h.io.writePolicy = ({ path, length }) => path === INDEX_TMP ? Math.min(5, length) : undefined;
  const configVersion = await h.repo.profileContentVersion('p1');
  const identity = { profileId: 'p1', configVersion, configRevision: 7, runtimeToken: 'runtime-token-synthetic' };
  let verified = 0;
  const verify = async (expected) => { verified += 1; return expected === identity; };
  const capturedEpoch = h.repo.selectionSwitchEpoch();
  await h.repo.setProxySelection('p1', '🚀 节点组', '香港-01 🌐', identity, verify, capturedEpoch);
  assert.ok(verified >= 1);
  const indexBytes = h.io.get(INDEX_PATH);
  const persisted = JSON.parse(indexBytes.toString('utf8'));
  assert.equal(persisted.current, 'p1');
  assert.equal(persisted.profiles.length, 1);
  assert.deepEqual(persisted.profiles[0].proxySelected, { '🚀 节点组': '香港-01 🌐' });
  const indexWrites = h.io.events.filter((event) => event.op === 'write' && event.path === INDEX_TMP);
  assert.ok(indexWrites.length > 1);
  assert.ok(indexWrites.some((event) => event.written < event.requested));
  assert.equal(indexWrites.reduce((sum, event) => sum + event.written, 0), indexBytes.length);
  assertProfileBytes(h, 'p1', content);
  assert.equal(h.io.has(PROFILES_DIR + '/p1.yaml.bak'), false);
  assert.equal(h.io.has(INDEX_TMP), false);
  assert.equal(h.io.fdCount(), 0);
  const reopened = h.reopen();
  const listed = await reopened.repo.listInternal();
  assert.deepEqual(listed, persisted);
  assert.deepEqual(listed.profiles[0].proxySelected, { '🚀 节点组': '香港-01 🌐' });
  const snapshot = await reopened.repo.snapshotForBackup(MAX_CONFIG_SIZE);
  assert.equal(snapshot.entries[0].content, content);
});

test('主索引缺失但 .bak 有效时从备份恢复主索引：隔离提示、正文逐字节保留、无临时文件', async () => {
  const content1 = configFor('索引恢复一');
  const content2 = configFor('索引恢复二 🌏');
  const h = seeded([
    { profile: makeProfile('p1', '备份配置一'), content: content1 },
    { profile: makeProfile('p2', '备份配置二'), content: content2 }
  ], { current: 'p2', withBackup: true });
  const oldStore = JSON.parse(h.io.text(INDEX_PATH));
  const oldBackupBytes = h.io.get(INDEX_BAK);
  h.io.remove(INDEX_PATH);
  const reopened = h.reopen();
  const listed = await reopened.repo.listInternal();
  assert.deepEqual(listed, oldStore);
  assert.equal(reopened.io.has(INDEX_PATH), true);
  assert.equal(reopened.io.has(INDEX_BAK), true);
  assert.deepEqual(JSON.parse(reopened.io.text(INDEX_PATH)), oldStore);
  assert.equal(Buffer.compare(reopened.io.get(INDEX_PATH), oldBackupBytes), 0);
  assert.equal(Buffer.compare(reopened.io.get(INDEX_BAK), oldBackupBytes), 0);
  assertProfileBytes(reopened, 'p1', content1);
  assertProfileBytes(reopened, 'p2', content2);
  assert.ok(reopened.repo.takeIndexWarning().length > 0, '从备份恢复必须留下一次性恢复提示');
  assert.equal(reopened.repo.takeIndexWarning(), '', '恢复提示只返回一次');
  assert.deepEqual(reopened.io.names(PROFILES_DIR).filter((name) => name.includes('.tmp')), []);
  assert.equal(reopened.io.fdCount(), 0);
});

test('主索引损坏但 .bak 有效时隔离 index.json.corrupt、从备份恢复主索引并保留原正文', async () => {
  const content1 = configFor('损坏恢复一');
  const content2 = configFor('损坏恢复二 🚀');
  const h = seeded([
    { profile: makeProfile('p1', '损坏配置一'), content: content1 },
    { profile: makeProfile('p2', '损坏配置二'), content: content2 }
  ], { current: 'p2', withBackup: true });
  const oldStore = JSON.parse(h.io.text(INDEX_PATH));
  const oldBackupBytes = h.io.get(INDEX_BAK);
  const corruptText = '{"profiles":["truncated"]';
  h.io.setFile(INDEX_PATH, corruptText);
  const reopened = h.reopen();
  const listed = await reopened.repo.listInternal();
  assert.deepEqual(listed, oldStore);
  assert.equal(reopened.io.text(INDEX_PATH + '.corrupt'), corruptText, '损坏主索引必须原样保留为 .corrupt');
  assert.equal(Buffer.compare(reopened.io.get(INDEX_BAK), oldBackupBytes), 0);
  assert.deepEqual(JSON.parse(reopened.io.text(INDEX_PATH)), oldStore);
  assert.equal(reopened.io.get(INDEX_PATH).toString('utf8').includes('truncated'), false);
  assertProfileBytes(reopened, 'p1', content1);
  assertProfileBytes(reopened, 'p2', content2);
  assert.ok(reopened.repo.takeIndexWarning().length > 0);
  assert.deepEqual(reopened.io.names(PROFILES_DIR).filter((name) => name.includes('.tmp')), []);
  assert.equal(reopened.io.fdCount(), 0);
  const again = reopened.reopen();
  assert.deepEqual(await again.repo.listInternal(), oldStore, '恢复后的主索引再次重开可直接读回');
});

test('已有有效索引时未登记的孤立 yaml/tmp 与残留 index.json.tmp 不会变成成功导入，原配置不被改动', async () => {
  const oldContent = configFor('有效旧索引');
  const ghostContent = configFor('孤立未登记配置');
  const h = seeded([{ profile: makeProfile('p1', '唯一登记配置'), content: oldContent }], { current: 'p1' });
  const oldIndexBytes = h.io.get(INDEX_PATH);
  h.io.addFile(PROFILES_DIR + '/ghost.yaml', ghostContent);
  h.io.addFile(PROFILES_DIR + '/ghost.yaml.tmp', ghostContent);
  h.io.addFile(INDEX_TMP, '{"profiles":["partial"');
  const reopened = h.reopen();
  const listed = await reopened.repo.listInternal();
  assert.deepEqual(listed.profiles.map((item) => item.uid), ['p1']);
  assert.equal(listed.current, 'p1');
  assert.deepEqual(JSON.parse(reopened.io.text(INDEX_PATH)), listed);
  assert.equal(Buffer.compare(reopened.io.get(INDEX_PATH), oldIndexBytes), 0, '有效主索引必须保留，不被孤立文件覆盖');
  assertProfileBytes(reopened, 'p1', oldContent);
  assert.equal(reopened.io.text(PROFILES_DIR + '/ghost.yaml'), ghostContent, '不属于本次事务的孤立文件不得被误删/改写');
  assert.equal(reopened.io.has(INDEX_TMP), true, '有效索引路径不读取/消费孤立索引 tmp');
  assert.equal((await reopened.repo.list()).profiles.some((item) => item.uid === 'ghost'), false);
});

test('新库只有孤立 yaml.tmp 与未完成 index.json.tmp 时重启仍为空库，不把临时文件误恢复为导入', async () => {
  const ghostContent = configFor('孤立临时配置');
  const io = createMemoryIo();
  io.addFile(PROFILES_DIR + '/ghost.yaml.tmp', ghostContent);
  io.addFile(PROFILES_DIR + '/ghost.yaml.tmp-write', ghostContent);
  io.addFile(INDEX_TMP, '{"profiles":["ghost"]');
  const h = createHarness({ io });
  const listed = await h.repo.listInternal();
  assert.deepEqual(listed, { profiles: [], current: '' });
  assert.equal(h.io.has(INDEX_PATH), false);
  assert.equal(h.io.has(PROFILES_DIR + '/ghost.yaml'), false);
  assert.equal(h.io.text(PROFILES_DIR + '/ghost.yaml.tmp'), ghostContent);
  assert.equal(h.io.text(INDEX_TMP), '{"profiles":["ghost"]');
  assert.deepEqual(await h.repo.list(), { profiles: [], current: '' });
  assert.equal(h.io.text(PROFILES_DIR + '/ghost.yaml.tmp'), ghostContent, '孤立临时文件不得被当作已登记正文');
});

test('后续置顶保存主索引短写零进展失败：旧主索引、.bak、正文不变，重开旧置顶状态', async () => {
  const content1 = configFor('置顶旧配置一');
  const content2 = configFor('置顶旧配置二');
  const h = seeded([
    { profile: makeProfile('p1', '配置一'), content: content1 },
    { profile: makeProfile('p2', '配置二'), content: content2 }
  ], { current: 'p1', withBackup: true });
  const oldStore = JSON.parse(h.io.text(INDEX_PATH));
  const before = snapshotFiles(h.io);
  h.io.writePolicy = ({ path }) => path === INDEX_TMP ? 0 : undefined;
  await expectReject(h.repo.setPinned('p1', true), /profile_repo_index_save_failed/);
  assert.deepEqual(snapshotFiles(h.io), before);
  assertProfileBytes(h, 'p1', content1);
  assertProfileBytes(h, 'p2', content2);
  assert.equal(h.io.fdCount(), 0);
  const reopened = h.reopen();
  const listed = await reopened.repo.listInternal();
  assert.deepEqual(listed, oldStore);
  assert.equal(listed.profiles.find((item) => item.uid === 'p1').pinnedAt, undefined);
});

test('真实请求路径网络失败日志和错误消息脱敏，不写入任何配置', async () => {
  let destroyed = 0;
  const http = {
    RequestMethod: { GET: 'GET' },
    createHttp() {
      return {
        on() {},
        destroy() { destroyed += 1; },
        async requestInStream() {
          throw new Error('socket reset https://user:secret@private.invalid/sub?token=private-token');
        }
      };
    }
  };
  const h = createHarness({ realTransport: true, http });
  const logs = [];
  const originalError = console.error;
  let caught = null;
  console.error = (...args) => { logs.push(args.map((value) => String(value)).join(' ')); };
  try {
    try {
      await h.repo.importFromUrl(SUB_URL);
    } catch (error) {
      caught = error;
    }
  } finally {
    console.error = originalError;
  }
  assert.ok(caught);
  assert.match(caught.message, /profile_repo_download_failed/);
  assert.ok(destroyed >= 1);
  assert.equal(h.io.allPaths().length, 0, '下载失败不能产生任何配置或索引文件');
  assert.equal(h.io.events.filter((event) => event.op === 'write').length, 0);
  const combined = logs.join('\n') + '\n' + caught.message;
  assert.match(combined, /\[url\]/);
  for (const secret of ['user:secret', 'private.invalid', 'token=private-token']) {
    assert.equal(combined.includes(secret), false, '日志/错误消息不能泄露 ' + secret);
  }
});
