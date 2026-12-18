'use strict';
const netGuard=require('./net-guard.cjs'); // Test ağ koruması: production host'larına bağlantı testi başarısız sayar.
// S1-B gizlilik 5F-F: uzun ömürlü gerçek canary harness'ı.
//
// Gerçek olanlar: Python Agent child'ları (desktop-chat-jsonl ve geçmiş için cloud-ipc-jsonl), yerel
// SQLite geçmişi, Agent ve Desktop log yazıcıları, Desktop tarayıcı güvenlik Activity yazıcısı,
// BrowserLocalBridge + ürün proxy'si + Chromium, ve main.js / renderer.js'teki ÜRETİM satırları
// (vm ile, değiştirilmeden yüklenir: ensureDesktopChat, chat:local, chat:cloud-*, chat:export,
// LocalBrowserAdapter ve AgentContextInvalidator kurulumu; renderer submit, chatBubble, export).
//
// Test ikameleri (bu harness bunları DOĞRULAMAZ; ayrı kabul kapsamıdır):
//  - Electron: ipcMain, dialog, BrowserWindow, app. webContents.send() aynı süreçte renderer'ın preload
//    dinleyicisine (onBrowserContextEnded biçimiyle) iletilir; gerçek Electron IPC teslimi doğrulanmaz.
//  - Native onay penceresi: sayaçlı "Allow once".
//  - Chromium başlatıcısı: headless, pinned chromium kanalı (bridge yapılandırması main.js'ten).
//  - browserHeartbeat: live()=true, managedPolicy()='absent' (gerçek heartbeat ve yönetilen politika test edilmez).
//  - agentExecutable(): test Python'u (paketli Agent çözümlemesi test edilmez).
//  - Renderer yardımcıları: loadCloudChats, loadLocalChatModels, renderLocalAttachments, historyIsLocal,
//    updateLocalScrollBottom, requestAnimationFrame, showInfo; sahte DOM (yalnızca <img src> isteklerini kaydeder).
//    Sohbet değiştirme üretimdeki newUnifiedChat / openCloudChat satırlarıyla yapılır.
//  - Kontrollü OpenAI uyumlu sağlayıcı.
// Uygulama yeniden başlatma/geri yükleme ve gerçek Electron userData bu sürümde kapsanmaz.
// Ürün ağ güvenliği atlanmaz: sayfa ürün yoluyla doğrulanmış bir public origin'e gider; canary'ler o
// sayfanın DOM'una yerleştirilir. Chromium'un adanmış profili (browser-automation/) sahip kararıyla
// ayrı kapsamdır: sohbet kalıcılığı taramasından ayrılır ve ayrı raporlanır.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http'),crypto=require('node:crypto'),vm=require('node:vm');
const {createRequire}=require('node:module');
const {chromium}=require('playwright-core');
const SRC=path.join(__dirname,'..','..','src');
const AGENT_DIR=path.join(__dirname,'..','..','..','device-agent');
const PYTHON=process.env.MCPTOAI_TEST_PYTHON||'python3';
const P=require(path.join(SRC,'chat-browser-persistence'));

// Çalışma başına rastgele, sınıflandırılmış canary'ler (fixture kaynağındaki sabit metin sızıntı sanılmaz).
function canaries(){
 const r=n=>n+crypto.randomBytes(8).toString('hex').toUpperCase();
 return {PAGE:r('PONEPAGE'),ANSWER:r('PONEANSWER'),ANSWER2:r('PONEANSWERB'),URL:r('PZEROURL'),FIELD:r('PZEROFIELD'),
  FOLLOWUP:r('PONEFOLLOWUP'),NORMAL:r('NORMALUSER'),NORMAL_ANSWER:r('NORMALANSWER'),NORMAL_AFTER:r('NORMALAFTER')};
}

