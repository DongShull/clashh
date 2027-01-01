import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';

const root = new URL('../entry/src/main/ets/', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');
const plain = source => stripTypeScriptTypes(source.replace(/^import .*;\n/gm, '').replace(/\bexport /g, ''));
const BACKSLASH = String.fromCharCode(92);

function loadSanitizer() {
  // Load the real production ArkTS source; each call creates an independent instance.
  return new Function(plain(read('utils/ConfigSanitizer.ts')) + ';return sanitizeSubscriptionConfig;')();
}

const CACHE_PATH = /^provider-cache\/(proxy|rule)\/p-[0-9a-f]{32}\/n-[0-9a-f]{32}\/[0-9a-f]{32}\.yaml$/;

function assertSafeCachePath(path, kind) {
  assert.equal(typeof path, 'string');
  assert.match(path, CACHE_PATH);
  const segments = path.split('/');
  assert.equal(segments[0], 'provider-cache');
  assert.equal(segments[1], kind);
  assert.equal(segments.length, 5);
  assert.ok(path.length <= 160, 'cache path must stay bounded');
  for (const segment of segments) {
    assert.ok(segment.length > 0);
    assert.notEqual(segment, '.');
    assert.notEqual(segment, '..');
    assert.doesNotMatch(segment, /[\\\u0000-\u001f\u007f]/);
  }
}

const CONTROL_KEYS = ['external-controller', 'external-controller-tls', 'external-controller-unix', 'external-controller-pipe', 'external-controller-cors', 'external-controller-routing-mark', 'external-controller-code', 'secret', 'external-ui', 'external-ui-url', 'external-ui-name'];

test('http providers ignore untrusted path and rewrite under isolated provider-cache path', () => {
  const sanitize = loadSanitizer();
  const secretUrl = 'https://secret.invalid/sub?token=TOP_SECRET_ABC';
  const raw = {
    'mixed-port': 1234,
    'proxy-providers': {
      airport: {
        type: 'http', url: secretUrl, path: '../../profiles/index.json', interval: 3600,
        'health-check': { enable: true, url: 'https://probe.invalid/health', interval: 60 },
        override: { 'additional-prefix': 'HK-' }, filter: 'HK'
      }
    },
    'rule-providers': {
      airport: {
        type: 'http', url: 'https://secret.invalid/rules?token=TOP_SECRET_RULES', path: '/etc/passwd',
        behavior: 'domain', format: 'yaml', interval: 86400
      }
    },
    proxies: [{ name: 'node-a', type: 'ss', server: '198.51.100.10', port: 443, cipher: 'aes-128-gcm', password: 'fixture-password' }],
    'proxy-groups': [{ name: 'PROXY', type: 'select', proxies: ['node-a'] }],
    rules: ['DOMAIN,example.invalid,PROXY', 'MATCH,DIRECT'],
    dns: { enable: true, nameserver: ['223.5.5.5'], fallback: ['https://dns.example.invalid/dns-query'] },
    hosts: { 'example.invalid': '198.51.100.20' }
  };
  const proxyBefore = structuredClone(raw['proxy-providers'].airport);
  const ruleBefore = structuredClone(raw['rule-providers'].airport);
  const preserved = structuredClone({ proxies: raw.proxies, 'proxy-groups': raw['proxy-groups'], rules: raw.rules, dns: raw.dns, hosts: raw.hosts });
  const proxyRef = raw['proxy-providers'].airport;
  const ruleRef = raw['rule-providers'].airport;
  assert.equal(sanitize(raw, 7890, 'uid-http'), undefined, 'sanitizer mutates in place and returns void');
  assert.equal(raw['proxy-providers'].airport, proxyRef, 'provider object is updated in place');
  assert.equal(raw['rule-providers'].airport, ruleRef);
  const proxyPath = raw['proxy-providers'].airport.path;
  const rulePath = raw['rule-providers'].airport.path;
  assertSafeCachePath(proxyPath, 'proxy');
  assertSafeCachePath(rulePath, 'rule');
  assert.ok(!proxyPath.includes('..'));
  assert.ok(!rulePath.includes('passwd'));
  assert.ok(!proxyPath.includes('secret.invalid'));
  assert.ok(!rulePath.includes('secret.invalid'));
  assert.ok(!proxyPath.includes('TOP_SECRET'));
  assert.ok(!rulePath.includes('TOP_SECRET'));
  assert.notEqual(proxyPath, rulePath);
  for (const field of ['type', 'url', 'interval', 'health-check', 'override', 'filter']) {
    assert.deepEqual(raw['proxy-providers'].airport[field], proxyBefore[field], field + ' must be preserved');
  }
  for (const field of ['type', 'url', 'behavior', 'format', 'interval']) {
    assert.deepEqual(raw['rule-providers'].airport[field], ruleBefore[field], field + ' must be preserved');
  }
  assert.deepEqual({ proxies: raw.proxies, 'proxy-groups': raw['proxy-groups'], rules: raw.rules, dns: raw.dns, hosts: raw.hosts }, preserved);
  assert.equal(raw['mixed-port'], 7890);
  // Sanitizing the already sanitized runtime config again is idempotent.
  sanitize(raw, 7890, 'uid-http');
  assert.equal(raw['proxy-providers'].airport.path, proxyPath);
  assert.equal(raw['rule-providers'].airport.path, rulePath);
});

test('provider cache paths isolate profile UID, legacy empty profile, kind and provider identity', () => {
  const sanitize = loadSanitizer();
  const run = (profileId, omitProfileId = false) => {
    const raw = {
      'proxy-providers': {
        shared: { type: 'http', url: 'https://example.invalid/sub.yaml', path: '../../profiles/index.json' },
        other: { type: 'http', url: 'https://example.invalid/sub.yaml', path: '/etc/passwd' }
      },
      'rule-providers': {
        shared: { type: 'http', url: 'https://example.invalid/sub.yaml', path: '../../profiles/index.json' }
      }
    };
    if (omitProfileId) sanitize(raw, 7890); else sanitize(raw, 7890, profileId);
    return {
      proxyShared: raw['proxy-providers'].shared.path,
      proxyOther: raw['proxy-providers'].other.path,
      ruleShared: raw['rule-providers'].shared.path
    };
  };
  const legacyOmitted = run(undefined, true);
  const legacyEmpty = run('');
  const legacyDefault = run('__default__');
  const uidA = run('profile-uid-a');
  const uidARepeat = run('profile-uid-a');
  const uidB = run('profile-uid-b');
  for (const result of [legacyOmitted, legacyEmpty, legacyDefault, uidA, uidARepeat, uidB]) {
    assertSafeCachePath(result.proxyShared, 'proxy');
    assertSafeCachePath(result.proxyOther, 'proxy');
    assertSafeCachePath(result.ruleShared, 'rule');
  }
  assert.deepEqual(legacyEmpty, legacyOmitted, 'empty third argument uses the legacy namespace');
  assert.deepEqual(legacyDefault, legacyOmitted, 'explicit __default__ matches legacy namespace');
  assert.deepEqual(uidARepeat, uidA, 'same profile and identity yields stable paths');
  assert.notEqual(uidA.proxyShared, uidB.proxyShared, 'different profile UIDs must not share a cache directory');
  assert.notEqual(uidA.proxyShared, legacyOmitted.proxyShared);
  assert.notEqual(uidB.proxyShared, legacyOmitted.proxyShared);
  const parts = path => path.split('/');
  assert.notEqual(parts(uidA.proxyShared)[2], parts(uidB.proxyShared)[2], 'profile namespace hash segment differs');
  assert.equal(parts(uidA.proxyShared)[2], parts(uidA.ruleShared)[2], 'same profile shares only namespace segment');
  assert.equal(parts(uidA.proxyShared)[3], parts(uidA.ruleShared)[3], 'same provider name shares only name segment');
  assert.equal(parts(uidA.proxyShared)[4], parts(uidA.ruleShared)[4], 'same URL shares only URL segment');
  assert.equal(parts(uidA.proxyShared)[1], 'proxy');
  assert.equal(parts(uidA.ruleShared)[1], 'rule');
  assert.equal(parts(uidA.proxyShared)[2], parts(uidA.proxyOther)[2]);
  assert.notEqual(parts(uidA.proxyShared)[3], parts(uidA.proxyOther)[3], 'same profile and URL with different provider names differ');
  assert.equal(parts(uidA.proxyShared)[4], parts(uidA.proxyOther)[4]);
  assert.notEqual(uidA.proxyShared, uidA.proxyOther);
  const allPaths = [legacyOmitted, uidA, uidB].flatMap(result => [result.proxyShared, result.proxyOther, result.ruleShared]);
  assert.equal(new Set(allPaths).size, allPaths.length, 'all distinct profile/kind/name combinations yield distinct paths');
});

test('provider cache path changes with the full URL and stays stable for identical URLs', () => {
  const sanitizerA = loadSanitizer();
  const sanitizerB = loadSanitizer();
  const run = (sanitize, url, name = 'feed') => {
    const raw = { 'proxy-providers': {} };
    raw['proxy-providers'][name] = { type: 'http', url, path: '../../profiles/index.json' };
    sanitize(raw, 7890, 'profile-uid-url');
    return raw['proxy-providers'][name].path;
  };
  const base = 'https://sub.example.invalid/dl?token=one';
  const pA = run(sanitizerA, base);
  const pB = run(sanitizerB, base);
  assertSafeCachePath(pA, 'proxy');
  assert.equal(pA, pB, 'pure JS hash is deterministic across independent instances');
  assert.equal(run(sanitizerA, base), pA, 'same URL reuses the same cache path');
  const variants = [
    'https://sub.example.invalid/dl?token=two',
    'https://sub.example.invalid/dl?token=one#section',
    'https://sub.example.invalid/dl?token=one/',
    'https://sub.example.invalid/dl?token=one ',
    'https://other.example.invalid/dl?token=one',
    'https://sub.example.invalid/dl?token=one&extra=1'
  ];
  const seen = new Set([pA]);
  for (const variant of variants) {
    const path = run(sanitizerA, variant);
    assertSafeCachePath(path, 'proxy');
    assert.ok(!seen.has(path), 'URL change must invalidate the cache path: ' + variant);
    seen.add(path);
    assert.equal(path.split('/').slice(0, 4).join('/'), pA.split('/').slice(0, 4).join('/'));
    assert.ok(!path.includes('example.invalid'));
    assert.ok(!path.includes('token'));
  }
  for (const invalidUrl of ['', undefined, null, 42, { href: 'https://x.invalid' }, ['https://x.invalid']]) {
    const raw = { 'proxy-providers': { feed: { type: 'http', url: invalidUrl, path: '../../profiles/index.json' } } };
    assert.doesNotThrow(() => sanitizerA(raw, 7890, 'profile-uid-url'));
    assertSafeCachePath(raw['proxy-providers'].feed.path, 'proxy');
    assert.equal(raw['proxy-providers'].feed.url, invalidUrl);
  }
  assert.equal(run(sanitizerA, ''), run(sanitizerB, undefined), 'empty and non-string URLs still get a deterministic safe placeholder path');
  assert.notEqual(run(sanitizerA, ''), pA);
  const nameA = run(sanitizerA, base, 'provider-one');
  const nameB = run(sanitizerA, base, 'provider-two');
  assert.notEqual(nameA, nameB);
  assert.equal(nameA.split('/')[4], nameB.split('/')[4]);
  assert.equal(nameA.split('/')[2], pA.split('/')[2]);
});

test('malicious provider names stay bounded path segments and __proto__ does not pollute prototypes', () => {
  const sanitize = loadSanitizer();
  const protoBefore = Object.getOwnPropertyNames(Object.prototype).sort();
  const names = [
    '../evil', '..', '.', 'a/b', 'a' + BACKSLASH + 'b', '../../profiles/index.json',
    '中文供应商', '供应商🚀', '__proto__', 'constructor', 'prototype', 'toString', 'hasOwnProperty',
    '', 'x'.repeat(5000), 'name' + String.fromCharCode(0) + 'nul', './x', 'a/b/../c', '中文规则',
    'lone' + String.fromCharCode(0xd800), 'lone' + String.fromCharCode(0xdc00), 'lone' + String.fromCharCode(0xfffd)
  ];
  const entries = {};
  for (const name of names) {
    Object.defineProperty(entries, name, {
      value: { type: 'http', url: 'https://example.invalid/sub.yaml', path: '../../profiles/index.json', interval: 5 },
      enumerable: true, writable: true, configurable: true
    });
  }
  const ruleEntries = {};
  for (const name of ['__proto__', '../evil', 'a/b', '', '中文规则']) {
    Object.defineProperty(ruleEntries, name, {
      value: { type: 'http', url: 'https://example.invalid/sub.yaml', path: '../../profiles/index.json', behavior: 'domain' },
      enumerable: true, writable: true, configurable: true
    });
  }
  const raw = { 'proxy-providers': entries, 'rule-providers': ruleEntries };
  assert.doesNotThrow(() => sanitize(raw, 7890, 'profile-uid-names'));
  assert.deepEqual(Object.getOwnPropertyNames(Object.prototype).sort(), protoBefore, 'Object.prototype is not polluted');
  assert.equal(Object.prototype.path, undefined);
  assert.equal(Object.getPrototypeOf(entries), Object.prototype);
  assert.deepEqual(Object.keys(entries).sort(), [...names].sort(), 'all provider names including __proto__ are retained');
  const proxyPaths = new Set();
  for (const name of names) {
    const provider = entries[name];
    assert.equal(provider.type, 'http');
    assert.equal(provider.url, 'https://example.invalid/sub.yaml');
    assert.equal(provider.interval, 5);
    assertSafeCachePath(provider.path, 'proxy');
    assert.ok(provider.path.length < 160);
    assert.ok(!provider.path.includes('..'));
    assert.ok(!provider.path.includes(BACKSLASH));
    assert.ok(!proxyPaths.has(provider.path), 'provider names must not collide: ' + name.slice(0, 30));
    proxyPaths.add(provider.path);
  }
  assert.equal(Object.prototype.hasOwnProperty.call(entries, '__proto__'), true);
  const rulePaths = new Set();
  for (const provider of Object.values(ruleEntries)) {
    assertSafeCachePath(provider.path, 'rule');
    assert.equal(provider.behavior, 'domain');
    assert.ok(!rulePaths.has(provider.path));
    rulePaths.add(provider.path);
  }
  for (const [name, provider] of Object.entries(ruleEntries)) {
    assert.notEqual(provider.path, entries[name].path, 'same name in proxy and rule maps still differs: ' + name);
  }
  // Provider names as an own __proto__ key produced by JSON.parse.
  const parsed = JSON.parse('{"proxy-providers":{"__proto__":{"type":"http","url":"https://example.invalid/p.yaml","path":"../../profiles/index.json"}},"rule-providers":{"constructor":{"type":"http","url":"https://example.invalid/p.yaml","path":"../../x"}}}');
  assert.doesNotThrow(() => sanitize(parsed, 7890, 'profile-uid-names'));
  assert.equal(Object.prototype.hasOwnProperty.call(parsed['proxy-providers'], '__proto__'), true);
  assertSafeCachePath(parsed['proxy-providers']['__proto__'].path, 'proxy');
  assertSafeCachePath(parsed['rule-providers'].constructor.path, 'rule');
  assert.equal(Object.prototype.path, undefined);
  assert.deepEqual(Object.getOwnPropertyNames(Object.prototype).sort(), protoBefore);
});

test('safe file providers keep local paths and inline/unknown providers remain untouched', () => {
  const sanitize = loadSanitizer();
  const proxyProviders = {
    dot: { type: 'file', path: './fixture.yaml', interval: 300, 'health-check': { enable: true, url: 'https://probe.invalid/health' } },
    bare: { type: 'file', path: 'fixture.yaml' },
    nested: { type: 'file', path: 'sub/fixture.yaml' },
    deepDot: { type: 'file', path: './sub/dir/fixture.yaml' },
    unicode: { type: 'file', path: './供应商/配置.yaml' },
    doubleDotName: { type: 'file', path: 'a..b.yaml' },
    hidden: { type: 'file', path: '.hidden.yaml' },
    inline: {
      type: 'inline',
      payload: [{ name: 'self-inline', type: 'ss', server: '198.51.100.30', port: 443, cipher: 'aes-128-gcm', password: 'fixture-inline' }],
      path: '../../profiles/index.json',
      extra: { nested: [1, 'x', null, true] }
    },
    unknown: { type: 'future-provider', path: 'profiles/index.json', endpoint: 'https://example.invalid/unknown', extra: { keep: true } },
    missingType: { path: 'config.yaml', url: 'https://example.invalid/no-type' },
    numericType: { type: 7, path: '../x' },
    httpRewritten: { type: 'http', url: 'https://example.invalid/proxy.yaml', path: '../../profiles/index.json', interval: 600 }
  };
  const ruleProviders = {
    localRules: { type: 'file', path: './rules/ads.yaml', behavior: 'domain', format: 'yaml', interval: 86400 },
    inlineRules: { type: 'inline', payload: ['DOMAIN,ads.example.invalid'], behavior: 'domain', format: 'yaml', path: 'profiles/a.yaml' },
    unknownRules: { type: 'remote', path: '../x', behavior: 'domain' },
    missingRulePath: { type: 'file', behavior: 'domain' },
    httpRuleRewritten: { type: 'http', url: 'https://example.invalid/rule.yaml', path: '/etc/passwd', behavior: 'domain', format: 'yaml' }
  };
  const raw = {
    'proxy-providers': proxyProviders,
    'rule-providers': ruleProviders,
    proxies: [{ name: 'plain-node', type: 'ss', server: '198.51.100.40', port: 443, cipher: 'aes-128-gcm', password: 'fixture' }],
    rules: ['DOMAIN,example.invalid,DIRECT']
  };
  const snapshot = structuredClone(raw);
  const inlineRef = raw['proxy-providers'].inline;
  const inlineRuleRef = raw['rule-providers'].inlineRules;
  sanitize(raw, 7890, 'profile-uid-files');
  assertSafeCachePath(raw['proxy-providers'].httpRewritten.path, 'proxy');
  assertSafeCachePath(raw['rule-providers'].httpRuleRewritten.path, 'rule');
  assert.notEqual(raw['proxy-providers'].httpRewritten.path, snapshot['proxy-providers'].httpRewritten.path);
  assert.notEqual(raw['rule-providers'].httpRuleRewritten.path, snapshot['rule-providers'].httpRuleRewritten.path);
  for (const name of Object.keys(proxyProviders)) {
    if (name === 'httpRewritten') continue;
    assert.deepEqual(raw['proxy-providers'][name], snapshot['proxy-providers'][name], 'proxy provider ' + name + ' must be unchanged');
  }
  for (const name of Object.keys(ruleProviders)) {
    if (name === 'httpRuleRewritten') continue;
    assert.deepEqual(raw['rule-providers'][name], snapshot['rule-providers'][name], 'rule provider ' + name + ' must be unchanged');
  }
  assert.equal(raw['proxy-providers'].inline, inlineRef);
  assert.equal(raw['rule-providers'].inlineRules, inlineRuleRef);
  assert.deepEqual(raw['proxy-providers'].inline.payload, snapshot['proxy-providers'].inline.payload);
  assert.deepEqual(raw.proxies, snapshot.proxies);
  assert.deepEqual(raw.rules, snapshot.rules);
});

test('unsafe local file provider paths are rejected without leaking URLs or paths', () => {
  const sanitize = loadSanitizer();
  const secretUrl = 'https://secret.invalid/sub?token=TOP_SECRET_FILE';
  const unsafePaths = [
    '', '.', './', './.', '..', '../x', '../../etc/passwd', 'sub/../x', 'a/../b', 'a/./../b',
    '/etc/passwd', '/', '/tmp/fixture.yaml',
    'C:/Windows/win.ini', 'c:relative.yaml', 'C:' + BACKSLASH + 'Windows' + BACKSLASH + 'win.ini',
    'a' + BACKSLASH + 'b.yaml', 'sub' + BACKSLASH + 'fixture.yaml',
    'sub//fixture.yaml', 'sub/', './sub//a.yaml', 'fixture.yaml/.',
    'profiles', 'profiles/', 'profiles/index.json', 'profiles/a.yaml', './profiles/a.yaml', 'sub/../profiles/index.json',
    'PROFILES/index.json', 'Provider-Cache/x.yaml', 'provider-cache', 'provider-cache/a.yaml', './provider-cache/proxy/p-1/n-1/u.yaml',
    'geo', 'geo/geoip.dat', './geo/cn.mmdb', '.cache', '.cache/foo', 'desktop-drafts', 'desktop-drafts/draft.json',
    'config.yaml', './config.yaml', 'CONFIG.YAML', 'config.yaml.bak',
    'cache.db', './cache.db', 'cache.db-wal', 'cache.db-shm', 'cache.db-journal', 'cache.db.extra',
    'per_app_proxy.json', 'per_app_proxy.json.tmp', 'vpn_session.json', 'traffic_sessions.json', 'traffic_monthly.json', 'desktop_traffic_ledger.json', 'desktop_traffic_ledger.db',
    'geoip.dat', 'geosite.dat', 'asn.mmdb', 'country.mmdb', 'profile-parsed.cache',
    'bad' + String.fromCharCode(0) + 'name.yaml', 'bad' + String.fromCharCode(10) + 'name.yaml', 'bad' + String.fromCharCode(127) + 'name.yaml',
    'a'.repeat(4097)
  ];
  for (const key of ['proxy-providers', 'rule-providers']) {
    for (const unsafePath of unsafePaths) {
      const raw = {
        'proxy-providers': { httpSafe: { type: 'http', url: secretUrl, path: '../../profiles/index.json' } },
        'rule-providers': { httpSafe: { type: 'http', url: secretUrl, path: '../../profiles/index.json' } }
      };
      raw[key]['local'] = { type: 'file', path: unsafePath, interval: 300 };
      assert.throws(
        () => sanitize(raw, 7890, 'profile-sensitive-uid'),
        err => {
          assert.ok(err instanceof Error, 'must throw Error');
          assert.equal(err.message, 'PROVIDER_FILE_PATH_UNSAFE');
          assert.ok(!err.message.includes('secret.invalid'));
          assert.ok(!err.message.includes('TOP_SECRET_FILE'));
          assert.ok(!err.message.includes('profile-sensitive-uid'));
          if (unsafePath.length > 0 && unsafePath.length <= 200) {
            assert.ok(!err.message.includes(unsafePath));
          }
          return true;
        },
        key + ' path ' + JSON.stringify(unsafePath.slice(0, 80))
      );
    }
  }
});

test('file providers with non-string path are left for the kernel to reject', () => {
  const sanitize = loadSanitizer();
  const raw = {
    'proxy-providers': {
      missing: { type: 'file', interval: 300 },
      numeric: { type: 'file', path: 42 },
      object: { type: 'file', path: { bad: '../x' } },
      nullPath: { type: 'file', path: null },
      arrayPath: { type: 'file', path: ['../x'] }
    },
    'rule-providers': {
      noPath: { type: 'file', behavior: 'domain' },
      nullPath: { type: 'file', path: null }
    }
  };
  const before = structuredClone(raw);
  assert.doesNotThrow(() => sanitize(raw, 7890, 'uid'));
  assert.deepEqual(raw['proxy-providers'], before['proxy-providers']);
  assert.deepEqual(raw['rule-providers'], before['rule-providers']);
});

test('non-object provider maps and malformed entries are preserved for kernel validation', () => {
  const sanitize = loadSanitizer();
  const malformedMaps = [
    ['null', null],
    ['string', 'not-a-map'],
    ['number', 42],
    ['boolean', true],
    ['array', [{ type: 'http', url: 'https://example.invalid/a.yaml', path: '../../profiles/index.json' }]],
    ['empty-array', []]
  ];
  for (const [label, value] of malformedMaps) {
    for (const key of ['proxy-providers', 'rule-providers']) {
      const raw = {};
      raw[key] = structuredClone(value);
      const before = structuredClone(raw[key]);
      assert.doesNotThrow(() => sanitize(raw, 7890, 'uid'), label + ' ' + key);
      assert.deepEqual(raw[key], before, label + ' ' + key + ' must remain untouched');
      assert.equal(raw['mixed-port'], 7890);
    }
  }
  for (const key of ['proxy-providers', 'rule-providers']) {
    const raw = {};
    raw[key] = undefined;
    sanitize(raw, 7890, 'uid');
    assert.equal(Object.prototype.hasOwnProperty.call(raw, key), true);
    assert.equal(raw[key], undefined);
  }
  const raw = {
    'proxy-providers': {
      good: { type: 'http', url: 'https://example.invalid/good.yaml', path: '../../profiles/index.json' },
      nullEntry: null,
      stringEntry: 'http',
      numberEntry: 42,
      arrayEntry: [{ type: 'http', path: '../../x' }],
      headerless: { url: 'https://example.invalid/no-type.yaml', path: '../../x' },
      badType: { type: ['http'], path: '../../x' }
    }
  };
  const before = structuredClone(raw['proxy-providers']);
  sanitize(raw, 7890, 'uid');
  assertSafeCachePath(raw['proxy-providers'].good.path, 'proxy');
  assert.notEqual(raw['proxy-providers'].good.path, before.good.path);
  assert.equal(raw['proxy-providers'].good.type, 'http');
  assert.equal(raw['proxy-providers'].good.url, 'https://example.invalid/good.yaml');
  for (const name of ['nullEntry', 'stringEntry', 'numberEntry', 'arrayEntry', 'headerless', 'badType']) {
    assert.deepEqual(raw['proxy-providers'][name], before[name], name + ' must remain untouched');
  }
});

test('existing listener and control-plane sanitization has no regression with or without profileId', () => {
  const sanitize = loadSanitizer();
  for (const withProfile of [false, true]) {
    const raw = {
      'allow-lan': true, 'bind-address': '0.0.0.0', 'lan-allowed-ips': ['0.0.0.0/0', '192.168.1.0/24'], 'lan-disallowed-ips': ['127.0.0.1/32'],
      port: 1080, 'socks-port': 1081, 'redir-port': 1082, 'tproxy-port': 1083, 'mixed-port': 9090,
      listeners: [{ name: 'untrusted', type: 'mixed', port: 1080 }], tunnels: [{ network: 'tcp', address: '1.2.3.4:443', target: 'x' }],
      'tuic-server': { enable: true, listen: '0.0.0.0:443' }, 'ss-config': '/tmp/ss.json', 'vmess-config': '/tmp/vmess.json',
      authentication: ['user:pass'], 'skip-auth-prefixes': ['127.0.0.1/32'],
      proxies: [{ name: 'node', type: 'ss', server: '198.51.100.10', port: 443, cipher: 'aes-128-gcm', password: 'fixture' }],
      'proxy-groups': [{ name: 'PROXY', type: 'select', proxies: ['node'] }],
      rules: ['DOMAIN,example.invalid,PROXY', 'MATCH,DIRECT'],
      dns: { enable: true, nameserver: ['223.5.5.5'], fallback: ['https://dns.example.invalid/dns-query'] },
      hosts: { 'example.invalid': '198.51.100.20' },
      sniffer: { enable: true, sniff: { HTTP: { ports: [80, 443] } } },
      tls: { certificate: [], 'private-key': '' },
      'proxy-providers': { feed: { type: 'http', url: 'https://example.invalid/sub.yaml', path: '../../evil' } },
      'rule-providers': { rules: { type: 'file', path: './rules.yaml', behavior: 'domain' } }
    };
    for (const key of CONTROL_KEYS) raw[key] = 'https://untrusted.invalid/subscription-controlled';
    const preserved = structuredClone({
      proxies: raw.proxies, 'proxy-groups': raw['proxy-groups'], rules: raw.rules, dns: raw.dns,
      hosts: raw.hosts, sniffer: raw.sniffer, tls: raw.tls
    });
    if (withProfile) sanitize(raw, 7890, 'profile-uid'); else sanitize(raw, 7890);
    assert.equal(raw['allow-lan'], false);
    assert.equal(raw['bind-address'], '127.0.0.1');
    assert.deepEqual(raw['lan-allowed-ips'], ['127.0.0.1/32', '::1/128'], 'empty array rejects loopback in the real native filter');
    assert.deepEqual(raw['lan-disallowed-ips'], []);
    assert.equal(raw.port, 0); assert.equal(raw['socks-port'], 0); assert.equal(raw['redir-port'], 0); assert.equal(raw['tproxy-port'], 0);
    assert.equal(raw['mixed-port'], 7890);
    assert.equal(raw.listeners, undefined); assert.equal(raw.tunnels, undefined); assert.equal(raw['tuic-server'], undefined);
    assert.equal(raw['ss-config'], ''); assert.equal(raw['vmess-config'], '');
    assert.deepEqual(raw.authentication, []); assert.deepEqual(raw['skip-auth-prefixes'], []);
    for (const key of CONTROL_KEYS) {
      assert.equal(raw[key], undefined, key + ' must be cleared');
      assert.equal(Object.prototype.hasOwnProperty.call(JSON.parse(JSON.stringify(raw)), key), false, key + ' must be omitted at runtime');
    }
    assert.deepEqual({
      proxies: raw.proxies, 'proxy-groups': raw['proxy-groups'], rules: raw.rules, dns: raw.dns,
      hosts: raw.hosts, sniffer: raw.sniffer, tls: raw.tls
    }, preserved);
    assertSafeCachePath(raw['proxy-providers'].feed.path, 'proxy');
    assert.equal(raw['rule-providers'].rules.path, './rules.yaml');
  }
  const portCases = [[1024, 1024], [65535, 65535], [1023, 7890], [65536, 7890], [0, 7890], [80, 7890], [7890, 7890], [NaN, 7890], [-1, 7890]];
  for (const [input, expected] of portCases) {
    const raw = {};
    sanitize(raw, input, 'uid');
    assert.equal(raw['mixed-port'], expected, 'mixed-port fallback for ' + String(input));
    assert.equal(Object.prototype.hasOwnProperty.call(raw, 'proxy-providers'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(raw, 'rule-providers'), false);
  }
});
