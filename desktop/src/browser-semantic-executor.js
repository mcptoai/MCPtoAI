'use strict';
const {validSemanticArguments}=require('./browser-semantic-contract');
const {paymentOrigin}=require('./browser-snapshot-producer');
// Fixed isolated-world code. Inputs are data, not executable source.
// All actions (including focus and scroll) can trigger site event handlers.
function performSemanticAction(tool,args,entry,origin){
 if(location.origin!==origin||window!==window.top)return false;
 if(tool==='browser_scroll'){
  window.scrollBy(0,(args.direction==='down'?1:-1)*Math.min(window.innerHeight,1000)*args.amount);
  return true;
 }
 const scope=globalThis[entry.key];
 // Check pending mutation records synchronously in the SAME isolated-world
 // evaluation as the operation. No await between validation and dispatch.
 if(!scope||scope.document!==document||scope.url!==location.href||
    scope.dirty||!scope.observer||scope.observer.takeRecords().length){
  if(scope)scope.dirty=true;
  return false;
 }
 const el=scope.nodes[entry.index];
 if(!el||el.ownerDocument!==document||!el.isConnected||
    !el.checkVisibility?.({checkOpacity:true,checkVisibilityCSS:true,contentVisibilityAuto:true})||
    el.matches(':disabled')||el.closest('[hidden],[inert],[aria-hidden="true"],[contenteditable]'))return false;
 const tag=el.tagName,type=String(el.getAttribute('type')||'').toLowerCase();
 if(!['BUTTON','INPUT','TEXTAREA','SELECT','A'].includes(tag))return false;
 if(tag==='INPUT'&&!['','text','search'].includes(type))return false;
 if(['INPUT','TEXTAREA','SELECT'].includes(tag)){
  const meta=[el.id,el.name,el.getAttribute('autocomplete'),el.getAttribute('aria-label'),el.getAttribute('placeholder'),
   ...Array.from(el.labels||[],l=>Array.from(l.childNodes,n=>n.nodeType===3?n.nodeValue:'').join(' '))].join(' ');
  if(/password|passcode|otp|code|pin|cvv|cvc|card|payment|captcha|token|secret|auth|security/i.test(meta)||el.maxLength===1)return false;
 }
 scope.dirty=true;
 if(tool==='browser_focus'){el.focus({preventScroll:true});return true}
 if(tool==='browser_click'){
  // A normal click may submit a form or cause a remote mutation.
  // Caller must have consumed a trusted native approval for this exact action.
  el.click();return true;
 }
 if(tool==='browser_type'||tool==='browser_clear'){
  if(!['INPUT','TEXTAREA'].includes(tag)||el.readOnly)return false;
  const proto=tag==='INPUT'?HTMLInputElement.prototype:HTMLTextAreaElement.prototype;
  const value=tool==='browser_clear'?'':args.text;
  if(el.maxLength>=0&&value.length>el.maxLength)return false;
  Object.getOwnPropertyDescriptor(proto,'value').set.call(el,value);
  el.dispatchEvent(new Event('input',{bubbles:true}));
  el.dispatchEvent(new Event('change',{bubbles:true}));
  return true;
 }
 if(tool==='browser_select'){
  const option=scope.nodes[entry.optionIndex];
  if(tag!=='SELECT'||el.multiple||!option||option.tagName!=='OPTION'||!option.isConnected||
     option.closest('select')!==el||option.matches(':disabled')||option.hidden||
     option.closest('[hidden],[inert],[aria-hidden="true"]'))return false;
  const index=Array.prototype.indexOf.call(el.options,option);
  if(index<0)return false;
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'selectedIndex').set.call(el,index);
  el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));
  return true;
 }
 return false;
}
async function executeSemantic(bridge,page,tool,args,entry,guard,consumeApproval){
 if(!validSemanticArguments(tool,args))throw Error('BROWSER_INVALID_ARGS');
 if(typeof guard!=='function'||typeof consumeApproval!=='function')throw Error('BROWSER_ACTION_APPROVAL_REQUIRED');
 guard();
 if(page!==bridge.page||!bridge.mayReadPage(page))throw Error('BROWSER_READ_BLOCKED');
 const origin=new URL(page.url()).origin;
 if(!origin.startsWith('https://')||paymentOrigin(origin))throw Error('BROWSER_READ_BLOCKED');
 if(tool!=='browser_scroll'&&(!entry||!/^mcptoai_[a-f0-9]{48}$/.test(entry.key)||!Number.isSafeInteger(entry.index)))throw Error('BROWSER_ELEMENT_INVALID');
 if(tool==='browser_select'&&(!Number.isSafeInteger(entry.optionIndex)||entry.optionIndex<0||entry.optionIndex>=100||entry.optionIndex===entry.index))throw Error('BROWSER_ELEMENT_INVALID');
 let cdp;
 try{
  cdp=await bridge.context.newCDPSession(page);guard();
  const {frameTree}=await cdp.send('Page.getFrameTree');guard();
  const frame=frameTree?.frame;
  if(!frame||frame.url!==page.url()||frame.securityOrigin!==origin||
     (entry&&entry.frameId!==frame.id))throw Error('BROWSER_ELEMENT_INVALID');
  const world=await cdp.send('Page.createIsolatedWorld',{frameId:frame.id,worldName:'mcptoai-safe-read',grantUniveralAccess:false});guard();
  if(!Number.isSafeInteger(world?.executionContextId))throw Error('BROWSER_ELEMENT_INVALID');
  const expression='('+performSemanticAction.toString()+')('+JSON.stringify(tool)+','+JSON.stringify(args)+','+JSON.stringify(entry||null)+','+JSON.stringify(origin)+')';
  // Last main-process gate: no asynchronous gap before sending the operation.
  guard();
  if(consumeApproval(tool,args,entry)!==true)throw Error('BROWSER_ACTION_APPROVAL_REQUIRED');
  guard();
  const result=await cdp.send('Runtime.evaluate',{contextId:world.executionContextId,expression,returnByValue:true,silent:true,awaitPromise:false,userGesture:false});
  guard();
  if(result?.exceptionDetails||result?.result?.value!==true)throw Error('BROWSER_ELEMENT_INVALID');
  return {ok:true};
 }finally{if(cdp)try{await cdp.detach()}catch{}}
}
module.exports={executeSemantic,performSemanticAction};
