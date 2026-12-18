const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const source=fs.readFileSync(path.join(__dirname,'main.js'),'utf8');
const preload=fs.readFileSync(path.join(__dirname,'preload.js'),'utf8');
const page=fs.readFileSync(path.join(__dirname,'index.html'),'utf8');
test('browser local IPC is restricted to trusted top-level Desktop frame',()=>{
  assert.match(source,/ipcMain\.handle\('browser-local:action',async\(event,request\)=>\{/);
  assert.match(source,/if\(!trustedSiwcSender\(event\)\)return \{ok:false,error:'untrusted_browser_caller'\}/);
  assert.match(source,/\.webContents===event\.sender/);
  assert.match(source,/if\(decision\.response!==1\)return \{ok:false,error:'user_cancelled'\}/);
  assert.match(source,/dialog\.showMessageBox\(w,\{/);
});
test('no generic browser evaluation or unapproved auto-submit exposed',()=>{
  assert.match(preload,/browserLocal:request=>ipcRenderer\.invoke\('browser-local:action',request\)/);
  assert.doesNotMatch(source,/ipcMain\.handle\('browser-local:eval'/);
  assert.doesNotMatch(source,/ipcMain\.handle\('browser-local:submit'/);
  assert.match(source,/\['start','status','sessions','takeover','handback','stop','clear-profile','close-site-session'\]/);
});
test('native UI card has all controls and status without hidden relay iframe',()=>{
  for(const id of ['browserLocalStart','browserLocalRefresh','browserLocalTakeover','browserLocalHandback','browserLocalStop','browserLocalClearProfile','browserLocalStatus','browserModelEnable','browserModelDisable','browserModelStatus']){
    assert.match(page,new RegExp('id="'+id+'"'));
  }
  assert.match(page,/AI browser tools require separate local consent. Remote control is not enabled/);
});
