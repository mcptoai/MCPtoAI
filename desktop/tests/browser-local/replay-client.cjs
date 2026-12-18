'use strict';
const fs=require('node:fs'),net=require('node:net'),path=require('node:path'),crypto=require('node:crypto'),readline=require('node:readline');
const {tag}=require('../../src/browser-liveness');
const root=process.argv[2],role=process.argv[3],fresh=process.argv[4]==='fresh';
const assert=require('node:assert/strict');
let old;
async function attempt(replay){
 const rec=JSON.parse(fs.readFileSync(path.join(root,'browser-session.json'),'utf8'));
 const key=Buffer.from(rec.key,'hex'),cn=crypto.randomBytes(32).toString('hex');
 let socket;
 for(let n=0;n<40;n++){
  socket=net.createConnection({path:rec.endpoint});
  try{
   await new Promise((resolve,reject)=>{socket.once('connect',resolve);socket.once('error',reject)});
   break;
  }catch(e){
   socket.destroy();
   if(n===39||!['ENOENT','EBUSY','ECONNREFUSED'].includes(e.code))throw Error('fixture_connect_'+(e.code||'unknown'));
   await new Promise(r=>setTimeout(r,100));
  }
 }
 let transportError=null;
 socket.on('error',e=>{transportError=e.code||'unknown'});
 const reader=readline.createInterface({input:socket,crlfDelay:Infinity});
 const iter=reader[Symbol.asyncIterator]();
 const send=line=>socket.write(line+'\n');
 const next=async()=>{const item=await iter.next();return item.done?null:item.value};
 async function expectRejected(frame){
  // Only a close/reset AFTER an authenticated exchange and replay injection counts.
  send(frame);
  let result;
  try{result=await next()}
  catch(e){
   if(process.platform==='win32'&&['ECONNRESET','EPIPE'].includes(e.code||transportError))return;
   throw Error('fixture_replay_read_'+(e.code||'unknown'));
  }
  if(result!==null)throw Error('fixture_replay_received_response');
 }
 try{
  send('hello '+cn+' '+rec.channel_id);
  const [label,sn,proof]=(await next()).split(' '),challenge=cn+':'+sn+':'+rec.channel_id;
  assert.equal(label,'server');assert.equal(proof,tag(key,'server-proof',challenge,0));
  const client='client '+tag(key,'client-proof',challenge,0);
  if(replay&&role==='client-proof'){await expectRejected(old);return}
  send(client);assert.equal(await next(),'ready '+tag(key,'ready',challenge,0));
  const hb='1 '+tag(key,'heartbeat',challenge,1);
  if(replay&&role==='heartbeat'){await expectRejected(old);return}
  send(hb);assert.equal(await next(),'1 '+tag(key,'ack',challenge,1));
  old=role==='heartbeat'?hb:client;
  if(!fresh)await expectRejected(old)
 }finally{reader.close();socket.destroy();key.fill(0)}
}
(async()=>{
 await attempt(false);
 if(fresh){
  console.log('RECORDED');
  const input=readline.createInterface({input:process.stdin});
  await new Promise(resolve=>input.once('line',()=>{input.close();resolve()}));
  await attempt(true);
 }
 console.log('WIRE_REPLAY_REJECTED');
})().catch(e=>{console.error('REPLAY_FIXTURE_FAILED',e.message?.startsWith('fixture_')?e.message:(e.code||e.name||'unknown'));process.exitCode=1});
