'use strict';
const netGuard=require('./net-guard.cjs'); // Test ağ koruması: production host'larına bağlantı testi başarısız sayar.
// S1-B 5F-D2.6: gerçek uçtan uca zincir.
//   kontrollü OpenAI uyumlu sağlayıcı → gerçek Python desktop-chat-jsonl (izole HOME, kapı açık)
//   → özel JSONL → gerçek LocalBrowserAdapter + AgentContextInvalidator → gerçek BrowserLocalBridge
//   → gerçek Chromium + ürün proxy'si. Desktop bağlantısı main.js'teki sırayla kurulur; yalnızca
//   Electron native onay penceresi sayaçlı bir onay fonksiyonuyla değiştirilir.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http'),crypto=require('node:crypto');
const {spawn}=require('node:child_process');
const {chromium}=require('playwright-core');
const {BrowserLocalBridge}=require('../../src/browser-local-bridge');
const {LocalBrowserAdapter}=require('../../src/browser-local-adapter');
const {AgentContextInvalidator}=require('../../src/browser-context-invalidation');
const AGENT_DIR=path.join(__dirname,'..','..','..','device-agent');
const PYTHON=process.env.MCPTOAI_TEST_PYTHON||'python3';

// Kontrollü sağlayıcı: her istekte sıradaki adımı, son araç sonucundaki GERÇEK değerlerle kurar.
function provider(plan){
 const requests=[];let i=0;
 const server=http.createServer((req,res)=>{let body='';req.on('data',c=>body+=c);req.on('end',async()=>{
  const msg=JSON.parse(body);requests.push(msg);
  const lastTool=[...msg.messages].reverse().find(m=>m.role==='tool');
  let state={};try{state=JSON.parse(lastTool?.content||'{}')}catch{}
  const step=plan[i++]||{text:'done'};
  const call=typeof step==='function'?await step(state,msg):step;
  const out=call.tool?{role:'assistant',content:null,tool_calls:[{id:'call_'+i,type:'function',function:{name:call.tool,arguments:JSON.stringify(call.args)}}]}:{role:'assistant',content:call.text};
  res.setHeader('content-type','application/json');
  res.end(JSON.stringify({id:'x',object:'chat.completion',created:0,model:'fixture',choices:[{index:0,message:out,finish_reason:call.tool?'tool_calls':'stop'}]}));
 })});
 return new Promise(r=>server.listen(0,'127.0.0.1',()=>r({server,requests,port:server.address().port})));
}

