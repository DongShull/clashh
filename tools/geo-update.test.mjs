import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { createHash } from 'node:crypto';

const read = path => readFileSync(new URL('../entry/src/main/ets/' + path, import.meta.url), 'utf8');
const source = read('service/GeoDataFormat.ts') + read('service/GeoUpdate.ets');
const load = new Function('fileIo', 'http', 'connection', 'hash', 'I18n',
  stripTypeScriptTypes(source.replace(/^import .*$/gm, '').replace(/^export /gm, '')) +
  '\nreturn { updateGeo, GEO_RESOURCES, parseSha256Sum };');
const data = Buffer.alloc(300000, 17);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function fixture(problem = '') {
  const files = new Map();
  const urls = [];
  const progress = [];
  let path;
  let receive;
  const fs = {
    OpenMode: {}, access() { return false; }, mkdir() {}, openSync(p) { path = p; files.set(p, Buffer.alloc(0)); return { fd: 1 }; },
    writeSync(fd, chunk) {
      files.set(path, Buffer.concat([files.get(path), chunk]));
      return problem === 'short' ? 1 : chunk.length;
    },
    closeSync() {}, fsync() {},
    rename(from, to) {
      if (problem === 'rename') throw Object.assign(new Error(), { code: 13900025 });
      files.set(to, files.get(from));
      files.delete(from);
    },
    unlink(p) { files.delete(p); }
  };
  const http = { HttpDataType: {}, createHttp: () => ({
    destroy() {}, on(event, fn) { receive = fn; },
    request(url) {
      urls.push(url);
      const asset = url.split('/').pop().replace('.sha256sum', '');
      return { responseCode: 200, result: digest(data) + '  ' + asset + '\n' };
    },
    requestInStream(url) {
      urls.push(url);
      receive(data.subarray(0, 100));
      if (problem === 'timeout') throw new Error('timeout');
      if (problem === 'business') throw { message: 'request failed', code: 2300028 };
      if (problem === 'raw') throw 'HTTP 502';
      if (problem === 'oversize') receive({ byteLength: 129 * 1024 * 1024 });
      if (problem !== 'truncated') receive(data.subarray(100));
      return problem === 'http' ? 503 : 200;
    }
  }) };
  const api = load(fs, http, { hasDefaultNet: () => problem !== 'offline' },
    { hash: p => problem === 'digest' ? '0'.repeat(64) : digest(files.get(p)) }, { t: key => key });
  function run(spec = api.GEO_RESOURCES[0]) {
    return api.updateGeo('/home', spec, bytes => progress.push(bytes));
  }
  return { ...api, files, urls, progress, run };
}

test('Geo checksums bind one exact file name and 64 hex digits', () => {
  const { parseSha256Sum } = fixture();
  const sum = digest(data);
  assert.equal(parseSha256Sum(sum.toUpperCase() + '  geoip.dat\n', 'geoip.dat'), sum);
  for (const invalid of [sum, sum + '  other', sum.slice(1) + '  geoip.dat', '<html>', sum + ' geoip.dat extra']) {
    assert.equal(parseSha256Sum(invalid, 'geoip.dat'), '');
  }
});

test('Geo downloads commit all four mihomo file names individually after verification', async () => {
  const f = fixture();
  for (const spec of f.GEO_RESOURCES) {
    assert.equal(await f.run(spec), 'geo_done');
    assert.deepEqual(f.files.get('/home/' + spec.fileName), data);
    assert.equal(f.urls.at(-2), f.urls.at(-1) + '.sha256sum');
    assert.ok(f.urls.at(-1).endsWith('/' + spec.assetName));
    assert.deepEqual(f.progress.slice(-2), [data.length, -1]);
  }
  assert.deepEqual([...f.files.keys()], ['GeoIP.dat','GeoSite.dat','geoip.metadb','ASN.mmdb'].map(n => '/home/' + n));
});

for (const [problem, reason] of Object.entries({ offline: 'offline', timeout: 'network', truncated: 'invalid',
  business: 'network (2300028)', raw: 'network (HTTP 502)',
  oversize: 'invalid', short: 'storage', rename: 'storage', digest: 'invalid', http: 'network (HTTP 503)' })) {
  test('Geo preserves old bytes and removes temporary file on ' + problem, async () => {
    const f = fixture(problem);
    f.files.set('/home/GeoIP.dat', 'old');
    assert.equal(await f.run(), 'geo_' + reason);
    assert.deepEqual([...f.files], [['/home/GeoIP.dat', 'old']]);
    if (problem === 'offline') assert.equal(f.urls.length, 0);
  });
}

test('Geo concurrent clicks cannot share a temporary file', async () => {
  const f = fixture();
  assert.deepEqual(await Promise.all([f.run(), f.run()]), ['geo_done', 'geo_busy']);
  assert.equal(f.urls.length, 2);
});

test('offline initialization preserves online files, including an update completed during copy', async () => {
  const { GEO_RESOURCES } = fixture();
  const source = read('entryability/ClashVpnAbility.ets');
  const method = source.slice(source.indexOf('  private async ensureGeoResources()'), source.indexOf('  override async stopVpn()'));
  const files = new Map([['home/GeoIP.dat', 'online']]);
  const fs = {
    access: path => files.has(path),
    stat: path => ({ size: files.get(path).length }),
    copyFile(src, dest) {
      files.set(dest, 'bundle');
      if (src.endsWith('GeoSite.dat')) files.set('home/GeoSite.dat', 'new');
    },
    moveFile(src, dest) { files.set(dest, files.get(src)); files.delete(src); },
    unlink: path => files.delete(path)
  };
  const init = new Function('fileIo', 'GEO_RESOURCES', stripTypeScriptTypes(
    method.replace('private async', 'async function')) + '\nreturn ensureGeoResources;')(fs, GEO_RESOURCES);
  await init.call({ context: { resourceDir: 'bundle', filesDir: 'home' } });
  assert.deepEqual([...files.values()], ['online', 'new', 'bundle', 'bundle']);
});

test('mobile and desktop share the Geo update panel and each resource has a cache reset before parse', () => {
  assert.match(read('pages/ResourcesPage.ets'), /GeoResourcesPanel\(\)/);
  assert.match(read('desktop/SettingsPage.ets'), /GeoResourcesPanel\(\)/);
  const go = readFileSync(new URL('../proxy_core/src/flclash/common.go', import.meta.url), 'utf8');
  assert.match(go, /refreshGeoCaches\(\)\s+cfg, err := config.ParseRawConfigWithOptions/);
  for (const { fileName } of fixture().GEO_RESOURCES) assert.ok(go.includes('"' + fileName + '":'));
});
