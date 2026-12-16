'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'renderer.js'),'utf8');
const refresh=source.slice(source.indexOf('async function refreshLocalBrowser(){'),source.indexOf('async function localBrowserAction(action){'));
async function render(sites,owner='human'){
 const elements=new Map();
 const $=id=>{if(!elements.has(id))elements.set(id,{textContent:'',options:[],replaceChildren(){this.options=[]},appendChild(o){this.options.push(o)}});return elements.get(id)};
 const sandbox={$,lastLocalBrowserStatus:null,refreshBrowserPermission:async()=>{},refreshBrowserModelPermission:async()=>{},window:{mcp:{browserLocal:async()=>({ok:true,status:sites===null?null:{owner,sites}})}},document:{createElement:()=>({})}};
 await vm.runInNewContext(refresh+'\nrefreshLocalBrowser()',sandbox);
 return $('#browserLocalDetail').textContent;
}
test('manual or unverified page clearly indicates AI access blocked',async()=>{
 for(const owner of ['human','ai'])assert.equal(await render([{origin:'https://www.wikipedia.org',verified:false}],owner),'Open sites: https://www.wikipedia.org · Not verified for AI — AI access blocked');
});
test('unknown page does not imply a verified origin or AI access',async()=>{
 assert.equal(await render([{origin:'unknown',verified:false}]),'Open sites: unknown · Not verified for AI — AI access blocked');
});
test('verified page is not presented as model tools enabled',async()=>{
 assert.equal(await render([{origin:'https://example.com',verified:true}],'ai'),'Open sites: https://example.com · Verified for AI reading (separate permission required)');
});
test('empty session does not imply a network verification failure',async()=>{
 for(const sites of [null,[]])assert.equal(await render(sites),'No open websites. Only local Desktop-confirmed controls are available.');
});
