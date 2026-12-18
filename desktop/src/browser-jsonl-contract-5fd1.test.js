'use strict';
// S1-B gizlilik 5F-D1: özel tarayıcı JSONL sözleşmesi (Desktop tarafı). Python eşiyle aynı vaka dosyası.
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const C=require('./browser-jsonl-contract');
const CASES=JSON.parse(fs.readFileSync(path.join(__dirname,'..','..','device-agent','tests','fixtures','browser_jsonl_cases.json'),'utf8'));
test('request cases match the Python contract exactly',()=>{
  for(const c of CASES.requests)assert.equal(C.parseRequest(c.obj)!==null,c.valid,c.name);
});
test('a parsed request is a frozen copy with only contract fields',()=>{
  const c=CASES.requests.find(x=>x.name==='browser_snapshot');
  const r=C.parseRequest(c.obj);
  assert.deepEqual(Object.keys(r).sort(),['arguments','request_id','session_id','tool','turn_id']);
  assert.ok(Object.isFrozen(r)&&Object.isFrozen(r.arguments));
  assert.notEqual(r.arguments,c.obj.arguments);
  assert.equal(C.parseRequest(Object.assign(Object.create({inherited:1}),c.obj)),null,'only plain objects are accepted');
});
test('buildResponse never emits free text and always produces a contract-valid response',()=>{
  const id='1'.repeat(32);
  assert.deepEqual(C.buildResponse(id,{ok:true,result:{a:1}}),{type:'browser_response',v:1,request_id:id,ok:true,result:{a:1}});
  assert.deepEqual(C.buildResponse(id,{ok:false,error:'BROWSER_OFF'}),{type:'browser_response',v:1,request_id:id,ok:false,error:'BROWSER_OFF'});
  for(const bad of [{ok:false,error:'page said CANARY'},{ok:false},{ok:true,result:[]},null,{ok:'true',result:{}}]){
    const r=C.buildResponse(id,bad);assert.equal(r.ok,false);assert.equal(r.error,'BROWSER_OPERATION_FAILED');assert.doesNotMatch(JSON.stringify(r),/CANARY/);
  }
  assert.equal(C.buildResponse(id,{ok:true,result:{t:'x'.repeat(1024*1024)}}).error,'BROWSER_RESULT_TOO_LARGE');
  assert.throws(()=>C.buildResponse('x',{ok:true,result:{}}));
  for(const r of [C.buildResponse(id,{ok:true,result:{}}),C.buildResponse(id,{ok:false,error:'policy_denied'})]){
    const match=CASES.responses.find(x=>x.valid&&x.obj.ok===r.ok);assert.deepEqual(Object.keys(r).sort(),Object.keys(match.obj).sort());
  }
});
test('buildResponse refuses non-standard values instead of silently changing them',()=>{
  const id='1'.repeat(32);
  assert.equal(C.buildResponse(id,{ok:true,result:{t:'metin ✓ 😀',n:1.5,i:2**53-1,l:[null,true,{x:[]}]}}).ok,true);
  const deep={};let cur=deep;for(let i=0;i<40;i++){cur.d={};cur=cur.d}
  const sparse=[1];sparse[3]=2;
  for(const bad of [{x:NaN},{x:Infinity},{x:-Infinity},{x:2**53},{x:-(2**53)},{x:'\ud800'},{'\udc00':1},{x:new Date(0)},{x:new Map()},{x:()=>1},{x:undefined},{x:Symbol('s')},{x:10n},{x:Object.create(null)},{x:sparse},deep]){
    const r=C.buildResponse(id,{ok:true,result:bad});
    assert.equal(r.ok,false,String(Object.keys(bad)));assert.equal(r.error,'BROWSER_RESULT_INVALID');
  }
});
test('every contract-valid response in the shared fixture is reproduced exactly by buildResponse',()=>{
  for(const c of CASES.responses.filter(x=>x.valid)){
    const o=c.obj;const built=C.buildResponse(o.request_id,o.ok?{ok:true,result:o.result}:{ok:false,error:o.error});
    assert.deepEqual(built,o,c.name);
  }
});
test('F-D1-08: an array is accepted only if dense with no extra properties',()=>{
  const id='1'.repeat(32);
  const variants=[];
  {const x=[1];x.length=2;x.extra=2;variants.push(x)}          // boşluk + telafi eden ek özellik
  {const x=[1,2];x.extra=3;variants.push(x)}                   // yoğun ama ek özellik
  {const x=[1,2];delete x[0];x.extra=1;variants.push(x)}       // silinmiş indeks + ek özellik
  {const x=new Array(3);variants.push(x)}                      // tamamen boş
  {class A extends Array{};variants.push(A.from([1]))}         // dizi alt sınıfı
  for(const x of variants){const r=C.buildResponse(id,{ok:true,result:{x}});assert.equal(r.ok,false,JSON.stringify(x));assert.equal(r.error,'BROWSER_RESULT_INVALID')}
  assert.equal(C.buildResponse(id,{ok:true,result:{x:[1,[2,3],{a:[]}]}}).ok,true);
});
test('F-D1-09: the response builder requires a string request id and never coerces it',()=>{
  for(const bad of [['a'.repeat(32)],{toString:()=>'a'.repeat(32)},null,undefined,123,'A'.repeat(32)]){
    assert.throws(()=>C.buildResponse(bad,{ok:true,result:{}}),/BROWSER_INVALID_REQUEST/);
  }
  assert.equal(typeof C.buildResponse('a'.repeat(32),{ok:true,result:{}}).request_id,'string');
});
test('JS verdicts match the committed Python parity corpus (cross-language parity)',()=>{
  const corpus=JSON.parse(fs.readFileSync(path.join(__dirname,'..','..','device-agent','tests','fixtures','browser_jsonl_parity.json'),'utf8'));
  const mism=[];
  for(const c of corpus.cases){const o=JSON.parse(c.line);
    const js=c.kind==='req'?C.parseRequest(o)!==null:C.buildResponse(o.request_id,{ok:true,result:o.result}).ok===true;
    if(js!==c.valid)mism.push(c.line.slice(0,160))}
  assert.deepEqual(mism,[]);
  assert.ok(corpus.cases.some(c=>c.valid)&&corpus.cases.some(c=>!c.valid));
});
test('F-D1-10/11: depth and byte-limit edges give the Python verdict on the same JSON values',()=>{
  const id='1'.repeat(32);
  const nest=n=>{let r=0;for(let i=0;i<n;i++)r={x:r};return r};
  for(const e of CASES.edges.depth)assert.equal(C.buildResponse(id,{ok:true,result:nest(e.levels)}).ok,e.valid,'depth '+e.levels);
  for(const e of CASES.edges.size){
    const r=C.buildResponse(id,{ok:true,result:{x:'a'.repeat(e.len),y:e.extra}});
    assert.equal(r.ok,e.valid,`size ${e.len} extra ${JSON.stringify(e.extra)}`);
    if(!e.valid)assert.equal(r.error,'BROWSER_RESULT_TOO_LARGE');
  }
});
