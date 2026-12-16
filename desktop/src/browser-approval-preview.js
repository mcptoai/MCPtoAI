'use strict';
// Website labels and requested text are untrusted, quoted, and rendered only in
// the native local dialog. Never serialize this preview to Activity or logs.
const safe=v=>JSON.stringify(String(v??'').replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c\u2028\u2029]/g,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0')));
function semanticPreview(request,details,origin){
 if(!details?.semantic||typeof origin!=='string'||!origin.startsWith('https://'))return null;
 const target=details.target;
 const lines=['Site: '+origin];
 if(request.tool==='browser_scroll')lines.push('Direction: '+request.arguments.direction+', amount: '+request.arguments.amount);
 else{
  if(!target||typeof target.label!=='string'||!target.label.trim()||!target.elementType)return null;
  lines.push('Target type: '+target.elementType,'Website label (untrusted): '+safe(target.label),'Element reference: '+request.arguments.element_id);
  if(request.tool==='browser_select'){
   if(typeof target.optionLabel!=='string'||!target.optionLabel.trim())return null;
   lines.push('Option (untrusted): '+safe(target.optionLabel));
  }
  if(request.tool==='browser_type')lines.push('Text to enter: '+safe(request.arguments.text));
 }
 lines.push('This action may send data or change the website. Verify the target in the dedicated browser. Approval is for this action only.');
 return lines.join('\n');
}
module.exports={semanticPreview};
