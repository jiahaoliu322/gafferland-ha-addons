// 內容腳本:只跑在我們自己的實名認證審核頁(/kyc-review)。
// 審核頁按〔帶入戶政司查詢〕→ window.postMessage → 這裡驗來源與欄位形狀 → 轉給背景頁開戶政司分頁填欄位 → 把結果回給頁面。
// 這裡不讀戶政司頁面、不存任何資料;form 只活在這次處理的區域變數。
(function () {
  'use strict';

  // 讓審核頁知道有裝擴充功能(頁面據此決定顯示按鈕還是手動面板)
  document.documentElement.dataset.gflRisExt = chrome.runtime.getManifest().version;

  // 與 background.js 的 risCleanForm 同規則;回乾淨的六欄物件,或 null
  function cleanForm(f) {
    if (!f || typeof f !== 'object') return null;
    function inRange(v, re, lo, hi) {
      return typeof v === 'string' && re.test(v) && Number(v) >= lo && Number(v) <= hi;
    }
    if (typeof f.idnum !== 'string' || !/^[A-Z][12]\d{8}$/.test(f.idnum)) return null;
    if (!inRange(f.applyTWY, /^\d{2,3}$/, 94, 150)) return null;
    if (!inRange(f.applyMM, /^[1-9]\d?$/, 1, 12)) return null;
    if (!inRange(f.applyDD, /^[1-9]\d?$/, 1, 31)) return null;
    if (typeof f.siteId !== 'string' || !/^\d{5}$/.test(f.siteId)) return null;
    if (!inRange(f.applyReason, /^[1-3]$/, 1, 3)) return null;
    return { idnum: f.idnum, applyTWY: f.applyTWY, applyMM: f.applyMM, applyDD: f.applyDD, siteId: f.siteId, applyReason: f.applyReason };
  }

  function reply(reqId, ok, error) {
    const out = { source: 'gfl-ris-ext', type: 'ris-fill-result', reqId: reqId, ok: ok };
    if (!ok) out.error = error;
    window.postMessage(out, location.origin);
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window) return;
    if (event.origin !== location.origin) return;
    if (!/^\/kyc-review/.test(location.pathname)) return;
    const d = event.data;
    if (!d || typeof d !== 'object' || d.source !== 'gfl-kyc-review' || d.type !== 'ris-fill') return;
    // reqId 只收字串或數字(要原樣回給頁面對應);其他型別無法對應,不處理
    const reqId = d.reqId;
    if (typeof reqId !== 'string' && typeof reqId !== 'number') return;

    const form = cleanForm(d.form);
    if (!form) return reply(reqId, false, 'bad-form');

    try {
      chrome.runtime.sendMessage({ type: 'ris-fill', form: form }, function (resp) {
        const lastErr = chrome.runtime.lastError; // 讀掉,避免未檢查警告
        if (lastErr || !resp || typeof resp !== 'object') return reply(reqId, false, 'no-response');
        if (resp.ok === true) return reply(reqId, true);
        reply(reqId, false, typeof resp.error === 'string' ? resp.error : 'failed');
      });
    } catch (e) {
      reply(reqId, false, 'no-response');
    }
  });
})();
