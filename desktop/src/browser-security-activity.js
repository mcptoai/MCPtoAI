'use strict';
// Device-local, metadata-only browser security events; never record page text,
// query strings, cookies, credentials or an entire requested URL.
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const NAME='browser-security-activity.jsonl';
const MAX=100;
function filename(root){return path.join(root,NAME)}
function safeOrigin(value){
  try{const u=new URL(value);return u.protocol==='https:'&&!u.username&&!u.password&&!u.search&&!u.hash&&u.pathname==='/'?u.origin:'unknown'}catch{return 'unknown'}
}
const REASONS=new Set(['BROWSER_WEBRTC_NOT_CONTAINED','BROWSER_DESKTOP_CLOSED','BROWSER_LOCAL_PROXY_UNVERIFIED','BROWSER_RESPONSE_IP_UNAVAILABLE','BROWSER_CONNECTED_TO_BLOCKED_IP','BROWSER_DESTINATION_BLOCKED','BROWSER_PROXY_NOT_ENFORCED','BROWSER_NAVIGATION_UNVERIFIED']);
const SUCCESSES=new Set(['BROWSER_TAKEOVER_SUCCESS','BROWSER_HANDBACK_SUCCESS','BROWSER_SITE_SESSION_CLEARED','BROWSER_PROFILE_CLEARED']);
function makeEntry(event){
  const reason=event.reason===undefined?'BROWSER_CONNECTED_TO_BLOCKED_IP':event.reason;
  const success=SUCCESSES.has(reason);
  if(!success&&!REASONS.has(reason))throw Error('invalid_browser_activity_reason');
  return {
    activity_id:crypto.randomUUID().replace(/-/g,''),session_id:'desktop_browser',turn_id:'local',tool_name:event.action==='egress'?'browser_network':'browser_navigation',
    phase:success?'completed':'failed',target_type:success?'session':event.action==='egress'?'network':'url',
    target_display:success||event.action==='egress'?'unknown':safeOrigin(event.origin),summary:reason,
    timestamp_utc:new Date(event.at).toISOString(),permission_decision:success?'approved':'denied',
  }
}
// 5E: okuma tarafı da kapalıdır. Diskte beklenmeyen alan (eski sürüm, elle düzenleme) olsa
// bile yalnızca bu alanlar döner; değerler tür ve biçim olarak yeniden doğrulanır.
const READ_KEYS=['activity_id','session_id','turn_id','tool_name','phase','target_type','target_display','summary','timestamp_utc','permission_decision'];
function project(x){
 // Doğrulama ham alan üzerinde yapılır: 128 karakteri aşan değer kırpılmaz, boş sayılır.
 // Böylece kırpma, geçersiz bir tam URL'yi geçerli bir origin'e dönüştüremez.
 const out={};for(const k of READ_KEYS)out[k]=typeof x[k]==='string'&&x[k].length<=128?x[k]:'';
 out.target_display=out.phase==='completed'||out.tool_name==='browser_network'?'unknown':safeOrigin(out.target_display);
 if(!/^[a-f0-9]{32}$/.test(out.activity_id))out.activity_id='';
 if(out.session_id!=='desktop_browser')out.session_id='desktop_browser';
 if(out.turn_id!=='local')out.turn_id='local';
 // Karar yalnızca phase'den türetilir (makeEntry ile aynı sözleşme).
 out.permission_decision=out.phase==='completed'?'approved':'denied';
 const t=Date.parse(out.timestamp_utc);out.timestamp_utc=Number.isFinite(t)?new Date(t).toISOString():'';
 return out;
}
function parseLine(line){
 // Her satır bağımsız parse edilir: bozuk/geçersiz satır yalnızca kendisi düşer.
 try{const x=JSON.parse(line);return x&&typeof x==='object'&&!Array.isArray(x)?x:null}catch{return null}
}
function read(root){
 let text;try{text=fs.readFileSync(filename(root),'utf8')}catch{return []}
 return text.split('\n').filter(Boolean).slice(-MAX).map(parseLine).filter(x=>x&&
  (x.phase==='failed'&&(x.tool_name==='browser_navigation'&&x.target_type==='url'||x.tool_name==='browser_network'&&x.target_type==='network')&&REASONS.has(x.summary)||
   x.tool_name==='browser_navigation'&&x.phase==='completed'&&x.target_type==='session'&&SUCCESSES.has(x.summary))).map(project)
}
function recordingEnabled(root){
 if(['0','false','off','no'].includes(String(process.env.MCPTOAI_ACTIVITY_LOG||'').trim().toLowerCase()))return false;
 try{const file=path.join(root,'settings.json');if(!fs.existsSync(file))return true;
 const settings=JSON.parse(fs.readFileSync(file,'utf8'));return !!(settings&&typeof settings==='object'&&!Array.isArray(settings)&&settings.activity_recording_enabled!==false)}
 catch{return false}
}
function record(root,event){
 if(!recordingEnabled(root))return null;
 const value=makeEntry(event);fs.mkdirSync(root,{recursive:true,mode:0o700});const file=filename(root);
 fs.appendFileSync(file,JSON.stringify(value)+'\n',{mode:0o600,flag:'a'});
 try{fs.chmodSync(file,0o600)}catch{}
 if(fs.statSync(file).size>48*1024){const entries=read(root);fs.writeFileSync(file,entries.map(e=>JSON.stringify(e)).join('\n')+'\n',{mode:0o600})}
 return value;
}
function clear(root){try{fs.rmSync(filename(root))}catch(e){if(e.code!=='ENOENT')throw e}}
module.exports={record,read,clear,safeOrigin};
