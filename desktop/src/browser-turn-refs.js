'use strict';
// Only the current user text supplies destinations. Never scan history or model output.
const {parsedHttps}=require('./browser-navigation-policy');
const crypto=require('node:crypto');
// Conservative suffix list for bare names. File extensions such as .py, .js,
// .md, .json and .txt are excluded, even where a suffix is also a country TLD.
// Explicit HTTPS URLs still use the existing URL policy.
// IANA snapshot is bundled so recognition never performs a network lookup.
const BARE_TLDS=new Set(require('./browser-iana-tlds.json').tlds);
const FILE_SUFFIXES=new Set(['py','js','md','json','txt','ts','tsx','jsx','sh','pl','rs','rb','yaml','yml','toml','xml','zip']);
function bareDomain(token){
 const host=token.split(/[/?#]/,1)[0].toLowerCase();
 if(host.length>253||!host.includes('.')||!host.split('.').every(x=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(x)))return false;
 const suffix=host.split('.').at(-1);
 return BARE_TLDS.has(suffix)&&!FILE_SUFFIXES.has(suffix);
}
function scanUserDestinations(text){
 const urls=new Map();let notice=null;
 if(typeof text!=='string'||Buffer.byteLength(text)>256*1024)return {urls,notice};
 // Match whole tokens so email addresses, http URLs and filenames cannot yield
 // a substring reference. Apostrophes also delimit Turkish suffixes.
 for(const match of text.matchAll(/(?:^|[\s([{<>"'\x60])([^\s<>"'\x60\u2019]+)/gu)){
  if(urls.size>=8)break;
  const token=match[1].replace(/^[([{]+/u,'').replace(/[.,!;:)\]}]+$/u,'');
  const explicit=token.startsWith('https://');
  if(!explicit&&!bareDomain(token))continue;
  if(/[?#]/u.test(token)){notice='url_query_or_fragment';continue}
  try{
   const url=parsedHttps(explicit?token:'https://'+token);
   urls.set(crypto.randomBytes(16).toString('hex'),url.href);
  }catch{/* Invalid or restricted URL. */}
 }
 return {urls,notice};
}
function userDestinations(text){return scanUserDestinations(text).urls}
class TurnReferences{
 #turns=new Map();
 begin(turn,text){
  if(this.#turns.has(turn)||this.#turns.size>=32)throw Error('BROWSER_REFERENCE_LIMIT');
  const entry=scanUserDestinations(text);this.#turns.set(turn,entry);
  return [...entry.urls].map(([ref,url])=>({ref,origin:new URL(url).origin}));
 }
 resolve(turn,ref){return this.#turns.get(turn)?.urls.get(ref)??null}
 notice(turn){return this.#turns.get(turn)?.notice??null}
 end(turn){this.#turns.delete(turn)}
 clear(){this.#turns.clear()}
}
module.exports={TurnReferences,userDestinations};
