'use strict';
function encodedArgs(source) {
 return ['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(String(source),'utf16le').toString('base64')];
}
module.exports={encodedArgs};