async function chain(planFactory,{rule='auto',confirm=async()=>true,userText,lookup,productionArgs=false}={}){
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'mcp-5fd2-home-'));const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcp-5fd2-'));
 const plan=[];const p=await provider(plan);
 const cfg=process.platform==='win32'?path.join(home,'AppData','Roaming','MCPtoAI'):path.join(home,'.config','mcptoai');fs.mkdirSync(cfg,{recursive:true});
 fs.writeFileSync(path.join(cfg,'settings.json'),JSON.stringify({provider:'custom-fixture',model:'fixture',custom_providers:{'custom-fixture':{name:'Fixture',base_url:`http://127.0.0.1:${p.port}/v1`,key:false}}}));
 const modelStore=new (require('../../src/browser-permission').BrowserPermissionStore)(cfg,{model:true});await modelStore.requestLocalEnable({trusted:()=>true,confirm:async()=>true});
 const tools={};for(const t of ['browser_open','browser_navigate','browser_snapshot','browser_read_text','browser_tabs','browser_request_takeover','browser_close',...require('../../src/browser-semantic-contract').SEMANTIC_TOOLS])tools[t]=rule;
 fs.writeFileSync(path.join(cfg,'mcp-tools.json'),JSON.stringify({tools,permission_generation:1}));
 const securityEvents=[];
 const bridge=new BrowserLocalBridge({configRoot:root,lookup,policyCheck:async()=> 'absent',onSecurityEvent:e=>securityEvents.push(e),onContextInvalidated:r=>{invalidations.push(r);adapter.invalidate();void invalidator.invalidate(r)},
  playwright:{chromium:{launchPersistentContext:(dir,opts)=>chromium.launchPersistentContext(dir,{...opts,channel:'chromium',headless:true,args:productionArgs?opts?.args:netGuard.chromiumArgs(opts?.args)})}}});
 const invalidations=[],prompts=[],events=[],toAgent=[];let child=null,stderr='';
 const sid='5f0c7d2e-1b2a-4c3d-8e9f-0123456789ab',turn=crypto.randomBytes(24).toString('hex');
 const waiter={browserTurnId:turn,cancelled:false};
 const refs=new (require('../../src/browser-turn-refs').TurnReferences)();
 const messageText=userText||'go';const browserRefs=refs.begin(turn,messageText);
 const send=(c,msg)=>{if(child===c&&!c.killed&&!c.stdin.destroyed){toAgent.push(msg);c.stdin.write(JSON.stringify(msg)+'\n',()=>{})}};
 const invalidator=new AgentContextInvalidator({getChild:()=>child,killChild:(c,s)=>c.kill(s)});
 const adapter=new LocalBrowserAdapter({bridge,resolveUserUrl:userText?(t,r)=>refs.resolve(t,r):undefined,permission:()=>({enabled:true,generation:1}),policy:()=>({rule,generation:1}),
  barrier:()=>invalidator.barrier(),current:(c,r)=>child===c&&!c.killed&&r.session_id===sid&&waiter.browserTurnId===r.turn_id&&!waiter.cancelled,
  send,confirm:async r=>{prompts.push(r.tool);return confirm(r)}});
 // ctx: güvenilir test sürücüsü; revoke() gerçek yerel izin dosyasını kapatır (F-D2-01).
 const requested=[];const ctx={revoke:()=>{const f=modelStore.file;fs.writeFileSync(f,JSON.stringify({enabled:false,generation:2,updated_by:'desktop',updated_at:new Date().toISOString()}),{mode:0o600})},requested};
 plan.push(...planFactory(bridge,ctx));
 child=spawn(PYTHON,['-m','mcptoai_agent','desktop-chat-jsonl'],{cwd:AGENT_DIR,env:{...process.env,HOME:home,USERPROFILE:home,APPDATA:path.join(home,'AppData','Roaming'),LOCALAPPDATA:path.join(home,'AppData','Local'),XDG_CONFIG_HOME:path.join(home,'.config'),MCPTOAI_ACTIVITY_LOG:'0',...(process.env.PYTHON_KEYRING_BACKEND?{}:{PYTHON_KEYRING_BACKEND:process.platform==='linux'&&!process.env.DBUS_SESSION_BUS_ADDRESS?'keyring.backends.null.Keyring':undefined})},stdio:['pipe','pipe','pipe']});
 const c=child;let buf='';
 const done=new Promise(resolve=>{
  c.stdout.on('data',d=>{buf+=d;const lines=buf.split('\n');buf=lines.pop();for(const l of lines){if(!l.trim())continue;const m=JSON.parse(l);
   // main.js sırası: önce iptal onayı, sonra tarayıcı protokolü, sonra sohbet olayları.
   if(invalidator.handleMessage(m,c))continue;
   if(m.kind==='browser_request')ctx.requested.push(m.tool);
   if(adapter.handle(m,c))continue;
   if(m.kind==='event')events.push(m.event);
   if(m.kind==='turn_done')resolve()}});
 });
 c.stderr.on('data',d=>stderr+=d);
 try{
  c.stdin.write(JSON.stringify({type:'message',session_id:sid,text:messageText,browser_refs:browserRefs,browser_ref_notice:refs.notice(turn),provider:'custom-fixture',model:'fixture',browser_turn_id:turn})+'\n');
  let deadline;try{await Promise.race([done,new Promise((_,rej)=>{deadline=setTimeout(()=>rej(Error('turn timeout; stderr='+stderr.slice(-800))),80000)})])}finally{clearTimeout(deadline)}
  return {events,prompts,invalidations,requests:p.requests,bridge,toAgent,stderr,securityEvents};
 }finally{
  c.stdin.end();await new Promise(r=>{if(c.exitCode!==null||c.signalCode!==null)return r();c.once('exit',r);setTimeout(()=>{c.kill('SIGKILL');r()},5000)});
  p.server.close();if(bridge.context)await bridge.request('stop',{session_id:bridge.sessionId,confirmed:true}).catch(()=>{});bridge.shutdown();
  fs.rmSync(home,{recursive:true,force:true});fs.rmSync(root,{recursive:true,force:true});
 }
}
// example.com'un gerçek görünür metni (köprünün metin çıkarımı başlığı ayrı düğüm vermez).
const PAGE_MARK=/for use in documentation/i;
const PUBLIC='https://example.com/';
const at=b=>({session_id:b.sessionId,revision:b.revision});
const toolMsgs=req=>req.messages.filter(m=>m.role==='tool').map(m=>String(m.content||''));

