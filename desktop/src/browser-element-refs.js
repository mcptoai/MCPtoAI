'use strict';
const crypto=require('node:crypto');
// Main-process-only capability store. No selectors, DOM values or coordinates
// are accepted from a model. Object identity binds each reference to a document.
class BrowserElementRefs {
 #entries=new Map();
 #scope=null;
 clear(){this.#entries.clear();this.#scope=null}
 replace(bridge,page,entries){
  this.clear();
  const document=bridge.documentToken(page);
  if(!document||page!==bridge.page||!bridge.mayReadPage(page))throw Error('BROWSER_READ_BLOCKED');
  this.#scope=Object.freeze({page,document,session:bridge.sessionId,revision:bridge.revision,generation:bridge.generation});
  if(!Array.isArray(entries)||entries.length>200){this.clear();throw Error('BROWSER_SNAPSHOT_INVALID')}
  return entries.map(entry=>{
   const id=crypto.randomBytes(24).toString('hex');
   this.#entries.set(id,Object.freeze({...entry}));
   return id;
  });
 }
 resolve(bridge,page,id){
  const s=this.#scope;
  if(!s||s.page!==page||page!==bridge.page||s.document!==bridge.documentToken(page)||
     s.session!==bridge.sessionId||s.revision!==bridge.revision||s.generation!==bridge.generation||
     !bridge.mayReadPage(page)){this.clear();throw Error('BROWSER_ELEMENT_INVALID')}
  if(typeof id!=='string'||!this.#entries.has(id))throw Error('BROWSER_ELEMENT_INVALID');
  return this.#entries.get(id);
 }
}
module.exports={BrowserElementRefs};
