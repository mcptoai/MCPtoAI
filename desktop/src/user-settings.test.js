'use strict';
// Ortak ayar yazıcısı (Desktop/Node): bozuk dosya koruması, alan birleştirme, süreçler arası kilit,
// bayat kilit kuralları ve bozuk dosya kurtarma. Protokol shared-core user_settings.py ile aynıdır.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const us = require('./user-settings');

function tmpFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcptoai-settings-'));
  return { dir, file: path.join(dir, 'settings.json'), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const live = () => us.processIdentity(process.pid);

test('corrupt settings are never overwritten by any write', () => {
  for (const raw of [Buffer.from('{broken'), Buffer.from('[]'), Buffer.from([0xff, 0xfe]), Buffer.from('{"a": NaN}'), Buffer.from('null')]) {
    const t = tmpFile();
    try {
      fs.writeFileSync(t.file, raw);
      assert.throws(() => us.updateSettings(t.file, () => ({ model: 'new' })), /settings_corrupt/);
      assert.ok(fs.readFileSync(t.file).equals(raw), 'byte-for-byte preserved');
      assert.equal(us.readSettingsState(t.file).corrupt, true);
      assert.ok(!fs.existsSync(t.file + '.lock'), 'lock released after the refusal');
    } finally { t.cleanup(); }
  }
});

test('an unreadable or dangling settings path is corrupt, a missing file is new', () => {
  const t = tmpFile();
  try {
    fs.symlinkSync(path.join(t.dir, 'missing-target.json'), t.file);
    assert.throws(() => us.updateSettings(t.file, () => ({ a: 1 })), /settings_corrupt/);
    fs.unlinkSync(t.file);
    fs.mkdirSync(t.file);
    assert.throws(() => us.updateSettings(t.file, () => ({ a: 1 })), /settings_corrupt/);
    fs.rmdirSync(t.file);
    assert.deepEqual(us.updateSettings(t.file, () => ({ a: 1 })), { a: 1 });
  } finally { t.cleanup(); }
});

test('only the returned fields are merged; other writers keys survive', () => {
  const t = tmpFile();
  try {
    fs.writeFileSync(t.file, JSON.stringify({ history_provider: 'local', model: 'old', custom: { x: 1 } }));
    let seen;
    us.updateSettings(t.file, current => { seen = current; return { model: 'new' }; });
    assert.equal(seen.model, 'old', 'mutate receives the current file, not a cached copy');
    assert.deepEqual(JSON.parse(fs.readFileSync(t.file, 'utf8')), { history_provider: 'local', model: 'new', custom: { x: 1 } });
    assert.deepEqual(us.updateSettings(t.file, () => null), { history_provider: 'local', model: 'new', custom: { x: 1 } }, 'null writes nothing');
    assert.throws(() => us.updateSettings(t.file, () => [1]), /changes must be an object/);
  } finally { t.cleanup(); }
});

test('two separate processes writing concurrently lose no keys', async () => {
  const t = tmpFile();
  try {
    fs.writeFileSync(t.file, '{"original":true}');
    const script = `const us=require(${JSON.stringify(path.join(__dirname, 'user-settings.js'))});` +
      `const [file,prefix]=process.argv.slice(1);for(let i=0;i<15;i++)us.updateSettings(file,()=>({[prefix+i]:i}));`;
    const run = prefix => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', script, t.file, prefix], { stdio: ['ignore', 'ignore', 'pipe'] });
      let err = ''; child.stderr.on('data', d => { err += d; });
      child.on('close', code => code === 0 ? resolve() : reject(new Error(err)));
    });
    await Promise.all([run('a'), run('b'), run('c')]);
    const data = JSON.parse(fs.readFileSync(t.file, 'utf8'));
    assert.equal(data.original, true);
    for (const p of ['a', 'b', 'c']) for (let i = 0; i < 15; i++) assert.equal(data[p + i], i, p + i);
    assert.ok(!fs.existsSync(t.file + '.lock'));
  } finally { t.cleanup(); }
});

test('lock of a dead owner is recovered', () => {
  const t = tmpFile();
  try {
    const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
    fs.writeFileSync(t.file + '.lock', JSON.stringify({ pid: Number(child.stdout), utc: '2000-01-01T00:00:00Z', token: 'dead' }));
    assert.deepEqual(us.updateSettings(t.file, () => ({ ok: true })), { ok: true });
    assert.ok(!fs.existsSync(t.file + '.lock'));
  } finally { t.cleanup(); }
});

test('lock of a live owner with the same start is never stolen', () => {
  const t = tmpFile();
  try {
    const record = JSON.stringify({ pid: process.pid, utc: '2000-01-01T00:00:00Z', token: 'live', start: live().start });
    fs.writeFileSync(t.file + '.lock', record);
    assert.throws(() => us.updateSettings(t.file, () => ({ a: 1 }), { timeoutMs: 150 }), /settings_lock_timeout/);
    assert.equal(fs.readFileSync(t.file + '.lock', 'utf8'), record, 'live lock untouched');
  } finally { t.cleanup(); }
});

