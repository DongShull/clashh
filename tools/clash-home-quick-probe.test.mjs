import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
const read=p=>readFileSync(new URL('../entry/src/main/ets/'+p,import.meta.url),'utf8');
const src=read('viewmodel/HomeQuickProbe.ets').replace(/^import[^\n]+\n/gm,'').replace(/export /g,'');
const resolve=new Function(stripTypeScriptTypes(src)+';return resolveHomeQuickProbe;')();
const group=(name,type,now,all=[now])=>({name,type,now,all});
const leaf=(name,scope)=>name==='Same'&&scope==='Target'?{type:'Vless'}:undefined;
test('current root traverses concrete nested group to the actual scoped provider leaf',()=>{
 const groups=[group('GLOBAL','Selector','Target'),group('Target','Fallback','Same')];
 const lookup=(name,scope)=>scope==='GLOBAL'&&name==='Target'?groups[1]:leaf(name,scope);
 assert.deepEqual(resolve(groups,'GLOBAL','global',lookup),{name:'Same',group:'Target'});
 assert.equal(resolve(groups,'GLOBAL','global',leaf),undefined,'an unresolved first hop cannot be guessed');
 assert.equal(resolve(groups,'GLOBAL','global',()=>undefined),undefined);
});
test('unavailable, ambiguous, direct, reject, cyclic and dynamic paths never produce a fake test target',()=>{
 assert.equal(resolve([group('Main','Selector','Same')],'Main','direct',leaf),undefined);
 for (const target of [group('Target','LoadBalance','Same'),group('Target','Relay','Same'),group('Target','Selector','Main')]) {
  const groups=[group('Main','Selector','Target'),target];
  const lookup=(name,scope)=>groups.find(g=>g.name===name)??leaf(name,scope);
  assert.equal(resolve(groups,'Main','rule',lookup),undefined);
 }
 assert.equal(resolve([group('Main','Selector','Same',['Other'])],'Main','rule',()=>({type:'Vless'})),undefined);
 assert.equal(resolve([group('Main','Selector','DIRECT')],'Main','rule',()=>({type:'Direct'})),undefined);
 assert.equal(resolve([group('Main','Selector','REJECT')],'Main','rule',()=>({type:'Reject'})),undefined);
 assert.equal(resolve([group('Main','Selector','Same')],'Main','rule',()=>({type:'URLTest'})),undefined);
 assert.equal(resolve([],'','rule',leaf),undefined);
});
test('home cards separate monthly statistics and use on-demand IP details, keep shared probe queue',()=>{
 const home=read('pages/HomePage.ets');
 const connection=home.slice(home.indexOf('private ConnectionOverviewCard()'),home.indexOf('private MonthlyTrafficCard()'));
 assert.match(connection,/this\.LiveTraffic\(\)/);
 assert.match(connection,/if \(this\.ipExpanded\) \{[\s\S]*?IpCheck\(\{ embedded: true/);
 assert.doesNotMatch(connection,/ProfileMonthlyTrafficSection/);
 assert.match(home.slice(home.indexOf('private MonthlyTrafficCard()')),/ProfileMonthlyTrafficSection/);
 assert.match(home,/this\.state\.connected && !this\.state\.checking/);
 assert.match(read('components/HomeProxySection.ets'),/void this\.vm\.testDelay\(probe\.name, probe\.group\)/);
});

test('home compact layout keeps green connected status and stacks rectangular actions beside traffic',()=>{
 const home=read('pages/HomePage.ets');
 const connection=home.slice(home.indexOf('private ConnectionOverviewCard()'),home.indexOf('private MonthlyTrafficCard()'));
 assert.match(home,/connectionIndicatorColor\(\)[\s\S]*?app\.color\.warning[\s\S]*?app\.color\.success/);
 assert.match(connection,/Row\(\{ space: 8 \}\) \{\s*this\.LiveTraffic\(\)\s*this\.QuickActions\(\)/);
 const actions=connection.slice(connection.indexOf('private QuickActions()'),connection.indexOf('private LiveTraffic()'));
 assert.match(actions,/Column\(\{ space: 6 \}\)/);
 assert.equal((actions.match(/ButtonType\.Normal/g)||[]).length,2);
 assert.doesNotMatch(connection,/Text\(\$r\('app\.string\.home_session_total'\)\)/);
});
test('monthly card defaults to one summary row and retains independent deleted-config expansion',()=>{
 const card=read('components/ProfileMonthlyTrafficCard.ets');
 assert.match(card,/@State private expanded: boolean = false/);
 assert.match(card,/@State private retiredExpanded: boolean = false/);
 assert.match(card,/this\.expanded = !this\.expanded/);
 assert.match(card,/if \(this\.expanded\) \{[\s\S]*?this\.visibleRows\(\)[\s\S]*?if \(this\.retiredExpanded\)/);
});

test('quick node test button contains no state or result; status line owns the display',()=>{
 const home=read('pages/HomePage.ets');
 const status=home.slice(home.indexOf('Text(this.connectionStatus())'),home.indexOf('private QuickActions()'));
 assert.match(status,/if \(this\.showQuickProbeStatus\(\)\)[\s\S]*?LoadingProgress[\s\S]*?Text\(this\.quickProbeLabel\(\)\)[\s\S]*?nodeDelayColor\(this\.quickProbe\.state, this\.quickProbe\.value\)/);
 const actions=home.slice(home.indexOf('private QuickActions()'),home.indexOf('private LiveTraffic()'));
 assert.match(actions,/Button\(\$r\('app\.string\.home_quick_latency'\)\)/);
 assert.doesNotMatch(actions,/LoadingProgress|quickProbeLabel/);
 const color=new Function('$r','DELAY_GOOD_MS','DELAY_FAIR_MS',stripTypeScriptTypes(read('common/DelayPresentation.ets').replace(/^import[^\n]+\n/gm,'').replace(/export /g,''))+';return nodeDelayColor;')(s=>s,280,660);
 for(const [state,value,expected] of [['fresh',280,'app.color.success'],['fresh',281,'app.color.warning'],['fresh',660,'app.color.warning'],['fresh',661,'app.color.error'],['stale',100,'sys.color.font_secondary'],['unknown',-1,'sys.color.font_secondary'],['timeout',-1,'app.color.error'],['error',-1,'app.color.error']]) assert.equal(color(state,value),expected);
 assert.match(read('components/HomeProxySection.ets'),/return nodeDelayColor\(row\.delayState, row\.delay\)/);
});

test('balanced overview and continuous proxy card preserve lazy rows',()=>{
 const home=read('pages/HomePage.ets');
 const actions=home.slice(home.indexOf('private QuickActions()'),home.indexOf('private LiveTraffic()'));
 const traffic=home.slice(home.indexOf('private LiveTraffic()'),home.indexOf('private MonthlyTrafficCard()'));
 assert.match(actions,/\}\.layoutWeight\(1\)\.constraintSize\(\{ minWidth: 64 \}\)\.alignItems\(HorizontalAlign.End\)/);
 assert.match(traffic,/\}\.layoutWeight\(3\)\.alignItems\(HorizontalAlign.Start\)/);
 assert.equal((actions.match(/\.width\('100%'\)\.height\(34\)/g)||[]).length,2);
 assert.equal((traffic.match(/fontSize\(14\)\.minFontSize\(9\)\.maxFontSize\(14\)/g)||[]).length,3);
 assert.equal((traffic.match(/\.layoutWeight\(1\)\.alignItems\(HorizontalAlign\./g)||[]).length,3);
 assert.equal((traffic.match(/\.maxLines\(1\)\.width\('100%'\)/g)||[]).length,6);
 assert.match(traffic,/HomeTrafficChart\(\{ points: this\.state\.connected && this\.traffic\.connected \? this\.traffic\.liveTrend \?\? \[\] : \[\] \}\)/);
 assert.match(traffic,/\.layoutWeight\(1\)\.alignItems\(HorizontalAlign.Center\)/);
 const group=read('components/HomeProxySection.ets');
 assert.match(group,/LazyForEach\(this.rows/);
 assert.match(group,/bottom: row.kind === 'overview' \? 12 : 0/);
 assert.match(group,/\.borderRadius\(\{ topLeft: 0, topRight: 0,[\s\S]*?row.last/);
 const modes=group.slice(group.indexOf('private ModeRow()'),group.indexOf('private GroupHeader('));
 assert.match(modes,/\.backgroundColor\(\$r\('sys.color.comp_background_primary'\)\)\s*\.borderRadius\(\{ topLeft: 16, topRight: 16, bottomLeft: 0, bottomRight: 0 \}\)/);
});

test('VPN-owned chart history is bounded, ignores replay and is available across page switches',()=>{
 const source=read('common/LiveTrafficTrend.ets').replace(/export /g,'');
 const {History,parse,validated}=new Function(stripTypeScriptTypes(source)+';return {History:LiveTrafficTrend,parse:validLiveRates,validated:validatedLiveTrend};')();
 const h=new History();
 assert.deepEqual(parse('{"up":0,"down":1}'),{up:0,down:1});
 assert.equal(parse('{"up":-1,"down":4}'),undefined);
 assert.equal(parse('{}'),undefined);
 h.observe({up:10,down:30},1000);
 h.observe({up:99,down:99},1100);
 assert.deepEqual(h.snapshot(),[{up:10,down:30,at:1000}]);
 // Extension clock continues producing actual samples while UI is not subscribed.
 for(let i=2;i<=50;i++) h.observe({up:i,down:i*2},i*1000);
 let last=h.snapshot(); assert.equal(last.length,30);
 assert.deepEqual(last[0],{up:21,down:42,at:21000});
 assert.deepEqual(last.at(-1),{up:50,down:100,at:50000});
 // Returned snapshots cannot mutate the buffer array.
 last.pop(); assert.equal(h.snapshot().length,30);
 h.observe({up:1,down:2},55000);
 assert.deepEqual(h.snapshot().at(-2),{up:50,down:100,at:50000});
 assert.deepEqual(h.snapshot().at(-1),{up:1,down:2,at:55000});
 assert.deepEqual(validated([{up:1,down:2,at:1},{up:-1,down:2,at:2},{up:3,down:4,at:3}]),[{up:1,down:2,at:1},{up:3,down:4,at:3}]);
 h.reset(); assert.deepEqual(h.snapshot(),[]);
 const ability=read('entryability/ClashVpnAbility.ets');
 assert.match(ability,/this\.monthlyTimer = setInterval\(\(\) => \{[\s\S]*?this\.captureLiveTrafficTrend\(\);\n      \}, 1000\)/);
 assert.match(ability,/this\.startedAt = Date\.now\(\);\n      this\.liveTrafficTrend = new LiveTrafficTrend\(\)/);
 assert.equal((ability.match(/this\.trafficSessionAnchor = null;\s*this\.liveTrafficTrend = undefined/g)||[]).length,2);
 assert.match(ability,/request\.params\[0\] === 'with-history' \? this\.queryLiveTrafficWithHistory\(\) : getTraffic\(\)/);
 const methods=ability.slice(ability.indexOf('  private captureLiveTrafficTrend()'),ability.indexOf('  private async dispatch'));
 let now=1000; let nativeRate='{"up":5,"down":10}';
 const Fixture=new Function('getTraffic','validLiveRates','Date',stripTypeScriptTypes('class Fixture {\n'+methods+'\n}')+';return Fixture;')(()=>nativeRate,parse,{now:()=>now});
 const f=new Fixture();f.running=true;f.trafficSessionAnchor={sessionId:'a'};f.liveTrafficTrend=new History();
 f.captureLiveTrafficTrend();now=2000;nativeRate='{"up":15,"down":20}';f.captureLiveTrafficTrend();
 const rpc=JSON.parse(f.queryLiveTrafficWithHistory());assert.equal(rpc.trendSessionId,'a');
 assert.deepEqual(rpc.trend,[{up:5,down:10,at:1000},{up:15,down:20,at:2000}]);
 f.running=false;assert.deepEqual(JSON.parse(f.queryLiveTrafficWithHistory()).trend,[]);
 const service=read('service/TrafficSessionService.ets');
 assert.match(service,/QueryTrafficNow, \['with-history'\], 5000/);
 assert.match(service,/now\.trendSessionId === sessionId && Array\.isArray\(now\.trend\)/);
 const home=read('pages/HomePage.ets');const chart=home.slice(home.indexOf('struct HomeTrafficChart'));
 assert.doesNotMatch(chart,/setInterval|setTimeout|request\(/);
 assert.match(chart,/Math\.max\(max, point\.up, point\.down\)/);
 assert.match(chart,/point\.at - this\.points\[i - 1\]\.at > 2500/);
 const geom=home.slice(home.indexOf('function homeTrafficY'),home.indexOf('// Small two-series sparkline'));
 const y=new Function(stripTypeScriptTypes(geom)+';return homeTrafficY;')();
 assert.equal(y(false,0,100,48),41);assert.equal(y(true,0,100,48),45);
 assert.equal(y(false,100,100,48),3);assert.equal(y(true,100,100,48),7);
 assert.equal(y(true,50,100,48)-y(false,50,100,48),4);
 assert.ok(y(false,80,100,48)<y(false,20,100,48));
});
