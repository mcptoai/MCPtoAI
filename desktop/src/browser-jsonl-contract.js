'use strict';
// S1-B gizlilik 5F-D1: Agent ↔ Desktop özel tarayıcı JSONL sözleşmesi (Desktop tarafı, yalnızca şema).
// Python eşi: device-agent/mcptoai_agent/browser_jsonl.py. İki taraf aynı vaka dosyasıyla sınanır.
// Bu katman zarfı ve argüman şemasını kesinleştirir; köprünün invokeInternal anlamsal doğrulaması
// (oturum, revision, referans, epoch, bilet) değişmeden ayrıca çalışır.
const {SEMANTIC_TOOLS,validSemanticArguments}=require('./browser-semantic-contract');
const TOOLS=new Set(['browser_open','browser_navigate','browser_snapshot','browser_read_text','browser_tabs','browser_request_takeover','browser_close',...SEMANTIC_TOOLS]);
const VERSION=1,MAX_REQUEST_BYTES=8*1024,MAX_RESPONSE_BYTES=1024*1024;
const HEX32=/^[a-f0-9]{32}$/,HEX48=/^[a-f0-9]{48}$/,TURN=/^[A-Za-z0-9_-]{16,64}$/,ERROR=/^[A-Za-z_]{3,64}$/;
// Sohbet kimliği ASCII (UUID, 'new', 'local'): iki dilde uzunluk ölçümü aynıdır.
const CHAT=/^[A-Za-z0-9._:-]{1,128}$/;
// Köprünün approvedOrigins biçimi (URL.origin): küçük harf, yalnızca https, yol/sorgu yok.
const ORIGIN=/^https:\/\/(?:[a-z0-9-]{1,63}\.)*[a-z0-9-]{1,63}(?::[0-9]{1,5})?$/;
const NAV_REFS={user_url_ref:HEX32,link_id:HEX48,origin_root:ORIGIN};
const MAX_DEPTH=32;
const isObj=v=>!!v&&typeof v==='object'&&!Array.isArray(v)&&Object.getPrototypeOf(v)===Object.prototype;
const rev=v=>Number.isSafeInteger(v)&&v>=0;
const sid=v=>typeof v==='string'&&HEX32.test(v);
const keySet=o=>Object.keys(o).sort().join(',');
function validArguments(tool,args){
  if(!TOOLS.has(tool)||!isObj(args))return false;
  if(SEMANTIC_TOOLS.has(tool))return validSemanticArguments(tool,args);
  const k=keySet(args);
  if(tool==='browser_open')return k==='channel'&&['chrome','msedge'].includes(args.channel);
  if(tool==='browser_close')return Object.keys(args).every(x=>['session_id','revision'].includes(x))&&(!('session_id' in args)||sid(args.session_id))&&(!('revision' in args)||rev(args.revision));
  if(tool==='browser_navigate'){
    const refs=Object.keys(args).filter(x=>Object.hasOwn(NAV_REFS,x));
    if(Object.keys(args).length!==3||refs.length!==1||!sid(args.session_id)||!rev(args.revision))return false;
    const v=args[refs[0]];return typeof v==='string'&&v.length<=262&&NAV_REFS[refs[0]].test(v);
  }
  if(tool==='browser_tabs'){
    const base=sid(args.session_id)&&rev(args.revision);
    if(args.action==='list')return base&&k==='action,revision,session_id';
    if(args.action==='select')return base&&k==='action,revision,session_id,tab_id'&&sid(args.tab_id);
    return false;
  }
  return k==='revision,session_id'&&sid(args.session_id)&&rev(args.revision);
}
const bytes=o=>{try{return Buffer.byteLength(JSON.stringify(o),'utf8')}catch{return Infinity}};
// Agent'tan gelen istek: geçerliyse donmuş kopya, değilse null (güvenilmeyen girdi).
function parseRequest(obj){
  if(!isObj(obj)||keySet(obj)!=='arguments,kind,request_id,session_id,tool,turn_id,v')return null;
  if(obj.kind!=='browser_request'||obj.v!==VERSION||!HEX32.test(String(obj.request_id))||typeof obj.request_id!=='string')return null;
  if(typeof obj.session_id!=='string'||!CHAT.test(obj.session_id))return null;
  if(typeof obj.turn_id!=='string'||!TURN.test(obj.turn_id)||!validArguments(obj.tool,obj.arguments))return null;
  if(bytes(obj)>MAX_REQUEST_BYTES)return null;
  return Object.freeze({request_id:obj.request_id,session_id:obj.session_id,turn_id:obj.turn_id,tool:obj.tool,arguments:Object.freeze({...obj.arguments})});
}
// Standart JSON ve iki dilde aynı değer (Python _well_formed eşi): düz nesne/dizi, sonlu sayı,
// güvenli tam sayı, iyi biçimli Unicode (yalnız surrogate yok), sınırlı derinlik.
const LONE=/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
function wellFormed(v,depth=0){
  if(depth>MAX_DEPTH)return false;
  if(v===null||typeof v==='boolean')return true;
  if(typeof v==='number')return Number.isFinite(v)&&(!Number.isInteger(v)||Number.isSafeInteger(v));
  if(typeof v==='string')return !LONE.test(v);
  // Seyrek dizi boşlukları JSON'da sessizce null olur: yalnızca yoğun diziler kabul edilir.
  if(Array.isArray(v)){
    // Yoğun dizi: her indeks kendi özelliği olmalı ve indeks dışı özellik olmamalı (ek özellik bir
    // boşluğu sayıca telafi edemez; every() boşlukları atladığı için indeksler tek tek denetlenir).
    if(Object.getPrototypeOf(v)!==Array.prototype||Object.keys(v).length!==v.length)return false;
    for(let i=0;i<v.length;i++)if(!Object.hasOwn(v,i)||!wellFormed(v[i],depth+1))return false;
    return true;
  }
  if(isObj(v))return Object.keys(v).every(k=>!LONE.test(k)&&wellFormed(v[k],depth+1));
  return false;
}
// Desktop'ın yazacağı yanıt; sözleşmeye uymayan yanıt üretilmez (sabit hataya düşer).
function buildResponse(requestId,outcome){
  // Dönüştürme yok: kimlik yanıta olduğu gibi yazıldığı için tipi de kesin olmalı.
  if(typeof requestId!=='string'||!HEX32.test(requestId))throw Error('BROWSER_INVALID_REQUEST');
  if(outcome&&outcome.ok===true&&isObj(outcome.result)&&!wellFormed(outcome.result))return {type:'browser_response',v:VERSION,request_id:requestId,ok:false,error:'BROWSER_RESULT_INVALID'};
  if(outcome&&outcome.ok===true&&isObj(outcome.result)){const r={type:'browser_response',v:VERSION,request_id:requestId,ok:true,result:outcome.result};if(bytes(r)<=MAX_RESPONSE_BYTES)return r;return {type:'browser_response',v:VERSION,request_id:requestId,ok:false,error:'BROWSER_RESULT_TOO_LARGE'}}
  const code=outcome&&typeof outcome.error==='string'&&ERROR.test(outcome.error)?outcome.error:'BROWSER_OPERATION_FAILED';
  return {type:'browser_response',v:VERSION,request_id:requestId,ok:false,error:code};
}
module.exports={parseRequest,buildResponse,validArguments,TOOLS,VERSION,MAX_REQUEST_BYTES,MAX_RESPONSE_BYTES};
