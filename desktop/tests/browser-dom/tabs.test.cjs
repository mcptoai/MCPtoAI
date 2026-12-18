'use strict';
// Grup 4A gerçek Chromium kabulü (C01–C06 + popup): ürün launch yolu, gerçek proxy.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {chromium}=require('playwright-core');
const {BrowserLocalBridge}=require('../../src/browser-local-bridge');
const {READ_LIMIT}=require('../../src/browser-read-session');
const PUBLIC='https://example.com/';
async function fixture(fn){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcp-tabs-'));
 let enabled=true,rule='ask';
 const b=new BrowserLocalBridge({configRoot:root,policyCheck:async()=> 'absent',
  playwright:{chromium:{launchPersistentContext:(dir,opts)=>chromium.launchPersistentContext(dir,{...opts,channel:'chromium',headless:true})}}});
 const a={permission:()=>({enabled,generation:1}),rule:()=>rule,generation:()=>1,authorize:async()=>true};
 try{
  const start=await b.invokeInternal('browser_open',{channel:'chrome'},a);assert.equal(start.ok,true,start.error);
  assert.equal(b.context.browser().version(),'159.0.8154.6');
  await fn({b,a,off:()=>{enabled=false},on:()=>{enabled=true},deny:()=>{rule='deny'}});
 }finally{if(b.context)await b.request('stop',{session_id:b.sessionId,confirmed:true});b.shutdown();fs.rmSync(root,{recursive:true,force:true})}
}
const args=b=>({session_id:b.sessionId,revision:b.revision});
const navigate=(b,a,ref)=>b.invokeInternal('browser_navigate',{...ref,...args(b)},a);
const list=(b,a)=>b.invokeInternal('browser_tabs',{...args(b),action:'list'},a);
const select=(b,a,tab_id)=>b.invokeInternal('browser_tabs',{...args(b),action:'select',tab_id},a);
const read=(b,a,tool='browser_snapshot')=>b.invokeInternal(tool,args(b),a);
// İnsan gibi yeni sekme: araç dışı, dolayısıyla okunamaz olmalı.
async function humanTab(b,url){const p=await b.context.newPage();if(url)await p.goto(url,{waitUntil:'domcontentloaded',timeout:15000});return p}
test('C01 real multi-tab list: only user tabs, probes never listed, human tab unreadable',{timeout:90000},()=>fixture(async({b,a})=>{
 assert.equal((await navigate(b,a,{user_url_ref:b.registerUserUrl(PUBLIC)})).ok,true);
 await humanTab(b,PUBLIC+'?human=1');
 const out=await list(b,a);
 assert.equal(out.tabs.length,2);assert.equal(out.tabs.length,b.visiblePages().length);
 assert.ok(out.tabs.every(t=>t.origin!==null&&!/invalid/.test(t.origin)));
 const sel=out.tabs.find(t=>t.selected),other=out.tabs.find(t=>!t.selected);
 assert.equal(sel.readable,true);assert.equal(other.readable,false);
}));
test('C02 real tab list never exposes path, query or fragment (origin only)',{timeout:90000},()=>fixture(async({b,a})=>{
 await humanTab(b,PUBLIC+'C02_SECRET_PATH/account?token=C02_SECRET_QUERY#C02_SECRET_FRAGMENT');
 const json=JSON.stringify(await list(b,a));
 assert.doesNotMatch(json,/C02_SECRET|"path"|\/account/);assert.match(json,/https:\/\/example\.com/);
}));
test('C03 real select advances revision, old link_id is rejected, verified tab keeps proof on return',{timeout:90000},()=>fixture(async({b,a})=>{
 assert.equal((await navigate(b,a,{user_url_ref:b.registerUserUrl(PUBLIC)})).ok,true);
 const snap=await read(b,a),link=snap.nodes.find(n=>n.link_id);assert.ok(link);
 await humanTab(b);
 const out=await list(b,a),first=out.tabs.find(t=>t.selected),second=out.tabs.find(t=>!t.selected);
 const rev=b.revision;const moved=await select(b,a,second.tab_id);assert.equal(moved.revision,rev+1);assert.equal(moved.readable,false);
 await assert.rejects(read(b,a),/BROWSER_READ_BLOCKED/);
 const back=await select(b,a,first.tab_id);assert.equal(back.readable,true);
 await assert.rejects(navigate(b,a,{link_id:link.link_id}),/BROWSER_LINK_INVALID|browser_navigation_denied/);
 assert.ok((await read(b,a,'browser_read_text')).text.length>0);
}));
test('C04 real tab close makes an older request stale; closing the active tab needs explicit select',{timeout:90000},()=>fixture(async({b,a})=>{
 assert.equal((await navigate(b,a,{user_url_ref:b.registerUserUrl(PUBLIC)})).ok,true);
 const extra=await humanTab(b);const old=b.revision;
 await extra.close();assert.ok(b.revision>old);
 await assert.rejects(b.invokeInternal('browser_tabs',{session_id:b.sessionId,revision:old,action:'list'},a),/BROWSER_STALE_REVISION/);
 const spare=await humanTab(b),active=b.page;await active.close();
 assert.equal(b.page,null);
 await assert.rejects(read(b,a),/BROWSER_TAB_NOT_SELECTED/);
 const out=await list(b,a);assert.equal(out.tabs.length,1);assert.equal(out.tabs[0].selected,false);
 assert.equal((await select(b,a,out.tabs[0].tab_id)).ok,true);assert.equal(b.page,spare);
}));
test('C05 real budget follows the verified document across tab switches',{timeout:120000},()=>fixture(async({b,a})=>{
 assert.equal((await navigate(b,a,{user_url_ref:b.registerUserUrl(PUBLIC)})).ok,true);
 for(let i=0;i<6;i++)await read(b,a);
 await humanTab(b);
 let out=await list(b,a);const A=out.tabs.find(t=>t.selected).tab_id,B=out.tabs.find(t=>!t.selected).tab_id;
 await select(b,a,B);
 assert.equal((await navigate(b,a,{origin_root:'https://example.com'})).ok,true);
 for(let i=0;i<3;i++)await read(b,a);
 await select(b,a,A);
 await read(b,a);await read(b,a,'browser_read_text');
 await assert.rejects(read(b,a),/BROWSER_READ_BUDGET_EXCEEDED/,'switching away and back must not renew A');
 await select(b,a,B);assert.ok((await read(b,a)).nodes.length,'B keeps its own remaining budget');
 assert.equal(READ_LIMIT,8);
}));
test('C06 real tabs list/select denied under Off, DENY and takeover',{timeout:90000},()=>fixture(async({b,a,off,on,deny})=>{
 const id=(await list(b,a)).tabs[0].tab_id;
 off();await assert.rejects(list(b,a),/BROWSER_OFF/);await assert.rejects(select(b,a,id),/BROWSER_OFF/);on();
 assert.equal((await b.request('takeover',{session_id:b.sessionId,confirmed:true})).ok,true);
 await assert.rejects(list(b,a),/BROWSER_TAKEOVER_ACTIVE/);await assert.rejects(select(b,a,id),/BROWSER_TAKEOVER_ACTIVE/);
 assert.equal((await b.request('handback',{session_id:b.sessionId,revision:b.revision,confirmed:true})).ok,true);
 deny();await assert.rejects(list(b,a),/policy_denied/);await assert.rejects(select(b,a,id),/policy_denied/);
}));
test('C07 real popup (target=_blank) is listed unreadable; navigating in it makes it readable',{timeout:120000},()=>fixture(async({b,a})=>{
 assert.equal((await navigate(b,a,{user_url_ref:b.registerUserUrl(PUBLIC)})).ok,true);
 await b.page.evaluate(()=>{const l=document.querySelector('a[href]');l.target='_blank'});
 const [popup]=await Promise.all([b.context.waitForEvent('page',{timeout:15000}),b.page.click('a[href]')]);
 await popup.waitForLoadState('domcontentloaded',{timeout:15000}).catch(()=>{});
 const out=await list(b,a),pop=out.tabs.find(t=>!t.selected);
 assert.ok(pop,'popup listed');assert.equal(pop.readable,false);
 await select(b,a,pop.tab_id);await assert.rejects(read(b,a),/BROWSER_READ_BLOCKED/);
 const res=await navigate(b,a,{user_url_ref:b.registerUserUrl(PUBLIC)});
 assert.equal(res.ok,true,res.error);assert.equal(b.mayReadPage(b.page),true);
}));
