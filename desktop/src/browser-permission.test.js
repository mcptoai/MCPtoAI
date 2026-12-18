'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {BrowserPermissionStore}=require('./browser-permission');
function fixture(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'browser-perm-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 return {root,store:new BrowserPermissionStore(root)};
}
const consent=()=>({trusted:()=>true,confirm:async()=>true});
test('missing, malformed, incompatible and publicly readable files default Off',t=>{
 const {root,store}=fixture(t);assert.equal(store.read().enabled,false);
 const f=path.join(root,'browser-permission.json');
 for(const raw of ['{','{}','{"enabled":true}','{"enabled":true,"generation":1,"updated_by":"relay","updated_at":"2026-11-30T00:00:00Z"}']){
  fs.writeFileSync(f,raw,{mode:0o600});assert.equal(store.read().enabled,false);
 }
 fs.writeFileSync(f,JSON.stringify({enabled:true,generation:1,updated_by:'desktop',updated_at:new Date().toISOString()}));
 fs.chmodSync(f,0o644);assert.equal(store.read().enabled,false);
});
test('direct renderer and every remote enable action denied; native cancel denied',async t=>{
 const {store}=fixture(t);
 for(const source of ['desktop','web','relay','cloud','cli','model']){
  await assert.rejects(store.request(source,'enable'),/DENIED/);
  await assert.rejects(store.request(source,'request-enable'),/DENIED/);
 }
 await assert.rejects(store.requestLocalEnable({trusted:()=>true,confirm:async()=>false}),/DENIED/);
 assert.equal(store.read().enabled,false);
});
test('stale native dialog cannot resurrect disabled permission',async t=>{
 const {store}=fixture(t);
 let resolve;
 const pending=store.requestLocalEnable({trusted:()=>true,confirm:()=>new Promise(r=>resolve=r)});
 await store.request('relay','disable');
 resolve(true);
 await assert.rejects(pending,/CONFLICT/);
 assert.equal(store.read().enabled,false);assert.equal(store.read().generation,1);
});
test('concurrent enable then disable wins Off and general config is untouched',async t=>{
 const {root,store}=fixture(t);
 const general=path.join(root,'mcp-tools.json');fs.writeFileSync(general,'{"permission_generation":9}');
 await Promise.all([store.requestLocalEnable(consent()),store.request('web','disable')].map(p=>p.catch(e=>{if(e.message!=='BROWSER_PERMISSION_CONFLICT')throw e})));
 assert.equal(store.read().enabled,false);
 assert.equal(fs.readFileSync(general,'utf8'),'{"permission_generation":9}');
});
test('native enable increments epoch, private mode and fresh reader see state; stale disable wins',async t=>{
 const {root,store}=fixture(t);
 const one=await store.requestLocalEnable(consent());
 assert.equal(one.generation,1);
 assert.equal(new BrowserPermissionStore(root).read().enabled,true);
 if(process.platform==='win32'){
  const windows=require('./browser-windows-storage');
  assert.equal(windows.verifyDirectory(store.root),true);
  assert.equal(windows.verifyFile(store.file),true);
 }else assert.equal(fs.statSync(store.file).mode&0o777,0o600);
 await store.disable('cli',0);
 assert.equal(store.read().enabled,false);assert.equal(store.read().generation,2);
});
test('direct enable IPC action is not registered as an enable path',()=>{
 const source=fs.readFileSync(path.join(__dirname,'main.js'),'utf8');
 const handler=source.slice(source.indexOf("ipcMain.handle('browser-permission:request'"),source.indexOf('const localBrowserBridge='));
 assert.match(handler,/action==='request-enable'/);
 assert.match(handler,/dialog\.showMessageBox/);
 assert.match(handler,/defaultId:0,cancelId:0/);
 assert.doesNotMatch(handler,/action==='enable'|request\.confirmed/);
});
test('separate store instances: newer disable cannot be undone by stale native consent',async t=>{
 const {root,store}=fixture(t);
 await store.requestLocalEnable(consent());
 let resolve;
 const pending=store.requestLocalEnable({trusted:()=>true,confirm:()=>new Promise(r=>resolve=r)});
 await new BrowserPermissionStore(root).request('relay','disable');
 resolve(true);
 await assert.rejects(pending,/CONFLICT/);
 assert.equal(store.read().enabled,false);
});
test('enable dialog single-flight and 30-second cancellation cooldown',async t=>{
 const {root}=fixture(t);let now=100,dialogs=0,finish;
 const events=[];
 const store=new BrowserPermissionStore(root,{clock:()=>now,onSuppressed:r=>events.push(r)});
 const request=()=>store.requestLocalEnable({trusted:()=>true,confirm:()=>{dialogs++;return new Promise(r=>finish=r)}});
 const first=request();
 await assert.rejects(request(),/SUPPRESSED/);
 await assert.rejects(request(),/SUPPRESSED/);
 assert.equal(dialogs,1);
 finish(false);await assert.rejects(first,/DENIED/);
 now+=29999;await assert.rejects(request(),/SUPPRESSED/);
 assert.equal(dialogs,1);assert.deepEqual(events,['pending','pending','cooldown']);
 now++;const next=request();assert.equal(dialogs,2);
 finish(false);await assert.rejects(next,/DENIED/);
 assert.equal(store.read().enabled,false);
});

 test('model permission is separate, defaults off and cannot be enabled remotely',async t=>{
 const {root,store}=fixture(t);const model=new BrowserPermissionStore(root,{model:true});
 await store.requestLocalEnable(consent());assert.equal(model.read().enabled,false);
 await assert.rejects(model.request('relay','enable'),/DENIED/);
 await model.requestLocalEnable(consent());assert.equal(model.read().enabled,true);
 await model.request('desktop','disable');assert.equal(model.read().enabled,false);assert.equal(store.read().enabled,true);
 });
 test('model permission revocation wins against a pending native enable',async t=>{
 const {root}=fixture(t);const model=new BrowserPermissionStore(root,{model:true});let resolve;
 const pending=model.requestLocalEnable({trusted:()=>true,confirm:()=>new Promise(r=>resolve=r)});
 await model.request('desktop','disable');resolve(true);await assert.rejects(pending,/CONFLICT/);assert.equal(model.read().enabled,false);
 });

 test('failed disable after lock acquisition leaves persisted fail-closed marker',async t=>{
 const {root,store}=fixture(t);await store.requestLocalEnable(consent());
 const rename=fs.renameSync;
 fs.renameSync=(from,to)=>{if(to===store.file)throw Error('injected write failure');return rename(from,to)};
 try{await assert.rejects(store.request('desktop','disable'),/injected write failure/)}finally{fs.renameSync=rename}
 assert.equal(store.read().enabled,false);
 assert.equal(new BrowserPermissionStore(root).read().enabled,false);
 assert.equal(fs.existsSync(store.lock),true);
 await assert.rejects(store.requestLocalEnable(consent()),/INVALID/);
 });

test('Windows protected DACL rejects an added Everyone read ACE', {skip:process.platform!=='win32'},async t=>{
 const {store}=fixture(t);
 await store.requestLocalEnable(consent());
 const windows=require('./browser-windows-storage');
 assert.equal(windows.verifyFile(store.file),true);
 const exe=path.join(process.env.SystemRoot,'System32','icacls.exe');
 const {spawnSync}=require('node:child_process');
 const result=spawnSync(exe,[store.file,'/grant','*S-1-1-0:(R)'],{windowsHide:true,encoding:'utf8'});
 assert.equal(result.status,0,result.stderr);
 assert.throws(()=>windows.verifyFile(store.file),/ACL_UNVERIFIED/);
 assert.equal(store.read().enabled,false);
});
