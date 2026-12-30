import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const read = p => readFileSync(new URL('../entry/src/main/ets/'+p, import.meta.url),'utf8');
test('privacy consent keeps the policy gate and expands only its noninteractive backing layer',()=>{
 for(const name of ['PrivacyConsent','PrivacyPolicy']){
  const page=read('pages/'+name+'.ets');assert.match(page,/expandSafeArea\(/);assert.match(page,/HitTestMode.None/);
  assert.ok(page.indexOf('expandSafeArea')<page.indexOf('PrivacyPolicyView({'));
 }
 const policy=read('components/PrivacyPolicyView.ets');assert.doesNotMatch(policy,/safeTop|safeBottom/);
 assert.match(policy,/Scroll\(\)/);assert.match(policy,/Divider\(\)/);assert.match(policy,/ButtonType.Capsule/);
 assert.ok(policy.indexOf('await acceptPrivacy(context)')<policy.indexOf('await router.replaceUrl'));
});
test('one About entry; update prefs live in Settings on both Harmony form factors',()=>{
 const more=read('pages/MorePage.ets');assert.equal((more.match(/route: 'about'/g)||[]).length,1);
 assert.doesNotMatch(read('pages/SettingsPage.ets'),/onOpenAbout|about_title|privacy_title|experience_changelog/);
 assert.doesNotMatch(read('pages/AboutPage.ets'),/AppReleaseNotice/);
 assert.match(read('pages/SettingsPage.ets'),/AppReleaseNotice\(\{ controls: true \}\)/);
 const desktop=read('desktop/SettingsPage.ets');assert.doesNotMatch(desktop.slice(desktop.indexOf('private aboutPane()'),desktop.indexOf('private managementSheet()')),/AppReleaseNotice/);
 assert.match(desktop,/AppReleaseNotice\(\{ controls: true, desktop: true/);
});
test('config swipe has only immediate actions; main group always uses automatic selection',()=>{
 const cfg=read('pages/ConfigurationPage.ets');const actions=cfg.slice(cfg.indexOf('private ProfileEditActions'),cfg.indexOf('private ProfilePinAction'));
 assert.match(actions,/config_edit/);assert.match(actions,/config_update/);assert.match(actions,/config_delete/);assert.doesNotMatch(actions,/config_auto|toggleAutomatic/);
 const group=read('components/HomeProxySection.ets');
 assert.doesNotMatch(group,/proxy_pin_short|proxy_unpin_short|home_proxy_pins|togglePin\(/);
 assert.match(group,/mainProxyPlan\(this\.vm\.groups, this\.vm\.proxies, this\.vm\.mode, '', this\.vm\.matchTarget/);
 assert.match(group,/this\.testGroup\(row\.group\)/);
});

test('settings safe-area scroll offset, uniform separators, and concise automatic update controls',()=>{
 const settings=read('pages/SettingsPage.ets');
 assert.match(settings,/contentStartOffset\(ROOT_TITLE_HEIGHT \+ this\.scrollInsets\.top \+ 12\)/);
 assert.match(settings,/contentEndOffset\(this\.scrollInsets\.bottom \+ 24\)/);
 assert.match(settings,/edgeToEdge\.measureScroll\(area\)/);
 assert.match(settings,/edgeToEdge\.measureSafe\(area\)/);
 const build=settings.slice(settings.indexOf('  build() {'),settings.indexOf('  GroupTitle('));
 assert.doesNotMatch(build,/pageText\('ip_auto_hint'\)/);
 assert.match(build,/'dns'\)\s*Divider\(\)[\s\S]*?'port'\)\s*Divider\(\)[\s\S]*?'domestic'\)/);
 const release=read('components/AppReleaseNotice.ets');
 const builder=release.slice(release.indexOf('@Builder private desktopNotice()'));
 assert.doesNotMatch(builder,/checkAppRelease\(true\)|release_check_now|release_auto_hint|releaseNoticeCopy\(this\.lang, 'autoHint'\)/);
 assert.match(builder,/checkAppRelease\(false\)/);
 assert.match(builder,/ignoreReleaseTag\(this\.newTag\)/);
});

test('about links consolidated and privacy policy/release notes directly accessible beside About',()=>{
 const about=read('pages/AboutPage.ets');const more=read('pages/MorePage.ets');
 assert.doesNotMatch(about,/PrivacyPolicyLink|experience_changelog|experience_provenance/);
 assert.match(about,/experience_source[^\n]*CLASHH_SOURCE/);
 assert.doesNotMatch(about,/experience_license|NOTICE\.md/);
 assert.match(about,/about_license[^\n]*APP_LICENSE_ID/);
 assert.equal((about.match(/this\.ProjectLink\(/g)||[]).length,1);
 assert.match(more,/key: 'information'[\s\S]*?about_title[^\n]*route: 'about'[\s\S]*?experience_changelog[^\n]*route: 'changelog'[\s\S]*?privacy_title[^\n]*route: 'privacy'/);
 assert.ok(more.indexOf("key: 'information'")>more.indexOf("key: 'app'"));
 assert.equal((more.match(/this\.openEntry\(item\.route\)/g)||[]).length,2);
 const desktop=read('desktop/SettingsPage.ets');
 const pane=desktop.slice(desktop.indexOf('private aboutPane()'),desktop.indexOf('private managementSheet()'));
 assert.doesNotMatch(pane,/Release notes|版本记录|隐私政策|NOTICE\.md/);
 assert.equal((pane.match(/this\.aboutLink\(/g)||[]).length,1);
 assert.match(desktop,/shortAction\(L\(this\.lang, '更新记录', 'Release notes'\)/);
});

test('about uses exact project license and source pin without requiring a running VPN',()=>{
 const lock=readFileSync(new URL('../kernel/upstream.sh',import.meta.url),'utf8');
 const notice=readFileSync(new URL('../NOTICE.md',import.meta.url),'utf8');
 const identity=read('common/ProjectIdentity.ets');
 const branch=lock.match(/MIHOMO_BRANCH="([^"]+)"/)[1];
 const commit=lock.match(/MIHOMO_COMMIT="([0-9a-f]{40})"/)[1];
 assert.ok(identity.includes("BUNDLED_CORE_BRANCH: string = '"+branch+"'"));
 assert.ok(identity.includes("BUNDLED_CORE_COMMIT: string = '"+commit+"'"));
 assert.match(notice,/GPL-3\.0-only/);
 assert.match(identity,/APP_LICENSE_ID: string = 'GPL-3\.0-only'/);
 assert.match(identity,/BUNDLED_CORE_BASE_VERSION: string = 'v1\.19\.36'/);
 assert.match(identity,/BUNDLED_CORE_AHEAD: number = 0/);
 assert.match(identity,/BUNDLED_CORE_AHEAD > 0 \? '\+' \+ BUNDLED_CORE_AHEAD/);
 assert.equal(branch,'v1.19.36');
 assert.equal(commit,'d3dadabf36a8bc9b957f3b023e2b41d47cc17cd0');
 const kernel=readFileSync(new URL('../kernel/README.md',import.meta.url),'utf8');
 assert.ok(kernel.includes('mihomo v1.19.36'));
 assert.ok(kernel.includes('releases/tag/'+branch));
 assert.ok(kernel.includes(commit));
 assert.match(read('pages/AboutPage.ets'),/about_kernel[^\n]*BUNDLED_CORE_LABEL/);
 assert.match(read('desktop/SettingsPage.ets'),/summaryLine\(L\(this\.lang, '内核', 'Core'\), BUNDLED_CORE_LABEL\)/);
 assert.match(read('desktop/SettingsPage.ets'),/APP_LICENSE_ID\)/);
 for(const lang of ['base','zh_CN','en_US']){
  const data=JSON.parse(readFileSync(new URL('../entry/src/main/resources/'+lang+'/element/string.json',import.meta.url),'utf8')).string;
  assert.equal(data.find(x=>x.name==='about_license').value,lang==='en_US'?'Open-source license':'开源协议');
 }
});


test('tool entries use distinct native symbols for all nine routes',()=>{
 const more=read('pages/MorePage.ets');
 const entries=[...more.matchAll(/icon: \$r\('sys\.symbol\.([^']+)'\),[^\n]*route: '([^']+)'/g)];
 assert.equal(entries.length,9);
 assert.equal(new Set(entries.map(entry=>entry[1])).size,9);
 const icons=Object.fromEntries(entries.map(entry=>[entry[2],entry[1]]));
 assert.equal(icons.resources,'folder_fill');
 assert.equal(icons.backup,'archivebox_fill');
 assert.equal(icons.logs,'doc_text');
 assert.equal(icons.changelog,'clock_arrow_2_circlepath');
});
