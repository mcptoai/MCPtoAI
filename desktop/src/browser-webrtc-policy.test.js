'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {prepareWebRTCProfile,verifyWebRTCProfile,PREFS,removeWebRTC}=require('./browser-webrtc-policy');
test('atomic WebRTC preferences preserve other JSON and reject overwritten policy',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mcp-rtc-pref-'));
 try{
  fs.mkdirSync(path.join(dir,'Default'));const file=path.join(dir,'Default','Preferences');
  fs.writeFileSync(file,JSON.stringify({other:{keep:true},webrtc:{other:42,ip_handling_policy:'default'}}));
  prepareWebRTCProfile(dir);verifyWebRTCProfile(dir);
  const saved=JSON.parse(fs.readFileSync(file));assert.deepEqual(saved.other,{keep:true});assert.deepEqual(saved.webrtc,{other:42,...PREFS});
  assert.deepEqual(fs.readdirSync(path.dirname(file)),['Preferences']);
  saved.webrtc.nonproxied_udp_enabled=true;fs.writeFileSync(file,JSON.stringify(saved));assert.throws(()=>verifyWebRTCProfile(dir),/BROWSER_WEBRTC_NOT_CONTAINED/);
 }finally{fs.rmSync(dir,{recursive:true,force:true})}
});
test('malformed preferences and hardlinks are rejected without overwrite',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mcp-rtc-pref-'));
 try{
  fs.mkdirSync(path.join(dir,'Default'));const file=path.join(dir,'Default','Preferences');
  fs.writeFileSync(file,'not json');assert.throws(()=>prepareWebRTCProfile(dir));assert.equal(fs.readFileSync(file,'utf8'),'not json');
  fs.writeFileSync(file,'{}');const other=path.join(dir,'other');fs.linkSync(file,other);
  assert.throws(()=>prepareWebRTCProfile(dir));assert.equal(fs.readFileSync(other,'utf8'),'{}');
 }finally{fs.rmSync(dir,{recursive:true,force:true})}
});
test('init script removes WebRTC constructors in isolated realm',()=>{
 const vm=require('node:vm'),realm=vm.createContext({RTCPeerConnection:function(){},RTCDataChannel:function(){},RTCIceTransport:function(){}});
 vm.runInContext('('+removeWebRTC.toString()+')()',realm);
 for(const k of ['RTCPeerConnection','RTCDataChannel','RTCIceTransport']){assert.equal(vm.runInContext('typeof '+k,realm),'undefined');assert.equal(vm.runInContext('Object.getOwnPropertyDescriptor(globalThis,"'+k+'").configurable',realm),false)}
});
