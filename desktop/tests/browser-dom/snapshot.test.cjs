'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const http=require('node:http');
const fs=require('node:fs');
const path=require('node:path');
const {chromium}=require('playwright-core');
const {inspectSandbox,parseCmdline}=require('./proc-sandbox.cjs');
const {extractBrowserDocument}=require('../../src/browser-dom-extractor');
const {produceSnapshot,produceReadText,paymentOrigin}=require('../../src/browser-snapshot-producer');
const secret=['PASSWORD_CANARY_19','CARD_CANARY_19','SHADOW_CANARY_19','EDITABLE_CANARY_19','FRAME_CANARY_19','CROSS_CANARY_19'];
async function serve(handler){
 const s=http.createServer(handler);
 await new Promise((resolve,reject)=>{s.once('error',reject);s.listen(0,'127.0.0.1',resolve)});
 return {port:s.address().port,close:()=>new Promise(r=>s.close(r))};
}
function html(res,body){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});res.end('<!doctype html>'+body)}
test('real Chromium: isolated same-origin reads, opaque cross-origin, secret values never cross boundary', {timeout:60000},async()=>{
 let cross,site,browser;
 try{
 cross=await serve((q,r)=>html(r,'<p>'+secret[5]+'</p><input type=password value="CROSS_PASSWORD_CANARY">'));
 site=await serve((q,r)=>html(r,q.url==='/inner'?'<input type=password aria-label="Frame password" value="'+secret[4]+'"><p>Safe inner text</p>':
 '<main><h1>Safe heading</h1><label>Password <input type=password></label><input autocomplete="section-pay billing cc-number" aria-label="Card number"><div id="otp">'+Array.from({length:6},(_,i)=>'<input maxlength=1 inputmode=numeric name="digit'+i+'">').join('')+'</div><div contenteditable aria-label="Security code"></div><div id="shadow"></div><iframe src="/inner" title="Same origin"></iframe><iframe src="http://localhost:'+cross.port+'/" title="Cross origin"></iframe><div style="display:none">HIDDEN_CANARY</div></main>'));
 // No installed browser/profile or project runtime. Hosted CI downloads pinned Chromium.
 browser=await chromium.launch({headless:true,chromiumSandbox:true,ignoreDefaultArgs:['--no-sandbox','--use-mock-keychain','--password-store=basic']});
 const actual=browser.version();
 const manifest=require('playwright-core/package.json');
 console.log('playwright-core='+manifest.version+' Chromium='+actual+' expected=159.0.8154.6');
 assert.equal(manifest.version,'1.65.1');assert.equal(actual,'159.0.8154.6');
 const ctx=await browser.newContext();const page=await ctx.newPage();
 await page.goto('http://127.0.0.1:'+site.port+'/',{waitUntil:'load'});
 await page.evaluate(values=>{
  const inputs=document.querySelectorAll('input');inputs[0].value=values[0];inputs[1].value=values[1];
  for(let i=2;i<8;i++)inputs[i].value=String(i);
  document.querySelector('[contenteditable]').append(values[3]);
  const shadow=document.querySelector('#shadow').attachShadow({mode:'open'});
  shadow.innerHTML='<input id="pin" aria-label="PIN"><p>Safe shadow text</p>';shadow.querySelector('input').value=values[2];
 },secret);
 assert.equal(page.frames().length,3);
 if(process.platform==='linux')inspectSandbox();
 else console.log('Linux kernel evidence not applicable; running real isolated DOM assertions');
 const crossFrame=page.frames().find(f=>f.url()==='http://localhost:'+cross.port+'/');
 assert.ok(crossFrame);assert.ok((await crossFrame.locator('p').textContent()).includes(secret[5]));
 assert.equal(await page.locator('input[type=password]').inputValue(),secret[0]);
 assert.equal(await page.locator('input[autocomplete]').inputValue(),secret[1]);
 assert.deepEqual(await page.locator('#otp input').evaluateAll(es=>es.map(e=>e.value)),['2','3','4','5','6','7']);
 // Explicitly make main-world evaluation and AX shortcuts unusable.
 page.evaluate=()=>{throw Error('MAIN_WORLD_FORBIDDEN')};
 page.ariaSnapshot=()=>{throw Error('AX_FORBIDDEN')};
 const boundary=[],commands=[];
 const bridge={context:{newCDPSession:async p=>{
  const c=await ctx.newCDPSession(p);
  return {send:async(method,args)=>{
   commands.push({method,args});const result=await c.send(method,args);
   if(method==='Runtime.evaluate')boundary.push(JSON.stringify(result));return result;
  },detach:()=>c.detach()};
 }},sessionId:'s',revision:1,generation:1,mayReadPage:p=>p===page};
 const snapshot=await produceSnapshot(bridge,page),text=await produceReadText(bridge,page);
 for(const v of [...secret,'CROSS_PASSWORD_CANARY','HIDDEN_CANARY'])for(const out of [...boundary,JSON.stringify(snapshot),text])assert.equal(out.includes(v),false);
 assert.ok(text.includes('Safe heading'));assert.ok(text.includes('Safe shadow text'));assert.ok(text.includes('Safe inner text'));
 assert.ok(snapshot.nodes.some(n=>n.field_type==='password'&&n.label==='Password'));
 assert.equal(snapshot.nodes.filter(n=>n.role==='field').length,11);
 assert.ok(snapshot.nodes.some(n=>n.type==='iframe'&&n.origin==='http://localhost:'+cross.port));
 assert.equal(commands.filter(c=>c.method==='Runtime.evaluate').length,4); // top + same-origin, twice; never cross-origin.
 assert.ok(commands.filter(c=>c.method==='Page.createIsolatedWorld').every(c=>c.args.grantUniveralAccess===false));
 assert.ok(snapshot.nodes.every(n=>!Object.hasOwn(n,'value_present')));
 }finally{if(browser)await browser.close();if(site)await site.close();if(cross)await cross.close()}
});
test('source guard: no cross-document access, form value or AX shortcuts; payment host exact suffix',()=>{
 const source=extractBrowserDocument.toString();
 assert.doesNotMatch(source,/contentDocument|contentWindow|\.value\b|\.textContent\b|\.innerText\b|getSelection|ariaSnapshot/);
 assert.match(source,/checkVisibility/);
 const producer=fs.readFileSync(path.join(__dirname,'../../src/browser-snapshot-producer.js'),'utf8');
 assert.doesNotMatch(producer,/\.ariaSnapshot\s*\(|\.accessibility\s*\./);
 for(const h of ['https://js.stripe.com','https://www.paypal.com','https://checkout.adyen.com','https://braintreegateway.com'])assert.equal(paymentOrigin(h),true);
 assert.equal(paymentOrigin('https://stripe.com.evil.example'),false);
});

test('proc cmdline parser detects renderer and forbidden switches in NUL and rewritten argv',()=>{
 const flags=['--no-sandbox','--disable-setuid-sandbox','--disable-namespace-sandbox','--disable-seccomp-filter-sandbox','--disable-gpu-sandbox'];
 for(const separator of ['\0',' ']){
  const clean=['/tmp/chrome-headless-shell','--type=renderer','--other=ok'].join(separator);
  assert.equal(parseCmdline(clean).type,'renderer');
  assert.deepEqual(parseCmdline(clean).forbidden,[]);
  for(const flag of flags)for(const suffix of ['', '=true']){
   const raw=[clean,flag+suffix,'--last'].join(separator);
   assert.deepEqual(parseCmdline(raw).forbidden,[flag]);
  }
  assert.deepEqual(parseCmdline(clean+separator+'--no-sandbox-extra').forbidden,[]);
 }
 assert.equal(parseCmdline('/tmp/chrome --type=utility').type,'utility');
 assert.equal(parseCmdline('/tmp/chrome --other').type,'browser');
});
