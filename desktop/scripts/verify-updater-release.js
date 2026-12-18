'use strict';
const path=require('path'),{verify}=require('./verify-updater-artifacts');
const platform=process.argv[2];
function manifestName(platform,version){
 const channel=require('../src/release-version').qaOfflineOta(version)?'rc':'latest';
 return platform==='win'?channel+'.yml':channel+'-mac.yml';
}
if(require.main===module){
if(platform!=='win'&&platform!=='mac')throw new Error('Expected win or mac');
const version=require('../package.json').version;
verify(path.resolve(__dirname,'../dist'),manifestName(platform,version),version,platform==='win'?'.exe':'.zip');
console.log(`Updater manifest, payload SHA-512, size and blockmap present: ${platform} ${version}`);
}
module.exports={manifestName};
