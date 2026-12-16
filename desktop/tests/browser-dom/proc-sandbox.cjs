'use strict';
const fs=require('node:fs');
const assert=require('node:assert/strict');
const path=require('node:path');
const FORBIDDEN=['--no-sandbox','--disable-setuid-sandbox','--disable-namespace-sandbox','--disable-seccomp-filter-sandbox','--disable-gpu-sandbox'];
function parseCmdline(raw){
 const normalized=raw.replace(/\0/g,' ').replace(/\s+/g,' ').trim();
 const type=normalized.match(/(?:^|\s)--type=([a-z-]+)(?=\s|$)/)?.[1]||'browser';
 const forbidden=FORBIDDEN.filter(flag=>new RegExp('(?:^|\\s)'+flag+'(?:\\s|=|$)').test(normalized));
 return {normalized,type,forbidden};
}
function descendants(root){
 const parents=new Map();
 for(const entry of fs.readdirSync('/proc')){
  if(!/^\d+$/.test(entry))continue;
  let stat;
  try{stat=fs.readFileSync('/proc/'+entry+'/stat','utf8')}catch(e){if(e.code==='ENOENT'||e.code==='ESRCH'||e.code==='EACCES')continue;throw e}
  const end=stat.lastIndexOf(')');
  if(end<0)continue;
  const fields=stat.slice(end+2).split(/\s+/);
  const ppid=Number(fields[1]);
  if(!Number.isSafeInteger(ppid))continue;
  if(!parents.has(ppid))parents.set(ppid,[]);
  parents.get(ppid).push(Number(entry));
 }
 const seen=new Set([root]),queue=[root];
 for(let i=0;i<queue.length;i++)for(const pid of parents.get(queue[i])||[]){
  if(!seen.has(pid)){seen.add(pid);queue.push(pid)}
 }
 return queue.slice(1);
}
function inspectSandbox(root=process.pid){
 assert.equal(process.platform,'linux','Kernel sandbox evidence requires Linux');
 const found=[];
 for(const pid of descendants(root)){
  let raw,exe,status;
  try{
   raw=fs.readFileSync('/proc/'+pid+'/cmdline','utf8');
   exe=fs.readlinkSync('/proc/'+pid+'/exe');
   status=fs.readFileSync('/proc/'+pid+'/status','utf8');
  }catch(e){
   if(e.code==='ENOENT'||e.code==='ESRCH')continue;
   // Do not silently skip a live descendant whose evidence is unreadable.
   throw e;
  }
  const executable=path.basename(exe);
  if(!/^(chrome|chromium|chrome-headless-shell|chromium-headless-shell|chrome_crashpad_handler)(?: \(deleted\))?$/.test(executable))continue;
  const {normalized,type,forbidden}=parseCmdline(raw);
  const seccomp=Number(status.match(/^Seccomp:\s+(\d+)\s*$/m)?.[1]);
  found.push({pid,type,seccomp:Number.isFinite(seccomp)?seccomp:null,cmdline:normalized.slice(0,200)});
  assert.equal(forbidden.length,0,'Forbidden sandbox switches '+forbidden.join(',')+' pid='+pid);
 }
 console.log('Chromium process evidence: '+JSON.stringify(found));
 assert.ok(found.length>0,'No Chromium descendants found');
 assert.ok(found.some(p=>p.type==='browser'),'No Chromium browser process found');
 const renderers=found.filter(p=>p.type==='renderer');
 assert.ok(renderers.length>0,'No Chromium renderer found');
 assert.ok(renderers.some(p=>p.seccomp===2),'No renderer with Seccomp: 2');
 console.log('Chromium sandbox evidence: '+found.length+' processes; '+renderers.length+' renderers; '+renderers.filter(p=>p.seccomp===2).length+' Seccomp: 2; forbidden switches absent');
 return found;
}
module.exports={inspectSandbox,parseCmdline};
