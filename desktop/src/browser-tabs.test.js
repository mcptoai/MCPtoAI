'use strict';
// Grup 4A birim testleri (U01–U11): browser_tabs list/select, revision ve sekme yaşam döngüsü.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {harness,authority,toolNavigate,addTab,tabs}=require('../tests/browser-local/bridge-harness.cjs');
const start=async h=>{await h.bridge.request('start',{channel:'chrome'});h.tabs=[h.bridge.page];h.ctx.pages=()=>h.tabs.slice();h.ctx.__multi=true};
test('U01 lists only context tabs with opaque ids; listing changes nothing',async()=>{
 const h=harness();try{
  await start(h);addTab(h,'https://b.example/x');
  const rev=h.bridge.revision,out=await tabs(h,{action:'list'});
  assert.equal(out.ok,true);assert.equal(out.tabs.length,2);assert.equal(out.truncated,false);
  assert.ok(out.tabs.every(t=>/^[a-f0-9]{32}$/.test(t.tab_id)));
  assert.equal(out.tabs.filter(t=>t.selected).length,1);assert.equal(h.bridge.revision,rev);
  // Gizlilik sözleşmesi (5A): path alanı YOK.
  assert.deepEqual(Object.keys(out.tabs[1]).sort(),['origin','readable','selected','tab_id']);
 }finally{h.cleanup()}
});
test('U02 probe pages created for navigation never appear in the list',async()=>{
 const h=harness();try{
  await start(h);
  const {result}=await toolNavigate(h,'https://public.example/');assert.equal(result.ok,true,result.error);
  const out=await tabs(h,{action:'list'});
  assert.equal(out.tabs.length,1);assert.equal(out.tabs[0].readable,true);assert.equal(out.tabs[0].origin,'https://public.example');
 }finally{h.cleanup()}
});
test('U03 query, fragment and credentials never reach the tab list',async()=>{
 const h=harness();try{
  await start(h);
  addTab(h,'https://b.example/p/q?token=TAB_SECRET_1#frag_TAB_SECRET_2');addTab(h,'https://user:TAB_PW@c.example/x');addTab(h,'http://plain.example/');
  const out=await tabs(h,{action:'list'}),json=JSON.stringify(out);
  assert.doesNotMatch(json,/TAB_SECRET|TAB_PW|frag_|plain\.example|\/p\/q|"path"/);
  const b=out.tabs[1];assert.equal(b.origin,'https://b.example');assert.equal(Object.hasOwn(b,'path'),false);assert.equal(b.readable,false);
  assert.equal(out.tabs[2].origin,null);assert.equal(out.tabs[3].origin,null);
 }finally{h.cleanup()}
});
test('U04 malformed or unknown tab ids and mixed schemas are rejected',async()=>{
 const h=harness();try{
  await start(h);
  await assert.rejects(tabs(h,{action:'select',tab_id:'0'.repeat(32)}),/BROWSER_TAB_INVALID/);
  await assert.rejects(tabs(h,{action:'select',tab_id:'not-hex'}),/BROWSER_INVALID_ARGS/);
  await assert.rejects(tabs(h,{action:'list',tab_id:'0'.repeat(32)}),/BROWSER_INVALID_ARGS/);
  await assert.rejects(tabs(h,{action:'select'}),/BROWSER_INVALID_ARGS/);
  await assert.rejects(tabs(h,{action:'close'}),/BROWSER_INVALID_ARGS/);
  await assert.rejects(tabs(h,{action:'list',url:'https://x.example/'}),/BROWSER_INVALID_ARGS/);
 }finally{h.cleanup()}
});
test('U05 a tab id from a previous session is rejected',async()=>{
 const h=harness();try{
  await start(h);const old=(await tabs(h,{action:'list'})).tabs[0].tab_id;
  await h.bridge.request('stop',{session_id:h.bridge.sessionId,confirmed:true});
  await start(h);
  await assert.rejects(tabs(h,{action:'select',tab_id:old}),/BROWSER_TAB_INVALID/);
 }finally{h.cleanup()}
});
test('U06/U07 reselecting the current tab keeps the revision; another tab advances it and is unreadable',async()=>{
 const h=harness();try{
  await start(h);assert.equal((await toolNavigate(h,'https://public.example/')).result.ok,true);
  addTab(h,'https://b.example/');
  const list=await tabs(h,{action:'list'}),cur=list.tabs.find(t=>t.selected),other=list.tabs.find(t=>!t.selected);
  const rev=h.bridge.revision;
  const same=await tabs(h,{action:'select',tab_id:cur.tab_id});assert.equal(same.revision,rev);assert.equal(same.readable,true);
  const moved=await tabs(h,{action:'select',tab_id:other.tab_id});
  assert.equal(moved.revision,rev+1);assert.equal(moved.readable,false);assert.equal(moved.selected_tab_id,other.tab_id);
  await assert.rejects(h.bridge.invokeInternal('browser_snapshot',{session_id:h.bridge.sessionId,revision:h.bridge.revision},authority()),/BROWSER_READ_BLOCKED/);
  // Doğrulanmış sekmeye dönüşte kanıt korunur.
  const back=await tabs(h,{action:'select',tab_id:cur.tab_id});assert.equal(back.readable,true);assert.equal(h.bridge.mayReadPage(h.bridge.page),true);
 }finally{h.cleanup()}
});
test('U08 tab open/close invalidates a pending request; closing the active tab requires an explicit select',async()=>{
 const h=harness();try{
  await start(h);const extra=addTab(h,'https://b.example/');
  const rev=h.bridge.revision,list=await tabs(h,{action:'list'});
  await extra.close();assert.ok(h.bridge.revision>rev);
  await assert.rejects(h.bridge.invokeInternal('browser_tabs',{session_id:h.bridge.sessionId,revision:rev,action:'list'},authority()),/BROWSER_STALE_REVISION/);
  const first=h.bridge.page;await h.bridge.invokeInternal('browser_tabs',{session_id:h.bridge.sessionId,revision:h.bridge.revision,action:'select',tab_id:list.tabs[0].tab_id},authority());
  const other=addTab(h,'https://c.example/');
  const i=h.tabs.indexOf(first);h.tabs.splice(i,1);first.emit('close');
  assert.equal(h.bridge.page,null);
  for(const tool of ['browser_snapshot','browser_read_text'])await assert.rejects(h.bridge.invokeInternal(tool,{session_id:h.bridge.sessionId,revision:h.bridge.revision},authority()),/BROWSER_TAB_NOT_SELECTED/);
  const ref=h.bridge.registerUserUrl('https://public.example/');
  await assert.rejects(h.bridge.invokeInternal('browser_navigate',{user_url_ref:ref,session_id:h.bridge.sessionId,revision:h.bridge.revision},authority()),/BROWSER_TAB_NOT_SELECTED/);
  const after=await tabs(h,{action:'list'});assert.equal(after.tabs.length,1);assert.equal(after.tabs[0].selected,false);
  const sel=await tabs(h,{action:'select',tab_id:after.tabs[0].tab_id});assert.equal(sel.ok,true);assert.equal(h.bridge.page,other);
 }finally{h.cleanup()}
});
test('U10 a verified document keeps its spent budget across tab switches',async()=>{
 const h=harness();try{
  await start(h);assert.equal((await toolNavigate(h,'https://public.example/')).result.ok,true);
  const doc=h.bridge.documentToken(h.bridge.page);assert.ok(doc);
  const b=addTab(h,'https://b.example/'),list=await tabs(h,{action:'list'});
  await tabs(h,{action:'select',tab_id:list.tabs.find(t=>!t.selected).tab_id});
  assert.equal(h.bridge.documentToken(h.bridge.page),null,'unverified tab has no document id');
  await tabs(h,{action:'select',tab_id:list.tabs.find(t=>t.selected).tab_id});
  assert.equal(h.bridge.documentToken(h.bridge.page),doc,'returning keeps the same document (same budget)');
  assert.equal((await toolNavigate(h,'https://public.example/next')).result.ok,true);
  assert.notEqual(h.bridge.documentToken(h.bridge.page),doc,'new verified navigation opens a new budget');
  void b;
 }finally{h.cleanup()}
});
test('U11 tabs list/select are denied under Off, DENY and takeover',async()=>{
 const h=harness();try{
  await start(h);
  const off={...authority(),permission:()=>({enabled:false,generation:1})},deny={...authority(),rule:()=> 'deny'};
  for(const args of [{action:'list'},{action:'select',tab_id:'0'.repeat(32)}]){
   await assert.rejects(tabs(h,args,off),/BROWSER_OFF/);
   await assert.rejects(tabs(h,args,deny),/policy_denied/);
  }
  assert.equal((await h.bridge.request('takeover',{session_id:h.bridge.sessionId,confirmed:true})).ok,true);
  await assert.rejects(tabs(h,{action:'list'}),/BROWSER_TAKEOVER_ACTIVE/);
 }finally{h.cleanup()}
});
test('page-opened tabs (popup) are listed but unreadable until navigated in that tab',async()=>{
 const h=harness();try{
  await start(h);assert.equal((await toolNavigate(h,'https://public.example/')).result.ok,true);
  const rev=h.bridge.revision;addTab(h,'https://popup.example/landing');
  assert.ok(h.bridge.revision>rev,'popup is a foreign change');
  const out=await tabs(h,{action:'list'}),pop=out.tabs.find(t=>t.origin==='https://popup.example');
  assert.ok(pop);assert.equal(pop.readable,false);assert.equal(pop.selected,false);
 }finally{h.cleanup()}
});
