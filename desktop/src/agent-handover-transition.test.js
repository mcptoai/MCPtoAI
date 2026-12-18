'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {handoverOnStartup}=require('./agent-handover');
const mac='/Applications/MCPtoAI.app/Contents/Library/LoginItems/MCPtoAI Device Agent.app/Contents/Resources/agent/mcptoai-agent';
const win='C:\\Users\\test\\AppData\\Local\\MCPtoAI\\Agent\\mcptoai-agent.exe';
function fixture({platform='darwin',current=mac,previous='0.2.5',entries=[]}={}){
  const state={entries:entries.map(e=>({...e,commandLine:e.commandLine||e.exe+' connect'})),stops:0,starts:0,restarts:0,killed:[],written:null};
  const ops={current,platform,version:'0.2.7',configRoot:'/config',
    readFile:()=>{if(previous===null){const e=new Error('missing');e.code='ENOENT';throw e}return JSON.stringify({version:previous})},
    writeFile:(_p,data)=>{state.written=JSON.parse(data).version},
    mkdir:()=>{},rename:()=>{},unlink:()=>{},
    enumerate:()=>state.entries,
    terminate:async e=>{state.killed.push(e.pid);state.entries=state.entries.filter(x=>x.pid!==e.pid);return true},
    serviceRestart:async()=>{state.restarts++;state.entries=state.entries.filter(e=>e.pid!==101);state.entries.push({pid:501,exe:current,commandLine:current+' connect'});return {ok:true}},
    servicePid:async()=>state.entries.find(e=>e.pid===501)?.pid||state.entries.find(e=>e.exe===current&&/ connect$/.test(e.commandLine))?.pid||null,
    processStartedAt:async()=>Date.now(),
    installedAt:async()=>Date.now()-10000,
    serviceStop:async()=>{state.stops++;return {ok:true}},
    serviceStart:async()=>{state.starts++;return {ok:true}}};
  return {state,ops};
}
test('0.2.5 to 0.2.7 closes all managed agents and starts once',async()=>{
  const f=fixture({entries:[{pid:101,exe:mac},{pid:102,exe:mac}]});
  const r=await handoverOnStartup(f.ops);
  assert.equal(r.ok,true);assert.deepEqual(f.state.killed,[102]);assert.equal(f.state.restarts,1);assert.equal(f.state.starts,0);assert.equal(f.state.written,'0.2.7');
});
test('same Desktop version leaves agent untouched',async()=>{
  const f=fixture({previous:'0.2.7',entries:[{pid:101,exe:mac}]});
  const r=await handoverOnStartup(f.ops);
  assert.equal(r.changed,false);assert.equal(f.state.stops,0);assert.equal(f.state.starts,0);assert.deepEqual(f.state.killed,[]);
});
test('Windows legacy agent without --version is stopped without probing binary',async()=>{
  const f=fixture({platform:'win32',current:win,previous:null,entries:[{pid:201,exe:win}]});
  const r=await handoverOnStartup(f.ops);
  assert.equal(r.ok,true);assert.deepEqual(f.state.killed,[201]);assert.equal(f.state.starts,1);
});
test('unrelated process is preserved',async()=>{
  const f=fixture({entries:[{pid:301,exe:'/usr/local/bin/mcptoai-agent'},{pid:302,exe:mac}]});
  await handoverOnStartup(f.ops);
  assert.deepEqual(f.state.killed,[302]);assert.deepEqual(f.state.entries.map(e=>e.pid),[301,501]);
});

test('launchd restart keeps supervised PID and closes manually started legacy agent',async()=>{
 const f=fixture({entries:[{pid:101,exe:mac},{pid:777,exe:mac}]});
 const r=await handoverOnStartup(f.ops);
 assert.equal(r.ok,true);assert.equal(r.keeper,501);assert.deepEqual(f.state.killed,[777]);assert.deepEqual(f.state.entries.map(e=>e.pid),[501]);
});
test('launchd PID lookup failure does not kill arbitrary managed processes or mark success',async()=>{
 const f=fixture({entries:[{pid:101,exe:mac}]});f.ops.servicePid=async()=>null;
 const r=await handoverOnStartup(f.ops);
 assert.equal(r.ok,false);assert.deepEqual(f.state.killed,[]);assert.equal(f.state.written,null);
});

