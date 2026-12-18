'use strict';
// Main-process only. No renderer timers, TCP fallback, or model operations.
const fs=require('node:fs');
const path=require('node:path');
const net=require('node:net');
const crypto=require('node:crypto');
const {performance}=require('node:perf_hooks');
const windows=require('./browser-windows-storage');
const DOMAIN=Buffer.from('MCPtoAI/browser-liveness/v2\0');
const INTERVAL=5000,TIMEOUT=15000;
function endpointPath(root,platform=process.platform){
 const endpoint=path.join(root,'browser.sock');
 if(Buffer.byteLength(endpoint,'utf8')>=(platform==='darwin'?104:108))throw Error('BROWSER_SOCKET_PATH_TOO_LONG');
 return endpoint;
}
function privateRoot(configRoot,desktopTemp){
 if(process.platform==='win32')return windows.root(configRoot);
 if(typeof process.getuid!=='function')throw Error('BROWSER_PLATFORM_UNAVAILABLE');
 let base;
 if(process.platform==='darwin'){
  // Supplied exclusively by Electron main via app.getPath('temp').
  // No environment or subprocess fallback on macOS.
  base=desktopTemp;
  if(typeof base!=='string'||!base||path.resolve(base)==='/tmp')throw Error('BROWSER_CHANNEL_UNTRUSTED');
 }else{
  base=process.env.XDG_RUNTIME_DIR;
  if(!base){
   const candidate='/run/user/'+process.getuid();
   try{fs.lstatSync(candidate);base=candidate}catch(e){if(e.code!=='ENOENT')throw e;base='/tmp'}
  }
 }
 if(!path.isAbsolute(base))throw Error('BROWSER_CHANNEL_UNTRUSTED');
 if(base!=='/tmp'){
  const st=fs.lstatSync(path.resolve(base));
  if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o777)!==0o700)throw Error('BROWSER_CHANNEL_UNTRUSTED');
 }
 return path.join(base,'mcptoai-browser-'+process.getuid());
}
function verifyRoot(root,create=false){
 if(process.platform==='win32'){
  if(create){fs.mkdirSync(path.dirname(root),{recursive:true});windows.ensureDirectory(root)}
  else windows.verifyDirectory(root);
  return;
 }
 if(create){try{fs.mkdirSync(root,{mode:0o700})}catch(e){if(e.code!=='EEXIST')throw e}}
 const info=fs.lstatSync(root);
 if(!info.isDirectory()||info.isSymbolicLink()||info.uid!==process.getuid()||(info.mode&0o777)!==0o700)throw Error('BROWSER_CHANNEL_UNTRUSTED');
}
function rotateKey(root,endpoint,id){
 verifyRoot(root,true);
 const key=crypto.randomBytes(32),temp=path.join(root,'.key-'+crypto.randomBytes(16).toString('hex'));
 const record=Buffer.from(JSON.stringify({key:key.toString('hex'),channel_id:id,endpoint}),'utf8');
 let fd;
 try{
  if(process.platform==='win32')windows.createFile(temp,record);
  else{fd=fs.openSync(temp,'wx',0o600);fs.writeFileSync(fd,record);fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined}
  fs.renameSync(temp,path.join(root,'browser-session.json'));
  if(process.platform==='win32')windows.verifyFile(path.join(root,'browser-session.json'));
 }catch(e){key.fill(0);throw e}
 finally{record.fill(0);if(fd!==undefined)fs.closeSync(fd);fs.rmSync(temp,{force:true})}
 return key;
}
function tag(key,role,challenge,seq){
 return crypto.createHmac('sha256',key).update(DOMAIN).update(role+':'+challenge+':'+seq,'ascii').digest('hex');
}
function verifyTag(actual,expected){
 if(typeof actual!=='string'||!/^[a-f0-9]{64}$/.test(actual)||!/^[a-f0-9]{64}$/.test(expected))return false;
 return crypto.timingSafeEqual(Buffer.from(actual,'hex'),Buffer.from(expected,'hex'));
}
class DesktopHeartbeat{
 constructor({root,configRoot,desktopTemp,clock=()=>performance.now(),scheduler={setInterval,clearInterval,setTimeout,clearTimeout},invalidate=()=>{},log=()=>{},reconnect=true}={}){
  Object.assign(this,{root,configRoot,desktopTemp,clock,scheduler,invalidate,log,reconnect});
  this.pendingPolicy=null;this.key=null;this.socket=null;this.timer=null;this.retryTimer=null;this.deadline=0;this.seq=0;this.challenge=null;this.buffer='';this.waiting=false;this.closed=false;this.authenticated=false;this.sleeping=false;this.backoff=1000;this.attempt=0;
 }
 start(){
  if(this.key||this.closed)throw Error('BROWSER_CHANNEL_ALREADY_STARTED');
  this.begin();
 }
 begin(){
  if(this.closed||this.sleeping)return;
  try{
   this.root??=privateRoot(this.configRoot,this.desktopTemp);
   verifyRoot(this.root,true);
   this.endpoint=process.platform==='win32'?windows.pipePath():endpointPath(this.root);
   if(process.platform!=='win32')this.log('endpoint='+JSON.stringify(this.endpoint));
   this.channelId=crypto.randomBytes(16).toString('hex');
   this.key=rotateKey(this.root,this.endpoint,this.channelId);
   this.attempt++;this.confirmed=false;this.seq=0;this.challenge=null;this.buffer='';this.waiting=false;this.authenticated=false;
   this.clientNonce=crypto.randomBytes(32).toString('hex');
   this.deadline=this.clock()+TIMEOUT;
   this.timer=this.scheduler.setInterval(()=>this.tick(),INTERVAL);
   this.tick();
  }catch(e){this.fail(e.message==='BROWSER_SOCKET_PATH_TOO_LONG'?e.message:'BROWSER_CHANNEL_UNTRUSTED')}
 }
 tick(){
  if(this.closed||this.sleeping)return;
  if(this.clock()>=this.deadline){this.fail('heartbeat_timeout');return}
  try{verifyRoot(this.root)}catch{this.fail('BROWSER_CHANNEL_UNTRUSTED');return}
  if(!this.socket){
   try{
    if(process.platform!=='win32'){
     const s=fs.lstatSync(this.endpoint);
     if(!s.isSocket()||s.uid!==process.getuid()||(s.mode&0o777)!==0o600)throw Error('BROWSER_CHANNEL_UNTRUSTED');
    }
   }catch(e){if(e.code==='ENOENT')return;this.fail('BROWSER_CHANNEL_UNTRUSTED');return}
   const socket=net.createConnection({path:this.endpoint});this.socket=socket;
   socket.on('connect',()=>{if(this.socket!==socket)return;try{verifyRoot(this.root);socket.write('hello '+this.clientNonce+' '+this.channelId+'\n')}catch{this.fail('BROWSER_CHANNEL_UNTRUSTED')}});
   socket.on('data',b=>{if(this.socket!==socket)return;try{this.receive(b)}catch{this.fail('authentication_failed')}});
   socket.on('error',e=>{if(this.socket!==socket)return;if(!this.challenge&&['ENOENT','ECONNREFUSED','EBUSY'].includes(e.code)){this.socket=null;socket.destroy();return}this.fail('channel_error')});
   socket.on('close',()=>{if(this.socket===socket)this.fail('channel_closed')});
   return;
  }
  if(this.authenticated&&!this.waiting)this.send();
 }
 async managedPolicy(channel){
  if(!['chrome','msedge'].includes(channel)||!this.live()||this.waiting||this.pendingPolicy)return 'unknown';
  return new Promise(resolve=>{
   const seq=++this.seq;this.waiting=true;
   const finish=value=>{this.scheduler.clearTimeout(timer);this.pendingPolicy=null;resolve(value)};
   const timer=this.scheduler.setTimeout(()=>{finish('unknown');this.fail('policy_query_timeout')},3000);
   this.pendingPolicy={channel,seq,finish};
   try{this.socket.write('policy '+seq+' '+channel+' '+tag(this.key,'policy-query-'+channel,this.challenge,seq)+'\n')}catch{finish('unknown');this.fail('channel_error')}
  });
 }
 send(){
  this.seq++;this.waiting=true;
  this.socket.write(this.seq+' '+tag(this.key,'heartbeat',this.challenge,this.seq)+'\n');
 }
 receive(bytes){
  if(this.closed||this.sleeping||!this.key||this.clock()>=this.deadline)throw Error('BROWSER_LIVENESS');
  if(bytes.some(b=>b>127))throw Error('BROWSER_FRAME');
  this.buffer+=bytes.toString('ascii');
  if(this.buffer.length>512)throw Error('BROWSER_FRAME');
  let end;
  while((end=this.buffer.indexOf('\n'))>=0){
   const line=this.buffer.slice(0,end);this.buffer=this.buffer.slice(end+1);
   const parts=line.split(' ');
   if(!this.challenge){
    if(parts.length!==3||parts[0]!=='server'||!/^[a-f0-9]{64}$/.test(parts[1]))throw Error('BROWSER_FRAME');
    const challenge=this.clientNonce+':'+parts[1]+':'+this.channelId;
    if(!verifyTag(parts[2],tag(this.key,'server-proof',challenge,0)))throw Error('BROWSER_AUTH_REJECTED');
    this.challenge=challenge;this.socket.write('client '+tag(this.key,'client-proof',challenge,0)+'\n');
   }else{
    if(this.pendingPolicy){
     const p=this.pendingPolicy;
     if(parts.length!==5||parts[0]!=='policy'||parts[1]!==String(p.seq)||parts[2]!==p.channel||!['absent','detected','unknown'].includes(parts[3])||!verifyTag(parts[4],tag(this.key,'policy-result-'+p.channel+'-'+parts[3],this.challenge,p.seq)))throw Error('BROWSER_AUTH_REJECTED');
     this.waiting=false;p.finish(parts[3]);continue;
    }
    if(parts.length!==2)throw Error('BROWSER_FRAME');
    if(!this.authenticated){
     if(parts[0]!=='ready'||!verifyTag(parts[1],tag(this.key,'ready',this.challenge,0)))throw Error('BROWSER_AUTH_REJECTED');
     this.authenticated=true;this.deadline=this.clock()+TIMEOUT;this.send();
    }else{
     if(!this.waiting||parts[0]!==String(this.seq)||!verifyTag(parts[1],tag(this.key,'ack',this.challenge,this.seq)))throw Error('BROWSER_AUTH_REJECTED');
     this.waiting=false;this.confirmed=true;this.backoff=1000;this.deadline=this.clock()+TIMEOUT;
    }
   }
  }
 }
 live(){return !this.closed&&!this.sleeping&&this.authenticated&&this.confirmed!==false&&this.clock()<this.deadline}
 drop(reason){
  this.pendingPolicy?.finish('unknown');
  this.scheduler.clearInterval(this.timer);this.scheduler.clearTimeout(this.retryTimer);
  const socket=this.socket;this.socket=null;socket?.destroy();
  this.authenticated=false;this.invalidate();
  if(this.key){
   try{
    verifyRoot(this.root);
    const file=path.join(this.root,'browser-session.json'),st=fs.lstatSync(file);
    if(process.platform==='win32')windows.verifyFile(file);
    else if(!st.isFile()||st.uid!==process.getuid()||(st.mode&0o777)!==0o600)throw Error('BROWSER_CHANNEL_UNTRUSTED');
    if(st.size<=1024){
     const record=JSON.parse(fs.readFileSync(file,'utf8'));
     if(record.channel_id===this.channelId&&verifyTag(record.key,this.key.toString('hex')))fs.unlinkSync(file);
    }
   }catch{}
   this.key.fill(0);this.key=null;
  }
  this.log(reason);
 }
 fail(reason){
  if(this.closed||this.sleeping)return;
  this.drop(reason);
  if(!this.reconnect){this.closed=true;return}
  const delay=this.backoff;this.backoff=Math.min(30000,delay*2);
  this.retryTimer=this.scheduler.setTimeout(()=>this.begin(),delay);
 }
 suspend(){if(this.closed||this.sleeping)return;this.sleeping=true;this.drop('system_sleep')}
 resume(){if(this.closed||!this.sleeping)return;this.sleeping=false;this.backoff=1000;this.begin()}
 stop(reason){if(this.closed)return;this.closed=true;this.drop(reason)}
}
module.exports={DesktopHeartbeat,endpointPath,tag,verifyTag,verifyRoot,privateRoot};
