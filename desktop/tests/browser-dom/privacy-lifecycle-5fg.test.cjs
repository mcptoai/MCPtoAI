'use strict';
const netGuard=require('./net-guard.cjs'); // Test ağ koruması: production host'larına bağlantı testi başarısız sayar.
// S1-B gizlilik 5F-G: yaşam döngüsü kabul testleri F03–F06 (gerçek zincir; altyapı: privacy-harness.cjs).
// Her test: normal tur (pozitif kontrol) → tarayıcı turu (gerçek sayfa, DOM canary) → yaşam döngüsü olayı
// (üretim IPC/köprü yolu) → RAM, arayüz ve kalıcı yüzey denetimi.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {canaries,start,ref,toolMessages,P,issuedRef}=require('./privacy-harness.cjs');
const PUBLIC='https://example.com/';
const mark=n=>n+crypto.randomBytes(8).toString('hex').toUpperCase();

function browserTurn(b,{page,answer,open=true}){
 return [
  ...(open?[{tool:'browser_open',args:{channel:'chrome'}},(_,msg)=>({tool:'browser_navigate',args:{...ref(b),user_url_ref:issuedRef(msg)}})]:[]),
  async()=>{await b.page.evaluate(t=>{let e=document.getElementById('canary');if(!e){e=document.createElement('p');e.id='canary';document.body.append(e)}e.textContent=t},page);
   return {tool:'browser_snapshot',args:ref(b)}},
  {text:'Summary: '+answer}];
}
const since=(h,n)=>h.provider.requests.slice(n);
const carries=(reqs,v)=>JSON.stringify(reqs.map(r=>r.messages)).includes(v);
const endedReasons=h=>h.main.sent.filter(([c])=>c==='browser-local:context-ended').map(([,v])=>v.reason);

// Ortak kapanış: süreçler durur, sohbet yüzeyleri taranır; yasak hiçbir değer yok, normal değerler SQLite'ta var.
// Gövde başarısız olduysa (bodyError) önce o raporlanır: kapanış denetimi ilk hatayı ezmez, temizlik yine yapılır.
async function finish(h,{forbidden,normal},bodyError){
 if(bodyError){try{await h.stop()}finally{h.cleanup()}throw bodyError}
 await h.stop();
 try{
  const {files,hits,unreadable}=h.scan({...forbidden,...normal});
  assert.deepEqual(unreadable,[],'every in-scope file was scanned');
  for(const k of Object.keys(forbidden))assert.deepEqual(hits[k].map(f=>path.relative(h.home,f)),[],k+' reached a persistent surface');
  const db=files.filter(f=>path.basename(f).startsWith('history.sqlite3'));
  for(const k of Object.keys(normal))assert.ok(hits[k].some(f=>db.includes(f)),'positive control: '+k+' is in SQLite history');
 }finally{h.cleanup()}
}

