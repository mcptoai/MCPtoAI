'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');
const {publicIp,parsedHttps,publicHttps,navigationRequest}=require('./browser-navigation-policy');
test('reject private localhost linklocal IPv4 IPv6 and invalid schemes',()=>{
 for(const ip of ['127.0.0.1','10.0.0.1','172.16.0.1','192.168.1.9','169.254.169.254','100.100.100.200','192.0.2.1','198.51.100.2','203.0.113.1','0.0.0.0','::1','fe80::1','fd00::1','2::1','3::1','2001:0000::1','2001:db8::1','2002::1','3fff::1','::ffff:127.0.0.1'])assert.equal(publicIp(ip),false,ip);
 assert.equal(publicIp('1.1.1.1'),true);assert.equal(publicIp('[2606:4700:10::6814:179a]'),true);assert.equal(publicIp('[2001:4860:4826:7700::]'),true);assert.equal(publicIp('[::1]'),false);
 for(const url of ['http://example.com','https://localhost','https://127.0.0.1','https://192.168.1.8','https://example.com:8080','https://example.com/#secret','https://me:pass@example.com/','https://internal.local'])assert.throws(()=>parsedHttps(url),url)
});
test('DNS mixed public/private answer fails closed',async()=>{
 await assert.rejects(publicHttps('https://example.com',{lookup:async()=>[{address:'1.1.1.1'},{address:'10.0.0.4'}]}),/browser_dns_blocked/);
 const p=await publicHttps('https://example.com/a',{lookup:async()=>[{address:'1.1.1.1'}]});assert.equal(p.origin,'https://example.com');
});
test('navigation accepts exactly user-message URL ref, snapshot link ID, approved origin root; never arbitrary URL/search',()=>{
 const ctx={userUrls:new Map([['user:msg1:20-35','https://example.com/user-supplied']]),links:new Map([['opaque-link','https://example.com/visible']]),approvedOrigins:new Set(['https://example.com'])};
 assert.equal(navigationRequest({user_url_ref:'user:msg1:20-35'},ctx),'https://example.com/user-supplied');
 assert.equal(navigationRequest({link_id:'opaque-link'},ctx),'https://example.com/visible');
 assert.equal(navigationRequest({origin_root:'https://example.com'},ctx),'https://example.com/');
 for(const r of [{url:'https://evil.example/?d=secret'},{search:'user data'},{link_id:'made-up'},{origin_root:'https://evil.example'},{origin_root:'https://example.com',query:'secret'}])assert.throws(()=>navigationRequest(r,ctx),/browser_navigation_denied/);
});

for(const [range,addresses] of [
 ['64:ff9b::/96',['64:ff9b::','64:ff9b::7f00:1','64:ff9b::ffff:ffff']],
 ['64:ff9b:1::/48',['64:ff9b:1::','64:ff9b:1:abcd::1','64:ff9b:1:ffff:ffff:ffff:ffff:ffff']],
 ['2002::/16',['2002::','2002:7f00:1::1','2002:ffff:ffff:ffff:ffff:ffff:ffff:ffff']],
 ['2001::/32',['2001::','2001:0:abcd::1','2001:0:ffff:ffff:ffff:ffff:ffff:ffff']],
 ['::ffff:0:0/96',['::ffff:0:0','::ffff:127.0.0.1','::ffff:ffff:ffff']],
 ['::/96',['::','::127.0.0.1','::ffff:ffff']],
 ['2001:db8::/32',['2001:db8::','2001:0db8:abcd::1','2001:db8:ffff:ffff:ffff:ffff:ffff:ffff']]
])test('IPv6 excluded range '+range,async()=>{
 const {pinnedDestination}=require('./browser-egress-proxy');
 for(const ip of addresses){assert.equal(publicIp(ip),false,ip);await assert.rejects(pinnedDestination('['+ip+']:443',true))}
 await assert.rejects(pinnedDestination('example.com:443',true,async()=>addresses.map(address=>({address,family:6}))));
});
test('192.0.0.0/24 and TEST-NET-1 are blocked but the rest of 192.0/16 is public',()=>{
 for(const ip of ['192.0.0.1','192.0.0.170','192.0.2.1','192.0.2.255'])assert.equal(publicIp(ip),false,ip);
 for(const ip of ['192.0.43.8','192.0.32.8','192.0.1.1','192.0.3.1'])assert.equal(publicIp(ip),true,ip);
});