test('5F-D2.6: open → navigate → snapshot → read through the real chain; page text reaches only Agent RAM',{timeout:120000},async()=>{
 const r=await chain(b=>[
  {tool:'browser_open',args:{channel:'chrome'}},
  ()=>({tool:'browser_navigate',args:{...at(b),user_url_ref:b.registerUserUrl(PUBLIC)}}),
  ()=>({tool:'browser_snapshot',args:at(b)}),
  ()=>({tool:'browser_read_text',args:at(b)}),
  {text:'Summary ready.'}]);
 // Model (Agent RAM) gerçek sayfa içeriğini gördü.
 const seen=r.requests.flatMap(toolMsgs).join('\n');
 assert.match(seen,PAGE_MARK,'the real page text reached the model through the Agent');
 assert.doesNotMatch(seen,/Browser operation failed/,seen.slice(0,400));
 // Desktop'a giden sohbet olayları içeriksiz ve geçicidir; sayfa metni yok.
 assert.doesNotMatch(JSON.stringify(r.events),PAGE_MARK);
 const toolEvents=r.events.filter(e=>e.type==='tool_request'||e.type==='tool_result');
 assert.equal(toolEvents.length,8);
 assert.ok(toolEvents.every(e=>e.ephemeral===true&&e.persist===false));
 assert.ok(r.events.filter(e=>e.type==='tool_request').every(e=>JSON.stringify(e.arguments)==='{}'),'browser args never shown');
 const finals=r.events.filter(e=>e.type==='text'||e.type==='done');
 assert.ok(finals.length&&finals.every(e=>e.ephemeral===true),'the browser-derived answer is ephemeral');
 assert.deepEqual(r.prompts,[],'AUTO rule: no native prompt');
 // Agent'a giden özel protokol yalnızca sözleşme mesajlarıdır.
 assert.ok(r.toAgent.every(m=>['browser_response','browser_authorize','browser_approval_decision','browser_context_invalidate'].includes(m.type)));
 assert.doesNotMatch(r.stderr,PAGE_MARK);
});

test('5F-D2.6: CONFIRM rule asks the single native prompt once per operation; a refusal never reaches Chromium',{timeout:120000},async()=>{
 const asked=[];
 const r=await chain(b=>[
  {tool:'browser_open',args:{channel:'chrome'}},
  {text:'stopped'}],{rule:'confirm',confirm:async q=>{asked.push(q.tool);return false}});
 assert.deepEqual(r.prompts,['browser_open'],'exactly one native prompt, no chat-level approval');
 assert.equal(r.bridge.context,null,'refused open never launched Chromium');
 assert.ok(!r.events.some(e=>e.type==='approval_required'),'no renderer/chat approval');
 assert.match(r.requests.flatMap(toolMsgs).join('\n'),/Browser operation failed: policy_denied/);
});

test('5F-D2.6: browser_close ends the browser context; the turn ends without page content',{timeout:120000},async()=>{
 const r=await chain(b=>[
  {tool:'browser_open',args:{channel:'chrome'}},
  ()=>({tool:'browser_navigate',args:{...at(b),user_url_ref:b.registerUserUrl(PUBLIC)}}),
  ()=>({tool:'browser_snapshot',args:at(b)}),
  ()=>({tool:'browser_close',args:at(b)}),
  {text:'never delivered'}]);
 assert.equal(r.bridge.context,null,'the browser really closed');
 assert.ok(r.invalidations.includes('session_closed'));
 // İptal mesajını AgentContextInvalidator doğrudan alt sürece yazar; Agent'ın gerçekten iptal
 // ettiği, turun bitiş nedeninden doğrulanır.
 assert.ok(r.events.some(e=>e.type==='done'&&e.reason==='browser_context_invalidated'),'the Agent cleared its browser context');
 assert.doesNotMatch(JSON.stringify(r.events),PAGE_MARK);
 assert.ok(!r.events.some(e=>e.type==='text'&&/never delivered/.test(e.text||'')),'the context was invalidated; the late reply is discarded');
 const done=r.events.filter(e=>e.type==='done');
 assert.ok(done.length&&done.every(e=>e.ephemeral===true));
});

