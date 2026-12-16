'use strict';
// Kullanıcı ayarları (settings.json) için süreçler arası atomik güncelleme.
// Protokol, shared-core/mcptoai_core/user_settings.py ile birebir aynıdır; Python Agent ile
// Desktop aynı dosyaya aynı kilitle yazar:
//  - Kilit: settings.json.lock, O_CREAT|O_EXCL ile oluşturulur; içine UTF-8 JSON
//    {pid,utc,token,start} yazılır, fsync edilir.
//  - start (süreç başlangıç kimliği): Linux /proc/<pid>/stat alan 22; macOS C locale + UTC
//    `ps -o lstart=` (boşluklar birleştirilir); Windows FILETIME 100 ns (ondalık metin).
//  - Kilit dolu ise 50 ms aralıklarla beklenir; aynı kilit kaydının sahibi en fazla saniyede bir
//    kontrol edilir (yeni kayıt hemen). Kendi başlangıç kimliği süreç başına bir kez hesaplanır. Ölü PID'nin ya da PID'i yaşayan ama başlangıç
//    kimliği farklı (PID yeniden kullanılmış) sahibin kilidi, .reap-<token> O_EXCL dosyası
//    altında ve kayıt değişmediyse silinir. Yaşayan ya da belirlenemeyen sahibin kilidi süreye
//    dayanarak asla silinmez; zaman aşımında settings_lock_timeout hatası verilir.
//  - Kilit altında güncel dosya okunur (eski bellek kopyasına güvenilmez). Dosya geçerli bir
//    JSON nesnesi değilse ya da okunamıyorsa settings_corrupt hatası verilir ve dosyaya
//    dokunulmaz. Geçerliyse yalnızca verilen alanlar birleştirilir; geçici dosya fsync edilip
//    rename ile yerine konur (Windows'ta kısa paylaşım ihlallerine sınırlı yeniden deneme).
//  - Kilit yalnızca kendi token'ına aitse kaldırılır. Silinemezse aynı token'la
//    {pid,token,released:true} olarak yeniden yazılır (bekleyenler devralır); o da olmazsa
//    settings_lock_release_failed.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const childProcess = require('child_process');

const WINDOWS = process.platform === 'win32';
const POLL_MS = 50;
// Ana süreç (IPC) senkron bekler; arayüzün donmaması için Desktop beklemesi daha kısa tutulur.
const DEFAULT_LOCK_TIMEOUT_MS = 10000;
const UNLINK_RETRY_MS = 2000;
const RENAME_RETRIES = 5;
// Bekleyen yazıcı, kayıt değişmedikçe kilit sahibini en fazla bu aralıkla kontrol eder (macOS'ta `ps`,
// Windows'ta PowerShell başlatılır; her 50 ms'de bir çalıştırmak kilit el değiştirmesini yavaşlatır).
const STALE_CHECK_MS = 1000;

