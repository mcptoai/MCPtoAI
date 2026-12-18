'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {modelBrowserGate,readTicket,verifyReadTicket}=require('./browser-read-boundary');
const {projectSnapshot,readProjectedText}=require('./browser-snapshot-projection');
test('human takeover blocks model reads, navigation, writes, close and handback',()=>{
 const bridge={owner:'human',context:{},sessionId:'s',revision:4};
 for(const tool of ['browser_snapshot','browser_read_text','browser_navigate','browser_click','browser_type','browser_upload_file','browser_close','browser_open','browser_tabs'])
  assert.equal(modelBrowserGate(bridge,tool,{session_id:'s',revision:4}),'BROWSER_TAKEOVER_ACTIVE');
 assert.equal(modelBrowserGate(bridge,'browser_handback',{}),'BROWSER_TOOL_UNAVAILABLE');
});
test('pending read ticket invalid on takeover, handback revision or shutdown',()=>{
 const page={};const b={owner:'ai',context:{},sessionId:'s',revision:1,generation:1,mayReadPage:p=>p===page&&b.owner==='ai'&&!b.closing};
 const ticket=readTicket(b,page);assert.equal(verifyReadTicket(b,ticket),true);
 b.owner='human';b.revision++;assert.equal(verifyReadTicket(b,ticket),false);
 b.owner='ai';b.revision++;assert.equal(verifyReadTicket(b,ticket),false);
 assert.equal(modelBrowserGate(b,'browser_snapshot',{session_id:'s',revision:1}),'BROWSER_REVISION_STALE');
 b.closing=true;assert.equal(modelBrowserGate(b,'browser_snapshot',{}),'BROWSER_DESKTOP_CLOSED');
 assert.throws(()=>readTicket(b,page),/BROWSER_READ_BLOCKED/);
});
test('second projection rejects raw values and unknown properties without echoing them',()=>{
 for(const key of ['value','rawHtml','accessibleValue','textContent','selection']){
  assert.throws(()=>projectSnapshot([{kind:'field',type:'password',label:'Password',sensitive:true,[key]:'SECRET_CANARY'}]),e=>e.message==='BROWSER_SNAPSHOT_INVALID');
 }
 const snapshot=projectSnapshot([{kind:'field',type:'password',label:'Password',sensitive:true},{kind:'text',text:'Visible safe text'}]);
 assert.equal(snapshot.untrusted_web_content,true);assert.equal(snapshot.instruction_authority,'none');
 assert.equal(readProjectedText(snapshot),'Password\nVisible safe text');
});
