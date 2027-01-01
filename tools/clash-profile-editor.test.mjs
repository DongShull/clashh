import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';

const read = name => readFileSync(new URL('../entry/src/main/' + name, import.meta.url), 'utf8');
function load(name, names, bindings = {}) {
  const code = read('ets/utils/' + name + '.ts').replace(/^import .*;$/gm, '').replace(/\bexport /g, '');
  return new Function(...Object.keys(bindings), stripTypeScriptTypes(code) + ';return {' + names + '}')(...Object.values(bindings));
}
const preview = load('DesktopConfigPreview', 'desktopConfigDiff,redactDesktopConfig');
const editor = load('ProfileEditHelper', 'editorPages,PAGE_CHARS,safeConfigDiff,ruleTargets,classifyProfileEditErrorKey', preview);

test('paged edits preserve CRLF, blank lines, final newline and astral characters', () => {
  const limit = editor.PAGE_CHARS;
  for (const text of ['', 'a\n'.repeat(200), '\r\n'.repeat(401),
    'a'.repeat(limit - 1) + '😀\r\n', 'a'.repeat(limit - 1) + '\r\nend',
    '字'.repeat(1024 * 1024 * 3), 'x'.repeat(10 * 1024 * 1024)]) {
    const pages = editor.editorPages(text);
    assert.ok(pages.length);
    assert.equal(pages.join(''), text);
    for (const part of pages) {
      assert.ok(part.length <= limit && part.isWellFormed());
      assert.ok(!part.endsWith('\r'));
    }
  }
  const pages = editor.editorPages('a\n'.repeat(201));
  assert.equal(pages.length, 2);
  pages[0] += 'new\n';
  assert.equal(pages.join(''), 'a\n'.repeat(200) + 'new\na\n');
});

test('policy options deduplicate node and group names while ignoring malformed entries', () => {
  assert.deepEqual(editor.ruleTargets({ proxies: [null, {name:'DIRECT'}, {name:'节点'}],
    'proxy-groups': [{name:'节点'}, {name:'组'}] }), ['DIRECT','REJECT','REJECT-DROP','PASS','节点','组']);
});

test('save diff does not expose credentials or alter the profile', () => {
  const before = {proxies:[{password:'secret-one',server:'hidden.invalid'}],rules:['MATCH,DIRECT']};
  const after = {proxies:[{password:'secret-two',server:'hidden.invalid'}],rules:['MATCH,REJECT'], 'unified-delay':false};
  const diff = editor.safeConfigDiff(before, after);
  assert.match(diff, /MATCH,REJECT/);
  assert.match(diff, /unified-delay/);
  assert.doesNotMatch(diff, /secret-|hidden.invalid/);
  assert.equal(after.proxies[0].password, 'secret-two');
  assert.equal(editor.classifyProfileEditErrorKey(Error('password: private')), '');
  assert.equal(editor.classifyProfileEditErrorKey(Error('DESKTOP_LOCAL_ROLLBACK_FAILED')), 'config_editor_err_rollback_failed');
});

test('editor resources resolve in all locales and only validated review can save', () => {
  const page = read('ets/pages/ProfileEditorPage.ets');
  const all = [page,read('ets/pages/ConfigurationPage.ets'),read('ets/components/ProfileParameterFields.ets'),
    read('ets/utils/ProfileEditHelper.ts')].join('\n');
  for (const locale of ['base','zh_CN','en_US']) {
    const strings = JSON.parse(read('resources/' + locale + '/element/string.json')).string;
    const keys = new Set(strings.filter(x=>x.value).map(x=>x.name));
    for (const key of all.match(/config_editor_\w+|config_new_yaml/g)) assert.ok(keys.has(key), locale + '/' + key);
  }
  assert.match(page, /await this.repo.checkDesktopContent\(content, rules, params\);[\s\S]*this.review = true/);
  assert.match(page, /action === 'save' && this.review/);
  assert.match(page, /applyDesktopRules\(this.uid, rules, this.profile, this.source\)/);
  assert.match(page, /applyDesktopConfigOverrides\(this.uid, params, this.profile, this.source\)/);
});

