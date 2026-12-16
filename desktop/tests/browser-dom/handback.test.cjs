'use strict';
// Grup 4C gerçek Chromium kabulü: handback sonrası okunamazlık, kullanıcı kaynaklı
// tek kullanımlık referansla yeniden doğrulama, çerez sürekliliği ve kapsam.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {chromium}=require('playwright-core');
const {BrowserLocalBridge}=require('../../src/browser-local-bridge');
const PUBLIC='https://example.com/';
async function fixture(fn){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcp-handback-'));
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
const back=b=>b.request('handback',{session_id:b.sessionId,revision:b.revision,confirmed:true});
async function humanSession(b,a,url){
 assert.equal((await navigate(b,a,{user_url_ref:b.registerUserUrl(PUBLIC)})).ok,true);
 assert.equal((await take(b)).ok,true);
 const r=await b.page.goto(url,{waitUntil:'domcontentloaded',timeout:15000});assert.ok(r&&r.ok(),'human navigation');
}
test('H01 real: after handback the human-navigated page is not readable',{timeout:90000},()=>fixture(async({b,a})=>{
 await humanSession(b,a,PUBLIC+'?human=1');
 assert.equal((await back(b)).ok,true);assert.equal(b.owner,'ai');
 assert.equal(b.mayReadPage(b.page),false);
 for(const tool of ['browser_snapshot','browser_read_text'])await assert.rejects(b.invokeInternal(tool,args(b),a),/BROWSER_READ_BLOCKED/);
}));
test('H02 real: handback ref -> navigate (fresh probe + epoch) -> snapshot/read_text; ref is single-use',{timeout:90000},()=>fixture(async({b,a})=>{
 await humanSession(b,a,PUBLIC+'?human=2');
 assert.equal((await back(b)).ok,true);const n=b.takeHandbackNotice();
 assert.match(n.user_url_ref,/^[a-f0-9]{32}$/);
 const res=await navigate(b,a,{user_url_ref:n.user_url_ref});
 assert.equal(res.ok,true,res.error);assert.equal(res.origin,'https://example.com');assert.equal(b.mayReadPage(b.page),true);
 assert.ok((await b.invokeInternal('browser_snapshot',args(b),a)).nodes.length);
 assert.ok((await b.invokeInternal('browser_read_text',args(b),a)).text.length>0);
 await assert.rejects(navigate(b,a,{user_url_ref:n.user_url_ref}),/browser_navigation_denied/);
}));
test('H03 real: cookies set by the human survive handback re-navigation in the same context',{timeout:90000},()=>fixture(async({b,a})=>{
 const ctx=b.context;
 await humanSession(b,a,PUBLIC);
 await b.page.evaluate(()=>{document.cookie='mcp_login=human_ok; path=/; Secure; SameSite=Lax; max-age=600'});
 assert.equal((await back(b)).ok,true);const n=b.takeHandbackNotice();
 assert.equal((await navigate(b,a,{user_url_ref:n.user_url_ref})).ok,true);
 assert.equal(b.context,ctx,'no new browser context');
 const cookies=await b.context.cookies(PUBLIC);assert.ok(cookies.some(c=>c.name==='mcp_login'&&c.value==='human_ok'));
 assert.equal(await b.page.evaluate(()=>document.cookie.includes('mcp_login=human_ok')),true);
}));
test('H04 real: no ref during takeover; non-https handback page gives no ref',{timeout:90000},()=>fixture(async({b,a})=>{
 assert.equal((await take(b)).ok,true);
 assert.throws(()=>b.registerUserUrl(PUBLIC),/BROWSER_TAKEOVER_ACTIVE/);assert.equal(b.takeHandbackNotice(),null);
 await b.page.goto('about:blank');
 assert.equal((await back(b)).ok,true);const n=b.takeHandbackNotice();
 assert.equal(n.user_url_ref,null);assert.equal(n.readable,false);assert.equal(b.mayReadPage(b.page),false);
}));
test('H05 real: a handback ref is dead after session restart and after liveness loss',{timeout:120000},()=>fixture(async({b,a})=>{
 await humanSession(b,a,PUBLIC+'?human=5');
 assert.equal((await back(b)).ok,true);const n=b.takeHandbackNotice();
 b.invalidateAutomation();
 assert.equal(b.owner,'human');
 await b.request('stop',{session_id:b.sessionId,confirmed:true});
 assert.equal((await b.invokeInternal('browser_open',{channel:'chrome'},a)).ok,true);
 await assert.rejects(navigate(b,a,{user_url_ref:n.user_url_ref}),/browser_navigation_denied/);
}));
test('H06 real: handback notice carries no URL, query, title or page data',{timeout:90000},()=>fixture(async({b,a})=>{
 await humanSession(b,a,PUBLIC+'?token=H06_SECRET_QUERY');
 assert.equal((await back(b)).ok,true);const n=b.takeHandbackNotice();
 assert.deepEqual(Object.keys(n).sort(),['readable','requires_navigation','revision','session_id','tab_id','type','user_url_ref']);
 assert.doesNotMatch(JSON.stringify(n),/H06_SECRET|example\.com|Example Domain/);
 assert.equal(b.takeHandbackNotice(),null);
}));
test('H07 real: A -> B -> A tab switch revokes the handback ref permanently; same-tab reselect keeps it',{timeout:120000},()=>fixture(async({b,a})=>{
 assert.equal((await navigate(b,a,{user_url_ref:b.registerUserUrl(PUBLIC)})).ok,true);
 await b.context.newPage();
 const list=await b.invokeInternal('browser_tabs',{...args(b),action:'list'},a);
 const A=list.tabs.find(t=>t.selected).tab_id,B=list.tabs.find(t=>!t.selected).tab_id;
 const sel=id=>b.invokeInternal('browser_tabs',{...args(b),action:'select',tab_id:id},a);
 // 1) Aynı sekmeyi tekrar seçmek referansı korur.
 assert.equal((await take(b)).ok,true);await b.page.goto(PUBLIC+'?h7=1',{waitUntil:'domcontentloaded',timeout:15000});
 assert.equal((await back(b)).ok,true);
 await sel(A);const kept=b.takeHandbackNotice();assert.ok(kept&&kept.user_url_ref);
 assert.equal((await navigate(b,a,{user_url_ref:kept.user_url_ref})).ok,true);
 // 2) A -> B -> A: referans ve bildirim kalıcı olarak geçersiz.
 assert.equal((await take(b)).ok,true);await b.page.goto(PUBLIC+'?h7=2',{waitUntil:'domcontentloaded',timeout:15000});
 assert.equal((await back(b)).ok,true);
 await sel(B);await sel(A);
 assert.equal(b.takeHandbackNotice(),null);
 assert.equal(b.mayReadPage(b.page),false);
}));
