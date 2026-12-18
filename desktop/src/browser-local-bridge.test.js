'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {BrowserLocalBridge,HIDDEN_CONTEXT}=require('./browser-local-bridge');
const {harness,flush,responseEvent,authority,installNavigation,toolNavigate}=require('../tests/browser-local/bridge-harness.cjs');
test('status does not launch a browser',async()=>{const h=harness();assert.deepEqual(await h.bridge.request('status'),{ok:true,status:null});assert.equal(h.calls.length,0);h.cleanup()});
test('reject arbitrary commands and custom URL/script fields before launch',async()=>{const h=harness();for(const [action,values] of [['evaluate',{script:'alert(1)'}],['navigate',{url:'https://example.com'}],['start',{channel:'chrome',args:['--remote-debugging-port=9222']}],['click',{selector:'button'}]])assert.equal((await h.bridge.request(action,values)).ok,false);assert.equal(h.calls.length,0);h.cleanup()});
test('only Electron main launches OS Chrome/Edge with strict security switches and unique private profile',async()=>{
  const h=harness();const result=await h.bridge.request('start',{channel:'chrome'});assert.equal(result.ok,true);
  const opts=h.calls[0].opts;assert.equal(opts.chromiumSandbox,true);assert.equal(opts.headless,false);
  assert.deepEqual(opts.ignoreDefaultArgs,['--password-store=basic','--use-mock-keychain','--no-sandbox']);
  assert.deepEqual(opts.args,require('./browser-egress-proxy').FLAGS);assert.match(opts.proxy.server,/^http:\/\/127\.0\.0\.1:\d+$/);assert.equal(opts.proxy.password.length,64);assert.ok(!JSON.stringify(opts.args).includes(opts.proxy.password));assert.equal(opts.executablePath,undefined);assert.equal(opts.ignoreAllDefaultArgs,undefined);assert.equal(opts.channel,'chrome');assert.equal(path.basename(h.calls[0].dir),'chrome');assert.equal(path.basename(path.dirname(h.calls[0].dir)),'browser-automation');
  assert.equal(h.bridge.owner,'ai');assert.equal(typeof h.ctx.routeHandler,'function');assert.equal(h.bridge.page.url(),'about:blank');h.cleanup();
});
test('takeover and handback invalidate stale revisions and require local confirmations',async()=>{
 const h=harness();const start=await h.bridge.request('start',{channel:'chrome'});
 const sid=start.status.session_id;
 assert.equal((await h.bridge.request('takeover',{session_id:sid})).ok,false);
 const take=await h.bridge.request('takeover',{session_id:sid,confirmed:true});assert.equal(take.status.owner,'human');
 assert.equal((await h.bridge.request('handback',{session_id:sid,revision:start.status.revision,confirmed:true})).ok,false);
 const hand=await h.bridge.request('handback',{session_id:sid,revision:take.status.revision,confirmed:true});assert.equal(hand.status.owner,'ai');
 assert.equal((await h.bridge.request('stop',{session_id:sid,confirmed:false})).ok,false);assert.equal((await h.bridge.request('stop',{session_id:sid,confirmed:true})).ok,true);
 h.cleanup();
});
test('network handler rejects internal destination, unknown scheme and DNS with mixed private answer',async()=>{
 const h=harness();await h.bridge.request('start',{channel:'chrome'});
 for(const url of ['http://public.example','https://127.0.0.1/','https://169.254.169.254/latest/meta-data','https://localhost/']){
  let stopped=false;await h.ctx.routeHandler({request:()=>({url:()=>url,isNavigationRequest:()=>true,frame:()=>h.ctx.pages()[0].mainFrame()}),abort:async()=>{stopped=true},continue:async()=>{throw Error('unsafe network')}});assert.equal(stopped,true,url);
 }
 h.cleanup();
});
test('request denied after Desktop shutdown; no listening endpoint or Python worker',async()=>{
 const h=harness();await h.bridge.request('start',{channel:'chrome'});h.bridge.shutdown();assert.equal(h.bridge.securityEvents.at(-1).reason,'BROWSER_DESKTOP_CLOSED');assert.equal((await h.bridge.request('start',{channel:'chrome'})).error,'browser_desktop_closed');h.cleanup();
 const src=fs.readFileSync(path.join(__dirname,'browser-local-bridge.js'),'utf8');assert.doesNotMatch(src,/listen\s*\(|net\.createServer|createServer\s*\(|browser-local-jsonl|ELECTRON_RUN_AS_NODE/);
});
test('launch failure remains fail-closed',async()=>{
 const h=harness();h.bridge.playwright={chromium:{launchPersistentContext:async()=>{throw Error('Chrome missing')}}};
 const r=await h.bridge.request('start',{channel:'chrome'});assert.equal(r.ok,false);assert.equal(h.bridge.context,null);h.cleanup();
});
test('response outside a tool navigation epoch is never readable, even with a public-looking peer',async()=>{
 // Grup 3: serverAddr() yetki için kullanılmaz; aracın epoch'u olmayan yanıt okunamaz.
 const events=[];const h=harness();h.bridge.onSecurityEvent=e=>events.push(e);
 try{
  await h.bridge.request('start',{channel:'chrome'});
  const page=h.ctx.pages()[0],frame=page.mainFrame();page.currentUrl='https://public.example/a';
  for(const peer of ['1.1.1.1','127.0.0.1','192.168.20.8']){
   const req={url:()=> 'https://public.example/a',isNavigationRequest:()=>true,frame:()=>frame};
   await responseEvent(page,{request:()=>req,url:()=>req.url(),status:()=>200,serverAddr:async()=>({ipAddress:peer,port:443})});
   assert.equal(h.bridge.mayReadPage(page),false,peer);
  }
  assert.equal(events.length,3);assert.ok(events.every(e=>e.reason==='BROWSER_NAVIGATION_UNVERIFIED'));
  assert.equal(JSON.stringify(events).includes('public.example/a'),false);
 }finally{h.cleanup()}
});
test('tool navigation is readable only with an epoch connection for the final host; serverAddr ignored',async()=>{
 const h=harness();try{
  await h.bridge.request('start',{channel:'chrome'});
  const {result,epochs}=await toolNavigate(h,'https://public.example/');
  assert.equal(result.ok,true,result.error);assert.equal(result.origin,'https://public.example');
  assert.equal(h.bridge.mayReadPage(h.bridge.page),true);assert.ok(epochs.length&&epochs.every(e=>e&&typeof e==='object'));
  assert.ok(h.bridge.approvedOrigins.has('https://public.example'));
 }finally{h.cleanup()}
});
test('successful navigation without final-host epoch proof closes the session',async()=>{
 const h=harness();try{
  await h.bridge.request('start',{channel:'chrome'});const proxy=h.bridge.proxy;
  await assert.rejects(toolNavigate(h,'https://public.example/',{connected:()=>false}),/BROWSER_PROXY_NOT_ENFORCED/);
  assert.equal(h.bridge.context,null);assert.equal(h.bridge.sessionId,null);assert.equal(proxy.closed,true);
 }finally{h.cleanup()}
});
test('redirect to another host needs that final host connection; first host proof is not enough',async()=>{
 const h=harness();try{
  await h.bridge.request('start',{channel:'chrome'});
  await assert.rejects(toolNavigate(h,'https://first.example/',{redirects:['https://second.example/'],connected:host=>host==='first.example'}),/BROWSER_PROXY_NOT_ENFORCED/);
  assert.equal(h.bridge.context,null);
 }finally{h.cleanup()}
});
test('a background connection to another host never authorizes a navigation',async()=>{
 const h=harness();try{
  await h.bridge.request('start',{channel:'chrome'});
  await assert.rejects(toolNavigate(h,'https://example.com/',{connected:host=>host==='www.google.com'}),/BROWSER_PROXY_NOT_ENFORCED/);
 }finally{h.cleanup()}
});
test('consecutive same-host navigations each use a fresh epoch and stay readable',async()=>{
 const h=harness();try{
  await h.bridge.request('start',{channel:'chrome'});
  const a=await toolNavigate(h,'https://public.example/a');assert.equal(a.result.ok,true);
  const b=await toolNavigate(h,'https://public.example/b');assert.equal(b.result.ok,true);
  assert.equal(h.bridge.mayReadPage(h.bridge.page),true);
  assert.notEqual(a.epochs.at(-1),b.epochs.at(-1));
 }finally{h.cleanup()}
});
test('blocked or failed navigation keeps the session but the page is not readable',async()=>{
 const h=harness();try{
  await h.bridge.request('start',{channel:'chrome'});
  const {result}=await toolNavigate(h,'https://public.example/',{fail:true});
  assert.equal(result.ok,false);assert.equal(result.error,'BROWSER_NAVIGATION_FAILED');
  assert.notEqual(h.bridge.context,null);assert.equal(h.bridge.mayReadPage(h.bridge.page),false);
 }finally{h.cleanup()}
});
test('foreign revision change during navigation (new tab) rejects the result',async()=>{
 const h=harness();try{
  await h.bridge.request('start',{channel:'chrome'});
  const other=new EventEmitter();other.mainFrame=()=>({page:()=>other});other.url=()=> 'about:blank';
  await assert.rejects(toolNavigate(h,'https://public.example/',{during:async()=>{h.ctx.emit('page',other)}}),/BROWSER_STALE_REVISION/);
  assert.equal(h.bridge.mayReadPage(h.bridge.page),false);
 }finally{h.cleanup()}
});
test('probe page creation does not change the user revision',async()=>{
 const h=harness();try{
  await h.bridge.request('start',{channel:'chrome'});
  installNavigation(h);const before=h.bridge.revision;
  await h.bridge.beforeNavigation(h.bridge.page,()=>true);
  assert.equal(h.bridge.revision,before);assert.deepEqual(h.bridge.visiblePages(),[h.bridge.page]);
 }finally{h.cleanup()}
});
test('navigate accepts only one reference type; free URLs and unknown refs are denied',async()=>{
 const h=harness();try{
  await h.bridge.request('start',{channel:'chrome'});installNavigation(h);
  const base={session_id:h.bridge.sessionId,revision:h.bridge.revision};
  for(const args of [{...base,url:'https://public.example/'},{...base,user_url_ref:'x',link_id:'y'},{user_url_ref:'x'},{...base,user_url_ref:1}])
   await assert.rejects(h.bridge.invokeInternal('browser_navigate',args,authority()),/BROWSER_INVALID_ARGS/);
  await assert.rejects(h.bridge.invokeInternal('browser_navigate',{...base,user_url_ref:'unknown'},authority()),/browser_navigation_denied/);
  await assert.rejects(h.bridge.invokeInternal('browser_navigate',{...base,origin_root:'https://never.example'},authority()),/browser_navigation_denied/);
  assert.throws(()=>h.bridge.registerUserUrl('http://public.example/'),/browser_url_blocked/);
  assert.throws(()=>h.bridge.registerUserUrl('https://127.0.0.1/'),/browser_network_blocked/);
 }finally{h.cleanup()}
});
test('session list and destructive profile-clear require confirmation and isolate profile deletion',async()=>{
 const h=harness();await h.bridge.request('start',{channel:'chrome'});
 const sid=h.bridge.sessionId,dir=h.calls[0].dir;
 assert.equal((await h.bridge.request('sessions')).status.sites.length,1);
 assert.equal((await h.bridge.request('clear-profile',{session_id:sid})).ok,false);
 assert.equal(fs.existsSync(dir),true);
 const r=await h.bridge.request('clear-profile',{session_id:sid,confirmed:true});assert.equal(r.ok,true);assert.equal(r.cleared,true);
 assert.equal(fs.existsSync(dir),false);h.cleanup();
});

test('site-specific clear requires native session confirmation, clears only exact open HTTPS origin and does not claim IdP logout',async()=>{
 const h=harness();await h.bridge.request('start',{channel:'chrome'});const page=h.ctx.pages()[0];page.currentUrl='https://studio.youtube.com/channel/ABC';
 const sid=h.bridge.sessionId;assert.equal((await h.bridge.request('close-site-session',{session_id:sid,origin:'https://studio.youtube.com'})).ok,false);
 assert.equal((await h.bridge.request('close-site-session',{session_id:sid,origin:'https://evil.example',confirmed:true})).error,'browser_origin_not_open');
 const result=await h.bridge.request('close-site-session',{session_id:sid,origin:'https://studio.youtube.com',confirmed:true});
 assert.equal(result.ok,true);assert.equal(result.identityProviderMayRemain,true);
 assert.equal(h.ctx.cdpCleared.method,'Storage.clearDataForOrigin');assert.equal(h.ctx.cdpCleared.args.origin,'https://studio.youtube.com');
 assert.equal(h.ctx.cookiesCleared.domain,'studio.youtube.com');assert.equal(page.wasCleared,true);
 h.cleanup();
});

test('bfcache-like same-origin history restore cannot reuse a previous navigation proof',async()=>{
 const h=harness();try{
  await h.bridge.request('start',{channel:'chrome'});
  assert.equal((await toolNavigate(h,'https://public.example/')).result.ok,true);
  const page=h.bridge.page,frame=page.mainFrame();assert.equal(h.bridge.mayReadPage(page),true);
  page.emit('framenavigated',frame);assert.equal(h.bridge.mayReadPage(page),false);
 }finally{h.cleanup()}
});
test('late response after the navigation ended cannot restore readability',async()=>{
 const h=harness();try{
  await h.bridge.request('start',{channel:'chrome'});
  assert.equal((await toolNavigate(h,'https://public.example/')).result.ok,true);
  const page=h.bridge.page,frame=page.mainFrame();
  const second={isNavigationRequest:()=>true,frame:()=>frame};
  page.emit('request',second);assert.equal(h.bridge.mayReadPage(page),false);
  // Epoch kapandıktan sonra gelen yanıt kanıt oluşturamaz.
  await responseEvent(page,{request:()=>second,url:()=>page.url(),status:()=>200});
  assert.equal(h.bridge.mayReadPage(page),false);
 }finally{h.cleanup()}
});
test('local transitions record exactly four success events and stale stop is denied',async()=>{
 const h=harness();const events=[];h.bridge.onSecurityEvent=e=>events.push(e);
 try{
 const {status}=await h.bridge.request('start',{channel:'chrome'}),sid=status.session_id;
 assert.equal((await h.bridge.request('stop',{session_id:'stale',confirmed:true})).ok,false);
 const take=await h.bridge.request('takeover',{session_id:sid,confirmed:true});
 assert.equal((await h.bridge.request('handback',{session_id:sid,revision:status.revision,confirmed:true})).ok,false);
 assert.equal((await h.bridge.request('handback',{session_id:sid,revision:take.status.revision,confirmed:true})).ok,true);
 h.ctx.pages()[0].currentUrl='https://public.example/';
 assert.equal((await h.bridge.request('close-site-session',{session_id:sid,origin:'https://public.example',confirmed:true})).ok,true);
 assert.equal((await h.bridge.request('clear-profile',{session_id:sid,confirmed:true})).ok,true);
 assert.deepEqual(events.map(e=>e.reason),['BROWSER_TAKEOVER_SUCCESS','BROWSER_HANDBACK_SUCCESS','BROWSER_SITE_SESSION_CLEARED','BROWSER_PROFILE_CLEARED']);
 assert.ok(events.every(e=>e.type==='browser_activity'&&e.origin==='unknown'));
 }finally{h.cleanup()}
});
test('handback invalidates proof acquired during human browsing',async()=>{
 const h=harness();try{
 const {status}=await h.bridge.request('start',{channel:'chrome'}),sid=status.session_id;
 await h.bridge.request('takeover',{session_id:sid,confirmed:true});
 const page=h.ctx.pages()[0];page.currentUrl='https://public.example/';h.bridge.proxy.verified.add('public.example:443');
 const req={isNavigationRequest:()=>true,frame:()=>page.mainFrame()};
 await responseEvent(page,{request:()=>req,url:()=>page.url(),serverAddr:async()=>({ipAddress:'1.1.1.1'})});
 assert.equal(h.bridge.mayReadPage(page),false);
 await h.bridge.request('handback',{session_id:sid,revision:h.bridge.revision,confirmed:true});
 assert.equal(h.bridge.mayReadPage(page),false);
 }finally{h.cleanup()}
});

test('top-level peer verification ignores subresource and subframe responses',async()=>{
 const h=harness();try{
 await h.bridge.request('start',{channel:'chrome'});const page=h.ctx.pages()[0];page.currentUrl='https://public.example/';h.bridge.proxy.verified.add('public.example:443');
 let calls=0;const remote=async()=>{calls++;return {ipAddress:'1.1.1.1'}};
 await responseEvent(page,{request:()=>({isNavigationRequest:()=>false,frame:()=>page.mainFrame()}),serverAddr:remote});
 await responseEvent(page,{request:()=>({isNavigationRequest:()=>true,frame:()=>({})}),serverAddr:remote});
 assert.equal(calls,0);assert.equal(h.bridge.mayReadPage(page),false);
 }finally{h.cleanup()}
});
test('dedicated profile must not redirect via symlink or Windows junction to a daily profile',async()=>{
 const h=harness();try{
 const daily=path.join(h.base,'daily-profile');fs.mkdirSync(daily);fs.writeFileSync(path.join(daily,'marker'),'untouched');
 const parent=path.join(h.base,'browser-automation');fs.mkdirSync(parent);
 fs.symlinkSync(daily,path.join(parent,'chrome'),process.platform==='win32'?'junction':'dir');
 assert.equal((await h.bridge.request('start',{channel:'chrome'})).error,'browser_profile_unsafe');
 assert.equal(h.calls.length,0);assert.equal(fs.readFileSync(path.join(daily,'marker'),'utf8'),'untouched');
 }finally{h.cleanup()}
});
test('Chrome and Edge use distinct non-default profile directories',async()=>{
 const h=harness();try{
 let r=await h.bridge.request('start',{channel:'chrome'});
 await h.bridge.request('stop',{session_id:r.status.session_id,confirmed:true});
 r=await h.bridge.request('start',{channel:'msedge'});assert.equal(r.ok,true);
 assert.notEqual(h.calls[0].dir,h.calls[1].dir);
 assert.equal(h.calls[1].dir,path.join(h.base,'browser-automation','msedge'));
 }finally{h.cleanup()}
});

test('Desktop shutdown during pending browser launch records interruption and closes late context',async()=>{
 const h=harness();try{
 let resolveLaunch,closed=0;
 h.ctx.close=async()=>{closed++;h.ctx.emit('close')};
 h.bridge.playwright.chromium.launchPersistentContext=()=>new Promise(r=>{resolveLaunch=r});
 const pending=h.bridge.request('start',{channel:'chrome'});
 while(!resolveLaunch)await new Promise(r=>setImmediate(r));
 h.bridge.shutdown();resolveLaunch(h.ctx);
 assert.equal((await pending).error,'browser_desktop_closed');
 assert.equal(closed,1);assert.equal(h.bridge.context,null);
 assert.equal(h.bridge.securityEvents.at(-1).reason,'BROWSER_DESKTOP_CLOSED');
 }finally{h.cleanup()}
});

test('unproxied launch is rejected and closes context and proxy',async()=>{
 const h=harness();let closed=0;
 h.ctx.close=async()=>{closed++;h.ctx.emit('close')};
 h.bridge.playwright.chromium.launchPersistentContext=async()=>h.ctx;
 try{
  const result=await h.bridge.request('start',{channel:'chrome'});
  assert.equal(result.error,'BROWSER_PROXY_NOT_ENFORCED');assert.equal(closed,1);assert.equal(h.bridge.context,null);assert.equal(h.bridge.proxy,null);
 }finally{h.cleanup()}
});
test('managed proxy policy blocks launch before profile or proxy creation',async()=>{
 const h=harness();h.bridge.policyCheck=async()=> 'detected';
 try{assert.equal((await h.bridge.request('start',{channel:'chrome'})).error,'BROWSER_PROXY_NOT_ENFORCED');assert.equal(h.calls.length,0);assert.equal(h.bridge.proxy,null)}
 finally{h.cleanup()}
});
test('post-navigation missing proxy observation revokes session and closes context',async()=>{
 const h=harness();
 try{
  assert.equal((await h.bridge.request('start',{channel:'chrome'})).ok,true);
  const proxy=h.bridge.proxy,page=h.bridge.page;
  page.currentUrl='https://example.com/';
  await assert.rejects(h.bridge.verifyNavigation(page),/BROWSER_PROXY_NOT_ENFORCED/);
  assert.equal(proxy.closed,true);assert.equal(h.bridge.context,null);assert.equal(h.bridge.sessionId,null);
 }finally{h.cleanup()}
});

test('unknown or inaccessible policy logs category and still requires probe',async()=>{
 for(const policyCheck of [async()=> 'unknown',async()=>{throw Error('permission denied')}]) {
  const h=harness();const logs=[];h.bridge.policyCheck=policyCheck;h.bridge.policyLog=r=>logs.push(r);
  try{assert.equal((await h.bridge.request('start',{channel:'chrome'})).ok,true);assert.deepEqual(logs,['BROWSER_MANAGED_PROXY_POLICY_UNKNOWN']);assert.equal(h.bridge.proxy.enforced,true)}
  finally{h.cleanup()}
 }
 const h=harness();h.bridge.policyCheck=async()=> 'unknown';h.bridge.playwright.chromium.launchPersistentContext=async()=>h.ctx;
 try{assert.equal((await h.bridge.request('start',{channel:'chrome'})).error,'BROWSER_PROXY_NOT_ENFORCED')}finally{h.cleanup()}
});

test('fresh pre-navigation probe detects mid-session proxy bypass before target navigation',async()=>{
 const h=harness();try{
  assert.equal((await h.bridge.request('start',{channel:'chrome'})).ok,true);
  const proxy=h.bridge.proxy,page=h.bridge.page;
  proxy.verified.add('example.com:443');
  const seen=[];let bypass=false;
  h.ctx.newPage=async()=>({evaluate:async(_,url)=>{seen.push(url);if(!bypass)await page.evaluate(null,url)},close:async()=>{}});
  await h.bridge.beforeNavigation(page,()=>true);
  assert.equal(proxy.enforced,true);
  bypass=true;
  await assert.rejects(h.bridge.beforeNavigation(page,()=>true),/BROWSER_PROXY_NOT_ENFORCED/);
  assert.equal(seen.length,2);assert.notEqual(seen[0],seen[1]);
  assert.ok(seen.every(u=>u.endsWith('.mcptoai-probe.invalid/')));
  assert.equal(h.bridge.context,null);assert.equal(proxy.closed,true);
 }finally{h.cleanup()}
});

test('probe hidden from visible tabs, snapshot tickets and Activity; closed after use',async()=>{
 const h=harness();try{
  assert.equal((await h.bridge.request('start',{channel:'chrome'})).ok,true);
  const page=h.bridge.page,events=[],original=page.url();let closed=0;
  h.bridge.onSecurityEvent=e=>events.push(e);
  const probe={url:()=> 'about:blank',evaluate:async(_,url)=>{
   assert.deepEqual(h.bridge.visiblePages(),[page]);
   assert.equal(h.bridge.status().status.sites.length,1);
   assert.throws(()=>require('./browser-read-boundary').readTicket(h.bridge,probe),/BROWSER_READ_BLOCKED/);
   await page.evaluate(null,url);
  },close:async()=>{closed++}};
  h.ctx.newPage=async()=>probe;h.ctx.pages=()=>closed?[page]:[page,probe];
  await h.bridge.beforeNavigation(page,()=>true);
  assert.equal(closed,1);assert.equal(page.url(),original);assert.deepEqual(events,[]);
  assert.deepEqual(h.bridge.visiblePages(),[page]);
 }finally{h.cleanup()}
});

test('production browser proxy has exactly immutable ports 80 and 443',async()=>{
 const h=harness();try{assert.equal((await h.bridge.request('start',{channel:'chrome'})).ok,true);
 assert.deepEqual(h.bridge.proxy.allowedPorts,[80,443]);assert.ok(Object.isFrozen(h.bridge.proxy.allowedPorts));
 assert.throws(()=>h.bridge.proxy.allowedPorts.push(8443),TypeError);
 }finally{h.cleanup()}
});

test('WebRTC containment failure closes unpublished session',async()=>{
 const h=harness();try{
  h.bridge._verifyWebRTC=async()=>{throw Error('BROWSER_WEBRTC_NOT_CONTAINED')};
  const r=await h.bridge.request('start',{channel:'chrome'});
  assert.equal(r.error,'BROWSER_WEBRTC_NOT_CONTAINED');assert.equal(h.bridge.context,null);assert.equal(h.bridge.proxy,null);
  assert.equal(h.bridge.securityEvents.at(-1).reason,'BROWSER_WEBRTC_NOT_CONTAINED');
 }finally{h.cleanup()}
});

test('cross-host redirect is readable when the final host was connected in this epoch',async()=>{
 const h=harness();try{
  await h.bridge.request('start',{channel:'chrome'});
  const {result}=await toolNavigate(h,'https://first.example/',{redirects:['https://second.example/landing']});
  assert.equal(result.ok,true,result.error);assert.equal(result.origin,'https://second.example');assert.equal(h.bridge.mayReadPage(h.bridge.page),true);
 }finally{h.cleanup()}
});
test('same-URL navigation (page already at target) is verified at commit, not at response',async()=>{
 const h=harness();try{
  await h.bridge.request('start',{channel:'chrome'});
  assert.equal((await toolNavigate(h,'https://public.example/')).result.ok,true);
  const ref=h.bridge.registerUserUrl('https://public.example/');
  const again=await h.bridge.invokeInternal('browser_navigate',{user_url_ref:ref,session_id:h.bridge.sessionId,revision:h.bridge.revision},authority());
  assert.equal(again.ok,true,again.error);assert.equal(h.bridge.mayReadPage(h.bridge.page),true);
  const root=await h.bridge.invokeInternal('browser_navigate',{origin_root:'https://public.example',session_id:h.bridge.sessionId,revision:h.bridge.revision},authority());
  assert.equal(root.ok,true,root.error);assert.equal(h.bridge.mayReadPage(h.bridge.page),true);
 }finally{h.cleanup()}
});
test('a foreign same-tab navigation request during the tool navigation is stale and unreadable',async()=>{
 const h=harness();try{
  await h.bridge.request('start',{channel:'chrome'});
  await assert.rejects(toolNavigate(h,'https://public.example/',{foreignRequest:true}),/BROWSER_STALE_REVISION/);
  assert.equal(h.bridge.mayReadPage(h.bridge.page),false);assert.ok(h.bridge.context,'session stays open');
 }finally{h.cleanup()}
});
test('a tab opened while the probe page is created is not hidden as a probe',async()=>{
 const h=harness();try{
  await h.bridge.request('start',{channel:'chrome'});
  const {EventEmitter}=require('node:events');const extra=new EventEmitter();const xf={};extra.mainFrame=()=>xf;extra.url=()=> 'about:blank';
  const before=h.bridge.revision;
  await assert.rejects(toolNavigate(h,'https://public.example/',{probeExtra:extra}),/BROWSER_STALE_REVISION/);
  assert.ok(h.bridge.tabIds.has(extra),'extra tab attached as a user tab');assert.ok(h.bridge.revision>before);
  assert.equal(h.bridge.mayReadPage(h.bridge.page),false);
 }finally{h.cleanup()}
});
test('response that does not match the committed document is not readable and keeps the session',async()=>{
 const h=harness();try{
  await h.bridge.request('start',{channel:'chrome'});
  const {result}=await toolNavigate(h,'https://public.example/',{commitUrl:'https://public.example/other'});
  assert.equal(result.ok,false);assert.equal(result.error,'BROWSER_NAVIGATION_FAILED');
  assert.equal(h.bridge.mayReadPage(h.bridge.page),false);assert.ok(h.bridge.context);
 }finally{h.cleanup()}
});

test('human navigation permits long public HTTPS authentication URLs and fragments without granting AI read access',async()=>{
 const h=harness();try{
  const start=await h.bridge.request('start',{channel:'chrome'});
  await h.bridge.request('takeover',{session_id:start.status.session_id,confirmed:true});
  const page=h.bridge.page,frame=page.mainFrame();
  for(const url of ['https://public.example/auth?state='+ 'a'.repeat(5000),'https://public.example/auth#callback']){
   let continued=false,blocked=false;
   const req={url:()=>url,isNavigationRequest:()=>true,frame:()=>frame};
   await h.ctx.routeHandler({request:()=>req,abort:async()=>{blocked=true},continue:async()=>{continued=true}});
   assert.equal(continued,true);assert.equal(blocked,false);
   await responseEvent(page,{request:()=>req,url:()=>url,status:()=>200});
   assert.equal(h.bridge.mayReadPage(page),false);
  }
 }finally{h.cleanup()}
});
test('human navigation retains network destination restrictions and AI keeps strict URL rules',async()=>{
 const h=harness();try{
  const start=await h.bridge.request('start',{channel:'chrome'});
  const take=await h.bridge.request('takeover',{session_id:start.status.session_id,confirmed:true});
  const page=h.bridge.page,frame=page.mainFrame();
  async function blocked(url){let denied=false;await h.ctx.routeHandler({request:()=>({url:()=>url,isNavigationRequest:()=>true,frame:()=>frame}),abort:async()=>{denied=true},continue:async()=>{}});return denied}
  for(const url of ['https://127.0.0.1/','https://192.168.1.1/','https://localhost/','https://internal.local/','http://public.example/','https://public.example:8080/','https://user:pass@public.example/','file:///etc/passwd'])assert.equal(await blocked(url),true,url);
  await h.bridge.request('handback',{session_id:start.status.session_id,revision:take.status.revision,confirmed:true});
  assert.equal(await blocked('https://public.example/auth?state='+ 'a'.repeat(5000)),true);
  assert.equal(await blocked('https://public.example/auth#callback'),true);
 }finally{h.cleanup()}
});

test('production turn resolver never falls back to previously registered URL references',async()=>{
 const h=harness();try{
  await h.bridge.request('start',{channel:'chrome'});
  const legacy=h.bridge.registerUserUrl('https://public.example/');
  const args={user_url_ref:legacy,session_id:h.bridge.sessionId,revision:h.bridge.revision};
  await assert.rejects(h.bridge.invokeInternal('browser_navigate',args,{...authority(),resolveUserUrl:()=>null}),/browser_navigation_denied/);
 }finally{h.cleanup()}
});
