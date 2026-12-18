'use strict';
// Staged S2 contract only: registration and execution remain disabled.
const SEMANTIC_TOOLS=new Set(['browser_focus','browser_scroll','browser_click','browser_type','browser_clear','browser_select']);
const exact=(obj,keys)=>Object.keys(obj).length===keys.length&&keys.every(key=>Object.hasOwn(obj,key));
const id=v=>typeof v==='string'&&v.length===48&&/^[a-f0-9]{48}$/.test(v);
function validSemanticArguments(tool,args){
 if(!SEMANTIC_TOOLS.has(tool)||!args||Object.getPrototypeOf(args)!==Object.prototype)return false;
 if(typeof args.session_id!=='string'||args.session_id.length!==32||!(/^[a-f0-9]{32}$/).test(args.session_id)||!Number.isSafeInteger(args.revision)||args.revision<0)return false;
 if(tool==='browser_scroll')return exact(args,['session_id','revision','direction','amount'])&&['up','down'].includes(args.direction)&&Number.isInteger(args.amount)&&args.amount>=1&&args.amount<=3;
 const base=['session_id','revision','element_id'];
 if(!id(args.element_id))return false;
 if(['browser_focus','browser_click','browser_clear'].includes(tool))return exact(args,base);
 if(tool==='browser_select')return exact(args,[...base,'option_id'])&&id(args.option_id);
 return exact(args,[...base,'text'])&&typeof args.text==='string'&&Buffer.byteLength(args.text,'utf8')>0&&Buffer.byteLength(args.text,'utf8')<=2048&&!/[\x00-\x1f\x7f-\x9f]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/u.test(args.text);
}
module.exports={SEMANTIC_TOOLS,validSemanticArguments};
