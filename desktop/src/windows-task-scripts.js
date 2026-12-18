'use strict';
function legacyMigrationScript(legacyName='MCPtoAI Agent'){
 const q="'"+String(legacyName).replace(/'/g,"''")+"'";
 return `$ErrorActionPreference='Stop'
 $sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
 $name=${q}
 $legacy=@(Get-ScheduledTask -ErrorAction Stop | Where-Object { $_.TaskName -eq $name })
 if($legacy.Count -gt 1){ throw 'Ambiguous legacy task name; refusing migration' }
 if($legacy.Count -eq 1){
   $principal=$legacy[0].Principal.UserId
   try{$owner=([System.Security.Principal.NTAccount]$principal).Translate([System.Security.Principal.SecurityIdentifier]).Value}catch{$owner=$principal}
   if($owner -eq $sid){
     try { Stop-ScheduledTask -TaskName $name -ErrorAction Stop }
     catch {
       $state=(Get-ScheduledTask -TaskName $name -ErrorAction Stop).State
       if($state -eq 'Running'){ throw }
     }
     Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction Stop
     if(@(Get-ScheduledTask -ErrorAction Stop | Where-Object { $_.TaskName -eq $name }).Count -ne 0){throw 'Legacy task persists'}
   }
 }
 exit 0`;
}
module.exports={legacyMigrationScript};
