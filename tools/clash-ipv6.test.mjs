import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const compile = code => new Function(stripTypeScriptTypes("function fixture() {\n" + code.replace(/\bexport /g, "") + "\n}") + "; return fixture();")();
const defaults = compile(read('entry/src/main/ets/utils/ConfigDefaults.ts') +
  '\nreturn {defaultDnsConfig, defaultTunConfig, applyIpv6Config};');
const vpn = read('proxy_core/src/main/ets/core/ClashVpnService.ets');
const build = compile(vpn.match(/^export const DEFAULT_.*$/gm).join('\n') +
  '\nclass Service {\n' + vpn.slice(vpn.indexOf('  protected buildVpnConfig(')) +
  '\nreturn new Service().buildVpnConfig;');

test('IPv4 remains the default and dual stack adds a matching native prefix, DNS and ::/0', () => {
  const v4 = build();
  assert.equal(v4.isIPv6Accepted, false);
  assert.deepEqual(v4.dnsAddresses, ['172.19.0.2']);
  assert.equal(v4.routes.length, 1);
  const dual = build(true);
  assert.equal(dual.isIPv6Accepted, true);
  assert.deepEqual(dual.addresses[0], v4.addresses[0]);
  assert.deepEqual(dual.routes[0], v4.routes[0]);
  assert.deepEqual(dual.routes[1].destination, { address: {address: '::', family: 2}, prefixLength: 0 });
  assert.deepEqual(dual.dnsAddresses, ['172.19.0.2', 'fdfe:dcba:9876::2']);
  const addr = dual.addresses[1];
  assert.equal(addr.address.family, 2);
  const cidr = addr.address.address + '/' + addr.prefixLength;
  assert.ok(read('proxy_core/src/flclash/state/state.go').includes('DefaultIpv6Address = "' + cidr + '"'));
  const raw = { tun: defaults.defaultTunConfig(), dns: defaults.defaultDnsConfig() };
  defaults.applyIpv6Config(raw, true);
  assert.deepEqual(raw.tun['inet6-address'], [cidr]);
  assert.equal(raw.dns['fake-ip-range6'], 'fc00::/18');
  assert.equal(raw.dns.ipv6, true);
  assert.equal(raw.ipv6, true);
  assert.deepEqual(build(false), v4);
});

test('disabling IPv6 overrides profile flags and removes stale native and fake ranges on the wire', () => {
  const raw = { ipv6: true, dns: defaults.defaultDnsConfig(true), tun: {'inet6-address': ['::1/128']} };
  defaults.applyIpv6Config(raw, false);
  const sent = JSON.parse(JSON.stringify(raw));
  assert.equal(sent.ipv6, false);
  assert.equal(sent.dns.ipv6, false);
  assert.ok(!('fake-ip-range6' in sent.dns));
  assert.ok(!('inet6-address' in sent.tun));
  assert.deepEqual(sent.dns, defaults.defaultDnsConfig());
});

test('custom fake pool survives and redir-host does not acquire a fake pool', () => {
  const dns = { 'enhanced-mode': 'fake-ip', 'fake-ip-range6': 'fd12::/64', nameserver: ['1.1.1.1'] };
  defaults.applyIpv6Config({ dns }, true);
  assert.equal(dns['fake-ip-range6'], 'fd12::/64');
  assert.deepEqual(dns.nameserver, ['1.1.1.1']);
  const real = { 'enhanced-mode': 'redir-host' };
  defaults.applyIpv6Config({dns: real}, true);
  assert.deepEqual(real, { 'enhanced-mode': 'redir-host', ipv6: true });
});

test('only literal true enables IPv6 on mobile and desktop startup', async () => {
  const source = read('entry/src/main/ets/service/RuntimeSettings.ets').replace(/^import .*$/gm, '');
  const load = compile('return (preferences, deviceInfo) => {\n' + source + '\nreturn loadRuntimeSettings; };');
  for (const deviceType of ['phone', '2in1']) {
    for (const value of [undefined, true, false, 'false', 1]) {
      const preferences = {getPreferences: async () => ({get: (key, fallback) => key === 'ipv6' ? value : fallback})};
      assert.equal((await load(preferences, {deviceType})({})).ipv6, value === true);
    }
  }
});

test('phone allows offline preview but blocks live, connecting and unknown tunnels', async () => {
  const source = read('entry/src/main/ets/pages/SettingsPage.ets');
  const method = source.match(/  private async toggleIpv6\(\)[\s\S]*?\n  }/)[0];
  const make = compile('return (ClashClientState, RpcMethod) => new class {\n' + method + '\n};');
  const states = {Connecting: 1, Connected: 2, Disconnected: 0};
  for (const [state, reply, allowed] of [
    [0, {}, true], [1, {}, false], [2, {}, false],
    [2, {running: false, localRunning: false}, true],
    [2, {running: true, localRunning: false}, false],
    [2, {running: false, localRunning: true}, false]
  ]) {
    const page = make(states, {QueryTunnelState: 1});
    const writes = [];
    page.client = {getState: () => state, request: async () => JSON.stringify(reply)};
    page.toast = page.pageText = key => key;
    page.saveKey = async (...args) => { writes.push(args); return true; };
    await page.toggleIpv6();
    assert.deepEqual(writes, allowed ? [['ipv6', true]] : []);
    assert.equal(page.savingIpv6, false);
  }
});