class SettingsCorrupt extends Error {
  constructor() { super('settings_corrupt'); this.code = 'settings_corrupt'; }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isSharingError(error) {
  return WINDOWS && error && ['EPERM', 'EBUSY', 'EACCES'].includes(error.code);
}

// Sonuç: {state:'live'|'dead'|'unknown', start}. Belirsizlik asla bayat sayılmaz.
function processIdentity(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return { state: 'unknown', start: null };
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code === 'ESRCH') return { state: 'dead', start: null };
    return { state: 'unknown', start: null };
  }
  try {
    if (process.platform === 'linux') {
      const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = raw.slice(raw.lastIndexOf(')') + 1).trim().split(/\s+/);
      if (fields[19]) return { state: 'live', start: fields[19] };
    } else if (process.platform === 'darwin') {
      const r = childProcess.spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)],
        { encoding: 'utf8', timeout: 2000, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } });
      const text = String(r.stdout || '').trim();
      if (r.status === 0 && text) return { state: 'live', start: text.split(/\s+/).join(' ') };
    } else if (WINDOWS) {
      // GetProcessTimes oluşturma zamanı (UTC FILETIME, 100 ns) = StartTime.ToFileTimeUtc().
      const r = childProcess.spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToFileTimeUtc()`],
      { encoding: 'utf8', timeout: 5000, windowsHide: true });
      const text = String(r.stdout || '').trim();
      if (r.status === 0 && /^\d+$/.test(text)) return { state: 'live', start: text };
    }
  } catch { /* belirsiz kalır */ }
  return { state: 'unknown', start: null };
}

let ownStart = null;
function ownIdentity(identity) {
  if (ownStart) return ownStart;
  const own = identity(process.pid);
  if (own.state !== 'live' || !own.start) throw new Error('settings_lock_identity_unknown');
  ownStart = own.start;
  return ownStart;
}

function ownerStale(record, identity) {
  // Sahibi tarafından "bırakıldı" olarak işaretlenmiş (silinememiş) kilit devralınır.
  if (record.released === true) return true;
  const { state, start } = identity(record.pid);
  const previous = record.start;
  return state === 'dead' || (state === 'live' && typeof previous === 'string' && previous !== '' &&
    start !== null && previous !== start);
}

function unlinkWithRetry(file) {
  const deadline = Date.now() + UNLINK_RETRY_MS;
  for (;;) {
    try { fs.unlinkSync(file); return true; } catch (error) {
      if (error.code === 'ENOENT') return true;
      if (!isSharingError(error) || Date.now() >= deadline) return false;
      sleepSync(20);
    }
  }
}

function recoverDeadLock(lock, identity) {
  // Aynı eski kaydı yalnızca bir devralan silebilir; yeni sahibin kilidi korunur.
  let raw, record, claim, fd;
  try {
    raw = fs.readFileSync(lock);
    record = JSON.parse(raw.toString('utf8'));
    if (typeof record.token !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(record.token)) return;
    if (!ownerStale(record, identity)) return;
    claim = lock + '.reap-' + record.token;
    fd = fs.openSync(claim, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
  } catch { return; }
  try {
    const now = fs.readFileSync(lock);
    if (now.equals(raw) && ownerStale(record, identity)) unlinkWithRetry(lock);
  } catch { /* kilit zaten yok */ } finally {
    fs.closeSync(fd);
    unlinkWithRetry(claim);
  }
}

function readCurrent(file) {
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') {
      // Kırık bağlantı ya da okunamayan mevcut dosya yeni dosya sayılmaz.
      try { fs.lstatSync(file); } catch (e) { if (e.code === 'ENOENT') return {}; throw new SettingsCorrupt(); }
    }
    throw new SettingsCorrupt();
  }
  // Geçersiz UTF-8 ya da JSON nesnesi olmayan içerik bozuk sayılır (Python ile aynı).
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { throw new SettingsCorrupt(); }
  let value;
  try { value = JSON.parse(text); } catch { throw new SettingsCorrupt(); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SettingsCorrupt();
  return value;
}

// Okuma (arayüz için): bozuk dosya {} gibi davranmaz, durumu açıkça bildirir.
function readSettingsState(file) {
  try {
    return { ok: true, corrupt: false, data: readCurrent(file) };
  } catch (error) {
    if (error instanceof SettingsCorrupt) return { ok: false, corrupt: true, data: {} };
    throw error;
  }
}

function shouldRecoverLock(raw, lastRaw, now, lastCheck) {
  if (!raw) return false;
  let released = false;
  try { released = JSON.parse(raw.toString('utf8')).released === true; } catch { /* invalid/partial stays conservative */ }
  return released || !lastRaw || !raw.equals(lastRaw) || now - lastCheck >= STALE_CHECK_MS;
}

function acquireLock(file, identity, timeoutMs) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lock = file + '.lock';
  const token = crypto.randomBytes(16).toString('hex');
  const record = Buffer.from(JSON.stringify({ pid: process.pid, utc: new Date().toISOString(), token,
    start: ownIdentity(identity) }), 'utf8');
  const deadline = Date.now() + timeoutMs;
  let lastRaw = null, lastCheck = 0;
  for (;;) {
    let fd;
    try {
      fd = fs.openSync(lock, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      // Yeni bir kayıt hemen, aynı kayıt en fazla STALE_CHECK_MS'de bir kontrol edilir.
      let raw = null;
      try { raw = fs.readFileSync(lock); } catch { raw = null; }
      const now = Date.now();
      // An explicitly released lock is safe to reap and must be retried on every poll so a
      // transient Windows sharing violation cannot be stretched by the live-owner throttle.
      // Live/unknown owners still use the one-second identity-check throttle.
      if (shouldRecoverLock(raw, lastRaw, now, lastCheck)) {
        lastRaw = raw; lastCheck = now;
        recoverDeadLock(lock, identity);
      }
      if (Date.now() >= deadline) throw new Error('settings_lock_timeout');
      sleepSync(POLL_MS);
      continue;
    }
    try { fs.writeSync(fd, record); fs.fsyncSync(fd); } catch (error) {
      fs.closeSync(fd); unlinkWithRetry(lock); throw error;
    }
    fs.closeSync(fd);
    return { lock, record };
  }
}

// Silinemeyen kilidi "bırakıldı" kaydıyla işaretler (yalnızca hâlâ kendi kaydımızsa). Windows'ta açık
// bir handle silmeyi engeller ama yazmaya genellikle izin verir; bekleyenler bu kaydı devralır.
function markReleased(lock, record) {
  let fd;
  try {
    fd = fs.openSync(lock, 'r+');
    const current = fs.readFileSync(fd);
    if (!current.equals(record)) return true;
    const token = JSON.parse(record.toString('utf8')).token;
    const released = Buffer.from(JSON.stringify({ pid: process.pid, token, released: true }), 'utf8');
    fs.writeSync(fd, released, 0, released.length, 0);
    fs.ftruncateSync(fd, released.length);
    fs.fsyncSync(fd);
    return true;
  } catch { return false; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function releaseLock({ lock, record }) {
  // Yalnızca kendi token'ımıza ait kilidi kaldır. Silinemezse "bırakıldı" olarak işaretle;
  // o da olmazsa sessizce bırakma (yaşayan sahibin kilidi devralınmaz).
  let mine = false;
  try { mine = fs.readFileSync(lock).equals(record); } catch { mine = false; }
  if (mine && !unlinkWithRetry(lock) && !markReleased(lock, record)) throw new Error('settings_lock_release_failed');
}

function writeAtomic(file, value) {
  // Serileştirme başarısızsa mevcut dosyaya hiç dokunulmaz.
  const payload = Buffer.from(JSON.stringify(value, null, 2), 'utf8');
  let temporary = path.join(path.dirname(file), `${path.basename(file)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    const tmp = fs.openSync(temporary, 'wx', 0o600);
    try { fs.writeSync(tmp, payload); fs.fsyncSync(tmp); } finally { fs.closeSync(tmp); }
    for (let attempt = 0; ; attempt++) {
      try { fs.renameSync(temporary, file); break; } catch (error) {
        if (!isSharingError(error) || attempt >= RENAME_RETRIES) throw error;
        sleepSync(POLL_MS);
      }
    }
    temporary = null;
  } finally {
    if (temporary) unlinkWithRetry(temporary);
  }
}

