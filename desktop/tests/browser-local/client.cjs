'use strict';
// Test fixture, not imported by the product or reachable from renderer/model.
const {DesktopHeartbeat}=require('../../src/browser-liveness');
const {BrowserPermissionStore}=require('../../src/browser-permission');
const readline=require('node:readline');
const path=require('node:path');
const configRoot=process.argv[2];
const root=process.platform==='win32'?path.join(configRoot,'browser-private'):path.join(configRoot,'b');
const controlled=process.argv[4]==='controlled';
let now=0,nextId=0;
const timers=new Map();
const scheduler={
 setTimeout(fn,ms){const id=++nextId;timers.set(id,{fn,at:now+ms,repeat:0});return id},
 setInterval(fn,ms){const id=++nextId;timers.set(id,{fn,at:now+ms,repeat:ms});return id},
 clearTimeout(id){timers.delete(id)},clearInterval(id){timers.delete(id)}
};
function advance(ms){
 now+=ms;
 for(const [id,t] of [...timers]){
  if(t.at>now||!timers.has(id))continue;
  if(t.repeat)t.at=now+t.repeat;else timers.delete(id);
  t.fn();
 }
}
const channel=new DesktopHeartbeat({root,configRoot,log:r=>{if(controlled&&r==='channel_closed')process.stdout.write('disconnected\n')},reconnect:process.argv[3]==='reconnect',...(controlled?{clock:()=>now,scheduler}: {})});
let reader,timer;
(async()=>{
 const permission=new BrowserPermissionStore(configRoot);
 await permission.requestLocalEnable({trusted:()=>true,confirm:async()=>true});
 channel.start();
 let last=0,attempt=0,querying=false;
 timer=setInterval(()=>{
  if(channel.attempt!==attempt){attempt=channel.attempt;last=0}
  if(!querying&&channel.live()&&!channel.waiting&&channel.seq>last){
   last=channel.seq;process.stdout.write('heartbeat '+last+'\n');
  }
  if(channel.closed){clearInterval(timer);reader?.close();process.exitCode=1}
 },25);
 reader=readline.createInterface({input:process.stdin});
 reader.on('line',line=>{
  if(line==='policy'){querying=true;void channel.managedPolicy('chrome').then(state=>{last=channel.seq;querying=false;process.stdout.write('policy '+state+'\n')})}
  if(line==='advance'){advance(1000);process.stdout.write('advanced\n')}
  if(line==='stop'){channel.stop('fixture_done');clearInterval(timer);reader.close();process.stdin.pause();process.stdout.write('stopped '+timers.size+'\n')}
  if(line==='suspend'){
   channel.suspend();clearInterval(timer);reader.close();
   process.stdout.write('suspended\n');
  }
 });
 reader.on('close',()=>{channel.stop('fixture_done');clearInterval(timer)});
})().catch(()=>{channel.stop('fixture_error');process.stderr.write('fixture_error\n');process.exitCode=1});