// Kontrollü sağlayıcı: her istekte sıradaki adım (async olabilir) son araç sonucuyla kurulur.
function provider(){
 const requests=[],plan=[];let i=0;
 const server=http.createServer((req,res)=>{let body='';req.on('data',c=>body+=c);req.on('end',async()=>{
  const msg=JSON.parse(body);requests.push(msg);
  const lastTool=[...msg.messages].reverse().find(m=>m.role==='tool');
  let state={};try{state=JSON.parse(lastTool?.content||'{}')}catch{}
  const step=plan[i++]||{text:'done'};
  const call=typeof step==='function'?await step(state,msg):step;
  // Sağlayıcı hatası (ör. isteği hata mesajında geri yansıtan sağlayıcı): ham HTTP durum ve gövde.
  if(call.http){res.statusCode=call.http.status;res.setHeader('content-type','application/json');res.end(JSON.stringify(call.http.body));return}
  const out=call.tool?{role:'assistant',content:null,tool_calls:[{id:'call_'+i,type:'function',function:{name:call.tool,arguments:JSON.stringify(call.args)}}]}:{role:'assistant',content:call.text};
  res.setHeader('content-type','application/json');
  res.end(JSON.stringify({id:'x',object:'chat.completion',created:0,model:'fixture',choices:[{index:0,message:out,finish_reason:call.tool?'tool_calls':'stop'}]}));
 })});
 // queue(): yeni turun adımları. Önceki turdan kullanılmamış adımlar (ör. iptal edilen turun cevabı) düşürülür ve
 // sayısı döner; böylece bir sonraki tur yanlış adımı tüketmez ve iptal edilen cevabın hiç istenmediği kanıtlanır.
 const queue=(...steps)=>{const dropped=plan.length-i;plan.length=i;plan.push(...steps);return dropped};
 return new Promise(r=>server.listen(0,'127.0.0.1',()=>r({server,requests,plan,queue,port:server.address().port})));
}

function lines(file){return fs.readFileSync(path.join(SRC,file),'utf8').split('\n')}
function at(src,prefix,from=0){const i=src.findIndex((s,k)=>k>=from&&s.startsWith(prefix));if(i<0)throw Error('missing production line: '+prefix);return i}
const one=(src,prefix)=>src[at(src,prefix)];
const range=(src,start,end,extra=0)=>{const a=at(src,start);return src.slice(a,at(src,end,a)+1+extra).join('\n')};

// Production main.js satırları, sahte Electron ve gerçek bağımlılıklarla tek bir vm bağlamında.
function loadMain({home,configRoot,downloads,agentEnv,prompts,confirm,stderrFile}){
 const main=lines('main.js');
 const realRequire=createRequire(path.join(SRC,'main.js'));
 const hidden=realRequire('./hidden-child-process');
 const withEnv=o=>({...(o||{}),env:agentEnv});
 const children=[];
 // Ürün Agent stderr'ini okumaz; burada dosyaya da yazılır (daha sıkı tarama, dolan pipe da önlenir).
 const shim={spawn:(c,a,o)=>{const ch=hidden.spawn(c,a,withEnv(o));children.push(ch);ch.stderr?.on('data',d=>fs.appendFileSync(stderrFile,d));return ch},spawnSync:(c,a,o)=>hidden.spawnSync(c,a,withEnv(o))};
 const req=n=>n==='./hidden-child-process'?{...hidden,...shim}:realRequire(n);
 const {BrowserLocalBridge:RealBridge}=realRequire('./browser-local-bridge');
 // Tek fark: Chromium başlatıcısı (headless pinned chromium). Bridge yapılandırması main.js'ten gelir.
 class BrowserLocalBridge extends RealBridge{constructor(o){super({...o,playwright:{chromium:{launchPersistentContext:(dir,opts)=>chromium.launchPersistentContext(dir,{...opts,channel:'chromium',headless:true,args:netGuard.chromiumArgs(opts?.args)})}}})}}
 const handlers={},listeners={},sent=[];
 const on=(channel,fn)=>{(listeners[channel]||=[]).push(fn)};
 // Gerçek trustedSiwcSender() denetimini geçen pencere: ana çerçeve uygulamanın index.html dosyası.
 const webContents={send:(c,v)=>{sent.push([c,JSON.parse(JSON.stringify(v))]);for(const fn of listeners[c]||[])fn(JSON.parse(JSON.stringify(v)))},
  mainFrame:{url:require('node:url').pathToFileURL(path.join(SRC,'index.html')).href}};
 const win={isDestroyed:()=>false,isFocused:()=>true,webContents};
 const event={sender:webContents,senderFrame:webContents.mainFrame};
 const ctx={__dirname:SRC,require:req,process,Buffer,URL,URLSearchParams,setTimeout,clearTimeout,setImmediate,setInterval,clearInterval,console,JSON,String,Number,Object,Array,Map,Set,Promise,Error,Date,Math,RegExp,
  fs,path,os:{...os,homedir:()=>home},configRoot,configPath:path.join(configRoot,'mcp-tools.json'),
  app:{isPackaged:false,getPath:()=>downloads,getVersion:()=>'0.0.0-test'},
  dialog:{showMessageBox:async(w,o)=>{prompts.push(o.message);return {response:(await confirm(o))?1:0}},showSaveDialog:async o=>({canceled:false,filePath:o.defaultPath})},
  BrowserWindow:{getAllWindows:()=>[win]},ipcMain:{handle:(n,f)=>{handlers[n]=f}},
  agentExecutable:()=>({cmd:PYTHON,prefix:['-m','mcptoai_agent'],cwd:AGENT_DIR}),spawnSync:shim.spawnSync,
  browserHeartbeat:{managedPolicy:()=> 'absent',live:()=>true},BrowserLocalBridge,
  BrowserPermissionStore:realRequire('./browser-permission').BrowserPermissionStore,
  browserSecurityActivity:realRequire('./browser-security-activity'),showNativeActionApproval:()=>{}};
 vm.createContext(ctx);
 const code=[
  range(main,'const {createDesktopLogger}','function handoverLog'),
  range(main,'function trustedSiwcSender(event){','}'),
  one(main,'const browserPermission='),one(main,'const browserModelPermission='),
  range(main,'const localBrowserBridge=','}});'),
  range(main,'let desktopChatProcess=null','function ensureDesktopChat(){'),
  one(main,'const APPROVAL_TTL_MS='),one(main,'const pendingChatApprovals='),one(main,'function rememberApproval('),
  range(main,'let cloudIpcProcess=null','function agentIpc(request){',3),
  ...["ipcMain.handle('chat:local'","ipcMain.handle('chat:cancel'","ipcMain.handle('chat:cloud-list'","ipcMain.handle('chat:cloud-get'",
   "ipcMain.handle('chat:cloud-create'","ipcMain.handle('chat:cloud-add-message'","ipcMain.handle('chat:export'"].map(p=>one(main,p)),
  // Kullanıcının takeover/stop ve tarayıcı Off istekleri: gerçek IPC işleyicileri.
  range(main,"ipcMain.handle('browser-local:action'",'});'),range(main,"ipcMain.handle('browser-permission:request'",'});'),
  '({agentIpc,bridge:localBrowserBridge,adapter:localBrowserAdapter,invalidator:agentContextInvalidator,invalidate:r=>invalidateAgentBrowserContext(r),'+
  'chatChild:()=>desktopChatProcess,ipcChild:()=>cloudIpcProcess,retire:c=>retireDesktopChat(c),logDir:desktopLogger.dir})'];
 const api=vm.runInContext(code.join('\n'),ctx,{filename:'main.js(production lines)'});
 return {...api,handlers,children,event,sent,on};
}

