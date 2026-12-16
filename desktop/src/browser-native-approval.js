'use strict';
const crypto=require('node:crypto');
const {SEMANTIC_TOOLS,validSemanticArguments}=require('./browser-semantic-contract');
const canonical=v=>v===null||typeof v!=='object'?JSON.stringify(v):Array.isArray(v)?'['+v.map(canonical).join(',')+']':'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}';
const digest=v=>crypto.createHash('sha256').update(canonical(v)).digest('hex');
// Private, in-memory, single-use grant. Never serialized or exposed to the Agent.
class NativeBrowserApproval {
 #grant=null;
 constructor({now=()=>performance.now(),ttl=30000}={}){this.now=now;this.ttl=ttl}
 issue(binding){
  this.clear();
  if(!SEMANTIC_TOOLS.has(binding.tool)||!validSemanticArguments(binding.tool,binding.args))return false;
  this.#grant={nonce:crypto.randomBytes(32),digest:digest(binding),expires:this.now()+this.ttl};
  return true;
 }
 consume(binding){
  const g=this.#grant;this.clear();
  return !!g&&this.now()<g.expires&&g.digest===digest(binding);
 }
 clear(){if(this.#grant)this.#grant.nonce.fill(0);this.#grant=null}
}
module.exports={NativeBrowserApproval};
