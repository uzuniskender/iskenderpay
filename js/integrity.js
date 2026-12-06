// js/integrity.js — iskenderpay (v2.0 — WO-03 load-only)
// Veri onarim (mutation) helper'lari. WO-03: artik SAVE'de DEGIL, yalniz loadSecure'da
// BIR KEZ calisir (WO-01 karantina + WO-02 bypass-kapali save'de bozuk kayit olusmasini
// engelledi -> her-save onarimi gereksiz). Idempotent: 2. cagri no-op. normalizeBeforeSave
// ONARILAN kayit SAYISINI doner -> loadSecure >0 ise persist eder.
// Read-only sema validation: validate.js.

// Pays groupId tutarliligi: ayni groupId farkli isim tasiyorsa en sik ismi canonical
// sec, digerlerini ona normalize et. Side-effect: pay item'in name field'i mutate edilir.
function normalizeBeforeSave() {
  let _repaired = 0;
  // v8.179: window.pays'e sizan kredi taksitlerini temizle. idx alani SADECE
  // kredi taksitinde bulunur, normal pay'de asla. idx'li pay = duplike sizinti
  // (gercek taksit creds'te). v8.176 backfill'inden ONCE calismali ki backfill
  // bunlara fix_ groupId vermesin. Silent setter: invalidate+dirty, autoSave yok.
  try {
    const _arr = window.pays || [];
    const _kept = _arr.filter(p => p.idx === undefined);
    if (_kept.length !== _arr.length) {
      window.pays = _kept;
      _repaired += (_arr.length - _kept.length);
      console.log('[integrity] ' + (_arr.length - _kept.length) + ' sizan kredi taksiti (idx) pays temizlendi');
    }
  } catch(e) { console.warn('[integrity] idx-leak temizlik hatasi:', e); }

  try {
    const byGroup = {};
    (window.pays||[]).forEach(p => {
      if (!p.groupId) return;
      if (!byGroup[p.groupId]) byGroup[p.groupId] = [];
      byGroup[p.groupId].push(p);
    });
    Object.values(byGroup).forEach(entries => {
      if (entries.length <= 1) return;
      const names = entries.map(e => e.name);
      const freq = {};
      names.forEach(n => { freq[n] = (freq[n]||0)+1; });
      const canonical = Object.keys(freq).sort((a,b) => freq[b]-freq[a])[0];
      const allSame = names.every(n => n === canonical);
      if (!allSame) {
        entries.forEach(e => { e.name = canonical; });
        _repaired++;
        console.log('[integrity] GroupId', entries[0].groupId, '→ ad duzeltildi:', canonical);
      }
    });
  } catch(e) { console.warn('[integrity] normalize hatasi:', e); }

  // (A) paidItems dedupe: ayni paidId'ye sahip mukerrer kayitlari tekille (ilkini tut).
  // paidId yoksa atla (silme). Idempotent: ikinci cagrida mukerrer kalmadigi icin no-op.
  try {
    const items = window.paidItems;
    if (Array.isArray(items)) {
      const seen = new Set();
      let removed = 0;
      const deduped = items.filter(it => {
        if (!it || !it.paidId) return true; // paidId yoksa dokunma
        if (seen.has(it.paidId)) { removed++; return false; }
        seen.add(it.paidId);
        return true;
      });
      if (removed > 0) {
        window.paidItems = deduped;
        _repaired += removed;
        console.log('[integrity]', removed, 'mukerrer paidItem temizlendi');
      }
    }
  } catch(e) { console.warn('[integrity] paidItems dedupe hatasi:', e); }

  // (B) orphan reference temizligi: actLog entry'lerindeki personId/credId silinmis bir
  // kayda isaret ediyorsa o ALANI sil (entry'yi degil). Idempotent: kirik referans
  // kaldigi surece silinir, sonraki cagrida alan yoksa no-op.
  try {
    const log = window.actLog;
    if (Array.isArray(log)) {
      const personIds = new Set((window.persons||[]).map(p => p && p.id).filter(Boolean));
      const credIds = new Set((window.creds||[]).map(c => c && c.id).filter(Boolean));
      let fixed = 0;
      log.forEach(e => {
        if (!e) return;
        if (e.personId && !personIds.has(e.personId)) { delete e.personId; fixed++; }
        if (e.credId && !credIds.has(e.credId)) { delete e.credId; fixed++; }
      });
      if (fixed > 0) { _repaired += fixed; console.log('[integrity]', fixed, 'kirik actLog referansi temizlendi'); }
    }
  } catch(e) { console.warn('[integrity] orphan temizlik hatasi:', e); }

  // v8.176: id/groupId'siz (zombi) pay kayitlarini onar. id yoksa pay silinemez,
  // eslesmez ve rawKey 'pay_NaN'de birlesir (coklu zombi tek hayalet satira cokerdi).
  // Floor cakismasini onlemek icin id'ye seq offset eklenir. Idempotent.
  try {
    let _bf = 0, _seq = 0;
    (window.pays || []).forEach(p => {
      let t = false;
      if (p.id == null)  { p.id = Date.now() + (_seq++) + Math.random(); t = true; }
      if (!p.groupId)    { p.groupId = 'fix_' + Date.now() + '_' + (_seq++) + '_' + Math.random().toString(36).slice(2,6); t = true; }
      if (t) _bf++;
    });
    if (_bf) { _repaired += _bf; console.log('[integrity] ' + _bf + ' eksik pay id/groupId backfill edildi'); }
  } catch(e) { console.warn('[integrity] pay backfill hatasi:', e); }
  // v8.251: yapılandırılmış kredide ESKİ plana yazılmış ödeme hareketi yeni planın aynı sıradaki taksitine bağlı kalmış
  // olabilir (v8.250 ve öncesi yapılandırma hareketi dondurmuyordu). Yapılandırmadan ÖNCE yazılmış her hareketin kalem bağı
  // koparılır (kural Hesap.dondurKrediHareketleri ile aynı; bu dosya içe aktarım almaz). Ödeme kaydı ve tutarı aynen kalır.
  // Idempotent: bağı kopmuş harekette cid null olduğu için ikinci çağrı no-op.
  try {
    const log = window.actLog;
    if (Array.isArray(log)) {
      const yap = new Map();
      (window.creds || []).forEach(c => { if (c && c.restructuredAt) yap.set(String(c.id), c.restructuredAt); });
      let don = 0;
      if (yap.size) log.forEach(e => {
        const r = e && e.hareket && e.hareket.ref;
        if (!r || r.k !== 'cred' || r.cid == null) return;
        const iso = yap.get(String(r.cid));
        if (!iso || !e.at || !(String(e.at) < String(iso))) return;
        e.hareket = { ...e.hareket, ref: { k: 'cred', cid: null, ii: null }, _restructuredFrom: r.cid, _restructAt: iso, _eskiIi: r.ii };
        don++;
      });
      if (don) { _repaired += don; console.log('[integrity] ' + don + ' eski plan odeme hareketi donduruldu (yapilandirilmis kredi)'); }
    }
  } catch(e) { console.warn('[integrity] hareket dondurma hatasi:', e); }
  return _repaired;
}

window.normalizeBeforeSave = normalizeBeforeSave;
