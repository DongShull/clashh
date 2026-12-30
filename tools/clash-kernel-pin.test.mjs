import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, rmSync, chmodSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));
const run = (cmd,args,cwd,env=process.env)=>spawnSync(cmd,args,{cwd,env,encoding:'utf8'});
test('kernel initialization and build reject a stale patched core before any network or build work',t=>{
 const temp=mkdtempSync(join(tmpdir(),'clash-kernel-pin-'));t.after(()=>rmSync(temp,{recursive:true,force:true}));
 const bridge=join(temp,'proxy_core/src/flclash'),core=join(bridge,'core');
 mkdirSync(join(core,'tunnel/statistic'),{recursive:true});mkdirSync(join(core,'constant'),{recursive:true});mkdirSync(join(temp,'kernel'),{recursive:true});
 for(const f of ['init_core.sh','build.sh'])copyFileSync(join(root,'proxy_core/src/flclash',f),join(bridge,f));
 copyFileSync(join(root,'kernel/upstream.sh'),join(temp,'kernel/upstream.sh'));
 writeFileSync(join(core,'go.mod'),'module fixture\n');writeFileSync(join(core,'tunnel/statistic/request_notify.go'),'DefaultRequestNotify\n');writeFileSync(join(core,'constant/provider_cache.go'),'ProviderCachePath\n');
 for(const a of [['init','-q'],['add','.'],['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','stale core']])assert.equal(run('git',a,core).status,0);
 const init=run('bash',['init_core.sh'],bridge);assert.notEqual(init.status,0);assert.match(init.stderr,/现有 core 版本与锁定提交不一致/);
 const sdk=join(temp,'sdk');mkdirSync(join(sdk,'llvm/bin'),{recursive:true}); const clang=join(sdk,'llvm/bin/clang'),go=join(temp,'fake-go');for(const f of [clang,go]){writeFileSync(f,'#!/bin/sh\nexit 99\n');chmodSync(f,0o755);}
 const build=run('bash',['build.sh','arm64'],bridge,{...process.env,GO_OHOS:go,OHOS_NATIVE_HOME:sdk});assert.notEqual(build.status,0);assert.match(build.stderr,/core 与 kernel\/upstream\.sh 的锁定提交不一致/);
});

test('corresponding-source export verifies exact patched source contents without Git and rejects tampering',t=>{
 const temp=mkdtempSync(join(tmpdir(),'clash-core-export-'));t.after(()=>rmSync(temp,{recursive:true,force:true}));
 const core=join(temp,'mihomo'),manifest=join(temp,'snapshot.json');mkdirSync(join(core,'tunnel/statistic'),{recursive:true});mkdirSync(join(core,'constant'),{recursive:true});
 writeFileSync(join(core,'go.mod'),'module fixture\n');writeFileSync(join(core,'tunnel/statistic/request_notify.go'),'DefaultRequestNotify\n');writeFileSync(join(core,'constant/provider_cache.go'),'ProviderCachePath\n');
 const verifier=join(root,'kernel/source-snapshot.py'),commit='d3dadabf36a8bc9b957f3b023e2b41d47cc17cd0';
 assert.equal(run('python3',[verifier,'record',core,commit,manifest],temp).status,0);
 assert.equal(run('python3',[verifier,'verify',core,commit,manifest],temp).status,0);
 assert.notEqual(run('python3',[verifier,'verify',core,'0'.repeat(40),manifest],temp).status,0);
 writeFileSync(join(core,'constant/provider_cache.go'),'different contents\n');
 assert.notEqual(run('python3',[verifier,'verify',core,commit,manifest],temp).status,0);
});
