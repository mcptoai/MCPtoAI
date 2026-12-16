"use strict";
const CORE="(?:0|[1-9]\\d*)";
const IDENT="(?:0|[1-9]\\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)";
const PATTERN=new RegExp("^"+CORE+"\\."+CORE+"\\."+CORE+"(?:-("+IDENT+"(?:\\."+IDENT+")*))?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$");
function isValidSemver(v){return typeof v==="string"&&PATTERN.test(v)}
function assertValidSemver(v){if(!isValidSemver(v))throw new Error("Invalid SemVer release version: "+String(v));return v}
function qaOfflineOta(v){assertValidSemver(v);return v.includes("-")}
module.exports={isValidSemver,assertValidSemver,qaOfflineOta};
