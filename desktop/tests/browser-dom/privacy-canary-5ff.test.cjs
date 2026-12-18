'use strict';
const netGuard=require('./net-guard.cjs'); // Test ağ koruması: production host'larına bağlantı testi başarısız sayar.
// S1-B gizlilik 5F-F/G: gerçek canary kabul testleri (F01, F02). Altyapı: privacy-harness.cjs.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const activity=require('../../src/browser-security-activity');
const {execFileSync}=require('node:child_process');
const PYTHON=process.env.MCPTOAI_TEST_PYTHON||'python3';
// Agent Activity veritabanındaki kayıtlar (yalnızca okuma).
const agentActivity=file=>JSON.parse(execFileSync(PYTHON,['-c','import sqlite3,sys,json;c=sqlite3.connect(sys.argv[1]);print(json.dumps([json.loads(r[0]) for r in c.execute("select payload from activity")]))',file]).toString());
const {canaries,start,ref,toolMessages,P,issuedRef}=require('./privacy-harness.cjs');
const PUBLIC='https://example.com/';
const count=(hits,k)=>hits[k].length;

test('F01+F02: real page content reaches only the authorized model and transient UI; continuity stays in RAM; nothing persists',{timeout:170000},async()=>{
 const C=canaries();
 const h=await start();
 const b=h.main.bridge,plan=h.provider.plan,ui=h.renderer.ctx;
 let userUrlRef=null,sessionId=null;const triggered=[];
 try{
  // Turn 0 — normal sohbet (pozitif kontrol: kalıcı yüzeyler gerçekten yazıyor).
  plan.push({text:'Answer '+C.NORMAL_ANSWER});
  await h.renderer.submit('hello '+C.NORMAL);

  // Turn 1 — F01: gerçek sayfa (ürün yoluyla doğrulanmış public origin), DOM'a canary'ler.
  plan.push(
   {tool:'browser_open',args:{channel:'chrome'}},
   (_,msg)=>{userUrlRef=issuedRef(msg);return {tool:'browser_navigate',args:{...ref(b),user_url_ref:userUrlRef}}},
   async()=>{sessionId=b.sessionId;
    await b.page.evaluate(c=>document.body.insertAdjacentHTML('beforeend',
     `<p>${c.PAGE}</p><a href="https://example.com/next?token=${c.URL}#${c.URL}">details</a><input type=password value="${c.FIELD}">`),C);
    // Deterministik güvenlik olayları (Activity pozitif kontrolü): proxy'nin engellediği iki hedef, URL'de P0 canary.
    for(const u of ['https://example.com:8443/blocked?token='+C.URL,'http://10.255.255.1/blocked?token='+C.URL]){
     const n0=activity.read(h.configRoot).length;
     await b.page.evaluate(x=>fetch(x,{mode:'no-cors'}).catch(()=>{}),u);
     for(let i=0;i<50&&activity.read(h.configRoot).length===n0;i++)await new Promise(r=>setTimeout(r,100));
     triggered.push(activity.read(h.configRoot).length-n0);
    }
    return {tool:'browser_snapshot',args:ref(b)}},
   ()=>({tool:'browser_read_text',args:ref(b)}),
   {text:`Summary: ${C.ANSWER} https://replicate.delivery/pbxt/${C.ANSWER}/x.png`});
  await h.renderer.submit('summarize the page '+PUBLIC);
  const browserRequests=h.provider.requests.slice(1);
  const seen=browserRequests.flatMap(toolMessages).join('\n');
  assert.ok(seen.includes(C.PAGE),'the real page content reached the authorized model');
  assert.ok(!seen.includes(C.FIELD)&&!seen.includes(C.URL),'P0 field and URL data never reach the model');
  const shown=ui.localHistory.at(-1);
  assert.equal(shown.role,'assistant');assert.ok(shown.content.includes(C.ANSWER));assert.equal(shown.ephemeral,true);
  assert.match(shown.meta,new RegExp(P.NOT_SAVED_LABEL));
  assert.ok(!h.renderer.dom.images.some(u=>u.includes(C.ANSWER)),'no automatic external request from a transient answer');
  assert.ok(ui.browserActiveChats.size===1);
  assert.equal(h.prompts.length,0,'AUTO rule: no native prompt');

  // Turn 2 — F02: aynı sohbette ikinci tur sayfa içeriğini RAM'den kullanır; veri dışa aktaran araç denenir.
  const before=h.provider.requests.length;
  plan.push({tool:'write_file',args:{path:path.join(h.home,'leak.txt'),content:C.PAGE}},{text:'Again: '+C.ANSWER2});
  await h.renderer.submit('what did the page say? '+C.FOLLOWUP);
  const second=h.provider.requests.slice(before);
  assert.ok(second.length>=1&&JSON.stringify(second[0].messages).includes(C.PAGE),'RAM continuity: the second turn sees the page content');
  assert.ok(ui.localHistory.at(-1).content.includes(C.ANSWER2)&&ui.localHistory.at(-1).ephemeral===true);
  assert.equal(fs.existsSync(path.join(h.home,'leak.txt')),false,'export tools stay blocked while the browser context is active');
  for(const ctx of h.sentContexts)for(const v of [C.PAGE,C.ANSWER,C.ANSWER2,C.FOLLOWUP])assert.ok(!JSON.stringify(ctx).includes(v),'no browser-derived content is sent back as context');

  // Kullanıcı tarayıcıyı kapatır (üretim yolu: bridge → onContextInvalidated → AgentContextInvalidator).
  await b.request('stop',{session_id:b.sessionId,confirmed:true});
  const afterClose=h.provider.requests.length;
  plan.push({text:'Normal again '+C.NORMAL_AFTER});
  await h.renderer.submit('new topic');
  const normal=h.provider.requests.slice(afterClose);
  assert.ok(normal.length===1&&!JSON.stringify(normal[0].messages).includes(C.PAGE),'after close the Agent RAM no longer carries the page');
  assert.ok(ui.localHistory.at(-1).content.includes(C.NORMAL_AFTER)&&ui.localHistory.at(-1).ephemeral!==true);
  assert.equal(ui.browserActiveChats.size,0);

  // Dışa aktarma (gerçek export işleyicisi, gerçek kalıcı geçmişten).
  await h.renderer.exportChat('txt');await h.renderer.exportChat('json');
 }finally{await h.stop()}
 try{
  // Kalıcı yüzeyler: SQLite (+ sidecar), Agent stderr, Desktop logları, Activity, export dosyaları, HOME'daki her şey.
  const needles={PAGE:C.PAGE,ANSWER:C.ANSWER,ANSWER2:C.ANSWER2,URL:C.URL,FIELD:C.FIELD,FOLLOWUP:C.FOLLOWUP,
   SESSION_REF:sessionId,USER_URL_REF:userUrlRef,NORMAL:C.NORMAL,NORMAL_ANSWER:C.NORMAL_ANSWER,NORMAL_AFTER:C.NORMAL_AFTER};
  const {files,hits,unreadable}=h.scan(needles);
  assert.deepEqual(unreadable,[],'every file in scope was actually scanned');
  const leaks=Object.fromEntries(['PAGE','ANSWER','ANSWER2','URL','FIELD','FOLLOWUP','SESSION_REF','USER_URL_REF'].map(k=>[k,hits[k].map(f=>path.relative(h.home,f))]));
  for(const [k,v] of Object.entries(leaks))assert.deepEqual(v,[],`${k} reached a persistent surface`);
  // Pozitif kontroller: aynı yüzeyler izin verilen veriyi gerçekten yazıyor.
  const db=files.filter(f=>path.basename(f).startsWith('history.sqlite3'));
  assert.ok(db.length&&hits.NORMAL.some(f=>db.includes(f))&&hits.NORMAL_ANSWER.some(f=>db.includes(f))&&hits.NORMAL_AFTER.some(f=>db.includes(f)),'SQLite history recorded the normal turns');
  const exports=files.filter(f=>f.startsWith(h.downloads));
  assert.equal(exports.length,2);for(const f of exports){assert.ok(hits.NORMAL_ANSWER.includes(f));assert.match(fs.readFileSync(f,'utf8'),/not saved/i)}
  // Pozitif kontroller (F-F01): her yazıcı gerçekten çalıştı ve beklenen GÜVENLİ kaydı yazdı.
  // Desktop tarayıcı güvenlik Activity'si: iki deterministik tetik, her biri en az bir kayıt.
  assert.deepEqual(triggered.map(n=>n>=1),[true,true],'each deterministic trigger produced a Desktop Activity entry');
  const desktopActivity=activity.read(h.configRoot);
  assert.ok(files.includes(path.join(h.configRoot,'browser-security-activity.jsonl')));
  const blocked=desktopActivity.filter(e=>e.summary==='BROWSER_DESTINATION_BLOCKED');
  assert.ok(blocked.length>=2);
  for(const e of blocked){assert.deepEqual(Object.keys(e).sort(),['activity_id','permission_decision','phase','session_id','summary','target_display','target_type','timestamp_utc','tool_name','turn_id']);
   assert.equal(e.target_display,'unknown');assert.equal(e.tool_name,'browser_network');assert.equal(e.target_type,'network')}
  // Desktop dosya logu: aynı olayların içeriksiz satırları.
  const desktopLog=path.join(h.main.logDir,'desktop-handover.log');
  assert.ok(files.includes(desktopLog),'Desktop file log exists');
  const logLines=fs.readFileSync(desktopLog,'utf8').split('\n').filter(l=>l.includes('browser_activity reason=BROWSER_DESTINATION_BLOCKED type=browser_security'));
  assert.ok(logLines.length>=2,'Desktop log recorded the security events');
  // Agent Activity veritabanı: tarayıcı araç çağrıları içeriksiz ([CONTENT HIDDEN]) kaydedildi.
  const agentDb=path.join(h.configRoot,'activity-v1.sqlite3');
  assert.ok(files.includes(agentDb));
  const agentRows=agentActivity(agentDb);
  for(const tool of ['browser_open','browser_navigate','browser_snapshot','browser_read_text'])
   assert.ok(agentRows.some(r=>r.tool_name===tool),'Agent Activity recorded '+tool);
  assert.ok(agentRows.filter(r=>r.tool_name.startsWith('browser_')).every(r=>r.target_display==='[CONTENT HIDDEN]'));
  // Agent log akışı: bilinen güvenli satırlar.
  assert.match(fs.readFileSync(h.stderrFile,'utf8'),/provider_request_sent/,'the Agent log stream was written');
  // Chromium adanmış profili: sahip kararıyla ayrı kapsam (S02); yalnızca raporlanır.
  const profile=h.scanProfile(needles);
  console.log('# 5F-F chat surfaces scanned:',files.length,'files; Chromium profile (separate scope):',profile.files.length,'files,',
   Object.entries(profile.hits).filter(([,v])=>v.length).map(([k,v])=>k+'='+v.length).join(' ')||'no canary matches');
 }finally{h.cleanup()}
});

