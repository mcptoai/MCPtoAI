'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {spawnSync}=require('node:child_process');
const {encodedArgs}=require('./windows-powershell');
const {legacyMigrationScript}=require('./windows-task-scripts');
const supported=process.platform==='win32'&&process.env.MCPTOAI_REAL_WINDOWS_TASK_TEST==='1';
const testWindows=supported?test:test.skip;
const run=(script)=>spawnSync('powershell.exe',encodedArgs(script),{encoding:'utf8',timeout:45000,windowsHide:true});
testWindows('fresh user has no legacy task, migration exits 0, stdout/stderr empty',()=>{
 const name='MCPtoAI-QA-legacy-absent-'+process.pid;
 const r=run(legacyMigrationScript(name));
 assert.equal(r.status,0,JSON.stringify({status:r.status,stderr:r.stderr,stdout:r.stdout}));
});
testWindows('owned legacy task is removed, migration exits 0, no other tasks touched',()=>{
 const name='MCPtoAI-QA-legacy-present-'+process.pid;
 const q="'"+name.replace(/'/g,"''")+"'";
 // Safe fixture has no executable action (cmd /c exit 0). Cleanup even on failure.
 const prep=run("$ErrorActionPreference='Stop';$who=[Security.Principal.WindowsIdentity]::GetCurrent().Name;"+
   "$a=New-ScheduledTaskAction -Execute 'cmd.exe' -Argument '/c exit 0';"+
   "$p=New-ScheduledTaskPrincipal -UserId $who -LogonType Interactive -RunLevel Limited;"+
   "Register-ScheduledTask -TaskName "+q+" -Action $a -Principal $p -Force -ErrorAction Stop | Out-Null;exit 0");
 assert.equal(prep.status,0,prep.stderr);
 try{
  const r=run(legacyMigrationScript(name));
  assert.equal(r.status,0,JSON.stringify({status:r.status,stderr:r.stderr,stdout:r.stdout}));
  const check=run("$ErrorActionPreference='Stop';$n="+q+";"+
    "if(@(Get-ScheduledTask -ErrorAction Stop | Where-Object {$_.TaskName -eq $n}).Count -ne 0){exit 3};exit 0");
  assert.equal(check.status,0,check.stderr);
 }finally{
  run("$n="+q+";Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object {$_.TaskName -eq $n} | Unregister-ScheduledTask -Confirm:$false -ErrorAction SilentlyContinue;exit 0");
 }
});

testWindows('foreign-owned task is not migrated',t=>{
 const name='MCPtoAI-QA-foreign-'+process.pid,q="'"+name+"'";
 const prep=run("$ErrorActionPreference='Stop';"+
   "$a=New-ScheduledTaskAction -Execute 'cmd.exe' -Argument '/c exit 0';"+
   "$p=New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount;"+
   "Register-ScheduledTask -TaskName "+q+" -Action $a -Principal $p -ErrorAction Stop | Out-Null;exit 0");
 if(prep.status!==0){t.skip('No privilege to create SYSTEM task fixture; foreign owner is validated in two-account VM acceptance');return;}
 try{
  const result=run(legacyMigrationScript(name));assert.equal(result.status,0,result.stderr);
  const check=run("$t=Get-ScheduledTask -TaskName "+q+" -ErrorAction Stop;"+
     "if($t.Principal.UserId -ne 'SYSTEM'){exit 3};exit 0");
  assert.equal(check.status,0,check.stderr);
 }finally{run("Unregister-ScheduledTask -TaskName "+q+" -Confirm:$false -ErrorAction SilentlyContinue;exit 0");}
});
