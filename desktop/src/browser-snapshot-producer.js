'use strict';
const crypto=require('node:crypto');
const {extractBrowserDocument}=require('./browser-dom-extractor');
const {projectSnapshot,readProjectedText}=require('./browser-snapshot-projection');
const {readTicket,verifyReadTicket}=require('./browser-read-boundary');
const PAYMENT=['stripe.com','paypal.com','paypalobjects.com','adyen.com','braintreepayments.com','braintreegateway.com'];
function originOf(url){try{const u=new URL(url);return ['http:','https:'].includes(u.protocol)?u.origin:'unknown'}catch{return 'unknown'}}
function paymentOrigin(origin){try{const h=new URL(origin).hostname;return PAYMENT.some(p=>h===p||h.endsWith('.'+p))}catch{return false}}
function frameDescriptor(origin){return {kind:'iframe',origin,label:'Embedded frame',payment_frame:paymentOrigin(origin)}}
function sameFrameList(page,before){const now=page.frames();return now.length===before.length&&before.every(([f,url])=>now.includes(f)&&!f.isDetached()&&f.url()===url)}
// Fixed internal CDP only. Match direct children by committed URL uniquely;
// duplicate/ambiguous URLs, OOPIF target mismatches, and opaque frames stay opaque.
async function produceSnapshot(bridge,page,guard=()=>{},semantic=false){
 guard();
 const ticket=readTicket(bridge,page);
 let cdp,changed=false;
 const invalidate=()=>{changed=true};
 for(const event of ['framenavigated','frameattached','framedetached','close'])page.on(event,invalidate);
 try{
  const top=page.mainFrame(),topOrigin=originOf(top.url());
  if(topOrigin==='unknown')throw Error('blocked');
  const before=page.frames().map(f=>[f,f.url()]);
  if(before.length>32)throw Error('blocked');
  const records=[];
  const semanticKey=semantic?"mcptoai_"+crypto.randomBytes(24).toString("hex"):null;
  let semanticFrame=null;
  guard();cdp=await bridge.context.newCDPSession(page);
  guard();
  const {frameTree}=await cdp.send('Page.getFrameTree');
  const check=()=>{guard();if(changed||!verifyReadTicket(bridge,ticket)||!sameFrameList(page,before))throw Error('blocked')};
  check();
  async function visit(frame,tree,ancestorsSafe){
   check();
   const origin=originOf(frame.url());
   if(frame!==top)records.push(frameDescriptor(origin));
   if(!ancestorsSafe||origin!==topOrigin||paymentOrigin(origin)||!tree||tree.frame.url!==frame.url()||tree.frame.securityOrigin!==topOrigin)return;
   check();const world=await cdp.send('Page.createIsolatedWorld',{frameId:tree.frame.id,worldName:'mcptoai-safe-read',grantUniveralAccess:false});
   check();
   if(!Number.isSafeInteger(world?.executionContextId))throw Error('blocked');
   // Verify actual isolated document origin before executing the fixed extractor.
   if(semanticKey&&frame===top)semanticFrame=tree.frame.id;
   const expression='(()=>{if(location.origin!=='+JSON.stringify(topOrigin)+')throw Error("blocked");return ('+extractBrowserDocument.toString()+')('+JSON.stringify(frame===top?semanticKey:null)+')})()';
   check();const reply=await cdp.send('Runtime.evaluate',{contextId:world.executionContextId,expression,returnByValue:true,silent:true,awaitPromise:false,userGesture:false});
   check();
   if(reply?.exceptionDetails||!Array.isArray(reply?.result?.value))throw Error('blocked');
   records.push(...reply.result.value);
   if(records.length>200)throw Error('blocked');
   for(const child of frame.childFrames()){
    const candidates=(tree.childFrames||[]).filter(t=>t.frame.url===child.url());
    const siblings=frame.childFrames().filter(f=>f.url()===child.url());
    await visit(child,candidates.length===1&&siblings.length===1?candidates[0]:null,true);
   }
  }
  if(!frameTree||frameTree.frame.url!==top.url()||frameTree.frame.securityOrigin!==topOrigin)throw Error('blocked');
  await visit(top,frameTree,true);
  // Descendants of an opaque frame are not traversed or exposed.
  check();
  const snapshot=projectSnapshot(records);
  await cdp.detach();cdp=null;check();
  if(semanticKey&&semanticFrame)Object.defineProperty(snapshot,"semanticScope",{value:Object.freeze({key:semanticKey,frameId:semanticFrame})});
  return snapshot;
 }catch{guard();throw Error('BROWSER_SNAPSHOT_BLOCKED')}
 finally{if(cdp)try{await cdp.detach()}catch{};for(const event of ['framenavigated','frameattached','framedetached','close'])page.off(event,invalidate)}
}
async function produceReadText(bridge,page){return readProjectedText(await produceSnapshot(bridge,page))}
module.exports={produceSnapshot,produceReadText,paymentOrigin};
