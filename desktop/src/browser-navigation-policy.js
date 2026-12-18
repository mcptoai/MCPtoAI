'use strict';
// S1-A: no model-facing navigation. Only typed/approved URL provenance may
// reach future S1-B and every redirect must pass this same policy.
const dns=require('node:dns').promises;
const net=require('node:net');
const BLOCKED_SUFFIXES=['.localhost','.local','.internal','.test','.invalid','.home.arpa','.onion'];
function publicIp(address){
  if(typeof address!=='string')return false;
  // Playwright Response.serverAddr() encloses IPv6 literals in square brackets.
  address=address.replace(/^\[|\]$/g,'');
  const type=net.isIP(address);
  if(type===4){
    // 192.0.0.0/24 (IETF protokol atamaları) ve 192.0.2.0/24 (TEST-NET-1) engellenir;
    // 192.0.x.0/16'nın geri kalanı (ör. IANA 192.0.43.8) gerçek public adrestir.
    const n=address.split('.').map(Number),[a,b,c]=n;
    if(a===0||a===10||a===127||a>=224||a===169&&b===254||a===172&&b>=16&&b<=31||a===192&&b===168||a===100&&b>=64&&b<=127||a===192&&b===0&&(c===0||c===2)||a===198&&b===18||a===198&&b===19||a===198&&b===51&&c===100||a===203&&b===0&&c===113||a===192&&b===88&&c===99||a>=240)return false;
    return true;
  }
  if(type===6){
    const a=new URL('http://['+address+']/').hostname.slice(1,-1).toLowerCase();
    // Restrict to IPv6 global unicast 2000::/3. Block documentation,
    // transition and protocol-assignment ranges even inside that block.
    if(!/^[23][0-9a-f]{3}:/.test(a))return false;
    const [first,second='0']=a.split(':');
    if(first==='2001'&&(parseInt(second||'0',16)<0x200||second==='db8')||first==='2002'||first==='3fff'&&parseInt(second||'0',16)<0x1000)return false;
    return true;
  }
  return false;
}
function parseHttps(value,manual){
  if(typeof value!=='string'||(!manual&&Buffer.byteLength(value,'utf8')>2048)||!value||/[\x00-\x20\x7f]/.test(value))throw Error('invalid_browser_url');
  let u;try{u=new URL(value)}catch{throw Error('invalid_browser_url')}
  if(u.protocol!=='https:'||u.username||u.password||(!manual&&u.hash)||u.port&&u.port!=='443'||!u.hostname)throw Error('browser_url_blocked');
  const host=u.hostname.toLowerCase().replace(/\.$/,'');
  if(host==='localhost'||BLOCKED_SUFFIXES.some(s=>host.endsWith(s))||host.includes('..')||host.startsWith('-'))throw Error('browser_url_blocked');
  if(net.isIP(host.replace(/^\[|\]$/g,''))&&!publicIp(host))throw Error('browser_network_blocked');
  return {href:u.href,origin:u.origin,host};
}
// Manual browsing changes URL shape only; the destination and proxy rules stay identical.
function parsedHttps(value){return parseHttps(value,false)}
function parsedManualHttps(value){return parseHttps(value,true)}
async function publicHttps(value,{lookup=dns.lookup}={}){
  const parsed=parsedHttps(value);
  if(!net.isIP(parsed.host.replace(/^\[|\]$/g,''))){
    let records;try{records=await lookup(parsed.host,{all:true,verbatim:true})}catch{throw Error('browser_dns_blocked')}
    if(!Array.isArray(records)||!records.length||records.some(r=>!publicIp(r.address)))throw Error('browser_dns_blocked');
  }
  return parsed;
}
function navigationRequest(request,{userUrls=new Map(),links=new Map(),approvedOrigins=new Set()}={}){
  if(!request||typeof request!=='object'||Array.isArray(request))throw Error('browser_navigation_denied');
  const keys=Object.keys(request);
  if(keys.length!==1)throw Error('browser_navigation_denied');
  if(keys[0]==='user_url_ref'&&typeof request.user_url_ref==='string'&&userUrls.has(request.user_url_ref))return userUrls.get(request.user_url_ref);
  if(keys[0]==='link_id'&&typeof request.link_id==='string'&&links.has(request.link_id))return links.get(request.link_id);
  if(keys[0]==='origin_root'&&typeof request.origin_root==='string'&&approvedOrigins.has(request.origin_root))return request.origin_root+'/';
  throw Error('browser_navigation_denied');
}
module.exports={publicIp,parsedHttps,parsedManualHttps,publicHttps,navigationRequest};
