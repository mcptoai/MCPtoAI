'use strict';
const {EventEmitter}=require('node:events');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {BrowserLocalBridge}=require('../../src/browser-local-bridge');
function harness(){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'mcptoai-browser-s1a-'));
  const ctx=new EventEmitter();const page=new EventEmitter();
  const frame={page:()=>page};page.mainFrame=()=>frame;page.url=()=>page.currentUrl||'about:blank';page.isClosed=()=>false;page.goto=async()=>{page.wasCleared=true};
  ctx.pages=()=>[page];ctx.newPage=async()=>page;ctx.close=async()=>ctx.emit('close');ctx.clearCookies=async x=>{ctx.cookiesCleared=x};ctx.newCDPSession=async()=>({send:async(method,args)=>{ctx.cdpCleared={method,args}},detach:async()=>{}});
  ctx.route=async(pattern,fn)=>{ctx.routeHandler=fn};ctx.routeWebSocket=async(pattern,fn)=>{ctx.wsHandler=fn};
  const calls=[];const playwright={chromium:{launchPersistentContext:async(dir,opts)=>{
    calls.push({dir,opts});
    page.goto=async(url)=>{
      if(url==='about:blank'){page.currentUrl=url;page.wasCleared=true;return}
      const http=require('node:http'),proxy=new URL(opts.proxy.server);
      await new Promise((resolve,reject)=>{
        const req=http.get({host:proxy.hostname,port:proxy.port,path:url,headers:{'Proxy-Authorization':'Basic '+Buffer.from(opts.proxy.username+':'+opts.proxy.password).toString('base64')}},res=>{res.resume();res.on('end',resolve)});
        req.on('error',reject);
      });
      page.currentUrl=url;
    };
    page.evaluate=async(_,url)=>{const prior=page.currentUrl;try{await page.goto(url)}finally{page.currentUrl=prior}};
    return ctx;
  }}};
  const bridge=new BrowserLocalBridge({configRoot:base,playwright,policyCheck:async()=> 'absent'});
  bridge._verifyWebRTC=async()=>{}; // fake Playwright cannot exercise a real ICE transport; hosted fixture must.
  return {bridge,base,ctx,calls,cleanup:()=>{bridge.shutdown();fs.rmSync(base,{recursive:true,force:true})}};
}
const flush=()=>new Promise(resolve=>setImmediate(resolve));
async function responseEvent(page,response){page.emit('response',response);await flush()}
// Grup 3 test yardımcısı: aracın gerçek browser_navigate yolunu (onay, probe, epoch,
// yanıt kontrolü, navigasyon sonrası doğrulama) sahte sayfa ile çalıştırır. Proxy'nin
// epoch bağlantı kaydı test içinde örnek nesne üzerinde taklit edilir; ürün koduna
// test kapısı eklenmez.
function authority(){return {permission:()=>({enabled:true,generation:1}),rule:()=> 'ask',generation:()=>1,authorize:async()=>true}}
function installNavigation(h,{connected=()=>true,redirects=[],final=null,fail=false,during=null,status=200,foreignRequest=false,probeExtra=null,commitUrl=null}={}){
  const page=h.bridge.page,frame=page.mainFrame(),proxied=page.goto,epochs=[];
  h.ctx.newPage=async()=>{const probe={url:()=> 'about:blank',evaluate:async(_,u)=>page.evaluate(null,u),close:async()=>{}};if(probeExtra)h.ctx.emit('page',probeExtra);h.ctx.emit('page',probe);return probe};
  const proxy=h.bridge.proxy;
  proxy.hasNavigationConnection=function(epoch,u){epochs.push(epoch);try{return !!epoch&&connected(new URL(u).host)}catch{return false}};
  proxy.hasVerifiedHost=u=>{try{return connected(new URL(u).host)}catch{return false}};
  page.goto=async(url,opts)=>{
    if(String(url).endsWith('.mcptoai-probe.invalid/')||url==='about:blank')return proxied(url,opts);
    if(during)await during();
    // Gerçek Playwright gibi: her yönlendirme adımı ayrı bir istek, redirectedFrom zinciri.
    const hops=[url,...redirects.slice(1)],last=final||(redirects.length?redirects[redirects.length-1]:url);
    let prev=null;const reqs=[];
    const make=u=>{const from=prev;const r={isNavigationRequest:()=>true,frame:()=>frame,url:()=>u,redirectedFrom:()=>from};prev=r;reqs.push(r);page.emit('request',r);return r};
    let req=make(url);
    if(fail)throw Error('net::ERR_TUNNEL_CONNECTION_FAILED');
    for(const hop of redirects){page.emit('response',{request:()=>req,url:()=>req.url(),status:()=>302,serverAddr:async()=>({ipAddress:'127.0.0.1'})});req=make(hop)}
    if(foreignRequest)page.emit('request',{isNavigationRequest:()=>true,frame:()=>frame,url:()=> 'https://elsewhere.example/',redirectedFrom:()=>null});
    // Gerçek Chrome sırası: yanıt commit'ten önce gelir, page.url() commit ile değişir.
    // Proxy kullanıldığı için Chrome'un bildirdiği adres her zaman yerel proxy'dir.
    const response={request:()=>req,url:()=>last,status:()=>status,serverAddr:async()=>({ipAddress:'127.0.0.1',port:0})};
    page.emit('response',response);
    const committed=commitUrl||last;
    page.currentUrl=committed;frame.url=()=>committed;page.emit('framenavigated',frame);
    await flush();
    return response;
  };
  return {epochs};
}
async function toolNavigate(h,url,options){
  const nav=installNavigation(h,options);
  const ref=h.bridge.registerUserUrl(url);
  const result=await h.bridge.invokeInternal('browser_navigate',{user_url_ref:ref,session_id:h.bridge.sessionId,revision:h.bridge.revision},authority());
  return {result,...nav};
}
// Grup 4A: çoklu sekme. Ek sekmeler context.pages() listesine girer ve 'page' olayı yayar.
function addTab(h,url='about:blank'){
  const {EventEmitter}=require('node:events');
  const list=h.tabs||(h.tabs=[h.bridge.page]);
  if(!h.ctx.__multi){h.ctx.__multi=true;h.ctx.pages=()=>list.slice()}
  const tab=new EventEmitter(),frame={page:()=>tab,url:()=>url};
  tab.mainFrame=()=>frame;tab.url=()=>url;tab.isClosed=()=>!list.includes(tab);
  tab.close=async()=>{const i=list.indexOf(tab);if(i>=0)list.splice(i,1);tab.emit('close')};
  list.push(tab);h.ctx.emit('page',tab);return tab;
}
function tabs(h,args,auth=authority()){return h.bridge.invokeInternal('browser_tabs',{session_id:h.bridge.sessionId,revision:h.bridge.revision,...args},auth)}
module.exports={harness,flush,responseEvent,authority,installNavigation,toolNavigate,addTab,tabs};
