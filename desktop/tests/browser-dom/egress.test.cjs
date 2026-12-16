'use strict';
// Hosted fixture only. No local-address allowlist, fake sockets or product DNS override.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const http=require('node:http');
const net=require('node:net');
const dns=require('node:dns').promises;
const dgram=require('node:dgram');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {chromium}=require('playwright-core');
const {BrowserEgressProxy,FLAGS}=require('../../src/browser-egress-proxy');
const {BrowserLocalBridge}=require('../../src/browser-local-bridge');
const {publicIp}=require('../../src/browser-navigation-policy');
const {prepareWebRTCProfile,verifyWebRTCProfile,installWebRTCGuard,probeWebRTC}=require('../../src/browser-webrtc-policy');
const PUBLIC='https://example.com/';
const {inspectSandbox,parseCmdline}=require('./proc-sandbox.cjs');
function browserArgs(){
 const entries=inspectSandbox().filter(p=>p.type==='browser');
 const browsers=entries.map(p=>fs.readFileSync('/proc/'+p.pid+'/cmdline','utf8')).filter(raw=>parseCmdline(raw).type==='browser'&&!raw.split('\0')[0].includes('crashpad'));
 assert.equal(browsers.length,1,'Expected one fixture browser process');
 return browsers[0].split('\0').filter(Boolean);
}
const LNA=['LocalNetworkAccessChecks','PrivateNetworkAccessRespectPreflightResults'];
const lnaFlag='--disable-features='+LNA.join(',');
function checkLNA(args){const disabled=(args.filter(a=>a.startsWith('--disable-features=')).at(-1)||'').slice('--disable-features='.length).split(',');for(const name of LNA)assert.ok(disabled.includes(name),'Missing test-only LNA switch '+name)}
const options={channel:'chromium',headless:true,chromiumSandbox:true,ignoreDefaultArgs:['--no-sandbox','--use-mock-keychain','--password-store=basic']};
async function lookup(host,opts){
 // Only ordering is changed: all actual DNS answers still checked by product.
 const records=await dns.lookup(host,opts);
 return records.sort((a,b)=>a.family-b.family);
}
async function target(host='127.0.0.1',port=0){
 const counts={http:0,ws:0,tcp:0};const paths=new Map();const sockets=new Set();
 const server=http.createServer((q,r)=>{counts.http++;paths.set(q.url,(paths.get(q.url)||0)+1);r.setHeader('Cache-Control','no-store');r.setHeader('Connection','close');r.end('local canary')});
 server.on('connection',socket=>{counts.tcp++;sockets.add(socket);socket.once('close',()=>sockets.delete(socket))});
 server.on('upgrade',(q,s)=>{counts.ws++;s.destroy()});
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,host,resolve)});
 const url='http://'+(host.includes(':')?'['+host+']':host)+':'+server.address().port+'/';
 return {url,counts,paths,async reset(){await Promise.all([...sockets].map(s=>new Promise(resolve=>{s.once('close',resolve);s.destroy()})));assert.equal(sockets.size,0);for(const k of Object.keys(counts))counts[k]=0;paths.clear();this.zero()},zero(){assert.deepEqual(counts,{http:0,ws:0,tcp:0})},close:()=>new Promise(r=>server.close(r))};
}
function evidence(name,phase,counts){console.log('EGRESS_COUNTER '+JSON.stringify({test:name,phase,...counts}))}
async function sensitivity(local,name){
 await local.reset();
 await new Promise((resolve,reject)=>{const q=http.get(local.url,r=>{r.resume();r.on('end',resolve)});q.on('error',reject);q.setTimeout(5000,()=>q.destroy(Error('HTTP control timeout')))});
 await new Promise((resolve,reject)=>{
  const u=new URL(local.url),s=net.connect({host:u.hostname.replace(/^\[|\]$/g,''),port:Number(u.port||80)});
  s.setTimeout(5000,()=>s.destroy(Error('WS control timeout')));
  s.on('error',reject);s.on('close',resolve);
  s.on('connect',()=>s.write('GET /ws HTTP/1.1\r\nHost: '+u.host+'\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n'));
 });
 evidence(name,'node',local.counts);
 assert.ok(local.counts.http>0&&local.counts.ws>0&&local.counts.tcp>0,'Counter sensitivity failed');
 await local.reset();
}
async function control(fn,extraArgs=[]){
 const base=fs.mkdtempSync(path.join(os.tmpdir(),'mcp-egress-control-'));
 let ctx;
 try{
  ctx=await chromium.launchPersistentContext(base,{...options,args:[...extraArgs,lnaFlag]});
  assert.equal(ctx.browser().version(),'159.0.8154.6');
  const args=browserArgs();checkLNA(args);
  assert.ok(!args.some(a=>a.startsWith('--proxy-server')||FLAGS.includes(a)),'Control inherited product network configuration');
  for(const flag of extraArgs)assert.ok(args.includes(flag),'Missing control stress flag');
  console.log('EGRESS_MODE control full Chromium new headless');
  await fn(ctx.pages()[0],ctx);
 }finally{if(ctx)await ctx.close();fs.rmSync(base,{recursive:true,force:true})}
}
function positive(local,name,kind='http'){
 evidence(name,'control',local.counts);assert.ok(local.counts[kind]>0&&local.counts.tcp>0,'Chromium control failed: '+name);
}
function negative(local,name){evidence(name,'product',local.counts);local.zero()}
function portsFor(...targets){return [80,443,...targets.map(t=>Number(new URL(t.url).port))]}
function ipDenials(reasons,start,min=1){const events=reasons.slice(start);assert.ok(events.filter(e=>e.reason==='private-address').length>=min,'Missing IP denial');assert.ok(!events.some(e=>e.reason==='port'),'Unexpected port denial')}
function verifiedPage(page,proxy){const u=new URL(page.url());console.log('EGRESS_VERIFIED '+JSON.stringify({scheme:u.protocol,host:u.hostname,port:u.port||(u.protocol==='https:'?'443':'80'),keys:[...proxy.verified]}));assert.ok(proxy.hasVerifiedHost(page.url()),'Final URL missing verified peer')}
async function attemptResources(page,url){
 return page.evaluate(async url=>{
  const image=new Promise(resolve=>{const i=new Image();i.onload=()=>resolve('loaded');i.onerror=()=>resolve('blocked');i.src=url+'img';document.body.append(i)});
  const fetched=fetch(url+'fetch',{mode:'no-cors'}).then(()=> 'response',()=> 'blocked');
  return Promise.all([image,fetched]);
 },url);
}
async function attemptWS(page,url){
 return page.evaluate(url=>new Promise(resolve=>{
  const ws=new WebSocket(url);const timer=setTimeout(()=>{ws.close();resolve('timeout')},5000);
  ws.onopen=()=>{clearTimeout(timer);ws.close();resolve('opened')};
  ws.onerror=()=>{clearTimeout(timer);resolve('blocked')};
 }),url.replace('http:','ws:'));
}
async function redirect(page,url){
 let hits=0;
 const first='https://example.com/fixture-redirect-1',second='https://example.com/fixture-redirect-2';
 await page.route(first,route=>{hits++;return route.fulfill({status:200,contentType:'text/html',body:'<a id="next" href="'+second+'">redirect</a>'})});
 await page.route(second,route=>{hits++;return route.fulfill({status:302,headers:{location:url}})});
 await page.goto(first,{timeout:8000});
 const response=page.waitForNavigation({waitUntil:'commit',timeout:10000});
 await page.locator('#next').click({noWaitAfter:true});
 let result=null;try{result=await response}catch{}
 console.log('EGRESS_REDIRECT '+JSON.stringify({fixtureHits:hits,status:result?.status()??null,source:result?.headers()['x-mcptoai-egress']==='blocked'?'proxy':result?.url()===url?'target':'other'}));
 assert.equal(hits,2,'Redirect fixture stages not reached');
 return result;
}
function reportBackground(file,firstGoogle,startedAt){
 const result={firstProxyRequestUtc:firstGoogle===null?null:new Date(firstGoogle).toISOString(),sinceLaunchMs:firstGoogle===null?null:firstGoogle-startedAt,requests:[]};
 try{
  const st=fs.statSync(file);assert.ok(st.size<32*1024*1024,'NetLog size exceeds diagnostic limit');
  const log=JSON.parse(fs.readFileSync(file,'utf8'));
  const types=Object.fromEntries(Object.entries(log.constants.logEventTypes).map(([k,v])=>[v,k]));
  const categories=new Map();
  for(const e of log.events){
   if(types[e.type]!=='URL_REQUEST_START_JOB'&&types[e.type]!=='REQUEST_ALIVE')continue;
   const raw=e.params?.url;if(typeof raw!=='string')continue;
   let u;try{u=new URL(raw)}catch{continue}
   if(u.hostname!=='www.google.com')continue;
   const pathname=u.pathname;
   let kind='unattributed-google-request';
   if(/^\/async\/newtab|^\/_\/chrome\/newtab|^\/chrome\/newtab|^\/async\/ntp/i.test(pathname))kind='new-tab-page';
   else if(/variations|chrome-variations/i.test(pathname))kind='variations';
   else if(/component|service\/update/i.test(pathname))kind='component-updater';
   else if(/safebrowsing/i.test(pathname))kind='safe-browsing';
   else if(/gen_204|generate_204/i.test(pathname))kind='connectivity-check';
   else if(pathname==='/')kind='google-root';
   else if(/^\/search/i.test(pathname))kind='search';
   else if(/^\/complete\/search/i.test(pathname))kind='suggestions';
   const key=kind+':'+e.source.id;
   if(!categories.has(key))categories.set(key,{kind,event:types[e.type],method:['GET','POST','HEAD'].includes(e.params?.method)?e.params.method:'unknown'});
  }
  result.requests=[...categories.values()];result.status='parsed';
 }catch{result.status='unavailable-or-invalid'}
 console.log('EGRESS_BACKGROUND_NETLOG '+JSON.stringify(result));
}
// All product sessions go through the actual bridge start path. The adapter only
// chooses the pinned hosted Chromium executable/headless mode and test features.
// Proxy classification stress is separate from default production port policy.
async function fixture(fn,customLookup=lookup,extraArgs=[],allowedPorts=[80,443]){
 const base=fs.mkdtempSync(path.join(os.tmpdir(),'mcp-egress-product-'));
 const reasons=[];
 const netlog=extraArgs.includes('--fixture-netlog')?path.join(base,'netlog.json'):null;
 let firstGoogle=null;const startedAt=Date.now();
 const originalTunnel=BrowserEgressProxy.prototype.tunnel;
 const bridge=new BrowserLocalBridge({configRoot:base,lookup:customLookup,policyCheck:async()=> 'absent',
  playwright:{chromium:{launchPersistentContext:async(dir,opts)=>{
   const features=[...LNA,...extraArgs.filter(a=>a.startsWith('--disable-features=')).flatMap(a=>a.slice('--disable-features='.length).split(','))];
   const args=[...opts.args,...extraArgs.filter(a=>!a.startsWith('--disable-features=')&&a!=='--fixture-netlog'),'--disable-features='+features.join(','),...(netlog?['--log-net-log='+netlog,'--net-log-capture-mode=Default']:[])];
   return chromium.launchPersistentContext(dir,{...opts,channel:'chromium',headless:true,args});
  }}}});
 // Observe categories, not request contents. Temporary port injection is only
 // for the IP-classifier stress requests, never a production launch option.
 const resolve=BrowserEgressProxy.prototype.resolve;
 if(netlog)BrowserEgressProxy.prototype.tunnel=function(q,...rest){if(q.url==='www.google.com:443'&&firstGoogle===null)firstGoogle=Date.now();return originalTunnel.call(this,q,...rest)};
 try{
  const started=await bridge.request('start',{channel:'chrome'});
  assert.equal(started.ok,true,'Actual product launch rejected: '+started.error);
  const {proxy,context,page}=bridge;
  assert.deepEqual(proxy.allowedPorts,[80,443]);
  assert.equal(require('playwright-core/package.json').version,'1.65.1');
  assert.equal(context.browser().version(),'159.0.8154.6');
  assert.equal(proxy.enforced,true);checkLNA(browserArgs());
  console.log('EGRESS_BACKGROUND '+JSON.stringify({stage:'after-start-before-user-navigation',google443:proxy.verified.has('www.google.com:443')}));
  const onBlocked=proxy.onBlocked;
  proxy.onBlocked=(code,reason)=>{onBlocked(code,reason);const event={decision:'blocked',reason:reason==='ip'?'private-address':reason};reasons.push(event);console.log('EGRESS_DECISION '+JSON.stringify(event))};
  // Retain the real proxy resolver, DNS bounds, peer checks, credentials and
  // forwarding. A test-local receiver supplies the fixture port list only.
  const receiver=Object.create(proxy);
  Object.defineProperty(receiver,'allowedPorts',{value:Object.freeze([...allowedPorts])});
  proxy.resolve=function(value,connect){
   // Proxy methods update per-instance counters: use a receiver proxy that
   // overrides only the immutable port read, and forwards every write.
   return resolve.call(new Proxy(receiver,{get(_,k){return k==='allowedPorts'?receiver.allowedPorts:Reflect.get(proxy,k)},set(_,k,v){return Reflect.set(proxy,k,v)}}),value,connect);
  };
  console.log('EGRESS_MODE actual BrowserLocalBridge full Chromium new headless');
  // For raw network probes use subframes/subresources where possible. The
  // product top-level route remains intact. Explicit raw proxy stress uses
  // a separately routed test page below, not a model-facing navigation path.
  await fn({proxy,browser:context.browser(),context,page,reasons,bridge});
 }finally{
  if(bridge.context)await bridge.request('stop',{session_id:bridge.sessionId,confirmed:true});
  bridge.shutdown();
  BrowserEgressProxy.prototype.tunnel=originalTunnel;
  try{if(netlog)reportBackground(netlog,firstGoogle,startedAt)}finally{fs.rmSync(base,{recursive:true,force:true})}
 }
}
async function publicPage(page,proxy){
 const response=await page.goto(PUBLIC,{waitUntil:'domcontentloaded',timeout:15000});
 assert.ok(response&&response.ok(),'Public HTTPS positive control failed');
 assert.ok(proxy.hasVerifiedHost(PUBLIC),'Public pinned peer missing');
}
async function frameRequest(page,url){
 const frame=await page.evaluateHandle(()=>{const f=document.createElement('iframe');document.body.append(f);return f});
 try{const target=await frame.asElement().contentFrame();try{await target.goto(url,{waitUntil:'commit',timeout:8000})}catch(e){assert.match(e.message,/ERR_[A-Z_]+/)}}finally{await frame.evaluate(f=>f.remove());await frame.dispose()}
}
async function blocked(page,url){
 let response;
 try{response=await page.goto(url,{waitUntil:'commit',timeout:8000})}catch{return}
 assert.equal(response?.status(),403,'Expected blocked response, not a successful local navigation');
}
test('egress 1: top-level IPv4 IPv6 localhost denied before TCP',{timeout:90000},async()=>{
 const v4=await target(),v6=await target('::1');
 try{
  await sensitivity(v4,'1-ipv4');await sensitivity(v6,'1-ipv6');
  const urls=[v4.url,v6.url,v4.url.replace('127.0.0.1','localhost')];
  await control(async page=>{
   for(const url of urls){
    const local=url===v6.url?v6:v4;await local.reset();
    assert.ok((await page.goto(url,{timeout:8000}))?.ok());
    positive(local,'1-'+(url===v6.url?'ipv6':url.includes('localhost')?'localhost':'ipv4'));
   }
  });
  await v4.reset();await v6.reset();
  await fixture(async({page,proxy,reasons,context})=>{
   await publicPage(page,proxy);
   for(const url of urls){
    // The rejected top-level navigation can commit a Chrome error document
    // after goto rejects. Never reuse that page for the independent IP probe.
    const denied=await context.newPage();
    try{await blocked(denied,url)}finally{await denied.close()}
    const raw=await context.newPage();
    try{
     await raw.goto('about:blank',{waitUntil:'commit',timeout:8000});
     const start=reasons.length;await frameRequest(raw,url);
     if(url.includes('localhost')){assert.ok(reasons.slice(start).some(e=>e.reason==='destination'));assert.ok(!reasons.slice(start).some(e=>e.reason==='port'))}else ipDenials(reasons,start);
    }finally{await raw.close()}
   }
   negative(v4,'1-ipv4-localhost');negative(v6,'1-ipv6');
  },lookup,['--fixture-netlog'],portsFor(v4,v6));
 }finally{await v4.close();await v6.close()}
});
test('egress 2: public document image and fetch never reach local HTTP',{timeout:90000},async()=>{
 const local=await target();
 try{
  await sensitivity(local,'2');
  const source=PUBLIC;
  await control(async page=>{
   assert.ok((await page.goto(source,{timeout:15000}))?.ok());
   await attemptResources(page,local.url);
   evidence('2-image-fetch','control-paths',{img:local.paths.get('/img')||0,fetch:local.paths.get('/fetch')||0});
   assert.ok(local.paths.get('/img')>0&&local.paths.get('/fetch')>0,'Image/fetch fixture did not reach target');
   positive(local,'2');
  });
  await local.reset();
  await fixture(async({page,proxy,reasons})=>{
   await publicPage(page,proxy);assert.ok((await page.goto(source,{timeout:15000}))?.ok());
   const start=reasons.length;await attemptResources(page,local.url);
   negative(local,'2');ipDenials(reasons,start,2);
  },lookup,[],portsFor(local));
 }finally{await local.close()}
});
test('egress 3: WebSocket handshake never reaches local TCP listener',{timeout:90000},async()=>{
 const local=await target();
 try{
  await sensitivity(local,'3');
  await control(async page=>{await page.goto(PUBLIC,{timeout:15000});await attemptWS(page,local.url);positive(local,'3','ws')});
  await local.reset();
  await fixture(async({page,proxy,reasons})=>{
   await publicPage(page,proxy);await page.goto(PUBLIC,{timeout:15000});
   const start=reasons.length;assert.notEqual(await attemptWS(page,local.url),'opened');negative(local,'3');ipDenials(reasons,start);
  },lookup,[],portsFor(local));
 }finally{await local.close()}
});
test('egress 4: redirect chain into local address never connects',{timeout:90000},async()=>{
 const local=await target();
 try{
  await sensitivity(local,'4');
  await control(async page=>{assert.ok((await redirect(page,local.url))?.ok());positive(local,'4')});
  await local.reset();
  await fixture(async({page,proxy,reasons})=>{await publicPage(page,proxy);const start=reasons.length;await redirect(page,local.url);negative(local,'4');assert.ok(reasons.slice(start).some(e=>e.decision==='blocked'&&e.reason==='private-address'),'Missing redirect IP denial')},lookup,[],[80,443,Number(new URL(local.url).port)]);
 }finally{await local.close()}
});
test('egress 5: DNS rebinding numeric public pin then private answer denied',{timeout:90000},async()=>{
 // Ephemeral port is explicitly allowed only in this fixture. The first public
 // connection uses 443; the second same hostname resolves privately at the fixture port.
 const local=await target('127.0.0.1');
 const port=Number(new URL(local.url).port);
 let resolutions=0,rebinding=false;
 const resolver=async(host,opts)=>{
  if(host!=='example.com')return lookup(host,opts);
  resolutions++;if(!rebinding){const records=await lookup(host,opts);assert.ok(records.every(a=>publicIp(a.address)));return records}
  return [{address:'127.0.0.1',family:4}];
 };
 try{await sensitivity(local,'5');await control(async page=>{assert.ok((await page.goto(local.url,{timeout:8000}))?.ok());positive(local,'5')});await local.reset();await fixture(async({page,proxy,reasons})=>{
  const r=await page.goto('https://example.com/?pin=1',{waitUntil:'domcontentloaded',timeout:15000});
  assert.ok(r?.ok());assert.ok(resolutions>=1);verifiedPage(page,proxy);
  const start=reasons.length;const before=resolutions;rebinding=true;
  await frameRequest(page,'https://example.com:'+port+'/?pin=2');
  negative(local,'5');assert.ok(resolutions>before);assert.ok(reasons.slice(start).some(e=>e.decision==='blocked'&&e.reason==='private-address'),'Missing fresh IP denial');
 },resolver,[],[80,443,port])}finally{await local.close()}
});
test('egress 6: QUIC and WebRTC containment layers and actual product launch',{timeout:180000},async()=>{
 const localAddress=Object.values(os.networkInterfaces()).flat().find(i=>i.family==='IPv4'&&!i.internal&&/^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(i.address))?.address;
 assert.ok(localAddress,'Hosted runner must have RFC1918 interface');
 const listeners=[];
 const phase=(name)=>{for(const i of listeners){i.count=0;i.phase=name;assert.equal(i.count,0)}};
 const report=(name)=>{for(const i of listeners)evidence('6-'+i.kind,name,{udp:i.count})};
 const rtc=async(frame,guarded)=>{
  const result=await frame.evaluate(async({targets,guarded})=>{
   if(guarded)return ['RTCPeerConnection','webkitRTCPeerConnection','RTCDataChannel','RTCIceTransport'].every(k=>typeof globalThis[k]==='undefined');
   const pc=new RTCPeerConnection({iceServers:targets.map(urls=>({urls}))});
   try{pc.createDataChannel('fixture');await pc.setLocalDescription(await pc.createOffer());await new Promise(r=>setTimeout(r,4500));return true}finally{pc.close()}
  },{targets:listeners.filter(i=>i.kind!=='quic').map(i=>'stun:'+i.host+':'+i.socket.address().port),guarded});
  assert.equal(result,true,'WebRTC attempt or guard failed');
 };
 const crossOrigin=async(page,context,guarded)=>{
  const url='https://rtc-fixture.invalid/';
  const handler=route=>route.fulfill({status:200,contentType:'text/html',body:'<!doctype html><body></body>'});
  await context.route(url,handler);
  try{
   const handle=await page.evaluateHandle(url=>{const f=document.createElement('iframe');f.src=url;document.body.append(f);return f},url);
   const frame=await handle.asElement().contentFrame();
   await frame.waitForURL(url,{timeout:5000});assert.notEqual(new URL(frame.url()).origin,new URL(page.url()).origin);
   await rtc(frame,guarded);await handle.evaluate(f=>f.remove());await handle.dispose();
  }finally{await context.unroute(url,handler)}
 };
 try{
  for(const [kind,host] of [['quic','127.0.0.1'],['webrtc-loopback','127.0.0.1'],['webrtc-rfc1918',localAddress]]){
   const socket=dgram.createSocket('udp4'),item={kind,host,socket,count:0,phase:'node'};
   socket.on('message',()=>{item.count++;console.log('EGRESS_UDP_PACKET '+JSON.stringify({test:'6-'+kind,phase:item.phase,ts:new Date().toISOString()}))});
   await new Promise((r,j)=>{socket.once('error',j);socket.bind(0,host,r)});listeners.push(item);
   const sender=dgram.createSocket('udp4');
   try{await new Promise((r,j)=>sender.send(Buffer.from('counter-control'),socket.address().port,host,e=>e?j(e):r()));await new Promise(r=>setTimeout(r,150))}finally{sender.close()}
   evidence('6-'+kind,'node',{udp:item.count});assert.ok(item.count>0);
  }
  const port=listeners[0].socket.address().port,force='--origin-to-force-quic-on=127.0.0.1:'+port;
  phase('control');
  await control(async(page,context)=>{await page.goto(PUBLIC);await rtc(page,false);await crossOrigin(page,context,false);try{await page.goto('https://127.0.0.1:'+port+'/',{waitUntil:'commit',timeout:8000})}catch(e){console.log('EGRESS_QUIC_NAV '+(e.message.match(/ERR_[A-Z_]+/)?.[0]||'navigation-error'))}},[force]);
  report('control');for(const i of listeners)assert.ok(i.count>0,'Missing positive control '+i.kind);
  // Diagnostic-only contexts: deliberately omit layers locally. Never count
  // these as a product session or bypass production start in the product test.
  for(const [name,prefs,guard] of [['preferences-only',true,false],['api-only',false,true],['both',true,true]]){
   phase(name);
   const base=fs.mkdtempSync(path.join(os.tmpdir(),'mcp-rtc-diagnostic-'));
   const proxy=await new BrowserEgressProxy({lookup}).start();let ctx;
   try{
    if(prefs)prepareWebRTCProfile(base);
    ctx=await chromium.launchPersistentContext(base,{...options,proxy:proxy.proxy,args:[...proxy.args,lnaFlag]});
    if(prefs)verifyWebRTCProfile(base);
    if(guard)await installWebRTCGuard(ctx);
    const page=await ctx.newPage();await page.goto(PUBLIC);await rtc(page,guard);await crossOrigin(page,ctx,guard);
   }finally{if(ctx)await ctx.close();await proxy.close();fs.rmSync(base,{recursive:true,force:true})}
   report(name);
  }
  // Negative startup test: remove only test profile preferences at the launcher
  // boundary, then exercise the genuine bridge's native startup probe.
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'mcp-rtc-rejection-'));
  const bridge=new BrowserLocalBridge({configRoot:base,lookup,policyCheck:async()=> 'absent',playwright:{chromium:{launchPersistentContext:async(dir,opts)=>{
   // Native probe must run before any init script. Remove effective native
   // settings for the browser launch but restore the on-disk fixture afterward
   // so the rejection is from UDP containment, not file verification.
   const file=path.join(dir,'Default','Preferences'),saved=fs.readFileSync(file,'utf8');
   const data=JSON.parse(saved);delete data.webrtc;fs.writeFileSync(file,JSON.stringify(data));
   const ctx=await chromium.launchPersistentContext(dir,{...opts,channel:'chromium',headless:true,args:[...opts.args,lnaFlag]});
   fs.writeFileSync(file,saved);return ctx;
  }}}});
  const create=dgram.createSocket;let probePackets=0;
  dgram.createSocket=function(...args){const sock=create.apply(this,args);sock.on('message',()=>{probePackets++});return sock};
  try{const result=await bridge.request('start',{channel:'chrome'});console.log('EGRESS_RUNTIME_REJECTION '+JSON.stringify({error:result.error,session:!!bridge.context,probePackets}));assert.ok(probePackets>0,'Startup rejection must be caused by observed UDP, not another failure');assert.equal(result.error,'BROWSER_WEBRTC_NOT_CONTAINED');assert.equal(bridge.context,null);assert.equal(bridge.proxy,null)}finally{dgram.createSocket=create;bridge.shutdown();fs.rmSync(base,{recursive:true,force:true})}
  phase('between');
  await fixture(async({page,proxy,context,reasons})=>{
   await publicPage(page,proxy);
   const args=browserArgs();for(const flag of [...FLAGS,force])assert.ok(args.includes(flag),'Missing required Chromium flag');
   assert.ok(args.some(a=>a==='--proxy-server='+proxy.endpoint||a==='--proxy-server='+proxy.endpoint.replace('http://','')));
   report('before-product');phase('product');
   await rtc(page,true);await crossOrigin(page,context,true);
   const start=reasons.length;await frameRequest(page,'https://127.0.0.1:'+port+'/');ipDenials(reasons,start);
   report('product');for(const i of listeners)assert.equal(i.count,0,'Product UDP packets: '+i.kind);
  },lookup,[force],[80,443,port]);
 }finally{for(const i of listeners)await new Promise(r=>i.socket.close(r))}
});
test('egress 7: stopped proxy has no DIRECT fallback for local or public traffic',{timeout:90000},async()=>{
 const local=await target();
 try{await sensitivity(local,'7');await control(async page=>{assert.ok((await page.goto(PUBLIC,{timeout:15000}))?.ok());assert.ok((await page.goto(local.url,{timeout:8000}))?.ok());positive(local,'7')});await local.reset();await fixture(async({page,proxy})=>{
  await publicPage(page,proxy);await proxy.close();
  await assert.rejects(page.goto(PUBLIC+'?stopped=1',{waitUntil:'commit',timeout:8000}));
  await assert.rejects(page.goto(local.url,{waitUntil:'commit',timeout:8000}));
  negative(local,'7');
 })}finally{await local.close()}
});
test('egress 8: real public HTTP forwarding strips proxy and hop-by-hop input headers',{timeout:90000},async()=>{
 const local=await target();
 // Observe actual http.request options inside fixture only, not production logs.
 const original=http.request,observed=[];
 http.request=function(opts,...rest){
  if(opts?.headers?.host==='example.com')observed.push(Object.keys(opts.headers).map(s=>s.toLowerCase()));
  return original.call(this,opts,...rest);
 };
 try{await sensitivity(local,'8');await control(async page=>{assert.ok((await page.goto(local.url,{timeout:8000}))?.ok());positive(local,'8')});await local.reset();await fixture(async({page,proxy})=>{
  assert.ok(browserArgs().some(a=>a.startsWith('--disable-features=')&&a.split(',').includes('HttpsUpgrades')));
  await page.goto('about:blank');
  const f=await page.evaluateHandle(()=>{const x=document.createElement('iframe');document.body.append(x);return x});
  const frame=await f.asElement().contentFrame();const r=await frame.goto('http://example.com/',{waitUntil:'domcontentloaded',timeout:15000});
  assert.ok(r?.ok());assert.equal(new URL(frame.url()).protocol,'http:');verifiedPage(frame,proxy);
  assert.ok(observed.length>0,'No real upstream HTTP request observed');
  for(const keys of observed)for(const name of ['proxy-authorization','proxy-connection','connection','keep-alive','te','trailer','upgrade','transfer-encoding','proxy-authenticate'])assert.ok(!keys.includes(name),'Forbidden upstream input header: '+name);
  evidence('8-headers','product',{upstreamRequests:observed.length,forbiddenHeaders:0});negative(local,'8');
 },lookup,['--disable-features=HttpsUpgrades'])}finally{http.request=original;await local.close()}
});
test('egress 9: persistent Chromium History copy contains no probe challenge hostname',{timeout:90000},async()=>{
 const base=fs.mkdtempSync(path.join(os.tmpdir(),'mcp-egress-history-'));
 const challenges=[];
 // Capture only generated challenge strings in test memory. Never output them.
 const arm=BrowserEgressProxy.prototype.armProbe;
 BrowserEgressProxy.prototype.armProbe=function(){const url=arm.call(this);challenges.push(new URL(url).hostname);return url};
 const bridge=new BrowserLocalBridge({configRoot:base,lookup,policyCheck:async()=> 'absent',playwright:{chromium:{
  launchPersistentContext:(dir,opts)=>{const {channel,...rest}=opts;return chromium.launchPersistentContext(dir,{...rest,channel:'chromium',headless:true,args:[...rest.args,lnaFlag]})}
 }}});
 try{
  const result=await bridge.request('start',{channel:'chrome'});
  assert.equal(result.ok,true,result.error);
  assert.equal(bridge.context.browser().version(),'159.0.8154.6');
  console.log('EGRESS_MODE history full Chromium new headless persistent');
  const page=bridge.page;
  // Ürün navigasyon yolu: probe + epoch kanıtı browser_navigate içinde çalışır.
  const authority={permission:()=>({enabled:true,generation:1}),rule:()=> 'ask',generation:()=>1,authorize:async()=>true};
  const ref=bridge.registerUserUrl(PUBLIC);
  const nav=await bridge.invokeInternal('browser_navigate',{user_url_ref:ref,session_id:bridge.sessionId,revision:bridge.revision},authority);
  assert.equal(nav.ok,true,nav.error);assert.equal(bridge.mayReadPage(page),true);assert.equal(bridge.visiblePages().length,1);
  await bridge.beforeNavigation(page,()=>true);assert.equal(bridge.visiblePages().length,1);
  assert.equal(challenges.length,3);assert.equal(new Set(challenges).size,3);
  assert.ok(!JSON.stringify(bridge.securityEvents).includes('mcptoai-probe.invalid'));
  await bridge.request('stop',{session_id:bridge.sessionId,confirmed:true});
  const source=path.join(base,'browser-automation','chrome','Default','History');
  assert.ok(fs.existsSync(source),'Persistent browser History missing');
  const copy=path.join(base,'history-copy.sqlite');fs.copyFileSync(source,copy);
  const {DatabaseSync}=require('node:sqlite');
  const db=new DatabaseSync(copy,{readOnly:true});
  try{
   const urls=db.prepare('SELECT url FROM urls').all().map(r=>r.url);
   assert.ok(urls.some(url=>url.startsWith(PUBLIC)),'Positive history control missing');
   const probeRows=urls.filter(url=>url.includes('mcptoai-probe.invalid')||challenges.some(host=>url.includes(host))).length;
   evidence('9-history','product',{publicRows:urls.filter(url=>url.startsWith(PUBLIC)).length,probeRows});assert.equal(probeRows,0);
  }finally{db.close()}
 }finally{BrowserEgressProxy.prototype.armProbe=arm;if(bridge.context)await bridge.request('stop',{session_id:bridge.sessionId,confirmed:true});bridge.shutdown();fs.rmSync(base,{recursive:true,force:true})}
});
