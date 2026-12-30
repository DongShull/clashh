import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';

const read = (name) => readFileSync(new URL('../entry/src/main/ets/' + name, import.meta.url), 'utf8');
const plain = (source) => stripTypeScriptTypes(source.replace(/^import[\s\S]*?;\n/gm, '').replace(/\bexport /g, ''));

function initialOptionState() {
  return { mode: 'rule', mixedPort: 7890, dns: 'old-dns', domesticDirect: false, mtu: 1400 };
}

// Execute the real ClashVpnServiceImpl class extracted from production source. Only NAPI/platform
// boundaries are stubbed; dispatch, identity parsing/verification, validation and state transitions are real.
function vpnFixture(overrides = {}) {
  const effects = { loads: [], resolves: [], dns: [] };
  const state = { nativeRaw: '', deviceType: '2in1', onResolve: null, onLoad: null, onDns: null, logs: [] };
  class ClashVpnService {
    constructor(context) { this.context = context; }
  }
  class VpnMutationQueue {}
  class MonthlyTrafficRecorder { constructor(context) { this.context = context; } }
  const getRuntimeIdentity = () => state.nativeRaw;
  const hilog = { info: (...args) => state.logs.push(args), warn: () => {}, error: () => {} };
  const I18n = { t: (key, ...args) => args.length > 0 ? key + ':' + args.join(',') : key };
  const RpcMethod = { SetOptionState: 25 };
  const deviceInfo = { get deviceType() { return state.deviceType; } };
  const updateDns = async (dns) => {
    effects.dns.push(dns);
    if (state.onDns) await state.onDns(dns);
  };
  const source = read('entryability/ClashVpnAbility.ets');
  const start = source.indexOf('export class ClashVpnServiceImpl');
  assert.ok(start >= 0, 'production ClashVpnServiceImpl class must exist');
  const Ability = new Function(
    'ClashVpnService', 'VpnMutationQueue', 'MonthlyTrafficRecorder', 'getRuntimeIdentity', 'hilog', 'TAG',
    'I18n', 'RpcMethod', 'deviceInfo', 'updateDns',
    plain(source.slice(start)) + ';return ClashVpnServiceImpl;'
  )(ClashVpnService, VpnMutationQueue, MonthlyTrafficRecorder, getRuntimeIdentity, hilog, 'ClashVpnAbility',
    I18n, RpcMethod, deviceInfo, updateDns);
  const ability = new Ability({ filesDir: '/fixture' });
  Object.assign(ability, {
    coreInitialized: true, loadedProfileId: 'A', loadedConfigVersion: 'v1', configRevision: 1,
    loadedRuntimeToken: 'tokA', optionState: initialOptionState(), appliedDnsOverride: 'old-dns',
    running: false, ...overrides
  });
  ability.loadProfile = async (...args) => {
    effects.loads.push(args);
    if (state.onLoad) await state.onLoad(...args);
    return '{"status":"ok"}';
  };
  ability.resolveGlobalModeSwitch = async (...args) => {
    effects.resolves.push(args);
    if (state.onResolve) await state.onResolve(...args);
    return 'legacy-exit';
  };
  const call = (options, skipReload, ...identityTail) => {
    const params = [JSON.stringify(options)];
    if (skipReload !== undefined || identityTail.length > 0) params.push(skipReload);
    if (identityTail.length > 0) params.push(...identityTail);
    return ability.dispatch(null, { method: 25, params });
  };
  const currentIdentity = { profileId: 'A', configVersion: 'v1', configRevision: 1, runtimeToken: 'tokA' };
  return { ability, effects, state, call, currentIdentity, initialOption: initialOptionState() };
}

function assertNoSideEffects(f, initialRef, label) {
  assert.deepEqual(f.effects, { loads: [], resolves: [], dns: [] }, label + ': no Load, global switch or DNS update');
  assert.equal(f.ability.optionState, initialRef, label + ': optionState object was never replaced');
  assert.deepEqual(f.ability.optionState, f.initialOption, label + ': optionState values unchanged');
  assert.equal(f.ability.appliedDnsOverride, 'old-dns', label + ': applied DNS override unchanged');
}