// Sahte DOM: yalnızca oluşturulan öğeleri ve <img src> isteklerini kaydeder.
function fakeDom(){
 const images=[];
 const node=tag=>({tagName:tag,children:[],className:'',textContent:'',innerHTML:'',dataset:{},style:{},value:'',disabled:false,scrollTop:0,scrollHeight:0,
  appendChild(x){this.children.push(x);return x},remove(){},focus(){},classList:{add(){},remove(){},toggle(){}},
  set src(v){this._src=v;images.push(v)},get src(){return this._src}});
 const els=new Map();
 return {images,$:sel=>{if(!els.has(sel))els.set(sel,node('div'));return els.get(sel)},document:{createElement:node,createTextNode:t=>({text:t})}};
}

// Production renderer.js satırları: submit işleyicisi, chatBubble/renderAssistantContent, renderLocalHistory,
// ensureCloudChat ve exportCloudChat. window.mcp çağrıları main.js işleyicilerine bağlanır (preload gibi).
function loadRenderer(m,{sentContexts}){
 const src=lines('renderer.js');
 const dom=fakeDom();
 const mcp={
  localChat:async payload=>{sentContexts.push(JSON.parse(JSON.stringify(payload.context||[])));return m.handlers['chat:local'](m.event,payload)},
  addChatMessage:v=>m.handlers['chat:cloud-add-message'](null,v),createChat:v=>m.handlers['chat:cloud-create'](null,v),
  cloudChat:id=>m.handlers['chat:cloud-get'](null,id),exportChat:v=>m.handlers['chat:export'](null,v),
  onBrowserContextEnded:fn=>m.on('browser-local:context-ended',e=>fn({reason:String(e?.reason||'')}))};
 dom.document.querySelectorAll=()=>[];
 const ctx={$:dom.$,document:dom.document,console,Error,JSON,Array,Set,String,Object,Promise,
  window:{I18N:{lang:'en'},MCPtoAIChatPersistence:P,mcp},navigator:{clipboard:{writeText:async()=>{throw Error('no automatic clipboard writes')}}},
  requestAnimationFrame:f=>f(),updateLocalScrollBottom(){},historyIsLocal:()=>true,openImageLightbox(){},showInfo(t,d){throw Error(t+': '+d)},loadLocalChatModels:async()=>{},
  localHistory:[],localFiles:[],syncedContext:[],browserActiveChats:new Set(),activeChatId:null,
  renderLocalAttachments(){},loadCloudChats:async()=>{}};
 vm.createContext(ctx);
 vm.runInContext([one(src,'function renderAssistantContent('),one(src,'function chatBubble('),one(src,'function renderLocalHistory('),
  one(src,'async function ensureCloudChat('),one(src,'async function exportCloudChat('),one(src,"$('#localChatForm').onsubmit=async e=>{"),
  one(src,'async function newUnifiedChat('),one(src,'async function openCloudChat('),one(src,'window.mcp.onBrowserContextEnded?.(')].join('\n'),ctx,{filename:'renderer.js(production lines)'});
 const submit=async(text,{model='fixture'}={})=>{dom.$('#localChatInput').value=text;dom.$('#localProvider').value='custom-fixture';dom.$('#localModel').value=model;dom.$('#localMcp').value='';
  await dom.$('#localChatForm').onsubmit({preventDefault(){}})};
 return {ctx,dom,submit,newChat:()=>vm.runInContext('newUnifiedChat()',ctx),openChat:id=>vm.runInContext(`openCloudChat({id:${JSON.stringify(id)}})`,ctx),
  chatId:()=>vm.runInContext('activeChatId',ctx),exportChat:format=>vm.runInContext(`exportCloudChat({id:activeChatId,title:'canary-'+${JSON.stringify(format)}},${JSON.stringify(format)})`,ctx)};
}

