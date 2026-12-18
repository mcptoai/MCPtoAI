const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const child=require('./hidden-child-process');
const original=child.execFileSync;
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'mcptoai-lifecycle-'));
const previous=process.env.LOCALAPPDATA;
process.env.LOCALAPPDATA=tmp;
const events=[];
let failCopy=false,badVersion=false;
child.execFileSync=(exe,args)=>{
 if(exe==='powershell.exe'){
  const script=Buffer.from(args.at(-1),'base64').toString('utf16le');
  if(script.includes('Disable-ScheduledTask'))events.push('disable');
  if(script.includes('OwnedAgentProcesses'))events.push('stop');
  if(script.includes('Register-ScheduledTask'))events.push('start');
  return '';
 }
 if(exe==='reg.exe')throw Error('missing');
 if(args[0]==='--version')return 'mcptoai-agent '+(badVersion?'0.2.17rc2':'0.2.17');
 return '';
};
const m=require('./agent-install-windows');
const res=path.join(tmp,'resources'),p=m.paths(res);
const cp=fs.cpSync;
try{
 fs.mkdirSync(p.source,{recursive:true});fs.mkdirSync(p.agentDir,{recursive:true});
 for(const n of ['mcptoai-agent.exe','mcptoai-agent-background.exe']){
  fs.writeFileSync(path.join(p.source,n),'new');fs.writeFileSync(path.join(p.agentDir,n),'old');
 }
 const sha=m.hashTree(p.source);
 fs.writeFileSync(path.join(res,'agent-version.json'),JSON.stringify({version:'0.2.17',sha256:sha}));
 function old(version){
  for(const n of ['mcptoai-agent.exe','mcptoai-agent-background.exe'])fs.writeFileSync(path.join(p.agentDir,n),'old');
  fs.writeFileSync(path.join(p.agentDir,'version.json'),JSON.stringify({version,sha256:'old'}));events.length=0;
 }
 for(const v of ['0.2.15','0.2.17rc2']){
  old(v);const r=m.upgradeIfNeeded(res);assert.equal(r.ok,true,JSON.stringify(r));
  assert.deepEqual(events.slice(0,3),['disable','stop','start']);
  assert.equal(fs.readFileSync(p.exe,'utf8'),'new');
  assert.equal(m.hashTree(p.agentDir,true),sha);
  for(let i=0;i<2;i++){
   const again=m.upgradeIfNeeded(res);assert.equal(again.ok,true);assert.equal(again.updated,false);
  }
  assert.deepEqual(events,['disable','stop','start'],'three startups: exactly one upgrade');
 }
 old('0.2.15');fs.unlinkSync(path.join(p.agentDir,'version.json'));
 assert.equal(m.upgradeIfNeeded(res).updated,true,'legacy metadata absent');
 assert.equal(m.hashTree(p.agentDir,true),sha);
 events.length=0;
 fs.writeFileSync(p.exe,'corrupt');
 assert.equal(m.upgradeIfNeeded(res).updated,true,'actual payload corruption must be repaired');
 assert.equal(m.hashTree(p.agentDir,true),sha);
 events.length=0;
 fs.writeFileSync(path.join(p.agentDir,'version.json'),JSON.stringify({version:'0.2.17'}));
 assert.equal(m.upgradeIfNeeded(res).updated,true,'missing recorded hash must be repaired');
 assert.equal(m.hashTree(p.agentDir,true),sha);
 old('0.2.17rc2');fs.cpSync=(...args)=>{if(failCopy)throw Object.assign(Error('locked'),{code:'EACCES'});return cp(...args)};failCopy=true;
 assert.equal(m.upgradeIfNeeded(res).ok,false);assert.equal(fs.readFileSync(p.exe,'utf8'),'old');failCopy=false;
 old('0.2.17rc2');badVersion=true;assert.equal(m.upgradeIfNeeded(res).ok,false);assert.equal(fs.readFileSync(p.exe,'utf8'),'old');badVersion=false;
 console.log('Windows lifecycle fixtures PASS');
}finally{fs.cpSync=cp;child.execFileSync=original;if(previous===undefined)delete process.env.LOCALAPPDATA;else process.env.LOCALAPPDATA=previous;fs.rmSync(tmp,{recursive:true,force:true})}
