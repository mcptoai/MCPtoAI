'use strict';
const fs = require('fs');
const path = require('path');
const {execFileSync} = require('./hidden-child-process');
const {encodedArgs} = require('./windows-powershell');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const markerData = (version,build='') => build ? {version,build} : {version};
const canonical = p => {try {return fs.realpathSync(p)} catch {return path.resolve(p)}};
const managed = (candidate, current, platform) => {
  const p = platform === 'win32' ? path.win32 : path;
  const actual = platform === 'win32' ? p.normalize(candidate).toLowerCase() : canonical(candidate), expected = platform === 'win32' ? p.normalize(current).toLowerCase() : canonical(current);
  if (platform === 'win32' ? !['mcptoai-agent.exe','mcptoai-agent-background.exe'].includes(p.basename(actual).toLowerCase()) : p.basename(actual).toLowerCase() !== 'mcptoai-agent') return false;
  if (actual === expected) return true;
  if (platform === 'win32') return p.dirname(actual) === p.dirname(expected);
  if (platform === 'darwin' && actual === canonical(path.join(require('os').homedir(),'Applications','MCPtoAI Device Agent.app','Contents','Resources','agent','mcptoai-agent'))) return true;
  const root = platform === 'win32' ? p.dirname(p.dirname(expected)) : path.dirname(path.dirname(path.dirname(path.dirname(path.dirname(expected)))));
  return actual.startsWith(root + p.sep) && actual.includes('MCPtoAI');
};
// When expectedUid is supplied, ps MUST provide the UID field. Fail closed.
// Without expectedUid, retain the legacy test/parser format for synthetic fixtures.
const parseMacPs = (out,expectedUid=null) => out.split('\n').map(line => {
  const raw=line.trim();
  const m=expectedUid===null
    ?raw.match(/^(\d+)\s+(\/.*?mcptoai-agent)(?=\s|$)(.*)$/)
    :raw.match(/^(\d+)\s+(\d+)\s+(\/.*?mcptoai-agent)(?=\s|$)(.*)$/);
  if(!m)return null;
  if(expectedUid!==null){
    const uid=Number(m[1]);
    if(!Number.isSafeInteger(uid)||uid!==expectedUid)return null;
    return {uid,pid:Number(m[2]),exe:m[3],commandLine:m[3]+m[4]};
  }
  return {pid:Number(m[1]),exe:m[2],commandLine:m[2]+m[3]};
}).filter(Boolean);
const parseWindowsProcesses = out => {
  if(!out)return [];
  const doc=JSON.parse(out),sid=doc?.CurrentSid;
  if(typeof sid!=='string'||!/^S-1-\d+(?:-\d+)+$/.test(sid))return [];
  const rows=Array.isArray(doc.Processes)?doc.Processes:(doc.Processes?[doc.Processes]:[]);
  return rows.filter(x=>x&&x.OwnerSid===sid&&Number.isSafeInteger(Number(x.ProcessId))&&Number(x.ProcessId)>0&&
      typeof x.ExecutablePath==='string'&&typeof x.CommandLine==='string'&&
      ['mcptoai-agent.exe','mcptoai-agent-background.exe'].includes(path.win32.basename(x.ExecutablePath).toLowerCase())&&
      /(?:^|\s)(connect|supervise)\s*$/i.test(x.CommandLine))
    .map(x=>({pid:Number(x.ProcessId),exe:x.ExecutablePath,commandLine:x.CommandLine,ownerSid:sid,startedAt:Date.parse(x.CreationDate)}));
};
const list = platform => {
  if (platform === 'darwin') {
    return parseMacPs(execFileSync('ps',['-ww','-axo','uid=,pid=,command='],{encoding:'utf8',timeout:8000}),process.getuid());
  }
  if (platform === 'win32') {
    // SID is the selection boundary; missing GetOwnerSid must fail closed.
    const script = String.raw`$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value;$p=@(Get-CimInstance Win32_Process | Where-Object { $_.Name -in @('mcptoai-agent.exe','mcptoai-agent-background.exe') -and $_.CommandLine -match '(?i)\s(connect|supervise)\s*$' } | ForEach-Object { $proc=$_;try{$owner=(Invoke-CimMethod -InputObject $proc -MethodName GetOwnerSid -ErrorAction Stop).Sid}catch{$owner=$null};if($owner -eq $sid){[pscustomobject]@{ProcessId=$proc.ProcessId;ExecutablePath=$proc.ExecutablePath;CommandLine=$proc.CommandLine;CreationDate=$proc.CreationDate;OwnerSid=$owner}} });[pscustomobject]@{CurrentSid=$sid;Processes=$p} | ConvertTo-Json -Depth 4 -Compress`;
    const out = execFileSync('powershell.exe',encodedArgs(script),{encoding:'utf8',timeout:10000,windowsHide:true}).trim();
    return parseWindowsProcesses(out);
  }
  return [];
};
const isConnect = entry => /(?:^|\s)connect\s*$/i.test(String(entry.commandLine||''));
const verifyMacStopTarget = (entry, output, uid) => {
  if(!Number.isSafeInteger(uid)||uid<0)return false;
  const live=parseMacPs(output,uid).find(e=>e.pid===entry.pid);
  return Boolean(live&&isConnect(live)&&isConnect(entry)&&canonical(live.exe)===canonical(entry.exe));
};
const running = pid => {try {process.kill(pid,0);return true} catch(e) {return e.code === 'EPERM'}};
// Terminate the same CIM object after a fresh SID/path/command verification.
// This does not use taskkill by name or trust operating-system access denial.
const stopOwnedWindowsConnect = (entry,run=execFileSync) => {
  if(!Number.isSafeInteger(entry?.pid)||entry.pid<=0||
     typeof entry.ownerSid!=='string'||!/^S-1-\d+(?:-\d+)+$/.test(entry.ownerSid)||!isConnect(entry))return false;
  if(!managed(entry.exe,entry.exe,'win32'))return false;
  const pid=entry.pid;
  const expected=Buffer.from(String(entry.exe),'utf16le').toString('base64');
  const script=String.raw`$ErrorActionPreference='Stop';$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value;$expected=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${expected}'));$proc=Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' -ErrorAction Stop;if($null -eq $proc){exit 1};$owner=(Invoke-CimMethod -InputObject $proc -MethodName GetOwnerSid -ErrorAction Stop).Sid;if($owner -ne $sid -or $owner -ne '${entry.ownerSid}' -or $proc.ExecutablePath -ine $expected -or $proc.CommandLine -notmatch '(?i)\sconnect\s*$'){exit 2};$r=Invoke-CimMethod -InputObject $proc -MethodName Terminate -ErrorAction Stop;if($r.ReturnValue -ne 0){exit 3};exit 0`;
  try{run('powershell.exe',encodedArgs(script),{encoding:'utf8',timeout:10000,windowsHide:true});return true}
  catch{return false}
};
const stop = async (entry, ops = {}) => {
  const signal = ops.signal || ((pid, sig) => process.kill(pid,sig));
  const alive = ops.alive || running;
  // PID can be reused between enumeration and SIGTERM. Re-read ownership,
  // executable and connect command immediately before terminating; fail closed.
  if(process.platform==='darwin'&&!ops.allowSyntheticProcess){
    try{
      const out=execFileSync('ps',['-ww','-p',String(entry.pid),'-o','uid=,pid=,command='],{encoding:'utf8',timeout:3000});
      if(!verifyMacStopTarget(entry,out,process.getuid()))return false;
    }catch{return false}
  }
  if(process.platform==='win32'&&!ops.allowSyntheticProcess){
    if(!stopOwnedWindowsConnect(entry,ops.windowsRun||execFileSync))return false;
  }else{
    signal(entry.pid,'SIGTERM');
  }
  for(let i=0;i<20;i++) {if(!alive(entry.pid))return true;await sleep(100)}
  return !alive(entry.pid);
};
const reconcile = async ({current,platform=process.platform,entries=list(platform),installedAt=fs.statSync(current).mtimeMs,version,inspect,terminate=stop}) => {
  const installedVersion = version && !inspect ? execFileSync(current,['--version'],{encoding:'utf8',timeout:5000,windowsHide:true}).match(/mcptoai-agent\s+(\d+\.\d+\.\d+)/)?.[1] : null;
  if(version && !inspect && !installedVersion)return {ok:false,error:'Cannot verify managed agent version'};
  const results=[];
  for(const entry of entries) {
    if(!managed(entry.exe,current,platform) || entry.pid === process.pid || (platform==='win32'&&!isConnect(entry)))continue;
    const info=inspect ? await inspect(entry) : {startedAt: platform==='darwin' ? Date.parse(execFileSync('ps',['-p',String(entry.pid),'-o','lstart='],{encoding:'utf8'}).trim()) : entry.startedAt};
    // A replaced binary retains the same pathname: start-before-install proves staleness.
    const stale=(version && installedVersion && installedVersion!==version) || entry.exe!==current || (Number.isFinite(info.startedAt) && info.startedAt < installedAt - 1000);
    if(!stale)continue;
    const ok=await terminate(entry);
    results.push({pid:entry.pid,ok});
  }
  return {ok:results.every(x=>x.ok),results,version};
};
// Persist the last successfully reconciled Desktop version, not the on-disk agent version.
// A missing marker is a legacy installation (0.2.5 did not write this marker).
const handoverOnStartup = async ({current,version,configRoot,platform=process.platform,enumerate=list,terminate=stop,serviceStop,serviceStart,serviceRestart,servicePid,restartVerifyMs=15000,build='',readFile=fs.readFileSync,writeFile=fs.writeFileSync,mkdir=fs.mkdirSync,rename=fs.renameSync,unlink=fs.unlinkSync,probeVersion,verifiedPid=null,processStartedAt=(pid)=>Date.parse(execFileSync('ps',['-p',String(pid),'-o','lstart='],{encoding:'utf8'}).trim()),installedAt=()=>fs.statSync(current).ctimeMs,log=()=>{}}) => {
  const marker=path.join(configRoot,'desktop-agent-handover.json');
  const persist=()=>{log('handover marker write attempt '+marker+' version='+version+(build?' build='+build:''));mkdir(configRoot,{recursive:true});const tmp=marker+'.'+process.pid+'.tmp';try{writeFile(tmp,JSON.stringify(markerData(version,build),null,2)+'\n',{mode:0o600});rename(tmp,marker);log('handover marker write success '+marker)}catch(e){try{unlink(tmp)}catch{};log('handover marker write FAILED '+marker+' '+e.message);console.error('Agent handover marker write failed',marker,e);throw e}};
  let previous=null,previousBuild=null;
  try {const m=JSON.parse(readFile(marker,'utf8'));previous=m.version;previousBuild=m.build||null;log('handover marker read '+marker+' version='+previous+(previousBuild?' build='+previousBuild:''))} catch(e) {log('handover marker read failed '+marker+' '+e.message);if(e.code!=='ENOENT')log('handover marker unreadable, probing running agent before any restart')}
  const targets=()=>enumerate(platform).filter(e=>e.pid!==process.pid && managed(e.exe,current,platform) && isConnect(e));
  const cleanup=async()=>{
    const entries=targets();if(entries.length<=1)return {ok:true,removed:[]};
    const keeper=platform==='darwin'?await servicePid():null;
    if(platform==='darwin'&&(!Number.isSafeInteger(keeper)||!entries.some(e=>e.pid===keeper)))return {ok:false,error:'Cannot identify launchd connect PID'};
    // Windows has no launchd: retain one known connect process, never terminate children.
    const keep=platform==='darwin'?keeper:entries[0].pid;
    const removed=[];for(const e of entries.filter(e=>e.pid!==keep)){
      log('duplicate connect cleanup pid='+e.pid+' keeper='+keep);
      const ok=await terminate(e);removed.push({pid:e.pid,ok});if(!ok)return {ok:false,error:'Could not stop duplicate connect',removed};
    }return {ok:true,removed};
  };
  // Aynı sürüm numarasıyla yeniden kurulumda (onarım kurulumu, yeniden derlenmiş paket) dosyalar
  // değişir ama sürüm değişmez; eski agent değiştirilmiş arşivden okumaya çalışıp çöker (Error -3).
  // Bu yüzden build kimliği de karşılaştırılır. build bilinmiyorsa (geliştirme) yalnızca sürüme bakılır.
  if(previous===version&&(!build||previousBuild===build)){
    const c=await cleanup();if(!c.ok)return c;
    if(platform==='darwin'){
      const pid=await servicePid();const present=targets();
      const only=present.length===1&&present[0].pid===pid;
      let currentOnDisk=!probeVersion||await probeVersion()===version;
      if(only&&currentOnDisk){
        const started=await processStartedAt(pid);
        const installed=await installedAt();
        if(!Number.isFinite(started)||started<installed-1000)currentOnDisk=false;
      }
      if(only&&currentOnDisk){log('same version, verified sole launchd PID='+pid);return {ok:true,changed:false,cleanup:c.removed,keeper:pid}}
      log('same marker but missing/stale launchd Agent; forcing verified handover');
    }else{return {ok:true,changed:false,cleanup:c.removed}}
  }
  if(previous===null)log('no marker → one-time handover');
  else if(previous===version)log('same version, different build ('+(previousBuild||'none')+' → '+build+') → build handover');
  else log('marker mismatch or unreadable → version handover');
  // The binary on disk may already be upgraded while an older connect process lives.
  // A missing marker MUST trigger one handover, regardless of disk --version.
  if(probeVersion){try{const actual=await probeVersion();if(!actual){log('version probe unavailable, no restart');return {ok:false,error:'Agent version could not be verified safely'}}log('disk agent version='+actual)}catch(e){log('version probe exception, no restart '+e.message);return {ok:false,error:'Agent version probe failed'}}}
  const stopped=[];
  if(platform==='darwin'){
    // Fixed-service gate has already verified one signed, newly-started PID,
    // version and build. Trust only that exact still-running launchd PID.
    if(Number.isSafeInteger(verifiedPid)&&verifiedPid>0){
      const pid=await servicePid(),live=targets();
      if(pid===verifiedPid&&live.length===1&&live[0].pid===pid&&
         (!probeVersion||await probeVersion()===version)){
        log('handover: verified fixed service PID='+pid+'; no second kickstart');
        persist();return {ok:true,changed:true,alreadyVerified:true,keeper:pid,stopped};
      }
    }
    const reason=previous===null?'no marker → one-time handover':'marker mismatch → version handover';
    log('handover: '+reason+'; launchctl kickstart -k requested');
    const before=targets().map(e=>e.pid);
    const restarted=await serviceRestart();
    // kickstart -k eski agent'ın kapanmasını bekler; güncelleme sonrası ilk açılışta bu uzun sürebilir.
    // Zaman aşımı başarısızlık kanıtı değildir: launchd yeniden başlatmayı tamamlamış olabilir.
    // Bu durumda karar PID doğrulamasına bırakılır ve yalnızca YENİ bir PID kabul edilir.
    const mustBeNew=Boolean(restarted?.timedOut);
    if(!restarted?.ok&&!mustBeNew){
      // Uygulama paketi değiştirildiğinde eski agent kapanmış ve launchd hizmeti henüz kayıtlı olmayabilir.
      // Bellekte eski bir agent yoksa devredilecek bir şey yoktur: sonraki başlatma yeni paketten yapılır.
      if(before.length===0&&targets().length===0){log('handover: restart unavailable; no Agent running, marker NOT written');return {ok:false,error:'Agent not running after launchd restart; handover incomplete',stopped}}
      return {ok:false,error:'Could not restart launchd agent'};
    }
    if(mustBeNew)log('handover: kickstart -k timed out; verifying a new launchd PID before deciding');
    const restartedAt=Date.now();
    // launchd can report no PID for several seconds after a successful kickstart.
    const verifyMs=mustBeNew?restartVerifyMs*2:restartVerifyMs;
    const deadline=Date.now()+verifyMs;
    let keeper=null,observed=[];
    while(Date.now()<deadline){
      keeper=await servicePid();observed=targets();
      log('handover: launchd PID poll pid='+keeper+' connect='+observed.map(e=>e.pid).join(','));
      if(Number.isSafeInteger(keeper)&&keeper>0&&observed.some(e=>e.pid===keeper)&&!(mustBeNew&&before.includes(keeper)))break;
      keeper=null;await sleep(250);
    }
    if(!keeper){
      log('handover: launchd PID missing; no unmanaged connect fallback or marker');
      return {ok:false,error:'Cannot identify launchd agent PID after '+Math.round(verifyMs/1000)+'s',stopped};
    }
    for(const entry of targets().filter(e=>e.pid!==keeper)){
      log('handover: terminating duplicate connect pid='+entry.pid+' keeper='+keeper);
      const ok=await terminate(entry);stopped.push({pid:entry.pid,ok});
      if(!ok)return {ok:false,error:'Managed agent did not exit',stopped};
    }
    const remaining=targets();
    if(remaining.length===1&&remaining[0].pid===keeper){persist();return {ok:true,changed:true,stopped,keeper}};
    return {ok:false,error:'Managed launchd agent did not settle to one process',stopped};
  }
  const service=await serviceStop();
  if(!service?.ok)return {ok:false,error:'Could not stop managed agent service'};
  for(let pass=0;pass<4;pass++){
    const entries=targets();
    if(!entries.length)break;
    for(const entry of entries){
      const ok=await terminate(entry);stopped.push({pid:entry.pid,ok});
      if(!ok)return {ok:false,error:'Managed agent did not exit',stopped};
    }
    await sleep(250);
  }
  if(targets().length)return {ok:false,error:'Managed agent remains running',stopped};
  const started=await serviceStart();
  if(!started?.ok)return {ok:false,error:'Could not start managed agent service',stopped};
  persist();
  return {ok:true,changed:true,stopped};
};
module.exports={managed,list,parseMacPs,parseWindowsProcesses,stopOwnedWindowsConnect,verifyMacStopTarget,stop,reconcile,handoverOnStartup,markerData};

const stopForInstall = async ({current,platform=process.platform,serviceStop,enumerate=list,terminate=stop}) => {
  const service = await serviceStop();
  if (!service?.ok) return {ok:false,error:'Could not stop agent service'};
  for (const entry of enumerate(platform)) {
    if (!managed(entry.exe,current,platform)) continue;
    if (!await terminate(entry)) return {ok:false,error:`Agent PID ${entry.pid} did not exit`};
  }
  await sleep(250);
  if (enumerate(platform).some(entry => managed(entry.exe,current,platform)))
    return {ok:false,error:'Agent still running; update installation cancelled'};
  return {ok:true};
};
module.exports.stopForInstall=stopForInstall;
