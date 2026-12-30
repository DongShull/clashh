import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
const read = name => readFileSync(new URL('../entry/src/main/ets/service/'+name,import.meta.url),'utf8');
const source = s => stripTypeScriptTypes(s.replace(/^import .*;$/gm,'').replace(/\bexport /g,''));
const importCode= source(read('ExternalImport.ets').split('class ExternalImportInbox')[0]);
const parse=new Function('isHttpSubscription','normalizeProfileInput','isShareLinkPayload',importCode+';return parseExternalImport')(
  s=>/^https?:\/\//i.test(s),s=>s.trim(),s=>/^vless:\/\//i.test(s));
test('system import decodes a subscription exactly once and preserves query tokens',()=>{
 const url='https://example.invalid/sub?x=1&name=%2B';
 for(const scheme of ['clashborbo://import','clashbrobo://import','clashh://install-config','clash://install-config']) {
   assert.equal(parse(scheme+'?url='+encodeURIComponent(url)+'&name=sample'),url);
 }
 assert.equal(parse('clashbrobo://import?url='+encodeURIComponent('vless://sample@example.invalid:443')),'vless://sample@example.invalid:443');
});
test('system import rejects unrelated actions, duplicate payloads, malformed encoding and unsafe schemes',()=>{
 for(const u of ['clashbrobo://other?url=https%3A%2F%2Fexample.invalid','clashbrobo://import?url=x&url=y','clashbrobo://import?url=%xx','clashbrobo://import?url=file%3A%2F%2Fetc%2Fpasswd','clashbrobo://import?url=https%3A%2F%2Fexample.invalid#bad','clashbrobo://import?url='+ 'a'.repeat(33000)]) assert.equal(parse(u),'');
});
const releaseCode=source(read('AppReleaseCheck.ets').split('let checking: boolean')[0]);
const newer=new Function(releaseCode+';return newerReleaseTag')();
const response=(tag,extra={})=>JSON.stringify({tag_name:tag,draft:false,prerelease:false,...extra});
test('only stable Github release semver greater than installed version is announced',()=>{
 assert.equal(newer(response('v0.4.2'),'0.4.1'),'v0.4.2');
 assert.equal(newer(response('v0.10.0'),'0.9.9'),'v0.10.0');
 assert.equal(newer(response('v0.4.1'),'0.4.1'),'');
 assert.equal(newer(response('v0.3.1'),'0.4.1'),'');
 for(const body of [response('v0.4.2',{prerelease:true}),response('v0.4.2',{draft:true}),response('v0.4.2-beta'),response('macos-v0.4.2'),JSON.stringify({tag_name:'v0.4.2'})]) assert.throws(()=>newer(body,'0.4.1'));
});

test('desktop confirmation returns false for actual cancel-button index and errors', async()=>{
 const page=readFileSync(new URL('../entry/src/main/ets/desktop/ConfigPage.ets',import.meta.url),'utf8');
 const a=page.indexOf('  private confirmAction('),b=page.indexOf('  private httpRisk(',a);
 const code=stripTypeScriptTypes(page.slice(a,b).replace('private confirmAction(','function confirmAction('));
 const make=(index,fail=false)=>new Function('showClashDialog','L',code+';return confirmAction')(
  async()=>{if(fail)throw Error('cancel');return {index};},(_lang,zh)=>zh);
 const ctx={getUIContext:()=>({}),p:()=>({danger:'#f00',accent:'#00f',secondary:'#666'}),lang:'zh'};
 assert.equal(await make(0).call(ctx,'title','message','confirm',true),true);
 assert.equal(await make(1).call(ctx,'title','message','confirm',true),false);
 assert.equal(await make(0,true).call(ctx,'title','message','confirm',true),false);
});
