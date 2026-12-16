'use strict';
const netGuard=require('./net-guard.cjs'); // Test ağ koruması: production host'larına bağlantı testi başarısız sayar.
// S1-B gizlilik 5F-F, F-F02: kabul taramasının kendisi. Eksik bir tarama asla başarı sayılmaz.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {scan}=require('./privacy-harness.cjs');
const {spawnSync}=require('node:child_process');
const CANARY='SCAN_CANARY_'+process.pid;

function fixture(fn){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcp-5ff-scan-'));
 const locked=[];
 const win=process.platform==='win32';
 const acl=(item,args)=>{
  const exe=path.join(process.env.SystemRoot,'System32','icacls.exe');
  const r=spawnSync(exe,[item,...args],{windowsHide:true,encoding:'utf8'});
  assert.equal(r.status,0,r.stderr||r.stdout);
 };
 const lock=item=>{
  if(win)acl(item,['/deny','*S-1-1-0:(R)']);
  else fs.chmodSync(item,0);
  locked.push(item);
 };
 try{return fn(root,lock)}
 finally{
  for(const item of locked.reverse()){
   if(win)acl(item,['/remove:d','*S-1-1-0']);
   else fs.chmodSync(item,0o700);
  }
  fs.rmSync(root,{recursive:true,force:true});
 }
}
const privileged=typeof process.getuid==='function'&&process.getuid()===0;

test('scan finds an accessible canary (positive control)',()=>fixture(root=>{
 fs.mkdirSync(path.join(root,'a','b'),{recursive:true});fs.writeFileSync(path.join(root,'a','b','x.txt'),'pre '+CANARY+' post');
 const r=scan([root],{CANARY});
 assert.equal(r.hits.CANARY.length,1);assert.deepEqual(r.unreadable,[]);
}));
test('scan reports an inaccessible directory instead of certifying an incomplete scan',{skip:privileged&&'root bypasses permissions'},()=>fixture((root,lock)=>{
 const sub=path.join(root,'sub');fs.mkdirSync(sub);fs.writeFileSync(path.join(sub,'test.txt'),CANARY);lock(sub);
 const r=scan([root],{CANARY});
 assert.deepEqual(r.unreadable.map(u=>[u.path,u.kind]),[[sub,'directory']]);
}));
test('scan reports an unreadable file',{skip:privileged&&'root bypasses permissions'},()=>fixture((root,lock)=>{
 const f=path.join(root,'secret.txt');fs.writeFileSync(f,CANARY);lock(f);
 const r=scan([root],{CANARY});
 assert.deepEqual(r.unreadable.map(u=>[u.path,u.kind]),[[f,'file']]);
}));
test('scan reports a missing root',()=>fixture(root=>{
 const missing=path.join(root,'missing');
 const r=scan([missing],{CANARY});
 assert.deepEqual(r.unreadable.map(u=>[u.path,u.kind,u.code]),[[missing,'directory','ENOENT']]);
}));
test('an explicitly excluded scope is neither scanned nor reported as an error',{skip:privileged&&'root bypasses permissions'},()=>fixture((root,lock)=>{
 const profile=path.join(root,'browser-automation'),inner=path.join(profile,'chrome');
 fs.mkdirSync(inner,{recursive:true});fs.writeFileSync(path.join(inner,'cache'),CANARY);lock(inner);
 fs.writeFileSync(path.join(root,'chat.txt'),'normal');
 const r=scan([root],{CANARY},{exclude:[profile]});
 assert.deepEqual(r.unreadable,[]);assert.deepEqual(r.hits.CANARY,[]);
 assert.deepEqual(r.files,[path.join(root,'chat.txt')]);
}));
