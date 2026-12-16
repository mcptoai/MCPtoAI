'use strict';
// Private Windows files are created with a protected, user-only DACL before
// writing bytes. The fixed native .NET helper receives bytes only on stdin.
// No Agent CLI, renderer access, generic config mutation, or ACL relaxation.
const path=require('node:path');
const {spawnSync}=require('./hidden-child-process');
const SCRIPT=String.raw`
$ErrorActionPreference='Stop'
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
try {
 $r=[Console]::In.ReadToEnd() | ConvertFrom-Json
 $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
 function New-PrivateAcl([bool]$directory) {
   if($directory){$acl=[Security.AccessControl.DirectorySecurity]::new()}
   else{$acl=[Security.AccessControl.FileSecurity]::new()}
   $acl.SetOwner($sid)
   $acl.SetAccessRuleProtection($true,$false)
   $rule=[Security.AccessControl.FileSystemAccessRule]::new($sid,[Security.AccessControl.FileSystemRights]::FullControl,[Security.AccessControl.AccessControlType]::Allow)
   $acl.AddAccessRule($rule)
   return $acl
 }
 function Test-PrivateAcl($acl) {
   $rules=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
   return ($acl.AreAccessRulesProtected -and $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -eq $sid.Value -and $rules.Count -eq 1 -and $rules[0].IdentityReference.Value -eq $sid.Value -and -not $rules[0].IsInherited -and $rules[0].AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow -and $rules[0].InheritanceFlags -eq [Security.AccessControl.InheritanceFlags]::None -and $rules[0].PropagationFlags -eq [Security.AccessControl.PropagationFlags]::None)
 }
 function Test-PrivatePath([string]$p,[bool]$directory) {
   $attrs=[IO.File]::GetAttributes($p)
   if(($attrs -band [IO.FileAttributes]::ReparsePoint) -ne 0){return $false}
   if($directory){
     if(($attrs -band [IO.FileAttributes]::Directory) -eq 0){return $false}
     return Test-PrivateAcl ([IO.Directory]::GetAccessControl($p))
   }
   if(($attrs -band [IO.FileAttributes]::Directory) -ne 0){return $false}
   return Test-PrivateAcl ([IO.File]::GetAccessControl($p))
 }
 switch($r.op) {
   'sid' { [Console]::Out.Write($sid.Value); break }
   'directory' {
     if(-not [IO.Directory]::Exists($r.path)){
       [void][IO.Directory]::CreateDirectory($r.path,(New-PrivateAcl $true))
     }
     if(-not (Test-PrivatePath $r.path $true)){throw 'acl'}
     [Console]::Out.Write('OK'); break
   }
   'verify-directory' {
     if(-not (Test-PrivatePath $r.path $true)){throw 'acl'}
     [Console]::Out.Write('OK'); break
   }
   'verify-private-file' {
     if(-not (Test-PrivatePath ([IO.Path]::GetDirectoryName($r.path)) $true)){throw 'parent'}
     if(-not (Test-PrivatePath $r.path $false)){throw 'acl'}
     [Console]::Out.Write('OK'); break
   }
   'verify' {
     if(-not (Test-PrivatePath $r.path $false)){throw 'acl'}
     [Console]::Out.Write('OK'); break
   }
   'create' {
     if(-not (Test-PrivatePath ([IO.Path]::GetDirectoryName($r.path)) $true)){throw 'parent'}
     $bytes=[Convert]::FromBase64String($r.bytes)
     if($bytes.Length -gt 4096){throw 'size'}
     $stream=[IO.FileStream]::new($r.path,[IO.FileMode]::CreateNew,[Security.AccessControl.FileSystemRights]::FullControl,[IO.FileShare]::None,4096,[IO.FileOptions]::WriteThrough,(New-PrivateAcl $false))
     try{
       if(-not (Test-PrivateAcl ($stream.GetAccessControl()))){throw 'acl'}
       $stream.Write($bytes,0,$bytes.Length)
       $stream.Flush($true)
     }finally{$stream.Dispose();[Array]::Clear($bytes,0,$bytes.Length)}
     if(-not (Test-PrivatePath $r.path $false)){throw 'acl'}
     [Console]::Out.Write('OK'); break
   }
   default {throw 'operation'}
 }
 exit 0
}catch{exit 1}
`;
function call(op,file,bytes){
 if(process.platform!=='win32')throw Error('BROWSER_PLATFORM_UNAVAILABLE');
 const system=process.env.SystemRoot;
 if(!system||!path.isAbsolute(system))throw Error('BROWSER_PERMISSION_ACL_UNVERIFIED');
 const executable=path.join(system,'System32','WindowsPowerShell','v1.0','powershell.exe');
 const result=spawnSync(executable,['-NoLogo','-NoProfile','-NonInteractive','-Command',SCRIPT],{
   input:JSON.stringify({op,path:file,bytes:bytes?.toString('base64')}),
   encoding:'utf8',timeout:10000,maxBuffer:1024,windowsHide:true
 });
 if(result.status!==0||result.error)throw Error('BROWSER_PERMISSION_ACL_UNVERIFIED');
 const value=String(result.stdout||'').trim();
 if(op==='sid'){if(!/^S-1-[0-9]+(?:-[0-9]+)+$/.test(value))throw Error('BROWSER_PEER_UNVERIFIED');return value}
 if(value!=='OK')throw Error('BROWSER_PERMISSION_ACL_UNVERIFIED');
 return true;
}
function root(configRoot){return path.join(configRoot,'browser-private')}
function ensureDirectory(dir){return call('directory',dir)}
function verifyDirectory(dir){return call('verify-directory',dir)}
function verifyFile(file){return call('verify',file)}
function verifyPrivateFile(file){return call('verify-private-file',file)}
function createFile(file,bytes){return call('create',file,bytes)}
function pipePath(){
 const crypto=require('node:crypto');
 const hash=crypto.createHash('sha256').update(call('sid'),'ascii').digest('hex').slice(0,32);
 return String.fromCharCode(92,92)+'.'+String.fromCharCode(92)+'pipe'+String.fromCharCode(92)+'mcptoai-browser-'+hash+'-'+crypto.randomBytes(16).toString('hex');
}
module.exports={root,ensureDirectory,verifyDirectory,verifyFile,verifyPrivateFile,createFile,pipePath};
