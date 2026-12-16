'use strict';
// Tarayıcı gizlilik test düzeneği için ağ koruması (yalnızca testler; üründe yüklenmez).
// Bu modülü yükleyen test süreci ve onun Python/Chromium alt süreçleri production host'larına
// (mcptoai.com ve alt alan adları) bağlanamaz. Her deneme kaydedilir; süreç sonunda kayıt boş değilse
// çıkış kodu 1 olur ve test dosyası başarısız sayılır (ürün hatayı yutsa bile).
const dns = require('node:dns');
const net = require('node:net');
const tls = require('node:tls');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const GUARD_DIR = path.join(__dirname, 'net_guard');
const attempts = [];

function blocked(host) {
  if (typeof host !== 'string') return false;
  const name = host.trim().toLowerCase().replace(/\.$/, '');
  return name === 'mcptoai.com' || name.endsWith('.mcptoai.com');
}

function denied(kind, host) {
  attempts.push(`node pid=${process.pid} ${kind} ${host}`);
  const error = new Error('blocked by MCPtoAI test network guard: ' + host);
  error.code = 'ENOTFOUND';
  return error;
}

// Aynı test sürecinin tüm alt süreçleri aynı kayıt dosyasını paylaşır.
if (!process.env.MCPTOAI_TEST_NET_GUARD_LOG) {
  process.env.MCPTOAI_TEST_NET_GUARD_LOG = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mcptoai-netguard-')), 'attempts.log');
}
const LOG = process.env.MCPTOAI_TEST_NET_GUARD_LOG;
// Python alt süreçleri sitecustomize korumasını yükler (env, process.env'den kopyalanır).
process.env.PYTHONPATH = [GUARD_DIR, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter);

const originalLookup = dns.lookup;
dns.lookup = function lookup(host, ...rest) {
  if (blocked(host)) {
    const callback = rest.find(x => typeof x === 'function');
    const error = denied('dns.lookup', host);
    if (callback) { process.nextTick(callback, error); return {}; }
    throw error;
  }
  return originalLookup.call(this, host, ...rest);
};
const originalPromisesLookup = dns.promises.lookup;
dns.promises.lookup = function lookup(host, ...rest) {
  if (blocked(host)) return Promise.reject(denied('dns.promises.lookup', host));
  return originalPromisesLookup.call(this, host, ...rest);
};

function hostOf(args) {
  const first = args[0];
  if (first && typeof first === 'object') return first.host || first.hostname || first.servername;
  if (typeof args[1] === 'string') return args[1];
  return undefined;
}
for (const [mod, name] of [[net, 'connect'], [net, 'createConnection'], [tls, 'connect']]) {
  const original = mod[name];
  mod[name] = function guarded(...args) {
    const host = hostOf(args);
    if (blocked(host)) throw denied(`${mod === tls ? 'tls' : 'net'}.${name}`, host);
    return original.apply(this, args);
  };
}

// Chromium: production adları hiç çözümlenmez (proxy kullanılsa bile proxy bu süreçte korunur).
const CHROMIUM_RULES = '--host-resolver-rules=MAP mcptoai.com ~NOTFOUND, MAP *.mcptoai.com ~NOTFOUND';
function chromiumArgs(args = []) {
  return [...(Array.isArray(args) ? args : []), CHROMIUM_RULES];
}

function recordedAttempts() {
  let fromChildren = [];
  try { fromChildren = fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean); } catch { /* kayıt yok */ }
  return [...attempts, ...fromChildren];
}

process.on('exit', () => {
  const all = recordedAttempts();
  if (all.length) {
    process.stderr.write('NET_GUARD: production host contacted during test:\n' + all.join('\n') + '\n');
    process.exitCode = 1;
  }
});

// Yalnızca korumanın kendi testi için: bilerek yapılan denemeleri temizler.
function resetForSelfTest() { attempts.length = 0; try { fs.writeFileSync(LOG, ''); } catch { /* yok */ } }

module.exports = { blocked, chromiumArgs, recordedAttempts, resetForSelfTest, CHROMIUM_RULES, LOG };
