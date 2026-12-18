'use strict';
const {spawnSync}=require('node:child_process');
const assert=require('node:assert/strict');
const fs=require('node:fs');
// Fail closed on absent, skipped, cancelled or incomplete test results.
// Aşama 1: Chromium DOM ve egress güvenlik testleri (53). Aşama 2: S1-B gizlilik gerçek zinciri
// (Chromium → Python Agent → Desktop main/renderer üretim satırları; 21 test, F01–F11 dahil) + test ağ korumasının
// kendi 4 testi (production host'larına bağlantı engellenir ve testi başarısız sayar).
// Gizlilik testleri gerçek Chromium ve Python süreçleri açtığı için sırayla çalışır.
// The full egress suite requires /proc and Linux Seccomp evidence.
// Do not pretend that this proves macOS or Windows native sandboxing.
if(process.platform==='win32'){
 const r=spawnSync(process.execPath,['../../src/windows-stop-regression.test.js'],{cwd:__dirname,encoding:'utf8',timeout:180000});
 const out=r.stdout||'';
 process.stdout.write(out);
 if(r.stderr)process.stderr.write(r.stderr);
 assert.equal(r.status,0,'Windows stop regression failed');
 assert.equal((out.match(/^ok - /gm)||[]).length,2,'Required Windows stop tests missing');
 assert.match(out,/^windows-stop-regression: OK$/m);
 console.log(JSON.stringify({phase:'windows-stop-regression',tests:2,pass:2,fail:0,skipped:0}));
 process.exit(0);
}
assert.equal(process.platform,'linux','Required kernel-evidence suite must run on Linux');
const PHASES=[
 {name:'dom-security',expected:53,args:['snapshot.test.cjs','egress.test.cjs','operations.test.cjs','reads.test.cjs','navigate.test.cjs','tabs.test.cjs','takeover.test.cjs','handback.test.cjs','semantic.test.cjs']},
 {name:'privacy-chain',expected:26,args:['--test-concurrency=1','net-guard.test.cjs','adapter-chain-5fd2.test.cjs','privacy-canary-5ff.test.cjs','privacy-harness-scan.test.cjs',
  'privacy-lifecycle-5fg.test.cjs','privacy-relay-5fg.test.cjs','privacy-errors-model-5fg.test.cjs']},
];
// Gizlilik zinciri gerçek Python Agent'ı ister: sessiz python3 geri dönüşü yok.
const python=process.env.MCPTOAI_TEST_PYTHON;
assert.ok(python&&fs.existsSync(python),'MCPTOAI_TEST_PYTHON must point to the Agent test interpreter');
const probe=spawnSync(python,['-c','import mcptoai_agent, mcptoai_core'],{encoding:'utf8'});
assert.equal(probe.status,0,'Agent packages are not importable: '+(probe.stderr||'').slice(-400));
const totals={tests:0,pass:0,fail:0,skipped:0,cancelled:0,todo:0};
for(const phase of PHASES){
 const r=spawnSync(process.execPath,['--test','--test-reporter=tap',...phase.args],{cwd:__dirname,encoding:'utf8',timeout:900000,maxBuffer:8*1024*1024});
 const out=r.stdout||'';
 process.stdout.write(out);
 if(r.stderr)process.stderr.write(r.stderr);
 const count=name=>{const m=out.match(new RegExp('^# '+name+' (\\d+)\\s*$','m'));assert.ok(m,phase.name+': missing TAP count: '+name);return Number(m[1])};
 const c={tests:count('tests'),pass:count('pass'),fail:count('fail'),skipped:count('skipped'),cancelled:count('cancelled'),todo:count('todo')};
 console.log(JSON.stringify({phase:phase.name,...c}));
 assert.equal(r.status,0,phase.name+': test process failed '+(r.error?.code||r.signal||''));
 assert.equal(c.tests,phase.expected,phase.name+': required tests missing');
 assert.equal(c.pass,c.tests);assert.equal(c.fail+c.skipped+c.cancelled+c.todo,0);
 for(const k of Object.keys(totals))totals[k]+=c[k];
}
console.log(JSON.stringify(totals));
assert.equal(totals.tests,79,'Required browser tests missing');
assert.equal(totals.pass,79);
