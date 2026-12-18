'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {chromium}=require('playwright-core');
const {produceSnapshot}=require('../../src/browser-snapshot-producer');
const {BrowserReadSession}=require('../../src/browser-read-session');
const {executeSemantic}=require('../../src/browser-semantic-executor');
test('real Chromium semantic actions and reference/privacy negatives',{timeout:90000},async()=>{
 const browser=await chromium.launch({headless:true,chromiumSandbox:true,ignoreDefaultArgs:['--no-sandbox']});
 try{
  const context=await browser.newContext();
  // Synthetic HTTPS fixture; no outbound network or real account.
  await context.route('**/*',r=>r.fulfill({status:200,contentType:'text/html',body:'<label>Search <input id="search"></label><input type=password value="SECRET_CANARY"><button type=button id="go">Run</button><label>Colour <select id="colour"><option value="PRIVATE_VALUE">Red</option><option value="PRIVATE_OTHER">Blue</option></select></label><div style="height:4000px"></div>'}));
  const page=await context.newPage();await page.goto('https://semantic.example/');
  await page.evaluate(()=>document.getElementById('go').addEventListener('click',()=>document.body.dataset.clicked='yes'));
  const documentToken={};
  const bridge={context,page,sessionId:'a'.repeat(32),revision:1,generation:1,mayReadPage:p=>p===page,documentToken:()=>documentToken};
  const reads=new BrowserReadSession();
  const snap=async()=>reads.publish(bridge,page,await produceSnapshot(bridge,page,()=>{},true));
  const base=()=>({session_id:bridge.sessionId,revision:bridge.revision});
  const fresh=async(type)=>{
   const s=await snap();
   assert.doesNotMatch(JSON.stringify(s),/SECRET_CANARY|PRIVATE_VALUE|PRIVATE_OTHER|semanticScope|frameId/);
   const n=s.nodes.find(n=>n.role==='element'&&n.element_type===type);
   assert.ok(n,type);
   return {s,n,args:{...base(),element_id:n.element_id},entry:reads.resolveElement(bridge,page,n.element_id)};
  };
  const run=(tool,a,e,approve=()=>true)=>executeSemantic(bridge,page,tool,a,e,()=>{},approve);
  let f=await fresh('input');
  await assert.rejects(run('browser_type',{...f.args,text:'denied'},f.entry,()=>false),/APPROVAL_REQUIRED/);
  assert.equal(await page.locator('#search').inputValue(),'');
  await page.locator('#search').evaluate(e=>e.setAttribute('aria-label','Changed destination'));
  await assert.rejects(run('browser_type',{...f.args,text:'TOCTOU_CANARY'},f.entry),/ELEMENT_INVALID/);
  assert.equal(await page.locator('#search').inputValue(),'');
  await page.locator('#search').evaluate(e=>e.removeAttribute('aria-label'));
  f=await fresh('input');
  await run('browser_focus',f.args,f.entry);
  assert.equal(await page.evaluate(()=>document.activeElement.id),'search');
  await assert.rejects(run('browser_focus',f.args,f.entry),/ELEMENT_INVALID/);
  f=await fresh('input');
  await run('browser_type',{...f.args,text:'hello'},f.entry);
  assert.equal(await page.locator('#search').inputValue(),'hello');
  f=await fresh('input');
  await run('browser_clear',f.args,f.entry);
  assert.equal(await page.locator('#search').inputValue(),'');
  f=await fresh('button');
  await run('browser_click',f.args,f.entry);
  assert.equal(await page.locator('body').getAttribute('data-clicked'),'yes');
  f=await fresh('select');
  let option=f.s.nodes.find(n=>n.role==='option'&&n.label==='Blue');
  assert.ok(option);assert.equal(option.element_id,f.n.element_id);
  const selectEntry=()=>({...f.entry,optionIndex:reads.resolveElement(bridge,page,option.option_id).index});
  await page.locator('#colour option').nth(1).evaluate(e=>e.value='MODIFIED_PRIVATE_VALUE');
  await assert.rejects(run('browser_select',{...f.args,option_id:option.option_id},selectEntry()),/ELEMENT_INVALID/);
  assert.equal(await page.locator('#colour').inputValue(),'PRIVATE_VALUE');
  await page.locator('#colour option').nth(1).evaluate(e=>e.value='PRIVATE_OTHER');
  f=await fresh('select');option=f.s.nodes.find(n=>n.role==='option'&&n.label==='Blue');
  await run('browser_select',{...f.args,option_id:option.option_id},selectEntry());
  assert.equal(await page.locator('#colour').inputValue(),'PRIVATE_OTHER');
  await run('browser_scroll',{...base(),direction:'down',amount:1},null);
  await page.waitForFunction(()=>scrollY>0);
  for(const change of [e=>e.type='password',e=>e.setAttribute('autocomplete','one-time-code'),e=>e.setAttribute('autocomplete','cc-number'),e=>e.remove()]){
   f=await fresh('input');
   await page.locator('#search').evaluate(change);
   for(const tool of ['browser_type','browser_clear'])await assert.rejects(run(tool,tool==='browser_type'?{...f.args,text:'denied'}:f.args,f.entry),/ELEMENT_INVALID/);
   if(await page.locator('#search').count())await page.locator('#search').evaluate(e=>{e.type='text';e.removeAttribute('autocomplete')});
  }
  f=await fresh('select');
  await page.locator('#colour').evaluate(e=>e.setAttribute('autocomplete','cc-exp-month'));
  option=f.s.nodes.find(n=>n.role==='option'&&n.label==='Blue');
  await assert.rejects(run('browser_select',{...f.args,option_id:option.option_id},selectEntry()),/ELEMENT_INVALID/);
  bridge.revision++;assert.throws(()=>reads.resolveElement(bridge,page,f.n.element_id),/ELEMENT_INVALID/);
 }finally{await browser.close()}
});
