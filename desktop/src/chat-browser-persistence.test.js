'use strict';
// S1-B gizlilik 5D: yerel sohbette tarayıcı kaynaklı geçici içerik history, bağlam ve
// export'a girmez. Gerçek renderer submit işleyicisi ve gerçek main.js IPC işleyicileri
// sahte bağımlılıklarla (vm) çalıştırılır; Electron penceresi veya Agent başlatılmaz.
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),vm=require('node:vm');
const {EventEmitter}=require('node:events');
const P=require('./chat-browser-persistence');
const CANARY='CANARY_PAGE_TEXT';
const EPH={ephemeral:true,persist:false};
const SID='11111111-2222-3333-4444-555555555555';

test('planTurn: ephemeral turn saves no tool events, no answer, only the fixed notice',()=>{
 const r={ok:true,text:CANARY,events:[{type:'tool_request',name:'browser_snapshot',...EPH},{type:'tool_result',preview:'',...EPH},{type:'text',text:CANARY,...EPH}]};
 const p=P.planTurn({result:r,browserActive:false});
 assert.equal(p.ephemeral,true);assert.equal(p.saveAnswer,false);assert.deepEqual(p.saveableToolEvents,[]);
 assert.equal(p.saveUserBefore,true);assert.equal(p.saveUserAfter,false);assert.equal(p.browserActiveAfter,true);
 assert.equal(p.notice.content,P.BROWSER_NOTICE);assert.doesNotMatch(JSON.stringify(p.notice),/CANARY/);
});
test('planTurn: normal turn is unchanged; invalidated context saves the deferred user message',()=>{
 const normal={ok:true,text:'hi',events:[{type:'tool_request',name:'list_dir'},{type:'tool_result',preview:'a.txt'}]};
 const p=P.planTurn({result:normal,browserActive:false});
 assert.equal(p.ephemeral,false);assert.equal(p.saveAnswer,true);assert.equal(p.saveableToolEvents.length,2);assert.equal(p.notice,null);
 const later=P.planTurn({result:normal,browserActive:true});
 assert.equal(later.saveUserBefore,false);assert.equal(later.saveUserAfter,true);assert.equal(later.browserActiveAfter,false);
 const still=P.planTurn({result:{ok:true,ephemeral:true,events:[]},browserActive:true});
 assert.equal(still.saveUserBefore,false);assert.equal(still.saveUserAfter,false);
});
test('persistableMessages drops ephemeral-marked messages and keeps notices and normal ones',()=>{
 const msgs=[{role:'user',content:'q'},{role:'assistant',content:CANARY,tool_data:EPH},{role:'tool',content:CANARY,ephemeral:true},
  {role:'assistant',content:P.BROWSER_NOTICE,tool_data:{browser_notice:true}},{role:'assistant',content:'normal'}];
 const out=P.persistableMessages(msgs);
 assert.deepEqual(out.map(m=>m.content),['q',P.BROWSER_NOTICE,'normal']);
});

