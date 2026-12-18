'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {chromium}=require('playwright-core');
const {BrowserLocalBridge}=require('../../src/browser-local-bridge');
// Gerçek Chromium + gerçek ürün proxy'si: browser_navigate epoch kanıtı uçtan uca.
const PUBLIC='https://example.com/';
async function fixture(fn){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcp-navigate-'));
 const events=[];
 const b=new BrowserLocalBridge({configRoot:root,policyCheck:async()=> 'absent',onSecurityEvent:e=>events.push(e),
  playwright:{chromium:{launchPersistentContext:(dir,opts)=>chromium.launchPersistentContext(dir,{...opts,channel:'chromium',headless:true})}}});
 const a={permission:()=>({enabled:true,generation:1}),rule:()=> 'ask',generation:()=>1,authorize:async()=>true};
 try{
  const start=await b.invokeInternal('browser_open',{channel:'chrome'},a);assert.equal(start.ok,true,start.error);
  assert.equal(b.context.browser().version(),'159.0.8154.6');
  await fn({b,a,events});
 }finally{if(b.context)await b.request('stop',{session_id:b.sessionId,confirmed:true});b.shutdown();fs.rmSync(root,{recursive:true,force:true})}
}
const args=b=>({session_id:b.sessionId,revision:b.revision});
const navigate=(b,a,ref)=>b.invokeInternal('browser_navigate',{...ref,...args(b)},a);
test('navigate: user URL ref then snapshot and read_text are readable',{timeout:90000},()=>fixture(async({b,a})=>{
 const result=await navigate(b,a,{user_url_ref:b.registerUserUrl(PUBLIC)});
 assert.equal(result.ok,true,result.error);assert.equal(result.origin,'https://example.com');
 assert.equal(b.mayReadPage(b.page),true);
 const snap=await b.invokeInternal('browser_snapshot',args(b),a);assert.ok(Array.isArray(snap.nodes)&&snap.nodes.length>0);
 // Harici sayfa metni değişebilir; yalnızca boş olmayan gerçek içerik okunduğu doğrulanır.
 const text=await b.invokeInternal('browser_read_text',args(b),a);assert.equal(typeof text.text,'string');assert.match(text.text,/domain/i);
}));
test('navigate: consecutive same-host navigations each get fresh epoch proof',{timeout:90000},()=>fixture(async({b,a})=>{
 assert.equal((await navigate(b,a,{user_url_ref:b.registerUserUrl(PUBLIC)})).ok,true);
 const second=await navigate(b,a,{origin_root:'https://example.com'});
 assert.equal(second.ok,true,second.error);assert.equal(b.mayReadPage(b.page),true);
 const third=await navigate(b,a,{user_url_ref:b.registerUserUrl(PUBLIC+'?again=1')});
 assert.equal(third.ok,true,third.error);assert.equal(b.mayReadPage(b.page),true);
}));
test('navigate: page-initiated navigation outside a tool epoch is never readable',{timeout:90000},()=>fixture(async({b,a,events})=>{
 assert.equal((await navigate(b,a,{user_url_ref:b.registerUserUrl(PUBLIC)})).ok,true);
 await b.page.evaluate(u=>{location.href=u},PUBLIC+'?page=1');
 await b.page.waitForURL(/page=1/,{timeout:15000});
 assert.equal(b.mayReadPage(b.page),false);
 assert.ok(events.some(e=>e.reason==='BROWSER_NAVIGATION_UNVERIFIED'));
 await assert.rejects(b.invokeInternal('browser_snapshot',args(b),a),/BROWSER_READ_BLOCKED/);
}));
test('navigate: success without final-host epoch proof closes the session',{timeout:90000},()=>fixture(async({b,a})=>{
 const proxy=b.proxy;
 // Test-only örnek yaması: kanıt eksikliği simülasyonu (ürün kodunda kanca yok).
 proxy.hasNavigationConnection=()=>false;
 await assert.rejects(navigate(b,a,{user_url_ref:b.registerUserUrl(PUBLIC)}),/BROWSER_PROXY_NOT_ENFORCED/);
 assert.equal(b.context,null);assert.equal(proxy.closed,true);
}));
test('navigate: free URL, two refs and unknown refs are rejected before any navigation',{timeout:90000},()=>fixture(async({b,a})=>{
 const before=b.page.url();
 await assert.rejects(b.invokeInternal('browser_navigate',{url:PUBLIC,...args(b)},a));
 await assert.rejects(navigate(b,a,{user_url_ref:b.registerUserUrl(PUBLIC),origin_root:'https://example.com'}));
 await assert.rejects(navigate(b,a,{user_url_ref:'0'.repeat(32)}),/browser_navigation_denied/);
 await assert.rejects(navigate(b,a,{origin_root:'https://not-approved.example'}),/browser_navigation_denied/);
 assert.throws(()=>b.registerUserUrl('http://example.com/'));
 assert.equal(b.page.url(),before);
}));
test('navigate: link_id to another host with a real cross-host redirect needs final-host proof',{timeout:90000},()=>fixture(async({b,a})=>{
 assert.equal((await navigate(b,a,{user_url_ref:b.registerUserUrl(PUBLIC)})).ok,true);
 const snap=await b.invokeInternal('browser_snapshot',args(b),a);
 const link=snap.nodes.find(n=>n.role==='link'&&n.link_id&&n.origin!=='https://example.com');
 assert.ok(link,'external link missing on public page');assert.equal(JSON.stringify(link).includes('?'),false);
 const result=await navigate(b,a,{link_id:link.link_id});
 assert.equal(result.ok,true,result.error);assert.notEqual(result.origin,'https://example.com');
 assert.equal(b.mayReadPage(b.page),true);
 const text=await b.invokeInternal('browser_read_text',args(b),a);assert.ok(text.text.length>0);
}));
test('navigate: query secrets of the user URL never reach model output, status or Activity',{timeout:90000},()=>fixture(async({b,a,events})=>{
 const secret=/NAV_SECRET_7781|nav-private%40example/;
 const result=await navigate(b,a,{user_url_ref:b.registerUserUrl(PUBLIC+'?token=NAV_SECRET_7781&email=nav-private%40example.com')});
 assert.equal(result.ok,true,result.error);
 const snap=await b.invokeInternal('browser_snapshot',args(b),a),text=await b.invokeInternal('browser_read_text',args(b),a);
 for(const out of [JSON.stringify(result),JSON.stringify(snap),JSON.stringify(text),JSON.stringify(b.status()),JSON.stringify(events),JSON.stringify(b.securityEvents)])assert.doesNotMatch(out,secret);
}));
// Grup 2 + 3 ortak kabul: bütçe ve link kapsamı gerçek navigasyon adaptörüyle aynı akışta.
const {READ_LIMIT,BYTE_LIMIT,CALL_BYTE_LIMIT}=require('../../src/browser-read-session');
test('joint: read budget per revision is enforced on a navigated page and reset only by a new navigation',{timeout:90000},()=>fixture(async({b,a})=>{
 assert.equal((await navigate(b,a,{user_url_ref:b.registerUserUrl(PUBLIC)})).ok,true);
 let total=0;
 for(let i=0;i<READ_LIMIT;i++){
  const out=await b.invokeInternal(i%2?'browser_read_text':'browser_snapshot',args(b),a);
  const bytes=Buffer.byteLength(JSON.stringify(out));total+=bytes;assert.ok(bytes<=CALL_BYTE_LIMIT);assert.ok(total<=BYTE_LIMIT);
 }
 await assert.rejects(b.invokeInternal('browser_snapshot',args(b),a),/BROWSER_READ_BUDGET_EXCEEDED/);
 await assert.rejects(b.invokeInternal('browser_read_text',args(b),a),/BROWSER_READ_BUDGET_EXCEEDED/);
 assert.equal((await navigate(b,a,{origin_root:'https://example.com'})).ok,true);
 const fresh=await b.invokeInternal('browser_snapshot',args(b),a);assert.ok(Array.isArray(fresh.nodes));
}));
test('joint: a link_id from before a navigation is invalid after it',{timeout:90000},()=>fixture(async({b,a})=>{
 assert.equal((await navigate(b,a,{user_url_ref:b.registerUserUrl(PUBLIC)})).ok,true);
 const snap=await b.invokeInternal('browser_snapshot',args(b),a);
 const link=snap.nodes.find(n=>n.role==='link'&&n.link_id);assert.ok(link);
 assert.equal((await navigate(b,a,{origin_root:'https://example.com'})).ok,true);
 await assert.rejects(navigate(b,a,{link_id:link.link_id}),/BROWSER_LINK_INVALID|browser_navigation_denied/);
 assert.equal(b.mayReadPage(b.page),true,'rejected link must not disturb the verified page');
}));
