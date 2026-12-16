'use strict';
const crypto=require('node:crypto');
const {BrowserElementRefs}=require('./browser-element-refs');
const {readProjectedText,privateLinkDestination,privateElementIndex}=require('./browser-snapshot-projection');
// Başarısız okuma da çağrı bütçesini tüketir. Bayt hesabı UTF-8 JSON üzerinden.
// Bütçe doğrulanmış BELGEYE bağlıdır (Grup 4, 2 Ara 2026 sahip kararı): her başarılı
// browser_navigate yeni bir belge kimliği açar. Sekme değişimi ve diğer revision
// değişiklikleri yalnızca link referanslarını iptal eder, bütçeyi sıfırlamaz.
const READ_LIMIT=8, BYTE_LIMIT=256*1024, CALL_BYTE_LIMIT=64*1024;
const ERROR='BROWSER_READ_BUDGET_EXCEEDED';
const size=value=>Buffer.byteLength(JSON.stringify(value),'utf8');
class BrowserReadSession{
 #links=new Map();
 #elements=new BrowserElementRefs();
 #snapshot=null;
 #scope=null;
 #budgetScope=null;
 #budgets=new WeakMap();
 sync(bridge){
  // Oturum veya izin kuşağı değişirse tüm belge bütçeleri silinir.
  const budgetScope=JSON.stringify([bridge.sessionId,bridge.generation]);
  if(budgetScope!==this.#budgetScope){this.#budgets=new WeakMap();this.#budgetScope=budgetScope;this.invalidateLinks()}
  // Revision değişimi (sekme seçimi dahil) yalnızca referansları iptal eder.
  const scope=JSON.stringify([bridge.sessionId,bridge.generation,bridge.revision]);
  if(scope!==this.#scope){this.invalidateLinks();this.#scope=scope}
  if(this.#snapshot&&this.#snapshot!==bridge.page)this.invalidateLinks()
 }
 #budget(bridge,page){
  // Belge kimliği yoksa sayfa doğrulanmamıştır: fail-closed.
  const doc=typeof bridge.documentToken==='function'?bridge.documentToken(page):null;
  if(!doc||typeof doc!=='object')throw Error('BROWSER_READ_BLOCKED');
  let b=this.#budgets.get(doc);
  if(!b){b={count:0,bytes:0,exhausted:false};this.#budgets.set(doc,b)}
  return b;
 }
 consume(bridge){
  this.sync(bridge);
  const b=this.#budget(bridge,bridge.page);
  if(b.count>=READ_LIMIT||b.bytes>=BYTE_LIMIT||b.exhausted)throw Error(ERROR);
  b.count++;
 }
 publish(bridge,page,snapshot,asText=false){
  this.sync(bridge);
  const b=this.#budget(bridge,page);
  const remaining=BYTE_LIMIT-b.bytes,limit=Math.min(CALL_BYTE_LIMIT,remaining);
  const envelope={untrusted_web_content:true,instruction_authority:'none',truncated:!!snapshot.truncated};
  const output=asText?{...envelope,text:'',links:[]}:{...envelope,nodes:[]};
  const fresh=new Map();
  const elementIds=new Map();
  if(!asText){
   this.#elements.clear();
   if(snapshot.semanticScope){
    const nodes=snapshot.nodes.filter(n=>privateElementIndex(n)!==undefined);
    const ids=this.#elements.replace(bridge,page,nodes.map(n=>({...snapshot.semanticScope,...privateElementIndex(n),label:n.label,elementType:n.element_type??"option"})));
    nodes.forEach((n,i)=>elementIds.set(n,ids[i]));
   }
  }
  if(size({...output,truncated:true})>limit){b.exhausted=true;throw Error(ERROR)}
  for(const node of snapshot.nodes){
   if(['element','option'].includes(node.role)&&(asText||!elementIds.has(node)))continue;
   if(node.role==='option'&&!snapshot.nodes.some(n=>n.role==='element'&&privateElementIndex(n)?.index===privateElementIndex(node).parent))continue;
   const publicNode={...node},destination=privateLinkDestination(node);
   if(elementIds.has(node)){
    if(node.role==='option'){
     const parent=snapshot.nodes.find(n=>n.role==='element'&&privateElementIndex(n)?.index===privateElementIndex(node).parent);
     publicNode.option_id=elementIds.get(node);publicNode.element_id=elementIds.get(parent);
    }else publicNode.element_id=elementIds.get(node);
   }
   if(destination){
    let id;
    if(asText&&this.#snapshot===page){
     for(const [key,url] of this.#links)if(url===destination){id=key;break}
    }else if(!asText)id=crypto.randomBytes(24).toString('hex');
    if(id)publicNode.link_id=id;
   }
   const previous=asText?output.text:null;
   let addedLink=false;
   if(asText){
    const text=readProjectedText({nodes:[publicNode]});
    if(text)output.text+=(output.text?'\n':'')+text;
    if(publicNode.link_id){output.links.push(publicNode);addedLink=true}
   }else output.nodes.push(publicNode);
   if(size({...output,truncated:true})>limit){
    if(asText){output.text=previous;if(addedLink)output.links.pop()}else output.nodes.pop();
    output.truncated=true;
    if(!asText&&elementIds.size){this.#elements.clear();for(const n of output.nodes)delete n.element_id;output.nodes=output.nodes.filter(n=>!["element","option"].includes(n.role))}
    if(remaining<=CALL_BYTE_LIMIT)b.exhausted=true;
    break;
   }
   if(!asText&&publicNode.link_id)fresh.set(publicNode.link_id,destination);
  }
  b.bytes+=size(output);
  if(!asText){this.#links=fresh;this.#snapshot=page}
  return output;
 }
 resolve(bridge,page,id){
  this.sync(bridge);
  if(page!==bridge.page||this.#snapshot!==page||!this.#links.has(id)||!bridge.mayReadPage(page))throw Error('BROWSER_LINK_INVALID');
  return this.#links.get(id);
 }
 resolveElement(bridge,page,id){return this.#elements.resolve(bridge,page,id)}
 invalidateLinks(){this.#elements.clear();this.#links.clear();this.#snapshot=null}
 clear(){this.#elements.clear();this.#scope=null;this.#budgetScope=null;this.#budgets=new WeakMap();this.#links.clear();this.#snapshot=null}
}
module.exports={BrowserReadSession,READ_LIMIT,BYTE_LIMIT,CALL_BYTE_LIMIT};