test('F03: takeover clears the browser context of every Local Chat session; UI keeps the answer with an "ended" notice; normal history continues',{timeout:170000},async()=>{
 const C=canaries(),PAGE_B=mark('PONEPAGEB'),ANSWER_B=mark('PONEANSWERB'),NORMAL_B=mark('NORMALB'),AFTER_A=mark('NORMALAFTERA');
 let bodyError;const h=await start();const b=h.main.bridge,ui=h.renderer.ctx;let sessionId;
 try{
  h.provider.queue({text:'A '+C.NORMAL_ANSWER});await h.renderer.submit('hello '+C.NORMAL);
  const chatA=h.renderer.chatId();
  h.provider.queue(...browserTurn(b,{page:C.PAGE,answer:C.ANSWER}));await h.renderer.submit('summarize '+PUBLIC);
  sessionId=b.sessionId;
  // İkinci Local Chat oturumu, aynı tarayıcı.
  await h.renderer.newChat();
  h.provider.queue({text:'B '+NORMAL_B});await h.renderer.submit('hi');
  const chatB=h.renderer.chatId();assert.notEqual(chatA,chatB);
  let n=h.provider.requests.length;
  h.provider.queue(...browserTurn(b,{page:PAGE_B,answer:ANSWER_B,open:false}));await h.renderer.submit('summarize again');
  assert.ok(carries(since(h,n),PAGE_B),'chat B used its own page read');
  assert.ok(!carries(since(h,n),C.PAGE)&&!carries(since(h,n),C.ANSWER),'session isolation: chat B never sees chat A browser content or answer');
  // Kullanıcı kontrolü alır (gerçek browser-local:action işleyicisi, native onay "Confirm").
  const r=await h.main.handlers['browser-local:action'](h.main.event,{action:'takeover',session_id:b.sessionId});
  assert.equal(r.ok,true,r.error);await h.main.invalidator.barrier();
  assert.deepEqual(endedReasons(h),['takeover']);
  const shown=ui.localHistory.filter(m=>m.ephemeral===true);
  assert.equal(shown.length,1);assert.ok(shown[0].content.includes(ANSWER_B),'the answer stays on screen');
  assert.equal(shown[0].contextEnded,true);assert.match(shown[0].meta,new RegExp(P.CONTEXT_ENDED_LABEL));
  // Her iki oturumun RAM'i temizlendi.
  n=h.provider.requests.length;h.provider.queue({text:'B after '+C.NORMAL_AFTER});await h.renderer.submit('new topic');
  assert.ok(!carries(since(h,n),PAGE_B)&&!carries(since(h,n),C.PAGE));
  await h.renderer.openChat(chatA);
  assert.ok(!JSON.stringify(ui.localHistory).includes(C.ANSWER),'a reopened chat shows only persisted history');
  n=h.provider.requests.length;h.provider.queue({text:'A after '+AFTER_A});await h.renderer.submit('another topic');
  assert.ok(!carries(since(h,n),C.PAGE),'chat A RAM was cleared too (scope: all Local Chat sessions)');
 }catch(e){bodyError=e}finally{
  await finish(h,{forbidden:{PAGE:C.PAGE,ANSWER:C.ANSWER,PAGE_B,ANSWER_B,SESSION_REF:sessionId},normal:{NORMAL:C.NORMAL,NORMAL_B,NORMAL_AFTER:C.NORMAL_AFTER,AFTER_A}},bodyError);
 }
});

test('F04: browser Off while a native approval is pending; a late "Allow" never reads the page',{timeout:170000},async()=>{
 const C=canaries();
 let release,reached;const pending=new Promise(r=>{release=r}),atPrompt=new Promise(r=>{reached=r});
 let bodyError;const h=await start({rule:'confirm',confirm:async o=>{if(/^Read page snapshot/.test(o.message)){reached();return pending}return true}});
 const b=h.main.bridge,ui=h.renderer.ctx;let sessionId;
 try{
  h.provider.queue({text:'A '+C.NORMAL_ANSWER});await h.renderer.submit('hello '+C.NORMAL);
  const n=h.provider.requests.length;
  h.provider.queue(...browserTurn(b,{page:C.PAGE,answer:C.ANSWER}));
  const turn=h.renderer.submit('summarize '+PUBLIC);
  await atPrompt;sessionId=b.sessionId;
  // Kullanıcı tarayıcıyı kapatır (gerçek browser-permission:request işleyicisi), sonra geç "Allow".
  const off=await h.main.handlers['browser-permission:request'](h.main.event,'disable');
  assert.equal(off.ok,true,off.error);
  release(true);await turn;await h.main.invalidator.barrier();
  assert.ok(!carries(since(h,n),C.PAGE),'the page was never read');
  assert.ok(!JSON.stringify(ui.localHistory).includes(C.ANSWER));
  assert.ok(endedReasons(h).includes('browser_off'));
  const m=h.provider.requests.length;
  assert.equal(h.provider.queue({text:'after '+C.NORMAL_AFTER}),1,'the cancelled turn never asked the model for its answer');
  await h.renderer.submit('new topic');
  assert.ok(!carries(since(h,m),C.PAGE));
 }catch(e){bodyError=e}finally{
  await finish(h,{forbidden:{PAGE:C.PAGE,ANSWER:C.ANSWER,SESSION_REF:sessionId},normal:{NORMAL:C.NORMAL,NORMAL_AFTER:C.NORMAL_AFTER}},bodyError);
 }
});

