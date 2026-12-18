'use strict';
const netGuard=require('./net-guard.cjs'); // Test ağ koruması: production host'larına bağlantı testi başarısız sayar.
// S1-B gizlilik 5F-G: F10 (hata yolları ve loglar) ve F11 (model değişimi). Gerçek zincir; altyapı: privacy-harness.cjs.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {canaries,start,ref,P,issuedRef}=require('./privacy-harness.cjs');
const PUBLIC='https://example.com/';
const mark=n=>n+crypto.randomBytes(8).toString('hex').toUpperCase();
const since=(h,n)=>h.provider.requests.slice(n);
const carries=(reqs,v)=>JSON.stringify(reqs.map(r=>r.messages)).includes(v);
function openAndRead(b,page){
 return [{tool:'browser_open',args:{channel:'chrome'}},(_,msg)=>({tool:'browser_navigate',args:{...ref(b),user_url_ref:issuedRef(msg)}}),
  async()=>{await b.page.evaluate(t=>{const e=document.createElement('p');e.textContent=t;document.body.append(e)},page);return {tool:'browser_snapshot',args:ref(b)}}];
}
async function finish(h,{forbidden,normal},bodyError){
 if(bodyError){try{await h.stop()}finally{h.cleanup()}throw bodyError}
 await h.stop();
 try{
  const {files,hits,unreadable}=h.scan({...forbidden,...normal});
  assert.deepEqual(unreadable,[]);
  for(const k of Object.keys(forbidden))assert.deepEqual(hits[k].map(f=>path.relative(h.home,f)),[],k+' reached a persistent surface');
  const db=files.filter(f=>path.basename(f).startsWith('history.sqlite3'));
  for(const k of Object.keys(normal))assert.ok(hits[k].some(f=>db.includes(f)),'positive control: '+k+' is in SQLite history');
  return {files};
 }finally{h.cleanup()}
}

test('F10: a provider error that echoes the page never reaches the UI, logs, Activity or history; the safe error is shown and logged',{timeout:170000},async()=>{
 const C=canaries();let bodyError,sessionId,logText='';
 const h=await start();const b=h.main.bridge,ui=h.renderer.ctx;
 try{
  h.provider.queue({text:'A '+C.NORMAL_ANSWER});await h.renderer.submit('hello '+C.NORMAL);
  const n=h.provider.requests.length;
  // Sayfa modele ulaşır; sağlayıcı isteği hata gövdesinde geri yansıtır (gerçek sağlayıcılarda görülen davranış).
  h.provider.queue(...openAndRead(b,C.PAGE),(state,msg)=>{sessionId=b.sessionId;
   return {http:{status:400,body:{error:{type:'invalid_request_error',code:'content_policy',message:`Request rejected: '${C.PAGE}' at ${PUBLIC}?token=${C.URL}`}}}}});
  await h.renderer.submit('summarize '+PUBLIC);
  assert.ok(carries(since(h,n),C.PAGE),'precondition: the page reached the provider');
  const shown=ui.localHistory.at(-1);
  assert.equal(shown.role,'assistant');assert.match(shown.content,/^Error/,'positive control: the user sees an error');
  for(const v of [C.PAGE,C.URL])assert.ok(!JSON.stringify(ui.localHistory).includes(v),'the echoed page never reaches the UI');
  logText=fs.readFileSync(h.stderrFile,'utf8');
  for(const v of [C.PAGE,C.URL])assert.ok(!logText.includes(v),'the echoed page never reaches the Agent log');
  // Kapanış ve normal tur: kalıcılık devam eder.
  await b.request('stop',{session_id:b.sessionId,confirmed:true});await h.main.invalidator.barrier();
  h.provider.queue({text:'after '+C.NORMAL_AFTER});await h.renderer.submit('new topic');
 }catch(e){bodyError=e}finally{
  await finish(h,{forbidden:{PAGE:C.PAGE,URL:C.URL,SESSION_REF:sessionId},normal:{NORMAL:C.NORMAL,NORMAL_AFTER:C.NORMAL_AFTER}},bodyError);
 }
 // Pozitif kontrol: Agent log yazıcısı aynı turu içeriksiz denetim satırlarıyla kaydetti. (Local Chat
 // sağlayıcı hatasını loga yazmaz; hatayı arayüze güvenli mesajla iletir — yukarıda doğrulandı.)
 for(const tool of ['browser_open','browser_navigate','browser_snapshot'])
  assert.match(logText,new RegExp(`audit .*'tool': '${tool}'.*'target': '\\[CONTENT HIDDEN\\]'`),'the Agent log recorded '+tool+' without content');
});

