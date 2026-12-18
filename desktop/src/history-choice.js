'use strict';
// Geçmiş tercihi ve bozuk ayar dosyası için ilk açılış kararı (saf fonksiyon). Renderer
// (window.MCPtoAIHistoryChoice) ve Node testleri (require) aynı kodu kullanır.
// Sahip kararı (2026-12-12): açık ve geçerli bir seçim yoksa geçmiş yerelde kalır ve kullanıcıya bir
// kez sorulur; bozuk ayar dosyasında soru sorulmaz, uyarı ve onaylı "ayarları sıfırla" gösterilir.
(function(root,factory){
  const api=factory();
  if(typeof module==='object'&&module.exports)module.exports=api;
  else root.MCPtoAIHistoryChoice=api;
})(typeof self!=='undefined'?self:this,function(){
  // Dönüş: 'corrupt' (uyarı + sıfırlama teklifi), 'choose' (bir kez seçim sor) ya da 'none'.
  function plan(state){
    const s=state&&typeof state==='object'?state:{};
    if(s.corrupt===true)return 'corrupt';
    // Cloud geçmiş eşleştirilmiş bir cihaz gerektirir; eşleştirme yokken soru ertelenir (yerel kalır).
    if(s.needs_choice===true&&s.paired===true)return 'choose';
    return 'none';
  }
  const COPY=Object.freeze({
    chooseTitle:'Where should conversation history be stored?',
    chooseBody:'MCPtoAI Cloud keeps conversation history on MCPtoAI servers so it is available on the web and your other devices. Conversations already stored in MCPtoAI Cloud are shown only if you choose MCPtoAI Cloud. "This device only" keeps history on this computer. Until you choose, history stays on this device.',
    cloud:'MCPtoAI Cloud',
    local:'This device only',
    later:'Decide later',
    corruptTitle:'Settings file could not be read',
    corruptBody:'MCPtoAI could not read its settings file, so settings cannot be changed and conversation history stays on this device. "Reset settings" keeps the unreadable file as a backup next to it and starts with default settings.',
    reset:'Reset settings',
    notNow:'Not now',
    resetDoneTitle:'Settings reset',
    resetDoneBody:'A backup of the unreadable settings file was kept. Please review your settings.'
  });
  return Object.freeze({plan,COPY});
});