// F-F02: listelenemeyen dizin (kök dahil) de tarama hatasıdır; eksik tarama başarı sayılmaz.
// Hariç tutulan yollar (izinli kapsam dışı, ör. Chromium profili) hata değildir ve hiç gezilmez.
function walk(dir,out,errors,exclude){
 if(exclude.some(x=>dir===x||dir.startsWith(x+path.sep)))return out;
 let entries;try{entries=fs.readdirSync(dir,{withFileTypes:true})}catch(e){errors.push({path:dir,kind:'directory',code:e.code});return out}
 for(const e of entries){const p=path.join(dir,e.name);if(e.isSymbolicLink())continue;
  if(e.isDirectory())walk(p,out,errors,exclude);else if(e.isFile()){if(!exclude.some(x=>p===x||p.startsWith(x+path.sep)))out.push(p)}
  else errors.push({path:p,kind:'special',code:'NOT_REGULAR'})}
 return out}

// Kalıcı yüzey taraması: verilen köklerdeki tüm dosyaların ham baytları (SQLite, -wal/-journal dahil).
// Okunamayan dosyalar ayrıca raporlanır (S01): sessizce atlanmaz.
function scan(roots,needles,{exclude=[]}={}){
 const hits={},unreadable=[];for(const k of Object.keys(needles))hits[k]=[];
 const files=roots.flatMap(r=>walk(r,[],unreadable,exclude));
 for(const f of files){let b;try{b=fs.readFileSync(f)}catch(e){unreadable.push({path:f,kind:'file',code:e.code});continue}
  for(const [k,v] of Object.entries(needles))if(v&&b.includes(Buffer.from(v,'utf8')))hits[k].push(f)}
 return {files,hits,unreadable};
}

