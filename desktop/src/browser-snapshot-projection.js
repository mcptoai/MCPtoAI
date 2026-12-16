'use strict';
// Strict second boundary: raw value-bearing records are rejected, never logged.
const FIELD_TYPES=new Set(['password','text','email','tel','number','search','url','date','month','week','time','datetime-local','checkbox','radio','file','hidden','range','color','textarea','select','contenteditable']);
const ROLES=new Set(['heading','paragraph','text','link','button','listitem','status','alert']);
const destinations=new WeakMap();
const elements=new WeakMap();
const privateElementIndex=node=>elements.get(node);
const privateLinkDestination=node=>destinations.get(node);
const KEYS={option:new Set(['kind','label','index','parent']),element:new Set(['kind','label','tag','index']),truncated:new Set(['kind']),link:new Set(['kind','text','destination']),field:new Set(['kind','type','label','sensitive']),text:new Set(['kind','role','text']),iframe:new Set(['kind','origin','label','payment_frame'])};
// Link metni URL politikası (5A). Genel kurallar:
//  - mutlak http(s) URL          -> origin
//  - protokolsüz //host/...      -> origin
//  - çıplak alan adı/host + path -> origin
//  - göreli /path                -> [link]
// Ayrıştırılamayan URL "[link]" olur.
const END='[^\\s<>"\'`]*';
const ABS=new RegExp('\\bhttps?:\\/\\/[^\\s<>"\'`]+','gi');
const PROTO_REL=new RegExp('(^|[\\s(\\[{"\'])\\/\\/([a-z0-9.-]+(?::\\d+)?)'+END,'gi');
const BARE=new RegExp('\\b((?:[a-z0-9-]+\\.)+[a-z]{2,63}(?::\\d+)?)\\/'+END,'gi');
const REL=new RegExp('(^|[\\s(\\[{"\'])\\/[^\\s<>"\'`/][^\\s<>"\'`]*','g');
function urlTextToOrigin(text){
  const toOrigin=(host)=>{try{return new URL('https://'+host).origin}catch{return '[link]'}};
  return text
    .replace(ABS,m=>{try{return new URL(m).origin}catch{return '[link]'}})
    .replace(PROTO_REL,(m,pre,host)=>pre+toOrigin(host))
    .replace(BARE,(m,host)=>toOrigin(host))
    .replace(REL,(m,pre)=>pre+'[link]');
}
// Hedefe özgü: hedef URL'nin kendisi origin'e indirgenir; path, query ve fragment metinde
// tek başına (ham ya da decode edilmiş) geçse de çıkarılır.
function linkText(text,destination){
  const u=new URL(destination);
  let out=text.split(destination).join(u.origin);
  const parts=[u.pathname+u.search+u.hash,u.pathname+u.search,u.search+u.hash,u.search,u.hash,u.pathname.length>1?u.pathname:'',u.pathname.length>1?u.pathname.slice(1):''];
  for(const p of [...parts,...parts.map(x=>{try{return decodeURIComponent(x)}catch{return ''}})].filter(x=>x&&x.length>1).sort((a,b)=>b.length-a.length))out=out.split(p).join('');
  return urlTextToOrigin(out).replace(/\s{2,}/g,' ').trim();
}
function projectSnapshot(records){
  if(!Array.isArray(records)||records.length>200)throw Error('BROWSER_SNAPSHOT_INVALID');
  const nodes=[];let remaining=12000,truncated=false;
  const clean=v=>{if(typeof v!=='string')throw Error('BROWSER_SNAPSHOT_INVALID');const s=v.slice(0,remaining);if(s.length<v.length)truncated=true;remaining-=s.length;return s};
  for(const r of records){
    if(!r||typeof r!=='object'||Array.isArray(r)||!Object.hasOwn(KEYS,r.kind)||Object.keys(r).some(k=>!KEYS[r.kind].has(k)))throw Error('BROWSER_SNAPSHOT_INVALID');
    if(r.kind==='truncated'){truncated=true;continue}
    if(r.kind==='link'){
      if(typeof r.text!=='string')throw Error('BROWSER_SNAPSHOT_INVALID');let destination;
      try{const u=new URL(r.destination);if(typeof r.destination==='string'&&r.destination.length<=2048&&u.protocol==='https:'&&!u.username&&!u.password)destination=u.href}catch{}
      if(r.text&&destination){
        const u=new URL(destination);
        // Gizlilik sözleşmesi (5A): modele yalnızca origin gider; path, query ve fragment
        // gitmez. Görünür link metni bir URL içeriyorsa o URL de origin'e indirgenir.
        const safeText=clean(linkText(r.text,destination)||'[link]');
        const node={role:'link',text:safeText,origin:u.origin};
        destinations.set(node,destination);nodes.push(node);
      }
    }else if(r.kind==='option'){
      if(!Number.isInteger(r.index)||r.index<0||r.index>=100||!Number.isInteger(r.parent)||r.parent<0||r.parent>=100||r.index===r.parent)throw Error('BROWSER_SNAPSHOT_INVALID');
      const node={role:'option',label:clean(urlTextToOrigin(r.label))};
      elements.set(node,{index:r.index,parent:r.parent});nodes.push(node);
    }else if(r.kind==='element'){
      if(!['BUTTON','INPUT','TEXTAREA','SELECT','A'].includes(r.tag)||!Number.isInteger(r.index)||r.index<0||r.index>=100)throw Error('BROWSER_SNAPSHOT_INVALID');
      const node={role:'element',element_type:r.tag.toLowerCase(),label:clean(urlTextToOrigin(r.label))};
      elements.set(node,{index:r.index});nodes.push(node);
    }else if(r.kind==='field'){
      if(typeof r.sensitive!=='boolean')throw Error('BROWSER_SNAPSHOT_INVALID');
      nodes.push({role:'field',field_type:FIELD_TYPES.has(r.type)?r.type:'other',label:clean(r.label)});
    }else if(r.kind==='text'){
      const text=clean(r.text);if(text)nodes.push({role:ROLES.has(r.role)?r.role:'text',text});
    }else{
      let origin='unknown';try{const u=new URL(r.origin);if(['http:','https:'].includes(u.protocol)&&u.origin===r.origin)origin=u.origin}catch{}
      if(typeof r.payment_frame!=='boolean')throw Error('BROWSER_SNAPSHOT_INVALID');
      nodes.push({type:'iframe',origin,label:clean(r.label),payment_frame:r.payment_frame});
    }
  }
  return {untrusted_web_content:true,instruction_authority:'none',truncated,nodes};
}
function readProjectedText(snapshot){
  return snapshot.nodes.map(n=>n.role==='field'||n.type==='iframe'?n.label:n.text).filter(Boolean).join('\n');
}
module.exports={projectSnapshot,readProjectedText,privateLinkDestination,privateElementIndex,urlTextToOrigin,linkText};