// --- Gerçek renderer submit işleyicisi ---
function el(){return {value:'',disabled:false,textContent:'',dataset:{},children:[],focus(){},appendChild(x){this.children.push(x)},classList:{add(){},remove(){},toggle(){}}}}
function renderer(localChatResults){
 const src=fs.readFileSync(path.join(__dirname,'renderer.js'),'utf8');
 const line=src.split('\n').find(s=>s.startsWith("$('#localChatForm').onsubmit=async e=>{"));
 assert.ok(line,'production submit handler must exist');
 const els=new Map();const $=sel=>{if(!els.has(sel))els.set(sel,el());return els.get(sel)};
 const saved=[],sentContext=[];
 const ctx={$,console,Error,JSON,Array,Set,
  window:{I18N:{lang:'en'},MCPtoAIChatPersistence:P,mcp:{
   addChatMessage:async m=>{if(P.isEphemeralMessage(m))return {ok:false,error:'browser_ephemeral_not_persisted'};saved.push(m);return {ok:true}},
   localChat:async payload=>{sentContext.push(JSON.parse(JSON.stringify(payload.context)));return localChatResults.shift()}}},
  localHistory:[],localFiles:[],syncedContext:[],browserActiveChats:new Set(),activeChatId:SID,
  ensureCloudChat:async()=>SID,chatBubble:()=>({remove(){}}),renderLocalHistory(){},renderLocalAttachments(){},loadCloudChats:async()=>{}};
 vm.createContext(ctx);vm.runInContext(line,ctx);
 const submit=async text=>{$('#localChatInput').value=text;$('#localProvider').value='p';$('#localModel').value='m';$('#localMcp').value='';await $('#localChatForm').onsubmit({preventDefault(){}})};
 return {ctx,saved,sentContext,submit};
}
const browserTurn=()=>({ok:true,ephemeral:true,text:'Summary: '+CANARY,events:[
 {type:'tool_request',id:'evt_0123456789abcdef',name:'browser_snapshot',arguments:{},...EPH},
 {type:'tool_result',id:'evt_0123456789abcdef',name:'browser_snapshot',preview:'',status:'completed',...EPH},
 {type:'text',text:'Summary: '+CANARY,...EPH},{type:'done',...EPH}]});
const normalTurn=(t='normal answer')=>({ok:true,text:t,events:[{type:'tool_request',name:'list_dir',arguments:{path:'/x'}},{type:'tool_result',name:'list_dir',preview:'a.txt'},{type:'text',text:t},{type:'done'}]});

test('renderer: browser turn shows the answer but persists only the user message and a fixed notice',async()=>{
 const h=renderer([browserTurn()]);
 await h.submit('summarize the page');
 const all=JSON.stringify(h.saved);
 assert.doesNotMatch(all,/CANARY|browser_snapshot|evt_/);
 assert.deepEqual(h.saved.map(m=>m.role),['user','assistant']);
 assert.equal(h.saved[1].content,P.BROWSER_NOTICE);
 const shown=h.ctx.localHistory.at(-1);assert.match(shown.content,/CANARY/);assert.match(shown.meta,/Not saved/);
 assert.doesNotMatch(JSON.stringify(h.ctx.syncedContext),/CANARY/);
 assert.ok(h.ctx.browserActiveChats.has(SID));
});
test('renderer: follow-up messages while the browser context is active are not persisted; context resumes after invalidation',async()=>{
 const h=renderer([browserTurn(),browserTurn(),normalTurn('back to normal')]);
 await h.submit('summarize');
 await h.submit('and the second paragraph? CANARY_USER_FOLLOWUP');
 assert.doesNotMatch(JSON.stringify(h.saved),/CANARY/);
 assert.doesNotMatch(JSON.stringify(h.sentContext),/CANARY/,'no browser-derived content is sent back as context');
 assert.match(h.ctx.localHistory.find(m=>/FOLLOWUP/.test(m.content)).meta,/Not saved/);
 await h.submit('new topic');
 assert.equal(h.ctx.browserActiveChats.has(SID),false);
 const roles=h.saved.map(m=>m.role+':'+String(m.content).slice(0,14));
 assert.ok(roles.includes('user:new topic')&&roles.includes('assistant:back to normal'),'deferred user message and normal answer saved in order');
 const iu=roles.indexOf('user:new topic'),ia=roles.indexOf('assistant:back to normal');assert.ok(iu<ia);
});
test('renderer: normal chat behaviour is unchanged (positive control)',async()=>{
 const h=renderer([normalTurn()]);
 await h.submit('hello');
 assert.deepEqual(h.saved.map(m=>m.role),['user','tool','tool','assistant']);
 assert.equal(h.saved[3].content,'normal answer');assert.equal(h.ctx.browserActiveChats.size,0);
 assert.ok(h.ctx.syncedContext.some(m=>m.content==='normal answer'));
});

