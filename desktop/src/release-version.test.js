"use strict";
const {test}=require("node:test"),assert=require("node:assert/strict");
const {qaOfflineOta,assertValidSemver,isValidSemver}=require("./release-version");
test("every valid SemVer prerelease disables public OTA",()=>{
 for(const v of ["0.2.16-rc.1","0.2.17-rc.3","1.0.0-beta.2","0.2.16-alpha","9.7.2-rc.1+build.5"])
  assert.equal(qaOfflineOta(v),true,v);
});
test("SemVer final stays on stable update channel",()=>{
 for(const v of ["0.2.16","0.2.17","1.0.0","0.2.16+build.2"])
  assert.equal(qaOfflineOta(v),false,v);
});
test("invalid version is rejected, never defaults to production OTA",()=>{
 for(const v of ["0.2.15.1","0.2.15.1-rc.1","0.2.016","0.2.16-rc.01","1.0","1.0.0-","v1.0.0","","1.0.0-beta..2",null])
  assert.throws(()=>qaOfflineOta(v),/Invalid SemVer/,String(v));
});
test("build guard enforces strict SemVer",()=>{
 assert.equal(assertValidSemver("0.2.16-rc.1"),"0.2.16-rc.1");
 assert.equal(isValidSemver("0.2.16.1"),false);
 const fs=require("node:fs");
 const source=fs.readFileSync(require("node:path").join(__dirname,"../scripts/write-build-info.js"),"utf8");
 assert.match(source,/assertValidSemver\(version\)/);
});
