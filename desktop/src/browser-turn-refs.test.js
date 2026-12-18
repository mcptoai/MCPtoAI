'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');const {TurnReferences}=require('./browser-turn-refs');
test('only explicit public HTTPS URL candidates, no credentials, query or fragment',()=>{const r=new TurnReferences();const refs=r.begin('a','open https://example.com/docs https://127.0.0.1/ https://example.com/?token=secret https://example.com/#secret https://user:pass@example.com/ http://example.com');assert.equal(refs.length,1);assert.deepEqual(Object.keys(refs[0]).sort(),['origin','ref']);assert.equal(r.resolve('a',refs[0].ref),'https://example.com/docs')});
test('references cannot cross turns and expire on cancellation or context invalidation',()=>{const r=new TurnReferences();const [a]=r.begin('a','https://example.com/');r.begin('b','https://example.org/');assert.equal(r.resolve('b',a.ref),null);r.end('a');assert.equal(r.resolve('a',a.ref),null);const [c]=r.begin('c','https://example.com/');r.clear();assert.equal(r.resolve('c',c.ref),null)});
test('bounded references and no duplicate turn replacement',()=>{const r=new TurnReferences();assert.equal(r.begin('a',Array.from({length:20},(_,i)=>'https://example.com/'+i).join(' ')).length,8);assert.throws(()=>r.begin('a','https://example.org/'),/LIMIT/)});

test('bare public domains and surrounding punctuation produce HTTPS references',()=>{
 const {userDestinations}=require('./browser-turn-refs');
 const cases=[
  ["example.com'a git",'https://example.com/'],
  ["bktyconsultancy.co.uk'ye git",'https://bktyconsultancy.co.uk/'],
  ['www.example.com/docs aç','https://www.example.com/docs'],
  ['(https://example.com)','https://example.com/'],
  ['https://example.com.','https://example.com/'],
  ['example.com,','https://example.com/'],
  ['https://example.com/docs','https://example.com/docs']
 ];
 for(const [input,expected] of cases)assert.deepEqual([...userDestinations(input).values()],[expected],input);
});

test('bare filenames, versions, addresses and email never grant navigation',()=>{
 const {userDestinations}=require('./browser-turn-refs');
 // .py/.js/.md are source/document extensions here; numeric versions/IPs and
 // single-label hosts or email addresses are not explicit public destinations.
 for(const input of ['agent.py','main.js','notes.md','v0.2.17','1.2.3.4','localhost','a@b.com','http://example.com'])
  assert.equal(userDestinations(input).size,0,input);
});

test('query and fragment URLs are refused with a value-free notice',()=>{
 const r=new TurnReferences();
 for(const input of ['https://example.com/?token=secret','example.com/docs#fragment']){
  assert.deepEqual(r.begin(input,input),[]);
  assert.equal(r.notice(input),'url_query_or_fragment');
 }
});
