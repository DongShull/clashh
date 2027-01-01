import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

const read = path => readFileSync(path, 'utf8');
const root = 'entry/src/main/ets/';
const source = read(root + 'viewmodel/ProxyViewModel.ets');
const method = source.slice(source.indexOf('  aiProbeStamp('), source.indexOf('  /** Bandwidth uses'));
const body = stripTypeScriptTypes('class Model { ' + method + ' }');
const identity = { profileId: 'A', configVersion: 'V', runtimeToken: 'T', configRevision: 2 };

function harness() {
  const calls = [], samples = [];
  let leases = 0;
  const Model = new Function('RpcMethod', 'beginDelayProbeUse', 'endDelayProbeUse', 'setTimeout',
    body + '; return Model;')({ AiProbe: 40 }, () => leases++, () => leases--, fn => fn());
  const vm = new Model();
  const client = {
    async request(method, args) {
      assert.equal(method, 40);
      calls.push(args);
      return JSON.stringify({ taskId: 'ai-1', state: args[0] === 'start' ? 'running' : 'done' });
    }
  };
  Object.assign(vm, {
    client, proxies: {}, proxyForGroup: n => vm.proxies[n], delayGroupRun: 1, switchEpoch: () => 1, runtimeIdentity: () => identity,
    prepareProbeClient: async () => ({ client, identity, switchEpoch: 1 }),
    sameRuntimeIdentity: (a, b) => a === b, hasProbeMember: () => true
  });
  return { calls, samples, vm, leases: () => leases,
    run: (group, stop = () => false) => vm.testAiProbe('A', group, stop, sample => samples.push(sample.state)) };
}

test('AI scopes the probe to a member and sends only identity and names', async () => {
  const h = harness();
  await h.run('G');
  assert.deepEqual(JSON.parse(h.calls[0][1]), {
    identity, 'proxy-name': 'A', 'group-name': 'G'
  });
  assert.deepEqual(h.calls.slice(1), [['query', 'ai-1']]);
  assert.deepEqual(h.samples, ['running', 'done']);
  assert.equal(h.leases(), 0);
});

test('group test starts once and cancels only its own task after dismissal or profile change', async () => {
  for (const dismiss of [true, false]) {
    const h = harness();
    await assert.rejects(h.run('', () => {
      if (h.samples.length && !dismiss) h.vm.delayGroupRun++;
      return dismiss && h.samples.length > 0;
    }), /cancelled/);
    assert.equal(JSON.parse(h.calls[0][1])['group-name'], '');
    assert.deepEqual(h.calls.slice(1), [['cancel', 'ai-1']]);
    assert.equal(h.leases(), 0);
  }
});

test('AI is available on all proxy pages and all dialog strings are translated', () => {
  for (const path of ['components/HomeProxySection', 'pages/ProxyPage', 'desktop/ProxyPage']) {
    const page = read(root + path + '.ets');
    assert.equal(page.match(/AiProbeButton\(\{/g)?.length, 2);
  }
  const ui = read(root + 'components/AiProbeButton.ets');
  const logic = read(root + 'service/AiProbe.ets');
  const keys = new Set([...(ui + logic).matchAll(/'(ai_\w+)'/g)].map(m => m[1]));
  assert.ok(keys.has('ai_note') && keys.has('ai_cancelled'));
  for (const locale of ['base', 'zh_CN', 'en_US']) {
    const strings = JSON.parse(read('entry/src/main/resources/' + locale + '/element/string.json')).string;
    for (const key of keys) assert.ok(strings.find(s => s.name === key)?.value, locale + '/' + key);
  }
});

const logic = stripTypeScriptTypes(read(root + 'service/AiProbe.ets').replaceAll('export ', ''));
const ai = new Function(logic + ';return {aiExit, aiExpired, aiVerdict};')();

test('changed selection or identity invalidates a completed probe and interrupts polling', async () => {
  const h = harness();
  h.vm.proxies.A = { name: 'A', type: 'Selector', now: 'one' };
  const before = h.vm.aiProbeStamp('A', '');
  await assert.rejects(h.run('', () => {
    if (h.samples.length) h.vm.proxies.A.now = 'two';
    return false;
  }), /cancelled/);
  assert.ok(ai.aiExpired(before, h.vm.aiProbeStamp('A', '')));
  assert.equal(h.calls.at(-1)[0], 'cancel');
  h.vm.proxies.A.now = 'one';
  h.vm.runtimeIdentity = () => ({ ...identity, runtimeToken: 'new' });
  assert.ok(ai.aiExpired(before, h.vm.aiProbeStamp('A', '')));
});

test('unknown verdicts stay unknown, fallback respects source priority and does not mix exits', () => {
  assert.equal(ai.aiVerdict('ok'), 'ai_unknown');
  const trace = { name: 'Claude', verdict: 'trace', ip: '192.0.2.1', loc: 'JP', asn: '', city: '', isp: '' };
  const backup = { ...trace, name: 'ipquery', ip: '192.0.2.2', loc: 'US', asn: 'AS123' };
  assert.match(ai.aiExit([trace]), /🇯🇵/);
  assert.match(ai.aiExit([trace, backup]), /192\.0\.2\.2.*\n🇺🇸.*AS123/);
  assert.doesNotMatch(ai.aiExit([trace, backup]), /JP/);
});

test('OHOS RPC and NAPI dispatch agree on AI method 40', () => {
  const ipc = read('proxy_core/src/flclash/ipc.go');
  assert.match(ipc, /AIProbe\s+ClashRpcType = 40/);
  assert.match(ipc, /\*wire.Method != int\(AIProbe\)/);
  assert.match(ipc, /case AIProbe:[^]*?handleAIProbe\(action, data\)/);
  assert.match(read('proxy_core/src/flclash/main_cgo.go'), /Export\("aiProbe", js.AsCallback\(aiProbe\)/);
  assert.match(read('proxy_core/src/main/ets/core/RpcProtocol.ets'), /AiProbe = 40/);
  assert.match(read(root + 'entryability/ClashVpnAbility.ets'), /case RpcMethod.AiProbe:[^]*?Native.aiProbe/);
});
