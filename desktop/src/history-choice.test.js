'use strict';
// Geçmiş tercihi ilk açılış akışı: karar tablosu (saf fonksiyon) + main/preload/renderer/index bağlantısı.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const choice=require('./history-choice');
const read=name=>fs.readFileSync(path.join(__dirname,name),'utf8');

test('decision table: corrupt warns, missing/invalid choice asks once when paired, explicit choice is silent',()=>{
  assert.equal(choice.plan({corrupt:true,needs_choice:false,paired:true}),'corrupt');
  assert.equal(choice.plan({corrupt:true,needs_choice:true,paired:false}),'corrupt','corrupt never asks for a choice');
  assert.equal(choice.plan({corrupt:false,needs_choice:true,paired:true}),'choose');
  assert.equal(choice.plan({corrupt:false,needs_choice:true,paired:false}),'none','cloud needs a paired device; stays local');
  assert.equal(choice.plan({corrupt:false,needs_choice:false,paired:true,provider:'mcptoai'}),'none');
  assert.equal(choice.plan({corrupt:false,needs_choice:false,paired:true,provider:'local'}),'none');
  for(const bad of [null,undefined,'x',{needs_choice:'true',paired:true},{corrupt:'yes'}])assert.equal(choice.plan(bad),'none');
});

test('copy explains where cloud history lives and that it stays local until chosen',()=>{
  assert.match(choice.COPY.chooseBody,/MCPtoAI servers/);
  assert.match(choice.COPY.chooseBody,/Until you choose, history stays on this device/);
  assert.match(choice.COPY.corruptBody,/backup/);
});

test('main reports needs_choice and corrupt; invalid or missing values stay local',()=>{
  const main=read('main.js');
  assert.match(main,/needs_choice:!st\.corrupt&&!\['mcptoai','local'\]\.includes\(c\.history_provider\)/);
  assert.match(main,/provider=c\.history_provider==='mcptoai'\?'mcptoai':'local'/);
  assert.match(main,/ipcMain\.handle\('settings:reset-corrupt'/);
});

test('preload, index and renderer are wired; the prompt has no default choice',()=>{
  const preload=read('preload.js'),index=read('index.html'),renderer=read('renderer.js');
  assert.match(preload,/resetCorruptSettings:\(\)=>ipcRenderer\.invoke\('settings:reset-corrupt'\)/);
  assert.ok(index.indexOf('<script src="history-choice.js">')>=0&&index.indexOf('<script src="history-choice.js">')<index.indexOf('<script src="renderer.js">'));
  assert.match(renderer,/renderHistoryStorage\(\)\.then\(maybeAskHistoryChoice\)/);
  const modal=renderer.slice(renderer.indexOf('function showHistoryChoice'),renderer.indexOf('function showSettingsCorrupt'));
  assert.ok(modal.length>0);
  assert.doesNotMatch(modal,/className='accent'|autofocus|\.focus\(\)/,'neither option is pre-selected or highlighted');
  assert.match(modal,/setHistoryStorage\(next\)|changeHistoryStorage\(/);
});
