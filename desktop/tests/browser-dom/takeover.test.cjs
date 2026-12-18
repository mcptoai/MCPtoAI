'use strict';
// Grup 4B gerçek Chromium kabulü: takeover isteği, tam körlük, bekleyen sonucun atılması,
// insan kontrolünde yerel ağ engeli. Ürün launch yolu ve gerçek proxy.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http');
const {chromium}=require('playwright-core');
const {BrowserLocalBridge}=require('../../src/browser-local-bridge');
const PUBLIC='https://example.com/';
async function fixture(fn){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcp-takeover-'));
 const b=new BrowserLocalBridge({configRoot:root,policyCheck:async()=> 'absent',
  playwright:{chromium:{launchPersistentContext:(dir,opts)=>chromium.launchPersistentContext(dir,{...opts,channel:'chromium',headless:true})}}});
 const a={permission:()=>({enabled:true,generation:1}),rule:()=> 'ask',generation:()=>1,authorize:async()=>true};
 try{
  const start=await b.invokeInternal('browser_open',{channel:'chrome'},a);assert.equal(start.ok,true,start.error);
  assert.equal(b.context.browser().version(),'159.0.8154.6');
  await fn({b,a});
 }finally{if(b.context)await b.request('stop',{session_id:b.sessionId,confirmed:true});b.shutdown();fs.rmSync(root,{recursive:true,force:true})}
}
const args=b=>({session_id:b.sessionId,revision:b.revision});
const navigate=(b,a,ref)=>b.invokeInternal('browser_navigate',{...ref,...args(b)},a);
const take=b=>b.request('takeover',{session_id:b.sessionId,confirmed:true});
test('T01 real: model request only flags Desktop; local takeover blinds every tool',{timeout:90000},()=>fixture(async({b,a})=>{
 assert.equal((await navigate(b,a,{user_url_ref:b.registerUserUrl(PUBLIC)})).ok,true);
 assert.deepEqual(await b.invokeInternal('browser_request_takeover',args(b),a),{ok:true,state:'takeover_requested'});
 assert.equal(b.owner,'ai');assert.equal(b.status().status.takeover_requested,true);
 const ref=b.registerUserUrl(PUBLIC);
 assert.equal((await take(b)).ok,true);assert.equal(b.owner,'human');
 const base=args(b);
 for(const [tool,x] of [['browser_open',{channel:'chrome'}],['browser_close',base],['browser_snapshot',base],['browser_read_text',base],
  ['browser_navigate',{...base,user_url_ref:ref}],['browser_tabs',{...base,action:'list'}]])
  await assert.rejects(b.invokeInternal(tool,x,a),/BROWSER_TAKEOVER_ACTIVE/,tool);
 assert.deepEqual(await b.invokeInternal('browser_request_takeover',base,a),{ok:true,state:'takeover_active'});
 assert.equal(b.mayReadPage(b.page),false);
}));
test('T02 real: takeover while a snapshot is running discards its result',{timeout:90000},()=>fixture(async({b,a})=>{
 assert.equal((await navigate(b,a,{user_url_ref:b.registerUserUrl(PUBLIC)})).ok,true);
 // Test-only örnek yaması: snapshot CDP oturumu açarken yerel takeover tetiklenir.
 const ctx=b.context,orig=ctx.newCDPSession.bind(ctx);let fired=null;
 ctx.newCDPSession=async page=>{if(!fired)fired=take(b);return orig(page)};
 await assert.rejects(b.invokeInternal('browser_snapshot',args(b),a),/BROWSER_TAKEOVER_ACTIVE/);
 assert.ok(fired,'takeover fired during the snapshot');assert.equal((await fired).ok,true);assert.equal(b.owner,'human');
}));
test('T03 real: takeover during an in-flight navigation succeeds and the navigation never becomes readable',{timeout:90000},()=>fixture(async({b,a})=>{
 let fired=null;
 b.page.on('request',r=>{try{if(!fired&&r.isNavigationRequest()&&r.url().startsWith(PUBLIC))fired=take(b)}catch{}});
 await assert.rejects(navigate(b,a,{user_url_ref:b.registerUserUrl(PUBLIC)}),/BROWSER_TAKEOVER_ACTIVE|BROWSER_STALE_REVISION|BROWSER_SESSION_INVALID/);
 assert.ok(fired);assert.equal((await fired).ok,true,'local takeover must not be rejected as busy');
 assert.equal(b.owner,'human');assert.equal(b.mayReadPage(b.page),false);
}));
test('T04 real: under human control the local network stays blocked',{timeout:90000},()=>fixture(async({b})=>{
 let hits=0;const local=http.createServer((q,r)=>{hits++;r.end('LOCAL_CANARY')});
 await new Promise(r=>local.listen(0,'127.0.0.1',r));const port=local.address().port;
 try{
  assert.equal((await take(b)).ok,true);
  const page=b.page;
  for(const url of ['http://127.0.0.1:'+port+'/','https://127.0.0.1:'+port+'/','http://localhost:'+port+'/','https://localhost/'])
   await page.goto(url,{waitUntil:'commit',timeout:8000}).catch(()=>{});
  // Pozitif kontrol: insan public siteye gidebilir. Engellenen adımın hata sayfası
  // navigasyonu bitene kadar kısa yeniden deneme.
  let ok=false;for(let i=0;i<3&&!ok;i++){try{ok=!!(await page.goto(PUBLIC,{waitUntil:'domcontentloaded',timeout:15000}))?.ok()}catch{await page.waitForTimeout(300)}}
  assert.ok(ok,'public positive control under human control');
  await page.evaluate(u=>fetch(u,{mode:'no-cors'}).catch(()=>{}),'http://127.0.0.1:'+port+'/');
  await page.waitForTimeout(500);
  assert.equal(hits,0,'local listener must never be reached');
  assert.doesNotMatch(await page.content(),/LOCAL_CANARY/);
 }finally{await new Promise(r=>local.close(r))}
}));
test('T05 real: takeover after DOM extraction completed, before delivery, discards the snapshot',{timeout:90000},()=>fixture(async({b,a})=>{
 assert.equal((await navigate(b,a,{user_url_ref:b.registerUserUrl(PUBLIC)})).ok,true);
 // Test-only örnek yaması: CDP oturumu kapatılırken (DOM çıkarımı bitmiş) takeover tetiklenir.
 const ctx=b.context,orig=ctx.newCDPSession.bind(ctx);let fired=null,extracted=false;
 ctx.newCDPSession=async page=>{const cdp=await orig(page),send=cdp.send.bind(cdp),detach=cdp.detach.bind(cdp);
  cdp.send=async(m,p)=>{const r=await send(m,p);if(m==='Runtime.evaluate')extracted=true;return r};
  cdp.detach=async()=>{if(!fired&&extracted)fired=take(b);return detach()};return cdp};
 await assert.rejects(b.invokeInternal('browser_snapshot',args(b),a),/BROWSER_TAKEOVER_ACTIVE/);
 assert.ok(extracted,'real DOM extraction ran');assert.ok(fired);assert.equal((await fired).ok,true);
}));
test('T06 real: takeover at the final navigation boundary yields no result and no approved origin',{timeout:90000},()=>fixture(async({b,a})=>{
 // Test-only örnek yaması: son kanıt kontrolü sırasında takeover kuyruğa alınır.
 const proxy=b.proxy,orig=proxy.hasNavigationConnection.bind(proxy);let calls=0,fired=null;
 proxy.hasNavigationConnection=(e,u)=>{const r=orig(e,u);if(++calls===2&&!fired)queueMicrotask(()=>{fired=take(b)});return r};
 await assert.rejects(navigate(b,a,{user_url_ref:b.registerUserUrl(PUBLIC)}),/BROWSER_TAKEOVER_ACTIVE/);
 assert.ok(fired);assert.equal((await fired).ok,true);
 assert.equal(b.owner,'human');assert.ok(b.context);assert.equal(b.proxy.closed,false);
 assert.equal(b.approvedOrigins.size,0);assert.equal(b.mayReadPage(b.page),false);
}));
