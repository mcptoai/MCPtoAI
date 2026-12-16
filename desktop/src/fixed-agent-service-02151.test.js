"use strict";
const {test}=require('node:test'),assert=require('node:assert/strict');
const {ensureFixedAgentService}=require('./fixed-agent-service');
const path='/Applications/MCPtoAI.app/agent/mcptoai-agent';
test('ready PID and expected signed bundle/build: no registration',async()=>{
 let registered=0;
 const r=await ensureFixedAgentService({
  servicePid:async()=>87,managedConnectPids:async()=>[87],
  registerLoginItem:async()=>{registered++;return {ok:true}},
  observedAgent:async()=>({path,version:'0.2.15',build:'commit-15'}),
  expectedPath:path,expectedVersion:'0.2.15',expectedBuild:'commit-15',wait:async()=>{}
 });
 assert.equal(r.ok,true);assert.equal(registered,0);
});
test('wrong build prevents ready state, one bounded kickstart, then failure',async()=>{
 let restart=0,registered=0;
 const r=await ensureFixedAgentService({
  servicePid:async()=>87,managedConnectPids:async()=>[87],
  registerLoginItem:async()=>{registered++;return {ok:true}},
  serviceRestart:async()=>{restart++;return {ok:true}},
  observedAgent:async()=>({path,version:'0.2.15',build:'old-commit'}),
  expectedPath:path,expectedVersion:'0.2.15',expectedBuild:'commit-15',
  timeoutMs:0,restartTimeoutMs:0,wait:async()=>{}
 });
 assert.equal(r.ok,false);assert.equal(restart,1);assert.equal(registered,1);
});
test('duplicate connect never counted healthy; register then one kickstart',async()=>{
 let restart=0;
 const r=await ensureFixedAgentService({
  servicePid:async()=>87,managedConnectPids:async()=>[87,99],
  registerLoginItem:async()=>({ok:true}),
  serviceRestart:async()=>{restart++;return {ok:true}},
  timeoutMs:0,restartTimeoutMs:0,wait:async()=>{}
 });
 assert.equal(r.ok,false);assert.equal(restart,1);
});


test('delayed register race: one registration and no kickstart when PID eventually appears',async()=>{
 let pid=null,registers=0,restarts=0,polls=0;
 const result=await ensureFixedAgentService({
  servicePid:async()=>{polls++;return polls>=5?91:null},
  managedConnectPids:async()=>polls>=5?[91]:[],
  registerLoginItem:async()=>{registers++;return {ok:true}},
  serviceRestart:async()=>{restarts++;return {ok:true}},
  timeoutMs:1000,pollMs:1,wait:async()=>{},
 });
 assert.equal(result.ok,true);assert.equal(registers,1);assert.equal(restarts,0);
});

test('late duplicate discovered after register is removed, not reported healthy',async()=>{
 let pids=[],removed=[],polls=0;
 const result=await ensureFixedAgentService({
  servicePid:async()=>{polls++;return polls>=2?91:null},
  managedConnectPids:async()=>{if(polls>=2&&pids.length===0)pids=[91,92];return pids},
  registerLoginItem:async()=>({ok:true}),
  stopExtraConnect:async(pid)=>{removed.push(pid);pids=pids.filter(x=>x!==pid);return true},
  timeoutMs:1000,pollMs:1,wait:async()=>{}
 });
 assert.equal(result.ok,true);assert.deepEqual(removed,[92]);
});
