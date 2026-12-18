'use strict';
// Grup 4B birim testleri (U12–U20): takeover isteği, yerel takeover, tam körlük.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {harness,authority,toolNavigate,installNavigation,addTab,tabs}=require('../tests/browser-local/bridge-harness.cjs');
const start=async h=>{await h.bridge.request('start',{channel:'chrome'});h.tabs=[h.bridge.page];h.ctx.pages=()=>h.tabs.slice();h.ctx.__multi=true};
const ask=(h,auth=authority())=>h.bridge.invokeInternal('browser_request_takeover',{session_id:h.bridge.sessionId,revision:h.bridge.revision},auth);
const take=h=>h.bridge.request('takeover',{session_id:h.bridge.sessionId,confirmed:true});
test('U12 a denied ToolPolicy decision creates no takeover request',async()=>{
 const h=harness();try{
  await start(h);
  await assert.rejects(ask(h,{...authority(),authorize:async()=>false}),/policy_denied/);
  await assert.rejects(ask(h,{...authority(),rule:()=> 'deny'}),/policy_denied/);
  await assert.rejects(ask(h,{...authority(),permission:()=>({enabled:false,generation:1})}),/BROWSER_OFF/);
  assert.equal(h.bridge.status().status.takeover_requested,false);assert.equal(h.bridge.owner,'ai');
 }finally{h.cleanup()}
});
test('U13 a generation change during approval rejects the request',async()=>{
 const h=harness();try{
  await start(h);let gen=1;
  const auth={...authority(),generation:()=>gen,authorize:async()=>{gen=2;return true}};
  await assert.rejects(ask(h,auth),/permission_generation_changed/);
  assert.equal(h.bridge.status().status.takeover_requested,false);
 }finally{h.cleanup()}
});
test('model request only flags the Desktop; it never changes owner or revision; malformed args rejected',async()=>{
 const h=harness();try{
  await start(h);const rev=h.bridge.revision;
  const out=await ask(h);assert.deepEqual(out,{ok:true,state:'takeover_requested'});
  assert.equal(h.bridge.owner,'ai');assert.equal(h.bridge.revision,rev);assert.equal(h.bridge.status().status.takeover_requested,true);
  await assert.rejects(h.bridge.invokeInternal('browser_request_takeover',{session_id:h.bridge.sessionId,revision:rev,reason:'click here'},authority()),/BROWSER_INVALID_ARGS/);
  await assert.rejects(h.bridge.invokeInternal('browser_request_takeover',{session_id:h.bridge.sessionId,revision:rev+5},authority()),/BROWSER_STALE_REVISION/);
 }finally{h.cleanup()}
});
test('U14 takeover during a pending read approval discards the read',async()=>{
 const h=harness();try{
  await start(h);assert.equal((await toolNavigate(h,'https://public.example/')).result.ok,true);
  const auth={...authority(),authorize:async()=>{assert.equal((await take(h)).ok,true);return true}};
  await assert.rejects(h.bridge.invokeInternal('browser_snapshot',{session_id:h.bridge.sessionId,revision:h.bridge.revision},auth),/BROWSER_TAKEOVER_ACTIVE/);
  assert.equal(h.bridge.owner,'human');
 }finally{h.cleanup()}
});
test('U15/U20 local takeover while a navigation is in flight succeeds and the navigation result is discarded',async()=>{
 const h=harness();try{
  await start(h);let local;
  const p=toolNavigate(h,'https://public.example/',{during:async()=>{assert.equal(h.bridge.busy,true);local=await take(h)}});
  await assert.rejects(p,/BROWSER_TAKEOVER_ACTIVE|BROWSER_STALE_REVISION|BROWSER_SESSION_INVALID/);
  assert.equal(local.ok,true,'takeover must not be rejected as busy');assert.equal(h.bridge.owner,'human');
  assert.equal(h.bridge.mayReadPage(h.bridge.page),false);assert.equal(h.bridge.documentToken(h.bridge.page),null);
 }finally{h.cleanup()}
});
test('U16 takeover blocks every other tool and revokes refs, origins and proofs',async()=>{
 const h=harness();try{
  await start(h);assert.equal((await toolNavigate(h,'https://public.example/')).result.ok,true);
  const ref=h.bridge.registerUserUrl('https://public.example/x');
  assert.equal((await take(h)).ok,true);
  assert.equal(h.bridge.approvedOrigins.size,0);assert.equal(h.bridge.mayReadPage(h.bridge.page),false);
  const base={session_id:h.bridge.sessionId,revision:h.bridge.revision};
  for(const [tool,args] of [['browser_open',{channel:'chrome'}],['browser_close',base],['browser_snapshot',base],['browser_read_text',base],
   ['browser_navigate',{...base,user_url_ref:ref}],['browser_tabs',{...base,action:'list'}],['browser_tabs',{...base,action:'select',tab_id:'0'.repeat(32)}]])
   await assert.rejects(h.bridge.invokeInternal(tool,args,authority()),/BROWSER_TAKEOVER_ACTIVE/,tool);
 }finally{h.cleanup()}
});
test('U17 repeated takeover requests are idempotent and reveal nothing during takeover',async()=>{
 const h=harness();try{
  await start(h);await ask(h);const rev=h.bridge.revision;
  assert.deepEqual(await ask(h),{ok:true,state:'takeover_requested'});assert.equal(h.bridge.revision,rev);
  assert.equal((await take(h)).ok,true);assert.equal(h.bridge.status().status.takeover_requested,false);
  for(const args of [{},{session_id:'x'},null])assert.deepEqual(await h.bridge.invokeInternal('browser_request_takeover',args,authority()),{ok:true,state:'takeover_active'});
 }finally{h.cleanup()}
});
test('U18/U19 the model cannot end a takeover: no handback tool, close/open denied, owner stays human',async()=>{
 const h=harness();try{
  await start(h);assert.equal((await take(h)).ok,true);
  await assert.rejects(h.bridge.invokeInternal('browser_handback',{session_id:h.bridge.sessionId,revision:h.bridge.revision},authority()),/BROWSER_TOOL_UNAVAILABLE/);
  await assert.rejects(h.bridge.invokeInternal('browser_close',{session_id:h.bridge.sessionId,revision:h.bridge.revision},authority()),/BROWSER_TAKEOVER_ACTIVE/);
  await assert.rejects(h.bridge.invokeInternal('browser_open',{channel:'chrome'},authority()),/BROWSER_TAKEOVER_ACTIVE/);
  assert.equal(h.bridge.owner,'human');assert.ok(h.bridge.context);
  assert.equal((await take(h)).ok,false,'second local takeover is not a toggle');
 }finally{h.cleanup()}
});
test('U20 local takeover is accepted even when the bridge is busy',async()=>{
 const h=harness();try{
  await start(h);h.bridge.busy=true;
  assert.equal((await take(h)).ok,true);assert.equal(h.bridge.owner,'human');
  h.bridge.busy=false;
 }finally{h.cleanup()}
});
// Codex 4A kapsam notları
test('tab list is capped at 32 entries with a truncated flag',async()=>{
 const h=harness();try{
  await start(h);for(let i=0;i<40;i++)addTab(h,'https://t'+i+'.example/'+'p'.repeat(200));
  const out=await tabs(h,{action:'list'});
  assert.equal(out.tabs.length,32);assert.equal(out.truncated,true);assert.ok(Buffer.byteLength(JSON.stringify(out))<=64*1024);
 }finally{h.cleanup()}
});
test('a verified tab that navigates in the background loses its proof and document id',async()=>{
 const h=harness();try{
  await start(h);assert.equal((await toolNavigate(h,'https://public.example/')).result.ok,true);
  const a=h.bridge.page,frame=a.mainFrame();addTab(h,'https://b.example/');
  const list=await tabs(h,{action:'list'});await tabs(h,{action:'select',tab_id:list.tabs.find(t=>!t.selected).tab_id});
  a.emit('request',{isNavigationRequest:()=>true,frame:()=>frame,url:()=> 'https://public.example/bg',redirectedFrom:()=>null});
  a.currentUrl='https://public.example/bg';frame.url=()=>a.currentUrl;a.emit('framenavigated',frame);
  assert.equal(h.bridge.mayReadPage(a),false);assert.equal(h.bridge.documentToken(a),null);
  const back=await tabs(h,{action:'select',tab_id:list.tabs.find(t=>t.selected).tab_id});assert.equal(back.readable,false);
 }finally{h.cleanup()}
});
test('takeover at the final navigation boundary: no result, no approved origin, human session kept',async()=>{
 const h=harness();try{
  await start(h);let calls=0,fired=null;
  installNavigation(h);const proxy=h.bridge.proxy,orig=proxy.hasNavigationConnection;
  // Kanıt kontrolü sırasında kuyruğa alınan takeover, son await noktasında araya girer.
  proxy.hasNavigationConnection=function(e,u){if(++calls===2&&!fired)queueMicrotask(()=>{fired=take(h)});return orig.call(this,e,u)};
  const ref=h.bridge.registerUserUrl('https://public.example/');
  await assert.rejects(h.bridge.invokeInternal('browser_navigate',{user_url_ref:ref,session_id:h.bridge.sessionId,revision:h.bridge.revision},authority()),/BROWSER_TAKEOVER_ACTIVE/);
  assert.ok(fired);assert.equal((await fired).ok,true);
  assert.equal(h.bridge.owner,'human');assert.ok(h.bridge.context,'session not closed as a proof failure');
  assert.equal(h.bridge.approvedOrigins.size,0);assert.equal(h.bridge.mayReadPage(h.bridge.page),false);assert.equal(h.bridge.documentToken(h.bridge.page),null);
 }finally{h.cleanup()}
});
test('takeover immediately before the proof check does not close the human session',async()=>{
 const h=harness();try{
  await start(h);let calls=0;
  installNavigation(h);const proxy=h.bridge.proxy,orig=proxy.hasNavigationConnection;
  proxy.hasNavigationConnection=function(e,u){if(++calls===1)void take(h);return orig.call(this,e,u)};
  const ref=h.bridge.registerUserUrl('https://public.example/');
  await assert.rejects(h.bridge.invokeInternal('browser_navigate',{user_url_ref:ref,session_id:h.bridge.sessionId,revision:h.bridge.revision},authority()),/BROWSER_TAKEOVER_ACTIVE/);
  assert.equal(h.bridge.owner,'human');assert.ok(h.bridge.context);assert.equal(h.bridge.proxy.closed,false);
 }finally{h.cleanup()}
});
