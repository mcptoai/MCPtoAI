'use strict';
// S1-B gizlilik 5F-C: Desktop yaşam döngüsü → Agent tarayıcı bağlamı iptali.
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {AgentContextInvalidator}=require('./browser-context-invalidation');
const {BrowserLocalBridge}=require('./browser-local-bridge');

const {EventEmitter}=require('node:events');
const vm=require('node:vm');
// Gerçek ChildProcess'e benzer sahte süreç: kill(signal) sinyali kaydeder; honour listesindeki
// sinyallerde (asenkron) çıkar. Varsayılan: SIGTERM ile çıkar.
function fakeChild({throwOnWrite=false,asyncWriteError=false,honour=['SIGTERM','SIGKILL']}={}){
  const child=new EventEmitter();
  Object.assign(child,{killed:false,exitCode:null,signalCode:null,lines:[],signals:[],
    kill(signal='SIGTERM'){child.signals.push(signal);child.killed=true;if(honour.includes(signal))setImmediate(()=>{if(child.signalCode===null){child.signalCode=signal;child.emit('exit',null,signal)}});return true}});
  child.stdin={destroyed:false,write(line,cb){if(throwOnWrite)throw Error('EPIPE');if(asyncWriteError){setImmediate(()=>cb?.(Error('EPIPE')));return false}child.lines.push(JSON.parse(line));cb?.();return true}};
  return child;
}
function setup(opts={}){
  const child=opts.child===undefined?fakeChild(opts):opts.child;const killed=[];const logs=[];let n=0;
  const inv=new AgentContextInvalidator({getChild:()=>child,killChild:(c,signal)=>{killed.push(signal);c.kill(signal)},timeoutMs:opts.timeoutMs??1000,killGraceMs:opts.killGraceMs??30,log:r=>logs.push(r),randomId:()=>String(++n).padStart(32,'0')});
  return {child,inv,killed,logs};
}
const id=k=>'0'.repeat(31)+k;
const keepAlive=ms=>{const t=setTimeout(()=>{},ms);return ()=>clearTimeout(t)};

test('sends the closed contract and resolves only on the matching acknowledgement from the same child',async()=>{
  const {child,inv,killed}=setup();
  const p=inv.invalidate('takeover');
  assert.deepEqual(child.lines,[{type:'browser_context_invalidate',reason:'takeover',scope:'all',request_id:id(1)}]);
  assert.equal(inv.handleMessage({kind:'browser_context_invalidated',request_id:'f'.repeat(32)},child),true,'ack lines are consumed, never forwarded to the renderer');
  assert.equal(inv.handleMessage({kind:'browser_context_invalidated',request_id:id(1)},fakeChild()),true);
  assert.equal(inv.pending.size,1,'a foreign request id or an ack from another child does not complete the barrier');
  assert.equal(inv.handleMessage({kind:'event',session_id:'s'},child),false);
  inv.handleMessage({kind:'browser_context_invalidated',request_id:id(1),reason:'takeover',sessions:2,cleared:5},child);
  assert.deepEqual(await p,{ok:true,reason:'takeover',agent:'acknowledged'});
  assert.equal(killed.length,0);
});

test('F-C01: "terminated" is reported only after the child really exits',async()=>{
  const stop=keepAlive(2000);
  const {child,inv,killed,logs}=setup({timeoutMs:10,killGraceMs:500,honour:[]});
  let settled=null;const p=inv.invalidate('browser_off').then(r=>{settled=r;return r});
  await new Promise(r=>setTimeout(r,40));
  assert.deepEqual(killed,['SIGTERM']);
  assert.equal(settled,null,'kill() alone is not proof of termination');
  child.signalCode='SIGTERM';child.emit('exit',null,'SIGTERM');
  assert.equal((await p).agent,'terminated');
  assert.ok(logs.includes('browser_context_invalidate_timeout'));
  stop();
});

