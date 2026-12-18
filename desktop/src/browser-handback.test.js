'use strict';
// Grup 4C birim testleri (U21–U30): handback sonrası kullanıcı kaynaklı tek kullanımlık
// referans, kapsam bağlama, ToolPolicy ve yeniden doğrulama.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {harness,authority,toolNavigate,installNavigation,addTab,tabs}=require('../tests/browser-local/bridge-harness.cjs');
const start=async h=>{await h.bridge.request('start',{channel:'chrome'});h.tabs=[h.bridge.page];h.ctx.pages=()=>h.tabs.slice();h.ctx.__multi=true};
const take=h=>h.bridge.request('takeover',{session_id:h.bridge.sessionId,confirmed:true});
const back=h=>h.bridge.request('handback',{session_id:h.bridge.sessionId,revision:h.bridge.revision,confirmed:true});
// İnsan takeover sırasında başka bir sayfaya gider (araç dışı, doğrulanmamış).
const humanAt=(h,url)=>{const p=h.bridge.page,f=p.mainFrame();p.currentUrl=url;f.url=()=>url;p.emit('framenavigated',f)};
const nav=(h,ref,auth=authority())=>h.bridge.invokeInternal('browser_navigate',{user_url_ref:ref,session_id:h.bridge.sessionId,revision:h.bridge.revision},auth);
async function handedBack(h,url='https://login.example/account?session=HB_SECRET_1'){
 await start(h);assert.equal((await toolNavigate(h,'https://public.example/')).result.ok,true);
 assert.equal((await take(h)).ok,true);humanAt(h,url);
 assert.equal((await back(h)).ok,true);return h.bridge.takeHandbackNotice();
}
test('U21/U22 handback revokes old refs and links; the page stays unreadable',async()=>{
 const h=harness();try{
  await start(h);assert.equal((await toolNavigate(h,'https://public.example/')).result.ok,true);
  const before=h.bridge.registerUserUrl('https://public.example/old');
  assert.equal((await take(h)).ok,true);const rev=h.bridge.revision;humanAt(h,'https://login.example/a');
  assert.equal((await back(h)).ok,true);assert.ok(h.bridge.revision>rev);
  assert.equal(h.bridge.owner,'ai');assert.equal(h.bridge.mayReadPage(h.bridge.page),false);assert.equal(h.bridge.documentToken(h.bridge.page),null);
  await assert.rejects(h.bridge.invokeInternal('browser_snapshot',{session_id:h.bridge.sessionId,revision:h.bridge.revision},authority()),/BROWSER_READ_BLOCKED/);
  installNavigation(h);await assert.rejects(nav(h,before),/browser_navigation_denied/);
 }finally{h.cleanup()}
});
test('U23 no ref can be created during takeover and no notice exists before handback',async()=>{
 const h=harness();try{
  await start(h);assert.equal((await take(h)).ok,true);
  assert.throws(()=>h.bridge.registerUserUrl('https://public.example/'),/BROWSER_TAKEOVER_ACTIVE/);
  assert.equal(h.bridge.takeHandbackNotice(),null);
 }finally{h.cleanup()}
});
test('U24 non-https or policy-blocked handback page gives no ref and stays unreadable',async()=>{
 for(const url of ['http://plain.example/','https://127.0.0.1/','https://printer.local/','about:blank','https://user:pw@x.example/']){
  const h=harness();try{
   const n=await handedBack(h,url);
   assert.equal(n.user_url_ref,null,url);assert.equal(n.readable,false);assert.equal(h.bridge.owner,'ai');
   assert.equal(h.bridge.mayReadPage(h.bridge.page),false);
  }finally{h.cleanup()}
 }
});
test('U25 the handback ref is bound to its tab and to the absence of foreign changes',async()=>{
 const h=harness();try{
  const n=await handedBack(h);installNavigation(h);
  const other=addTab(h,'https://b.example/');void other;
  await assert.rejects(nav(h,n.user_url_ref),/browser_navigation_denied/,'popup/new tab is a foreign change');
 }finally{h.cleanup()}
});
test('U25b selecting another tab makes the handback ref unusable there',async()=>{
 const h=harness();try{
  await start(h);addTab(h,'https://b.example/');
  assert.equal((await toolNavigate(h,'https://public.example/')).result.ok,true);
  assert.equal((await take(h)).ok,true);humanAt(h,'https://login.example/a');
  assert.equal((await back(h)).ok,true);const n=h.bridge.takeHandbackNotice();
  const list=await tabs(h,{action:'list'});await tabs(h,{action:'select',tab_id:list.tabs.find(t=>!t.selected).tab_id});
  installNavigation(h);await assert.rejects(nav(h,n.user_url_ref),/browser_navigation_denied/);
 }finally{h.cleanup()}
});
test('U26 the handback notice carries no URL, query or page data and is delivered once',async()=>{
 const h=harness();try{
  const n=await handedBack(h);
  assert.deepEqual(Object.keys(n).sort(),['readable','requires_navigation','revision','session_id','tab_id','type','user_url_ref']);
  assert.equal(n.type,'browser_handback_ready');assert.equal(n.requires_navigation,true);assert.match(n.user_url_ref,/^[a-f0-9]{32}$/);
  assert.doesNotMatch(JSON.stringify(n),/HB_SECRET|login\.example|account/);
  assert.equal(h.bridge.takeHandbackNotice(),null,'single delivery');
 }finally{h.cleanup()}
});
test('U27 a handback ref from an earlier session is rejected',async()=>{
 const h=harness();try{
  const n=await handedBack(h);
  await h.bridge.request('stop',{session_id:h.bridge.sessionId,confirmed:true});
  await start(h);installNavigation(h);
  await assert.rejects(nav(h,n.user_url_ref),/browser_navigation_denied/);
 }finally{h.cleanup()}
});
test('U28 handback ref navigation obeys ToolPolicy, re-verifies, and is single-use on success',async()=>{
 const h=harness();try{
  const n=await handedBack(h);installNavigation(h);
  await assert.rejects(nav(h,n.user_url_ref,{...authority(),rule:()=> 'deny'}),/policy_denied/);
  await assert.rejects(nav(h,n.user_url_ref,{...authority(),authorize:async()=>false}),/policy_denied/);
  const ok=await nav(h,n.user_url_ref);
  assert.equal(ok.ok,true,ok.error);assert.equal(ok.origin,'https://login.example');assert.equal(h.bridge.mayReadPage(h.bridge.page),true);
  await assert.rejects(nav(h,n.user_url_ref),/browser_navigation_denied/,'consumed');
 }finally{h.cleanup()}
});
test('handback ref survives a failed navigation without commit; proof-less commit closes the session',async()=>{
 const h=harness();try{
  const n=await handedBack(h);installNavigation(h,{fail:true});
  const failed=await nav(h,n.user_url_ref);assert.equal(failed.ok,false);assert.equal(failed.error,'BROWSER_NAVIGATION_FAILED');
  installNavigation(h);const ok=await nav(h,n.user_url_ref);assert.equal(ok.ok,true,ok.error);
 }finally{h.cleanup()}
 const g=harness();try{
  const n=await handedBack(g);installNavigation(g,{connected:()=>false});
  await assert.rejects(nav(g,n.user_url_ref),/BROWSER_PROXY_NOT_ENFORCED/);assert.equal(g.bridge.context,null);
 }finally{g.cleanup()}
});
test('U29 shutdown/liveness loss cancels the pending handback ref and notice',async()=>{
 const h=harness();try{
  await start(h);assert.equal((await toolNavigate(h,'https://public.example/')).result.ok,true);
  assert.equal((await take(h)).ok,true);humanAt(h,'https://login.example/a');assert.equal((await back(h)).ok,true);
  h.bridge.invalidateAutomation();
  assert.equal(h.bridge.takeHandbackNotice(),null);
 }finally{h.cleanup()}
});
test('U30 Off and DENY are not lifted by handback',async()=>{
 const h=harness();try{
  const n=await handedBack(h);installNavigation(h);
  await assert.rejects(nav(h,n.user_url_ref,{...authority(),permission:()=>({enabled:false,generation:1})}),/BROWSER_OFF/);
  await assert.rejects(nav(h,n.user_url_ref,{...authority(),rule:()=> 'deny'}),/policy_denied/);
  assert.equal(h.bridge.mayReadPage(h.bridge.page),false);
 }finally{h.cleanup()}
});
// Codex 4C bulguları: sekme dönüşünde kalıcı iptal ve bayat bildirim reddi.
async function handedBackTwoTabs(h){
 await start(h);addTab(h,'https://b.example/');
 assert.equal((await toolNavigate(h,'https://public.example/')).result.ok,true);
 assert.equal((await take(h)).ok,true);humanAt(h,'https://login.example/a');
 assert.equal((await back(h)).ok,true);
 const list=await tabs(h,{action:'list'});
 return {A:list.tabs.find(t=>t.selected).tab_id,B:list.tabs.find(t=>!t.selected).tab_id};
}
test('A -> B -> A tab switch permanently revokes the handback ref and its notice',async()=>{
 const h=harness();try{
  const {A,B}=await handedBackTwoTabs(h);
  const ref=(()=>{const n=h.bridge.takeHandbackNotice();return n.user_url_ref})();
  await tabs(h,{action:'select',tab_id:B});await tabs(h,{action:'select',tab_id:A});
  installNavigation(h);await assert.rejects(nav(h,ref),/browser_navigation_denied/);
 }finally{h.cleanup()}
 const g=harness();try{
  const {A,B}=await handedBackTwoTabs(g);
  await tabs(g,{action:'select',tab_id:B});await tabs(g,{action:'select',tab_id:A});
  assert.equal(g.bridge.takeHandbackNotice(),null,'notice for a revoked ref is stale');
 }finally{g.cleanup()}
});
test('re-selecting the same tab keeps the handback ref valid',async()=>{
 const h=harness();try{
  const {A}=await handedBackTwoTabs(h);
  await tabs(h,{action:'select',tab_id:A});
  const n=h.bridge.takeHandbackNotice();assert.ok(n&&n.user_url_ref);
  installNavigation(h);const ok=await nav(h,n.user_url_ref);assert.equal(ok.ok,true,ok.error);
 }finally{h.cleanup()}
});
test('a new tab before the notice is taken makes the notice stale',async()=>{
 const g=harness();try{
  await start(g);assert.equal((await toolNavigate(g,'https://public.example/')).result.ok,true);
  assert.equal((await take(g)).ok,true);humanAt(g,'https://login.example/a');assert.equal((await back(g)).ok,true);
  addTab(g,'https://popup.example/');
  assert.equal(g.bridge.takeHandbackNotice(),null);
 }finally{g.cleanup()}
});
test('a foreign navigation before the notice is taken makes the notice stale',async()=>{
 const h=harness();try{
  await start(h);assert.equal((await toolNavigate(h,'https://public.example/')).result.ok,true);
  assert.equal((await take(h)).ok,true);humanAt(h,'https://login.example/a');assert.equal((await back(h)).ok,true);
  const p=h.bridge.page,f=p.mainFrame();
  p.emit('request',{isNavigationRequest:()=>true,frame:()=>f,url:()=> 'https://login.example/next',redirectedFrom:()=>null});
  humanAt(h,'https://login.example/next');
  assert.equal(h.bridge.takeHandbackNotice(),null);
 }finally{h.cleanup()}
});
test('liveness loss or takeover before delivery makes the notice stale',async()=>{
 const h=harness();try{
  await start(h);assert.equal((await toolNavigate(h,'https://public.example/')).result.ok,true);
  assert.equal((await take(h)).ok,true);humanAt(h,'https://login.example/a');assert.equal((await back(h)).ok,true);
  h.bridge.channelLive=()=>false;assert.equal(h.bridge.takeHandbackNotice(),null);
 }finally{h.cleanup()}
});
