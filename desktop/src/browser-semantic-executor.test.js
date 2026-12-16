'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {executeSemantic}=require('./browser-semantic-executor');
function fixture(){
 const url='https://example.com/',page={url:()=>url},sent=[];
 const bridge={page,mayReadPage:p=>p===page,context:{newCDPSession:async()=>({send:async(method,args)=>{
  sent.push(method);
  if(method==='Page.getFrameTree')return {frameTree:{frame:{id:'f',url,securityOrigin:'https://example.com'}}};
  if(method==='Page.createIsolatedWorld')return {executionContextId:1};
  return {result:{value:true}};
 },detach:async()=>{}})}};
 const args={session_id:'a'.repeat(32),revision:1,direction:'down',amount:1};
 return {bridge,page,args,sent};
}
test('approved scroll executes one fixed isolated evaluation',async()=>{
 const f=fixture();let calls=0;
 assert.deepEqual(await executeSemantic(f.bridge,f.page,'browser_scroll',f.args,null,()=>{},()=>{calls++;return true}),{ok:true});
 assert.equal(calls,1);assert.equal(f.sent.filter(x=>x==='Runtime.evaluate').length,1);
});
test('missing approval never reaches browser operation',async()=>{
 const f=fixture();
 await assert.rejects(executeSemantic(f.bridge,f.page,'browser_scroll',f.args,null,()=>{},()=>false),/APPROVAL_REQUIRED/);
 assert.ok(!f.sent.includes('Runtime.evaluate'));
});
test('revocation immediately before dispatch stops operation',async()=>{
 const f=fixture();let revoked=false;
 await assert.rejects(executeSemantic(f.bridge,f.page,'browser_scroll',f.args,null,()=>{if(revoked)throw Error('revoked')},()=>{revoked=true;return true}),/revoked/);
 assert.ok(!f.sent.includes('Runtime.evaluate'));
});
test('invalid arguments rejected before CDP',async()=>{
 const f=fixture();
 await assert.rejects(executeSemantic(f.bridge,f.page,'browser_scroll',{...f.args,amount:99},null,()=>{},()=>true),/INVALID_ARGS/);
 assert.equal(f.sent.length,0);
});
test('select fails closed without option identity binding',async()=>{
 const f=fixture(),args={session_id:f.args.session_id,revision:1,element_id:'a'.repeat(48),option_id:'b'.repeat(48)};
 await assert.rejects(executeSemantic(f.bridge,f.page,'browser_select',args,{key:'mcptoai_'+'a'.repeat(48),index:0},()=>{},()=>true),/ELEMENT_INVALID/);
 assert.equal(f.sent.length,0);
});
