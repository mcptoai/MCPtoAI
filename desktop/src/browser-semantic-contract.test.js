'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {validSemanticArguments}=require('./browser-semantic-contract');
const cases=require('../../device-agent/tests/fixtures/browser_semantic_cases.json');
for(const [i,c] of cases.entries())test('semantic parity '+i+' '+c.tool,()=>assert.equal(validSemanticArguments(c.tool,c.args),c.valid));
test('semantic JSONL request envelopes and privacy projections',()=>{
 const {parseRequest}=require('./browser-jsonl-contract');
 const {operationRecord}=require('./browser-privacy-contract');
 for(const c of cases){
  const req={kind:'browser_request',v:1,request_id:'a'.repeat(32),session_id:'local',turn_id:'b'.repeat(32),tool:c.tool,arguments:c.args};
  assert.equal(!!parseRequest(req),c.valid);
  if(c.valid)assert.deepEqual(operationRecord(c.tool,{arguments:c.args}),{type:'browser_operation',tool:c.tool,status:'completed'});
 }
});
