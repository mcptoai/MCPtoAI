'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
test('QA RC never uses stable OTA feed or update endpoints',()=>{
 const s=fs.readFileSync(path.join(__dirname,'main.js'),'utf8');
 assert.match(s,/QA_OFFLINE_OTA=/);
 assert.match(s,/if\(!QA_OFFLINE_OTA\)autoUpdater\.setFeedURL/);
 for(const handler of ['updates:desktop-download','updates:desktop-install','updates:check']) {
   const i=s.indexOf(handler);assert.ok(i>0);assert.match(s.slice(i,i+220),/QA_OFFLINE_OTA/);
 }
 assert.ok(s.includes("ipcMain.handle('updates:agent-auto-upgrade',()=>QA_OFFLINE_OTA?"));
});
