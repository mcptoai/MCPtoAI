'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {BrowserLocalBridge}=require('./browser-local-bridge');
const {SEMANTIC_TOOLS}=require('./browser-semantic-contract');
for(const tool of SEMANTIC_TOOLS)test(tool+' cannot dispatch with ordinary AUTO authority',async()=>{
 const b=new BrowserLocalBridge();
 b.sessionId='a'.repeat(32);b.revision=1;b.owner='ai';
 const args={session_id:b.sessionId,revision:1};
 if(tool==='browser_scroll')Object.assign(args,{direction:'down',amount:1});
 else args.element_id='b'.repeat(48);
 if(tool==='browser_type')args.text='fixture';
 if(tool==='browser_select')args.option_id='c'.repeat(48);
 let approvals=0;
 const authority={permission:()=>({enabled:true,generation:1}),rule:()=> 'auto',generation:()=>1,authorize:async()=>{approvals++;return true}};
 await assert.rejects(b.invokeInternal(tool,args,authority),/BROWSER_ACTION_APPROVAL_REQUIRED/);
 assert.equal(approvals,0);
});