// mutate(current) → birleştirilecek alanlar nesnesi (ya da hiçbir şey yazılmayacaksa null).
function updateSettings(file, mutate, options = {}) {
  const held = acquireLock(file, options.identity || processIdentity, options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS);
  try {
    const current = readCurrent(file);
    const changes = mutate({ ...current });
    if (changes === null || changes === undefined) return current;
    if (typeof changes !== 'object' || Array.isArray(changes)) throw new TypeError('changes must be an object');
    const merged = { ...current, ...changes };
    writeAtomic(file, merged);
    return merged;
  } finally {
    releaseLock(held);
  }
}

// Bozuk dosyayı silmeden kenara alır (kullanıcı onayıyla çağrılır) ve boş ayarla yeniden başlar.
function resetCorruptSettings(file, options = {}) {
  const held = acquireLock(file, options.identity || processIdentity, options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS);
  try {
    try { readCurrent(file); return { ok: false, error: 'settings_not_corrupt' }; } catch (error) {
      if (!(error instanceof SettingsCorrupt)) throw error;
    }
    const stamp = (options.now || new Date()).toISOString().replace(/[:.]/g, '-');
    const backup = `${file}.corrupt-${stamp}`;
    if (fs.existsSync(backup)) throw new Error('settings_backup_exists');
    fs.renameSync(file, backup);
    writeAtomic(file, {});
    return { ok: true, backup };
  } finally {
    releaseLock(held);
  }
}

module.exports = { SettingsCorrupt, processIdentity, readSettingsState, updateSettings, resetCorruptSettings,
  _internal: { ownerStale, recoverDeadLock, readCurrent, markReleased, shouldRecoverLock, resetOwnIdentity: () => { ownStart = null; } } };
