"use strict"; const {test}=require("node:test");const assert=require("node:assert/strict");
const {safeInstallFailure}=require("./agent-install-windows-error");
test("PowerShell task registration stderr preserved for user and redacted",()=>{
 const msg="Register-ScheduledTask : Access is denied. HRESULT: 0x80070005\\nhttps://host.example?code=SECRET\\ntoken=SECRET";
 const out=safeInstallFailure({stderr:Buffer.from(msg),code:1},"scheduled_task_registration");
 assert.equal(out.stage,"scheduled_task_registration");
 assert.match(out.error,/Access is denied/);
 assert.match(out.error,/0x80070005/);
 assert.doesNotMatch(out.error,/SECRET/);
 assert.doesNotMatch(out.error,/host.example/);
});

test('empty stderr/stdout nonzero PowerShell shows stage, code and no pretend success',()=>{
 const failure=safeInstallFailure({status:1,stderr:'',stdout:''},'legacy_task_migration');
 assert.equal(failure.exit_code,'1');assert.equal(failure.stdout,'');assert.equal(failure.stderr,'');
 assert.match(failure.error,/nonzero exit code/);
});
