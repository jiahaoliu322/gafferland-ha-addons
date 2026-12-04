// Gafferland eTag 瀏覽器版 — 背景 service worker(只接 chrome.*;邏輯在 agent-core.js)
// 平常不連遠通、不問站台:只有 popup「執行」會跑一輪(只做查詢與金額;收款憑證由員工到網站匯入遠通 PDF)。
// token 只存 chrome.storage.local,這裡不 log 任何憑證。
importScripts('agent-core.js');

const manifest = chrome.runtime.getManifest();
const core = GflAgentCore.createAgentCore({
  chrome,
  fetch: (url, init) => fetch(url, init),
  version: manifest.version,
  hostPatterns: manifest.host_permissions || [],
  // 單筆工作最長 4 分鐘:跑的期間定時呼叫一個便宜的 API,避免 service worker 閒置被收掉
  keepAlive: (() => {
    let h = null;
    return {
      start() {
        if (h === null) h = setInterval(() => chrome.runtime.getPlatformInfo(() => {}), 20000);
      },
      stop() {
        if (h !== null) {
          clearInterval(h);
          h = null;
        }
      },
    };
  })(),
  log: (...a) => console.log('[gfl-etag]', ...a),
});

// 一次性清理舊鍵:2.0.x 的 cfTab(留給人點驗證的分頁)、lastClearance(上次自動過驗證紀錄);2.1.x 的 pdfPending(憑證待補旗標)
chrome.runtime.onInstalled.addListener((details) => {
  chrome.storage.local.remove(['cfTab', 'lastClearance', 'pdfPending']);
  // 升級時再清舊版殘留:錯誤字樣(舊版憑證被擋的錯誤訊息)與上次執行(舊版字樣的 lastRun,2.3.0 起);全新安裝本來就沒有
  if (details && details.reason === 'update') chrome.storage.local.remove(['lastError', 'pendingError', 'lastRun']);
});
chrome.runtime.onStartup.addListener(() => {
  chrome.storage.local.remove(['cfTab', 'lastClearance', 'pdfPending']);
});

// ── ris-fill begin ─────────────────────────────────────────────────────────────
// 實名認證審核頁(admin／beta 的 /kyc-review)→ 開戶政司查詢頁、把六個欄位帶進去、游標放到驗證碼欄。
// 只填欄位:不碰驗證碼欄的值、不按送出、不讀頁面內容。form 只活在這次處理的區域變數,不存任何地方、不寫 log。
const RIS_PREFIX = 'https://www.ris.gov.tw/apply-idCard/app/idcard/IDCardReissue/';
const RIS_URL = RIS_PREFIX + 'main';
const RIS_SENDER_ORIGINS = ['https://admin.gafferland.com', 'https://beta.gafferland.com'];
const RIS_POLL_MS = 250;
const RIS_POLL_MAX = 80; // 80 × 250ms＝20 秒

// 與 ris-bridge.js 同規則(內容腳本與背景各驗一次);回乾淨的六欄物件,或 null
function risCleanForm(f) {
  if (!f || typeof f !== 'object') return null;
  const inRange = (v, re, lo, hi) => typeof v === 'string' && re.test(v) && Number(v) >= lo && Number(v) <= hi;
  if (typeof f.idnum !== 'string' || !/^[A-Z][12]\d{8}$/.test(f.idnum)) return null;
  if (!inRange(f.applyTWY, /^\d{2,3}$/, 94, 150)) return null;
  if (!inRange(f.applyMM, /^[1-9]\d?$/, 1, 12)) return null;
  if (!inRange(f.applyDD, /^[1-9]\d?$/, 1, 31)) return null;
  if (typeof f.siteId !== 'string' || !/^\d{5}$/.test(f.siteId)) return null;
  if (!inRange(f.applyReason, /^[1-3]$/, 1, 3)) return null;
  return { idnum: f.idnum, applyTWY: f.applyTWY, applyMM: f.applyMM, applyDD: f.applyDD, siteId: f.siteId, applyReason: f.applyReason };
}

