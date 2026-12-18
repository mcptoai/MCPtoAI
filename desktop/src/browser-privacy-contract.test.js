'use strict';
// 5A gizlilik sözleşmesi: kapalı metadata şeması, güvenli hata kodu, origin-only projection.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {DATA_CLASSES,TOOLS,ERROR_CODES,safeErrorCode,operationRecord,resultMetrics,reprojectRecord}=require('./browser-privacy-contract');
const {projectSnapshot,urlTextToOrigin}=require('./browser-snapshot-projection');
const CANARY=/CANARY_|secret\.example\/|\?token|#frag|\/account\//;
test('four data classes and the thirteen tools are fixed',()=>{
 assert.deepEqual(Object.keys(DATA_CLASSES),['P0','P1','P2','P3']);
 assert.equal(TOOLS.length,13);assert.ok(Object.isFrozen(TOOLS)&&Object.isFrozen(ERROR_CODES));
});
test('operation record is a closed allowlist: unknown and payload fields never appear',()=>{
 const r=operationRecord('browser_snapshot',{status:'completed',duration_ms:143,output_bytes:8240,node_count:42,truncated:false,
  url:'https://secret.example/account/CANARY_URL_PATH?token=CANARY_URL_QUERY',text:'CANARY_PAGE_TEXT',arguments:{user_url_ref:'ab'},nodes:[1],link_id:'x',tab_id:'y',session_id:'z',preview:'CANARY_PAGE_TEXT'});
 assert.deepEqual(r,{type:'browser_operation',tool:'browser_snapshot',status:'completed',duration_ms:143,output_bytes:8240,node_count:42,truncated:false});
 assert.ok(Object.isFrozen(r));assert.doesNotMatch(JSON.stringify(r),CANARY);
});
test('numeric metadata is validated; invalid values are dropped, not coerced',()=>{
 const r=operationRecord('browser_navigate',{duration_ms:-1,output_bytes:'12',node_count:1.5,truncated:'yes'});
 assert.deepEqual(r,{type:'browser_operation',tool:'browser_navigate',status:'completed'});
 assert.deepEqual(operationRecord('browser_click',{arguments:{text:'CANARY_SECRET'}}),{type:'browser_operation',tool:'browser_click',status:'completed'});
 assert.throws(()=>operationRecord('shell_exec',{}),/BROWSER_PRIVACY_INVALID_TOOL/);
});
test('safe error contract: only exact known codes pass; raw exception text never does',()=>{
 assert.equal(safeErrorCode(Error('BROWSER_TAKEOVER_ACTIVE')),'BROWSER_TAKEOVER_ACTIVE');
 assert.equal(safeErrorCode('policy_denied'),'policy_denied');
 for(const raw of ['page.goto: net::ERR_NAME_NOT_RESOLVED at https://secret.example/account/CANARY_URL_PATH?token=CANARY_URL_QUERY',
  'BROWSER_TAKEOVER_ACTIVE: https://secret.example/','Error: CANARY_EXCEPTION',undefined,null,{message:42}])
  assert.equal(safeErrorCode(raw instanceof Object||typeof raw==='string'?Error(String(raw?.message??raw)):raw),'BROWSER_INTERNAL_ERROR');
 const r=operationRecord('browser_navigate',{error:Error('Navigation to "https://secret.example/account/?token=CANARY_URL_QUERY#frag" failed')});
 assert.deepEqual(r,{type:'browser_operation',tool:'browser_navigate',status:'failed',error_code:'BROWSER_INTERNAL_ERROR'});
 assert.equal(operationRecord('browser_read_text',{error:Error('BROWSER_READ_BLOCKED')}).status,'blocked');
});
test('result metrics read only counts, never content',()=>{
 const m=resultMetrics({untrusted_web_content:true,truncated:true,nodes:[{role:'text',text:'CANARY_PAGE_TEXT'}]});
 assert.deepEqual(Object.keys(m).sort(),['node_count','output_bytes','truncated']);assert.equal(m.node_count,1);
 assert.doesNotMatch(JSON.stringify(m),CANARY);
 assert.equal(resultMetrics({tabs:[{tab_id:'a'},{tab_id:'b'}]}).node_count,2);
});
test('read side is closed too: tampered records are re-projected or dropped',()=>{
 const r=reprojectRecord({type:'browser_operation',tool:'browser_snapshot',status:'completed',url:'https://secret.example/account/CANARY_URL_PATH',text:'CANARY_PAGE_TEXT'});
 assert.deepEqual(r,{type:'browser_operation',tool:'browser_snapshot',status:'completed'});
 assert.deepEqual(reprojectRecord({type:'browser_operation',tool:'browser_navigate',error_code:'net::ERR at https://secret.example/?token=CANARY_URL_QUERY'}),
  {type:'browser_operation',tool:'browser_navigate',status:'failed',error_code:'BROWSER_INTERNAL_ERROR'});
 assert.equal(reprojectRecord({type:'chat',content:'x'}),null);assert.equal(reprojectRecord({type:'browser_operation',tool:'evil'}),null);
});
test('origin-only link projection: no path, query or fragment; URL-looking link text reduced to origin',()=>{
 const dest='https://secret.example/account/CANARY_URL_PATH?token=CANARY_URL_QUERY#frag';
 const s=projectSnapshot([
  {kind:'link',text:'Account settings',destination:dest},
  {kind:'link',text:dest,destination:dest},
  {kind:'link',text:'see https://other.example/reset/CANARY_URL_PATH?x=1 now',destination:dest},
  {kind:'link',text:'raw http://[bad',destination:dest},
 ]);
 for(const n of s.nodes){assert.deepEqual(Object.keys(n).sort(),['origin','role','text']);assert.equal(n.origin,'https://secret.example')}
 assert.equal(s.nodes[0].text,'Account settings');assert.equal(s.nodes[1].text,'https://secret.example');
 assert.equal(s.nodes[2].text,'see https://other.example now');assert.equal(s.nodes[3].text,'raw [link]');
 assert.doesNotMatch(JSON.stringify(s),CANARY);
 assert.equal(urlTextToOrigin('no url here'),'no url here');
});
// Codex 5A bulguları
const {linkText}=require('./browser-snapshot-projection');
test('link text policy: direct, protocol-relative, relative, bare-domain, lone query/fragment/path',()=>{
 const dest='https://secret.example/account/CANARY_URL_PATH?token=CANARY_URL_QUERY#CANARY_URL_FRAGMENT';
 const cases=['https://secret.example/account/CANARY_URL_PATH','//secret.example/account/CANARY_URL_PATH','/account/CANARY_URL_PATH',
  'secret.example/account/CANARY_URL_PATH','account/CANARY_URL_PATH','?token=CANARY_URL_QUERY','#CANARY_URL_FRAGMENT',
  'Open /account/CANARY_URL_PATH?token=CANARY_URL_QUERY','/account/CANARY%5FURL%5FPATH','see //other.example/reset/CANARY_URL_PATH','go other.example/reset/CANARY_URL_PATH'];
 for(const t of cases){
  const s=projectSnapshot([{kind:'link',text:t,destination:dest}]);
  assert.equal(s.nodes.length,1,t);assert.doesNotMatch(JSON.stringify(s),/CANARY_URL|CANARY%5F|\/account|\/reset/,t);assert.ok(s.nodes[0].text.length>0,t);
 }
 assert.equal(linkText('Account settings',dest),'Account settings');assert.equal(linkText('Pay 1/2 now',dest),'Pay 1/2 now');
});
test('explicitly invalid status is not recorded as success',()=>{
 assert.deepEqual(operationRecord('browser_snapshot',{status:'ok'}),{type:'browser_operation',tool:'browser_snapshot',status:'failed',error_code:'BROWSER_INTERNAL_ERROR'});
 assert.deepEqual(operationRecord('browser_snapshot',{status:'CANARY_PAGE_TEXT'}),{type:'browser_operation',tool:'browser_snapshot',status:'failed',error_code:'BROWSER_INTERNAL_ERROR'});
 assert.equal(operationRecord('browser_snapshot',{}).status,'completed');assert.equal(operationRecord('browser_snapshot',{status:'blocked'}).status,'blocked');
});