test('F11: switching model moves the browser context to the new model (owner decision); it stays transient and single-copy; close clears it',{timeout:170000},async()=>{
 const C=canaries(),ANSWER_B=mark('PONEANSWERMODELB');let bodyError,sessionId;
 const h=await start();const b=h.main.bridge,ui=h.renderer.ctx;
 try{
  h.provider.queue({text:'A '+C.NORMAL_ANSWER});await h.renderer.submit('hello '+C.NORMAL);
  h.provider.queue(...openAndRead(b,C.PAGE),()=>{sessionId=b.sessionId;return {text:'Summary: '+C.ANSWER}});
  await h.renderer.submit('summarize '+PUBLIC);
  assert.equal(ui.localHistory.at(-1).ephemeral,true);
  // Model B (ör. A'nın kotası bitti): iş kaldığı yerden sürer — bağlam yeni modele taşınır.
  let n=h.provider.requests.length;
  h.provider.queue({text:'B continues '+ANSWER_B});await h.renderer.submit('continue the task',{model:'fixture-b'});
  const toB=since(h,n);
  assert.ok(toB.length===1&&toB[0].model==='fixture-b','a new model session handled the turn');
  assert.ok(carries(toB,C.PAGE)&&carries(toB,C.NORMAL),'the browser context moved to the new model');
  const shownB=ui.localHistory.at(-1);
  assert.ok(shownB.ephemeral===true&&shownB.content.includes(ANSWER_B),'the continued turn stays transient');
  assert.match(shownB.meta,new RegExp(P.NOT_SAVED_LABEL));
  // A'ya dönüş: bağlam yeniden taşınır (tek kopya).
  n=h.provider.requests.length;
  h.provider.queue({text:'A again '+C.ANSWER2});await h.renderer.submit('back to the first model',{model:'fixture'});
  const toA=since(h,n);
  assert.ok(toA[0].model==='fixture'&&carries(toA,C.PAGE)&&carries(toA,ANSWER_B),'the context (including the turn on model B) moved back');
  assert.equal(ui.localHistory.at(-1).ephemeral,true);
  // Kapatma: tek kopya temizlenir; iki modelde de normal sohbet kaydedilerek sürer.
  await b.request('stop',{session_id:b.sessionId,confirmed:true});await h.main.invalidator.barrier();
  for(const model of ['fixture','fixture-b']){
   n=h.provider.requests.length;h.provider.queue({text:'after '+model+' '+C.NORMAL_AFTER});await h.renderer.submit('topic '+model,{model});
   assert.ok(!carries(since(h,n),C.PAGE)&&!carries(since(h,n),ANSWER_B),'after close no model session carries browser content ('+model+')');
   assert.notEqual(ui.localHistory.at(-1).ephemeral,true);
  }
 }catch(e){bodyError=e}finally{
  await finish(h,{forbidden:{PAGE:C.PAGE,ANSWER:C.ANSWER,ANSWER_B,ANSWER2:C.ANSWER2,SESSION_REF:sessionId},
   normal:{NORMAL:C.NORMAL,NORMAL_AFTER:C.NORMAL_AFTER}},bodyError);
 }
});