test('SetOptionState rejects missing, expired and cross-profile identities before reload, resolve, DNS or option-state side effects', async () => {
  const changingOptions = { mode: 'global', mixedPort: 7891, dns: 'new-dns' };
  {
    const f = vpnFixture();
    const initialRef = f.ability.optionState;
    for (const tail of [[], [false], [false, undefined], [false, null]]) {
      await assert.rejects(f.call(changingOptions, ...tail), /CONFIG_IDENTITY_MISMATCH/, 'missing identity ' + JSON.stringify(tail));
      assertNoSideEffects(f, initialRef, 'missing identity ' + JSON.stringify(tail));
    }
    assert.equal(f.ability.configRevision, 1);
  }
  {
    const f = vpnFixture();
    const initialRef = f.ability.optionState;
    const staleIdentities = [
      { profileId: 'B', configVersion: 'v1', configRevision: 1, runtimeToken: 'tokA' },
      { profileId: 'A', configVersion: 'v2', configRevision: 1, runtimeToken: 'tokA' },
      { profileId: 'A', configVersion: 'v1', configRevision: 2, runtimeToken: 'tokA' },
      { profileId: 'A', configVersion: 'v1', configRevision: 0, runtimeToken: 'tokA' },
      { profileId: 'A', configVersion: 'v1', configRevision: 1, runtimeToken: 'tokB' }
    ];
    for (const skipReload of [false, true]) {
      for (const identity of staleIdentities) {
        const label = 'skipReload=' + skipReload + ' ' + JSON.stringify(identity);
        await assert.rejects(f.call(changingOptions, skipReload, JSON.stringify(identity)), /CONFIG_IDENTITY_MISMATCH/, label);
        assertNoSideEffects(f, initialRef, label);
      }
    }
    assert.equal(f.ability.configRevision, 1);
  }
  {
    // Page still believes it holds profile A/v1 while the native kernel has already moved to B/v2.
    for (const skipReload of [false, true]) {
      const f = vpnFixture();
      const initialRef = f.ability.optionState;
      f.state.nativeRaw = JSON.stringify({ status: 'ok', profileId: 'B', configVersion: 'v2', configRevision: 3, runtimeToken: 'tokB' });
      await assert.rejects(f.call(changingOptions, skipReload, JSON.stringify(f.currentIdentity)),
        /CONFIG_IDENTITY_MISMATCH/, 'A page to B kernel skipReload=' + skipReload);
      assertNoSideEffects(f, initialRef, 'A page to B kernel');
      assert.equal(f.ability.loadedProfileId, 'B', 'native runtime identity is authoritative');
      assert.equal(f.ability.loadedConfigVersion, 'v2');
      assert.equal(f.ability.loadedRuntimeToken, 'tokB');
      assert.equal(f.ability.configRevision, 3);
    }
  }
});

test('SetOptionState rejects malformed identity payloads even on skipReload hot updates without touching state', async () => {
  const options = { mode: 'rule', mixedPort: 7891, dns: 'new-dns' };
  const malformed = [
    '{', '', 'null', '[]', '"text"', '123', 'true',
    '{}',
    '{"profileId":"A","configVersion":"v1","configRevision":1}',
    '{"profileId":"","configVersion":"v1","configRevision":1,"runtimeToken":"tokA"}',
    '{"profileId":"A","configVersion":"","configRevision":1,"runtimeToken":"tokA"}',
    '{"profileId":"A","configVersion":"v1","configRevision":1,"runtimeToken":""}',
    '{"profileId":"A","configVersion":"v1","configRevision":-1,"runtimeToken":"tokA"}',
    '{"profileId":"A","configVersion":"v1","configRevision":1.5,"runtimeToken":"tokA"}',
    '{"profileId":"A","configVersion":"v1","configRevision":"1","runtimeToken":"tokA"}',
    '{"profileId":"A","configVersion":"v1","configRevision":null,"runtimeToken":"tokA"}',
    '{"profileId":"A","configVersion":"v1","configRevision":9007199254740992,"runtimeToken":"tokA"}',
    '{"profileId":"A","configVersion":"v1","runtimeToken":"tokA"}',
    [], {}, { profileId: 'A', configVersion: 'v1', runtimeToken: 'tokA' }
  ];
  for (const skipReload of [false, true]) {
    const f = vpnFixture();
    const initialRef = f.ability.optionState;
    for (const payload of malformed) {
      const label = 'skipReload=' + skipReload + ' payload=' + JSON.stringify(payload);
      await assert.rejects(f.call(options, skipReload, payload), /CONFIG_IDENTITY_MISMATCH/, label);
      assertNoSideEffects(f, initialRef, label);
    }
    assert.equal(f.ability.configRevision, 1, 'no hot DNS update ran for malformed identities');
  }
});