test('F-C01: a child ignoring SIGTERM is escalated to SIGKILL; if exit is never confirmed the result is ok:false and the barrier stays closed',async()=>{
  const stop=keepAlive(2000);
  const a=setup({timeoutMs:5,honour:['SIGKILL']});
  assert.deepEqual(await a.inv.invalidate('liveness_lost'),{ok:true,agent:'terminated',reason:'liveness_lost'});
  assert.deepEqual(a.killed,['SIGTERM','SIGKILL']);
  const b=setup({timeoutMs:5,honour:[]});
  const r=await b.inv.invalidate('takeover');
  assert.equal(r.ok,false);assert.equal(r.agent,'unconfirmed');assert.ok(b.logs.includes('browser_context_invalidate_unconfirmed'));
  assert.equal((await b.inv.barrier()).ok,false,'an unconfirmed termination keeps the barrier closed');
  assert.equal((await b.inv.invalidate('browser_off')).ok,false,'later invalidations of the same unconfirmed child do not report success');
  stop();
});

test('fail-closed on synchronous and asynchronous (EPIPE callback) write errors',async()=>{
  const stop=keepAlive(2000);
  for(const opt of [{throwOnWrite:true},{asyncWriteError:true}]){
    const x=setup(opt);
    assert.equal((await x.inv.invalidate('liveness_lost')).agent,'terminated');
    assert.deepEqual(x.killed,['SIGTERM']);assert.ok(x.logs.includes('browser_context_invalidate_write_failed'));
  }
  stop();
});

test('no running agent means no RAM context; unknown reasons are normalised; only the exiting child completes its own requests',async()=>{
  const none=setup({child:null});
  assert.equal((await none.inv.invalidate('takeover')).agent,'absent');
  const {child,inv}=setup();
  const p=inv.invalidate('CANARY_REASON');
  assert.equal(child.lines[0].reason,'user_cleared');
  assert.doesNotMatch(JSON.stringify(child.lines),/CANARY/);
  const other=fakeChild();other.exitCode=0;inv.childGone(other);
  assert.equal(inv.pending.size,1,'another child exiting does not complete this request');
  child.exitCode=0;inv.childGone(child);
  assert.equal((await p).agent,'absent','a confirmed exit completes its own pending requests');
});

test('barrier waits for every pending invalidation',async()=>{
  const {inv,child}=setup();
  inv.invalidate('takeover');inv.invalidate('session_closed');
  let done=false;const b=inv.barrier().then(r=>{done=r;return r});
  await new Promise(r=>setImmediate(r));assert.equal(done,false);
  inv.handleMessage({kind:'browser_context_invalidated',request_id:id(1)},child);
  await new Promise(r=>setImmediate(r));assert.equal(done,false);
  inv.handleMessage({kind:'browser_context_invalidated',request_id:id(2)},child);
  assert.deepEqual(await b,{ok:true});
});

// main.js üretim satırları (retireDesktopChat, invalidator kurulumu, ensureDesktopChat) VM'de çalışır.
function mainHarness(){
  const src=fs.readFileSync(path.join(__dirname,'main.js'),'utf8').split('\n');
  const pick=prefix=>{const l=src.find(x=>x.startsWith(prefix));assert.ok(l,prefix);return l};
  const spawned=[];const waiters=new Map();const sent=[];
  const ctx={desktopChatProcess:null,browserTurnRefs:new (require("./browser-turn-refs").TurnReferences)(),localBrowserAdapter:new (require("./browser-local-adapter").LocalBrowserAdapter)({current:()=>false}),desktopChatWaiters:waiters,handoverLog(){},AgentContextInvalidator,
    agentExecutable:()=>({cmd:'x',prefix:[],cwd:'.'}),rememberApproval(){},
    BrowserWindow:{getAllWindows:()=>[{webContents:{send:(ch,m)=>sent.push(m)}}]},
    require:n=>n==='./hidden-child-process'?{spawn:()=>{const c=fakeChild({honour:[]});c.stdout=new EventEmitter();spawned.push(c);return c}}:require(n)};
  vm.createContext(ctx);
  vm.runInContext(pick('function retireDesktopChat(child){'),ctx);
  vm.runInContext(pick('const agentContextInvalidator=new AgentContextInvalidator('),ctx);
  vm.runInContext(pick('function ensureDesktopChat(){'),ctx);
  return {ctx,spawned,waiters,sent,ensure:()=>vm.runInContext('ensureDesktopChat()',ctx),killCurrent:sig=>vm.runInContext(`agentContextInvalidator.killChild(desktopChatProcess,'${sig}')`,ctx)};
}
const line=(c,m)=>c.stdout.emit('data',Buffer.from(JSON.stringify(m)+'\n'));

