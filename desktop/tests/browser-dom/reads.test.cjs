'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {chromium}=require('playwright-core');
const {BrowserLocalBridge}=require('../../src/browser-local-bridge');
const activity=require('../../src/browser-security-activity');
const {BrowserReadSession,BYTE_LIMIT,CALL_BYTE_LIMIT}=require('../../src/browser-read-session');
const {produceSnapshot}=require('../../src/browser-snapshot-producer');
const URL='https://example.com/path?token=SECRET123&email=private%40example.com#access_token=FRAGMENT_SECRET';
const forbidden=/example\.com\/path|SECRET123|private%40example|FRAGMENT_SECRET|PASSWORD_CANARY|CARD_CANARY|EDITABLE_CANARY/;
async function fixture(fn){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcp-read-'));
 const logs=[];let enabled=true,rule='confirm';
 const b=new BrowserLocalBridge({configRoot:root,policyCheck:async()=> 'absent',policyLog:x=>logs.push(x),onSecurityEvent:e=>{logs.push(JSON.stringify(e));activity.record(root,e)},
  playwright:{chromium:{launchPersistentContext:(dir,opts)=>chromium.launchPersistentContext(dir,{...opts,channel:'chromium',headless:true})}}});
 const a={permission:()=>({enabled,generation:1}),rule:()=>rule,generation:()=>1,authorize:async()=>true};
 try{
  const start=await b.invokeInternal('browser_open',{channel:'chrome'},a);assert.equal(start.ok,true,start.error);
  assert.equal(b.context.browser().version(),'159.0.8154.6');
  await fn({b,a,root,logs,off:()=>{enabled=false},deny:()=>{rule='deny'}});
 }finally{if(b.context)await b.request('stop',{session_id:b.sessionId,confirmed:true});b.shutdown();fs.rmSync(root,{recursive:true,force:true})}
}
const args=b=>({session_id:b.sessionId,revision:b.revision});
const snap=(b,a)=>b.invokeInternal('browser_snapshot',args(b),a);
const read=(b,a)=>b.invokeInternal('browser_read_text',args(b),a);
test('actual product launch: local proxy peer alone never authorizes reading',{timeout:90000},()=>fixture(async({b,a})=>{
 const response=await b.page.goto('https://example.com/',{waitUntil:'domcontentloaded',timeout:15000});
 assert.ok(response.ok());assert.equal(b.proxy.hasVerifiedHost(b.page.url()),true);
 const peer=await response.serverAddr();
 assert.ok(peer&&['127.0.0.1','::1'].includes(peer.ipAddress));
 assert.equal(b.mayReadPage(b.page),false);
 await assert.rejects(snap(b,a),/BROWSER_READ_BLOCKED/);
}));
test('actual launch: read adapters deny takeover Off DENY and stale revision',{timeout:90000},()=>fixture(async({b,a,off,deny})=>{
 const stale={...args(b),revision:b.revision+1};
 await assert.rejects(b.invokeInternal('browser_snapshot',stale,a),/BROWSER_STALE_REVISION/);
 deny();for(const tool of ['browser_snapshot','browser_read_text'])await assert.rejects(b.invokeInternal(tool,args(b),a),/policy_denied/);
 off();for(const tool of ['browser_snapshot','browser_read_text'])await assert.rejects(b.invokeInternal(tool,args(b),a),/BROWSER_OFF/);
 assert.equal((await b.request('takeover',{session_id:b.sessionId,confirmed:true})).ok,true);
 for(const tool of ['browser_snapshot','browser_read_text'])await assert.rejects(b.invokeInternal(tool,args(b),a),/BROWSER_TAKEOVER_ACTIVE/);
}));
// Üretim adaptörü değil, yalnızca CDP + projection + bütçe birimlerinin gerçek DOM fixture'ı.
async function documentFixture(fn){
 await fixture(async({b,a,root,logs})=>{
  const response=await b.page.goto('https://example.com/',{waitUntil:'domcontentloaded',timeout:15000});
  assert.ok(response.ok());assert.equal(b.mayReadPage(b.page),false);
  const page=b.page,reads=new BrowserReadSession();
  // Belgeye bağlı bütçe (Grup 4): her sayfa için doğrulanmış belge kimliği; newDocument yeni bir navigasyonu temsil eder.
  const docs=new WeakMap();
  const boundary={context:b.context,page,sessionId:'fixture-only',revision:1,generation:1,mayReadPage:p=>p===boundary.page,
   documentToken:p=>{if(!docs.has(p))docs.set(p,{});return docs.get(p)},newDocument:p=>docs.set(p,{})};
  const output=async(asText=false)=>{reads.consume(boundary);return reads.publish(boundary,boundary.page,await produceSnapshot(boundary,boundary.page),asText)};
  await fn({b,a,page,boundary,reads,output,root,logs});
  assert.equal(b.mayReadPage(b.page),false);
 });
}
test('production bridge rejects proof injection and ignores public verification shadow',{timeout:90000},()=>fixture(async({b,a})=>{
 assert.throws(()=>new BrowserLocalBridge({proofProvider:()=>true}),/BROWSER_INVALID_DEPENDENCY/);
 const response=await b.page.goto('https://example.com/',{waitUntil:'domcontentloaded',timeout:15000});assert.ok(response.ok());
 assert.equal(b.verifiedPages,undefined);assert.equal(b._checkResponse,undefined);
 b.verifiedPages=new WeakMap([[b.page,true]]);
 assert.equal(b.mayReadPage(b.page),false);await assert.rejects(snap(b,a),/BROWSER_READ_BLOCKED/);
}));
test('real Chromium standalone CDP fixture: privacy, latest snapshot and reference scope',{timeout:90000},()=>documentFixture(async({b,page,boundary,reads,output,root,logs})=>{
 await page.setContent('<h1>Safe heading</h1><a href="'+URL.replaceAll('&','&amp;')+'">Visible link</a><input type=password value="PASSWORD_CANARY"><input autocomplete="cc-number" value="CARD_CANARY"><div contenteditable>EDITABLE_CANARY</div>');
 assert.equal(await page.locator('input[type=password]').inputValue(),'PASSWORD_CANARY');
 let s=await output(),link=s.nodes.find(n=>n.role==='link');assert.ok(link);assert.equal(link.origin,'https://example.com');assert.equal(Object.hasOwn(link,'path'),false);
 assert.equal(reads.resolve(boundary,page,link.link_id),URL);
 const r=await output(true);assert.equal(r.links[0].link_id,link.link_id);assert.match(r.text,/Safe heading/);
 const relay=JSON.stringify({result:s}),relayText=JSON.stringify({result:r});
 const file=path.join(root,'fixture-relay.jsonl');fs.writeFileSync(file,relay+'\n'+relayText+'\n');
 for(const out of [JSON.stringify(s),JSON.stringify(r),relay,relayText,fs.readFileSync(file,'utf8'),...logs,JSON.stringify(activity.read(root))])assert.doesNotMatch(out,forbidden);
 const latest=await output();assert.throws(()=>reads.resolve(boundary,page,link.link_id),/BROWSER_LINK_INVALID/);link=latest.nodes.find(n=>n.role==='link');
 boundary.revision++;assert.throws(()=>reads.resolve(boundary,page,link.link_id),/BROWSER_LINK_INVALID/);
 s=await output();link=s.nodes.find(n=>n.role==='link');
 const other=await b.context.newPage();boundary.page=other;assert.throws(()=>reads.resolve(boundary,other,link.link_id),/BROWSER_LINK_INVALID/);boundary.page=page;assert.throws(()=>reads.resolve(boundary,page,link.link_id),/BROWSER_LINK_INVALID/);await other.close();
 s=await output();link=s.nodes.find(n=>n.role==='link');boundary.sessionId='replacement';assert.throws(()=>reads.resolve(boundary,page,link.link_id),/BROWSER_LINK_INVALID/);
}));
test('real Chromium standalone CDP fixture: shared calls and serialized bytes bounded',{timeout:90000},()=>documentFixture(async({page,boundary,output})=>{
 await page.setContent('<p>Visible text</p>');
 for(let i=0;i<8;i++)await output(i%2===0);
 await assert.rejects(output(),/BROWSER_READ_BUDGET_EXCEEDED/);await assert.rejects(output(true),/BROWSER_READ_BUDGET_EXCEEDED/);
 // Revision değişimi bütçeyi yenilemez; yalnızca yeni doğrulanmış belge yeniler.
 boundary.revision++;await assert.rejects(output(),/BROWSER_READ_BUDGET_EXCEEDED/);
 boundary.newDocument(page);
 // Path artık modele gitmez: çağrı başına bayt sınırı uzun gerçek host adları ve UTF-8 görünür metinle zorlanır.
 await page.setContent(Array.from({length:190},(_,i)=>'<a href="https://'+'a'.repeat(63)+'.'+'b'.repeat(63)+'.'+'c'.repeat(50)+i+'.example/'+i+'">'+'界'.repeat(30)+'</a>').join(' '));
 let total=0,calls=0;
 for(;calls<8;calls++){
  let result;try{result=await output()}catch(e){assert.equal(e.message,'BROWSER_READ_BUDGET_EXCEEDED');break}
  const bytes=Buffer.byteLength(JSON.stringify(result));total+=bytes;assert.ok(bytes<=CALL_BYTE_LIMIT);assert.ok(total<=BYTE_LIMIT);assert.equal(result.truncated,true);
 }
 assert.ok(calls<8);
}));
test('real Chromium: visible URL text in links (direct, nested span, relative, protocol-relative, bare, lone query/fragment) never leaks path',{timeout:90000},()=>documentFixture(async({page,boundary,output})=>{
 const dest='https://secret.example/account/CANARY_URL_PATH?token=CANARY_URL_QUERY#CANARY_URL_FRAGMENT';
 const texts=['https://secret.example/account/CANARY_URL_PATH','<span>https://secret.example/account/CANARY_URL_PATH</span>','<b>Go</b> <span>/account/CANARY_URL_PATH</span>',
  '//secret.example/account/CANARY_URL_PATH','secret.example/account/CANARY_URL_PATH','?token=CANARY_URL_QUERY','#CANARY_URL_FRAGMENT','Account <em>settings</em>'];
 await page.setContent('<p>Intro</p>'+texts.map(t=>'<a href="'+dest.replaceAll('&','&amp;')+'">'+t+'</a>').join('<br>'));
 const s=await output(),r=await output(true);
 const links=s.nodes.filter(n=>n.role==='link');assert.equal(links.length,texts.length);
 for(const out of [JSON.stringify(s),JSON.stringify(r)])assert.doesNotMatch(out,/CANARY_URL|\/account/);
 for(const n of links)assert.deepEqual(Object.keys(n).sort(),['link_id','origin','role','text']);
 assert.ok(links.some(n=>n.text==='Account settings'),'ordinary nested link text kept');
 assert.equal(s.nodes.filter(n=>n.role==='text'&&/secret/.test(n.text)).length,0,'nested span text is not emitted separately');
 assert.equal(boundary.page,page);
}));
