'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const net=require('node:net');
const http=require('node:http');
const {BrowserEgressProxy,pinnedDestination,cleanHeaders,FLAGS,LIMITS}=require('./browser-egress-proxy');
test('deny private, mapped, special, disallowed port and mixed DNS before dialing',async()=>{
 for(const host of ['localhost','127.0.0.1','[::1]','10.0.0.1','172.16.0.1','192.168.1.1','169.254.169.254','100.64.0.1','[fc00::1]','[fe80::1]','[::ffff:127.0.0.1]','0.0.0.1','224.0.0.1','[::]'])await assert.rejects(pinnedDestination(host+':443',true));
 await assert.rejects(pinnedDestination('example.com:8443',true));
 await assert.rejects(pinnedDestination('example.com:443',true,async()=>[{address:'1.1.1.1',family:4},{address:'10.0.0.1',family:4}]));
});
test('DNS pinning resolves once and returns numeric verified endpoint',async()=>{
 let calls=0;
 const d=await pinnedDestination('example.com:443',true,async()=>[{address:++calls===1?'1.1.1.1':'127.0.0.1',family:4}]);
 assert.equal(calls,1);assert.equal(d.address,'1.1.1.1');
 assert.ok(FLAGS.includes('--proxy-bypass-list=<-loopback>'));
});
test('actual loopback proxy refuses CONNECT and HTTP with no target request',async()=>{
 const proxy=await new BrowserEgressProxy().start();
 let received=0;const target=http.createServer((q,r)=>{received++;r.end()});
 await new Promise(r=>target.listen(0,'127.0.0.1',r));
 try{
  for(const request of ['CONNECT 127.0.0.1:443 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n','GET http://127.0.0.1:'+target.address().port+'/ HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n']){
   const data=await new Promise((resolve,reject)=>{
    const s=net.connect(proxy.server.address().port,'127.0.0.1',()=>s.write(request.replace('\r\n','\r\nProxy-Authorization: '+proxy.expectedAuth+'\r\n')));let buf='';
    s.on('data',b=>buf+=b);s.on('end',()=>resolve(buf));s.on('error',reject);
   });assert.match(data,/403 Forbidden/);
  }
  assert.equal(received,0);assert.equal(proxy.denials,2);
 }finally{await proxy.close();await new Promise(r=>target.close(r))}
});
function raw(proxy,request){
 return new Promise((resolve,reject)=>{
  const s=net.connect(proxy.server.address().port,'127.0.0.1',()=>s.write(request));let buf='';
  s.on('data',b=>buf+=b);s.on('end',()=>resolve(buf));s.on('error',reject);
 });
}
test('missing/wrong credentials rejected before DNS for HTTP CONNECT and Upgrade',async()=>{
 let lookups=0;const p=await new BrowserEgressProxy({lookup:async()=>{lookups++;return []}}).start();
 try{
  for(const auth of ['', 'Proxy-Authorization: Basic Zm9vOmJhcg==\r\n']){
   for(const line of ['CONNECT example.com:443','GET http://example.com/','GET ws://example.com/']){
    const out=await raw(p,line+' HTTP/1.1\r\nHost: example.com\r\n'+auth+'Connection: '+(line.includes('ws:')?'Upgrade\r\nUpgrade: websocket':'close')+'\r\n\r\n');
    assert.match(out,/407/);
   }
  }
  assert.equal(lookups,0);assert.equal(Buffer.from(p.password,'hex').length,32);
  const next=new BrowserEgressProxy();assert.notEqual(p.password,next.password);assert.notEqual(p.username,next.username);await next.close();
  assert.ok(!JSON.stringify(p.args).includes(p.password));
 }finally{await p.close()}
});
test('bounded concurrent clients are rejected and capacity recovers',{timeout:10000},async()=>{
 const p=await new BrowserEgressProxy().start();const clients=[];
 try{
  for(let i=0;i<LIMITS.connections;i++){
   const s=net.connect(p.server.address().port,'127.0.0.1');s.on('error',()=>{});clients.push(s);
   await new Promise(r=>s.once('connect',r));
  }
  const extra=net.connect(p.server.address().port,'127.0.0.1');
  await new Promise((resolve,reject)=>{const timer=setTimeout(()=>{extra.destroy();reject(Error('capacity did not reject'))},2000);extra.on('error',()=>{});extra.on('close',()=>{clearTimeout(timer);resolve()})});
  assert.ok(p.sockets.size<=LIMITS.connections);
  const drained=Promise.all([...p.sockets].map(s=>new Promise(r=>s.once('close',r))));
  for(const s of clients)s.destroy();
  await drained;
  assert.match(await raw(p,'GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n'),/407/);
 }finally{for(const s of clients)s.destroy();await p.close()}
});
test('hop-by-hop and nominated headers stripped',()=>{
 assert.deepEqual(cleanHeaders({'proxy-authorization':'secret','proxy-connection':'keep-alive',connection:'x-secret, keep-alive','x-secret':'hidden','keep-alive':'timeout=5',te:'trailers',trailer:'x',upgrade:'websocket','transfer-encoding':'chunked','proxy-authenticate':'Basic',host:'example.com',accept:'text/html'}),{host:'example.com',accept:'text/html'});
});
test('DNS deadline rejects without freeing unresolved lookup slot prematurely',{timeout:8000},async()=>{
 let finish;const p=await new BrowserEgressProxy({lookup:()=>new Promise(r=>{finish=r})}).start();
 try{
  const out=await raw(p,'CONNECT example.com:443 HTTP/1.1\r\nHost: example.com\r\nProxy-Authorization: '+p.expectedAuth+'\r\n\r\n');
  assert.match(out,/403/);assert.equal(p.pendingDns,1);finish([]);await new Promise(r=>setImmediate(r));assert.equal(p.pendingDns,0);
 }finally{finish?.([]);await p.close()}
});
test('one-use authenticated HTTP or CONNECT probe never reaches DNS or upstream',async()=>{
 for(const connect of [false,true]){
  let lookups=0;const p=await new BrowserEgressProxy({lookup:async()=>{lookups++;return []}}).start();
  try{
   const url=p.armProbe();assert.match(url,/^http:\/\/[0-9a-f]{32}\.mcptoai-probe\.invalid\/$/);
   const line=(connect?'CONNECT '+new URL(url).hostname+':443':'GET '+url)+' HTTP/1.1\r\nHost: '+new URL(url).hostname+'\r\nConnection: close\r\n';
   assert.match(await raw(p,line+'\r\n'),/407/);assert.equal(p.enforced,false);
   const request=line+'Proxy-Authorization: '+p.expectedAuth+'\r\n\r\n';
   assert.match(await raw(p,request),connect?/403/:/204/);assert.equal(p.enforced,true);assert.equal(p.probe,null);
   assert.match(await raw(p,request),/403/);assert.equal(lookups,0);
   assert.equal(p.hasVerifiedHost(url),false);
   const next=p.armProbe();assert.notEqual(next,url);assert.equal(p.enforced,false);assert.throws(()=>p.armProbe(),/BROWSER_PROXY_NOT_ENFORCED/);
   assert.match(await raw(p,request),/403/);assert.equal(p.enforced,false);assert.equal(lookups,0);
  }finally{await p.close()}
 }
});
test('explicit fixture port never permits private IP; denial reason is IP not port',async()=>{
 const p=await new BrowserEgressProxy({allowedPorts:[80,443,18080],lookup:async()=>[{address:'127.0.0.2',family:4}]}).start();
 try{
  const out=await raw(p,'GET http://example.com:18080/ HTTP/1.1\r\nHost: example.com:18080\r\nProxy-Authorization: '+p.expectedAuth+'\r\nConnection: close\r\n\r\n');
  assert.match(out,/X-MCPtoAI-Egress: blocked/i);assert.match(out,/X-MCPtoAI-Egress-Reason: ip/i);assert.doesNotMatch(out,/127\.0\.0\.2|example\.com/);
 }finally{await p.close()}
});
// Navigasyon epoch'u: yalnızca mevcut epoch içinde başarıyla kurulan CONNECT kanıt sayılır.
function epochProxy(gate){
 const p=new BrowserEgressProxy({lookup:async()=>{await gate();return [{address:'93.184.215.14',family:4}]}});
 // Test-only örnek yaması: gerçek ağa çıkmadan başarılı bir upstream taklidi.
 p.dial=async()=>{const {PassThrough}=require('node:stream');const u=new PassThrough();u.destroy=()=>{};return u};
 return p;
}
function connect(p,host){
 return new Promise(resolve=>{
  const s=net.connect(p.server.address().port,'127.0.0.1',()=>s.write('CONNECT '+host+':443 HTTP/1.1\r\nHost: '+host+':443\r\nProxy-Authorization: '+p.expectedAuth+'\r\n\r\n'));
  let buf='';s.on('data',b=>{buf+=b;if(buf.includes('\r\n\r\n')){resolve({buf,s})}});s.on('close',()=>resolve({buf,s}));s.on('error',()=>{});
 });
}
test('navigation epoch records only CONNECTs established inside the current epoch',async()=>{
 const p=epochProxy(async()=>{});await p.start();p.enforced=true;
 try{
  const a=p.beginNavigation();
  const {buf,s}=await connect(p,'example.com');assert.match(buf,/200 Connection Established/);
  assert.equal(p.hasNavigationConnection(a,'https://example.com/x'),true);
  assert.equal(p.hasNavigationConnection(a,'https://other.example/'),false);
  assert.equal(p.hasNavigationConnection(a,'http://example.com/'),false);
  p.endNavigation(a);s.destroy();
  assert.equal(p.hasNavigationConnection(a,'https://example.com/'),false);
  const b=p.beginNavigation();
  assert.equal(p.hasNavigationConnection(b,'https://example.com/'),false,'fresh epoch must start empty');
  assert.equal(p.hasNavigationConnection(a,'https://example.com/'),false,'old epoch token is dead');
  p.endNavigation(b);
 }finally{await p.close()}
});
test('a CONNECT started in an old epoch cannot write proof into a new epoch',async()=>{
 let release;const pending=new Promise(r=>release=r);let started;const seen=new Promise(r=>started=r);
 const p=epochProxy(async()=>{started();await pending});await p.start();p.enforced=true;
 try{
  const a=p.beginNavigation();
  const late=connect(p,'example.com');await seen;
  p.endNavigation(a);const b=p.beginNavigation();
  release();const {buf}=await late;
  assert.doesNotMatch(buf,/200 Connection Established/);
  assert.equal(p.hasNavigationConnection(b,'https://example.com/'),false);
  p.endNavigation(b);
  // Epoch dışı CONNECT de kanıt yazmaz.
  const c=await connect(p,'example.com');c.s.destroy();
  const d=p.beginNavigation();assert.equal(p.hasNavigationConnection(d,'https://example.com/'),false);p.endNavigation(d);
 }finally{await p.close()}
});
