'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {chromium}=require('playwright-core');
(async()=>{
 const browser=await chromium.launch({channel:process.env.MCPTOAI_LAYOUT_CHANNEL||'chrome',headless:true,chromiumSandbox:true});
 try{
  const page=await browser.newPage();
  const html=fs.readFileSync(path.join(__dirname,'../src/index.html'),'utf8').replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,'');
  const css=fs.readFileSync(path.join(__dirname,'../src/app.css'),'utf8');
  await page.setContent(html);await page.addStyleTag({content:css});
  await page.evaluate(()=>{document.querySelectorAll('.view').forEach(e=>e.classList.remove('active'));document.querySelector('#browser').classList.add('active');document.querySelector('#browserLocalDetail').textContent='Open sites: https://'+ 'long-subdomain.'.repeat(8)+'example.com · Not verified for AI — AI access blocked';const o=document.createElement('option');o.textContent='https://'+ 'long-subdomain.'.repeat(8)+'example.com';document.querySelector('#browserLocalCloseSite').append(o);});
  for(const width of [1440,1100,900,721,720,600,480,360]){
   await page.setViewportSize({width,height:850});
   const result=await page.evaluate(()=>{const root=document.querySelector('#browser'),bounds=root.getBoundingClientRect();const bad=[...root.querySelectorAll('button,select,.setting-row,.browser-site-actions,.panel-head,.provider-settings')].filter(e=>{const r=e.getBoundingClientRect();return r.right>bounds.right+1||r.left<bounds.left-1||r.width>bounds.width+1}).map(e=>e.id||e.className);return {bad,overflow:root.scrollWidth-root.clientWidth,buttonBg:getComputedStyle(document.querySelector('#browserLocalTakeover')).backgroundColor,buttonHeight:document.querySelector('#browserLocalTakeover').getBoundingClientRect().height}});
   assert.deepEqual(result.bad,[],width+': '+JSON.stringify(result));assert.ok(result.overflow<=1,width+': horizontal overflow');assert.equal(result.buttonBg,'rgb(23, 30, 40)');assert.ok(result.buttonHeight<90);console.log('PASS viewport '+width);
  }
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