// reuse: önceki (durdurulmuş, temizlenmemiş) harness'ın HOME'u ile "uygulamayı yeniden başlat": yeni main/renderer
// durumu, yeni Agent süreçleri, aynı kalıcı depolar (SQLite, loglar, Activity, ayarlar). Yalnızca sağlayıcı portu yenilenir.
async function start({confirm=async()=>true,rule='auto',historyProvider='local',reuse=null}={}){
 const home=reuse?reuse.home:fs.mkdtempSync(path.join(os.tmpdir(),'mcp-5ff-home-'));
 const downloads=reuse?reuse.downloads:fs.mkdtempSync(path.join(os.tmpdir(),'mcp-5ff-dl-'));
 const configRoot=process.platform==='win32'?path.join(home,'AppData','Roaming','MCPtoAI'):path.join(home,'.config','mcptoai');fs.mkdirSync(configRoot,{recursive:true,mode:0o700});fs.chmodSync(configRoot,0o700);
 const p=await provider();
 fs.writeFileSync(path.join(configRoot,'settings.json'),JSON.stringify({provider:'custom-fixture',model:'fixture',history_provider:historyProvider,
  custom_providers:{'custom-fixture':{name:'Fixture',base_url:`http://127.0.0.1:${p.port}/v1`,key:false}}}));
 // Model araç kaydı kapısı yalnızca bu izole HOME'da açılır.
 const modelStore=new (require('../../src/browser-permission').BrowserPermissionStore)(configRoot,{model:true});await modelStore.requestLocalEnable({trusted:()=>true,confirm:async()=>true});
 const tools={};for(const t of ['browser_open','browser_navigate','browser_snapshot','browser_read_text','browser_tabs','browser_request_takeover','browser_close'])tools[t]=rule;
 fs.writeFileSync(path.join(configRoot,'mcp-tools.json'),JSON.stringify({tools,permission_generation:1}));
 // Desktop tarayıcı izni (tek yazıcının biçimi: 0600, desktop kaynaklı).
 const browserStore=new (require('../../src/browser-permission').BrowserPermissionStore)(configRoot);
 if(!browserStore.read().enabled)await browserStore.requestLocalEnable({trusted:()=>true,confirm:async()=>true});
 const agentEnv={...process.env,HOME:home,USERPROFILE:home,APPDATA:path.join(home,'AppData','Roaming'),LOCALAPPDATA:path.join(home,'AppData','Local'),XDG_CONFIG_HOME:path.join(home,'.config'),
  ...(process.env.PYTHON_KEYRING_BACKEND?{}:process.platform==='linux'&&!process.env.DBUS_SESSION_BUS_ADDRESS?{PYTHON_KEYRING_BACKEND:'keyring.backends.null.Keyring'}:{})};
 delete agentEnv.MCPTOAI_ACTIVITY_LOG;
 const prompts=[],sentContexts=[];
 const stderrFile=path.join(home,'agent-stderr.log');
 const m=loadMain({home,configRoot,downloads,agentEnv,prompts,confirm,stderrFile});
 const r=loadRenderer(m,{sentContexts});
 const stop=async()=>{
  for(const c of m.children){try{c.stdin?.end()}catch{}}
  // S03: tarama öncesi her süreç gerçekten çıkmış olmalı (SIGKILL sonrası da exit beklenir).
  const exited=c=>c.exitCode!==null||c.signalCode!==null;
  const waitExit=(c,ms)=>exited(c)?Promise.resolve(true):new Promise(res=>{const t=setTimeout(()=>res(exited(c)),ms);c.once('exit',()=>{clearTimeout(t);res(true)})});
  await Promise.all(m.children.map(async c=>{if(await waitExit(c,5000))return;try{c.kill('SIGKILL')}catch{}if(!await waitExit(c,5000))throw Error('agent child did not exit before the scan')}));
  p.server.close();
  if(m.bridge.context)await m.bridge.request('stop',{session_id:m.bridge.sessionId,confirmed:true}).catch(()=>{});
  m.bridge.shutdown();
 };
 const cleanup=()=>{fs.rmSync(home,{recursive:true,force:true});fs.rmSync(downloads,{recursive:true,force:true})};
 return {home,downloads,configRoot,provider:p,main:m,renderer:r,prompts,sentContexts,stop,cleanup,stderrFile,
  roots:()=>[home,downloads],profileDir:path.join(configRoot,'browser-automation'),
  // Sohbet kalıcılık yüzeyleri (Chromium profili hariç) ve Chromium profili ayrı ayrı.
  scan:needles=>scan([home,downloads],needles,{exclude:[path.join(configRoot,'browser-automation')]}),
  scanProfile:needles=>scan([path.join(configRoot,'browser-automation')],needles)};
}

// The controlled provider obtains the reference from the actual private prompt,
// never from a bridge test-only registrar or a raw destination argument.
function issuedRef(msg){
 const marker='Current references (ordered by appearance): ';
 const sys=msg.messages.find(m=>m.role==='system');
 const line=String(sys?.content||'').split('\n').find(x=>x.includes(marker));
 if(!line)throw Error('Missing current-turn reference metadata');
 const refs=JSON.parse(line.split(marker)[1]);
 if(refs.length!==1||!(/^[a-f0-9]{32}$/.test(refs[0].ref)))throw Error('Invalid current-turn reference metadata');
 return refs[0].ref;
}
const ref=b=>({session_id:b.sessionId,revision:b.revision});
const toolMessages=req=>req.messages.filter(m=>m.role==='tool').map(m=>String(m.content||''));
module.exports={canaries,start,scan,ref,issuedRef,toolMessages,P};
