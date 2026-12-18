'use strict';
// Dedicated browser profile only; never modify the user's regular Chrome profile.
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const dgram=require('node:dgram');
const ERROR='BROWSER_WEBRTC_NOT_CONTAINED';
const PREFS=Object.freeze({ip_handling_policy:'disable_non_proxied_udp',nonproxied_udp_enabled:false,multiple_routes_enabled:false});
const MAX=16*1024*1024;
function reject(){throw Error(ERROR)}
function plain(v){return v!==null&&typeof v==='object'&&!Array.isArray(v)}
function preferencePath(dir){
 const root=path.join(dir,'Default');
 try{fs.mkdirSync(root,{mode:0o700})}catch(e){if(e.code!=='EEXIST')throw e}
 const st=fs.lstatSync(root);
 if(!st.isDirectory()||st.isSymbolicLink()||path.relative(path.join(fs.realpathSync(dir),'Default'),fs.realpathSync(root))!=='')reject();
 return path.join(root,'Preferences');
}
function read(file,missing=false){
 let fd;
 try{
  const st=fs.lstatSync(file);
  if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>MAX)reject();
  fd=fs.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0));
  const opened=fs.fstatSync(fd);
  if(opened.dev!==st.dev||opened.ino!==st.ino||opened.size>MAX)reject();
  const data=JSON.parse(fs.readFileSync(fd,'utf8'));
  if(!plain(data)||(data.webrtc!==undefined&&!plain(data.webrtc)))reject();
  return data;
 }catch(e){if(missing&&e.code==='ENOENT')return {};reject()}finally{if(fd!==undefined)fs.closeSync(fd)}
}
function prepareWebRTCProfile(dir){
 const file=preferencePath(dir),data=read(file,true);
 data.webrtc={...data.webrtc,...PREFS};
 const tmp=path.join(path.dirname(file),'.mcp-preferences-'+crypto.randomBytes(16).toString('hex'));
 let fd;
 try{
  fd=fs.openSync(tmp,'wx',0o600);fs.writeFileSync(fd,JSON.stringify(data));fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;
  fs.renameSync(tmp,file);
  verifyWebRTCProfile(dir);
 }finally{if(fd!==undefined)fs.closeSync(fd);try{fs.unlinkSync(tmp)}catch(e){if(e.code!=='ENOENT')throw e}}
}
function verifyWebRTCProfile(dir){
 const data=read(preferencePath(dir));
 for(const [key,value] of Object.entries(PREFS))if(data.webrtc?.[key]!==value)reject();
}
// Defense in depth only. Native networking containment is tested independently.
function removeWebRTC(){
 for(const name of ['RTCPeerConnection','webkitRTCPeerConnection','RTCDataChannel','RTCIceTransport','RTCDtlsTransport','RTCSctpTransport','RTCRtpSender','RTCRtpReceiver','RTCRtpTransceiver','RTCSessionDescription','RTCIceCandidate','RTCDataChannelEvent','RTCPeerConnectionIceEvent']){
  Object.defineProperty(globalThis,name,{value:undefined,writable:false,configurable:false});
 }
}
async function installWebRTCGuard(context){await context.addInitScript(removeWebRTC)}
// A disposable loopback listener accepts no input beyond counting datagrams.
// Native test runs before init scripts, including a clean child realm. A second
// probe checks removal in both realms. This samples STUN, not arbitrary UDP.
async function probeWebRTC(context,{guarded=false}={}){
 const socket=dgram.createSocket('udp4');let packets=0,failed=false,page,timer;
 const url='https://'+crypto.randomBytes(16).toString('hex')+'.invalid/';
 const route=async r=>r.fulfill({status:200,contentType:'text/html',body:'<!doctype html><html><body></body></html>'});
 socket.on('message',()=>packets++);socket.on('error',()=>{failed=true});
 try{
  await new Promise((resolve,reject)=>{socket.once('error',reject);socket.bind(0,'127.0.0.1',resolve)});
  const port=socket.address().port;
  await context.route(url,route);
  page=await context.newPage();
  await page.goto('about:blank',{waitUntil:'commit',timeout:5000});
  const navigated=page.waitForEvent('framenavigated',{predicate:f=>f.url()===url,timeout:5000});
  await page.evaluate(url=>{const f=document.createElement('iframe');f.src=url;document.body.append(f)},url);
  const frame=await navigated;
  if(!frame)reject();
  await frame.waitForLoadState('domcontentloaded',{timeout:5000});
  const result=await Promise.race([frame.evaluate(async({port,guarded})=>{
   const frame=document.createElement('iframe');document.body.append(frame);
   const realms=[globalThis,frame.contentWindow];
   const peers=[];
   try{
    for(const realm of realms){
     if(!realm)return false;
     if(guarded){
      if(['RTCPeerConnection','webkitRTCPeerConnection','RTCDataChannel','RTCIceTransport'].some(k=>typeof realm[k]!=='undefined'))return false;
     }else{
      if(typeof realm.RTCPeerConnection!=='function')return false;
      const pc=new realm.RTCPeerConnection({iceServers:[{urls:'stun:127.0.0.1:'+port}]});
      peers.push(pc);pc.createDataChannel('containment');await pc.setLocalDescription(await pc.createOffer());
     }
    }
    await new Promise(r=>setTimeout(r,guarded?150:4500));return true;
   }finally{for(const pc of peers)pc.close();frame.remove()}
  },{port,guarded}),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(ERROR)),9000)})]);
  if(result!==true||packets||failed)reject();
 }catch{reject()}finally{
  clearTimeout(timer);
  try{if(page)await page.close()}finally{try{await context.unroute(url,route)}finally{await new Promise(r=>{try{socket.close(r)}catch{r()}})}}
 }
 if(packets||failed)reject();
}
module.exports={prepareWebRTCProfile,verifyWebRTCProfile,installWebRTCGuard,probeWebRTC,removeWebRTC,PREFS,ERROR};