// --- Gerçek main.js IPC işleyicileri ---
function mainHandlers(){
 const src=fs.readFileSync(path.join(__dirname,'main.js'),'utf8').split('\n');
 const pick=prefix=>{const l=src.find(s=>s.startsWith(prefix));assert.ok(l,prefix);return l};
 const handlers={},agentCalls=[];
 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'mcp-5d-'));
 const ctx={ipcMain:{handle:(n,f)=>{handlers[n]=f}},agentIpc:async a=>{agentCalls.push(a);return {ok:true}},require:n=>n==='./chat-browser-persistence'?P:require(n),
  fs,path,app:{getPath:()=>tmp},dialog:{showSaveDialog:async o=>({canceled:false,filePath:o.defaultPath})},String,Array,JSON,Object,Date};
 vm.createContext(ctx);
 vm.runInContext(pick("ipcMain.handle('chat:cloud-add-message'"),ctx);
 vm.runInContext(pick("ipcMain.handle('chat:export'"),ctx);
 return {handlers,agentCalls,tmp};
}
test('main: history IPC refuses ephemeral-marked messages before reaching the Agent',async()=>{
 const m=mainHandlers();
 for(const v of [{session_id:SID,role:'assistant',content:CANARY,tool_data:EPH},{session_id:SID,role:'tool',content:CANARY,ephemeral:true},{session_id:SID,role:'tool',content:CANARY,tool_data:{persist:false}}]){
  const r=await m.handlers['chat:cloud-add-message'](null,v);assert.equal(r.ok,false);assert.equal(r.error,'browser_ephemeral_not_persisted');
 }
 assert.equal(m.agentCalls.length,0);
 const ok=await m.handlers['chat:cloud-add-message'](null,{session_id:SID,role:'assistant',content:'normal'});
 assert.equal(ok.ok,true);assert.equal(m.agentCalls.length,1);
});
test('main: JSON and TXT export drop ephemeral-marked messages and keep the rest',async()=>{
 const m=mainHandlers();
 const messages=[{role:'user',content:'q'},{role:'assistant',content:CANARY,tool_data:EPH},{role:'assistant',content:P.BROWSER_NOTICE,tool_data:{browser_notice:true}},{role:'assistant',content:'normal'}];
 for(const format of ['json','txt']){
  const r=await m.handlers['chat:export'](null,{format,title:'t-'+format,messages});
  assert.equal(r.ok,true,r.error);const out=fs.readFileSync(r.path,'utf8');
  assert.doesNotMatch(out,/CANARY/);assert.match(out,/normal/);assert.match(out,/not saved/);
 }
 fs.rmSync(m.tmp,{recursive:true,force:true});
});
test('main: local chat result carries ephemeral:true when any event is temporary',async()=>{
 const src=fs.readFileSync(path.join(__dirname,'main.js'),'utf8');
 const line=src.split('\n').find(s=>s.startsWith('function ensureDesktopChat(){'));
 const child=new EventEmitter();child.stdout=new EventEmitter();child.stdin={write(){}};child.killed=false;
 const waiters=new Map();
 const ctx={desktopChatProcess:null,browserTurnRefs:new (require("./browser-turn-refs").TurnReferences)(),localBrowserAdapter:new (require("./browser-local-adapter").LocalBrowserAdapter)({current:()=>false}),desktopChatBuffer:'',desktopChatWaiters:waiters,agentExecutable:()=>({cmd:'x',prefix:[],cwd:'.'}),
  BrowserWindow:{getAllWindows:()=>[]},rememberApproval(){},require:n=>n==='./hidden-child-process'?{spawn:()=>child}:require(n),
  // 5F-C: üretimdeki iptal göndericisinin gerçek örneği (stub değil).
  agentContextInvalidator:new (require('./browser-context-invalidation').AgentContextInvalidator)({getChild:()=>child,killChild(){}})};
 vm.createContext(ctx);vm.runInContext(line+'\nensureDesktopChat();',ctx);
 const run=async events=>{let done;const p=new Promise(r=>done=r);waiters.set('s',{resolve:done,text:'',events:[]});
  for(const event of events)child.stdout.emit('data',Buffer.from(JSON.stringify({kind:'event',session_id:'s',event})+'\n'));
  child.stdout.emit('data',Buffer.from(JSON.stringify({kind:'turn_done',session_id:'s'})+'\n'));return p};
 assert.equal((await run([{type:'text',text:'x',...EPH}])).ephemeral,true);
 assert.equal((await run([{type:'text',text:'x'}])).ephemeral,false);
});