test('missing marker forces one-time handover even when disk binary is current',async()=>{
 const f=fixture({previous:null,entries:[{pid:101,exe:mac}]});f.ops.probeVersion=async()=> '0.2.7';
 const first=await handoverOnStartup(f.ops);assert.equal(first.ok,true);assert.equal(f.state.restarts,1);assert.equal(f.state.written,'0.2.7');
 const second=await handoverOnStartup({...f.ops,readFile:()=>JSON.stringify({version:'0.2.7'})});assert.equal(second.changed,false);assert.equal(f.state.restarts,1);
});
test('same marker cleans duplicate connect but preserves Drive subprocess',async()=>{
 const f=fixture({previous:'0.2.7',entries:[{pid:501,exe:mac},{pid:777,exe:mac},{pid:888,exe:mac,commandLine:mac+' google-drive-mcp'}]});
 const r=await handoverOnStartup(f.ops);assert.equal(r.ok,true);assert.equal(f.state.restarts,0);assert.deepEqual(f.state.killed,[777]);assert.deepEqual(f.state.entries.map(e=>e.pid),[501,888]);
});


test('delayed launchd PID after kickstart writes marker and preserves new connect',async()=>{
 const f=fixture({previous:null,entries:[{pid:101,exe:mac}]});
 f.ops.probeVersion=async()=> '0.2.7';let polls=0;
 f.ops.servicePid=async()=> ++polls<=3?null:501;
 const result=await handoverOnStartup(f.ops);
 assert.equal(result.ok,true);assert.equal(result.keeper,501);
 assert.equal(f.state.restarts,1);assert.equal(f.state.written,'0.2.7');assert.ok(polls>=4);
});
test('launchd PID unavailable never allows marker persistence',async()=>{
 const f=fixture({previous:null,entries:[{pid:101,exe:mac}]});
 f.ops.probeVersion=async()=> '0.2.7';f.ops.servicePid=async()=>null;f.ops.restartVerifyMs=150;
 const result=await handoverOnStartup(f.ops);
 assert.equal(result.ok,false);assert.equal(f.state.written,null);
});

test('real macOS ps output: spaced bundle path, connect only, Drive excluded',()=>{
 const {parseMacPs}=require('./agent-handover');
 const sample=[
 '19269 /Applications/MCPtoAI.app/Contents/Library/LoginItems/MCPtoAI Device Agent.app/Contents/Resources/agent/mcptoai-agent connect',
 '19504 /Applications/MCPtoAI.app/Contents/Library/LoginItems/MCPtoAI Device Agent.app/Contents/Resources/agent/mcptoai-agent google-drive-mcp'
 ].join('\n');
 const entries=parseMacPs(sample);
 assert.equal(entries.length,2);
 assert.equal(entries[0].exe,mac);
 assert.equal(entries[0].commandLine,mac+' connect');
 assert.equal(entries[1].commandLine,mac+' google-drive-mcp');
});
test('real launchctl print output parses service PID rather than app PID',()=>{
 const {parseLaunchdPid}=require('./platform');
 const sample='gui/501/com.bkty.mcptoai.device-agent = {\n\tstate = running\n\tpid = 19269\n\tforks = 2\n}';
 assert.equal(parseLaunchdPid(sample),19269);
 assert.equal(parseLaunchdPid('state = waiting\n'),null);
});

// 0.2.7 → 0.2.8 OTA (macOS): eski agent'ın kapanması 10 sn'yi aştı, kickstart -k istemcisi zaman aşımına uğradı;
// launchd yeniden başlatmayı yine de tamamladı. Handover başarısız sayılmamalı.
test('kickstart timeout with a new launchd PID still completes handover',async()=>{
  const f=fixture({previous:'0.2.6',entries:[{pid:101,exe:mac}]});
  f.ops.restartVerifyMs=500;
  f.ops.serviceRestart=async()=>{f.state.restarts++;f.state.entries=[{pid:501,exe:mac,commandLine:mac+' connect'}];return {ok:false,timedOut:true}};
  const r=await handoverOnStartup(f.ops);
  assert.equal(r.ok,true);assert.equal(r.keeper,501);assert.equal(f.state.written,'0.2.7');assert.deepEqual(f.state.killed,[]);
});
test('kickstart timeout while only the old agent is alive does not mark success',async()=>{
  const f=fixture({previous:'0.2.6',entries:[{pid:101,exe:mac}]});
  f.ops.restartVerifyMs=300;
  f.ops.serviceRestart=async()=>{f.state.restarts++;return {ok:false,timedOut:true}};
  f.ops.servicePid=async()=>101;
  const r=await handoverOnStartup(f.ops);
  assert.equal(r.ok,false);assert.equal(f.state.written,null);assert.deepEqual(f.state.killed,[]);
});
test('kickstart failure without timeout keeps the original error',async()=>{
  const f=fixture({previous:'0.2.6',entries:[{pid:101,exe:mac}]});
  f.ops.serviceRestart=async()=>({ok:false,timedOut:false,stderr:'not registered'});
  const r=await handoverOnStartup(f.ops);
  assert.equal(r.ok,false);assert.equal(r.error,'Could not restart launchd agent');assert.equal(f.state.written,null);
});

