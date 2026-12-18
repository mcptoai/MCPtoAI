'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const vm=require('node:vm');
const {AppUpdater}=require('electron-updater/out/AppUpdater');
const {compareVersions}=require('./version-compare');
const {qaOfflineOta}=require('./release-version');
const main=fs.readFileSync(path.join(__dirname,'main.js'),'utf8');

test('final Desktop 0.2.17 ignores older stable feeds on both platforms',async()=>{
 for(const [platform,remote] of [['darwin','0.2.14'],['win32','0.2.15']]){
  const handlers={};let downloads=0,installs=0;
  const updater=new AppUpdater(null,{version:'0.2.17'});
  updater.isUpdateSupported=()=>true;
  updater.isUserWithinRollout=()=>true;
  updater.checkForUpdates=async()=>({isUpdateAvailable:await updater.isUpdateAvailable({version:remote}),updateInfo:{version:remote}});
  updater.downloadUpdate=async()=>{downloads++};
  updater.quitAndInstall=()=>{installs++};
  const start=main.indexOf('autoUpdater.autoDownload=false;');
  const end=main.indexOf('let desktopChatProcess=',start);
  assert.ok(start>=0&&end>start);
  vm.runInNewContext(main.slice(start,end),{
   autoUpdater:updater, app:{getVersion:()=> '0.2.17',isPackaged:true},
   process:{platform,arch:'x64',resourcesPath:'/fixture'},
   require,compareVersions,ipcMain:{handle:(name,fn)=>{handlers[name]=fn}},
   fetch:async()=>({ok:true,json:async()=>({desktop:{version:remote},agent:{version:remote}})}),
   agentUpdateStatus:()=>({installed:'0.2.17',bundled:'0.2.17',updateAvailable:false})
  });
  assert.equal(qaOfflineOta('0.2.17'),false);
  assert.equal(updater.allowDowngrade,false);
  assert.equal(updater.allowPrerelease,false);
  assert.equal(updater.autoDownload,false);
  assert.equal(await updater.isUpdateAvailable({version:remote}),false);
  assert.equal(await updater.isUpdateAvailable({version:'0.2.18'}),true);
  assert.equal((await handlers['updates:check']()).desktopUpdateAvailable,false);
  assert.equal((await handlers['updates:desktop-download']()).available,false);
  assert.equal((await handlers['updates:desktop-install']()).ok,false);
  assert.equal(downloads,0);
  assert.equal(installs,0);
 }
});

test('Windows Agent uses installed and bundled versions, not older remote feed',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcptoai-ota-test-'));
 const previous=process.env.LOCALAPPDATA;
 process.env.LOCALAPPDATA=path.join(root,'local');
 t.after(()=>{if(previous===undefined)delete process.env.LOCALAPPDATA;else process.env.LOCALAPPDATA=previous;fs.rmSync(root,{recursive:true,force:true})});
 const installer=require('./agent-install-windows');
 const resources=path.join(root,'resources');fs.mkdirSync(resources);
 const p=installer.paths(resources);fs.mkdirSync(p.agentDir,{recursive:true});
 fs.writeFileSync(path.join(p.agentDir,'version.json'),JSON.stringify({version:'0.2.17',sha256:'same'}));
 for(const version of ['0.2.17','0.2.15','0.2.14']){
  fs.writeFileSync(path.join(resources,'agent-version.json'),JSON.stringify({version,sha256:version==='0.2.17'?'same':'older'}));
  const result=installer.upgradeIfNeeded(resources);
  assert.equal(result.ok,true);assert.equal(result.updated,false);assert.equal(result.installed,'0.2.17');
 }
});

test('macOS Agent keeps matching modern bundled runtime when stable feed is older',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcptoai-mac-ota-test-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const mod={exports:{}};
 let subprocessCalls=0;
 const localRequire=name=>{
  if(name==='os')return {...os,homedir:()=>root};
  if(name==='./hidden-child-process')return {execFileSync:(exe,args)=>{
   subprocessCalls++;
   assert.equal(exe,'/usr/bin/plutil');
   assert.deepEqual(Array.from(args.slice(0,4)),['-convert','json','-o','-']);
   return fs.readFileSync(args[4],'utf8');
  }};
  return require(name);
 };
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'agent-install.js'),'utf8'),{require:localRequire,module:mod,process:{platform:'darwin'}});
 const installer=mod.exports;
 const resources=path.join(root,'MCPtoAI.app','Contents','Resources');
 const p=installer.paths(resources);
 fs.mkdirSync(resources,{recursive:true});
 fs.mkdirSync(p.source,{recursive:true});
 fs.writeFileSync(path.join(p.source,'mcptoai-agent'),'fixture');
 fs.writeFileSync(path.join(p.sourceBundle,'Contents','Info.plist'),JSON.stringify({CFBundleShortVersionString:'0.2.17'}));
 fs.writeFileSync(path.join(resources,'agent-version.json'),JSON.stringify({version:'0.2.17',sha256:installer.hashTree(p.source)}));
 for(const remote of ['0.2.14','0.2.15']){
  let installs=0,restarts=0,network=0;
  const ctx={
   process:{platform:'darwin',resourcesPath:resources},
   app:{getVersion:()=> '0.2.17'},
   handoverLog:()=>{},
   agentStatusWithService:()=>({...installer.status(resources),actualVersion:'0.2.17',registered:true,serviceVersion:'0.2.17'}),
   upgradeAgentIfNeeded:()=>installer.upgradeIfNeeded(resources),
   registerMacLoginItem:()=>{installs++;throw Error('unexpected install')},
   platform:{restart:()=>{restarts++;throw Error('unexpected restart')}},
   writeMacServiceVersion:()=>{throw Error('unexpected marker write')},
   fetch:async()=>{network++;throw Error('unexpected network')}
  };
  const start=main.indexOf('async function autoUpgradeDeviceAgent()');
  const end=main.indexOf('const configPath=',start);
  assert.ok(start>=0&&end>start);
  vm.runInNewContext(main.slice(start,end),ctx);
  assert.equal(compareVersions(remote,'0.2.17'),-1);
  const result=installer.upgradeIfNeeded(resources);
  assert.equal(result.ok,true);assert.equal(result.updated,false);assert.equal(result.installed,'0.2.17');
  const startup=await ctx.autoUpgradeDeviceAgent();
  assert.equal(startup.ok,true);assert.equal(startup.updated,false);
  assert.equal(installs+restarts+network,0);
 }
 assert.ok(subprocessCalls>0);
});