test('large rule diff includes a late change without rendering thousands of unchanged lines', () => {
  const rules = Array.from({ length: 50000 }, (_, i) => 'DOMAIN,' + i + '.example,DIRECT');
  const diff = editor.safeConfigDiff({rules}, {rules:rules.concat('MATCH,REJECT')});
  assert.ok(diff.length < 200);
  assert.match(diff, /#50001/);
  assert.match(diff, /MATCH,REJECT/);
  assert.equal(rules.length, 50000);
});

function phoneHarness(mode, profile) {
  const page = read('ets/pages/ProfileEditorPage.ets');
  const body = page.slice(page.indexOf('interface RuleRow'), page.indexOf('  @Builder'))
    .replace('@Component', '').replace('export struct', 'class').replaceAll('@State ', '');
  const writes = [];
  const validated = [];
  class Repo {
    async list() { return {profiles:[profile]}; }
    async checkDesktopContent(...args) {
      validated.push(args);
      if (args[0] === 'bad') throw Error('DESKTOP_YAML_CORE_INVALID');
    }
    async applyDesktopRules(...args) { writes.push(args); }
    async applyDesktopConfigOverrides(...args) { writes.push(args); }
    async createDesktopLocal(...args) { writes.push(args); }
  }
  const deps = {
    ...editor, ...preview,
    ...load('DesktopRuleEditor', 'splitDesktopRules,buildDesktopRule,replaceDesktopRule,moveDesktopRule,parseDesktopEditableRule'),
    ...load('DesktopRuleOverride','applyDesktopRuleOverride'),
    ...load('DesktopConfigOverride','applyDesktopConfigOverride'),
    ProfileRepository:Repo, ProfileType:{Remote:'remote'},
    DesktopConfigDraftStore:class { async read() {} async remove() {} },
    Scroller:class { scrollEdge() {} }, Edge:{Top:0}, I18n:{t:key=>key},
    fileIo:{stat:async()=>({size:12}),readText:async()=>'original'},
    parseConfigContentAsync:async()=>({ rules:['MATCH,DIRECT'] }),
    showClashToast:()=>{}
  };
  const Page = new Function(...Object.keys(deps),stripTypeScriptTypes(body+'\n}')+';return ProfileEditorPage;')(...Object.values(deps));
  Page.prototype.getUIContext = ()=>({getHostContext:()=>({filesDir:'/fixture'})});
  const instance = new Page();
  Object.assign(instance, {mode,uid:profile?.uid ?? '',confirm:async()=>true});
  return {instance,writes,validated};
}

test('invalid YAML never reaches create, and leaving review invalidates the save gate', async () => {
  const {instance:p,writes} = phoneHarness('new');
  await p.run('load');
  p.title = 'test';
  p.setText('bad');
  await p.run('check');
  await p.run('save');
  assert.equal(p.review,false);
  assert.equal(p.status,'config_editor_err_core_invalid');
  assert.equal(writes.length,0);
  p.setText('good');
  await p.run('check');
  assert.equal(p.review,true);
  p.back();
  await p.run('save');
  assert.equal(writes.length,0);
  await p.run('check');
  await p.run('save');
  assert.deepEqual(writes,[['test','good']]);
});

test('structured rule edit, reorder and inherit use one text draft and preserve existing parameters', async () => {
  const profile = {uid:'a',type:'remote',desktopConfigOverride:{'unified-delay':false}};
  const {instance:p,writes,validated} = phoneHarness('rules',profile);
  await p.run('load');
  p.match='example.org';
  p.changeRule('write',-1);
  p.changeRule('up',1);
  assert.equal(p.pages.join(''),'DOMAIN-SUFFIX,example.org,DIRECT\nMATCH,DIRECT');
  await p.run('check');
  assert.deepEqual(validated[0],['original',p.pages.join('').split('\n'),profile.desktopConfigOverride]);
  assert.equal(writes.length,0);
  p.back();
  p.inherit=true;
  await p.run('check');
  await p.run('save');
  assert.deepEqual(writes,[['a',undefined,profile,'original']]);
});

test('parameter review preserves false and validates against the saved rule override', async () => {
  const profile = {uid:'a',desktopRuleOverride:['MATCH,REJECT']};
  const {instance:p,writes,validated} = phoneHarness('params',profile);
  await p.run('load');
  p.delay='off';
  p.logLevel='warning';
  await p.run('check');
  const config = {'unified-delay':false,'log-level':'warning'};
  assert.deepEqual(validated,[['original',profile.desktopRuleOverride,config]]);
  await p.run('save');
  assert.deepEqual(writes,[['a',config,profile,'original']]);
});
