'use strict';
// Private Local Chat child protocol only. All page access remains in invokeInternal.
const {parseRequest,buildResponse}=require('./browser-jsonl-contract');
const {SEMANTIC_TOOLS}=require('./browser-semantic-contract');
const {NativeBrowserApproval}=require('./browser-native-approval');
const KINDS=new Set(['browser_request','browser_approval_required','browser_authorized','browser_request_finished']);
const ERRORS=new Set(['BROWSER_ELEMENT_INVALID','BROWSER_ACTION_APPROVAL_REQUIRED','BROWSER_OFF','BROWSER_LIVENESS','BROWSER_TAKEOVER_ACTIVE','BROWSER_STALE_REVISION','BROWSER_SESSION_INVALID','BROWSER_INVALID_ARGS','BROWSER_READ_BLOCKED','BROWSER_READ_BUDGET_EXCEEDED','BROWSER_LINK_INVALID','BROWSER_TAB_INVALID','BROWSER_TAB_NOT_SELECTED','BROWSER_PROXY_NOT_ENFORCED','BROWSER_WEBRTC_NOT_CONTAINED','BROWSER_NAVIGATION_UNVERIFIED','BROWSER_ALREADY_STARTED','BROWSER_DESKTOP_CLOSED','BROWSER_TICKET_INVALID','browser_action_pending','browser_navigation_denied','policy_denied','permission_generation_changed','BROWSER_CONTEXT_INVALIDATED','BROWSER_REQUEST_TIMEOUT']);
const errorCode=e=>ERRORS.has(e)?e:'BROWSER_OPERATION_FAILED';
class LocalBrowserAdapter {
 constructor({bridge,permission,policy,barrier,current,confirm,send,resolveUserUrl,modelPermission,timeoutMs=180000}){
  Object.assign(this,{bridge,permission,policy,barrier,current,confirm,send,resolveUserUrl,modelPermission,timeoutMs});
  this.active=new Map();this.seen=new WeakMap();this.epoch=0;this.promptPending=false;
 }
 invalidate(){this.epoch++;for(const item of this.active.values())this.cancel(item)}
 cancel(item){item.grant?.clear();item.cancelled=true;item.resolveAuthorization?.(false);item.resolveCancelled?.({ok:false})}
 retire(child){for(const item of this.active.values())if(item.child===child)this.cancel(item)}
 cancelTurn(child,sid,turn){for(const item of this.active.values())if(item.child===child&&item.request.session_id===sid&&item.request.turn_id===turn)this.cancel(item)}
 live(item){return !item.cancelled&&item.epoch===this.epoch&&this.current(item.child,item.request)}
 write(child,msg){try{this.send(child,msg)}catch{/* no raw exception or response logging */}}
 fail(child,id,code){if(typeof id==='string'&&/^[a-f0-9]{32}$/.test(id))this.write(child,buildResponse(id,{ok:false,error:code}))}
 handle(msg,child){
  if(!msg||!KINDS.has(msg.kind))return false;
  if(msg.kind==='browser_request'){
   const req=parseRequest(msg);
   if(!req||!this.current(child,req)){this.fail(child,msg.request_id,'BROWSER_INVALID_REQUEST');return true}
   let seen=this.seen.get(child);if(!seen){seen=new Set();this.seen.set(child,seen)}
   if(seen.has(req.request_id)||this.active.has(req.request_id)||seen.size>=4096||this.active.size>=16){this.fail(child,req.request_id,'BROWSER_INVALID_REQUEST');return true}
   seen.add(req.request_id);
   const item={child,request:req,epoch:this.epoch,cancelled:false,phase:'starting',normal:this.permission(),model:this.modelPermission?.(),grant:new NativeBrowserApproval()};this.active.set(req.request_id,item);
   void this.run(item);return true;
  }
  const item=this.active.get(msg.request_id);
  if(!item||item.child!==child||msg.v!==1)return true;
  const keys=Object.keys(msg).sort().join(',');
  if(msg.kind==='browser_request_finished'&&keys==='kind,request_id,v'){this.cancel(item);return true}
  if(!this.live(item))return true;
  if(msg.kind==='browser_approval_required'&&keys==='kind,request_id,v'&&item.phase==='authorizing'){
   item.phase='prompting';void this.prompt(item);return true;
  }
  if(msg.kind==='browser_authorized'&&keys==='allowed,kind,request_id,v'&&typeof msg.allowed==='boolean'&&(item.phase==='authorizing'||item.phase==='decided')){
   // A CONFIRM rule must have an affirmative native decision, not just an Agent boolean.
   const allowed=msg.allowed&&item.valid?.()===true&&((item.phase==='authorizing'&&item.initialRule==='auto')||(item.phase==='decided'&&item.nativeApproved===true));
   item.phase='authorized';item.resolveAuthorization?.(allowed);
  }
  return true;
 }
 async prompt(item){
  let yes=false;
  if(!this.promptPending){
   this.promptPending=true;
   try{yes=item.valid?.()===true&&(SEMANTIC_TOOLS.has(item.request.tool)||await this.confirm(item.request)===true)}catch{}
   finally{this.promptPending=false}
  }
  if(!this.live(item)||item.phase!=='prompting')return;
  yes=yes&&item.valid?.()===true;
  item.nativeApproved=yes;item.phase='decided';
  this.write(item.child,{type:'browser_approval_decision',v:1,request_id:item.request.request_id,approved:yes});
 }
 async run(item){
  const {child,request:r}=item;let timer;
  try{
   timer=setTimeout(()=>this.cancel(item),this.timeoutMs);timer.unref?.();
   const cancelled=new Promise(resolve=>{item.resolveCancelled=resolve});
   if(!(await Promise.race([this.barrier(),cancelled])).ok||!this.live(item))throw Error('BROWSER_CONTEXT_INVALIDATED');
   const model=item.model,normal=item.normal;
   if(normal?.enabled!==true||(this.modelPermission&&model?.enabled!==true))throw Error('BROWSER_OFF');
   const initial=this.policy(r.tool);item.initialRule=initial.rule;
   // One fresh permission/policy read per synchronous decision. Never cache
   // across awaits: revocation, generation changes and cancellation still veto.
   const check=()=>{const p=this.policy(r.tool);const m=this.modelPermission?.(),n=this.permission();const ok=this.live(item)&&n?.enabled===true&&n.generation===normal.generation&&(!this.modelPermission||(m?.enabled===true&&m.generation===model.generation))&&p.generation===initial.generation&&p.rule===initial.rule&&p.rule!=='deny';return {permission:n,rule:ok?p.rule:'deny',generation:ok?p.generation:null}};
   const valid=()=>check().rule!=='deny';
   item.valid=valid;
   const authority={check,resolveUserUrl:this.resolveUserUrl ? ref=>valid()?this.resolveUserUrl(r.turn_id,ref):null : undefined,permission:()=>this.permission(),rule:()=>check().rule,generation:()=>check().generation,
    authorize:async(tool,args,state,target)=>{
     if(!valid()||this.policy(r.tool).rule==='deny')return false;
     item.phase='authorizing';
     const answer=new Promise(resolve=>{item.resolveAuthorization=resolve});
     this.write(child,{type:'browser_authorize',v:1,request_id:r.request_id});
     if((await answer)!==true||!valid())return false;
     if(!SEMANTIC_TOOLS.has(r.tool))return true;
     // Independent native approval even when the Agent policy is AUTO.
     if(this.promptPending||!state||!valid())return false;
     const binding=Object.freeze({tool,args:Object.freeze({...args}),state:Object.freeze({...state}),target:target?Object.freeze({...target}):null,request_id:r.request_id,turn_id:r.turn_id,chat:r.session_id,normal:normal.generation,model:model?.generation??null,policy:initial.generation});
     this.promptPending=true;
     let yes=false;
     const promptStarted=performance.now();
     let promptTimer;
     const prompt=Promise.resolve().then(()=>valid()?this.confirm(r,{semantic:true,state:binding.state,target:binding.target}):false).catch(()=>false).finally(()=>{this.promptPending=false});
     try{yes=await Promise.race([prompt,cancelled.then(()=>false),new Promise(resolve=>{promptTimer=setTimeout(()=>resolve(false),30000);promptTimer.unref?.()})])===true}catch{}finally{clearTimeout(promptTimer)}
     if(!yes||performance.now()-promptStarted>=30000||!valid()||JSON.stringify(this.bridge.operationState?.())!==JSON.stringify(binding.state))return false;
     item.binding=binding;
     return item.grant.issue(binding);
    },
    consumeSemanticApproval:(tool,args,target,ticket)=>{
     if(!valid()||!item.binding||!ticket)return false;
     return item.grant.consume({...item.binding,tool,args,target:target??null,state:ticket.state});
    }};
   // Existing bridge gates perform semantic validation and the final operation ticket checks.
   const result=await this.bridge.invokeInternal(r.tool,r.arguments,authority);
   if(result?.state==='takeover_active'&&item.phase!=='authorized')throw Error('BROWSER_TAKEOVER_ACTIVE');
   if(!this.live(item))throw Error('BROWSER_CONTEXT_INVALIDATED');
   if(!valid()||this.policy(r.tool).rule==='deny')throw Error('permission_generation_changed');
   this.write(child,buildResponse(r.request_id,result?.ok===false?{ok:false,error:errorCode(result.error)}:{ok:true,result}));
  }catch(e){this.fail(child,r.request_id,errorCode(e?.message))}
  finally{item.grant.clear();clearTimeout(timer);if(this.active.get(r.request_id)===item)this.active.delete(r.request_id)}
 }
}
module.exports={LocalBrowserAdapter};
