'use strict';
// Tarayıcı gizlilik sözleşmesi (S1-B 5A). Kalıcı veya ağ üzerinden giden her kayıt
// (journal, relay, history, Activity, log, export) yalnızca bu modülün ürettiği kapalı
// metadata ile yazılır. Allowlist projection: bilinmeyen alan varsayılan olarak düşer;
// blacklist ile alan silmek kabul edilmez.
//
// Veri sınıfları:
//  P0 gizli tarayıcı verisi  — tam URL, query, fragment, path, link hedefi, çerez, şifre,
//                              kart, OTP, form değeri. Hiçbir genel kanala girmez.
//  P1 geçici sayfa içeriği   — snapshot, read_text, görünür metin, tarayıcı kaynaklı model
//                              bağlamı. Yalnızca yetkili geçici kullanım (RAM).
//  P2 geçici işlem referansı — user_url_ref, link_id, tab_id, oturum kimliği, handback
//                              bildirimi. İşlem süresince geçerli; geçmiş/replay dışı.
//  P3 güvenli metadata       — araç adı, durum, hata kodu, süre, bayt ve kayıt sayıları.
const DATA_CLASSES=Object.freeze({
  P0:'browser_secret',P1:'browser_page_content',P2:'browser_transient_ref',P3:'browser_safe_metadata',
});
const {SEMANTIC_TOOLS}=require('./browser-semantic-contract');
const TOOLS=Object.freeze(['browser_open','browser_close','browser_snapshot','browser_read_text','browser_navigate','browser_tabs','browser_request_takeover',...SEMANTIC_TOOLS]);
const STATUSES=Object.freeze(['completed','blocked','failed']);
// Modele veya kayıtlara çıkabilecek hata kodları. Bunun dışındaki her mesaj (Playwright,
// CDP, ağ istisnaları URL veya sayfa ayrıntısı içerebilir) BROWSER_INTERNAL_ERROR olur.
const ERROR_CODES=Object.freeze([
  'BROWSER_ELEMENT_INVALID','BROWSER_ACTION_APPROVAL_REQUIRED','BROWSER_TOOL_UNAVAILABLE','BROWSER_INVALID_ARGS','BROWSER_STALE_REVISION','BROWSER_SESSION_INVALID','BROWSER_TICKET_INVALID',
  'BROWSER_TAKEOVER_ACTIVE','BROWSER_OFF','BROWSER_LIVENESS','BROWSER_DESKTOP_CLOSED','BROWSER_ALREADY_STARTED','BROWSER_NOT_STARTED',
  'BROWSER_READ_BLOCKED','BROWSER_READ_BUDGET_EXCEEDED','BROWSER_SNAPSHOT_BLOCKED','BROWSER_SNAPSHOT_INVALID','BROWSER_LINK_INVALID',
  'BROWSER_NAVIGATION_DENIED','BROWSER_NAVIGATION_FAILED','BROWSER_PROXY_NOT_ENFORCED','BROWSER_TAB_INVALID','BROWSER_TAB_NOT_SELECTED',
  'BROWSER_WEBRTC_NOT_CONTAINED','BROWSER_INTERNAL_ERROR',
  'browser_navigation_denied','browser_url_blocked','browser_network_blocked','invalid_browser_url','browser_action_pending',
  'policy_denied','permission_generation_changed',
]);
const CODE_SET=new Set(ERROR_CODES);
const BLOCKED=new Set(['BROWSER_ELEMENT_INVALID','BROWSER_ACTION_APPROVAL_REQUIRED','BROWSER_TAKEOVER_ACTIVE','BROWSER_OFF','BROWSER_LIVENESS','BROWSER_DESKTOP_CLOSED','BROWSER_READ_BLOCKED',
  'BROWSER_READ_BUDGET_EXCEEDED','BROWSER_SNAPSHOT_BLOCKED','BROWSER_NAVIGATION_DENIED','BROWSER_PROXY_NOT_ENFORCED','browser_navigation_denied',
  'browser_url_blocked','browser_network_blocked','policy_denied','permission_generation_changed','BROWSER_STALE_REVISION']);
// Hata nesnesinden yalnızca tam eşleşen bilinen kod alınır; mesaj metni asla kopyalanmaz.
function safeErrorCode(error){
  const message=typeof error==='string'?error:(error&&typeof error.message==='string'?error.message:'');
  return CODE_SET.has(message)?message:'BROWSER_INTERNAL_ERROR';
}
const count=(v,max)=>Number.isSafeInteger(v)&&v>=0&&v<=max?v:undefined;
// Kapalı metadata şeması. Yalnızca aşağıdaki alanlar ve yalnızca doğrulanmış değerler.
function operationRecord(tool,{status,error,duration_ms,output_bytes,node_count,truncated}={}){
  if(!TOOLS.includes(tool))throw Error('BROWSER_PRIVACY_INVALID_TOOL');
  const record={type:'browser_operation',tool};
  if(error!==undefined){
    const code=safeErrorCode(error);
    record.status=BLOCKED.has(code)?'blocked':'failed';record.error_code=code;
  }else if(status===undefined)record.status='completed';
  // Açıkça geçersiz durum başarılı sayılmaz: güvenli hata durumuna dönüşür.
  else if(STATUSES.includes(status))record.status=status;
  else{record.status='failed';record.error_code='BROWSER_INTERNAL_ERROR'}
  const d=count(duration_ms,3600000),b=count(output_bytes,1024*1024),n=count(node_count,10000);
  if(d!==undefined)record.duration_ms=d;
  if(b!==undefined)record.output_bytes=b;
  if(n!==undefined)record.node_count=n;
  if(typeof truncated==='boolean')record.truncated=truncated;
  return Object.freeze(record);
}
// Araç sonucundan yalnızca P3 sayıları türetilir; içerik, URL ve referanslar okunmaz.
function resultMetrics(result){
  const metrics={};
  try{metrics.output_bytes=Buffer.byteLength(JSON.stringify(result??null),'utf8')}catch{}
  if(result&&Array.isArray(result.nodes))metrics.node_count=result.nodes.length;
  else if(result&&Array.isArray(result.tabs))metrics.node_count=result.tabs.length;
  if(result&&typeof result.truncated==='boolean')metrics.truncated=result.truncated;
  return metrics;
}
const RECORD_KEYS=new Set(['type','tool','status','error_code','duration_ms','output_bytes','node_count','truncated']);
// Okuma tarafı da kapalıdır: diskte beklenmeyen alan varsa kayıt yeniden projekte edilir.
function reprojectRecord(raw){
  if(!raw||typeof raw!=='object'||raw.type!=='browser_operation')return null;
  try{
    const clean={};for(const k of Object.keys(raw))if(RECORD_KEYS.has(k))clean[k]=raw[k];
    return operationRecord(clean.tool,clean.error_code!==undefined?{...clean,error:clean.error_code}:clean);
  }catch{return null}
}
module.exports={DATA_CLASSES,TOOLS,ERROR_CODES,safeErrorCode,operationRecord,resultMetrics,reprojectRecord};