test('F05: liveness loss while the provider is answering; the late answer derived from the page is discarded',{timeout:170000},async()=>{
 const C=canaries();
 let bodyError;const h=await start();const b=h.main.bridge,ui=h.renderer.ctx;let sessionId;
 try{
  h.provider.queue({text:'A '+C.NORMAL_ANSWER});await h.renderer.submit('hello '+C.NORMAL);
  const n=h.provider.requests.length;
  const steps=browserTurn(b,{page:C.PAGE,answer:C.ANSWER});
  // Sayfa modele ulaştıktan sonra, sağlayıcı cevap verirken Desktop kanalı kaybolur (heartbeat → invalidateAutomation).
  steps[steps.length-1]=async()=>{sessionId=sessionId||b.sessionId;b.invalidateAutomation();await h.main.invalidator.barrier();return {text:'Late: '+C.ANSWER}};
  h.provider.queue(...steps);
  await h.renderer.submit('summarize '+PUBLIC);
  assert.ok(carries(since(h,n),C.PAGE),'the page did reach the authorized model before the loss');
  assert.ok(!JSON.stringify(ui.localHistory).includes(C.ANSWER),'the late answer is never shown');
  assert.ok(endedReasons(h).includes('liveness_lost'));
  const m=h.provider.requests.length;h.provider.queue({text:'after '+C.NORMAL_AFTER});await h.renderer.submit('new topic');
  assert.ok(!carries(since(h,m),C.PAGE),'RAM cleared after liveness loss');
 }catch(e){bodyError=e}finally{
  await finish(h,{forbidden:{PAGE:C.PAGE,ANSWER:C.ANSWER,SESSION_REF:sessionId},normal:{NORMAL:C.NORMAL,NORMAL_AFTER:C.NORMAL_AFTER}},bodyError);
 }
});

test('F06: close and reopen; old page content and references are invalid; the new session is independent',{timeout:process.platform==='win32'?300000:170000},async()=>{
 const C=canaries(),PAGE2=mark('PONEPAGETWO');
 const started=Date.now();const stage=name=>console.log('F06_STAGE '+name+' elapsed_ms='+(Date.now()-started));
 let bodyError;const h=await start();const b=h.main.bridge,ui=h.renderer.ctx;let oldSession,oldRevision,newSession;
 try{
  h.provider.queue({text:'A '+C.NORMAL_ANSWER});await h.renderer.submit('hello '+C.NORMAL);stage('normal');
  h.provider.queue(...browserTurn(b,{page:C.PAGE,answer:C.ANSWER}));await h.renderer.submit('summarize '+PUBLIC);stage('first_session');
  oldSession=b.sessionId;oldRevision=b.revision;
  const r=await h.main.handlers['browser-local:action'](h.main.event,{action:'stop',session_id:oldSession});
  assert.equal(r.ok,true,r.error);await h.main.invalidator.barrier();
  stage('first_closed');assert.ok(endedReasons(h).includes('session_closed'));
  assert.equal(ui.localHistory.find(m=>m.ephemeral===true).contextEnded,true);
  const n=h.provider.requests.length;
  h.provider.queue({tool:'browser_snapshot',args:{session_id:oldSession,revision:oldRevision}},
   ...browserTurn(b,{page:PAGE2,answer:C.ANSWER2}));
  await h.renderer.submit('open it again '+PUBLIC);stage('second_session');
  newSession=b.sessionId;
  const turn=since(h,n);
  assert.match(toolMessages(turn[1]).join('\n'),/Browser operation failed/,'the old session reference is invalid');
  assert.ok(!carries(turn,C.PAGE),'no old page content in the reopened session');
  assert.ok(carries(turn,PAGE2));assert.notEqual(newSession,oldSession);
  assert.ok(ui.localHistory.at(-1).content.includes(C.ANSWER2)&&ui.localHistory.at(-1).ephemeral===true);
  await b.request('stop',{session_id:b.sessionId,confirmed:true});await h.main.invalidator.barrier();
  const m=h.provider.requests.length;h.provider.queue({text:'after '+C.NORMAL_AFTER});await h.renderer.submit('new topic');
  assert.ok(!carries(since(h,m),PAGE2));stage('final_normal');
 }catch(e){bodyError=e}finally{
  stage('cleanup');
  await finish(h,{forbidden:{PAGE:C.PAGE,PAGE2,ANSWER:C.ANSWER,ANSWER2:C.ANSWER2,OLD_SESSION:oldSession,NEW_SESSION:newSession},normal:{NORMAL:C.NORMAL,NORMAL_AFTER:C.NORMAL_AFTER}},bodyError);
 }
});