function risSenderOk(sender) {
  try {
    if (!sender || sender.id !== chrome.runtime.id || !sender.tab || typeof sender.tab.url !== 'string') return false;
    const u = new URL(sender.tab.url);
    return RIS_SENDER_ORIGINS.includes(u.origin) && u.pathname.startsWith('/kyc-review');
  } catch (e) {
    return false;
  }
}

// 注入戶政司頁執行(自包含,不引用外部變數)。六個欄位都在、下拉都有該選項才填;任一不符＝page-changed 且一格都不動。
function gflRisFill(form, doc) {
  doc = doc || document;
  const win = doc.defaultView || window;
  const names = ['idnum', 'applyTWY', 'applyMM', 'applyDD', 'siteId', 'applyReason'];
  const els = {};
  for (const n of names) {
    const el = doc.getElementById(n);
    if (!el) return { ok: false, error: 'page-changed' };
    if (el.options && !Array.from(el.options).some((o) => o.value === form[n])) return { ok: false, error: 'page-changed' };
    els[n] = el;
  }
  const captcha = doc.getElementById('captchaInput_captcha');
  if (!captcha) return { ok: false, error: 'page-changed' };
  for (const n of names) {
    els[n].value = form[n];
    els[n].dispatchEvent(new win.Event('input', { bubbles: true }));
    els[n].dispatchEvent(new win.Event('change', { bubbles: true }));
  }
  if (typeof captcha.focus === 'function') captcha.focus();
  return { ok: true };
}

async function risWaitLoaded(tabId) {
  for (let i = 0; i < RIS_POLL_MAX; i++) {
    let t;
    try {
      t = await chrome.tabs.get(tabId);
    } catch (e) {
      return 'tab-closed';
    }
    if (t && t.status === 'complete') {
      if (typeof t.url === 'string' && t.url.startsWith(RIS_PREFIX)) return 'ok';
      if (t.url) return 'page-changed';
    }
    await new Promise((r) => setTimeout(r, RIS_POLL_MS));
  }
  return 'timeout';
}

async function risFill(form) {
  let tab;
  try {
    tab = await chrome.tabs.create({ url: RIS_URL, active: true });
  } catch (e) {
    return { ok: false, error: 'open-failed' };
  }
  if (!tab || typeof tab.id !== 'number') return { ok: false, error: 'open-failed' };
  const w = await risWaitLoaded(tab.id);
  if (w !== 'ok') return { ok: false, error: w };
  try {
    const res = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: gflRisFill, args: [form] });
    const r = res && res[0] && res[0].result;
    if (r && r.ok === true) return { ok: true };
    return { ok: false, error: r && r.error === 'page-changed' ? 'page-changed' : 'inject-failed' };
  } catch (e) {
    return { ok: false, error: 'inject-failed' };
  }
}

function handleRisFill(msg, sender, sendResponse) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  if (!risSenderOk(sender)) {
    sendResponse({ ok: false, error: 'bad-sender' });
    return false;
  }
  const form = risCleanForm(msg.form);
  if (!form) {
    sendResponse({ ok: false, error: 'bad-form' });
    return false;
  }
  risFill(form).then(
    (r) => sendResponse(r),
    () => sendResponse({ ok: false, error: 'inject-failed' })
  );
  return true;
}
// ── ris-fill end ───────────────────────────────────────────────────────────────

// popup:「執行」與開啟時的 peek(只心跳＋取統計);審核頁的 ris-fill 也走同一個 listener(上面的 handleRisFill)
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === 'ris-fill') return handleRisFill(msg, sender, sendResponse);
  if (!msg || (msg.type !== 'gfl-run-now' && msg.type !== 'gfl-peek')) return false;
  if (sender && sender.id !== chrome.runtime.id) return false;
  const p = msg.type === 'gfl-peek' ? core.peek() : core.run({ trigger: 'popup' });
  p.then(
    (r) => sendResponse({ ok: true, result: r }),
    () => sendResponse({ ok: false })
  );
  return true;
});
