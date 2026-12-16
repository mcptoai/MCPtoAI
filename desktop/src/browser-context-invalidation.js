'use strict';
// S1-B gizlilik 5F-C: Desktop → Agent tarayıcı bağlamı iptali (gönderici taraf).
//
// Yalnızca güvenilir Electron main sürecinde çalışır; renderer bu modüle erişemez. Mesaj mevcut
// özel Local Chat stdin/stdout JSONL kanalından gider (ağ dinleyicisi yok, relay yok).
// Agent iptali bitirince 'browser_context_invalidated' onayı yazar; onay bir bariyerdir.
//
// Fail-closed: yazma hatası (senkron ya da asenkron EPIPE) veya onay zaman aşımı alt süreci
// sonlandırır. 'terminated' sonucu ancak sürecin GERÇEKTEN çıktığı görülünce döner: önce
// SIGTERM, ek süre sonunda SIGKILL; o da doğrulanamazsa ok:false ('unconfirmed') döner ve
// bariyer tarayıcı işlemlerini engellemeye devam etmelidir. Her istek gönderildiği alt sürece
// bağlıdır; başka bir sürecin çıkışı onu tamamlamaz.
const crypto=require('crypto');
const REASONS=new Set(['takeover','browser_off','liveness_lost','session_closed','user_cleared']);
const exited=child=>child.exitCode!==null&&child.exitCode!==undefined||child.signalCode!==null&&child.signalCode!==undefined;
class AgentContextInvalidator{
  constructor({getChild,killChild,timeoutMs=5000,killGraceMs=2000,log=()=>{},randomId=()=>crypto.randomBytes(16).toString('hex'),...unknown}={}){
    if(Object.keys(unknown).length||typeof getChild!=='function'||typeof killChild!=='function')throw Error('BROWSER_INVALID_DEPENDENCY');
    this.getChild=getChild;this.killChild=killChild;this.timeoutMs=timeoutMs;this.killGraceMs=killGraceMs;this.log=log;this.randomId=randomId;
    this.pending=new Map();this.terminations=new Map();
  }
  // Sabit neden listesi; bilinmeyen neden 'user_cleared' olur (iptal yine yapılır).
  invalidate(reason){
    const why=REASONS.has(reason)?reason:'user_cleared';
    const child=this.getChild();
    // Yalnızca süreç yoksa ya da çıkışı doğrulanmışsa RAM bağlamı yoktur.
    if(!child||exited(child))return Promise.resolve({ok:true,reason:why,agent:'absent'});
    // Sonlandırılmakta olan süreç: sonuç, gerçek çıkışın doğrulanmasına bağlıdır.
    if(this.terminations.has(child))return this.terminations.get(child).then(r=>({...r,reason:why}));
    // Süreç yaşıyor ama kanal kullanılamıyor (stdin yok/kapalı): iptal iletilemez; kanalın
    // kapanması sürecin bittiğini kanıtlamaz, bu yüzden doğrulanmış sonlandırma uygulanır.
    if(!child.stdin||child.stdin.destroyed||child.stdin.writableEnded){
      this.log('browser_context_invalidate_channel_closed');
      return this.#terminate(child).then(r=>({...r,reason:why}));
    }
    const id=this.randomId();
    // Her istek TEK bir tamamlanma Promise'i (done) tutar. Onay, gerçek çıkış, zaman aşımı ve
    // yazma hatası yollarının hepsi aynı settle'ı çağırır; çağıran ve barrier() doğrudan done'ı
    // bekler (resolve sarma yok). settle birden fazla çağrılsa da ilk sonuç geçerlidir.
    let settle;const done=new Promise(r=>{settle=r});
    const item={settle,done,timer:null,reason:why,child};
    const fail=log=>{if(this.pending.get(id)!==item)return;this.pending.delete(id);clearTimeout(item.timer);this.log(log);this.#terminate(child).then(r=>settle({...r,reason:why}))};
    item.timer=setTimeout(()=>fail('browser_context_invalidate_timeout'),this.timeoutMs);
    item.timer.unref?.();
    this.pending.set(id,item);
    // Sonlandırmaya geçişte bariyer done'ı beklediğinden askıda kalmaz.
    try{child.stdin.write(JSON.stringify({type:'browser_context_invalidate',reason:why,scope:'all',request_id:id})+'\n',err=>{if(err)fail('browser_context_invalidate_write_failed')})}
    catch{fail('browser_context_invalidate_write_failed')}
    return done;
  }
  // stdout satırı bu modüle aitse true döner. Yalnızca satırı yazan sürece gönderilmiş isteği
  // tamamlar (eski sürecin geç satırı yeni sürecin isteğini tamamlayamaz).
  handleMessage(msg,child){
    if(!msg||msg.kind!=='browser_context_invalidated')return false;
    const id=typeof msg.request_id==='string'?msg.request_id:null;
    const item=id?this.pending.get(id):null;
    // Onay yalnızca isteğin gönderildiği süreçten gelirse geçerlidir (süreç argümanı zorunlu).
    if(item&&child&&item.child===child){this.pending.delete(id);clearTimeout(item.timer);item.settle({ok:true,reason:item.reason,agent:'acknowledged'})}
    return true;
  }
  // Bu alt süreç çıktı: yalnızca ona bağlı bekleyen iptaller tamamlanır (RAM bağlamı yok oldu).
  childGone(child){
    // Fail-closed: yalnızca çıkışı gerçekten doğrulanmış (exitCode/signalCode dolu) belirli bir
    // süreç için çalışır. Doğrulanmamış çağrı ne bekleyen istekleri ne de sonlandırma kaydını
    // değiştirir; tamamlanma ancak onay ya da gerçek çıkışla olur.
    if(!child||!exited(child))return;
    this.terminations.delete(child);
    for(const [id,item] of this.pending){if(item.child!==child)continue;clearTimeout(item.timer);item.settle({ok:true,reason:item.reason,agent:'absent'});this.pending.delete(id)}}
  // 5F-D: Agent'a tarayıcı işlemi iletilmeden önce beklenecek bariyer. Herhangi bir iptal
  // doğrulanamadıysa (ok:false) çağıran tarayıcı işlemini reddetmelidir.
  // Çağrı anındaki bekleyen isteklerin ve sürmekte olan sonlandırmaların tamamlanma
  // Promise'lerini bekler; her biri onay, gerçek çıkış ya da sonlandırma sonucuyla mutlaka biter.
  barrier(){return Promise.all([...[...this.pending.values()].map(item=>item.done),...this.terminations.values()]).then(rs=>({ok:rs.every(r=>r.ok!==false)}))}
  #terminate(child){
    if(this.terminations.has(child))return this.terminations.get(child);
    const p=new Promise(resolve=>{
      if(exited(child))return resolve({ok:true,agent:'terminated'});
      let done=false;const timers=[];
      const finish=r=>{if(done)return;done=true;for(const t of timers)clearTimeout(t);resolve(r)};
      // Çıkış ne zaman görülürse görülsün (doğrulanamadı sonucundan sonra bile) kayıt temizlenir:
      // eski RAM bağlamı artık yoktur; daha önce dönmüş ok:false sonucu geriye dönük değişmez,
      // sonraki barrier() çağrıları güncel durumu yansıtır.
      child.once?.('exit',()=>{finish({ok:true,agent:'terminated'});this.terminations.delete(child)});
      const kill=signal=>{try{this.killChild(child,signal)}catch{}};
      kill('SIGTERM');
      const t1=setTimeout(()=>{if(exited(child))return finish({ok:true,agent:'terminated'});this.log('browser_context_invalidate_sigkill');kill('SIGKILL');
        const t2=setTimeout(()=>{if(exited(child))return finish({ok:true,agent:'terminated'});this.log('browser_context_invalidate_unconfirmed');finish({ok:false,agent:'unconfirmed'})},this.killGraceMs);t2.unref?.();timers.push(t2)},this.killGraceMs);
      t1.unref?.();timers.push(t1);
    });
    this.terminations.set(child,p);
    p.then(r=>{if(r.ok)this.terminations.delete(child)});
    return p;
  }
}
module.exports={AgentContextInvalidator,REASONS};
