'use strict';const {test}=require('node:test');const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');const activity=require('./browser-security-activity');
test('browser security event stores only HTTPS origin; never path, query or page content; clears',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcptoai-audit-'));try{
  const entry=activity.record(root,{origin:'https://example.com',at:'2026-11-23T21:00:00Z',text:'SECRET',url:'https://example.com/?token=SECRET'});
  assert.equal(entry.target_display,'https://example.com');assert.equal(entry.phase,'failed');
  const raw=fs.readFileSync(path.join(root,'browser-security-activity.jsonl'),'utf8');assert.doesNotMatch(raw,/SECRET|token=|text/);
  assert.equal(activity.read(root).length,1);activity.clear(root);assert.equal(activity.read(root).length,0)
 }finally{fs.rmSync(root,{recursive:true,force:true})}
});

test('Desktop shutdown is recorded as BROWSER_DESKTOP_CLOSED without page data',()=>{const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcptoai-audit-'));try{activity.record(root,{reason:'BROWSER_DESKTOP_CLOSED',action:'interrupted',origin:'unknown',at:new Date().toISOString()});const rows=activity.read(root);assert.equal(rows[0].summary,'BROWSER_DESKTOP_CLOSED');assert.equal(rows[0].target_display,'unknown')}finally{fs.rmSync(root,{recursive:true,force:true})}});

test('success Activity records only allowlisted transitions and no sensitive values',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcptoai-success-'));try{
  const names=['BROWSER_TAKEOVER_SUCCESS','BROWSER_HANDBACK_SUCCESS','BROWSER_SITE_SESSION_CLEARED','BROWSER_PROFILE_CLEARED'];
  for(const name of names)activity.record(root,{reason:name,at:new Date().toISOString(),origin:'https://secret.example/?token=LEAK',text:'LEAK'});
  assert.deepEqual(activity.read(root).map(x=>x.summary),names);
  assert.ok(activity.read(root).every(x=>x.phase==='completed'&&x.target_display==='unknown'));
  assert.doesNotMatch(fs.readFileSync(path.join(root,'browser-security-activity.jsonl'),'utf8'),/LEAK|secret.example|token=/);
  assert.throws(()=>activity.record(root,{reason:'BROWSER_UNSAFE_FAKE'}),/invalid_browser_activity_reason/);
 }finally{fs.rmSync(root,{recursive:true,force:true})}
});

test('browser Activity follows device recording preference',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcptoai-activity-off-'));try{
 fs.writeFileSync(path.join(root,'settings.json'),JSON.stringify({activity_recording_enabled:false}));
 assert.equal(activity.record(root,{reason:'BROWSER_TAKEOVER_SUCCESS',at:new Date().toISOString()}),null);
 assert.deepEqual(activity.read(root),[]);
 assert.equal(fs.existsSync(path.join(root,'browser-security-activity.jsonl')),false);
 }finally{fs.rmSync(root,{recursive:true,force:true})}
});

test('network blocks are audited separately from navigation without URL data',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcptoai-egress-activity-'));
 try{
  activity.record(root,{action:'egress',reason:'BROWSER_DESTINATION_BLOCKED',origin:'https://secret.example',at:new Date().toISOString()});
  const [row]=activity.read(root);
  assert.equal(row.tool_name,'browser_network');assert.equal(row.target_type,'network');
  assert.equal(row.target_display,'unknown');assert.equal(row.permission_decision,'denied');
  assert.doesNotMatch(fs.readFileSync(path.join(root,'browser-security-activity.jsonl'),'utf8'),/secret.example|LEAK/);
 }finally{fs.rmSync(root,{recursive:true,force:true})}
});