// Codex 5D bulgusu (önce başarısız regresyon olarak yeniden üretildi)
test('renderer: a failed browser turn (ok:false, ephemeral) still marks the chat; the follow-up is not persisted',async()=>{
 const failed={ok:false,ephemeral:true,error:'Provider failed',events:[{type:'tool_request',name:'browser_snapshot',...EPH},{type:'error',message:'Provider failed',...EPH}]};
 const h=renderer([failed,browserTurn()]);
 await h.submit('summarize the page');
 assert.ok(h.ctx.browserActiveChats.has(SID),'failed ephemeral turn keeps the browser context state');
 await h.submit('CANARY_FOLLOWUP_AFTER_FAILED_BROWSER_TURN');
 assert.doesNotMatch(JSON.stringify(h.saved),/CANARY_FOLLOWUP_AFTER_FAILED_BROWSER_TURN/);
 assert.doesNotMatch(JSON.stringify(h.sentContext),/CANARY_FOLLOWUP_AFTER_FAILED_BROWSER_TURN/);
});
test('renderer: a failed normal turn does not clear an active browser context',async()=>{
 const h=renderer([browserTurn(),{ok:false,error:'Provider failed',events:[{type:'error',message:'Provider failed'}]},browserTurn()]);
 await h.submit('summarize');await h.submit('retry');
 assert.ok(h.ctx.browserActiveChats.has(SID));
 await h.submit('CANARY_AFTER_NONEPHEMERAL_ERROR');
 assert.doesNotMatch(JSON.stringify(h.saved),/CANARY_AFTER_NONEPHEMERAL_ERROR/);
});

// 5F-F/G sahip kararı 2: geçici (tarayıcı kaynaklı) cevaplar dış URL'leri otomatik yüklemez.
function fakeDocument(){
 const made=[];
 const node=tag=>{const n={tagName:tag,children:[],className:'',textContent:'',appendChild(x){this.children.push(x);return x},set src(v){this._src=v;made.push(v)},get src(){return this._src}};return n};
 return {made,document:{createElement:node,createTextNode:t=>({text:t})}};
}
function renderedBubble(text,opts){
 const src=fs.readFileSync(path.join(__dirname,'renderer.js'),'utf8').split('\n');
 const pick=prefix=>{const l=src.find(s=>s.startsWith(prefix));assert.ok(l,prefix);return l};
 const {made,document}=fakeDocument();
 const ctx={document,String,navigator:{clipboard:{writeText(){}}},openImageLightbox(){}};
 vm.createContext(ctx);
 vm.runInContext(pick('function renderAssistantContent(')+'\n'+pick('function chatBubble('),ctx);
 ctx.chatBubble('assistant',text,'',[],opts);
 return made;
}
test('renderer: an ephemeral browser-derived answer never auto-loads an external image URL',()=>{
 const url='https://replicate.delivery/pbxt/'+CANARY+'/out.png';
 assert.deepEqual(renderedBubble('Here: '+url,{ephemeral:true}),[],'no request without a user action');
 assert.deepEqual(renderedBubble('Here: '+url),[url],'normal persistent answers are unchanged');
});
test('renderer: ephemeral answers are marked in local history and rendered as ephemeral',async()=>{
 const h=renderer([browserTurn()]);
 await h.submit('summarize the page');
 assert.equal(h.ctx.localHistory.at(-1).ephemeral,true);
 const src=fs.readFileSync(path.join(__dirname,'renderer.js'),'utf8');
 assert.match(src.split('\n').find(s=>s.startsWith('function renderLocalHistory(')),/chatBubble\(m\.role,m\.content,m\.meta\|\|'',m\.images\|\|\[\],\{ephemeral:m\.ephemeral===true\}\)/);
});

