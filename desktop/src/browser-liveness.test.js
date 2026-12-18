'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {DesktopHeartbeat,endpointPath,tag,verifyTag}=require('./browser-liveness');
const {BrowserLocalBridge}=require('./browser-local-bridge');
const {readTicket,verifyReadTicket}=require('./browser-read-boundary');
test('socket path rejects UTF-8 overflow and long home path, no fallback',()=>{
 for(const [platform,limit] of [['darwin',104],['linux',108]]){
  const suffix='/browser.sock';
  const root='/'+'x'.repeat(limit-2-suffix.length);
  assert.equal(Buffer.byteLength(endpointPath(root,platform)),limit-1);
  assert.throws(()=>endpointPath(root+'x',platform),/BROWSER_SOCKET_PATH_TOO_LONG/);
  assert.throws(()=>endpointPath('/home/'+'é'.repeat(90),platform),/BROWSER_SOCKET_PATH_TOO_LONG/);
 }
});
test('constant-time binary HMAC verification rejects bad or malformed tags',()=>{
 const key=Buffer.alloc(32,7),challenge='a'.repeat(64);
 const expected=tag(key,'ack',challenge,1);
 assert.equal(verifyTag(expected,expected),true);
 assert.equal(verifyTag(tag(key,'ack',challenge,2),expected),false);
 assert.equal(verifyTag('a',expected),false);
 assert.equal(verifyTag('z'.repeat(64),expected),false);
});
test('suspend, resume and late heartbeat cannot revive an invalidated Desktop',()=>{
 let now=0,invalidated=0;
 const channel=new DesktopHeartbeat({clock:()=>now,invalidate:()=>invalidated++,reconnect:false});
 channel.key=Buffer.alloc(32,1);channel.deadline=15000;channel.authenticated=true;
 assert.equal(channel.live(),true);
 channel.suspend();
 assert.equal(channel.live(),false);assert.equal(invalidated,1);
 assert.throws(()=>channel.receive(Buffer.from('1 '+ 'a'.repeat(64)+'\n')),/LIVENESS/);
 const late=new DesktopHeartbeat({clock:()=>now,invalidate:()=>invalidated++,reconnect:false});
 late.key=Buffer.alloc(32,2);late.authenticated=true;late.deadline=15000;
 now=15000;late.tick();assert.equal(late.live(),false);assert.equal(invalidated,2);
});
test('unsafe endpoint directory and symlink fail closed without modification',t=>{
 if(process.platform==='win32')return; // Windows ACL negative tests are in native integration.
 const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
 const root=fs.mkdtempSync(path.join('/tmp','mcp-dir-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const bad=path.join(root,'bad');fs.mkdirSync(bad,{mode:0o755});
 const link=path.join(root,'link');fs.symlinkSync(bad,link);
 for(const target of [bad,link]){
  const logs=[];const channel=new DesktopHeartbeat({root:target,reconnect:false,log:r=>logs.push(r)});
  channel.start();assert.equal(channel.live(),false);assert.equal(channel.key,null);
  assert.deepEqual(logs,['BROWSER_CHANNEL_UNTRUSTED']);
  assert.equal(fs.existsSync(path.join(target,'browser-session.json')),false);
 }
 assert.equal(fs.statSync(bad).mode&0o777,0o755);
 assert.equal(fs.lstatSync(link).isSymbolicLink(),true);
});
test('fake server and reflected client proof receive only public hello',async t=>{
 const fs=require('node:fs'),path=require('node:path'),net=require('node:net'),crypto=require('node:crypto'),os=require('node:os');
 for(const reflection of [false,true]){
  const root=fs.mkdtempSync(path.join(process.platform==='win32'?os.tmpdir():'/tmp','mcp-fake-'));
  const channel=new DesktopHeartbeat({root:process.platform==='win32'?path.join(root,'browser-private'):root,configRoot:root,reconnect:false});
  let server;
  try{
   // Start before the test listener; tick will connect once it appears.
   channel.start();
   assert.ok(channel.key,'fixture launch key');
   const received=[];
   const done=new Promise((resolve,reject)=>{
    server=net.createServer(socket=>{
     let data='';socket.on('data',b=>{
      data+=b.toString('ascii');
      if(!data.includes('\n')||received.length)return;
      const hello=data.split('\n')[0];received.push(hello);
      const [,nonce,id]=hello.split(' '),sn=crypto.randomBytes(32).toString('hex');
      // Reflection uses the test key only to construct an adversarial client-role MAC.
      const mac=reflection?tag(channel.key,'client-proof',nonce+':'+sn+':'+id,0):'0'.repeat(64);
      socket.write('server '+sn+' '+mac+'\n');
     });
     socket.on('close',()=>resolve(data));socket.on('error',reject);
    });
    server.on('error',reject);
   });
   await new Promise(resolve=>server.listen(channel.endpoint,resolve));
   if(process.platform!=='win32')fs.chmodSync(channel.endpoint,0o600);
   // Windows initial connect may already be pending; allow a fresh tick.
   await new Promise(r=>setTimeout(r,100));
   channel.tick();
   const data=await Promise.race([done,new Promise((_,reject)=>{const timeout=setTimeout(()=>reject(Error('fake server timeout')),8000);timeout.unref()})]);
   assert.match(data,/^hello [a-f0-9]{64} [a-f0-9]{32}\n$/);
   assert.equal(channel.live(),false);
  }finally{channel.stop('fixture_done');if(server)await new Promise(r=>server.close(r));fs.rmSync(root,{recursive:true,force:true})}
 }
});

const {harness,toolNavigate}=require('../tests/browser-local/bridge-harness.cjs');
test('channel loss invalidates a previously admitted read ticket and session',async()=>{
 const {readTicket,verifyReadTicket}=require('./browser-read-boundary');
 const h=harness();try{
  await h.bridge.request('start',{channel:'chrome'});
  const old=h.bridge.sessionId;
  // Sayfa yalnızca araç navigasyonu ve epoch kanıtıyla okunabilir olur.
  const {result}=await toolNavigate(h,'https://public.example/');assert.equal(result.ok,true,result.error);
  const page=h.bridge.page;
  const ticket=readTicket(h.bridge,page);assert.equal(verifyReadTicket(h.bridge,ticket),true);
  h.bridge.channelLive=()=>false;h.bridge.invalidateAutomation();
  assert.equal(verifyReadTicket(h.bridge,ticket),false);assert.notEqual(h.bridge.sessionId,old);assert.equal(h.bridge.owner,'human');assert.equal(h.bridge.mayReadPage(page),false);
 }finally{h.cleanup()}
});
