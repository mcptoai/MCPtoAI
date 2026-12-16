'use strict';
// S1-B gizlilik 5E: Desktop tarayıcı Activity okuma tarafı kapalı allowlist. Diskte beklenmeyen
// alan veya biçim dışı değer (eski sürüm, elle düzenleme) okumada geri dönmez.
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const activity=require('./browser-security-activity');
const KEYS=['activity_id','permission_decision','phase','session_id','summary','target_display','target_type','timestamp_utc','tool_name','turn_id'];
test('read() returns only allowlisted fields with validated values; tampered extras never come back',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'act5e-'));
 try{
  const good=activity.record(root,{type:'browser_security',reason:'BROWSER_PROXY_NOT_ENFORCED',origin:'https://example.com',at:new Date().toISOString()});
  assert.ok(good,'positive: a real record is written');
  const file=fs.readdirSync(root).map(f=>path.join(root,f)).find(f=>f.endsWith('.jsonl'));
  const tampered={...good,activity_id:'CANARY_ID',session_id:'CANARY_SESSION',turn_id:'CANARY_TURN',target_display:'https://secret.example/account/CANARY_PATH?token=CANARY_QUERY',
   timestamp_utc:'CANARY_TIME',permission_decision:'CANARY_DECISION',page_text:'CANARY_PAGE_TEXT',url:'https://secret.example/CANARY_URL',arguments:{q:'CANARY_ARGS'}};
  fs.appendFileSync(file,JSON.stringify(tampered)+'\n');
  const rows=activity.read(root);
  assert.equal(rows.length,2);
  for(const r of rows)assert.deepEqual(Object.keys(r).sort(),KEYS);
  assert.doesNotMatch(JSON.stringify(rows),/CANARY/);
  assert.equal(rows[1].target_display,'unknown','a full URL is never shown, not even reduced');
  assert.equal(rows[0].target_display,'https://example.com');assert.equal(rows[0].activity_id,good.activity_id);
 }finally{fs.rmSync(root,{recursive:true,force:true})}
});
function setup(){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'act5e-'));
 const good=activity.record(root,{type:'browser_security',reason:'BROWSER_PROXY_NOT_ENFORCED',origin:'https://example.com',at:new Date().toISOString()});
 const file=fs.readdirSync(root).map(f=>path.join(root,f)).find(f=>f.endsWith('.jsonl'));
 return {root,good,file};
}
test('a malformed or non-object line drops only itself; intact records stay visible',()=>{
 const {root,good,file}=setup();
 try{
  assert.equal(activity.read(root).length,1,'positive: the intact record is read');
  fs.appendFileSync(file,'{"tool_name":"browser_navigation", CANARY_BROKEN\nnull\n[1,2]\n"CANARY_STRING"\n');
  const later=activity.record(root,{type:'browser_security',reason:'BROWSER_DESTINATION_BLOCKED',origin:'https://later.example',at:new Date().toISOString()});
  const rows=activity.read(root);
  assert.deepEqual(rows.map(r=>r.activity_id),[good.activity_id,later.activity_id]);
  assert.doesNotMatch(JSON.stringify(rows),/CANARY/);
 }finally{fs.rmSync(root,{recursive:true,force:true})}
});
test('an over-long target is rejected before any truncation; truncation never yields an accepted origin',()=>{
 const {root,good,file}=setup();
 try{
  const origin='https://'+'a'.repeat(128-'https://'.length-'.com'.length)+'.com';
  assert.equal(origin.length,128);
  assert.equal(activity.safeOrigin(origin),origin,'positive: a 128-character origin alone is a valid origin');
  fs.appendFileSync(file,JSON.stringify({...good,activity_id:'b'.repeat(32),target_display:origin})+'\n');
  fs.appendFileSync(file,JSON.stringify({...good,activity_id:'c'.repeat(32),target_display:origin+'/CANARY_PATH'})+'\n');
  const rows=activity.read(root);
  assert.equal(rows.find(r=>r.activity_id==='b'.repeat(32)).target_display,origin);
  assert.equal(rows.find(r=>r.activity_id==='c'.repeat(32)).target_display,'unknown');
  // Aşırı uzun diğer alanlar da kırpılarak kabul edilmez.
  fs.appendFileSync(file,JSON.stringify({...good,activity_id:'d'.repeat(32),timestamp_utc:new Date().toISOString()+' '.repeat(200)})+'\n');
  assert.equal(activity.read(root).find(r=>r.activity_id==='d'.repeat(32)).timestamp_utc,'');
 }finally{fs.rmSync(root,{recursive:true,force:true})}
});
test('permission decision always follows phase, never the stored value',()=>{
 const {root,good,file}=setup();
 try{
  fs.appendFileSync(file,JSON.stringify({...good,activity_id:'e'.repeat(32),permission_decision:'approved'})+'\n');
  const row=activity.read(root).find(r=>r.activity_id==='e'.repeat(32));
  assert.equal(row.phase,'failed');assert.equal(row.permission_decision,'denied');
 }finally{fs.rmSync(root,{recursive:true,force:true})}
});
