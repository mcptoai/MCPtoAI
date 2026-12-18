'use strict';
// Dedicated browser egress only. No credentials, URLs, payloads or peer IPs logged.
const http=require('node:http');
const net=require('node:net');
const dns=require('node:dns').promises;
const crypto=require('node:crypto');
const {publicIp}=require('./browser-navigation-policy');
const BLOCKED='BROWSER_DESTINATION_BLOCKED';
const LIMITS=Object.freeze({connections:64,dns:16,dnsMs:4000,connectMs:5000,idleMs:60000,headerBytes:16384});
function equalSecret(a,b){const digest=v=>crypto.createHash('sha256').update(v).digest();return crypto.timingSafeEqual(digest(a),digest(b))}
const FLAGS=['--proxy-bypass-list=<-loopback>','--disable-quic','--force-webrtc-ip-handling-policy=disable_non_proxied_udp','--dns-prefetch-disable','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'];
const DEFAULT_PORTS=Object.freeze([80,443]);
const REASONS=new Set(['ip','port','hostname','protocol','destination']);
function blocked(reason){return Object.assign(Error(BLOCKED),{reason})}
function category(error){return REASONS.has(error?.reason)?error.reason:'destination'}
function destination(value,connect,allowedPorts=DEFAULT_PORTS){
 if(typeof value!=='string'||value.length>8192||/[\x00-\x20\x7f]/.test(value))throw Error(BLOCKED);
 if(connect&&!/^(?:\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+):[0-9]{1,5}$/.test(value))throw Error(BLOCKED);
 const url=new URL(connect?'https://'+value:value);
 if(url.username||url.password||url.hash||!['http:','https:','ws:'].includes(url.protocol))throw Error(BLOCKED);
 if(!connect&&url.protocol==='https:')throw Error(BLOCKED);
 const host=url.hostname.replace(/^\[|\]$/g,'').replace(/\.$/,'').toLowerCase();
 const port=Number(url.port|| (connect?443:80));
 if(!allowedPorts.includes(port)||connect&&port===80||!connect&&port===443)throw blocked('port');
 if(!host||host==='localhost'||/\.(localhost|local|internal|test|invalid|home\.arpa|onion)$/.test(host))throw Error(BLOCKED);
 return {host,port,url};
}
async function pinnedDestination(value,connect,lookup=dns.lookup,allowedPorts=DEFAULT_PORTS){
 const dest=destination(value,connect,allowedPorts);
 const answers=net.isIP(dest.host)?[{address:dest.host,family:net.isIP(dest.host)}]:await lookup(dest.host,{all:true,verbatim:true});
 if(!Array.isArray(answers)||!answers.length||answers.length>64||answers.some(a=>!a||!publicIp(a.address)||net.isIP(a.address)!==a.family))throw blocked('ip');
 return {...dest,address:answers[0].address,family:answers[0].family};
}
function cleanHeaders(headers){
 const result={...headers};
 for(const h of [result.connection,result['proxy-connection']].filter(Boolean).join(',').split(','))delete result[h.trim().toLowerCase()];
 for(const h of ['connection','proxy-connection','proxy-authorization','proxy-authenticate','keep-alive','te','trailer','transfer-encoding','upgrade','x-mcptoai-egress','x-mcptoai-egress-reason'])delete result[h];
 return result;
}
class BrowserEgressProxy{
 #navigationEpoch=null;
 #navigationConnections=new Map();
 constructor({lookup=dns.lookup,onBlocked=()=>{},allowedPorts=DEFAULT_PORTS}={}){
  if(!Array.isArray(allowedPorts)||!allowedPorts.length||allowedPorts.some(p=>!Number.isInteger(p)||p<1||p>65535))throw Error('invalid allowed ports');
  Object.defineProperty(this,'allowedPorts',{value:Object.freeze([...new Set(allowedPorts)]),enumerable:true});
  this.username=crypto.randomBytes(16).toString('hex');this.password=crypto.randomBytes(32).toString('hex');this.expectedAuth='Basic '+Buffer.from(this.username+':'+this.password).toString('base64');this.pendingDns=0;
  this.lookup=lookup;this.onBlocked=onBlocked;this.sockets=new Set();this.closed=false;this.denials=0;this.verified=new Set();this.probe=null;this.enforced=false;
  this.server=http.createServer({maxHeaderSize:LIMITS.headerBytes,connectionsCheckingInterval:1000},(q,r)=>{if(!this.authorized(q)){r.writeHead(407,{'Proxy-Authenticate':'Basic realm="MCPtoAI"','Connection':'close','Content-Length':0});r.end();return}if(this.observeProbe(q,false)){r.writeHead(204,{'Cache-Control':'no-store','Connection':'close'});r.end();return}void this.forward(q,r)});
  this.server.on('connect',(q,s,head)=>{if(!this.authorized(q))return this.challenge(s);if(this.observeProbe(q,true)){s.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');return}void this.tunnel(q,s,head)});
  this.server.on('upgrade',(q,s,head)=>{if(!this.authorized(q))return this.challenge(s);void this.upgrade(q,s,head)});
  this.server.on('connection',s=>{if(this.closed||this.sockets.size>=LIMITS.connections){s.destroy();return}this.track(s)});
  this.server.maxConnections=LIMITS.connections;
  this.server.on('clientError',(_,s)=>s.destroy());
  this.server.requestTimeout=15000;this.server.headersTimeout=10000;
 }
 track(s){this.sockets.add(s);s.on('close',()=>this.sockets.delete(s));s.on('error',()=>s.destroy());s.setTimeout(LIMITS.idleMs,()=>s.destroy());return s}
 async start(){
  if(this.closed)throw Error(BLOCKED);
  await new Promise((resolve,reject)=>{this.server.once('error',reject);this.server.listen(0,'127.0.0.1',resolve)});
  if(this.closed){await this.close();throw Error(BLOCKED)}
  return this;
 }
 get endpoint(){return 'http://127.0.0.1:'+this.server.address().port}
 armProbe(){
  if(this.closed||this.probe||!this.server.listening)throw Error('BROWSER_PROXY_NOT_ENFORCED');
  this.enforced=false;
  const host=crypto.randomBytes(16).toString('hex')+'.mcptoai-probe.invalid';
  this.probe=host;return 'http://'+host+'/';
 }
 observeProbe(q,connect){
  if(!this.probe||this.closed||!this.authorized(q))return false;
  const expected=connect?this.probe+':443':'http://'+this.probe+'/';
  if(q.url!==expected||(!connect&&q.method!=='GET'))return false;
  this.probe=null;this.enforced=true;return true;
 }
 // Yeni navigasyon önceki tünel kanıtlarını devralamaz. Bekleyen eski
 // CONNECT işlemleri de yeni epoch'a yazamaz; kayıt yalnızca dial başarısında.
 beginNavigation(){
  if(this.closed||!this.enforced||!this.server.listening||this.#navigationEpoch)throw Error('BROWSER_PROXY_NOT_ENFORCED');
  const epoch=Object.freeze({});
  this.#navigationEpoch=epoch;this.#navigationConnections.clear();
  for(const socket of this.sockets)socket.destroy();
  return epoch;
 }
 hasNavigationConnection(epoch,value){
  if(this.closed||!this.enforced||epoch!==this.#navigationEpoch)return false;
  try{
   const u=new URL(value);
   if(u.protocol!=='https:'||u.username||u.password)return false;
   const host=u.hostname.replace(/^\[|\]$/g,'').replace(/\.$/,'').toLowerCase();
   return this.#navigationConnections.has(host+':'+(u.port||'443'));
  }catch{return false}
 }
 endNavigation(epoch){
  if(epoch!==this.#navigationEpoch)return;
  this.#navigationEpoch=null;this.#navigationConnections.clear();
 }
 hasVerifiedHost(value){
  if(this.closed||!this.enforced||!this.server.listening)return false;
  try{
   const u=new URL(value);
   if(!['http:','https:'].includes(u.protocol)||u.username||u.password)return false;
   const host=u.hostname.replace(/^\[|\]$/g,'').replace(/\.$/,'').toLowerCase();
   return this.verified.has(host+':'+(u.port||(u.protocol==='https:'?'443':'80')));
  }catch{return false}
 }
 get args(){return [...FLAGS]}
 get proxy(){return {server:this.endpoint,username:this.username,password:this.password}}
 authorized(q){return !this.closed&&equalSecret(String(q.headers['proxy-authorization']||''),this.expectedAuth)}
 challenge(s){if(!s.destroyed)s.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="MCPtoAI"\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')}
 deny(s,error){const reason=category(error);this.denials++;try{this.onBlocked(BLOCKED,reason)}catch{};if(!s.destroyed)s.end('HTTP/1.1 403 Forbidden\r\nX-MCPtoAI-Egress: blocked\r\nX-MCPtoAI-Egress-Reason: '+reason+'\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')}
 async resolve(value,connect){
  const dest=await pinnedDestination(value,connect,async(...args)=>{
   if(this.closed||this.pendingDns>=LIMITS.dns)throw Error(BLOCKED);
   this.pendingDns++;let timer;
   const query=Promise.resolve().then(()=>this.lookup(...args)).finally(()=>this.pendingDns--);
   try{return await Promise.race([query,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(BLOCKED)),LIMITS.dnsMs)})])}finally{clearTimeout(timer)}
  },this.allowedPorts);
  if(this.closed)throw Error(BLOCKED);
  return dest;
 }
 async dial(dest){
  // Numeric address and family: net.connect performs no second DNS lookup.
  if(this.closed||this.sockets.size>=LIMITS.connections)throw Error(BLOCKED);
  const s=this.track(net.createConnection({host:dest.address,port:dest.port,family:dest.family,autoSelectFamily:false}));
  let timer;try{await Promise.race([new Promise((resolve,reject)=>{s.once('connect',resolve);s.once('error',reject);s.once('close',()=>reject(Error(BLOCKED)))}),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(BLOCKED)),LIMITS.connectMs)})])}catch(e){s.destroy();throw e}finally{clearTimeout(timer)}
  const canonical=a=>net.isIP(a)===6?new URL('http://['+a+']/').hostname:a;
  if(this.closed||!publicIp(s.remoteAddress)||canonical(s.remoteAddress)!==canonical(dest.address)){s.destroy();throw Error(BLOCKED)}
  if(this.verified.size>=1024)this.verified.clear();
  this.verified.add(dest.host+':'+dest.port);
  return s;
 }
 async tunnel(q,s,head){
  const epoch=this.#navigationEpoch;
  try{
   const dest=await this.resolve(q.url,true);
   if(s.destroyed)return;
   const upstream=await this.dial(dest);
   if(s.destroyed){upstream.destroy();return}
   if(epoch&&epoch===this.#navigationEpoch){
    if(this.#navigationConnections.size>=1024){upstream.destroy();throw Error(BLOCKED)}
    this.#navigationConnections.set(dest.host+':'+dest.port,true);
   }
   s.write('HTTP/1.1 200 Connection Established\r\n\r\n');
   if(head.length)upstream.write(head);
   s.on('close',()=>upstream.destroy());upstream.on('close',()=>s.destroy());
   s.pipe(upstream);upstream.pipe(s);
  }catch(e){this.deny(s,e)}
 }
 async forward(q,r){
  try{
   const dest=await this.resolve(q.url,false);
   if(r.destroyed)return;
   // Use an already verified TCP socket; HTTP Host preserves virtual hosting.
   const socket=await this.dial(dest);
   if(r.destroyed){socket.destroy();return}
   const agent=new http.Agent({keepAlive:false});
   agent.createConnection=()=>socket;
   const headers=cleanHeaders(q.headers);headers.host=dest.url.host;
   const upstream=http.request({host:dest.address,port:dest.port,path:dest.url.pathname+dest.url.search,method:q.method,headers,agent},res=>{
    r.writeHead(res.statusCode,cleanHeaders(res.headers));res.pipe(r);
   });
   upstream.on('error',()=>r.destroy());r.on('close',()=>{upstream.destroy();agent.destroy()});q.pipe(upstream);
  }catch(e){const reason=category(e);this.denials++;try{this.onBlocked(BLOCKED,reason)}catch{};if(!r.headersSent){r.writeHead(403,{'Content-Length':0,'Connection':'close','X-MCPtoAI-Egress':'blocked','X-MCPtoAI-Egress-Reason':reason});r.end()}else r.destroy()}
 }
 async upgrade(q,s,head){
  try{
   const dest=await this.resolve(q.url,false);
   if(String(q.headers.upgrade).toLowerCase()!=='websocket')throw Error(BLOCKED);
   if(s.destroyed)return;
   const upstream=await this.dial(dest);
   if(s.destroyed){upstream.destroy();return}
   const headers=cleanHeaders(q.headers);headers.host=dest.url.host;headers.connection='Upgrade';headers.upgrade='websocket';
   upstream.write(q.method+' '+dest.url.pathname+dest.url.search+' HTTP/1.1\r\n'+Object.entries(headers).map(([k,v])=>k+': '+v).join('\r\n')+'\r\n\r\n');
   if(head.length)upstream.write(head);
   s.on('close',()=>upstream.destroy());upstream.on('close',()=>s.destroy());s.pipe(upstream);upstream.pipe(s);
  }catch(e){this.deny(s,e)}
 }
 async close(){this.#navigationEpoch=null;this.#navigationConnections.clear();this.closed=true;this.enforced=false;this.probe=null;this.verified.clear();for(const s of this.sockets)s.destroy();if(this.server.listening)await new Promise(r=>this.server.close(r))}
}
module.exports={BrowserEgressProxy,pinnedDestination,cleanHeaders,FLAGS,BLOCKED,LIMITS};
