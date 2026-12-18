'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {encodedArgs}=require('./windows-powershell');
const {legacyMigrationScript}=require('./windows-task-scripts');
const {safeInstallFailure}=require('./agent-install-windows-error');
const fs=require('node:fs'),path=require('node:path');
test('encoded Powershell 5.1 input is UTF16LE, preserves multiline and explicit success',()=>{
 const script=legacyMigrationScript();
 const args=encodedArgs(script);
 assert.equal(args[2],'-EncodedCommand');
 assert.equal(Buffer.from(args[3],'base64').toString('utf16le'),script);
 assert.match(script,/exit 0\s*$/);
 assert.doesNotMatch(script,/Get-ScheduledTask -TaskName .*SilentlyContinue/);
});
test('fixture legacy name uses the same production script with correct escaping',()=>{
 const script=legacyMigrationScript("QA task O'Hara");
 assert.match(script,/QA task O''Hara/);
});
test('failed PowerShell with empty stderr still surfaces stage and true exit status',()=>{
 const r=safeInstallFailure({status:1,stderr:Buffer.alloc(0),stdout:Buffer.alloc(0)},'legacy_task_migration');
 assert.equal(r.exit_code,'1');assert.match(r.error,/legacy_task_migration/);
 assert.match(r.error,/nonzero exit code without output/);
});
test('installer and platform use encoded commands and explicit success paths',()=>{
 const i=fs.readFileSync(path.join(__dirname,'agent-install-windows.js'),'utf8');
 const p=fs.readFileSync(path.join(__dirname,'platform.js'),'utf8');
 assert.match(i,/encodedArgs\(script\)/);assert.match(p,/encodedArgs\(script\)/);
 assert.match(i,/Start-ScheduledTask -TaskName \$name -ErrorAction Stop;\s*exit 0/);
 assert.match(i,/removeLegacyTask/);
 assert.doesNotMatch(i,/Get-ScheduledTask -TaskName .*ErrorAction SilentlyContinue/);
});
