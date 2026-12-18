"use strict";
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const normalize=v=>String(v||"").replace(/-rc[.]?/i,"rc");
async function ensureFixedAgentService({servicePid,managedConnectPids,registerLoginItem,
  serviceRestart,stopExtraConnect,observedAgent,expectedPath="",expectedVersion="",expectedBuild="",
  log=()=>{},timeoutMs=60000,restartTimeoutMs=20000,pollMs=250,wait=sleep}={}){
  if(typeof servicePid!=="function"||typeof managedConnectPids!=="function"||typeof registerLoginItem!=="function")
    throw Error("Missing fixed service repair dependency");
  let priorGoodPid=null;
  const verify=async()=>{
    let pid=null,pids=[];
    try{pid=await servicePid();pids=await managedConnectPids()}catch(e){
      log("fixed-service verification error "+e.message);return {ok:false};
    }
    if(!Number.isSafeInteger(pid)||pid<=0||pids.length!==1||pids[0]!==pid){
      priorGoodPid=null;return {ok:false,pid,pids};
    }
    if(typeof observedAgent==="function"&&expectedPath){
      try{
        const observed=await observedAgent();
        if(!observed||observed.path!==expectedPath||
           (expectedVersion&&normalize(observed.version)!==normalize(expectedVersion))||
           (expectedBuild&&observed.build!==expectedBuild)){
          priorGoodPid=null;
          return {ok:false,pid,pids,code:observed&&observed.path!==expectedPath?"LOGIN_ITEM_BUNDLE_MISMATCH":"AGENT_BINARY_MISMATCH",observed};
        }
      }catch(e){priorGoodPid=null;log("Agent binary observation failed "+String(e.code||e.message));return {ok:false,pid,pids}}
    }
    if(priorGoodPid!==pid){priorGoodPid=pid;return {ok:false,pid,pids,settling:true}}
    return {ok:true,pid,pids};
  };
  let ready=await verify();
  if(ready.settling){await wait(pollMs);ready=await verify()}
  if(ready.ok)return {ok:true,repaired:false,keeper:ready.pid};
  // Never spawn another connect. A known launchd keeper may be the sole
  // survivor; only verified managed non-keeper PIDs may be stopped.
  if(Number.isSafeInteger(ready.pid)&&ready.pid>0&&ready.pids?.length>1&&typeof stopExtraConnect==="function"){
    const extras=ready.pids.filter(pid=>pid!==ready.pid);
    let cleaned=true;
    for(const pid of extras){
      log("fixed LaunchAgent duplicate cleanup pid="+pid+" keeper="+ready.pid);
      if(!await stopExtraConnect(pid)){cleaned=false;break}
    }
    if(cleaned){await wait(pollMs);ready=await verify();if(ready.settling)ready=await verify();
      if(ready.ok)return {ok:true,repaired:true,keeper:ready.pid,duplicatesRemoved:extras.length}}
  }
  log("fixed LaunchAgent unhealthy; registering signed Login Item");
  const registered=await registerLoginItem();
  if(!registered?.ok)return {ok:false,error:"Signed Login Item registration failed",repaired:false};
  const poll=async(duration)=>{
    const deadline=Date.now()+Math.max(0,duration);
    let last={ok:false};
    const attempted=new Set();
    do{
      last=await verify();if(last.ok)return last;
      if(Number.isSafeInteger(last.pid)&&last.pid>0&&last.pids?.length>1&&typeof stopExtraConnect==="function"){
        for(const extra of last.pids.filter(p=>p!==last.pid&&!attempted.has(p))){
          attempted.add(extra);
          log("fixed LaunchAgent late duplicate cleanup pid="+extra+" keeper="+last.pid);
          await stopExtraConnect(extra);
        }
      }
      if(Date.now()>=deadline)break;
      await wait(pollMs);
    }while(true);
    return last;
  };
  let state=await poll(timeoutMs);
  if(state.ok)return {ok:true,repaired:true,keeper:state.pid};
  if(state.code==="LOGIN_ITEM_BUNDLE_MISMATCH"){
    return {ok:false,repaired:false,code:state.code,error:"LOGIN_ITEM_BUNDLE_MISMATCH: expected "+expectedPath+
      " ("+expectedVersion+") but launchd observed "+state.observed?.path+
      " ("+state.observed?.version+"). Check other MCPtoAI installations."};
  }
  // Exactly one controlled kickstart; never start a dynamic connect.
  if(typeof serviceRestart==="function"){
    log("fixed LaunchAgent unhealthy; one launchctl kickstart -k requested");
    const restart=await serviceRestart();
    log("fixed LaunchAgent kickstart ok="+Boolean(restart?.ok)+" timedOut="+Boolean(restart?.timedOut));
    if(restart?.ok||restart?.timedOut){state=await poll(restartTimeoutMs);if(state.ok)return {ok:true,repaired:true,restarted:true,keeper:state.pid}}
  }
  if(typeof observedAgent==="function"&&expectedPath){
    try{
      const observed=await observedAgent();
      if(observed?.path&&observed.path!==expectedPath)
        return {ok:false,repaired:false,code:"LOGIN_ITEM_BUNDLE_MISMATCH",
          error:"LOGIN_ITEM_BUNDLE_MISMATCH: expected "+expectedPath+" ("+expectedVersion+
            ") but launchd observed "+observed.path+" ("+observed.version+")."};
    }catch(e){log("failed Login Item path observation "+String(e.code||e.message))}
  }
  return {ok:false,error:"Fixed LaunchAgent not running as the sole verified managed connect after repair",repaired:false,
    code:state.code||"AGENT_NOT_RUNNING"};
}
module.exports={ensureFixedAgentService};
