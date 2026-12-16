'use strict';const {test}=require('node:test');const assert=require('node:assert/strict');const {ensureFixedAgentService}=require('./fixed-agent-service');
test('correct fixed label and only managed PID: no repair even with matching marker',async()=>{let repairs=0;const r=await ensureFixedAgentService({servicePid:async()=>123,managedConnectPids:async()=>[123],registerLoginItem:async()=>{repairs++;return {ok:true}}});assert.equal(r.ok,true);assert.equal(r.repaired,false);assert.equal(repairs,0)});
test('missing fixed launchd PID with matching marker: re-register and verify',async()=>{let repairs=0,pid=null;const r=await ensureFixedAgentService({servicePid:async()=>pid,managedConnectPids:async()=>pid?[321]:[],registerLoginItem:async()=>{repairs++;pid=321;return {ok:true}}});assert.equal(r.ok,true);assert.equal(r.repaired,true);assert.equal(r.keeper,321);assert.equal(repairs,1)});
test('dynamic application label only cannot satisfy fixed service',async()=>{const r=await ensureFixedAgentService({servicePid:async()=>null,managedConnectPids:async()=>[321],registerLoginItem:async()=>({ok:true}),timeoutMs:0});assert.equal(r.ok,false);assert.match(r.error,/Fixed LaunchAgent/)});
test('two connect processes cannot be marked repaired',async()=>{const r=await ensureFixedAgentService({servicePid:async()=>321,managedConnectPids:async()=>[321,400],registerLoginItem:async()=>({ok:true}),timeoutMs:0});assert.equal(r.ok,false)});
test('registration failure returns explicit failure',async()=>{const r=await ensureFixedAgentService({servicePid:async()=>null,managedConnectPids:async()=>[],registerLoginItem:async()=>({ok:false}),timeoutMs:0});assert.equal(r.ok,false);assert.match(r.error,/registration failed/)});

test('wrong app Login Item reports observed and expected paths without false repair',async()=>{
  const old='/Applications/MCPtoAI.app/Contents/Library/LoginItems/MCPtoAI Device Agent.app/Contents/Resources/agent/mcptoai-agent';
  const own='/Users/qa/Applications/MCPtoAI.app/Contents/Library/LoginItems/MCPtoAI Device Agent.app/Contents/Resources/agent/mcptoai-agent';
  const r=await ensureFixedAgentService({servicePid:async()=>45,managedConnectPids:async()=>[],registerLoginItem:async()=>({ok:true}),observedAgent:async()=>({path:old,version:'0.2.14'}),expectedPath:own,expectedVersion:'0.2.15-rc.4',timeoutMs:0});
  assert.equal(r.ok,false);assert.equal(r.repaired,false);
  assert.equal(r.code,'LOGIN_ITEM_BUNDLE_MISMATCH');
  assert.match(r.error,/0\.2\.14/);assert.match(r.error,/0\.2\.15-rc\.4/);
});
