'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {BrowserElementRefs}=require('./browser-element-refs');
function fixture(){
 const page={},doc={};let readable=true,document=doc;
 const bridge={page,sessionId:'s',revision:1,generation:1,documentToken:()=>document,mayReadPage:()=>readable};
 const refs=new BrowserElementRefs();
 return {page,bridge,refs,off:()=>{readable=false},changeDocument:()=>{document={}}};
}
test('opaque references bind to private entries, not model selectors',()=>{
 const {page,bridge,refs}=fixture();
 const [id,other]=refs.replace(bridge,page,[{backendNodeId:123},{backendNodeId:124}]);
 assert.match(id,/^[a-f0-9]{48}$/);assert.notEqual(id,other);
 assert.deepEqual(refs.resolve(bridge,page,id),{backendNodeId:123});
 assert.throws(()=>refs.resolve(bridge,page,'#password'),/BROWSER_ELEMENT_INVALID/);
 assert.throws(()=>refs.resolve(bridge,page,'a'.repeat(48)),/BROWSER_ELEMENT_INVALID/);
});
for(const change of ['revision','generation','session','document','page','permission','clear','snapshot']){
 test('element ref invalidated by '+change,()=>{
  const f=fixture(),{bridge,page,refs}=f;
  const [id]=refs.replace(bridge,page,[{backendNodeId:1}]);
  if(change==='revision')bridge.revision++;
  if(change==='generation')bridge.generation++;
  if(change==='session')bridge.sessionId='other';
  if(change==='document')f.changeDocument();
  if(change==='page')bridge.page={};
  if(change==='permission')f.off();
  if(change==='clear')refs.clear();
  if(change==='snapshot')refs.replace(bridge,page,[{backendNodeId:1}]);
  assert.throws(()=>refs.resolve(bridge,page,id),/BROWSER_ELEMENT_INVALID/);
 });
}
test('unverified documents cannot issue references',()=>{
 const f=fixture();f.off();
 assert.throws(()=>f.refs.replace(f.bridge,f.page,[{}]),/BROWSER_READ_BLOCKED/);
});
