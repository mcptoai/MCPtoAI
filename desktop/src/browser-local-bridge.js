'use strict';
// Electron-main-only controller. The sole listener is the dedicated egress proxy;
// exposes NO model-facing tool and does NOT spawn a Python/Node Agent worker.
// The Desktop main process is the sole owner of the Playwright controller.
const path=require('node:path');
const {BrowserReadSession}=require('./browser-read-session');
const {produceSnapshot}=require('./browser-snapshot-producer');
const {SEMANTIC_TOOLS,validSemanticArguments}=require('./browser-semantic-contract');
const {executeSemantic}=require('./browser-semantic-executor');
const fs=require('node:fs');
const crypto=require('node:crypto');
const {parsedHttps,parsedManualHttps}=require('./browser-navigation-policy');
const {BrowserEgressProxy}=require('./browser-egress-proxy');
const {prepareWebRTCProfile,verifyWebRTCProfile,installWebRTCGuard,probeWebRTC,ERROR:WEBRTC_ERROR}=require('./browser-webrtc-policy');
const ALLOWED=new Set(['start','status','takeover','handback','stop','sessions','clear-profile','close-site-session']);
const HIDDEN_CONTEXT={headless:false,acceptDownloads:false,permissions:[],serviceWorkers:'block',chromiumSandbox:true,
  ignoreDefaultArgs:['--password-store=basic','--use-mock-keychain','--no-sandbox']};