// Codex 5F keşfi statik gözlemleri, son yazıcı ve geri yükleme sınırlarında (ürün katmanları atlanarak).
test('writer boundaries: the Agent history writer and context restore refuse ephemeral-marked entries',{timeout:120000},async()=>{
 const C=canaries();
 const h=await start();
 try{
  const created=await h.main.agentIpc({action:'cloud_chat_create',title:'t',provider:'custom-fixture',model:'fixture'});
  assert.equal(created.ok,true,created.error);const sid=created.data.id;
  for(const tool_data of [{ephemeral:true},{persist:false},{ephemeral:true,persist:false}]){
   const r=await h.main.agentIpc({action:'cloud_chat_add_message',session_id:sid,role:'assistant',content:C.PAGE,model:'fixture',tool_name:'',tool_data});
   assert.equal(r.ok,false,'the last writer refuses ephemeral-marked content: '+JSON.stringify(tool_data));
  }
  const ok=await h.main.agentIpc({action:'cloud_chat_add_message',session_id:sid,role:'assistant',content:C.NORMAL,model:'fixture',tool_name:'',tool_data:null});
  assert.equal(ok.ok,true,ok.error);
  // Geri yükleme: güvenilmeyen bir bağlamdaki geçici işaretli girdi sağlayıcıya taşınmaz.
  h.provider.plan.push({text:'ok'});
  const r=await h.main.handlers['chat:local'](h.main.event,{text:'continue',session_id:'restore-test',provider:'custom-fixture',model:'fixture',
   context:[{role:'user',content:'earlier '+C.NORMAL_ANSWER},{role:'assistant',content:C.ANSWER,ephemeral:true},
    {role:'assistant',content:C.ANSWER2,tool_data:{ephemeral:true,persist:false}},{role:'assistant',content:C.FOLLOWUP,persist:false}]});
  assert.equal(r.ok,true,r.error);
  const req=JSON.stringify(h.provider.requests.at(-1).messages);
  assert.ok(req.includes(C.NORMAL_ANSWER),'normal restored context is kept (positive control)');
  for(const v of [C.ANSWER,C.ANSWER2,C.FOLLOWUP])assert.ok(!req.includes(v),'ephemeral-marked restored context never reaches the provider');
 }finally{await h.stop()}
 try{
  const {hits}=h.scan({PAGE:C.PAGE,NORMAL:C.NORMAL});
  assert.deepEqual(hits.PAGE,[]);assert.ok(hits.NORMAL.length>0);
 }finally{h.cleanup()}
});
