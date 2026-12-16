'use strict';
const {DesktopHeartbeat,tag}=require('../../src/browser-liveness');
const fs=require('node:fs'),net=require('node:net'),path=require('node:path'),crypto=require('node:crypto');
const assert=require('node:assert/strict');
async function run(root,role,fresh){
 let recorded;
 async function attempt(replay){
  const channel=new DesktopHeartbeat({root:process.platform==='win32'?path.join(root,'browser-private'):root,configRoot:root,reconnect:false});
  channel.start();
  assert.ok(channel.key);
  let server,socket;
  try{
   const done=new Promise((resolve,reject)=>{
    server=net.createServer(s=>{
     socket=s;let buffer='',phase=0,challenge;
     s.on('data',bytes=>{
      try{
       buffer+=bytes.toString('ascii');
       while(buffer.includes('\n')){
        const i=buffer.indexOf('\n'),line=buffer.slice(0,i);buffer=buffer.slice(i+1);
        if(phase===0){
         const [kind,cn,id]=line.split(' ');assert.equal(kind,'hello');
         const sn=crypto.randomBytes(32).toString('hex');challenge=cn+':'+sn+':'+id;
         const proof='server '+sn+' '+tag(channel.key,'server-proof',challenge,0)+'\n';
         if(role==='server-proof'&&replay){phase=4;s.write(recorded);continue}
         if(role==='server-proof')recorded=proof;
         phase=1;s.write(proof);
        }else if(phase===1){
         assert.equal(line,'client '+tag(channel.key,'client-proof',challenge,0));
         phase=2;s.write('ready '+tag(channel.key,'ready',challenge,0)+'\n');
        }else if(phase===2){
         assert.equal(line,'1 '+tag(channel.key,'heartbeat',challenge,1));
         const ack='1 '+tag(channel.key,'ack',challenge,1)+'\n';
         if(role==='ack'&&replay){phase=4;s.write(recorded);continue}
         if(role==='ack')recorded=ack;
         phase=3;s.write(ack);
         setTimeout(()=>{
          try{
           assert.equal(channel.live(),true);
           if(!fresh){phase=4;s.write(recorded)}
           else{phase=5;channel.stop('recorded')}
          }catch(e){reject(e)}
         },100);
        }else{reject(Error('unexpected client bytes after replay'))}
       }
      }catch(e){reject(e)}
     });
     s.on('close',()=>{try{assert.ok(phase===4||phase===5);assert.equal(channel.live(),false);resolve()}catch(e){reject(e)}});
     s.on('error',reject);
    });
    server.on('error',reject);
   });
   await new Promise(resolve=>server.listen(channel.endpoint,resolve));
   if(process.platform!=='win32')fs.chmodSync(channel.endpoint,0o600);
   await new Promise(r=>setTimeout(r,100));channel.tick();
   let timeout;
   try{await Promise.race([done,new Promise((_,reject)=>{timeout=setTimeout(()=>reject(Error('replay timeout')),12000)})])}
   finally{clearTimeout(timeout)}
  }finally{
   channel.stop('fixture_done');socket?.destroy();
   if(server)await new Promise(r=>server.close(r));
   if(process.platform!=='win32'&&fs.existsSync(channel.endpoint))fs.unlinkSync(channel.endpoint);
  }
 }
 await attempt(false);
 if(fresh)await attempt(true);
}
run(process.argv[2],process.argv[3],process.argv[4]==='fresh').then(()=>console.log('WIRE_REPLAY_REJECTED'),()=>{process.exitCode=1});
