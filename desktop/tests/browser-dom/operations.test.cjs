'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {chromium}=require('playwright-core');
const {BrowserLocalBridge}=require('../../src/browser-local-bridge');
const {inspectSandbox}=require('./proc-sandbox.cjs');

async function fixture(fn){
 const base=fs.mkdtempSync(path.join(os.tmpdir(),'mcp-operations-'));
 let launches=0,enabled=true,generation=1,rule='confirm';
 const bridge=new BrowserLocalBridge({configRoot:base,policyCheck:async()=> 'absent',
  playwright:{chromium:{launchPersistentContext:(dir,opts)=>{
   launches++;return chromium.launchPersistentContext(dir,{...opts,channel:'chromium',headless:true});
  }}}});
 const authority={permission:()=>({enabled,generation}),rule:()=>rule,generation:()=>generation,authorize:async()=>true};
 try{await fn({bridge,authority,launches:()=>launches,off:()=>{enabled=false},bump:()=>{generation++},deny:()=>{rule='deny'}})}
 finally{if(bridge.context)await bridge.request('stop',{session_id:bridge.sessionId,confirmed:true});bridge.shutdown();fs.rmSync(base,{recursive:true,force:true})}
}
const open=(b,a)=>b.invokeInternal('browser_open',{channel:'chrome'},a);
const close=(b,a)=>b.invokeInternal('browser_close',{session_id:b.sessionId,revision:b.revision},a);
test('operations: actual sandboxed product open and close positive control',{timeout:90000},()=>fixture(async({bridge:b,authority:a,launches})=>{
 const started=await open(b,a);assert.equal(started.ok,true,started.error);assert.equal(launches(),1);
 assert.equal(b.page.url(),'about:blank');assert.equal(b.proxy.enforced,true);
 assert.equal(b.context.browser().version(),'159.0.8154.6');
 if(process.platform==='linux')inspectSandbox();
 const ctx=b.context,proxy=b.proxy;
 assert.equal((await close(b,a)).ok,true);assert.equal(b.context,null);assert.equal(proxy.closed,true);assert.equal(ctx.pages().length,0);
}));
test('operations: Off and DENY prevent actual launch',()=>fixture(async({bridge:b,authority:a,launches,deny,off})=>{
 deny();await assert.rejects(open(b,a),/policy_denied/);off();await assert.rejects(open(b,a),/BROWSER_OFF/);assert.equal(launches(),0);
}));
test('operations: generation change during approval prevents launch',()=>fixture(async({bridge:b,authority:a,launches,bump})=>{
 a.authorize=async()=>{bump();return true};await assert.rejects(open(b,a),/permission_generation_changed/);assert.equal(launches(),0);
}));
test('operations: real stale revision and Off still allow close',{timeout:90000},()=>fixture(async({bridge:b,authority:a,off})=>{
 const started=await open(b,a);assert.equal(started.ok,true,started.error);const before=b.revision;
 const ctx=b.context,proxy=b.proxy,tickets=b.operationTickets;
 const oldTicket={};tickets.add(oldTicket);
 a.authorize=async()=>{await b.page.goto('about:blank#changed');assert.ok(b.revision>before);return true};
 off();
 assert.equal((await close(b,a)).ok,true);assert.equal(b.context,null);assert.equal(b.sessionId,null);assert.equal(proxy.closed,true);assert.equal(ctx.pages().length,0);assert.equal(b.operationTickets.has(oldTicket),false);
}));
test('operations: real takeover during approval denies close',{timeout:90000},()=>fixture(async({bridge:b,authority:a})=>{
 const started=await open(b,a);assert.equal(started.ok,true,started.error);
 a.authorize=async()=>{assert.equal((await b.request('takeover',{session_id:b.sessionId,confirmed:true})).ok,true);return true};
 await assert.rejects(close(b,a),/BROWSER_TAKEOVER_ACTIVE/);assert.ok(b.context);assert.equal(b.owner,'human');
}));