test('F-C01: an old child exit never clears the replacement process, its turns or its invalidations',async()=>{
  const h=mainHarness();
  const a=h.ensure();
  let aResult;h.waiters.set('s',{resolve:r=>{aResult=r},text:'',events:[]});
  h.killCurrent('SIGTERM');                       // eski süreç (A) emekliye ayrılır ama henüz çıkmadı
  assert.equal(aResult.ok,false,'turns of the retired child end immediately');
  assert.equal(h.ctx.desktopChatProcess,null);
  const b=h.ensure();assert.notEqual(a,b);
  let bResult;h.waiters.set('s',{resolve:r=>{bResult=r},text:'',events:[]});
  const inv=vm.runInContext("agentContextInvalidator.invalidate('takeover')",h.ctx);
  line(a,{kind:'event',session_id:'s',event:{type:'text',text:'CANARY_LATE_FROM_A'}});   // A'nın geç çıktısı
  line(a,{kind:'turn_done',session_id:'s'});
  a.signalCode='SIGTERM';a.emit('exit',null,'SIGTERM');                                  // A nihayet çıkar
  assert.equal(h.ctx.desktopChatProcess,b,'old child exit must not clear replacement process');
  assert.equal(bResult,undefined,'the replacement turn is not ended by the old child');
  assert.equal(h.waiters.has('s'),true);
  assert.doesNotMatch(JSON.stringify(h.sent),/CANARY_LATE_FROM_A/,'late output of a retired child is ignored');
  const req=b.lines.find(x=>x.type==='browser_context_invalidate');
  line(b,{kind:'browser_context_invalidated',request_id:req.request_id});
  assert.equal((await inv).agent,'acknowledged','the invalidation sent to the replacement is completed only by its ack');
  line(b,{kind:'event',session_id:'s',event:{type:'text',text:'from B'}});line(b,{kind:'turn_done',session_id:'s'});
  assert.equal(bResult.ok,true);assert.equal(bResult.text,'from B');
});

test('real BrowserLocalBridge reports takeover, session close, liveness loss and Off with a fixed reason only',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'5fc-'));const seen=[];
  try{
    const bridge=new BrowserLocalBridge({configRoot:root,onContextInvalidated:r=>seen.push(r),onSecurityEvent:()=>{}});
    bridge.invalidateAutomation();bridge.invalidateAutomation('browser_off');bridge.invalidateAutomation('CANARY');
    bridge.context={pages:()=>[],on(){}};bridge.sessionId='a'.repeat(32);bridge.owner='ai';
    const r=await bridge.request('takeover',{session_id:'a'.repeat(32),confirmed:true});
    assert.equal(r.ok,true);
    const denied=await bridge.request('takeover',{session_id:'a'.repeat(32),confirmed:true});
    assert.equal(denied.ok,false,'a refused takeover does not report an invalidation');
    bridge._reset();
    assert.deepEqual(seen,['liveness_lost','browser_off','liveness_lost','takeover','session_closed']);
    const throwing=new BrowserLocalBridge({configRoot:root,onContextInvalidated:()=>{throw Error('x')},onSecurityEvent:()=>{}});
    assert.doesNotThrow(()=>throwing.invalidateAutomation(),'a failing hook never breaks the bridge');
  }finally{fs.rmSync(root,{recursive:true,force:true})}
});

