import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
const ets = new URL('../entry/src/main/ets/', import.meta.url);
const read = p => readFileSync(new URL(p, ets), 'utf8');

async function harness(initial = 0, fail = false, readFail = false) {
  let value = initial, persisted = initial, writes = 0;
  const code = read('common/FirstLaunchPrivacy.ets').replace(/^import .*;$/gm, '');
  const source = `
let value = ${initial}, persisted = ${initial}, writes = 0;
const store = { getSync() { if (${readFail}) throw Error('read'); return value; },
 async put(k,v) { value=v; writes++; },
 async flush() { if (${fail}) throw Error('flush'); persisted=value; } };
const preferences = { getPreferencesSync() { return store; }, async getPreferences() { return store; },
 removePreferencesFromCacheSync() { value=persisted; } };
${stripTypeScriptTypes(code, { mode: 'strip' })}
export const inspect = () => ({ value, persisted, writes });
`;
  return import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
}

test('fresh install and stale version remain gated; reading failure is fail-closed', async () => {
  for (const n of [0, 1, 2, 3, 5]) assert.equal((await harness(n)).hasAcceptedPrivacy({}), false);
  assert.equal((await harness(4, false, true)).hasAcceptedPrivacy({}), false);
});
test('explicit accept persists current version; re-open is authorized', async () => {
  const h = await harness();
  assert.equal(h.hasAcceptedPrivacy({}), false);
  await h.acceptPrivacy({});
  assert.deepEqual(h.inspect(), { value: 4, persisted: 4, writes: 1 });
  assert.equal(h.hasAcceptedPrivacy({}), true);
});
test('flush rejection leaves the gate closed and can retry', async () => {
  const h = await harness(0, true);
  await assert.rejects(h.acceptPrivacy({}));
  assert.equal(h.hasAcceptedPrivacy({}), false);
  assert.equal(h.inspect().persisted, 0);
});
test('entry chooses consent before mounting Index; complete policy is reused and decline has no route', () => {
  const a = read('entryability/EntryAbility.ets'), v = read('components/PrivacyPolicyView.ets');
  assert.match(a, /loadContent\((?:this\.privacyAccepted|hasAcceptedPrivacy\(this\.context\)) \? \(this\.desktopDesignPreview \? 'pages\/DesktopShell' : 'pages\/Index'\) : 'pages\/PrivacyConsent'/);
  assert.match(read('pages/PrivacyConsent.ets'), /PrivacyPolicyView\(\{ consent: true \}\)/);
  assert.match(read('pages/PrivacyPolicy.ets'), /PrivacyPolicyView\(\{ consent: false \}\)/);
  assert.ok(v.indexOf('await acceptPrivacy(context)') < v.indexOf('if (!hasAcceptedPrivacy(context))'));
  assert.ok(v.indexOf('if (!hasAcceptedPrivacy(context))') < v.indexOf('await router.replaceUrl'));
  assert.match(v, /this\.declined = true; this\.failed = false/);
  assert.equal((v.match(/router\.replaceUrl\(/g)||[]).length, 1);
  assert.match(v, /app.string.privacy_policy_body/);
});

test('VPN startup, subscriptions and widget call are gated', () => {
  const a = read('entryability/EntryAbility.ets');
  assert.match(a,/if \(!this\.privacyAccepted \|\| this\.privacyBusinessStarted\) return/);
  assert.match(a,/if \(this\.privacyAccepted\) subscriptionAutoCheck\.resume/);
  assert.match(a,/if \(!this\.privacyAccepted \|\| !hasAcceptedPrivacy\(this\.context\)\) return/);
  assert.match(read('entryability/ClashFormAbility.ets'), /if \(!hasAcceptedPrivacy\(this\.context\)\) return/);
});

test('system scanner and photo picker use separate sources without app CAMERA or full-media access', () => {
  const manifest = readFileSync(new URL('../entry/src/main/module.json5', import.meta.url), 'utf8');
  const page = read('pages/ConfigurationPage.ets');
  assert.doesNotMatch(manifest, /ohos\.permission\.(CAMERA|READ_IMAGEVIDEO|WRITE_IMAGEVIDEO)/);
  assert.doesNotMatch(page, /requestPermissionsFromUser|abilityAccessCtrl|ohos\.permission\.CAMERA/);
  assert.match(page, /enableAlbum:\s*false/);
  assert.match(page, /scanBarcode\.startScanForResult\(ctx,/);
  assert.match(page, /result\.originalValue/);
  for (const lang of ['base', 'zh_CN', 'en_US']) {
    const resource = JSON.parse(readFileSync(new URL('../entry/src/main/resources/'+lang+'/element/string.json', import.meta.url), 'utf8'));
    assert.ok(!resource.string.some(s => ['perm_camera_reason','config_camera_required'].includes(s.name)));
    const policy=resource.string.find(s=>s.name==='privacy_policy_body').value;
    if (lang==='en_US') {
      assert.match(policy, /Images or video \(QR code recognition\)/);
      assert.match(policy, /single image you select.*uses only the decoded text/);
      assert.match(policy, /does not separately request camera permission or full album access/);
      assert.match(policy, /only after you confirm the import/);
    } else {
      assert.match(policy, /图片或视频（二维码识别）/);
      assert.match(policy, /单张图片地址.*仅使用解码后的文本/);
      assert.match(policy, /不单独申请相机权限或全相册访问权限/);
      assert.match(policy, /你确认导入后才/);
    }
  }
});

function mockScan({api26=true, camera=true, album=true, capability=true, index=1,
  text='https://example.invalid/sub', error, uris=['file://media/Photo/1/test.png']}={}) {
  const page = read('pages/ConfigurationPage.ets');
  const src = page.slice(page.indexOf('  parseScanResult('), page.indexOf('  /** 从链接导入'));
  const calls = [], toasts = [], externalSyncs = [];
  const ctx = {};
  const scanCore = { ScanType:{QR_CODE:1}, ScanErrorCode:{SCAN_SERVICE_CANCELED:1000500002},
    isDefaultScanSupported(){ calls.push('query'); return camera; } };
  const scanBarcode = {async startScanForResult(actual, opts){
    assert.equal(actual,ctx);
    assert.deepEqual(opts,{scanTypes:[1],enableMultiMode:true,enableAlbum:false});
    calls.push('camera');
    if(error) throw error;
    return {originalValue:text};
  }};
  const photoAccessHelper = {
    PhotoSelectOptions: class {}, PhotoViewMIMETypes:{IMAGE_TYPE:'image/*'},
    MovingPhotoBadgeStateType:{MOVING_PHOTO_DISABLED:2},
    PhotoViewPicker:class { async select(options) {
      assert.deepEqual({...options}, {MIMEType:'image/*', maxSelectNumber:1, isPhotoTakingSupported:false,
        isPreviewForSingleSelectionSupported:false, globalMovingPhotoState:2});
      calls.push('album');
      return {photoUris:uris};
    }}
  };
  const detectBarcode = {async decode(input, options) {
    assert.deepEqual(input,{uri:uris[0]});
    assert.deepEqual(options,{scanTypes:[1],enableMultiMode:false});
    calls.push('image');
    if(error) throw error;
    return text ? [{originalValue:text}] : [];
  }};
  const showDialog = async (_, options) => {
    calls.push('choice');
    assert.deepEqual(options.buttons.map(b=>b.text),['config_scan_album','config_scan_camera','common_cancel']);
    return {index};
  };
  const Fixture=new Function('canIUse','deviceInfo','scanCore','scanBarcode','I18n','photoAccessHelper',
    'detectBarcode','showClashDialog','$r','normalizeProfileInput','isHttpSubscription','isShareLinkPayload',
    stripTypeScriptTypes('class Fixture {'+src+'}')+';return Fixture;')(
    name=>name.includes('PhotoAccessHelper')?album:capability,{apiAvailable:()=>api26},scanCore,scanBarcode,
    {t:key=>key},photoAccessHelper,detectBarcode,showDialog,x=>x,
    value=>{ calls.push('decoded'); return value.trim(); },
    value=>/^https?:/.test(value), value=>value.startsWith('ss://'));
  const fixture = Object.assign(new Fixture(), {pageAlive:true,active:true,urlInput:'original',
    getUIContext:()=>({getHostContext:()=>ctx}), toast:key=>toasts.push(key),
    onExternalImport:()=>externalSyncs.push('sync')});
  return {run:()=>fixture.scanQR(),page:fixture,calls,toasts,externalSyncs};
}

test('camera only starts on request, API 23 skips the API 26 capability query', async () => {
  for(const api26 of [true,false]) {
    const h=mockScan({api26});
    await h.run();
    assert.deepEqual(h.calls,[...(api26?['query']:[]),'choice','camera','decoded']);
    assert.equal(h.page.urlInput,'https://example.invalid/sub');
    assert.deepEqual(h.toasts,['config_scan_recognized']);
    assert.deepEqual(h.externalSyncs,['sync']);
  }
});

test('album never opens the camera, including on a device without default scanning', async () => {
  for(const camera of [true,false]) {
    const h=mockScan({camera,index:0});
    await h.run();
    assert.deepEqual(h.calls,['query',...(camera?['choice']:[]),'album','image','decoded']);
    assert.equal(h.page.urlInput,'https://example.invalid/sub');
    assert.deepEqual(h.externalSyncs,['sync']);
  }
});

test('cancel, unsupported device, missing code and scan errors leave existing text intact',async()=>{
  for(const [options,calls,feedback] of [
    [{index:2},['query','choice']],
    [{index:0,uris:[]},['query','choice','album']],
    [{error:{code:1000500002}},['query','choice','camera']],
    [{capability:false},[],'config_scan_unsupported'],
    [{camera:false,album:false},['query'],'config_scan_unsupported'],
    [{album:false,text:'invalid'},['query','camera','decoded'],'config_scan_invalid'],
    [{index:0,text:''},['query','choice','album','image','decoded'],'config_scan_invalid'],
    [{index:0,error:{code:1000500001}},['query','choice','album','image'],'config_scan_failed']
  ]) {
    const h=mockScan(options);
    await h.run();
    assert.deepEqual(h.calls,calls);
    assert.equal(h.page.urlInput,'original');
    assert.deepEqual(h.toasts,feedback?[feedback]:[]);
    assert.equal(h.page.scanning,false);
    assert.deepEqual(h.externalSyncs,['sync']);
  }
});

test('duplicate taps do not open a second scanner, stale results cannot replace edits', async()=>{
  const h=mockScan();
  const first=h.run();
  const second=h.run();
  h.page.urlInput='edited';
  await Promise.all([first,second]);
  assert.deepEqual(h.calls,['query','choice','camera']);
  assert.equal(h.page.urlInput,'edited');
  assert.deepEqual(h.toasts,[]);
  assert.deepEqual(h.externalSyncs,['sync']);
  const gone=mockScan();
  const pending=gone.run();
  gone.page.pageAlive=false;
  await pending;
  assert.deepEqual(gone.calls,['query','choice']);
  assert.deepEqual(gone.externalSyncs,['sync']);
});
