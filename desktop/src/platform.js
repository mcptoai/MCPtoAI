const {execFile}=require('./hidden-child-process');
const os=require('os');
const path=require('path');
const fs=require('fs');
const {encodedArgs}=require('./windows-powershell');
// timedOut: komut zaman sınırını aştı (sonucu bilinmiyor; işlem arka planda tamamlanmış olabilir).
const run=(cmd,args=[],opts={})=>new Promise(resolve=>execFile(cmd,args,{timeout:opts.timeout||10000,windowsHide:true},(error,stdout,stderr)=>resolve({ok:!error,timedOut:Boolean(error&&error.killed),stdout:String(stdout||'').trim(),stderr:String(stderr||'').trim()})));
const LABEL='com.bkty.mcptoai.device-agent';
const MAC_DOMAIN=()=>`gui/${process.getuid()}`;
const MAC_SERVICE=()=>`${MAC_DOMAIN()}/${LABEL}`;
const MAC_PLIST=()=>path.join(os.homedir(),'Library','LaunchAgents',`${LABEL}.plist`);
const WIN_EXE=()=>path.join(process.env.LOCALAPPDATA||path.join(os.homedir(),'AppData','Local'),'MCPtoAI','Agent','mcptoai-agent.exe');
const parseLaunchdPid = output => {const m=String(output).match(/^\s*pid\s*=\s*(\d+)\s*$/m);return m?Number(m[1]):null};
const STOP_INTENT=()=>path.join(os.homedir(),'.config','mcptoai','agent-stop-intent.json');
async function macIntentionalStop(){
 const pid=await adapter().servicePid();
 if(!Number.isSafeInteger(pid)||pid<=0)return {ok:true,stdout:'Agent already stopped'};
 const marker=STOP_INTENT();fs.mkdirSync(path.dirname(marker),{recursive:true});
 const tmp=marker+'.'+process.pid+'.tmp';
 try{
   fs.writeFileSync(tmp,JSON.stringify({pid,created_at:Date.now()/1000})+'\n',{mode:0o600});
   fs.renameSync(tmp,marker);
   const stopped=await run('launchctl',['kill','SIGTERM',MAC_SERVICE()]);
   if(!stopped.ok){try{fs.unlinkSync(marker)}catch{};return stopped}
   // The exit is intentional only for this PID; never mark a second process.
   const deadline=Date.now()+12000;
   while(Date.now()<deadline){
     const current=await adapter().servicePid();
     if(current!==pid)return {ok:true,stdout:'Agent intentionally stopped pid='+pid};
     await new Promise(resolve=>setTimeout(resolve,200));
   }
   return {ok:false,stderr:'Agent SIGTERM requested but original PID did not exit in 12 seconds'};

 }catch(e){try{fs.unlinkSync(tmp)}catch{};return {ok:false,stderr:e.message}}
}
const REMOVED_MARKER=()=>process.platform==='win32'?path.join(process.env.APPDATA||path.join(os.homedir(),'AppData','Roaming'),'MCPtoAI','device-removed.json'):path.join(os.homedir(),'.config','mcptoai','device-removed.json');
const removedStatus=()=>fs.existsSync(REMOVED_MARKER())?{running:false,installed:true,removed:true,detail:'This device was removed. Sign in again to pair it.'}:null;
const psq=v=>`'${String(v).replace(/'/g,"''")}'`;
const winPs=script=>run('powershell.exe',encodedArgs(script));
const WIN_BACKGROUND_EXE=()=>path.join(path.dirname(WIN_EXE()),'mcptoai-agent-background.exe');
const winAgentProcesses=()=>`$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value;$exe=${psq(WIN_EXE())};$background=${psq(WIN_BACKGROUND_EXE())};$p=@(Get-CimInstance Win32_Process | Where-Object { ($_.ExecutablePath -eq $exe -or $_.ExecutablePath -eq $background) -and ((Invoke-CimMethod -InputObject $_ -MethodName GetOwnerSid -ErrorAction SilentlyContinue).Sid -eq $sid) -and $_.CommandLine -match '(?i)(^|\\s)(connect|supervise)(\\s|$)' })`;
async function winStatus(){const removed=removedStatus();if(removed)return removed;const exe=WIN_EXE(),background=WIN_BACKGROUND_EXE();if(!fs.existsSync(exe)&&!fs.existsSync(background))return {running:false,installed:false,detail:'Device Agent is not installed'};if(!fs.existsSync(exe)||!fs.existsSync(background))return {running:false,installed:true,detail:'Device Agent installation incomplete; use Install / Repair'};const r=await winPs(`${winAgentProcesses()};if($p.Count -gt 0){'RUNNING'}else{'STOPPED'};exit 0`);const running=r.ok&&r.stdout.trim()==='RUNNING';return {running,installed:true,detail:running?'Agent is running':'Agent is installed but stopped'}}
async function winStart(){
 if(!fs.existsSync(WIN_EXE())||!fs.existsSync(WIN_BACKGROUND_EXE()))return {ok:false,stderr:'Both Device Agent executables are required. Use Install / Repair.'};
 return winPs(`$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value;$name='MCPtoAI Agent-'+$sid;$task=@(Get-ScheduledTask -ErrorAction Stop | Where-Object {$_.TaskName -eq $name});if($task.Count -eq 0){throw 'Scheduled Task missing. Use Install / Repair.'};
 $owner=$task[0].Principal.UserId;
 try{$ownerSid=([System.Security.Principal.NTAccount]$owner).Translate([System.Security.Principal.SecurityIdentifier]).Value}catch{$ownerSid=$owner}
 if($ownerSid -ne $sid){throw 'Task principal mismatch'};Enable-ScheduledTask -TaskName $name | Out-Null;Start-ScheduledTask -TaskName $name;'Agent start requested';exit 0`);
}
async function winStop(){
 if(!fs.existsSync(WIN_EXE())&&!fs.existsSync(WIN_BACKGROUND_EXE()))return {ok:true,stdout:'Agent is not installed',stderr:''};
 return winPs(`$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value;$name='MCPtoAI Agent-'+$sid;$task=@(Get-ScheduledTask -ErrorAction Stop | Where-Object {$_.TaskName -eq $name});if($task.Count -gt 0){$owner=$task[0].Principal.UserId;try{$ownerSid=([System.Security.Principal.NTAccount]$owner).Translate([System.Security.Principal.SecurityIdentifier]).Value}catch{$ownerSid=$owner};if($ownerSid -ne $sid){throw 'Task principal mismatch'};Disable-ScheduledTask -TaskName $name | Out-Null;Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue};${winAgentProcesses()};$supervisors=@($p | Where-Object { $_.CommandLine -match '(?i)(^|\\s)supervise(\\s|$)' });$targets=if($supervisors.Count -gt 0){$supervisors}else{$p};foreach($x in $targets){& taskkill.exe /PID $x.ProcessId /T /F 2>$null | Out-Null};'Agent stopped';exit 0`);
}

