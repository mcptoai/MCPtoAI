"use strict";const {test}=require("node:test");const assert=require("node:assert/strict");
const {manifestName}=require("./verify-updater-release");
test("release manifest matches prerelease channels and stable",()=>{
 assert.equal(manifestName("win","0.2.15-rc.4"),"rc.yml");
 assert.equal(manifestName("mac","0.2.15-rc.4"),"rc-mac.yml");
 assert.equal(manifestName("win","0.2.16-rc.1"),"rc.yml");
 assert.equal(manifestName("mac","0.2.17-beta.2"),"rc-mac.yml");
 assert.equal(manifestName("win","0.2.15"),"latest.yml");
 assert.equal(manifestName("mac","0.2.15"),"latest-mac.yml");
 assert.equal(manifestName("mac","0.2.16"),"latest-mac.yml");
});
