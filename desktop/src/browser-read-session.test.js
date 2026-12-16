'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {BrowserReadSession,READ_LIMIT,BYTE_LIMIT,CALL_BYTE_LIMIT}=require('./browser-read-session');
const {projectSnapshot}=require('./browser-snapshot-projection');
const URL='https://example.com/path?token=SECRET123&email=private%40example.com#access_token=FRAGMENT_SECRET';
function fixture(){
 // Her sayfanın doğrulanmış belge kimliği; newDoc yeni bir browser_navigate'i temsil eder.
 const docs=new WeakMap(),token=p=>{if(!docs.has(p))docs.set(p,{});return docs.get(p)};
 const page={},bridge={sessionId:'s',generation:1,revision:1,page,mayReadPage:p=>p===bridge.page,documentToken:token};
 return {page,bridge,reads:new BrowserReadSession(),newDoc:p=>docs.set(p,{})};
}
const link=()=>projectSnapshot([{kind:'link',text:'Visible link',destination:URL}]);
const read=(f,snapshot=link(),asText=false)=>{f.reads.consume(f.bridge);return f.reads.publish(f.bridge,f.bridge.page,snapshot,asText)};
test('shared eight-call read budget per verified document; revision alone does not reset it',()=>{
 const f=fixture();for(let i=0;i<READ_LIMIT;i++)read(f,link(),i%2===0);
 assert.throws(()=>read(f),/BROWSER_READ_BUDGET_EXCEEDED/);
 f.bridge.revision++;assert.throws(()=>read(f),/BROWSER_READ_BUDGET_EXCEEDED/);
 f.newDoc(f.page);assert.ok(read(f).nodes.length);
});
test('switching tabs and back keeps the remaining budget of the first document',()=>{
 const f=fixture(),a=f.page,b={};
 for(let i=0;i<6;i++)read(f);
 f.bridge.page=b;f.bridge.revision++;for(let i=0;i<3;i++)read(f);
 f.bridge.page=a;f.bridge.revision++;read(f);read(f);
 assert.throws(()=>read(f),/BROWSER_READ_BUDGET_EXCEEDED/);
 f.bridge.page=b;f.bridge.revision++;assert.ok(read(f).nodes.length);
});
test('a page without a verified document id is blocked, and session change drops budgets',()=>{
 const f=fixture();f.bridge.documentToken=()=>null;
 assert.throws(()=>read(f),/BROWSER_READ_BLOCKED/);
 const g=fixture();for(let i=0;i<READ_LIMIT;i++)read(g);
 g.bridge.sessionId='next';assert.ok(read(g).nodes.length);
});
test('UTF-8 serialized byte budget and truncation before call count',()=>{
 const f=fixture(),records=Array.from({length:190},(_,i)=>({kind:'link',text:'界'.repeat(30),destination:'https://'+'a'.repeat(63)+'.'+'b'.repeat(63)+'.'+'c'.repeat(50)+i+'.example/'+i+'?q=1'}));
 let total=0,calls=0;
 for(;calls<READ_LIMIT;calls++){
  let result;try{result=read(f,projectSnapshot(records))}catch(e){assert.equal(e.message,'BROWSER_READ_BUDGET_EXCEEDED');break}
  const bytes=Buffer.byteLength(JSON.stringify(result));total+=bytes;
  assert.ok(bytes<=CALL_BYTE_LIMIT);assert.ok(total<=BYTE_LIMIT);assert.equal(result.truncated,true);
 }
 assert.ok(calls<READ_LIMIT);assert.throws(()=>read(f),/BROWSER_READ_BUDGET_EXCEEDED/);
});
test('only latest snapshot links; old revision, tab and session cannot resolve',()=>{
 const f=fixture();let s=read(f),id=s.nodes[0].link_id;
 assert.equal(f.reads.resolve(f.bridge,f.page,id),URL);
 assert.doesNotMatch(JSON.stringify(s),/SECRET123|private|FRAGMENT_SECRET|destination/);
 const text=read(f,link(),true);assert.equal(text.links[0].link_id,id);assert.doesNotMatch(JSON.stringify(text),/SECRET123|private|FRAGMENT_SECRET/);
 s=read(f);assert.throws(()=>f.reads.resolve(f.bridge,f.page,id),/BROWSER_LINK_INVALID/);id=s.nodes[0].link_id;
 f.bridge.revision++;assert.throws(()=>f.reads.resolve(f.bridge,f.page,id),/BROWSER_LINK_INVALID/);
 id=read(f).nodes[0].link_id;f.bridge.page={};assert.throws(()=>f.reads.resolve(f.bridge,f.bridge.page,id),/BROWSER_LINK_INVALID/);
 id=read(f).nodes[0].link_id;f.bridge.sessionId='different';assert.throws(()=>f.reads.resolve(f.bridge,f.bridge.page,id),/BROWSER_LINK_INVALID/);
});
test('projection flags truncated source and does not serialize raw URL',()=>{
 const s=projectSnapshot([{kind:'link',text:URL,destination:URL},{kind:'truncated'}]);
 assert.equal(s.truncated,true);assert.equal(s.nodes[0].text,'https://example.com');assert.equal(Object.hasOwn(s.nodes[0],'path'),false);assert.doesNotMatch(JSON.stringify(s),/SECRET123|private|FRAGMENT_SECRET/);
});