// Gerçek süreçte tur ortasında kapatılan kapı: sonraki çağrı Agent'tan hiç çıkmaz. Not: "kapı okunduktan
// sonra, dispatch'ten önce" yarış penceresi gerçek süreçte deterministik üretilemez (Agent olay yazımında
// Desktop'ı beklemez); o pencereyi test_browser_model_gate_5fd1.py ve test_browser_local_adapter_5fd2.py
// deterministik olarak sınar (F-D2-01 öncesi kodla başarısız olurlar).
test('mid-turn model gate revocation: the next browser call never leaves the Agent (real chain)',{timeout:120000},async()=>{
 let ctxRef;
 const r=await chain((b,ctx)=>{ctxRef=ctx;return [
  {tool:'browser_open',args:{channel:'chrome'}},
  ()=>({tool:'browser_navigate',args:{...at(b),user_url_ref:b.registerUserUrl(PUBLIC)}}),
  ()=>{ctx.revoke();return {tool:'browser_snapshot',args:at(b)}},
  {text:'after revoke'}]});
 assert.deepEqual(ctxRef.requested,['browser_open','browser_navigate'],'no browser_request after the gate closed');
 const seen=r.requests.flatMap(toolMsgs).join('\n');
 assert.doesNotMatch(seen,PAGE_MARK,'the page was never read');
 // Kapı kapandığında aktif tarayıcı bağlamı temizlenir ve tur, sağlayıcıya yeni istek gitmeden biter:
 // sonraki istek (ret metniyle birlikte) hiç gönderilmez; geç model cevabı teslim edilmez.
 assert.equal(r.requests.length,3,'no model request after the gate closed');
 assert.ok(r.events.some(e=>e.type==='done'&&e.reason==='browser_context_invalidated'),'the Agent cleared its browser context');
 assert.ok(!r.events.some(e=>e.type==='text'&&/after revoke/.test(e.text||'')));
});

test('S3 real Agent → JSONL → Desktop → Chromium: semantic scroll native consent and refusal',{timeout:120000},async()=>{
 let approved=0;
 const r=await chain(b=>[
  {tool:'browser_open',args:{channel:'chrome'}},
  ()=>({tool:'browser_navigate',args:{...at(b),user_url_ref:b.registerUserUrl(PUBLIC)}}),
  ()=>({tool:'browser_snapshot',args:at(b)}),
  ()=>({tool:'browser_scroll',args:{...at(b),direction:'down',amount:1}}),
  ()=>({tool:'browser_scroll',args:{...at(b),direction:'up',amount:1}}),
  {text:'finished'}],{confirm:async q=>q.tool==='browser_scroll'&&++approved===1});
 assert.deepEqual(r.prompts,['browser_scroll','browser_scroll']);
 assert.ok(r.requests[0].tools.some(t=>t.function.name==='browser_scroll'));
 const seen=r.requests.flatMap(toolMsgs);
 assert.ok(seen.some(x=>{try{return JSON.parse(x).ok===true}catch{return false}}));
 assert.ok(seen.some(x=>/Browser operation failed: policy_denied/.test(x)));
 const responses=r.toAgent.filter(m=>m.type==='browser_response');
 assert.equal(responses[3].ok,true);
 assert.equal(responses[4].ok,false);
 assert.ok(r.events.filter(e=>e.type==='tool_request').every(e=>JSON.stringify(e.arguments)==='{}'));
});