test('F07: Agent crash and app restart; restored history and context carry no browser content; export stays clean',{timeout:170000},async()=>{
 const C=canaries(),AFTER_CRASH=mark('NORMALAFTERCRASH'),AFTER_RESTART=mark('NORMALAFTERRESTART');
 let bodyError,h2=null,sessionId,chatId;
 const h=await start();const b=h.main.bridge,ui=h.renderer.ctx;
 try{
  h.provider.queue({text:'A '+C.NORMAL_ANSWER});await h.renderer.submit('hello '+C.NORMAL);
  chatId=h.renderer.chatId();
  h.provider.queue(...browserTurn(b,{page:C.PAGE,answer:C.ANSWER}));await h.renderer.submit('summarize '+PUBLIC);
  sessionId=b.sessionId;
  assert.ok(ui.localHistory.at(-1).ephemeral===true&&ui.localHistory.at(-1).content.includes(C.ANSWER));
  // 1) Agent süreci çöker (tarayıcı bağlamı RAM'deyken). Sonraki tur yeni süreçte, yalnızca kalıcı bağlamla.
  const crashed=h.main.chatChild();crashed.kill('SIGKILL');
  await new Promise(r=>crashed.exitCode!==null||crashed.signalCode!==null?r():crashed.once('exit',r));
  let n=h.provider.requests.length;
  h.provider.queue({text:'after crash '+AFTER_CRASH});await h.renderer.submit('continue');
  assert.notEqual(h.main.chatChild(),crashed,'a new Agent process handled the turn');
  assert.ok(carries(since(h,n),C.NORMAL),'restored context reaches the new process (positive control)');
  for(const v of [C.PAGE,C.ANSWER])assert.ok(!carries(since(h,n),v),'no browser content survives an Agent crash');
  for(const v of [C.PAGE,C.ANSWER])assert.ok(!JSON.stringify(h.sentContexts.at(-1)).includes(v),'renderer context carries no browser content');
  // 2) Uygulama kapanır ve aynı HOME ile yeniden açılır (yeni main/renderer durumu, yeni süreçler).
  await h.stop();
  h2=await start({reuse:h});
  await h2.renderer.openChat(chatId);
  const restored=JSON.stringify(h2.renderer.ctx.localHistory);
  assert.ok(restored.includes(C.NORMAL)&&restored.includes(AFTER_CRASH)&&restored.includes(P.BROWSER_NOTICE),'persisted history restored (positive control)');
  for(const v of [C.PAGE,C.ANSWER,P.CONTEXT_ENDED_LABEL])assert.ok(!restored.includes(v),'nothing transient comes back after restart');
  n=h2.provider.requests.length;
  h2.provider.queue({text:'after restart '+AFTER_RESTART});await h2.renderer.submit('and now?');
  assert.ok(carries(since(h2,n),C.NORMAL)&&carries(since(h2,n),AFTER_CRASH),'restored context reaches the model');
  for(const v of [C.PAGE,C.ANSWER])assert.ok(!carries(since(h2,n),v));
  // 3) Yeniden başlatma sonrası dışa aktarma (gerçek export işleyicisi, kalıcı geçmişten).
  await h2.renderer.exportChat('txt');await h2.renderer.exportChat('json');
  const exported=fs.readdirSync(h2.downloads).map(f=>fs.readFileSync(path.join(h2.downloads,f),'utf8'));
  assert.equal(exported.length,2);
  for(const out of exported){assert.ok(out.includes(C.NORMAL_ANSWER)&&out.includes(AFTER_RESTART)&&out.includes(P.BROWSER_NOTICE),'export has normal content and the fixed notice');
   for(const v of [C.PAGE,C.ANSWER])assert.ok(!out.includes(v))}
 }catch(e){bodyError=e}finally{
  if(!h2){await finish(h,{forbidden:{},normal:{}},bodyError||Error('restart did not happen'))}
  else{
   try{await h.stop()}catch{}
   await finish(h2,{forbidden:{PAGE:C.PAGE,ANSWER:C.ANSWER,SESSION_REF:sessionId},normal:{NORMAL:C.NORMAL,AFTER_CRASH,AFTER_RESTART}},bodyError);
  }
 }
});