// 5F-F/G sahip kararı 3: iptal sonrası ekrandaki geçici cevap kalır, "bağlam sona erdi" notu alır; hiçbir şey kaydedilmez.
test('main: browser context invalidation notifies the renderer with a fixed reason code only',async()=>{
 const src=fs.readFileSync(path.join(__dirname,'main.js'),'utf8').split('\n');
 const line=src.find(s=>s.startsWith('invalidateAgentBrowserContext=reason=>'));assert.ok(line);
 const sent=[],calls=[];
 const win={isDestroyed:()=>false,webContents:{send:(c,v)=>sent.push([c,v])}};
 const ctx={browserTurnRefs:new (require("./browser-turn-refs").TurnReferences)(),localBrowserAdapter:{invalidate:()=>calls.push('adapter')},agentContextInvalidator:{invalidate:r=>{calls.push('agent:'+r);return Promise.resolve({ok:true})}},
  BrowserWindow:{getAllWindows:()=>[win,{isDestroyed:()=>true,webContents:{send(){throw Error('destroyed window')}}}]},require:n=>require(n==='./browser-context-invalidation'?'./browser-context-invalidation':n),String};
 vm.createContext(ctx);vm.runInContext(line,ctx);
 await ctx.invalidateAgentBrowserContext('takeover');
 await ctx.invalidateAgentBrowserContext('https://example.com/?q='+CANARY);
 assert.deepEqual(JSON.parse(JSON.stringify(sent)),[['browser-local:context-ended',{reason:'takeover'}],['browser-local:context-ended',{reason:'user_cleared'}]]);
 assert.deepEqual(calls,['adapter','agent:takeover','adapter','agent:https://example.com/?q='+CANARY]);
});
test('preload exposes only a context-ended listener (no payload beyond the reason)',()=>{
 const src=fs.readFileSync(path.join(__dirname,'preload.js'),'utf8');
 assert.match(src,/onBrowserContextEnded:fn=>ipcRenderer\.on\('browser-local:context-ended',\(_,e\)=>fn\(\{reason:String\(e\?\.reason\|\|''\)\}\)\)/);
});
test('renderer: context-ended marks transient answers on screen; nothing is saved, normal entries unchanged',async()=>{
 const h=renderer([normalTurn('kept'),browserTurn()]);
 let listener=null;h.ctx.window.mcp.onBrowserContextEnded=fn=>{listener=fn};
 const src=fs.readFileSync(path.join(__dirname,'renderer.js'),'utf8').split('\n');
 const line=src.find(s=>s.startsWith('window.mcp.onBrowserContextEnded?.('));assert.ok(line,'production listener');
 let renders=0;h.ctx.renderLocalHistory=()=>{renders++};
 vm.runInContext(line,h.ctx);assert.equal(typeof listener,'function');
 await h.submit('hello');await h.submit('summarize');
 const savedBefore=h.saved.length;renders=0;
 listener({reason:'takeover'});listener({reason:'takeover'});
 const eph=h.ctx.localHistory.filter(m=>m.ephemeral===true);
 assert.equal(eph.length,1);assert.equal(eph[0].contextEnded,true);
 assert.ok(eph[0].content.includes(CANARY),'the answer stays visible');
 assert.equal(eph[0].meta.split(P.CONTEXT_ENDED_LABEL).length,2,'label added once');
 assert.ok(h.ctx.localHistory.filter(m=>m.ephemeral!==true).every(m=>!String(m.meta||'').includes(P.CONTEXT_ENDED_LABEL)));
 assert.equal(h.saved.length,savedBefore,'nothing is persisted');assert.equal(renders,1);
});
