'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const {HIDDEN_CONTEXT}=require('./browser-local-bridge');
const lock=require('../package-lock.json');
test('pinned Playwright package and distributed Apache notices match',()=>{
 const entry=lock.packages['node_modules/playwright-core'];
 const manifest=require('playwright-core/package.json');
 assert.equal(require('../package.json').dependencies['playwright-core'],'1.65.1');
 assert.equal(entry.version,manifest.version);assert.equal(manifest.version,'1.65.1');
 assert.equal(entry.license,'Apache-2.0');assert.equal(manifest.license,'Apache-2.0');
 assert.match(entry.integrity,/^sha512-[A-Za-z0-9+/]+={0,2}$/);
 const root=path.dirname(require.resolve('playwright-core/package.json'));
 const upstreamSHA256={"LICENSE":"45873d00a0dd243596deb4aa23b2493b3d1f0671921bf2538ea431d7380220eb","NOTICE":"6d602191187b35b9b01d2cffa01c8469c2c8d9de8a96f1bf868e0f264f51c81d"}; // From the integrity-verified npm tarball, not the vendored copy.
 for(const [name,expected] of Object.entries(upstreamSHA256)){
  const distributed=fs.readFileSync(path.join(__dirname,'licenses','playwright-core',name));
  const installed=fs.readFileSync(path.join(root,name));
  assert.equal(crypto.createHash('sha256').update(distributed).digest('hex'),expected);
  assert.equal(crypto.createHash('sha256').update(installed).digest('hex'),expected);
  assert.deepEqual(distributed,installed);
 }
});
test('pinned Chromium persistent launch uses pipe, dedicated data dir and filtered secure defaults',()=>{
 const source=fs.readFileSync(require.resolve('playwright-core/lib/coreBundle'),'utf8');
 const start=source.indexOf('async defaultArgs(options, isPersistent, userDataDir) {');
 // The pinned Chromium implementation owns its pipe/data directory arguments.
 const chromium=source.slice(start,start+5000);
 assert.match(chromium,/chromeArguments\.push\(`--user-data-dir=\$\{userDataDir\}`\)/);
 assert.match(chromium,/chromeArguments\.push\("--remote-debugging-pipe"\)/);
 assert.match(chromium,/if \(options\.chromiumSandbox !== true\)\s*chromeArguments\.push\("--no-sandbox"\)/);
 assert.doesNotMatch(chromium.slice(0,chromium.indexOf('_innerDefaultArgs(options) {')),/remote-debugging-port/);
 assert.match(source,/\.filter\(\(arg2\) => ignoreDefaultArgs\.indexOf\(arg2\) === -1\)/);
 assert.equal(HIDDEN_CONTEXT.chromiumSandbox,true);
 assert.deepEqual(HIDDEN_CONTEXT.ignoreDefaultArgs,['--password-store=basic','--use-mock-keychain','--no-sandbox']);
 assert.equal(HIDDEN_CONTEXT.args,undefined);
});
