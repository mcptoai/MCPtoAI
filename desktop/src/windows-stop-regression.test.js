'use strict';
// S1 bulgusu (2026-12-15): Windows PowerShell 5.1'de durdurma betiği
// `$ErrorActionPreference='Stop'` altında taskkill'in ilk hatasında çıkıyor,
// 20 sn'lik doğrulama döngüsü hiç çalışmıyordu → yükseltme WINDOWS_AGENT_INSTALL_FAILED.
// Bu test ÜRETİM stopScript() betiğini gerçek powershell.exe (5.1) ile çalıştırır.
// Sahte Agent'lar geçici klasördeki cmd.exe kopyalarıdır; gerçek Agent'lara,
// zamanlanmış görevlere ve kullanıcı ayarlarına dokunulmaz.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawn, spawnSync} = require('child_process');

if (process.platform !== 'win32') { console.log('skip windows-stop-regression: Windows only'); process.exit(0); }

const {stopScript} = require('./agent-install-windows');
const {encodedArgs} = require('./windows-powershell');

const SYS = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');

// Test düzeni: taskkill'i yalnızca bu betik içinde gölgeleyen fonksiyon.
// İlk çağrı(lar) gerçek taskkill'in stderr hatasını taklit eder (Write-Error:
// Stop altında sonlandırıcı, Continue altında değil), sonrakiler gerçek taskkill'i çağırır.
function shim(failCalls) {
  return `$global:__tkCalls=0
function taskkill.exe {
  $global:__tkCalls++
  if ($global:__tkCalls -le ${failCalls}) { Write-Error 'ERROR: synthetic taskkill failure (S1 reproduction)'; return }
  & '${path.join(SYS, 'taskkill.exe')}' @args
}
`;
}

function runPs(source, timeout = 60000) {
  return spawnSync(path.join(SYS, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), encodedArgs(source),
    {encoding: 'utf8', timeout, windowsHide: true});
}

function agentPids(dir) {
  const r = runPs(`@(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith('${dir}\\', [StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { $_.ProcessId }) -join ','`);
  return r.stdout.trim().split(',').filter(Boolean).map(Number);
}

function sleep(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

function makeTree() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcptoai-stop-'));
  const agentDir = path.join(dir, 'Agent');
  fs.mkdirSync(agentDir);
  const exe = path.join(agentDir, 'mcptoai-agent.exe');
  const bg = path.join(agentDir, 'mcptoai-agent-background.exe');
  fs.copyFileSync(path.join(SYS, 'cmd.exe'), exe);
  fs.copyFileSync(path.join(SYS, 'cmd.exe'), bg);
  // supervisor (komut satırında 'supervise' sözcüğü) → çocuk Agent (aynı exe) → ping
  const cmdline = `/d /s /c ""${bg}" /d /c ping -n 120 127.0.0.1 >nul & rem supervise & rem end"`;
  const sup = spawn(bg, [cmdline], {windowsVerbatimArguments: true, detached: true, stdio: 'ignore', windowsHide: true});
  sup.unref();
  for (let i = 0; i < 50 && agentPids(agentDir).length < 2; i++) sleep(200);
  const pids = agentPids(agentDir);
  assert.ok(pids.length >= 2, 'sahte supervisor+çocuk ağacı başlamadı: ' + pids.join(','));
  return {dir, agentDir, exe};
}

function cleanup(t) {
  for (const pid of agentPids(t.agentDir)) spawnSync(path.join(SYS, 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'], {windowsHide: true});
  sleep(500);
  try { fs.rmSync(t.dir, {recursive: true, force: true}); } catch {}
}

let failures = 0;
function test(name, fn) {
  try { fn(); console.log('ok - ' + name); }
  catch (e) { failures++; console.log('not ok - ' + name + '\n  ' + String(e && e.message || e).split('\n').join('\n  ')); }
}

test('taskkill stderr hatası durdurmayı bitirmez; doğrulama döngüsü süreçleri kapatır', () => {
  const t = makeTree();
  try {
    const r = runPs(shim(1) + stopScript(t.exe));
    const remaining = agentPids(t.agentDir);
    assert.strictEqual(r.status, 0, `betik çıkış kodu ${r.status}\nSTDOUT:\n${r.stdout}\nSTDERR:\n${String(r.stderr).slice(0, 800)}`);
    assert.match(r.stdout, /stop complete: no agent processes remain/);
    assert.match(r.stdout, /taskkill PID=\d+ .*stderr_lines=1/, 'başarısız taskkill denemesi loglanmadı');
    assert.deepStrictEqual(remaining, [], 'Agent süreçleri kaldı: ' + remaining.join(','));
  } finally { cleanup(t); }
});

test('süreçler kapanmazsa betik fail-closed hata verir', () => {
  const t = makeTree();
  try {
    const r = runPs(shim(1000) + stopScript(t.exe), 60000);
    assert.notStrictEqual(r.status, 0, 'kapanmayan süreçlere rağmen başarı döndü');
    assert.match(String(r.stderr) + r.stdout, /did not exit/);
    assert.ok(agentPids(t.agentDir).length >= 1, 'test düzeni: süreçler beklenmedik biçimde kapandı');
  } finally { cleanup(t); }
});

if (failures) { console.log(`FAILED (${failures})`); process.exit(1); }
console.log('windows-stop-regression: OK');