// Aynı sürüm, farklı build (yeniden derlenmiş ya da onarım kurulumu): eski agent yeniden başlatılmalı.
test('same version with a different build triggers one handover and records the build',async()=>{
  const f=fixture({previous:'0.2.7',entries:[{pid:101,exe:mac}]});
  f.ops.build='newsha';
  f.ops.serviceRestart=async()=>{f.state.restarts++;f.state.entries=[{pid:501,exe:mac,commandLine:mac+' connect'}];return {ok:true}};
  f.ops.servicePid=async()=>501;
  const r=await handoverOnStartup(f.ops);
  assert.equal(r.ok,true);assert.equal(r.changed,true);assert.equal(f.state.restarts,1);
});
test('same version and same build is untouched',async()=>{
  const f=fixture({previous:'0.2.7',entries:[{pid:101,exe:mac}]});
  f.ops.build='abc';
  const marker=require('node:path').join(f.ops.configRoot,'desktop-agent-handover.json');
  f.ops.readFile=(p)=>p===marker?JSON.stringify({version:'0.2.7',build:'abc'}):'';
  const r=await handoverOnStartup(f.ops);
  assert.equal(r.ok,true);assert.equal(r.changed,false);assert.equal(f.state.restarts,0);
});
test('without a known build only the version is compared (development runs)',async()=>{
  const f=fixture({previous:'0.2.7',entries:[{pid:101,exe:mac}]});
  const r=await handoverOnStartup(f.ops);
  assert.equal(r.changed,false);assert.equal(f.state.restarts,0);
});

// DMG ile değiştirme: eski agent zaten kapanmış, launchd hizmeti henüz kayıtlı değil.
test('restart unavailable with no running agent fails without writing marker',async()=>{
  const f=fixture({previous:'0.2.6',entries:[]});
  f.ops.serviceRestart=async()=>({ok:false,timedOut:false,stderr:'not registered'});
  const r=await handoverOnStartup(f.ops);
  assert.equal(r.ok,false);assert.equal(f.state.written,null);assert.deepEqual(f.state.killed,[]);
});

test('Windows same build preserves supervisor, connect, cloud IPC and background tasks',async()=>{
  const {managed,markerData}=require('./agent-handover');
  const quiet=win.replace('mcptoai-agent.exe','mcptoai-agent-background.exe');
  assert.equal(managed(quiet,win,'win32'),true);
  assert.equal(managed('C:\\Other\\mcptoai-agent-background.exe',win,'win32'),false);
  assert.deepEqual(markerData('0.2.11','e8f0c85'),{version:'0.2.11',build:'e8f0c85'});
  const entries=[
    {pid:301,exe:quiet,commandLine:quiet+' supervise'},
    {pid:302,exe:quiet,commandLine:quiet+' connect'},
    {pid:303,exe:quiet,commandLine:quiet+' cloud-ipc-jsonl'},
  ];
  const f=fixture({platform:'win32',current:win,previous:'0.2.7',entries});
  f.ops.build='e8f0c85';
  f.ops.readFile=()=>JSON.stringify(markerData('0.2.7','e8f0c85'));
  const r=await handoverOnStartup(f.ops);
  assert.equal(r.ok,true);assert.equal(r.changed,false);
  assert.equal(f.state.starts,0);assert.equal(f.state.stops,0);
  assert.deepEqual(f.state.killed,[]);
  assert.deepEqual(f.state.entries.map(x=>x.pid),[301,302,303]);
});

test('Windows handover enumerator distinguishes connect/supervise from cloud-ipc-jsonl',()=>{
  const fs=require('fs'),path=require('path');
  const source=fs.readFileSync(path.join(__dirname,'agent-handover.js'),'utf8');
  assert.match(source,/Name -in @\('mcptoai-agent\.exe','mcptoai-agent-background\.exe'\)/);
  assert.match(source,/connect\|supervise/);
  assert.match(source,/const isConnect = entry =>/);
  assert.doesNotMatch(source,/Name = \\'mcptoai-agent\.exe\\'/);
});