test('S3 all six semantic tools through actual Agent and Chromium',{timeout:120000},async()=>{
 const html='<label>Search <input id="search"></label><button type="button" id="go">Run</button><label>Colour <select id="colour"><option value="PRIVATE_RED">Red</option><option value="PRIVATE_BLUE">Blue</option></select></label><div style="height:4000px"></div>';
 const checks=[];
 const r=await chain(b=>{
  const snapshot=()=>({tool:'browser_snapshot',args:at(b)});
  const element=(state,type)=>{const n=state.nodes?.find(n=>n.role==='element'&&n.element_type===type);assert.ok(n,type);return n.element_id};
  const action=(tool,type,extra={})=>state=>({tool,args:{...at(b),element_id:element(state,type),...extra}});
  return [
   {tool:'browser_open',args:{channel:'chrome'}},
   ()=>({tool:'browser_navigate',args:{...at(b),user_url_ref:b.registerUserUrl(PUBLIC)}}),
   async()=>{assert.ok(b.mayReadPage(b.page));await b.page.setContent(html);await b.page.locator('#go').evaluate(e=>e.addEventListener('click',()=>document.body.dataset.clicked='yes'));return snapshot()},
   action('browser_focus','input'),
   async()=>{checks.push(await b.page.evaluate(()=>document.activeElement.id)==='search');return snapshot()},
   action('browser_type','input',{text:'SEMANTIC_TEST_CANARY'}),
   async()=>{checks.push(await b.page.locator('#search').inputValue()==='SEMANTIC_TEST_CANARY');return snapshot()},
   action('browser_clear','input'),
   async()=>{checks.push(await b.page.locator('#search').inputValue()==='');return snapshot()},
   action('browser_click','button'),
   async()=>{checks.push(await b.page.locator('body').getAttribute('data-clicked')==='yes');return snapshot()},
   state=>({tool:'browser_select',args:{...at(b),element_id:element(state,'select'),option_id:state.nodes.find(n=>n.role==='option'&&n.label==='Blue').option_id}}),
   async()=>{checks.push(await b.page.locator('#colour').inputValue()==='PRIVATE_BLUE');return {tool:'browser_scroll',args:{...at(b),direction:'down',amount:1}}},
   async()=>{await b.page.waitForFunction(()=>scrollY>0);checks.push(true);return {text:'finished'}}
  ];
 },{confirm:async()=>true});
 assert.deepEqual(checks,[true,true,true,true,true,true]);
 assert.deepEqual(r.prompts,['browser_focus','browser_type','browser_clear','browser_click','browser_select','browser_scroll']);
 assert.ok(r.toAgent.filter(m=>m.type==='browser_response').every(m=>m.ok===true));
 assert.doesNotMatch(JSON.stringify(r.events),/SEMANTIC_TEST_CANARY|PRIVATE_RED|PRIVATE_BLUE/);
 assert.doesNotMatch(r.stderr,/SEMANTIC_TEST_CANARY|PRIVATE_RED|PRIVATE_BLUE/);
});

test('G9 navigation: issued user URL survives unrelated blocked egress without a navigation warning',{timeout:120000},async()=>{
 const dns=require('node:dns').promises;
 // Freeze public answers once; the product receives only this injected resolver.
 const publicAnswers=await dns.lookup('example.com',{all:true,verbatim:true});
 const lookup=async host=>host==='example.com'?publicAnswers:[{address:'127.0.0.1',family:4}];
 const r=await chain(b=>[
  {tool:'browser_open',args:{channel:'chrome'}},
  async (_,msg)=>{
   const prompt=msg.messages.find(m=>m.role==='system')?.content||'';
   const match=prompt.match(/Current references \(ordered by appearance\): (\[[^\n]*\])/);
   assert.ok(match,'current user URL references reach the model');
   const [issued]=JSON.parse(match[1]);assert.equal(issued.origin,'https://example.com');
   // Exercise the real proxy with a separate blocked background CONNECT.
   const proxy=b.proxy;
   await new Promise((resolve,reject)=>{
    const req=http.request({host:'127.0.0.1',port:proxy.server.address().port,method:'CONNECT',path:'background.example:443',headers:{'Proxy-Authorization':proxy.expectedAuth}});
    req.on('connect',(res,s)=>{s.destroy();try{assert.equal(res.statusCode,403);resolve()}catch(e){reject(e)}});
    req.on('error',reject);req.end();
   });
   return {tool:'browser_navigate',args:{...at(b),user_url_ref:issued.ref}};
  },
  {text:'done'}
 ],{userText:"example.com'a git",lookup,productionArgs:true});
 const seen=r.requests.flatMap(toolMsgs).join('\n');
 assert.doesNotMatch(seen,/Browser operation failed/);
 assert.ok(r.toAgent.some(m=>m.type==='browser_response'&&m.ok===true&&m.result?.origin==='https://example.com'),'navigation succeeds');
 assert.ok(r.securityEvents.some(e=>e.reason==='BROWSER_DESTINATION_BLOCKED'),'blocked egress is audited');
 assert.ok(r.securityEvents.filter(e=>e.reason==='BROWSER_DESTINATION_BLOCKED').every(e=>e.action==='egress'),'background blocks must not be presented as navigation failures');
});
