'use strict';
// S1-B gizlilik 5D: yerel sohbette tarayıcı kaynaklı (geçici) içeriğin kalıcılık kuralları.
// Saf fonksiyonlar: renderer (window.MCPtoAIChatPersistence) ve Node testleri (require) aynı
// kodu kullanır. Sahip kararları: sayfa içeriği ve tarayıcı kaynaklı cevap history, export,
// journal ve özette saklanmaz; arayüzde "kaydedilmedi" ibaresi gösterilir.
(function(root,factory){
  const api=factory();
  if(typeof module==='object'&&module.exports)module.exports=api;
  else root.MCPtoAIChatPersistence=api;
})(typeof self!=='undefined'?self:this,function(){
  // Agent 5B/5C: geçici olay persist:false veya ephemeral:true taşır.
  const isEphemeralEvent=e=>!!e&&typeof e==='object'&&(e.persist===false||e.ephemeral===true);
  // Kalıcı kayda giden mesajın tool_data'sı geçici işaret taşıyorsa reddedilir (ikinci katman).
  const isEphemeralMessage=m=>!!m&&typeof m==='object'&&(m.ephemeral===true||m.persist===false||isEphemeralEvent(m.tool_data));
  // History'de kalan tek iz: içeriksiz sabit bildirim (sayfa verisi, URL, origin yok).
  const BROWSER_NOTICE='Browser result shown only on this device and not saved.';
  const NOT_SAVED_LABEL='Not saved · used the local browser';
  // Sahip kararı 3: iptal sonrası ekranda kalan geçici cevabın notu (kalıcı değildir, yeniden başlatmada geri gelmez).
  const CONTEXT_ENDED_LABEL='Browser context ended';
  const NOTICE_TOOL_DATA=Object.freeze({browser_notice:true});
  // Yerel sohbet turunun kalıcılık planı. browserActive: önceki tur geçiciydi (Agent'ın RAM
  // bağlamı açık); bu durumda kullanıcının yeni mesajı da tarayıcı oturumunun parçasıdır.
  function planTurn({result,browserActive}){
    const events=Array.isArray(result?.events)?result.events:[];
    const ephemeral=result?.ephemeral===true||events.some(isEphemeralEvent);
    const saveableToolEvents=ephemeral?[]:events.filter(e=>e&&['tool_request','tool_result'].includes(e.type)&&!isEphemeralEvent(e));
    return Object.freeze({
      ephemeral,
      // Bağlam tur başında açıksa kullanıcı mesajı gönderimden önce kaydedilmez; tur geçici
      // çıkmazsa (bağlam arada iptal edildi) sırayı koruyarak cevaptan önce kaydedilir.
      saveUserBefore:!browserActive,
      saveUserAfter:!!browserActive&&!ephemeral,
      saveableToolEvents,
      saveAnswer:!ephemeral,
      // Geçici turda cevabın yerine yalnızca sabit bildirim kaydedilir ve bağlama girer.
      notice:ephemeral?{role:'assistant',content:BROWSER_NOTICE,tool_data:NOTICE_TOOL_DATA}:null,
      browserActiveAfter:ephemeral,
    });
  }
  // Export ve bağlam geri yükleme için savunma: geçici işaretli mesajlar düşer.
  const persistableMessages=messages=>(Array.isArray(messages)?messages:[]).filter(m=>!isEphemeralMessage(m));
  return Object.freeze({isEphemeralEvent,isEphemeralMessage,planTurn,persistableMessages,BROWSER_NOTICE,NOT_SAVED_LABEL,CONTEXT_ENDED_LABEL});
});