function adapter(){
 if(process.platform==='darwin') return {
  platform:'macOS',
  async status(){const removed=removedStatus();if(removed)return removed;const r=await run('launchctl',['print',MAC_SERVICE()]);return {running:r.ok,installed:r.ok,detail:r.ok?'Agent is running':'Agent is stopped'}},
  async start(){const r=await run('launchctl',['print',MAC_SERVICE()]);if(!r.ok)return {ok:false,stderr:'Device Agent background service is not registered. Use Install / Repair first.'};return run('launchctl',['kickstart',MAC_SERVICE()])},
  async servicePid(){const r=await run('launchctl',['print',MAC_SERVICE()]);if(!r.ok)return null;return parseLaunchdPid(r.stdout)},
  async restart(){const r=await run('launchctl',['print',MAC_SERVICE()]);if(!r.ok)return {ok:false,stderr:'Device Agent background service is not registered. Use Install / Repair first.'};return run('launchctl',['kickstart','-k',MAC_SERVICE()],{timeout:45000})},
  async stop(){return macIntentionalStop()},
  logPath:path.join(os.homedir(),'Library/Logs/MCPtoAI/agent.log')
 };
 if(process.platform==='win32') return {
  platform:'Windows',
  status:winStatus,
  start:winStart,
  async restart(){await winStop();return winStart()},
  stop:winStop,
  logPath:path.join(process.env.LOCALAPPDATA||path.join(os.homedir(),'AppData','Local'),'MCPtoAI','Logs','agent.log')
 };
 return {platform:'Linux',async status(){return {running:false,detail:'Linux service adapter pending'}},async start(){return {ok:false}},async restart(){return {ok:false}},async stop(){return {ok:false}},logPath:''};
}
module.exports={adapter,parseLaunchdPid};
