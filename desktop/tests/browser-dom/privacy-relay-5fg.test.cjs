'use strict';
const netGuard=require('./net-guard.cjs'); // Test ağ koruması: production host'larına bağlantı testi başarısız sayar.
// S1-B gizlilik 5F-G: F08 (journal, outbox, cevap senkronu) ve F09 (yeniden bağlanma, seyrek replay).
// Local Chat olayları üretimde RelayClient'tan geçmez ve relay oturumlarının tarayıcı yolu yoktur (5F-D2);
// bu nedenle relay korumaları savunma derinliğidir. Burada gerçek zincirden (Chromium → Agent → Desktop)
// yakalanan GERÇEK olay akışı, izole HOME'da gerçek RelayClient yazıcılarına verilir (relay_privacy_probe.py)
// ve web istemcisinin gerçek sıra kararları (web/lib/event-sequence.mjs) replay karelerine uygulanır.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {spawnSync}=require('node:child_process');
const {pathToFileURL}=require('node:url');
const {canaries,start,ref,issuedRef}=require('./privacy-harness.cjs');
const AGENT_DIR=path.join(__dirname,'..','..','..','device-agent');
const PYTHON=process.env.MCPTOAI_TEST_PYTHON||'python3';
const PUBLIC='https://example.com/';

test('F08+F09: real browser-turn events never enter the relay journal, outbox, answer sync or replay; normal events still do',{timeout:170000},async()=>{
 const C=canaries();
 const h=await start();const b=h.main.bridge;let sessionId,probe,bodyError;
 const turns=[];const orig=h.main.handlers['chat:local'];
 h.main.handlers['chat:local']=async(e,p)=>{const r=await orig(e,p);turns.push(JSON.parse(JSON.stringify(r.events||[])));return r};
 try{
  h.provider.queue({text:'Normal '+C.NORMAL_ANSWER});await h.renderer.submit('hello '+C.NORMAL);
  h.provider.queue({tool:'browser_open',args:{channel:'chrome'}},(_,msg)=>({tool:'browser_navigate',args:{...ref(b),user_url_ref:issuedRef(msg)}}),
   async()=>{sessionId=b.sessionId;await b.page.evaluate(t=>{const e=document.createElement('p');e.textContent=t;document.body.append(e)},C.PAGE);return {tool:'browser_snapshot',args:ref(b)}},
   {text:'Summary: '+C.ANSWER});
  await h.renderer.submit('summarize '+PUBLIC);
  assert.equal(turns.length,2);
  // Ön koşul: yakalanan gerçek akış geçici cevabı İÇERİR (aksi hâlde test bir şey kanıtlamaz).
  const raw=JSON.stringify(turns[1]);
  assert.ok(raw.includes(C.ANSWER)&&turns[1].some(e=>e.ephemeral===true),'the captured browser turn carries the transient answer');
  // Daha sıkı: cevabı taşıyan olayın KENDİSİ geçici işaretli (içerik ile işaret aynı olayda).
  const answerEvents=turns[1].filter(e=>JSON.stringify(e).includes(C.ANSWER));
  assert.ok(answerEvents.length>0&&answerEvents.every(e=>e.ephemeral===true&&e.persist===false),'every event carrying the answer is itself ephemeral');
  assert.ok(JSON.stringify(turns[0]).includes(C.NORMAL_ANSWER)&&turns[0].every(e=>e.ephemeral!==true));
  await h.stop();
  // Gerçek relay yazıcıları, aynı izole HOME'da (Agent ayarları: yerel geçmiş).
  const env={...process.env,HOME:h.home,USERPROFILE:h.home,APPDATA:path.join(h.home,'AppData','Roaming'),LOCALAPPDATA:path.join(h.home,'AppData','Local'),XDG_CONFIG_HOME:path.join(h.home,'.config'),PYTHONPATH:[AGENT_DIR,path.join(AGENT_DIR,'..','shared-core')].join(path.delimiter),
   ...(process.platform==='linux'&&!process.env.DBUS_SESSION_BUS_ADDRESS&&!process.env.PYTHON_KEYRING_BACKEND?{PYTHON_KEYRING_BACKEND:'keyring.backends.null.Keyring'}:{})};
  const out=spawnSync(PYTHON,[path.join(__dirname,'relay_privacy_probe.py')],{cwd:AGENT_DIR,env,input:JSON.stringify({turns:turns.map(events=>({events}))}),encoding:'utf8',timeout:60000});
  assert.equal(out.status,0,out.stderr.slice(-1500));
  probe=JSON.parse(out.stdout);
  const forbidden=[C.PAGE,C.ANSWER,sessionId];
  const has=(x,v)=>JSON.stringify(x).includes(v);
  // F08 — canlı kareler: geçici olaylar yalnızca içeriksiz projeksiyonla gider ve sıra numarası tüketir.
  const liveEph=probe.live.filter(f=>f.type==='event'&&f.event?.ephemeral===true);
  assert.ok(liveEph.length>0,'ephemeral events were live-relayed as safe projections');
  for(const v of forbidden)assert.ok(!has(probe.live,v),'live relay frames carry no browser content');
  assert.ok(has(probe.live,C.NORMAL_ANSWER),'positive control: normal answer relayed live');
  // F08 — outbox (bağlantı yokken): geçici olay kuyruğa hiç girmez.
  assert.ok(probe.outbox.length>0&&probe.outbox.every(f=>f.event?.ephemeral!==true&&f.event?.persist!==false));
  for(const v of forbidden)assert.ok(!has(probe.outbox,v));
  assert.ok(has(probe.outbox,C.NORMAL_ANSWER),'positive control: normal answer queued while offline');
  // F08 — cevap senkronu (gerçek, yerel SQLite): yalnızca normal cevap.
  const syncedKeys=probe.synced.filter(m=>m.tool_data?.mcptoai_event_key);
  assert.ok(syncedKeys.length>0&&syncedKeys.every(m=>m.content.includes(C.NORMAL_ANSWER)),'positive control: answer sync stored the normal answer');
  for(const v of forbidden)assert.ok(!has(probe.synced,v),'answer sync never stores browser content');
  // F09 — yeniden bağlanma: outbox boşaltılır; replay yalnızca kalıcı olayları, seyrek zincirle verir.
  assert.equal(probe.flushed.length,probe.outbox.length);
  for(const v of forbidden)assert.ok(!has(probe.flushed,v)&&!has(probe.replay,v),'reconnect never re-delivers browser content');
  const replayed=probe.replay.filter(f=>f.type==='event');
  assert.ok(replayed.length>0&&replayed.every(f=>f.event?.ephemeral!==true),'replay re-delivers only persistent events');
  assert.ok(has(replayed,C.NORMAL_ANSWER),'positive control: normal answer replayed');
  const seqs=replayed.map(f=>f.seq);
  assert.ok(seqs.some((s,i)=>i>0&&s>seqs[i-1]+1),'ephemeral events left real gaps in the replay sequence');
  // Web istemcisinin gerçek kararları: seyrek zincir boşlukları kabul eder, imleç geri yürümez, tekrar istek yok.
  const seq=await import(pathToFileURL(path.join(AGENT_DIR,'..','web','lib','event-sequence.mjs')).href);
  let baseline=0,gapSeen=false;
  for(const f of replayed){
   const d=seq.sequenceDecision({seq:f.seq,baseline,replay:true,replayPrevSeq:f.replay_prev_seq,sparse:true,pending:true});
   if(d==='advance')baseline=f.seq;else gapSeen=true;
  }
  assert.equal(gapSeen,false,'every sparse gap is explained by replay_prev_seq');
  const done=probe.replay.find(f=>f.type==='replay_complete');assert.ok(done);
  assert.deepEqual(seq.replayCompletion({last:baseline,through:done.through_seq,sparse:true,gapSeen}),{cursor:Math.max(baseline,done.through_seq),rerequest:false,attempts:0});
  assert.equal(seq.isStaleEpoch(done.event_epoch,probe.epoch),false);
  // Canlıda gelen geçici kare imleci ilerletmez (render_only); kaybı replay ile telafi edilmez çünkü kalıcı değildir.
  const e1=liveEph[0];assert.equal(seq.sequenceDecision({seq:e1.seq+5,baseline:e1.seq-1,replay:false,ephemeral:true,sparse:true}),'render_only');
 }catch(e){bodyError=e}
 try{await h.stop()}catch{}
 try{
  if(bodyError)throw bodyError;
  // Kalıcı yüzeyler: kalıcı relay journal dosyası dahil HOME'daki her şey.
  const {files,hits,unreadable}=h.scan({PAGE:C.PAGE,ANSWER:C.ANSWER,SESSION_REF:sessionId,NORMAL_ANSWER:C.NORMAL_ANSWER});
  assert.deepEqual(unreadable,[]);
  for(const k of ['PAGE','ANSWER','SESSION_REF'])assert.deepEqual(hits[k].map(f=>path.relative(h.home,f)),[],k+' reached a persistent surface');
  assert.ok(files.includes(probe.journal)&&hits.NORMAL_ANSWER.includes(probe.journal),'positive control: the durable relay journal file holds the normal answer');
 }finally{h.cleanup()}
});
