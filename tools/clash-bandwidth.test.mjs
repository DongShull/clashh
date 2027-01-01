import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

const read = path => readFileSync(path, 'utf8');
const root = 'entry/src/main/ets/';
const source = read(root + 'viewmodel/ProxyViewModel.ets');
const method = source.slice(source.indexOf('  async testBandwidth('), source.indexOf('  async testDelay('));
const body = stripTypeScriptTypes('class Model { ' + method + ' }');
const identity = { profileId: 'A', configVersion: 'V', runtimeToken: 'T', configRevision: 2 };

function harness() {
  const calls = [], samples = [];
  let leases = 0;
  const Model = new Function('RpcMethod', 'beginDelayProbeUse', 'endDelayProbeUse', 'setTimeout',
    body + '; return Model;')({ BandwidthTest: 39 }, () => leases++, () => leases--, fn => fn());
  const vm = new Model();
  const client = {
    async request(method, args) {
      assert.equal(method, 39);
      calls.push(args);
      return JSON.stringify({ taskId: 'bw-1', state: args[0] === 'start' ? 'running' : 'done' });
    }
  };
  Object.assign(vm, {
    client, delayGroupRun: 1, switchEpoch: () => 1, runtimeIdentity: () => identity,
    prepareProbeClient: async () => ({ client, identity, switchEpoch: 1 }),
    sameRuntimeIdentity: (a, b) => a === b, hasProbeMember: () => true
  });
  return { calls, samples, vm, leases: () => leases,
    run: (group, stop = () => false) => vm.testBandwidth('A', group, 'https://test/down', '',
      10, 0, stop, sample => samples.push(sample.state)) };
}

test('bandwidth scopes a node to its group and reports snapshots with upload disabled', async () => {
  const h = harness();
  await h.run('G');
  assert.deepEqual(JSON.parse(h.calls[0][1]), {
    identity, 'proxy-name': 'A', 'group-name': 'G', 'download-url': 'https://test/down',
    'upload-url': '', 'download-bytes': 10485760, 'upload-bytes': 0
  });
  assert.deepEqual(h.calls.slice(1), [['query', 'bw-1']]);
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
    assert.deepEqual(h.calls.slice(1), [['cancel', 'bw-1']]);
    assert.equal(h.leases(), 0);
  }
});

test('bandwidth is available on all proxy pages and all dialog strings are translated', () => {
  for (const path of ['components/HomeProxySection', 'pages/ProxyPage', 'desktop/ProxyPage']) {
    const page = read(root + path + '.ets');
    assert.equal(page.match(/BandwidthButton\(\{/g)?.length, 2);
  }
  const ui = read(root + 'components/BandwidthButton.ets');
  const keys = new Set([...ui.matchAll(/app\.string\.(bw_\w+)/g)].map(m => m[1]));
  assert.ok(keys.has('bw_timeout') && keys.has('bw_cancelled'));
  for (const locale of ['base', 'zh_CN', 'en_US']) {
    const strings = JSON.parse(read('entry/src/main/resources/' + locale + '/element/string.json')).string;
    for (const key of keys) assert.ok(strings.find(s => s.name === key)?.value, locale + '/' + key);
  }
});