test('SetOptionState rechecks runtime identity after awaiting global-mode resolution and never loads on rotation', async () => {
  const f = vpnFixture();
  const initialRef = f.ability.optionState;
  f.state.onResolve = async () => {
    f.state.nativeRaw = JSON.stringify({ status: 'ok', profileId: 'A', configVersion: 'v2', configRevision: 2, runtimeToken: 'tokB' });
  };
  await assert.rejects(f.call({ mode: 'global', mixedPort: 7891, dns: 'new-dns' }, false, JSON.stringify(f.currentIdentity)),
    /CONFIG_IDENTITY_MISMATCH/);
  assert.deepEqual(f.effects.resolves, [['A']], 'global switch was awaited once');
  assert.deepEqual(f.effects.loads, [], 'loadProfile never ran after rotation');
  assert.deepEqual(f.effects.dns, []);
  assert.equal(f.ability.optionState, initialRef, 'optionState was not assigned before the recheck');
  assert.deepEqual(f.ability.optionState, f.initialOption);
  assert.equal(f.ability.appliedDnsOverride, 'old-dns');
  assert.equal(f.ability.loadedConfigVersion, 'v2');
  assert.equal(f.ability.loadedRuntimeToken, 'tokB');
  assert.equal(f.ability.configRevision, 2);
});

test('SetOptionState keeps skipReload=true legacy hot updates without identity while validating and applying identity when supplied', async () => {
  const hotOptions = { mode: 'global', mixedPort: 7891, dns: 'new-dns' };
  {
    const f = vpnFixture();
    assert.equal(await f.call(hotOptions, true), '{"status":"ok"}');
    assert.deepEqual(f.effects.loads, []);
    assert.deepEqual(f.effects.resolves, []);
    assert.deepEqual(f.effects.dns, ['new-dns']);
    assert.deepEqual(f.ability.optionState, { mode: 'global', mixedPort: 7891, dns: 'new-dns', domesticDirect: false, mtu: 1400 });
    assert.equal(f.ability.appliedDnsOverride, 'new-dns');
    assert.equal(f.ability.configRevision, 2);
  }
  {
    const f = vpnFixture();
    assert.equal(await f.call(hotOptions, true, JSON.stringify(f.currentIdentity)), '{"status":"ok"}');
    assert.deepEqual(f.effects.loads, []);
    assert.deepEqual(f.effects.resolves, []);
    assert.deepEqual(f.effects.dns, ['new-dns']);
    assert.equal(f.ability.optionState.mode, 'global');
    assert.equal(f.ability.optionState.dns, 'new-dns');
    assert.equal(f.ability.appliedDnsOverride, 'new-dns');
    assert.equal(f.ability.configRevision, 2);
  }
  {
    // The full reload path with the current identity still verifies, inherits GLOBAL exit and reloads once.
    const f = vpnFixture();
    assert.equal(await f.call({ mode: 'global', mixedPort: 7891, dns: 'new-dns' }, false,
      JSON.stringify(f.currentIdentity)), '{"status":"ok"}');
    assert.deepEqual(f.effects.resolves, [['A']]);
    assert.deepEqual(f.effects.loads, [['A', 'legacy-exit']]);
    assert.deepEqual(f.effects.dns, [], 'reload path does not separately hot-update DNS');
    assert.equal(f.ability.optionState.mode, 'global');
    assert.equal(f.ability.optionState.mixedPort, 7891);
    assert.equal(f.ability.configRevision, 1);
    assert.equal(f.ability.appliedDnsOverride, 'old-dns');
  }
});
