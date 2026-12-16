'use strict';
// Single writer in Electron main. No generic configuration writer or model API.
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const {setTimeout:delay}=require('node:timers/promises');
const {performance}=require('node:perf_hooks');
const windows=require('./browser-windows-storage');
const SOURCES=new Set(['desktop','web','relay','cloud','cli','model']);
const OFF=Object.freeze({enabled:false,generation:null});
class BrowserPermissionStore{
 #pending=false;
 #cooldownUntil=0;
 constructor(root,{onSuppressed=()=>{},clock=()=>performance.now(),model=false}={}){this.root=process.platform==='win32'?windows.root(root):root;this.file=path.join(this.root,model===true?'browser-model-permission.json':'browser-permission.json');this.lock=this.file+'.lock';this.onSuppressed=onSuppressed;this.clock=clock}
 _supported(){return process.platform==='win32'||typeof process.getuid==='function'}
 _read(){
  if(!this._supported())return OFF;
  let fd;
  try{
   const root=fs.lstatSync(this.root);
   const win=process.platform==='win32';
   if(!root.isDirectory()||root.isSymbolicLink())return OFF;
   if(win){
    // Missing file still requires a verified private directory before reporting generation zero.
    try{fs.lstatSync(this.file)}catch(e){if(e.code==='ENOENT')windows.verifyDirectory(this.root);throw e}
    windows.verifyPrivateFile(this.file);
   }
   else if(root.uid!==process.getuid()||(root.mode&0o022))return OFF;
   fd=fs.openSync(this.file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0)|(fs.constants.O_NONBLOCK||0));
   const stat=fs.fstatSync(fd);
   if(!stat.isFile()||stat.size>4096||!win&&(stat.uid!==process.getuid()||(stat.mode&0o777)!==0o600))return OFF;
   const buffer=Buffer.alloc(4097);
   const size=fs.readSync(fd,buffer,0,buffer.length,0);
   if(size>4096)return OFF;
   const raw=buffer.subarray(0,size).toString('utf8');
   const d=JSON.parse(raw);
   if(!d||JSON.stringify(d)!==raw||Object.keys(d).sort().join(',')!=='enabled,generation,updated_at,updated_by'||
    typeof d.enabled!=='boolean'||!Number.isSafeInteger(d.generation)||d.generation<1||
    !SOURCES.has(d.updated_by)||d.enabled&&d.updated_by!=='desktop'||
    typeof d.updated_at!=='string'||!Number.isFinite(Date.parse(d.updated_at))||new Date(d.updated_at).toISOString()!==d.updated_at)return OFF;
   return Object.freeze(d);
  }catch(e){return e.code==='ENOENT'?Object.freeze({enabled:false,generation:0}):OFF}
  finally{if(fd!==undefined)fs.closeSync(fd)}
 }
 read(){
  try{fs.lstatSync(this.lock);return OFF}catch(e){if(e.code!=='ENOENT')return OFF}
  const state=this._read();
  try{fs.lstatSync(this.lock);return OFF}catch(e){if(e.code!=='ENOENT')return OFF}
  return state;
 }
 async #write(enabled,expected,source,stillTrusted){
  if(!this._supported())throw Error('BROWSER_PERMISSION_ACL_UNVERIFIED');
  if(!SOURCES.has(source))throw Error('BROWSER_PERMISSION_SOURCE');
  const win=process.platform==='win32';
  if(win){fs.mkdirSync(path.dirname(this.root),{recursive:true});windows.ensureDirectory(this.root)}
  else fs.mkdirSync(this.root,{recursive:true,mode:0o700});
  const root=fs.lstatSync(this.root);
  if(!root.isDirectory()||root.isSymbolicLink()||!win&&(root.uid!==process.getuid()||(root.mode&0o022)))throw Error('BROWSER_PERMISSION_ROOT');
  const deadline=Date.now()+3000;
  for(;;){
   try{fs.mkdirSync(this.lock,{mode:0o700});break}
   catch(e){if(e.code!=='EEXIST'||Date.now()>=deadline)throw Error('BROWSER_PERMISSION_LOCKED');await delay(15)}
  }
  let tmp,retainLock=!enabled;
  try{
   if(enabled&&!stillTrusted?.())throw Error('BROWSER_PERMISSION_CALLER');
   const current=this._read();
   if(current.generation===null||current.generation>=Number.MAX_SAFE_INTEGER)throw Error('BROWSER_PERMISSION_INVALID');
   // CAS: stale enable fails; a revocation retries on the latest generation
   // under the same lock, so an overlapping enable cannot beat it.
   if(expected!==current.generation&&enabled)throw Error('BROWSER_PERMISSION_CONFLICT');
   if(!enabled)expected=current.generation;
   const data={enabled,generation:expected+1,updated_by:source,updated_at:new Date().toISOString()};
   tmp=this.file+'.'+crypto.randomBytes(16).toString('hex')+'.tmp';
   if(win)windows.createFile(tmp,Buffer.from(JSON.stringify(data),'utf8'));
   else{
    const fd=fs.openSync(tmp,'wx',0o600);
    try{fs.writeFileSync(fd,JSON.stringify(data));fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
   }
   fs.renameSync(tmp,this.file);
   tmp=undefined;
   if(win){try{windows.verifyFile(this.file)}catch(e){retainLock=true;throw e}}
   retainLock=false;
   return data;
  }finally{try{if(tmp)fs.rmSync(tmp,{force:true})}finally{if(!retainLock)fs.rmdirSync(this.lock)}}
 }
 // This is the only enable path: native confirmation owned by main.
 async requestLocalEnable({trusted,confirm}){
  if(!trusted())throw Error('BROWSER_PERMISSION_CALLER');
  const suppressed=this.#pending?'pending':this.clock()<this.#cooldownUntil?'cooldown':null;
  if(suppressed){
   this.onSuppressed(suppressed);
   throw Error('BROWSER_PERMISSION_SUPPRESSED');
  }
  this.#pending=true;
  try{
   const before=this.read();
   if(before.generation===null)throw Error('BROWSER_PERMISSION_INVALID');
   let approved=false;
   try{approved=await confirm()===true}
   finally{if(!approved)this.#cooldownUntil=this.clock()+30000}
   if(!approved||!trusted())throw Error('BROWSER_PERMISSION_DENIED');
   return await this.#write(true,before.generation,'desktop',trusted);
  }finally{this.#pending=false}
 }
 // Future authenticated channels may only call this revocation boundary.
 async disable(source,expected){return this.#write(false,expected,source)}
 async request(source,action){
  if(action==='status')return this.read();
  if(action==='disable')return this.disable(source,this.read().generation);
  throw Error('BROWSER_PERMISSION_DENIED');
 }
}
module.exports={BrowserPermissionStore};
