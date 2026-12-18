'use strict';
// Serialized into the page by the trusted main process. No caller-supplied code.
// Never read form values, selections, innerText, textContent, HTML or AX output.
function extractBrowserDocument(semanticKey=null){
  const records=[];let visited=0,remaining=12000,truncated=false;
  const seen=new WeakSet();
  const hiddenTags=new Set(['SCRIPT','STYLE','NOSCRIPT','TEMPLATE','HEAD','OBJECT','EMBED','SVG','CANVAS']);
  const fields=new Set(['INPUT','TEXTAREA','SELECT','OPTION']);
  const types=new Set(['password','text','email','tel','number','search','url','date','month','week','time','datetime-local','checkbox','radio','file','hidden','range','color','button','submit','reset','image']);
  const sensitiveTokens=new Set(['cc-number','cc-csc','one-time-code','current-password','new-password']);
  const attr=(el,k)=>el.getAttribute(k)||'';
  const bounded=s=>{const text=String(s||'').trim(),result=text.slice(0,Math.min(512,remaining));if(result.length<text.length)truncated=true;return result};
  const emit=r=>{if(records.length>=199){truncated=true;return}records.push(r);remaining-=String(r.label||r.text||'').length;};
  const editable=el=>el.hasAttribute('contenteditable')&&attr(el,'contenteditable').toLowerCase()!=='false'||['textbox','searchbox','combobox','spinbutton'].includes(attr(el,'role').toLowerCase());
  const field=el=>fields.has(el.tagName)||editable(el);
  const insideField=el=>{
    let current=el;
    while(current){
      if(current.nodeType===1&&field(current))return true;
      current=current.parentElement||current.getRootNode?.().host||null;
    }
    return false;
  };
  // Read only direct text nodes of associated labels, never a field subtree.
  const labelText=el=>{
    if(!el||insideField(el))return '';
    let text='';
    for(const child of el.childNodes){if(child.nodeType===3)text+=child.nodeValue||'';if(text.length>512)break}
    return bounded(text);
  };
  // Link metni: görünür alt düğümlerdeki metin düğümleri (span, b, em ...) toplanır; alan,
  // gizli öğe, kapalı shadow/custom element ve görünmeyen alt ağaç okunmaz. innerText/
  // textContent kullanılmaz. Böylece link alt ağacındaki metin yalnızca link kaydında çıkar.
  const linkText=el=>{
    let text='',budget=2000;
    const visit=node=>{
      if(text.length>512||--budget<0)return;
      if(node.nodeType===3){text+=(node.nodeValue||'')+' ';return}
      if(node.nodeType!==1)return;
      const tag=node.tagName;
      if(hiddenTags.has(tag)||tag==='IFRAME'||tag==='FRAME'||tag.includes('-')||field(node))return;
      if(node.hasAttribute('hidden')||attr(node,'aria-hidden')==='true')return;
      if(typeof node.checkVisibility==='function'&&!node.checkVisibility({checkOpacity:true,checkVisibilityCSS:true,contentVisibilityAuto:true}))return;
      for(const child of node.childNodes)visit(child);
    };
    if(!el||insideField(el))return '';
    for(const child of el.childNodes)visit(child);
    return bounded(text.replace(/\s+/g,' '));
  };
  const fieldLabel=el=>{
    const aria=bounded(attr(el,'aria-label'));if(aria)return aria;
    for(const label of el.labels||[]){const t=labelText(label);if(t)return t}
    const root=el.getRootNode();
    for(const id of attr(el,'aria-labelledby').split(/\s+/).slice(0,8)){
      if(!id)continue;const t=labelText(root.getElementById?.(id));if(t)return t;
    }
    return 'Form field';
  };
  // inLink: link alt ağacı. Görünür metin yalnızca link kaydında (projection filtresinden
  // geçerek) çıkar; iç içe span vb. metin ayrı 'text' kaydı olarak sızmaz.
  function walk(node,inLink=false){
    if(!node||seen.has(node))return;
    seen.add(node);
    if(++visited>20000)throw Error('BROWSER_SNAPSHOT_LIMIT');
    if(node.nodeType===3){
      if(inLink||insideField(node.parentElement||node.getRootNode?.().host))return;
      const text=bounded(node.nodeValue);
      if(text&&remaining>0)emit({kind:'text',role:'text',text});
      return;
    }
    if(node.nodeType===9||node.nodeType===11){for(const child of node.childNodes)walk(child,inLink);return;}
    if(node.nodeType!==1)return;
    const el=node,tag=el.tagName;
    if(hiddenTags.has(tag)||el.hasAttribute('hidden')||attr(el,'aria-hidden')==='true')return;
    if(tag==='IFRAME'||tag==='FRAME')return;
    if(typeof el.checkVisibility!=='function')throw Error('BROWSER_VISIBILITY_UNAVAILABLE');
    const visible=el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true,contentVisibilityAuto:true});
    if(!visible&&el.tagName!=='HTML'&&el.tagName!=='BODY')return;
    if(field(el)){
      const inputType=attr(el,'type').toLowerCase()||'text';
      const type=tag==='INPUT'?(types.has(inputType)?inputType:'text'):tag==='TEXTAREA'?'textarea':tag==='SELECT'||tag==='OPTION'?'select':'contenteditable';
      const tokens=attr(el,'autocomplete').toLowerCase().split(/\s+/);
      const label=fieldLabel(el);
      const sensitive=type==='password'||type==='contenteditable'||tokens.some(t=>sensitiveTokens.has(t)||t.startsWith('cc-exp'))||
        /otp|code|pin|cvv|cvc|security/i.test([attr(el,'name'),attr(el,'id'),label].join(' '))||
        attr(el,'maxlength')==='1'&&attr(el,'inputmode').toLowerCase()==='numeric';
      if(type!=='hidden')emit({kind:'field',type,label,sensitive});
      return;
    }
    if(tag==='A'&&!insideField(el)){
      let destination;
      try{const u=new URL(attr(el,'href'),document.baseURI);if(attr(el,'href')&&u.protocol==='https:'&&!u.username&&!u.password&&u.href.length<=2048)destination=u.href}catch{}
      const text=linkText(el);
      if(destination&&text&&remaining>0){emit({kind:'link',text,destination});for(const child of el.children)walk(child,true);return}
    }
    if(tag==='LABEL'){for(const child of el.children)walk(child,inLink);return;}
    if(el.shadowRoot){walk(el.shadowRoot,inLink);return;}
    // Unknown custom elements may host closed shadow DOM; omit their subtree.
    if(tag.includes('-'))return;
    for(const child of el.childNodes)walk(child,inLink);
  }
  walk(document);
  // Private isolated-world node registry. No DOM attributes or page-world globals.
  // Only collect conservative top-document candidates, never field values.
  if(semanticKey){
    const candidates=[];
    for(const el of document.querySelectorAll('button,input,textarea,select,a[href]')){
      if(candidates.length>=100)break;
      if(!el.checkVisibility?.({checkOpacity:true,checkVisibilityCSS:true,contentVisibilityAuto:true})||
         el.closest('[hidden],[inert],[aria-hidden="true"],[contenteditable]')||el.disabled)continue;
      const tag=el.tagName,type=String(el.getAttribute('type')||'').toLowerCase();
      if(tag==='INPUT'&&!['','text','search'].includes(type))continue;
      if(tag==='INPUT'||tag==='TEXTAREA'||tag==='SELECT'){
        const metadata=[el.getAttribute('name'),el.getAttribute('id'),el.getAttribute('autocomplete'),fieldLabel(el)].join(' ');
        if(/password|passcode|otp|code|pin|cvv|cvc|card|payment|captcha|token|secret|auth|security/i.test(metadata)||el.getAttribute('maxlength')==='1')continue;
      }
      const label=tag==='A'?'Link':tag==='BUTTON'?linkText(el):fieldLabel(el);
      if(!label)continue;
      candidates.push({el,label:label.slice(0,256),tag});
    }
    const registry=candidates.map(c=>c.el);
    for(let i=0;i<candidates.length&&records.length<199;i++){
      const c=candidates[i];
      if(c.tag!=='SELECT'||c.el.multiple)continue;
      for(const option of c.el.options){
        if(registry.length>=100||records.length>=198)break;
        if(option.matches(':disabled')||option.hidden||option.closest('[hidden],[inert],[aria-hidden="true"]'))continue;
        // Labels only, never the underlying option value or selection state.
        const label=bounded(option.label).slice(0,256);
        if(!label)continue;
        const index=registry.push(option)-1;
        emit({kind:'option',label,index,parent:i});
      }
    }
    // Replace the previous registry rather than retaining DOM objects indefinitely.
    if(typeof globalThis.__mcptoaiSemanticRegistry==='string'){
      const previous=globalThis[globalThis.__mcptoaiSemanticRegistry];
      previous?.observer?.disconnect();
      delete globalThis[globalThis.__mcptoaiSemanticRegistry];
    }
    // Fail closed on any DOM mutation after the snapshot. This also catches
    // changes to associated labels, option values, form targets and ancestors.
    // No mutation contents or field values leave this isolated world.
    const scope={nodes:registry,document,url:location.href,dirty:false,observer:null};
    scope.observer=new MutationObserver(()=>{scope.dirty=true});
    scope.observer.observe(document,{attributes:true,childList:true,characterData:true,subtree:true});
    Object.defineProperty(globalThis,semanticKey,{value:scope,configurable:true});
    globalThis.__mcptoaiSemanticRegistry=semanticKey;
    for(let i=0;i<candidates.length&&records.length<199;i++){
      const c=candidates[i];emit({kind:'element',label:c.label,tag:c.tag,index:i});
    }
  }
  if(truncated)records.push({kind:'truncated'});
  return records;
}
module.exports={extractBrowserDocument};