test('Windows upgraded Agent stores Desktop version AND exact build at first startup',()=>{
  const fs=require('fs'),path=require('path');
  const source=fs.readFileSync(path.join(__dirname,'main.js'),'utf8');
  const start=source.indexOf('else if(upgrade.updated){');
  const end=source.indexOf("if(process.platform==='darwin')",start);
  assert(start>0&&end>start);
  const text=source.slice(start,end);
  assert.match(text,/agentHandover\.markerData\(app\.getVersion\(\),build\)/);
  assert.match(text,/build-info\.json/);
  assert.match(text,/skipHandover=true/);
});

test('same marker and stopped launchd Agent cannot count as success',async()=>{
 const f=fixture({previous:'0.2.7',entries:[]});
 f.ops.serviceRestart=async()=>({ok:false,timedOut:false,stderr:'not registered'});
 const result=await handoverOnStartup(f.ops);
 assert.equal(result.ok,false);assert.equal(f.state.written,null);
});
test('same marker but stale PID forces new handover',async()=>{
 const f=fixture({previous:'0.2.7',entries:[{pid:101,exe:mac}]});
 f.ops.processStartedAt=async()=>100;
 f.ops.installedAt=async()=>10000;
 const result=await handoverOnStartup(f.ops);
 assert.equal(result.ok,true);assert.equal(result.keeper,501);
});


test('already verified launchd PID is not kicked a second time during handover',async()=>{
 const f=fixture({previous:'0.2.14',entries:[{pid:501,exe:mac}]});
 f.ops.verifiedPid=501;f.ops.probeVersion=async()=> '0.2.7';
 const result=await handoverOnStartup(f.ops);
 assert.equal(result.ok,true);assert.equal(result.alreadyVerified,true);
 assert.equal(result.keeper,501);assert.equal(f.state.restarts,0);
 assert.equal(f.state.written,'0.2.7');
});


test('multiuser: same signed executable is filtered to the current UID only',()=>{
 const {parseMacPs}=require('./agent-handover');
 const out=[
   '501 1800 '+mac+' connect',
   '502 1900 '+mac+' connect',
   '501 2000 '+mac+' google-drive-mcp',
   '503 2100 '+mac+' connect',
 ].join('\n');
 const ours=parseMacPs(out,501);
 assert.deepEqual(ours.map(x=>x.pid),[1800,2000]);
 assert.deepEqual(ours.filter(x=>/ connect$/.test(x.commandLine)).map(x=>x.pid),[1800]);
 assert.equal(parseMacPs('1800 '+mac+' connect',501).length,0);
});

test('multiuser: duplicate cleanup never targets other UID with same path',async()=>{
 const {parseMacPs,handoverOnStartup}=require('./agent-handover');
 const raw=['501 100 '+mac+' connect','502 200 '+mac+' connect','501 300 '+mac+' connect'].join('\n');
 const killed=[];
 const f=fixture({previous:'0.2.7',entries:[]});
 f.ops.enumerate=()=>parseMacPs(raw,501).filter(e=>!killed.includes(e.pid));
 f.ops.servicePid=async()=>100;
 f.ops.terminate=async entry=>{killed.push(entry.pid);return true};
 f.ops.probeVersion=async()=> '0.2.7';
 f.ops.processStartedAt=async()=>10000;f.ops.installedAt=async()=>1000;
 const result=await handoverOnStartup(f.ops);
 assert.deepEqual(killed,[300]);
 assert.equal(killed.includes(200),false);
});


test('multiuser parser fails closed on missing UID and ignores foreign sole Agent',()=>{
 const {parseMacPs}=require('./agent-handover');
 assert.deepEqual(parseMacPs('502 42 '+mac+' connect',501),[]);
 assert.deepEqual(parseMacPs('42 '+mac+' connect',501),[]);
 assert.deepEqual(parseMacPs('not-an-uid 42 '+mac+' connect',501),[]);
});


test('PID revalidation refuses cross-user process even if executable and PID match',()=>{
 const {verifyMacStopTarget}=require('./agent-handover');
 const entry={pid:100,exe:mac,commandLine:mac+' connect',uid:501};
 assert.equal(verifyMacStopTarget(entry,'502 100 '+mac+' connect',501),false);
 assert.equal(verifyMacStopTarget(entry,'501 100 '+mac+' google-drive-mcp',501),false);
 assert.equal(verifyMacStopTarget(entry,'501 100 /usr/bin/something connect',501),false);
 assert.equal(verifyMacStopTarget(entry,'501 100 '+mac+' connect',501),true);
});


