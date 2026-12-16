'use strict';
// Test ağ korumasının kendisi: production adları Node, Python ve Chromium tarafında engellenir ve
// kaydedilir; ürün hatayı yutsa bile test süreci başarısız olur (negatif kontrol). Ağa çıkılmaz.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const { spawnSync } = require('node:child_process');
const dns = require('node:dns');
const guard = require('./net-guard.cjs');

const PYTHON = process.env.MCPTOAI_TEST_PYTHON;

test('node: production names are refused and recorded; other names are untouched', async () => {
  const before = guard.recordedAttempts().length;
  await assert.rejects(dns.promises.lookup('api.mcptoai.com'), /test network guard/);
  assert.throws(() => net.connect({ host: 'app.mcptoai.com', port: 443 }), /test network guard/);
  assert.equal(guard.blocked('MCPTOAI.COM.'), true);
  assert.equal(guard.blocked('notmcptoai.com'), false);
  assert.equal(guard.blocked('example.invalid'), false);
  const server = net.createServer(s => s.end()).listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  await new Promise((resolve, reject) => net.connect({ host: '127.0.0.1', port: server.address().port }).on('connect', function () { this.destroy(); resolve(); }).on('error', reject));
  server.close();
  assert.equal(guard.recordedAttempts().length, before + 2);
  // Bu test sürecinin kendi kaydını temizle: bunlar bilerek yapılan denemelerdi.
  guard.resetForSelfTest();
  assert.equal(guard.recordedAttempts().length, 0);
});

test('python children load the guard: production lookups fail and are recorded', () => {
  assert.ok(PYTHON && fs.existsSync(PYTHON), 'MCPTOAI_TEST_PYTHON is required');
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ng-py-')), 'a.log');
  const r = spawnSync(PYTHON, ['-c', [
    'import socket',
    'try:\n    socket.getaddrinfo("api.mcptoai.com", 443)\n    print("RESOLVED")\nexcept socket.gaierror as e:\n    print("BLOCKED")',
    'print(socket.getaddrinfo("127.0.0.1", 80)[0][4][0])',
  ].join('\n')], { env: { ...process.env, MCPTOAI_TEST_NET_GUARD_LOG: log }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  // Windows Python CRLF, POSIX LF üretir; içerik ve engelleme iddiası değişmez.
  assert.deepEqual(r.stdout.trim().split(/\r?\n/), ['BLOCKED', '127.0.0.1']);
  assert.match(fs.readFileSync(log, 'utf8'), /getaddrinfo api\.mcptoai\.com/);
});

test('negative control: a swallowed production attempt still fails the test process', () => {
  const script = `require(${JSON.stringify(path.join(__dirname, 'net-guard.cjs'))});` +
    `require('node:dns').lookup('api.mcptoai.com',()=>{/* ürün hatayı yutar */});`;
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ng-neg-')), 'a.log');
  const r = spawnSync(process.execPath, ['-e', script], { env: { ...process.env, MCPTOAI_TEST_NET_GUARD_LOG: log }, encoding: 'utf8' });
  assert.equal(r.status, 1, 'the guard turns a swallowed attempt into a failing exit code');
  assert.match(r.stderr, /NET_GUARD: production host contacted/);
  const py = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(path.join(__dirname, 'net-guard.cjs'))});` +
    `require('node:child_process').spawnSync(${JSON.stringify(PYTHON)},['-c','import socket\\ntry:\\n socket.getaddrinfo("x.mcptoai.com",443)\\nexcept Exception:\\n pass'])`],
  { env: { ...process.env, MCPTOAI_TEST_NET_GUARD_LOG: path.join(path.dirname(log), 'b.log') }, encoding: 'utf8' });
  assert.equal(py.status, 1, 'an attempt from a Python child is also caught');
});

test('chromium launches get resolver rules for production names', () => {
  const args = guard.chromiumArgs(['--foo']);
  assert.deepEqual(args, ['--foo', guard.CHROMIUM_RULES]);
  assert.match(guard.CHROMIUM_RULES, /MAP \*\.mcptoai\.com ~NOTFOUND/);
});