test('a reused PID (live, different start) is treated as stale', () => {
  const t = tmpFile();
  try {
    fs.writeFileSync(t.file + '.lock', JSON.stringify({ pid: process.pid, utc: '2000-01-01T00:00:00Z', token: 'reused', start: 'another-start' }));
    assert.deepEqual(us.updateSettings(t.file, () => ({ a: 1 }), { timeoutMs: 2000 }), { a: 1 });
  } finally { t.cleanup(); }
});

test('an owner whose identity cannot be determined is never stolen', () => {
  const t = tmpFile();
  try {
    // Sahip yaşayan bir başka süreç (üst süreç); kimliği belirlenemiyor gibi davranılır.
    const record = JSON.stringify({ pid: process.ppid, utc: '2000-01-01T00:00:00Z', token: 'unknown', start: 'x' });
    fs.writeFileSync(t.file + '.lock', record);
    const identity = pid => (pid === process.pid ? live() : { state: 'unknown', start: null });
    assert.throws(() => us.updateSettings(t.file, () => ({ a: 1 }), { timeoutMs: 150, identity }), /settings_lock_timeout/);
    assert.equal(fs.readFileSync(t.file + '.lock', 'utf8'), record, 'undetermined owner keeps its lock');
  } finally { t.cleanup(); }
});

test('corrupt settings can be reset only on request: the broken file is kept as a backup', () => {
  const t = tmpFile();
  try {
    fs.writeFileSync(t.file, '{"model":"ok"}');
    assert.deepEqual(us.resetCorruptSettings(t.file), { ok: false, error: 'settings_not_corrupt' });
    assert.equal(fs.readFileSync(t.file, 'utf8'), '{"model":"ok"}');
    const raw = Buffer.from('{broken');
    fs.writeFileSync(t.file, raw);
    const r = us.resetCorruptSettings(t.file, { now: new Date('2026-12-13T10:00:00Z') });
    assert.equal(r.ok, true);
    assert.ok(fs.readFileSync(r.backup).equals(raw), 'broken bytes kept, never deleted');
    assert.match(path.basename(r.backup), /^settings\.json\.corrupt-2026-12-13T10-00-00-000Z$/);
    assert.deepEqual(JSON.parse(fs.readFileSync(t.file, 'utf8')), {});
    assert.equal(us.readSettingsState(t.file).corrupt, false);
  } finally { t.cleanup(); }
});

test('main.js has no direct settings.json writer left', () => {
  const src = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
  assert.doesNotMatch(src, /writeSettings/);
  assert.doesNotMatch(src, /writeFileSync\([^)]*settings/);
  assert.match(src, /require\('\.\/user-settings'\)/);
});

test('a waiting writer checks a live owner at most about once per second', () => {
  const t = tmpFile();
  try {
    const owner = process.ppid;
    const real = us.processIdentity;
    assert.equal(real(owner).state, 'live');
    fs.writeFileSync(t.file + '.lock', JSON.stringify({ pid: owner, utc: '2000-01-01T00:00:00Z', token: 'liveparent', start: real(owner).start }));
    let ownerChecks = 0;
    const identity = pid => { if (pid === owner) ownerChecks++; return real(pid); };
    assert.throws(() => us.updateSettings(t.file, () => ({ a: 1 }), { timeoutMs: 1300, identity }), /settings_lock_timeout/);
    assert.ok(ownerChecks >= 1 && ownerChecks <= 3, String(ownerChecks));
  } finally { t.cleanup(); }
});

test('released lock bypasses stale throttle while an unchanged live-owner record does not', () => {
  const released = Buffer.from(JSON.stringify({ pid: process.pid, token: 'released-fast', released: true }));
  const live = Buffer.from(JSON.stringify({ pid: process.pid, token: 'live', start: 'same' }));
  assert.equal(us._internal.shouldRecoverLock(released, released, 100, 100), true);
  assert.equal(us._internal.shouldRecoverLock(live, live, 100, 100), false);
  assert.equal(us._internal.shouldRecoverLock(live, live, 1100, 100), true);
});

test('a lock marked released by its (live) owner is taken over; the marker never hides another lock', () => {
  const t = tmpFile();
  try {
    fs.writeFileSync(t.file + '.lock', JSON.stringify({ pid: process.pid, token: 'released1', released: true }));
    assert.deepEqual(us.updateSettings(t.file, () => ({ a: 1 }), { timeoutMs: 3000 }), { a: 1 });
    assert.ok(!fs.existsSync(t.file + '.lock'));
    const other = Buffer.from(JSON.stringify({ pid: process.pid, utc: 'x', token: 'other', start: 's' }));
    fs.writeFileSync(t.file + '.lock', other);
    assert.equal(us._internal.markReleased(t.file + '.lock', Buffer.from(JSON.stringify({ pid: process.pid, token: 'mine' }))), true);
    assert.ok(fs.readFileSync(t.file + '.lock').equals(other), 'only our own record is ever marked');
    fs.unlinkSync(t.file + '.lock');
  } finally { t.cleanup(); }
});
