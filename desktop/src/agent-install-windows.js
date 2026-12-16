const fs=require('fs'),path=require('path'),os=require('os'),crypto=require('crypto');
const {execFileSync}=require('./hidden-child-process');
const {safeInstallFailure}=require('./agent-install-windows-error');
const {encodedArgs}=require('./windows-powershell');
const {legacyMigrationScript}=require('./windows-task-scripts');
const RUN_KEY='HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const RUN_VALUE='MCPtoAI Agent';
function base(){return process.env.LOCALAPPDATA||path.join(os.homedir(),'AppData','Local')}
function paths(resourcesPath){const root=path.join(base(),'MCPtoAI'),agentDir=path.join(root,'Agent'),exe=path.join(agentDir,'mcptoai-agent.exe'),logs=path.join(root,'Logs');return {root,agentDir,exe,logs,source:path.join(resourcesPath,'agent')}}
function files(dir){return fs.readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?files(path.join(dir,e.name)):e.isFile()?[path.join(dir,e.name)]:[]).sort()}
function fileHash(f){return crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')}
function hashTree(dir,installed=false){const entries=files(dir).filter(f=>!installed||path.relative(dir,f)!=='version.json').map(f=>`${path.relative(dir,f).split(path.sep).join('/')}\0${fileHash(f)}\0`).join('');return crypto.createHash('sha256').update(entries,'utf8').digest('hex')}
function metadata(resourcesPath){try{return JSON.parse(fs.readFileSync(path.join(resourcesPath,'agent-version.json'),'utf8'))}catch{return {version:'0.0.0'}}}
function psq(v){return `'${String(v).replace(/'/g,"''")}'`}
function suspendTasks(exe){
 const script=`$ErrorActionPreference='Stop';$exe=${psq(exe)};
 $quiet=Join-Path (Split-Path -Parent $exe) 'mcptoai-agent-background.exe';
 $sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value;
 $tasks=@(Get-ScheduledTask -ErrorAction Stop | Where-Object {$_.TaskName -eq ('MCPtoAI Agent-'+$sid) -or $_.TaskName -eq 'MCPtoAI Agent'});
 foreach($task in $tasks){
  $owner=$task.Principal.UserId;
  try{$owner=([System.Security.Principal.NTAccount]$owner).Translate([System.Security.Principal.SecurityIdentifier]).Value}catch{}
  if($owner -ne $sid){if($task.TaskName -ne 'MCPtoAI Agent'){throw 'SID task principal mismatch'};continue}
  foreach($action in $task.Actions){if($action.Execute -ne $exe -and $action.Execute -ne $quiet){throw 'Unexpected Agent task action'}}
  Disable-ScheduledTask -InputObject $task -ErrorAction Stop | Out-Null;
  Stop-ScheduledTask -InputObject $task -ErrorAction Stop;
 }
 exit 0`;
 execFileSync('powershell.exe',encodedArgs(script),{encoding:'utf8',stdio:'pipe',timeout:30000,windowsHide:true});
}
function stopScript(exe){
 // Stop the supervisor tree FIRST. Otherwise it can respawn connect while
 // the installer is replacing the executable and holding file handles.
 return `$ErrorActionPreference='Stop';$exe=${psq(exe)};
 $quiet=Join-Path (Split-Path -Parent $exe) 'mcptoai-agent-background.exe';
 $sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value;
 # Windows PowerShell 5.1: 'Stop' altında native stderr sonlandırıcı hataya dönüşür.
 # Kapanmakta olan bir çocuk süreç için taskkill'in hata yazması betiği bitirmemeli;
 # sonucu aşağıdaki doğrulama döngüsü belirler (süreç kalırsa fail-closed hata).
 function Invoke-AgentTreeKill([int]$id) {
   $prev=$ErrorActionPreference; $ErrorActionPreference='Continue';
   try {
     $r=@(& taskkill.exe /PID $id /T /F 2>&1);
     $e=@($r | Where-Object { $_ -is [System.Management.Automation.ErrorRecord] }).Count;
     Write-Output ('taskkill PID='+$id+' exit='+$LASTEXITCODE+' stderr_lines='+$e)
   } catch {
     Write-Output ('taskkill PID='+$id+' failed type='+$_.Exception.GetType().Name)
   } finally { $ErrorActionPreference=$prev }
 }
 function OwnedAgentProcesses {
   @(Get-CimInstance Win32_Process | Where-Object {
     $_.ExecutablePath -and ([string]::Equals($_.ExecutablePath,$exe,[StringComparison]::OrdinalIgnoreCase) -or [string]::Equals($_.ExecutablePath,$quiet,[StringComparison]::OrdinalIgnoreCase)) -and
     ((Invoke-CimMethod -InputObject $_ -MethodName GetOwnerSid -ErrorAction SilentlyContinue).Sid -eq $sid)
   })
 }
 $deadline=(Get-Date).AddSeconds(20);
 do {
   $p=(OwnedAgentProcesses);
   $supervisors=@($p | Where-Object { $_.CommandLine -match '(?i)(^|\\s)supervise(\\s|$)' });
   foreach($x in $p){Write-Output ('found PID='+$x.ProcessId+' CommandLine='+$x.CommandLine+' stop_method=' + $(if($x.CommandLine -match '(?i)(^|\\s)supervise(\\s|$)'){'taskkill /PID /T /F'}elseif($supervisors.Count -gt 0){'supervisor taskkill tree / Job Object'}else{'taskkill /PID /T /F'}))}
   foreach($x in $supervisors){
     Write-Output ('stopping PID='+$x.ProcessId+' CommandLine='+$x.CommandLine+' method=taskkill /PID /T /F');
     Invoke-AgentTreeKill $x.ProcessId
   }
   if($supervisors.Count -eq 0){foreach($x in $p){
     Write-Output ('stopping PID='+$x.ProcessId+' CommandLine='+$x.CommandLine+' method=taskkill /PID /T /F');
     Invoke-AgentTreeKill $x.ProcessId
   }}
   Start-Sleep -Milliseconds 250
 } while((Get-Date) -lt $deadline -and (OwnedAgentProcesses).Count -gt 0);
 $remaining=(OwnedAgentProcesses);
 if($remaining.Count -gt 0){throw 'Supervisor/agent processes did not exit'};
 Write-Output 'stop complete: no agent processes remain';exit 0`;
}
function stop(exe,log=()=>{}){
 const script=stopScript(exe);
 try{const output=execFileSync('powershell.exe',encodedArgs(script),{encoding:'utf8',stdio:'pipe',timeout:30000,windowsHide:true});for(const line of output.split(/\r?\n/)){if(line.trim())log('Windows agent upgrade: '+line)}}
 catch(e){log('Windows agent upgrade: stop failed '+e.message);throw e}
}
function removeLegacyTask(){
 // Migrate ONLY a legacy task owned by this interactive SID, after new task is healthy.
 const script=legacyMigrationScript();
 execFileSync('powershell.exe',encodedArgs(script),{encoding:'utf8',stdio:'pipe',timeout:30000,windowsHide:true});
}
function backgroundExe(exe){const quiet=path.join(path.dirname(exe),'mcptoai-agent-background.exe');if(!fs.existsSync(quiet))throw new Error('Background supervisor executable missing');return quiet}
function installRestartTask(exe){
 exe=backgroundExe(exe);
 // Task Scheduler owns restart-on-failure. Do not also register the Run key.
 const script=`$ErrorActionPreference='Stop';$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value;$name='MCPtoAI Agent-'+$sid;$exe=${psq(exe)};
 $user=[System.Security.Principal.WindowsIdentity]::GetCurrent().Name;
 $action=New-ScheduledTaskAction -Execute $exe -Argument 'supervise';
 $logon=New-ScheduledTaskTrigger -AtLogOn -User $user;
 # A registration-time time trigger starts repetition in the current session.
 # A daily midnight trigger can defer repetition until the next session/day.
 $periodic=New-ScheduledTaskTrigger -Once -At (Get-Date).AddSeconds(15);
 $periodic.Repetition=New-CimInstance -ClientOnly -Namespace Root/Microsoft/Windows/TaskScheduler -ClassName MSFT_TaskRepetitionPattern -Property @{Interval='PT5M';StopAtDurationEnd=$false};
 $trigger=@($logon,$periodic);
 $settings=New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries;
 $principal=New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited;
 $existing=@(Get-ScheduledTask -ErrorAction Stop | Where-Object { $_.TaskName -eq $name });
 if($existing.Count -gt 1){throw 'Duplicate SID tasks; refusing overwrite'};
 if($existing.Count -eq 1){
   $owner=$existing[0].Principal.UserId;
   try{$ownerSid=([System.Security.Principal.NTAccount]$owner).Translate([System.Security.Principal.SecurityIdentifier]).Value}catch{$ownerSid=$owner}
   if($ownerSid -ne $sid){throw 'SID task principal mismatch; refusing overwrite'}
 }
 Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null;
 $task=Get-ScheduledTask -TaskName $name;
 if($task.Settings.RestartCount -lt 1){throw 'Task restart policy missing'};
 if($task.Settings.MultipleInstances -ne 'IgnoreNew'){throw 'Multiple-instance policy missing'};
 if(-not @($task.Triggers | Where-Object {$_.Repetition.Interval -eq 'PT5M' -and -not $_.Repetition.Duration -and $_.StartBoundary}).Count){throw 'registration-time indefinite 5-minute trigger missing'};
 Start-ScheduledTask -TaskName $name -ErrorAction Stop;
 exit 0`;
 try{execFileSync('powershell.exe',encodedArgs(script),{encoding:'utf8',timeout:30000,stdio:'pipe',windowsHide:true});}
 catch(e){throw Object.assign(new Error(safeInstallFailure(e,'scheduled_task_registration').error),{stderr:e.stderr,stdout:e.stdout,status:e.status,stage:'scheduled_task_registration',code:e.code})}
 // Remove legacy Run ONLY after the restartable task has been registered.
 // Missing value is fine; failure to delete an existing value is NOT fine:
 // otherwise both Task Scheduler and Run may launch supervisors at logon.
 let exists=false;
 try{execFileSync('reg.exe',['QUERY',RUN_KEY,'/v',RUN_VALUE],{stdio:'ignore',windowsHide:true});exists=true}catch{}
 if(exists){
   execFileSync('reg.exe',['DELETE',RUN_KEY,'/v',RUN_VALUE,'/f'],{stdio:'pipe',windowsHide:true});
   try{execFileSync('reg.exe',['QUERY',RUN_KEY,'/v',RUN_VALUE],{stdio:'ignore',windowsHide:true});throw new Error('Legacy Run value still exists after removal')}catch(e){if(e.message.includes('Legacy Run value'))throw e}
 }
}
function health(exe){execFileSync(exe,['--help'],{stdio:'ignore',timeout:15000,windowsHide:true})}
function verifyInstalled(p,meta){
 if(hashTree(p.agentDir,true)!==meta.sha256)throw Object.assign(new Error('Installed Agent integrity mismatch'),{stage:'installed_integrity'});
 const out=execFileSync(p.exe,['--version'],{encoding:'utf8',timeout:15000,windowsHide:true});
 const match=String(out).match(/^mcptoai-agent\s+(\S+)/m);
 if(!match||compareVersions(match[1],meta.version)!==0)throw Object.assign(new Error('Installed Agent version mismatch'),{stage:'installed_version'});
}
function installedMeta(resourcesPath){const f=path.join(paths(resourcesPath).agentDir,'version.json');try{return JSON.parse(fs.readFileSync(f,'utf8'))}catch{return null}}
function installedVersion(resourcesPath){const m=installedMeta(resourcesPath);return (m&&m.version)||null}
function versionParts(v){
 const m=String(v||'').match(/^(\d+)\.(\d+)\.(\d+)(?:-?(a|alpha|b|beta|rc)\.?(\d+))?(?:\+[0-9A-Za-z.-]+)?$/i);
 if(!m)throw new Error('Invalid Windows Agent version');
 const rank={a:0,alpha:0,b:1,beta:1,rc:2};
 return [Number(m[1]),Number(m[2]),Number(m[3]),m[4]?rank[m[4].toLowerCase()]:3,Number(m[5]||0)];
}
function compareVersions(a,b){const aa=versionParts(a),bb=versionParts(b);for(let i=0;i<aa.length;i++){if(aa[i]!==bb[i])return aa[i]>bb[i]?1:-1}return 0}
// Never downgrade a newer installation. For a matching release, check the
// actual payload rather than trusting the cached metadata alone.
function status(resourcesPath){
 const p=paths(resourcesPath),im=installedMeta(resourcesPath),installed=(im&&im.version)||null,meta=metadata(resourcesPath),bundled=meta.version;
 const cmp=installed?compareVersions(bundled,installed):0;
 const rebuilt=!!installed&&cmp===0&&!!meta.sha256&&!!im.sha256&&im.sha256!==meta.sha256;
 let integrityMismatch=false;
 if(installed&&cmp===0&&/^[0-9a-f]{64}$/.test(meta.sha256||'')){
  try{integrityMismatch=im.sha256!==meta.sha256||hashTree(p.agentDir,true)!==meta.sha256}catch{integrityMismatch=true}
 }
 return {installed,bundled,rebuilt,integrityMismatch,updateAvailable:(!installed&&fs.existsSync(p.exe))||!!installed&&(cmp>0||rebuilt||integrityMismatch)}
}
function install(resourcesPath,log=()=>{}){
 const p=paths(resourcesPath),meta=metadata(resourcesPath),backup=p.agentDir+'.backup';
 let suspended=false, moved=false, copying=false;
 try{
  versionParts(meta.version);
  if(!/^[0-9a-f]{64}$/.test(meta.sha256||'')||hashTree(p.source)!==meta.sha256)throw Error('Bundled Windows Device Agent integrity check failed');
  if(!fs.existsSync(path.join(p.source,'mcptoai-agent.exe')))throw Error('Bundled Windows Device Agent is missing');
  if(!fs.existsSync(path.join(p.source,'mcptoai-agent-background.exe')))throw Error('Bundled Windows background agent is missing');
  if(fs.existsSync(backup))throw Error('Existing Agent recovery backup; refusing overwrite');
  suspended=true;suspendTasks(p.exe);stop(p.exe,log);
  fs.mkdirSync(p.root,{recursive:true});fs.mkdirSync(p.logs,{recursive:true});
  if(fs.existsSync(p.agentDir)){fs.renameSync(p.agentDir,backup);moved=true}
  copying=true;fs.cpSync(p.source,p.agentDir,{recursive:true});
  health(p.exe);health(backgroundExe(p.exe));verifyInstalled(p,meta);
  fs.writeFileSync(path.join(p.agentDir,'version.json'),JSON.stringify({version:meta.version,sha256:meta.sha256},null,2));
  installRestartTask(p.exe);removeLegacyTask();
  if(moved)fs.rmSync(backup,{recursive:true,force:true});
  return {ok:true,version:meta.version,sha256:meta.sha256,agent_dir:p.agentDir};
 }catch(e){
  if(suspended){
   try{
    if(copying){suspendTasks(p.exe);stop(p.exe);fs.rmSync(p.agentDir,{recursive:true,force:true})}
    if(moved)fs.renameSync(backup,p.agentDir);
    if(fs.existsSync(p.exe))installRestartTask(p.exe);
   }catch(rollback){try{log('Windows Agent recovery failed: '+(rollback.code||'unknown'))}catch{}}
  }
  const failure=safeInstallFailure(e,e.stage||'install');
  try{log('Windows Agent installation ERROR stage='+failure.stage+' exit_code='+failure.exit_code)}catch{}
  return {ok:false,...failure}
 }
}
function upgradeIfNeeded(resourcesPath,log=()=>{}){let s;try{s=status(resourcesPath)}catch(e){return {ok:false,...safeInstallFailure(e,'version_check')}};if(!s.updateAvailable)return {ok:true,updated:false,...s};const r=install(resourcesPath,log);return {...r,updated:!!r.ok,installed:r.ok?r.version:s.installed,bundled:s.bundled}}
module.exports={install,status,paths,hashTree,compareVersions,upgradeIfNeeded,stopScript};