test('Windows handover selection accepts only matching current owner SID and known agent connect/supervise',()=>{
 const {parseWindowsProcesses}=require('./agent-handover');
 const local='S-1-5-21-100-200-300-501',foreign='S-1-5-21-100-200-300-502';
 const records=[
  {ProcessId:101,ExecutablePath:win,CommandLine:win+' connect',OwnerSid:local},
  {ProcessId:102,ExecutablePath:win,CommandLine:win+' connect',OwnerSid:foreign},
  {ProcessId:103,ExecutablePath:win,CommandLine:win+' google-drive-mcp',OwnerSid:local},
  {ProcessId:104,ExecutablePath:'C:\\Other\\unrelated.exe',CommandLine:'C:\\Other\\unrelated.exe connect',OwnerSid:local},
  {ProcessId:105,ExecutablePath:win,CommandLine:win+' connect',OwnerSid:null},
  {ProcessId:106,ExecutablePath:win,CommandLine:win+' supervise',OwnerSid:local}
 ];
 const parsed=parseWindowsProcesses(JSON.stringify({CurrentSid:local,Processes:records}));
 assert.deepEqual(parsed.map(x=>x.pid),[101,106]);
 assert.deepEqual(parsed.map(x=>x.ownerSid),[local,local]);
 assert.deepEqual(parseWindowsProcesses(JSON.stringify({Processes:records})),[]);
 assert.deepEqual(parseWindowsProcesses(JSON.stringify({CurrentSid:'invalid',Processes:records})),[]);
});

test('Windows SID-filtered enumerator cannot handover foreign user connect',async()=>{
 const {parseWindowsProcesses}=require('./agent-handover');
 const currentSid='S-1-5-21-10-20-30-1001',foreign='S-1-5-21-10-20-30-1002';
 const raw=JSON.stringify({CurrentSid:currentSid,Processes:[
  {ProcessId:301,ExecutablePath:win,CommandLine:win+' connect',OwnerSid:currentSid},
  {ProcessId:302,ExecutablePath:win,CommandLine:win+' connect',OwnerSid:foreign}
 ]});
 let entries=parseWindowsProcesses(raw);
 const f=fixture({platform:'win32',current:win,previous:'0.2.6',entries:[]});
 f.ops.enumerate=()=>entries;
 f.ops.terminate=async e=>{f.state.killed.push(e.pid);entries=entries.filter(x=>x.pid!==e.pid);return true};
 const r=await handoverOnStartup(f.ops);
 assert.equal(r.ok,true);
 assert.deepEqual(f.state.killed,[301]);
 assert.equal(f.state.killed.includes(302),false);
});

test('Windows termination rechecks SID, command, executable before CIM Terminate',()=>{
 const {stopOwnedWindowsConnect}=require('./agent-handover');
 const local='S-1-5-21-10-20-30-1001';
 const e={pid:456,exe:win,commandLine:win+' connect',ownerSid:local};
 let observed='';
 const run=(cmd,args,opts)=>{
  assert.equal(cmd,'powershell.exe');
  assert.equal(args[2],'-EncodedCommand');
  observed=Buffer.from(args[3],'base64').toString('utf16le');
  assert.equal(opts.windowsHide,true);
  return '';
 };
 assert.equal(stopOwnedWindowsConnect(e,run),true);
 assert.match(observed,/WindowsIdentity.*GetCurrent\(\)\.User\.Value/);
 assert.match(observed,/GetOwnerSid/);
 assert.match(observed,/\$owner -ne \$sid/);
 assert.match(observed,/\$proc\.ExecutablePath -ine \$expected/);
 assert.match(observed,/\$proc\.CommandLine -notmatch/);
 assert.match(observed,/Invoke-CimMethod -InputObject \$proc -MethodName Terminate/);
 let calls=0;
 assert.equal(stopOwnedWindowsConnect({...e,ownerSid:''},()=>{calls++;}),false);
 assert.equal(stopOwnedWindowsConnect({...e,ownerSid:'not-a-sid'},()=>{calls++;}),false);
 assert.equal(stopOwnedWindowsConnect({...e,commandLine:win+' google-drive-mcp'},()=>{calls++;}),false);
 assert.equal(calls,0);
 assert.equal(stopOwnedWindowsConnect(e,()=>{throw Error('SID mismatch or access denied')}),false);
});
