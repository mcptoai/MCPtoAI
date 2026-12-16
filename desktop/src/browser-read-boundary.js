'use strict';
// S1-B source-only guard. No renderer/Agent IPC registration here.
// All model-facing operations must pass this gate before any browser access.
const READ_TOOLS=new Set(['browser_open','browser_navigate','browser_snapshot','browser_read_text','browser_tabs','browser_request_takeover','browser_close']);
const FUTURE_WRITES=new Set(['browser_click','browser_type','browser_upload_file']);
function modelBrowserGate(bridge,tool,args={}){
  if(bridge.closing)return 'BROWSER_DESKTOP_CLOSED';
  if(!READ_TOOLS.has(tool)&&!FUTURE_WRITES.has(tool))return 'BROWSER_TOOL_UNAVAILABLE';
  if(bridge.owner==='human')return tool==='browser_request_takeover'?'BROWSER_TAKEOVER_ACTIVE':'BROWSER_TAKEOVER_ACTIVE';
  if(FUTURE_WRITES.has(tool))return 'BROWSER_TOOL_UNAVAILABLE';
  if(tool==='browser_close')return null;
  if(tool==='browser_open')return bridge.context?'BROWSER_ALREADY_STARTED':null;
  if(!bridge.context||args.session_id!==bridge.sessionId)return 'BROWSER_SESSION_INVALID';
  if(!Number.isSafeInteger(args.revision)||args.revision!==bridge.revision)return 'BROWSER_REVISION_STALE';
  return null;
}
function readTicket(bridge,page){
  if(!bridge.mayReadPage(page))throw Error('BROWSER_READ_BLOCKED');
  return Object.freeze({session:bridge.sessionId,revision:bridge.revision,generation:bridge.generation,page});
}
function verifyReadTicket(bridge,ticket){
  return !!(ticket&&bridge.sessionId===ticket.session&&bridge.revision===ticket.revision&&bridge.generation===ticket.generation&&bridge.mayReadPage(ticket.page));
}
module.exports={modelBrowserGate,readTicket,verifyReadTicket};
