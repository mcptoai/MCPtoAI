'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {assertValidSemver,qaOfflineOta}=require('./release-version');

test('current Desktop/Agent versions agree and prereleases cannot use stable OTA',()=>{
 const pkg=require('../package.json');
 const lock=require('../package-lock.json');
 const main=fs.readFileSync(path.join(__dirname,'main.js'),'utf8');
 const pyproject=fs.readFileSync(path.join(__dirname,'../../device-agent/pyproject.toml'),'utf8');
 const agent=pyproject.match(/^version\s*=\s*["']([^"']+)["']/m)?.[1];
 assert.ok(agent,'Agent project version must exist');
 assert.equal(assertValidSemver(pkg.version),pkg.version);
 assert.equal(lock.version,pkg.version);
 assert.equal(lock.packages[''].version,pkg.version);
 // The shared release_version.py gate supports MAJOR.MINOR.PATCH[-rc.N]/[rcN].
 const match=pkg.version.match(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-rc\.(0|[1-9]\d*))?$/);
 assert.ok(match,'Desktop must use the strict release-version SemVer/PEP 440 subset');
 const expectedAgent=match[1]+'.'+match[2]+'.'+match[3]+(match[4]===undefined?'':'rc'+match[4]);
 assert.equal(agent,expectedAgent,'Desktop SemVer and Agent PEP 440 must be equivalent');
 const isPrerelease=match[4]!==undefined;
 assert.equal(qaOfflineOta(pkg.version),isPrerelease,
   'Prerelease must block stable OTA; final version must not');
 assert.equal(qaOfflineOta('0.2.17-rc.1'),true);
 assert.equal(qaOfflineOta('0.2.17'),false);
 assert.match(main,/QA_OFFLINE_OTA=require\('\.\/release-version'\)\.qaOfflineOta/);
 assert.match(main,/if\(!QA_OFFLINE_OTA\)autoUpdater\.setFeedURL/);
 assert.match(main,/https:\/\/api\.mcptoai\.com\/releases\//);
 assert.match(main,/if\(QA_OFFLINE_OTA\)return/);
});