function profileDir(configRoot,channel){
  if(!['chrome','msedge'].includes(channel))throw Error('browser_unavailable');
  const root=path.resolve(configRoot);
  if(!path.isAbsolute(root))throw Error('invalid_browser_profile_root');
  return path.join(root,'browser-automation',channel);
}
// Refuse a symlink/junction in the dedicated profile chain, before mkdir/chmod
// or browser launch. The configured root itself must not redirect to a daily profile.
function ensureProfile(configRoot,channel){
  const dir=profileDir(configRoot,channel),root=path.resolve(configRoot);
  fs.mkdirSync(root,{recursive:true,mode:0o700});
  for(const entry of [root,path.join(root,'browser-automation'),dir]){
    try{fs.mkdirSync(entry,{mode:0o700})}catch(e){if(e.code!=='EEXIST')throw e}
    const st=fs.lstatSync(entry);
    if(st.isSymbolicLink()||!st.isDirectory())throw Error('browser_profile_unsafe');
  }
  const actual=fs.realpathSync(dir),expected=path.join(fs.realpathSync(root),'browser-automation',channel);
  if(path.relative(expected,actual)!=='')throw Error('browser_profile_unsafe');
  if(process.platform!=='win32')fs.chmodSync(dir,0o700);
  return dir;
}
class BrowserLocalBridge {
  #verifiedPages; #verifiedUrls; #navigationRequests; #peerChecks; #probePages;
  // Grup 3: aracın başlattığı navigasyon (sayfa + proxy epoch'u + gözlenen ana çerçeve
  // istekleri), probe oluşturma sırasında açılan sayfalar, yabancı revision değişikliği
  // sayacı ve kullanıcı URL referansları.
  #ownNavigation=null; #probeCreation=null; #foreignChanges=0; #userUrls=new Map(); #documents=new WeakMap(); #takeoverRequest=null; #handbackNotice=null; #handbackScope=null;
  constructor({configRoot,playwright,lookup,timeoutMs=15000,onSecurityEvent,onContextInvalidated=()=>{},channelLive=()=>true,policyCheck=async()=> 'unknown',policyLog=()=>{},...unknown}={}){
    if(Object.keys(unknown).length)throw Error('BROWSER_INVALID_DEPENDENCY');
    this.configRoot=configRoot;this.onSecurityEvent=onSecurityEvent;this.onContextInvalidated=onContextInvalidated;this.channelLive=channelLive;this.securityEvents=[];this.#verifiedPages=new WeakMap();this.#verifiedUrls=new WeakMap();this.#navigationRequests=new WeakMap();this.#peerChecks=new WeakMap();this.#probePages=new WeakSet();
    this.playwright=playwright;
    this.lookup=lookup;this.policyCheck=policyCheck;this.policyLog=policyLog;
    this.timeoutMs=timeoutMs;
    this.proxy=null;this.context=null;this.page=null;this.owner='closed';this.sessionId=null;
    this.readSession=new BrowserReadSession();this.operationTickets=new WeakSet();this.tabIds=new WeakMap();this.revision=0;this.busy=false;this.closing=false;this.approvedOrigins=new Set();this.generation=0;
  }
  get page(){return this._page??null}
  set page(value){if(value!==this._page)this.readSession?.invalidateLinks();this._page=value}
  // own=true yalnızca aracın kendi navigasyonundan doğan değişiklikler içindir; diğer
  // her kaynak (başka sekme, yeni sayfa, kapanış, takeover) yabancı değişiklik sayılır.
  _advanceRevision(own=false){if(!own)this.#foreignChanges++;this.revision++;this.readSession?.invalidateLinks()}
  #isOwnNavigation(page){return !!this.#ownNavigation&&this.#ownNavigation.page===page}
  // Okuma bütçesinin anahtarı: her doğrulanmış browser_navigate yeni bir belge kimliği açar.
  documentToken(page){return page&&this.#verifiedPages.get(page)===true?this.#documents.get(page)??null:null}
  visiblePages(){return this.context?.pages().filter(p=>!this.#probePages.has(p))||[]}
  status(){if(!this.context)return {ok:true,status:null};return {ok:true,status:{session_id:this.sessionId,revision:this.revision,owner:this.owner,channel:this.channel,takeover_requested:!!this.#takeoverRequest&&this.#takeoverRequest.session===this.sessionId&&this.owner==='ai',sites:this.visiblePages().map(p=>{let origin='unknown';try{origin=parsedHttps(p.url()).origin}catch{}return {origin,verified:this.#verifiedPages.get(p)===true}})}}}
  // Metadata only: no URL query, page text or credentials in Activity.
  _securityEvent(code,origin,action='navigation'){const event={type:'browser_security',action,reason:code,origin,at:new Date().toISOString()};this.securityEvents.push(event);if(this.securityEvents.length>100)this.securityEvents.shift();try{this.onSecurityEvent?.(event)}catch{}return event}
  // 5F-C: AI referansları iptal edildiğinde Agent'taki tarayıcı kaynaklı RAM bağlamı da
  // temizlenmelidir. Yalnızca sabit neden kodu iletilir (URL/içerik yok); hata yutulur.
  _contextInvalidated(reason){try{this.onContextInvalidated?.(reason)}catch{}}
  _activityEvent(code){const event={type:'browser_activity',reason:code,origin:'unknown',at:new Date().toISOString()};try{this.onSecurityEvent?.(event)}catch{}return event}
  async #_checkResponse(response,page){
    const request=response.request();
    if(typeof request.isNavigationRequest!=='function'||!request.isNavigationRequest())return;
    let frame;try{frame=request.frame()}catch{return}
    if(frame!==page.mainFrame()||this.#probePages.has(page))return;
    let origin='unknown';try{origin=parsedHttps(response.url()).origin}catch{}
    const current=this.#navigationRequests.get(page);
    if(current&&current!==request)return;
    // Yönlendirme yanıtları kanıt sayılmaz; yalnızca nihai belge değerlendirilir.
    const status=typeof response.status==='function'?response.status():200;
    if(status>=300&&status<400)return;
    // Navigasyona özel kanıt (Grup 3): Chrome'un serverAddr() değeri proxy kullanıldığı
    // için her zaman 127.0.0.1'dir ve yetki için KULLANILMAZ. Aracın kendi navigasyonu
    // sırasında karar burada verilmez; #navigate, goto'nun döndürdüğü yanıtın istek
    // zinciri, commit URL'si ve epoch kanıtı üzerinden nihai doğrulamayı yapar.
    // Araç dışındaki her belge (sayfa kaynaklı navigasyon, geç yanıt) okunamaz kalır.
    this.#verifiedPages.set(page,false);this.#verifiedUrls.delete(page);
    if(this.#isOwnNavigation(page))return;
    this._advanceRevision();
    this._securityEvent('BROWSER_NAVIGATION_UNVERIFIED',origin);
    // İnsan için gezinme korunur; YALNIZCA yapay zekânın okuması engellenir.
  }
  #_attachPage(page){
    this.tabIds.set(page,crypto.randomBytes(16).toString('hex'));
    this.#verifiedPages.set(page,false);
    page.on('close',()=>{
      if(!this.context||this.#probePages.has(page))return;
      // Kapanan sekmenin kanıtı ve belge kimliği silinir; aktif sekme kapandıysa
      // otomatik seçim yapılmaz, okuma/navigasyon açık bir browser_tabs select ister.
      this.#verifiedPages.set(page,false);this.#verifiedUrls.delete(page);this.#documents.delete(page);
      if(page===this.page)this.page=null;
      this.#foreignChanges++;this.revision++;this.readSession?.invalidateLinks();
    });
    page.on('request',req=>{
      try{if(!this.#probePages.has(page)&&req.isNavigationRequest()&&req.frame()===page.mainFrame()){
        const own=this.#isOwnNavigation(page);if(own)this.#ownNavigation.requests.add(req);
        this._advanceRevision(own);this.#navigationRequests.set(page,req);this.#peerChecks.delete(page);
        this.#verifiedPages.set(page,false);this.#verifiedUrls.delete(page);
      }}catch{}
    });
    page.on('framenavigated',frame=>{
      if(frame!==page.mainFrame()||this.#probePages.has(page))return;
      this.#verifiedPages.set(page,this.#verifiedUrls.get(page)===frame.url());
      // One-use verification proof: history restoration/bfcache does not
      // receive a fresh peer address and must never reuse the prior proof.
      this.#verifiedUrls.delete(page);
      try{const origin=parsedHttps(frame.url()).origin;if(this.owner==='ai'&&!this.approvedOrigins.has(origin))this.approvedOrigins.clear()}catch{this.approvedOrigins.clear()}
      this._advanceRevision(this.#isOwnNavigation(page));
    });
    // Explicitly wait for the post-response IP check before any future page-read.
    page.on('response',response=>{void this.#_checkResponse(response,page).catch(()=>{this.#verifiedPages.set(page,false)})});
  }
  mayReadPage(page){return !!(this.channelLive()&&this.proxy?.enforced&&!this.proxy.closed&&this.proxy.server.listening&&this.context&&!this.closing&&this.owner==='ai'&&this.context.pages().includes(page)&&!this.#probePages.has(page)&&this.#verifiedPages.get(page)===true&&this.proxy.hasVerifiedHost(page.url()))}

  async _proxyFailure(ctx,proxy){
    if(this.context===ctx&&this.proxy===proxy){
      this._securityEvent('BROWSER_PROXY_NOT_ENFORCED','unknown');
      this._reset();
    }
    if(proxy)await proxy.close().catch(()=>{});
    if(ctx)await ctx.close().catch(()=>{});
    throw Error('BROWSER_PROXY_NOT_ENFORCED');
  }
  async _probe(page,proxy){
    const challenge=proxy.armProbe();
    try{await page.evaluate(url=>{const abort=new AbortController();const timer=setTimeout(()=>abort.abort(),4500);return fetch(url,{mode:'no-cors',credentials:'omit',cache:'no-store',signal:abort.signal}).catch(()=>{}).finally(()=>clearTimeout(timer))},challenge)}catch{}
    if(!proxy.enforced||proxy.closed||proxy.probe!==null)throw Error('BROWSER_PROXY_NOT_ENFORCED');
  }
  async beforeNavigation(page,guard){
    // Internal harness boundary only. Probe in a separate page: do not replace
    // the user's document or expose the probe URL as a model navigation target.
    const ctx=this.context,proxy=this.proxy,generation=this.generation;
    if(typeof guard!=='function'||!guard()||!this.channelLive()||this.owner!=='ai'||!ctx?.pages().includes(page))throw Error('BROWSER_NAVIGATION_DENIED');
    let probePage;
    try{
      // Probe sayfası kullanıcı revision'ını değiştirmez. Oluşturma sırasında açılan
      // sayfalar bekletilir; yalnızca newPage()'in döndürdüğü nesne probe sayılır.
      // Aynı anda açılan başka bir sekme gizlenmez: yabancı değişiklik olarak işlenir.
      const created=[];this.#probeCreation=created;
      try{probePage=await ctx.newPage()}finally{
        this.#probeCreation=null;
        if(probePage)this.#probePages.add(probePage);
        for(const other of created)if(other!==probePage&&!this.#probePages.has(other)){this._advanceRevision();this.#_attachPage(other)}
      }
      // The blank probe page uses the browser network stack without a history entry.
      await this._probe(probePage,proxy);
    }catch{
      return this._proxyFailure(ctx,proxy);
    }finally{if(probePage)try{await probePage.close()}catch{return this._proxyFailure(ctx,proxy)}}
    if(this.context!==ctx||this.proxy!==proxy||this.generation!==generation||this.owner!=='ai'||!this.channelLive()||!guard())throw Error('BROWSER_NAVIGATION_DENIED');
  }
  // Navigasyona özel doğrulama: başarılı bir navigasyondan sonra nihai belgenin bu
  // epoch'ta doğrulanmış public bağlantıyla geldiği kanıtlanamazsa trafik proxy'yi
  // atlıyor olabilir; oturum fail-closed kapatılır. Oturum düzeyindeki host kümesi
  // tek başına kabul edilmez.
  async verifyNavigation(page,epoch){
    if(epoch&&this.context?.pages().includes(page)&&!this.#probePages.has(page)&&this.#verifiedPages.get(page)===true&&this.proxy?.hasNavigationConnection(epoch,page.url()))return;
    return this._proxyFailure(this.context,this.proxy);
  }

  async _verifyWebRTC(context){
    await probeWebRTC(context);
    await installWebRTCGuard(context);
    await probeWebRTC(context,{guarded:true});
  }

  // Yalnızca güvenilir yerel adaptör için; IPC veya model kaydı yok.
  operationState(){
    return Object.freeze({session:this.sessionId,tab:this.page?this.tabIds.get(this.page):null,revision:this.revision,generation:this.generation});
  }
  _authorityState(authority){
    // Legacy test authorities remain supported; the production adapter supplies
    // a single fresh decision snapshot rather than three repeated ACL reads.
    return typeof authority.check==='function'?authority.check():{permission:authority.permission(),rule:authority.rule(),generation:authority.generation()};
  }
  _operationGate(authority,expected){
    if(this.owner==='human')throw Error('BROWSER_TAKEOVER_ACTIVE');
    const {permission,rule,generation}=this._authorityState(authority);
    if(permission?.enabled!==true||!Number.isSafeInteger(permission.generation)||permission.generation<1)throw Error('BROWSER_OFF');
    if(this.closing||!this.channelLive())throw Error('BROWSER_LIVENESS');
    if(rule==='deny')throw Error('policy_denied');
    if(generation!==expected.policyGeneration||permission.generation!==expected.permissionGeneration)throw Error('permission_generation_changed');
    const now=this.operationState(),old=expected.state;
    if(now.session!==old.session||now.tab!==old.tab||now.revision!==old.revision||now.generation!==old.generation)throw Error('BROWSER_STALE_REVISION');
  }
  async invokeInternal(tool,args,authority){
    if(!SEMANTIC_TOOLS.has(tool)&&!['browser_open','browser_close','browser_snapshot','browser_read_text','browser_navigate','browser_tabs','browser_request_takeover'].includes(tool))throw Error('BROWSER_TOOL_UNAVAILABLE');
    // Takeover sırasında tekrarlanan istek yalnızca durum bildirir: yeni pencere, sekme veya sayfa bilgisi yok.
    if(this.owner==='human'&&tool==='browser_request_takeover')return {ok:true,state:'takeover_active'};
    // Kapatma yetkiyi azaltır; belge bileti veya açık izin gerektirmez.
    if(this.owner==='human')throw Error('BROWSER_TAKEOVER_ACTIVE');
    if(tool==='browser_close'){
      if(this.closing)throw Error('BROWSER_DESKTOP_CLOSED');
      if(authority.rule()==='deny')throw Error('policy_denied');
      if(!args||typeof args!=='object'||Array.isArray(args)||Object.keys(args).some(k=>!['session_id','revision'].includes(k)))throw Error('BROWSER_INVALID_ARGS');
      const request=Object.freeze({...args});
      const ctx=this.context,session=this.sessionId;
      if(request.session_id!==undefined&&request.session_id!==session)throw Error('BROWSER_SESSION_INVALID');
      if(await authority.authorize(tool,request,this.operationState())!==true)throw Error('policy_denied');
      if(this.owner==='human')throw Error('BROWSER_TAKEOVER_ACTIVE');
      if(authority.rule()==='deny')throw Error('policy_denied');
      if(this.context!==ctx||this.sessionId!==session)throw Error('BROWSER_SESSION_INVALID');
      if(this.busy)throw Error('browser_action_pending');
      this.busy=true;
      try{
        const proxy=this.proxy;
        this._reset();
        if(ctx)await ctx.close();
        if(proxy)await proxy.close();
        return {ok:true,status:{owner:'closed'}};
      }finally{this.busy=false}
    }
    const {permission,rule,generation}=this._authorityState(authority);
    if(permission?.enabled!==true||!Number.isSafeInteger(permission.generation)||permission.generation<1)throw Error('BROWSER_OFF');
    if(this.closing||!this.channelLive())throw Error('BROWSER_LIVENESS');
    if(rule==='deny')throw Error('policy_denied');
    if(!args||typeof args!=='object'||Array.isArray(args))throw Error('BROWSER_INVALID_ARGS');
    const request=Object.freeze({...args});
    let target=null;
    if(SEMANTIC_TOOLS.has(tool)){
      if(!validSemanticArguments(tool,request))throw Error('BROWSER_INVALID_ARGS');
      if(request.session_id!==this.sessionId||request.revision!==this.revision)throw Error('BROWSER_STALE_REVISION');
      // S3 is not installed: a normal policy AUTO/CONFIRM decision is insufficient.
      if(typeof authority.consumeSemanticApproval!=='function')throw Error('BROWSER_ACTION_APPROVAL_REQUIRED');
      if(!this.page||!this.mayReadPage(this.page))throw Error('BROWSER_READ_BLOCKED');
      if(tool!=='browser_scroll'){
        target=this.readSession.resolveElement(this,this.page,request.element_id);
        if(target.parent!==undefined)throw Error('BROWSER_ELEMENT_INVALID');
        if(tool==='browser_select'){
          const option=this.readSession.resolveElement(this,this.page,request.option_id);
          if(option.parent!==target.index||option.key!==target.key||option.frameId!==target.frameId)throw Error('BROWSER_ELEMENT_INVALID');
          target=Object.freeze({...target,optionIndex:option.index,optionLabel:option.label});
        }
      }
    }else if(tool==='browser_open'){
      if(Object.keys(request).length!==1||!['chrome','msedge'].includes(request.channel))throw Error('BROWSER_INVALID_ARGS');
    }else if(tool==='browser_navigate'){
      // Model serbest URL veremez: yalnızca user_url_ref, link_id veya origin_root.
      const keys=Object.keys(request),refs=keys.filter(k=>['user_url_ref','link_id','origin_root'].includes(k));
      if(keys.length!==3||refs.length!==1||typeof request[refs[0]]!=='string'||typeof request.session_id!=='string'||!Number.isSafeInteger(request.revision))throw Error('BROWSER_INVALID_ARGS');
      if(request.session_id!==this.sessionId||request.revision!==this.revision)throw Error('BROWSER_STALE_REVISION');
      target=this.#navigationTarget(request,authority);
    }else if(tool==='browser_tabs'){
      // İki ayrı şema: list {action,revision,session_id}; select {action,revision,session_id,tab_id}.
      const keys=Object.keys(request).sort().join(',');
      const list=request.action==='list'&&keys==='action,revision,session_id';
      const select=request.action==='select'&&keys==='action,revision,session_id,tab_id'&&typeof request.tab_id==='string'&&/^[a-f0-9]{32}$/.test(request.tab_id);
      if(!(list||select)||typeof request.session_id!=='string'||!Number.isSafeInteger(request.revision))throw Error('BROWSER_INVALID_ARGS');
      if(request.session_id!==this.sessionId||request.revision!==this.revision)throw Error('BROWSER_STALE_REVISION');
    }else{
      if(Object.keys(request).sort().join(',')!=='revision,session_id'||typeof request.session_id!=='string'||!Number.isSafeInteger(request.revision))throw Error('BROWSER_INVALID_ARGS');
      if(request.session_id!==this.sessionId||request.revision!==this.revision)throw Error('BROWSER_STALE_REVISION');
    }
    const expected={permissionGeneration:permission.generation,policyGeneration:generation,state:this.operationState()};
    const decision=await authority.authorize(tool,request,expected.state,target);
    if(decision!==true)throw Error('policy_denied');
    this._operationGate(authority,expected);
    if(this.busy)throw Error('browser_action_pending');
    if(tool==='browser_open'&&this.context)throw Error('BROWSER_ALREADY_STARTED');
    const ticket=Object.freeze(expected);
    this.operationTickets.add(ticket);
    const guard=()=>{
      // Takeover sırasında bekleyen sonuç asla teslim edilmez (sonuçtan hemen önce de çağrılır).
      if(this.owner==='human')throw Error('BROWSER_TAKEOVER_ACTIVE');
      if(!this.operationTickets.has(ticket))throw Error('BROWSER_TICKET_INVALID');
      this._operationGate(authority,ticket);
    };
    this.busy=true;
    try{
      guard();
      if(tool==='browser_open')return await this._start(request.channel,guard);
      if(tool==='browser_navigate')return await this.#navigate(target,ticket,authority,guard,request.user_url_ref);
      if(tool==='browser_request_takeover')return this.#requestTakeover();
      if(tool==='browser_tabs')return request.action==='list'?this.#listTabs():this.#selectTab(request.tab_id,guard);
      const page=this.page;
      if(!page)throw Error('BROWSER_TAB_NOT_SELECTED');
      if(SEMANTIC_TOOLS.has(tool)){
        const check=()=>{
          guard();
          if(tool!=='browser_scroll'){
            const current=this.readSession.resolveElement(this,page,request.element_id);
            if(current.key!==target.key||current.index!==target.index||current.frameId!==target.frameId)throw Error('BROWSER_ELEMENT_INVALID');
            if(tool==='browser_select'){
              const option=this.readSession.resolveElement(this,page,request.option_id);
              if(option.parent!==target.index||option.index!==target.optionIndex||option.key!==target.key)throw Error('BROWSER_ELEMENT_INVALID');
            }
          }
        };
        try{
          return await executeSemantic(this,page,tool,request,target,check,(t,a,e)=>authority.consumeSemanticApproval(t,a,e,ticket));
        }finally{
          // No reference survives an attempted mutation, including an ambiguous failure.
          this._advanceRevision();
        }
      }
      this.readSession.consume(this);
      if(tool==='browser_snapshot')this.readSession.invalidateLinks();
      const snapshot=await produceSnapshot(this,page,guard,tool==='browser_snapshot');
      guard();
      return this.readSession.publish(this,page,snapshot,tool==='browser_read_text');
    }finally{this.operationTickets.delete(ticket);this.busy=false}
  }

  // Hedef, onaydan önce çözülür ve donmuş href olarak işleme bağlanır.
  #navigationTarget(request,authority){
    let href;
    if(Object.hasOwn(request,'user_url_ref')){
      const entry=this.#userUrls.get(request.user_url_ref);
      // Handback referansı oturuma, sekmeye ve yabancı değişiklik sayacına bağlıdır.
      if(typeof authority?.resolveUserUrl==='function')href=authority.resolveUserUrl(request.user_url_ref);
      else if(entry&&(!entry.handback||this.#handbackRefValid(entry.handback)))href=entry.href;
    }
    else if(Object.hasOwn(request,'link_id'))href=this.readSession.resolve(this,this.page,request.link_id);
    else if(Object.hasOwn(request,'origin_root')&&this.approvedOrigins.has(request.origin_root))href=request.origin_root+'/';
    if(typeof href!=='string')throw Error('browser_navigation_denied');
    return parsedHttps(href).href;
  }
  // Model takeover'ı başlatamaz; yalnızca Desktop'ta görünen bir istek bırakır. Takeover
  // yalnızca yerel kullanıcının yerel onaylı eylemiyle başlar. Aynı oturumda 60 sn içinde
  // tekrarlanan istek yeni bildirim üretmez (pencere/bildirim seli yok).
  #requestTakeover(){
    const now=Date.now(),prior=this.#takeoverRequest;
    if(!prior||prior.session!==this.sessionId||now-prior.at>=60000)this.#takeoverRequest={session:this.sessionId,at:now};
    return {ok:true,state:'takeover_requested'};
  }
  // Sekme listesi: DOM okuması yok, başlık yok; yalnızca opak kimlik + origin.
  // Politikaya uymayan URL'lerde origin null. En fazla 32 sekme ve 64 KiB.
  #listTabs(){
    const tabs=[];let truncated=false;
    for(const page of this.visiblePages()){
      if(tabs.length>=32){truncated=true;break}
      const tab_id=this.tabIds.get(page);if(!tab_id)continue;
      // Gizlilik sözleşmesi (5A): yalnızca origin; path/query/fragment/credentials yok.
      let origin=null;
      try{const raw=new URL(page.url());raw.search='';raw.hash='';raw.pathname='/';origin=new URL(parsedHttps(raw.href).href).origin}catch{}
      const entry={tab_id,selected:page===this.page,origin,readable:this.mayReadPage(page)};
      if(Buffer.byteLength(JSON.stringify([...tabs,entry]),'utf8')>60*1024){truncated=true;break}
      tabs.push(entry);
    }
    return {ok:true,session_id:this.sessionId,revision:this.revision,tabs,truncated};
  }
  // Seçim navigasyon yapmaz ve okuma yetkisi vermez. Farklı sekmeye geçiş revision'ı
  // artırır (eski bilet ve link_id geçersiz); aynı sekmeyi tekrar seçmek değiştirmez.
  #selectTab(tabId,guard){
    const page=this.visiblePages().find(p=>this.tabIds.get(p)===tabId);
    if(!page)throw Error('BROWSER_TAB_INVALID');
    guard();
    if(page!==this.page){
      this.page=page;this._advanceRevision(true);
      // Farklı sekmeye geçiş handback referansını kalıcı iptal eder (A→B→A geri canlanmaz).
      for(const [ref,entry] of this.#userUrls)if(entry.handback)this.#userUrls.delete(ref);
    }
    return {ok:true,session_id:this.sessionId,revision:this.revision,selected_tab_id:tabId,readable:this.mayReadPage(page)};
  }
  #ownChain(nav,response){
    let request;try{request=response.request()}catch{return false}
    const chain=new Set();
    for(let r=request,i=0;r&&i<32;i++){chain.add(r);try{r=typeof r.redirectedFrom==='function'?r.redirectedFrom():null}catch{return false}}
    if(!nav.requests.has(request))return false;
    for(const seen of nav.requests)if(!chain.has(seen))return false;
    return true;
  }
  // Yalnızca güvenilir yerel katman içindir (kullanıcının sohbette verdiği URL);
  // model bu metodu çağıramaz ve tam URL'yi hiçbir zaman görmez.
  registerUserUrl(url){
    if(!this.context||this.closing)throw Error('BROWSER_NOT_STARTED');
    // Takeover sırasında referans oluşturulmaz.
    if(this.owner!=='ai')throw Error('BROWSER_TAKEOVER_ACTIVE');
    return this.#storeUserUrl(parsedHttps(url).href,null);
  }
  #storeUserUrl(href,handback){
    const ref=crypto.randomBytes(16).toString('hex');
    if(this.#userUrls.size>=32)this.#userUrls.delete(this.#userUrls.keys().next().value);
    this.#userUrls.set(ref,Object.freeze({href,handback}));return ref;
  }
  #handbackRefValid(h){return h.session===this.sessionId&&h.page===this.page&&h.foreign===this.#foreignChanges&&this.owner==='ai'}
  // Gelecekteki yerel Agent kanalı için tek teslimlik handback bildirimi (tam URL yok).
  // Teslimden önce: owner, liveness, oturum, sekme, yabancı değişiklik ve ref geçerliliği.
  // Bayat bildirim null döner (geçersiz referans asla teslim edilmez).
  takeHandbackNotice(){
    const n=this.#handbackNotice,scope=this.#handbackScope;this.#handbackNotice=null;this.#handbackScope=null;
    if(!n||!scope||this.owner!=='ai'||this.closing||!this.channelLive()||!this.context)return null;
    if(n.session_id!==this.sessionId||!this.#handbackRefValid(scope))return null;
    if(n.user_url_ref!==null){const entry=this.#userUrls.get(n.user_url_ref);if(!entry?.handback||!this.#handbackRefValid(entry.handback))return null}
    return n;
  }
  async #navigate(target,ticket,authority,guard,userRef){
    const page=this.page,ctx=this.context,proxy=this.proxy;
    if(!page)throw Error('BROWSER_TAB_NOT_SELECTED');
    if(!ctx||!proxy)throw Error('BROWSER_NAVIGATION_DENIED');
    // 1) Taze probe: şu anda tüm trafiğin özel IP'leri reddeden proxy'den geçtiğini kanıtlar.
    // Yabancı değişiklik sayacı probe'dan ÖNCE alınır: probe sırasında açılan bir sekme de bayat sayılır.
    const foreign=this.#foreignChanges;
    await this.beforeNavigation(page,()=>{guard();return true});
    guard();
    if(this.#foreignChanges!==foreign)throw Error('BROWSER_STALE_REVISION');
    // 2) Yeni epoch: önceki tüneller kapatılır, yalnızca bu navigasyonun bağlantıları kanıt olur.
    const epoch=proxy.beginNavigation(),nav={page,epoch,requests:new Set()};
    this.#ownNavigation=nav;
    try{
      this.#verifiedPages.set(page,false);this.#verifiedUrls.delete(page);
      let failed=false,response=null;
      try{response=await page.goto(target,{waitUntil:'domcontentloaded',timeout:this.timeoutMs})}catch{failed=true}
      // 3) Yalnızca bu navigasyonun kendi revision değişikliklerine izin verilir.
      // Reddedilen sonuçta sayfa okunabilir bırakılmaz (fail-closed).
      try{
        if(this.#foreignChanges!==foreign)throw Error('BROWSER_STALE_REVISION');
        if(this.context!==ctx||this.proxy!==proxy||!this.operationTickets.has(ticket))throw Error('BROWSER_SESSION_INVALID');
        this._operationGate(authority,{...ticket,state:{...ticket.state,revision:this.revision}});
        // 4) Navigasyon kimliği: bu pencerede gözlenen her ana çerçeve isteği, goto'nun
        // döndürdüğü yanıtın yönlendirme zincirine ait olmalıdır. Aynı sekmede sayfa
        // kaynaklı başka bir navigasyon yabancı değişikliktir.
        if(!failed&&response&&!this.#ownChain(nav,response))throw Error('BROWSER_STALE_REVISION');
      }catch(e){this.#verifiedPages.set(page,false);this.#verifiedUrls.delete(page);throw e}
      // Engellenen ya da başarısız navigasyon (yanıt yok): oturum açık kalır, sayfa okunamaz.
      if(failed||!response){this.#verifiedPages.set(page,false);return {ok:false,error:'BROWSER_NAVIGATION_FAILED',status:this.status().status}}
      // 5) Commit edilen belge goto yanıtı olmalı ve nihai host:port bu epoch'ta
      // doğrulanmış olmalı; aksi halde oturum fail-closed kapanır.
      const status=typeof response.status==='function'?response.status():0;
      const bare=u=>{try{const x=new URL(u);x.hash='';return x.href}catch{return null}};
      const final=bare(response.url());
      const committed=!!final&&(status>=200&&status<300||status>=400)&&bare(page.url())===final&&bare(page.mainFrame().url())===final;
      // Commit edilmemiş/eşleşmeyen sonuç kanıt eksikliği değildir: okunamaz, oturum açık.
      if(!committed){this.#verifiedPages.set(page,false);return {ok:false,error:'BROWSER_NAVIGATION_FAILED',status:this.status().status}}
      if(proxy.hasNavigationConnection(epoch,response.url())){this.#verifiedUrls.delete(page);this.#verifiedPages.set(page,true);this.#documents.set(page,Object.freeze({}))}
      // Son yetki sınırı: kanıt kontrolünden önce ve sonra owner/bilet yeniden doğrulanır.
      // Takeover bu aralıkta gelirse sonuç teslim edilmez, origin onaylanmaz ve insanın
      // oturumu kanıt hatası sanılarak kapatılmaz.
      const lastGate=()=>{try{
        if(this.owner==='human')throw Error('BROWSER_TAKEOVER_ACTIVE');
        if(!this.operationTickets.has(ticket))throw Error('BROWSER_TICKET_INVALID');
        if(this.#foreignChanges!==foreign)throw Error('BROWSER_STALE_REVISION');
        this._operationGate(authority,{...ticket,state:{...ticket.state,revision:this.revision}});
      }catch(e){this.#verifiedPages.set(page,false);this.#verifiedUrls.delete(page);this.#documents.delete(page);throw e}};
      lastGate();
      await this.verifyNavigation(page,epoch);
      lastGate();
      const origin=parsedHttps(page.url()).origin;
      this.approvedOrigins.add(origin);
      // Handback referansı yalnızca başarılı ve doğrulanmış navigasyonda tüketilir.
      if(typeof userRef==='string'&&this.#userUrls.get(userRef)?.handback)this.#userUrls.delete(userRef);
      return {ok:true,origin,status:this.status().status};
    }finally{if(this.#ownNavigation===nav)this.#ownNavigation=null;proxy.endNavigation(epoch)}
  }

  resolveInternalLink(id){
    return this.readSession.resolve(this,this.page,id);
  }

  async _start(channel,guard=()=>{}){

    if(this.context)return {ok:false,error:'browser_already_started'};
    if(!['chrome','msedge'].includes(channel))return {ok:false,error:'browser_unavailable'};
    let policy='unknown';
    try{policy=await this.policyCheck(channel)}catch{}
    guard();
    if(policy==='detected'){
      this._securityEvent('BROWSER_PROXY_NOT_ENFORCED','unknown');
      return {ok:false,error:'BROWSER_PROXY_NOT_ENFORCED'};
    }
    if(policy!=='absent')try{this.policyLog('BROWSER_MANAGED_PROXY_POLICY_UNKNOWN')}catch{}
    if(this.closing)return {ok:false,error:'browser_desktop_closed'};
    let dir;try{dir=ensureProfile(this.configRoot,channel)}catch{return {ok:false,error:'browser_profile_unsafe'}};
    const pw=this.playwright||require('playwright-core');
    let context,proxy;
    try{
      prepareWebRTCProfile(dir);
      proxy=new BrowserEgressProxy({allowedPorts:[80,443],lookup:this.lookup,onBlocked:code=>this._securityEvent(code,'unknown','egress')});
      this.proxy=proxy;
      await proxy.start();
      if(this.closing||proxy.closed)throw Error('browser_desktop_closed');
      guard();
      // Credentials travel only in the trusted Playwright configuration.
      // No PAC, DIRECT fallback, caller-supplied args or second DNS preflight.
      context=await pw.chromium.launchPersistentContext(dir,{...HIDDEN_CONTEXT,channel,timeout:this.timeoutMs,proxy:proxy.proxy,args:proxy.args});
      if(this.closing||proxy.closed)throw Error('browser_desktop_closed');
      guard();
      const pages=context.pages();let page=pages[0]||await context.newPage();
      for(const extra of pages.slice(1)){guard();await extra.close()}
      // The reserved .invalid probe is intercepted exclusively by our proxy.
      // CONNECT can be rejected intentionally: only authenticated observation matters.
      guard();await page.goto('about:blank',{waitUntil:'commit',timeout:5000});
      guard();await this._probe(page,proxy);
      if(page.url()!=='about:blank')throw Error('browser_start_page_invalid');
      verifyWebRTCProfile(dir);
      guard();await this._verifyWebRTC(context);
      verifyWebRTCProfile(dir);
      // Replace the initial document so init scripts apply before any user content.
      guard();await page.goto('about:blank',{waitUntil:'commit',timeout:5000});
      guard();await context.route('**/*',async route=>{
        const req=route.request();let topLevel=false;
        try{topLevel=req.isNavigationRequest()&&req.frame()===req.frame().page().mainFrame()}catch{}
        if(!topLevel){await route.continue().catch(()=>{});return}
        try{if(req.url()!=='about:blank'){
          // Never relax an in-flight tool navigation, even during takeover.
          const parse=this.owner==='human'&&!this.#ownNavigation?parsedManualHttps:parsedHttps;
          parse(req.url());
        }await route.continue()}catch{await route.abort('blockedbyclient').catch(()=>{})}
      });
      this.#_attachPage(page);
      context.on('page',page=>{if(this.#probePages.has(page))return;if(this.#probeCreation){this.#probeCreation.push(page);return}this._advanceRevision();this.#_attachPage(page)});
      if(this.closing||proxy.closed)throw Error('browser_desktop_closed');
      guard();
      this.context=context;this.page=page;this.owner='ai';this.channel=channel;
    }catch(e){
      if(proxy)await proxy.close().catch(()=>{});
      if(context)await context.close().catch(()=>{});
      if(this.proxy===proxy)this.proxy=null;
      if(/^BROWSER_(TAKEOVER_ACTIVE|OFF|LIVENESS|STALE_REVISION|TICKET_INVALID)$/.test(e.message)||['policy_denied','permission_generation_changed'].includes(e.message))throw e;
      if(!this.closing&&e.message===WEBRTC_ERROR){this._securityEvent(WEBRTC_ERROR,'unknown');return {ok:false,error:WEBRTC_ERROR}}
      if(!this.closing&&e.message==='BROWSER_PROXY_NOT_ENFORCED'){this._securityEvent('BROWSER_PROXY_NOT_ENFORCED','unknown');return {ok:false,error:'BROWSER_PROXY_NOT_ENFORCED'}}
      return {ok:false,error:this.closing?'browser_desktop_closed':'browser_unavailable: Install Chrome or Microsoft Edge (secure sandbox required)'};
    }
    this.sessionId=crypto.randomBytes(16).toString('hex');this.revision=0;
    this.approvedOrigins.clear();this.generation++;
    context.on('close',()=>{if(this.context===context)this._reset();void proxy.close().catch(()=>{})});
    return this.status();
  }
  // Yetki geçişi atomik: önce owner human, sonra tüm AI referansları iptal edilir. Devam
  // eden işlemlerin biletleri düşer; sonuçları teslimden önce guard() ile atılır.
  #localTakeover(values){
    if(!this.context)return {ok:false,error:'browser_not_started'};
    if(values.confirmed!==true||values.session_id!==this.sessionId||this.owner!=='ai')return {ok:false,error:'browser_control_unavailable'};
    this.owner='human';
    this.operationTickets=new WeakSet();
    this._advanceRevision();
    this.approvedOrigins.clear();this.#userUrls.clear();this.#takeoverRequest=null;this.#handbackNotice=null;
    for(const page of this.context.pages()){this.#verifiedPages.set(page,false);this.#verifiedUrls.delete(page)}
    this.#documents=new WeakMap();this.readSession.invalidateLinks();
    this._activityEvent('BROWSER_TAKEOVER_SUCCESS');
    this._contextInvalidated('takeover');
    return this.status();
  }
  _reset(){this.#userUrls.clear();this.#handbackNotice=null;this.#ownNavigation=null;this.readSession.clear();this.operationTickets=new WeakSet();const proxy=this.proxy;this.proxy=null;if(proxy)void proxy.close().catch(()=>{});this.context=null;this.page=null;this.owner='closed';this.sessionId=null;this.approvedOrigins.clear();this._advanceRevision();this.generation++;this._contextInvalidated('session_closed')}
  async request(action,values={}){
    if(!ALLOWED.has(action))return {ok:false,error:'invalid_browser_action'};
    if(!values||typeof values!=='object'||Array.isArray(values)||Object.keys(values).some(k=>!['channel','session_id','revision','confirmed','origin'].includes(k)))return {ok:false,error:'invalid_browser_request'};
    if(action==='status'||action==='sessions')return this.status();
    if(this.closing)return {ok:false,error:'browser_desktop_closed'};
    // Yerel takeover devam eden bir AI işlemi yüzünden asla reddedilmez (busy'ye bakılmaz).
    if(action==='takeover')return this.#localTakeover(values);
    if(this.busy)return {ok:false,error:'browser_action_pending'};
    this.busy=true;
    try{
      if(action==='start')return await this._start(values.channel);
      if(!this.context)return {ok:false,error:'browser_not_started'};
      if(action==='handback'){
        if(values.confirmed!==true||values.session_id!==this.sessionId||values.revision!==this.revision||this.owner!=='human')return {ok:false,error:'browser_control_unavailable'};
        this.owner='ai';this._advanceRevision();this.approvedOrigins.clear();for(const page of this.context.pages()){this.#verifiedPages.set(page,false);this.#verifiedUrls.delete(page);this.#navigationRequests.delete(page);this.#peerChecks.delete(page)}
        this.#documents=new WeakMap();this.#userUrls.clear();this.readSession.invalidateLinks();
        // Handback okuma izni değildir. O anki sayfa URL'si kullanıcı kaynaklı tek kullanımlık
        // referans olur (yalnızca https ve politika-geçerli; fragment atılır). Model tam URL'yi
        // görmez; okumak için bu referansla browser_navigate (taze probe + epoch) gerekir.
        const page=this.page,scope=Object.freeze({session:this.sessionId,page,foreign:this.#foreignChanges});let ref=null;
        if(page){try{const raw=new URL(page.url());raw.hash='';ref=this.#storeUserUrl(parsedHttps(raw.href).href,scope)}catch{ref=null}}
        this.#handbackScope=scope;
        this.#handbackNotice=Object.freeze({type:'browser_handback_ready',session_id:this.sessionId,revision:this.revision,tab_id:page?this.tabIds.get(page)??null:null,user_url_ref:ref,readable:false,requires_navigation:true});
        this._activityEvent('BROWSER_HANDBACK_SUCCESS');return this.status();
      }
      if(action==='close-site-session'){
        // Strict HTTPS origin only; no URL path/query/password, no arbitrary domain.
        if(values.confirmed!==true||values.session_id!==this.sessionId)return {ok:false,error:'browser_confirmation_required'};
        let origin;try{origin=parsedHttps(values.origin).origin}catch{return {ok:false,error:'invalid_browser_origin'}}
        if(values.origin!==origin)return {ok:false,error:'invalid_browser_origin'};
        const matching=this.context.pages().filter(p=>{try{return parsedHttps(p.url()).origin===origin}catch{return false}});
        if(!matching.length)return {ok:false,error:'browser_origin_not_open'};
        // Clear only the selected origin's browser storage/cookies; SSO accounts
        // (e.g. accounts.google.com) can persist separately and need human logout.
        try{
          const page=matching[0];
          const cdp=await this.context.newCDPSession(page);
          try{await cdp.send('Storage.clearDataForOrigin',{origin,storageTypes:'cookies,local_storage,indexeddb,cache_storage,service_workers'})}
          finally{await cdp.detach()}
          await this.context.clearCookies({domain:new URL(origin).hostname});
        }catch{return {ok:false,error:'browser_site_clear_failed'}}
        for(const page of matching){this.#verifiedPages.set(page,false);this.#verifiedUrls.delete(page);this.#navigationRequests.delete(page);this.#peerChecks.delete(page);try{await page.goto('about:blank',{waitUntil:'commit',timeout:5000})}catch{try{await page.close()}catch{}}}
        this._advanceRevision();this._activityEvent('BROWSER_SITE_SESSION_CLEARED');
        return {ok:true,clearedOrigin:origin,identityProviderMayRemain:true,status:this.status().status};
      }
      if(action==='clear-profile'){
        if(values.confirmed!==true||values.session_id!==this.sessionId)return {ok:false,error:'browser_confirmation_required'};
        const dir=profileDir(this.configRoot,this.channel);
        const ctx=this.context;this._reset();await ctx.close();
        // The dedicated profile contains sessions/cookies; never clear a daily profile.
        await fs.promises.rm(dir,{recursive:true,force:true});this._activityEvent('BROWSER_PROFILE_CLEARED');
        return {ok:true,status:null,cleared:true};
      }
      if(action==='stop'){
        if(values.confirmed!==true||values.session_id!==this.sessionId)return {ok:false,error:'browser_confirmation_required'};
        const ctx=this.context;this._reset();await ctx.close().catch(()=>{});return {ok:true,status:{owner:'closed'}};
      }
    }finally{this.busy=false}
  }
  // reason: 'liveness_lost' (heartbeat) ya da 'browser_off' (izin kapatıldı). İnsan sayfası kapanmaz;
  // AI ancak yeni bir handback ile devam edebilir.
  invalidateAutomation(reason='liveness_lost'){
    this.readSession.clear();
    // Revoke model references without destroying the human's unsaved page.
    this.generation++;this._advanceRevision();this.approvedOrigins.clear();
    this.#verifiedPages=new WeakMap();this.#verifiedUrls=new WeakMap();
    this.#navigationRequests=new WeakMap();this.#peerChecks=new WeakMap();
    this.#userUrls.clear();this.#handbackNotice=null;this.#documents=new WeakMap();
    if(this.context){this.sessionId=crypto.randomBytes(16).toString('hex');this.owner='human'}
    this._contextInvalidated(reason==='browser_off'?'browser_off':'liveness_lost');
  }
  shutdown(){
    if(this.closing)return;
    this.closing=true;
    const ctx=this.context;
    if(ctx||this.busy)this._securityEvent('BROWSER_DESKTOP_CLOSED','unknown','interrupted');
    this._reset();
    if(ctx)void ctx.close().catch(()=>{});
  }
}
module.exports={BrowserLocalBridge,profileDir,HIDDEN_CONTEXT};