test('main.js wiring: ack handled before chat routing, exit completes, Off and bridge hooks connected',()=>{
  const src=fs.readFileSync(path.join(__dirname,'main.js'),'utf8');
  assert.match(src,/try\{msg=JSON\.parse\(line\)\}catch\{continue\}if\(agentContextInvalidator\.handleMessage\(msg,child\)\)continue;if\(desktopChatProcess!==child\)return;if\(localBrowserAdapter\.handle\(msg,child\)\)continue;const sid=msg\.session_id/);
  assert.match(src,/child\.on\('exit',\(\)=>\{agentContextInvalidator\.childGone\(child\);retireDesktopChat\(child\)\}\)/);
  assert.match(src,/child\.stdout\.on\('data',chunk=>\{if\(desktopChatProcess!==child\)return;/);
  assert.match(src,/new BrowserLocalBridge\(\{configRoot,onContextInvalidated:reason=>\{void invalidateAgentBrowserContext\(reason\)\}/);
  assert.match(src,/if\(action==='disable'\)\{[\s\S]{0,300}localBrowserBridge\.invalidateAutomation\('browser_off'\);/);
  // 5F-F/G sahip kararı 3: adapter ve Agent iptali aynı sırayla; arada renderer'a yalnızca sabit neden kodu gider.
  assert.match(src,/invalidateAgentBrowserContext=reason=>\{browserTurnRefs\.clear\(\);localBrowserAdapter\.invalidate\(\);const ended=\{reason:require\('\.\/browser-context-invalidation'\)\.REASONS\.has\(reason\)\?reason:'user_cleared'\};for\(const win of BrowserWindow\.getAllWindows\(\)\)\{try\{if\(!win\.isDestroyed\(\)\)win\.webContents\.send\('browser-local:context-ended',ended\)\}catch\{\}\}return agentContextInvalidator\.invalidate\(reason\)\};/);
  assert.doesNotMatch(src,/ipcMain\.handle\('[^']*invalidat/i,'the renderer gets no direct invalidation IPC');
});

test('F-C02: a live child with a closed stdin is not treated as absent; it is terminated and confirmed',async()=>{
  const stop=keepAlive(2000);
  for(const close of [c=>{c.stdin.destroyed=true},c=>{c.stdin.writableEnded=true},c=>{delete c.stdin}]){
    const {child,inv,killed,logs}=setup({killGraceMs:30});
    close(child);
    const r=await inv.invalidate('browser_off');
    assert.equal(r.agent,'terminated','destroyed live child must actually exit');assert.equal(r.ok,true);
    assert.deepEqual(killed,['SIGTERM']);assert.ok(child.signalCode);
    assert.ok(logs.includes('browser_context_invalidate_channel_closed'));
  }
  const {child,inv}=setup({killGraceMs:20,honour:[]});
  child.stdin.destroyed=true;
  const r=await inv.invalidate('takeover');
  assert.equal(r.ok,false,'an unconfirmed exit is never reported as success');
  assert.equal((await inv.barrier()).ok,false);
  stop();
});

test('F-C02: a child that has really exited is absent and gets no signal',async()=>{
  for(const mark of [c=>{c.exitCode=0},c=>{c.signalCode='SIGKILL'}]){
    const {child,inv,killed}=setup();
    mark(child);child.stdin.destroyed=true;
    assert.equal((await inv.invalidate('takeover')).agent,'absent');
    assert.deepEqual(killed,[]);
  }
});

test('F-C03: a late confirmed exit releases an unconfirmed barrier; nothing else does',async()=>{
  const stop=keepAlive(2000);
  const {child,inv}=setup({timeoutMs:5,killGraceMs:20,honour:[]});
  const other=fakeChild({honour:[]});
  const before=await inv.invalidate('browser_off');
  assert.deepEqual(before,{ok:false,agent:'unconfirmed',reason:'browser_off'});
  assert.equal((await inv.barrier()).ok,false,'closed while the old child may still hold RAM context');
  inv.childGone(child);
  assert.equal((await inv.barrier()).ok,false,'childGone without a confirmed exit does not open the barrier');
  other.signalCode='SIGKILL';other.emit('exit',null,'SIGKILL');inv.childGone(other);
  assert.equal((await inv.barrier()).ok,false,'another child exiting does not open the barrier');
  child.signalCode='SIGKILL';child.emit('exit',null,'SIGKILL');
  assert.deepEqual(await inv.barrier(),{ok:true},'confirmed late exit must release stale termination barrier');
  assert.equal(inv.terminations.size,0);
  assert.equal(before.ok,false,'an already returned result is not rewritten');
  // childGone yolu da (exit dinleyicisi olmayan süreç) doğrulanmış çıkışta kaydı kaldırır.
  const b=setup({timeoutMs:5,killGraceMs:20,honour:[]});
  b.child.once=undefined;
  assert.equal((await b.inv.invalidate('takeover')).ok,false);
  b.child.exitCode=137;b.inv.childGone(b.child);
  assert.deepEqual(await b.inv.barrier(),{ok:true});
  stop();
});

test('F-C04: an unconfirmed childGone never completes a pending invalidation or opens the barrier',async()=>{
  const {child,inv}=setup({timeoutMs:60000});
  let result=null;const p=inv.invalidate('takeover').then(r=>{result=r;return r});
  let barrier=null;inv.barrier().then(r=>{barrier=r});
  for(const call of [()=>inv.childGone(child),()=>inv.childGone(),()=>inv.childGone(null)])call();
  await new Promise(r=>setImmediate(r));
  assert.equal(result,null,'unconfirmed childGone must not complete the request');
  assert.equal(barrier,null,'unconfirmed childGone must not open pending barrier');
  assert.equal(inv.pending.size,1);
  // Pozitif kontrol: gerçek çıkış kendi bekleyen isteğini tamamlar.
  child.signalCode='SIGKILL';inv.childGone(child);
  assert.equal((await p).agent,'absent');
  await new Promise(r=>setImmediate(r));
  assert.deepEqual(barrier,{ok:true});
});

// F-C05: barrier() iptal beklerken çağrılır, ardından istek sonlandırmaya geçer.
const settledWithin=(p,ms)=>Promise.race([p,new Promise(r=>setTimeout(()=>r('TIMEOUT'),ms))]);
test('F-C05: a barrier begun while pending settles after timeout and a confirmed exit',async()=>{
  const {inv}=setup({timeoutMs:10,killGraceMs:30});
  const p=inv.invalidate('takeover');const b=inv.barrier();
  assert.deepEqual(await settledWithin(b,1000),{ok:true},'barrier begun before timeout must settle');
  assert.equal((await p).agent,'terminated');
});
test('F-C05: a barrier begun while pending settles ok:false after timeout and an unconfirmed exit',async()=>{
  const {inv}=setup({timeoutMs:10,killGraceMs:20,honour:[]});
  const p=inv.invalidate('takeover');const b=inv.barrier();
  assert.deepEqual(await settledWithin(b,1000),{ok:false},'barrier begun before timeout must settle when termination becomes unconfirmed');
  assert.equal((await p).ok,false);
});
test('F-C05: a barrier begun before an asynchronous write failure settles',async()=>{
  const {inv}=setup({asyncWriteError:true,killGraceMs:30});
  const p=inv.invalidate('liveness_lost');const b=inv.barrier();
  assert.deepEqual(await settledWithin(b,1000),{ok:true});
  assert.equal((await p).agent,'terminated');
});
test('F-C05: several barrier waiters and the caller all complete on termination',async()=>{
  const {inv}=setup({timeoutMs:10,killGraceMs:20,honour:[]});
  const p=inv.invalidate('browser_off');
  const waiters=[inv.barrier(),inv.barrier(),inv.barrier()];
  const rs=await settledWithin(Promise.all([p,...waiters]),1000);
  assert.notEqual(rs,'TIMEOUT');
  assert.equal(rs[0].ok,false);for(const w of rs.slice(1))assert.deepEqual(w,{ok:false});
  // Onay yolunda da aynı: önce bariyer, sonra onay.
  const ok=setup();const q=ok.inv.invalidate('takeover');const bw=[ok.inv.barrier(),ok.inv.barrier()];
  ok.inv.handleMessage({kind:'browser_context_invalidated',request_id:id(1)},ok.child);
  assert.deepEqual(await Promise.all(bw),[{ok:true},{ok:true}]);assert.equal((await q).agent,'acknowledged');
});

test('an acknowledgement without its originating child never completes a request',async()=>{
  const {child,inv}=setup();
  let r=null;inv.invalidate('takeover').then(x=>{r=x});
  for(const c of [undefined,null])inv.handleMessage({kind:'browser_context_invalidated',request_id:id(1)},c);
  await new Promise(x=>setImmediate(x));
  assert.equal(r,null);assert.equal(inv.pending.size,1);
  inv.handleMessage({kind:'browser_context_invalidated',request_id:id(1)},child);
  await new Promise(x=>setImmediate(x));assert.equal(r.agent,'acknowledged');
});
