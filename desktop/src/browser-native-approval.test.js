'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {NativeBrowserApproval}=require('./browser-native-approval');
const {semanticPreview}=require('./browser-approval-preview');
const binding=()=>({tool:'browser_type',args:{session_id:'a'.repeat(32),revision:1,element_id:'b'.repeat(48),text:'original'},state:{session:'a'.repeat(32),tab:'tab',revision:1,generation:1},target:{key:'registry',index:1,label:'Search',elementType:'input'},normal:1,model:1,policy:1,chat:'local',turn_id:'turn',request_id:'request'});
test('native grant is single use',()=>{const g=new NativeBrowserApproval(),b=binding();assert.equal(g.issue(b),true);assert.equal(g.consume(b),true);assert.equal(g.consume(b),false)});
for(const mutate of [b=>b.args.text='changed',b=>b.args.element_id='c'.repeat(48),b=>b.state.tab='other',b=>b.state.revision++,b=>b.state.session='other',b=>b.target.index++,b=>b.normal++,b=>b.model++,b=>b.policy++,b=>b.turn_id='other',b=>b.request_id='other']){
 test('binding mutation burns grant '+mutate.toString(),()=>{const g=new NativeBrowserApproval(),b=binding();g.issue(b);const changed=structuredClone(b);mutate(changed);assert.equal(g.consume(changed),false);assert.equal(g.consume(b),false)});
}
test('expired and explicitly revoked grants cannot be consumed',()=>{let now=0;const g=new NativeBrowserApproval({now:()=>now,ttl:30}),b=binding();g.issue(b);now=30;assert.equal(g.consume(b),false);g.issue(b);g.clear();assert.equal(g.consume(b),false)});
test('native preview shows exact action target and escapes misleading control characters',()=>{const b=binding();b.target.label='Search\u202e\nAllow';const p=semanticPreview({tool:b.tool,arguments:b.args},{semantic:true,target:b.target},'https://example.com');assert.match(p,/Site: https:\/\/example.com/);assert.match(p,/Target type: input/);assert.match(p,/Search/);assert.match(p,/original/);assert.ok(!p.includes('\u202e'));assert.ok(!p.includes('\nAllow'));assert.equal(semanticPreview({tool:b.tool,arguments:b.args},{semantic:true,target:null},'https://example.com'),null)});

const {LocalBrowserAdapter}=require('./browser-local-adapter');
const tick=()=>new Promise(r=>setImmediate(r));
function adapterFixture({timeoutMs=1000,confirm}={}){
 const child={},sent=[],b=binding();let state={...b.state},normal=1,model=1,dispatch=0,opened=0,answer;
 const bridge={operationState:()=>({...state}),async invokeInternal(tool,args,authority){
  const captured=this.operationState(),target=b.target;
  if(!await authority.authorize(tool,args,captured,target))throw Error('policy_denied');
  if(!authority.consumeSemanticApproval(tool,args,target,{state:captured}))throw Error('BROWSER_ACTION_APPROVAL_REQUIRED');
  dispatch++;
  return {ok:true};
 }};
 const adapter=new LocalBrowserAdapter({bridge,permission:()=>({enabled:true,generation:normal}),modelPermission:()=>({enabled:true,generation:model}),policy:()=>({rule:'auto',generation:1}),barrier:async()=>({ok:true}),current:()=>true,confirm:async(...args)=>{opened++;return confirm?confirm(...args):new Promise(r=>answer=r)},send:(_,msg)=>sent.push(msg),timeoutMs});
 const id='a'.repeat(32),req={kind:'browser_request',v:1,request_id:id,session_id:'local',turn_id:'b'.repeat(32),tool:b.tool,arguments:b.args};
 return {adapter,child,sent,req,dispatch:()=>dispatch,opened:()=>opened,answer:v=>answer(v),change:k=>{if(k==='normal')normal++;else if(k==='model')model++;else if(k==='tab')state.tab='new';else state.revision++},async start(){adapter.handle(req,child);await tick();adapter.handle({kind:'browser_authorized',v:1,request_id:id,allowed:true},child);await tick()}};
}
test('AUTO still requires native approval; positive control',async()=>{const f=adapterFixture();await f.start();assert.equal(f.opened(),1);assert.equal(f.dispatch(),0);f.answer(true);await tick();assert.equal(f.dispatch(),1);assert.equal(f.sent.at(-1).ok,true)});
for(const k of ['tab','revision','normal','model'])test('native dialog invalidated by '+k+' change',async()=>{const f=adapterFixture();await f.start();assert.equal(f.opened(),1);f.change(k);f.answer(true);await tick();assert.equal(f.dispatch(),0);assert.equal(f.sent.at(-1).ok,false)});
test('late approval after explicit cancel cannot execute',async()=>{const f=adapterFixture();await f.start();f.adapter.cancelTurn(f.child,'local',f.req.turn_id);await tick();assert.equal(f.adapter.active.size,0);assert.equal(f.dispatch(),0);f.answer(true);await tick();assert.equal(f.dispatch(),0)});
test('late approval after request timeout cannot execute',async()=>{const f=adapterFixture({timeoutMs:30});await f.start();assert.equal(f.opened(),1);await new Promise(r=>setTimeout(r,70));assert.equal(f.adapter.active.size,0);assert.equal(f.dispatch(),0);f.answer(true);await tick();assert.equal(f.dispatch(),0)});
