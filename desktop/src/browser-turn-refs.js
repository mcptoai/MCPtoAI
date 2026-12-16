'use strict';
// Only current user text supplies new destinations. Never scan history or model output.
const {parsedHttps}=require('./browser-navigation-policy');
const crypto=require('node:crypto');
function userDestinations(text){
 const result=new Map();if(typeof text!=='string'||Buffer.byteLength(text)>256*1024)return result;
 for(const match of text.matchAll(/(?:^|\s)(https:\/\/[^\s<>"'`]+)/gu)){
  if(result.size>=8)break;
  try{const url=parsedHttps(match[1]);if(new URL(url.href).search||new URL(url.href).hash)continue;result.set(crypto.randomBytes(16).toString('hex'),url.href)}catch{}
 }
 return result;
}
class TurnReferences{
 #turns=new Map();
 begin(turn,text){if(this.#turns.has(turn)||this.#turns.size>=32)throw Error('BROWSER_REFERENCE_LIMIT');const refs=userDestinations(text);this.#turns.set(turn,refs);return [...refs].map(([ref,url])=>({ref,origin:new URL(url).origin}))}
 resolve(turn,ref){return this.#turns.get(turn)?.get(ref)??null}
 end(turn){this.#turns.delete(turn)}
 clear(){this.#turns.clear()}
}
module.exports={TurnReferences,userDestinations};
