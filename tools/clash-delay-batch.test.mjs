import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import test from 'node:test';
import http from 'node:http';
const read = path => readFileSync(new URL('../entry/src/main/ets/' + path, import.meta.url), 'utf8');
const strip = source => stripTypeScriptTypes(source.replace(/^import .*;$/gm, '').replace(/\bexport /g, ''));
const methods = {HealthCheck: 6, HealthCheckBatch: 32, QueryProxyGroup: 5};
function fixture(request, count=96, offline=false) {
  const nodes = Array.from({length: count}, (_,i) => 'node-'+i);
  const all = ['DIRECT','REJECT',...nodes];
  const proxies = Object.fromEntries(all.map(name => [name,{name,type:name==='REJECT'?'Reject':name==='DIRECT'?'Direct':'Vless',history:[]}]));
  const group = {name:'GLOBAL',type:'Selector',all,now:'DIRECT'};
  proxies.GLOBAL=group;
  const calls=[];
  const client={request:async(method,params=[],timeout)=>{
    calls.push({method,params,timeout});
    if(method===methods.QueryProxyGroup) return JSON.stringify({proxies,mode:'rule',profileCacheKey:'fixture'});
    return request(method,params,timeout);
  }};
  let users=0, restarts=0;
  const {ProxyViewModel,DelayTestBook}=new Function('ClashClient','RpcMethod','I18n','isProxyGroup',
    'beginDelayProbeUse','endDelayProbeUse','waitForPreviewReadLease','releaseProfileLease','ProfileRepository','ensureCoreProfile',
    strip(read('viewmodel/ProxyViewModel.ets'))+';return {ProxyViewModel,DelayTestBook};')(
    {getInstance:()=>client},methods,{t:(key)=>key},type=>type==='Selector',
    ()=>{users++},()=>{users--},async()=>1,()=>{},
    class {async list(){return {current:'fixture-profile'}} async profileContentVersion(){return 'fixture'}},async()=>{restarts++;return client});
  const vm=new ProxyViewModel();
  vm.proxies=proxies;
  vm.groups=[group];
  vm.profileCacheKey='fixture';
  if(offline){vm.context={};vm.profileUid='fixture-profile';}
  return {vm,group,nodes,calls,DelayTestBook,ProxyViewModel,users:()=>users,restarts:()=>restarts};
}
test('96-node batch retains completed measurements when an individual RPC fails',async()=>{
  const f=fixture(async(method,[name])=>{
    if(method===methods.HealthCheckBatch) throw Error('simulated batch RPC failure');
    if(name==='node-3') throw Error('simulated RPC failure');
    if(name==='node-7') return '{"delay":-1}';
    return '{"delay":143}';
  });
  await f.vm.testGroup(f.group);
  assert.equal(f.vm.delays['node-0'],143);
  assert.equal(f.vm.delays['node-7'],-1);
  assert.equal(f.vm.delayDisplay('node-3',Date.now()).state,'error');
  assert.equal(f.vm.delays.REJECT,undefined);
  assert.equal(f.calls.filter(c=>c.method===methods.HealthCheck).length,97);
  assert.equal(f.vm.testing.size,0);
  assert.equal(f.vm.testingGroups.size,0);
});
test('a slow first node does not hold back later successful nodes; independent per-node deadlines',async()=>{
  let release;
  const slow=new Promise(resolve=>{release=resolve});
  let reached;
  const last=new Promise(resolve=>{reached=resolve});
  let active=0,max=0;
  const f=fixture(async(method,[name])=>{
    if(method===methods.HealthCheckBatch) return slow;
    active++;max=Math.max(max,active);
    try{
      if(name==='DIRECT') await slow;
      if(name==='node-95') reached();
      return '{"delay":51}';
    }finally{active--}
  });
  const p=f.vm.testGroup(f.group);
  try {
    const done=await Promise.race([last.then(()=>true), new Promise(resolve=>setTimeout(()=>resolve(false),300))]);
    assert.equal(done,true,'later nodes must complete even while first node is blocked');
    assert.equal(f.vm.delays['node-94'],51);
    assert.equal(f.vm.testing.has('DIRECT'),true);
    assert.ok(max<=6);
    assert.ok(f.calls.filter(c=>c.method===methods.HealthCheck).every(c=>c.timeout===8000));
  }finally{release('[]');await p;}
});
test('a reset invalidates old probe results even if node name is reused',()=>{
  const {DelayTestBook}=fixture(async()=>null);
  const book=new DelayTestBook();
  const old=book.begin('same');
  book.reset();
  assert.equal(book.finish('same',old,123),false);
  const current=book.begin('same');
  assert.equal(book.finish('same',old,123),false);
  assert.equal(book.finish('same',current,456),true);
});
test('two pages share the in-flight budget; leaving cancels unsent nodes and prevents old results', async()=>{
  let active=0,max=0;
  const releases=[];
  const f=fixture(async(method,[name])=>{
    assert.equal(method,methods.HealthCheck);
    active++;
    max=Math.max(max,active);
    try { return await new Promise(resolve=>releases.push(()=>resolve('{"delay":123}'))); }
    finally {active--;}
  },12);
  const other=new f.ProxyViewModel();
  other.proxies=f.vm.proxies;other.groups=f.vm.groups;other.profileCacheKey='fixture';
  const old=f.vm.testGroup(f.group);
  const next=other.testGroup(f.group);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(active,6);
  f.vm.cancelDelayTests();
  for(let i=0;i<10 && (active>0 || other.testingGroups.size);i++){
    for(const release of releases.splice(0)) release();
    await new Promise(resolve=>setImmediate(resolve));
  }
  await Promise.all([old,next]);
  assert.equal(max,6);
  assert.equal(f.vm.testingGroups.size,0);
  assert.equal(f.vm.testing.size,0);
  assert.deepEqual(f.vm.delays,{});
  assert.equal(other.delays['node-11'],123);
  assert.equal(f.calls.filter(c=>c.method===methods.HealthCheck).length,6+13);
});
test('malformed response is not a node timeout; duplicate and reject entries are not probed',async()=>{
  const f=fixture(async(method,[name])=>name==='node-1'?'null':'{"delay":55}',2);
  f.group.all.push('node-0','REJECT-DROP');
  await f.vm.testGroup(f.group);
  assert.equal(f.vm.delayDisplay('node-1',Date.now()).state,'error');
  assert.equal(f.vm.delayDisplay('REJECT',Date.now()).state,'unknown');
  assert.equal(f.calls.filter(c=>c.method===methods.HealthCheck).length,3);
});
test('96 controlled local HEAD responses, mixed success and timeout, no batch failure or result loss',async()=>{
  // Local wire fixture, not an external subscription. Each RPC corresponds to one real HTTP HEAD.
  const calls=[];
  const server=http.createServer((req,res)=>{
    assert.equal(req.method,'HEAD');
    calls.push(req.url);
    if(req.url==='/node-23' || req.url==='/node-49') {
      // Simulate an unreachable test target with a deliberately unanswered request.
      return;
    }
    setTimeout(()=>{if(!res.destroyed){res.writeHead(204);res.end();}},5);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address();
  let active=0,peak=0;
  const f=fixture(async(method,[name])=>{
    assert.equal(method,methods.HealthCheck);
    active++;peak=Math.max(active,peak);
    const start=Date.now();
    try{
      return await new Promise((resolve,reject)=>{
        const request=http.request({host:'127.0.0.1',port:address.port,path:'/'+name,method:'HEAD',agent:false},response=>{
          response.resume();
          resolve(JSON.stringify({delay:Math.max(1,Date.now()-start)}));
        });
        request.setTimeout(500,()=>{request.destroy();resolve('{"delay":-1}');});
        request.on('error',error=>{if(error.code!=='ECONNRESET') reject(error);});
        request.end();
      });
    }finally{active--;}
  });
  try{
    await f.vm.testGroup(f.group);
    assert.equal(calls.length,97);
    assert.equal(peak,6);
    for(const name of ['node-23','node-49']) assert.equal(f.vm.delays[name],-1);
    for(const name of f.nodes.filter(name=>!['node-23','node-49'].includes(name))) assert.ok(f.vm.delays[name]>0,name);
    assert.equal(f.vm.testingGroups.size,0);
    assert.equal(f.vm.testing.size,0);
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});

test('typed native failures are not all displayed as timeouts',async()=>{
  const f=fixture(async(method,[name])=>{
    if(name==='node-0') return '{"delay":-1,"failure":"tls","elapsedMs":120}';
    if(name==='node-1') return '{"delay":-1,"failure":"timeout","elapsedMs":5000}';
    return '{"delay":1,"failure":"ok","elapsedMs":1}';
  },3);
  await f.vm.testGroup(f.group);
  assert.equal(f.vm.delayDisplay('node-0',Date.now()).state,'error');
  assert.equal(f.vm.delayDisplay('node-1',Date.now()).state,'timeout');
  assert.equal(f.vm.delayDisplay('node-2',Date.now()).value,1);
});


test('offline group opens a fresh preview core and retains a use guard for the entire run',async()=>{
  let release;
  const blocked=new Promise(resolve=>{release=resolve});
  const f=fixture(async()=>{await blocked;return '{"delay":123,"failure":"ok"}';},24,true);
  const p=f.vm.testGroup(f.group);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.restarts(),1);
  assert.equal(f.users(),1);
  assert.equal(f.calls.filter(c=>c.method===methods.HealthCheck).length,6);
  release();
  await p;
  assert.equal(f.users(),0);
  assert.equal(f.calls.filter(c=>c.method===methods.HealthCheck).length,25);
});
test('idle cleanup explicitly defers before and after asynchronous state checks',()=>{
  const source=read('service/VpnControlService.ets');
  const body=source.slice(source.indexOf('static async releaseWarmCore('),source.indexOf('static async stop('));
  assert.equal((body.match(/if \(hasActiveDelayProbes\(\)\)/g)||[]).length,2);
  assert.ok(body.lastIndexOf('hasActiveDelayProbes()')<body.indexOf('ClashClient.getInstance().disconnect()'));
});

test('identical groups show the same batch state; partially overlapping groups join only pending identities', async()=>{
  let release;
  const blocker = new Promise(resolve=>{release=resolve});
  let active=0, peak=0;
  const f=fixture(async()=>{
    active++; peak=Math.max(active,peak);
    try { await blocker; return '{"delay":42}'; } finally { active--; }
  }, 8);
  const a={...f.group,name:'A',all:['node-0','node-1','node-2','node-3','node-4','node-5']};
  const identical={...a,name:'Same'};
  const partial={...a,name:'Partial',all:['node-0','node-1','node-6','node-7']};
  const disjoint={...a,name:'Disjoint',all:['DIRECT']};
  f.vm.groups=[a,identical,partial,disjoint];
  for(const g of f.vm.groups) f.vm.proxies[g.name]=g;
  const first=f.vm.testGroup(a);
  try {
    assert.deepEqual([...f.vm.testingGroups].sort(),['A','Same']);
    assert.equal(f.vm.delayDisplay('node-0',Date.now(),'Same').state,'testing');
    assert.equal(f.vm.delayDisplay('node-6',Date.now(),'Partial').state,'unknown');
    const same=f.vm.testGroup(identical);
    const second=f.vm.testGroup(partial);
    const third=f.vm.testGroup(disjoint);
    assert.deepEqual([...f.vm.testingGroups].sort(),['A','Disjoint','Partial','Same']);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(active,6);
    release();
    await Promise.all([same,second,third]);
  } finally {release();await first;}
  const measured=f.calls.filter(c=>c.method===methods.HealthCheck).map(c=>c.params[0]);
  assert.equal(measured.length,9);
  assert.equal(new Set(measured).size,9);
  assert.equal(peak,6);
  assert.equal(f.vm.delayDisplay('node-0',Date.now(),'Same').value,42);
  assert.equal(f.vm.testingGroups.size,0);
  assert.equal(f.vm.testing.size,0);
});

test('same-name distinct provider members stay isolated across simultaneous groups', async()=>{
  let release;
  const block=new Promise(resolve=>{release=resolve});
  const f=fixture(async(method,[name,group])=>{await block;return JSON.stringify({delay:group==='Left'?12:34});},1);
  f.vm.ambiguousProxyNames=new Set(['node-0']);
  const left={...f.group,name:'Left',all:['node-0']};
  const right={...f.group,name:'Right',all:['node-0']};
  f.vm.groups=[left,right];
  // Hold the response read so the test fixture does not replace the explicit identity metadata.
  f.vm.queryGroups=async()=>{};
  const p=f.vm.testGroup(left);
  try {
    assert.deepEqual([...f.vm.testingGroups],['Left']);
    assert.equal(f.vm.delayDisplay('node-0',Date.now(),'Right').state,'unknown');
    const q=f.vm.testGroup(right);
    assert.deepEqual([...f.vm.testingGroups].sort(),['Left','Right']);
    release();
    await q;
  } finally {release();await p;}
  assert.deepEqual(f.calls.filter(c=>c.method===methods.HealthCheck).map(c=>c.params),[['node-0','Left'],['node-0','Right']]);
  assert.equal(f.vm.delayDisplay('node-0',Date.now(),'Left').value,12);
  assert.equal(f.vm.delayDisplay('node-0',Date.now(),'Right').value,34);
  assert.equal(f.vm.testingGroups.size,0);
});

test('cancelling simultaneous groups clears all headers, queued nodes, and stale results',async()=>{
  let release;
  const block=new Promise(resolve=>{release=resolve});
  const f=fixture(async()=>{await block;return '{"delay":88}';},16);
  const a={...f.group,name:'A',all:f.nodes.slice(0,8)};
  const b={...f.group,name:'B',all:f.nodes.slice(8)};
  f.vm.groups=[a,b];
  const p=f.vm.testGroup(a), q=f.vm.testGroup(b);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.calls.filter(c=>c.method===methods.HealthCheck).length,6);
  f.vm.cancelDelayTests();
  assert.equal(f.vm.testingGroups.size,0);
  assert.equal(f.vm.testing.size,0);
  release();
  await Promise.all([p,q]);
  assert.equal(f.calls.filter(c=>c.method===methods.HealthCheck).length,6);
  assert.deepEqual(f.vm.delays,{});
});

test('later overlapping group reuses results already completed in a still-running batch',async()=>{
  let release;
  const block=new Promise(resolve=>{release=resolve});
  const f=fixture(async(method,[name])=>{if(name==='node-1') await block;return '{"delay":55}';},4);
  const a={...f.group,name:'A',all:['node-0','node-1']};
  const b={...f.group,name:'B',all:['node-0','node-1','node-2']};
  f.vm.groups=[a,b];
  const p=f.vm.testGroup(a);
  try {
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(f.vm.delayDisplay('node-0',Date.now(),'A').value,55);
    const q=f.vm.testGroup(b);
    release();
    await q;
  }finally{release();await p;}
  const measured=f.calls.filter(c=>c.method===methods.HealthCheck).map(c=>c.params[0]);
  assert.deepEqual(measured.sort(),['node-0','node-1','node-2']);
});

test('desktop group summary consumes exact current run tokens, not stale history or REJECT',async()=>{
  const f=fixture(async(_method,params)=>JSON.stringify({delay:params[0]==='node-0'?13:0,failure:params[0]==='node-0'?'ok':params[0]==='node-1'?'timeout':'dns'}),3);
  const result=await f.vm.testGroup(f.group);
  assert.deepEqual(result,{'DIRECT':-2,'node-0':13,'node-1':-1,'node-2':-2});
  assert.equal(Object.hasOwn(result,'REJECT'),false);
  f.vm.cancelDelayTests();
  assert.equal(f.vm.testing.size,0);
});

test('same-profile empty runtime reply keeps last successful group snapshot',async()=>{ const f=fixture(async()=>'{"delay":1}'); const old=f.vm.groups; const client={ request:async()=>JSON.stringify({proxies:{},profileCacheKey:'fixture'}) }; await assert.rejects(f.vm.queryGroups(f.vm.refreshEpoch,client),/proxy_group_snapshot_invalid/); assert.equal(f.vm.groups,old); assert.equal(f.vm.proxies.GLOBAL.name,'GLOBAL'); });
