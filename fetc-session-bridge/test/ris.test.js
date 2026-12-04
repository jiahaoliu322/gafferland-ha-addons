'use strict';
// b4(KYC-RIS):審核頁 → 擴充功能 → 戶政司查詢頁「只幫忙帶入欄位」。
// ris-bridge.js(內容腳本)與 background.js 的 ris-fill 段;全部合成資料、假 chrome、假 DOM,不連任何外部網站。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { makeFakeChrome, AGENT } = require('./helpers/fake-chrome');

const ROOT = path.join(__dirname, '..');
const BRIDGE_SRC = fs.readFileSync(path.join(ROOT, 'ris-bridge.js'), 'utf8');
const BG_SRC = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
const RIS_PREFIX = 'https://www.ris.gov.tw/apply-idCard/app/idcard/IDCardReissue/';
const RIS_URL = RIS_PREFIX + 'main';
const plain = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const flush = async () => { for (let i = 0; i < 400; i++) await new Promise((r) => setImmediate(r)); };

const GOOD = { idnum: 'A123456789', applyTWY: '110', applyMM: '5', applyDD: '3', siteId: '63000', applyReason: '3' };

// ── 假 DOM:六個欄位＋驗證碼欄;點擊／送出／動驗證碼值＝直接丟錯 ─────────────────
function makeDoc(opts) {
  const o = opts || {};
  const events = [];
  const touched = [];
  class Ev { constructor(type, init) { this.type = type; this.bubbles = !!(init && init.bubbles); } }
  const opt = (...vs) => vs.map((v) => ({ value: v }));
  const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => String(a + i));
  const els = {};
  function mk(id, options) {
    let value = '';
    const el = {
      id,
      get value() { return value; },
      set value(v) { touched.push(id); value = v; },
      dispatchEvent(e) { events.push({ id, type: e.type, bubbles: e.bubbles, value }); return true; },
      click() { throw new Error('不得 click'); },
      submit() { throw new Error('不得 submit'); },
    };
    if (options) el.options = opt(...options);
    els[id] = el;
    return el;
  }
  mk('idnum');
  mk('applyTWY', ['', ...range(94, 115)]);
  mk('applyMM', ['', ...range(1, 12)]);
  mk('applyDD', ['', ...range(1, 31)]);
  mk('siteId', ['', '10001', '63000', '09007', '68000']);
  mk('applyReason', ['0', '1', '2', '3']);
  const cap = {
    id: 'captchaInput_captcha',
    focused: 0,
    get value() { throw new Error('不得讀驗證碼欄的值'); },
    set value(v) { throw new Error('不得寫驗證碼欄的值'); },
    focus() { this.focused++; },
    dispatchEvent() { throw new Error('不得對驗證碼欄發事件'); },
    click() { throw new Error('不得 click'); },
  };
  els.captchaInput_captcha = cap;
  for (const id of o.missing || []) delete els[id];
  if (o.dropOption) els[o.dropOption.id].options = els[o.dropOption.id].options.filter((x) => x.value !== o.dropOption.value);
  const doc = { defaultView: { Event: Ev }, getElementById: (id) => els[id] || null };
  return { doc, els, events, touched, cap };
}

// ── 載入 background.js(vm＋假 chrome;scripting 換成直接對假 DOM 執行注入函式)────────────────
function loadBg(o) {
  const opts = o || {};
  const fake = makeFakeChrome({ agent: AGENT });
  const dom = makeDoc(opts.dom);
  const injected = [];
  fake.chrome.scripting.executeScript = async (inj) => {
    injected.push({ target: inj.target, hasFunc: typeof inj.func === 'function', args: plain(inj.args) });
    if (opts.injectThrows) throw new Error('no host permission');
    return [{ result: inj.func(...(inj.args || [])) }];
  };
  if (opts.tab) fake.chrome.tabs.get = async () => opts.tab();
  const ctx = {
    chrome: fake.chrome,
    console: { log() {} },
    URL,
    setInterval,
    clearInterval,
    setTimeout: (fn) => setImmediate(fn), // 輪詢間隔不真的等
    document: dom.doc,
    fetch: async () => { throw new Error('background 不該 fetch'); },
    importScripts(f) {
      assert.equal(f, 'agent-core.js');
      ctx.GflAgentCore = { createAgentCore: () => ({ run: async () => ({}), peek: async () => ({}), clearPairing: async () => {} }) };
    },
  };
  vm.createContext(ctx);
  vm.runInContext(BG_SRC, ctx);
  return { ...fake, dom, injected, id: fake.chrome.runtime.id };
}

function sendRis(b, msg, sender) {
  const got = [];
  const ret = b.chrome.runtime.onMessage.fire(msg, sender, (r) => got.push(plain(r)));
  return { ret, got };
}
const goodSender = (b, url) => ({ id: b.id, tab: { id: 7, url: url || 'https://admin.gafferland.com/kyc-review' } });

// ── 載入 ris-bridge.js(vm＋假 window／document／location／chrome)───────────────
function loadBridge(opts) {
  const o = opts || {};
  const listeners = [];
  const posted = [];
  const sent = [];
  const win = {
    addEventListener: (t, fn) => { if (t === 'message') listeners.push(fn); },
    postMessage: (data, origin) => posted.push({ data: plain(data), origin }),
  };
  const ctx = {
    window: win,
    document: { documentElement: { dataset: {} } },
    location: { origin: o.origin || 'https://admin.gafferland.com', pathname: o.pathname || '/kyc-review' },
    chrome: {
      runtime: {
        lastError: undefined,
        getManifest: () => ({ version: '2.4.0' }),
        sendMessage(msg, cb) {
          sent.push(plain(msg));
          if (o.sendThrows) throw new Error('Extension context invalidated');
          if (o.noReply) return;
          setImmediate(() => {
            ctx.chrome.runtime.lastError = o.lastError;
            cb(o.reply === undefined ? { ok: true } : o.reply);
            ctx.chrome.runtime.lastError = undefined;
          });
        },
      },
    },
  };
  vm.createContext(ctx);
  vm.runInContext(BRIDGE_SRC, ctx);
  const dispatch = (data, extra) => {
    for (const fn of listeners) fn({ source: win, origin: ctx.location.origin, data, ...extra });
  };
  return { ctx, win, listeners, posted, sent, dispatch };
}
const REQ = (extra) => ({ source: 'gfl-kyc-review', type: 'ris-fill', reqId: 'r1', form: { ...GOOD }, ...extra });

// ───────────────────────────── ris-bridge.js ─────────────────────────────

test('bridge:載入時設 dataset.gflRisExt＝manifest 版本、只掛一個 message listener', () => {
  const b = loadBridge();
  assert.equal(b.ctx.document.documentElement.dataset.gflRisExt, '2.4.0');
  assert.equal(b.listeners.length, 1);
});

test('bridge:合格訊息 → 轉 {type:ris-fill, form} 給背景 → 以 §4 格式回頁面(同一個 reqId、targetOrigin＝本頁 origin)', async () => {
  const b = loadBridge();
  b.dispatch(REQ({ reqId: 'req-9' }));
  await flush();
  assert.deepEqual(b.sent, [{ type: 'ris-fill', form: GOOD }]);
  assert.deepEqual(b.posted, [{ data: { source: 'gfl-ris-ext', type: 'ris-fill-result', reqId: 'req-9', ok: true }, origin: 'https://admin.gafferland.com' }]);
});

test('bridge:背景回錯誤 → ok:false 帶 error;背景沒回或 lastError → no-response;sendMessage 丟錯 → no-response', async () => {
  let b = loadBridge({ reply: { ok: false, error: 'page-changed' } });
  b.dispatch(REQ());
  await flush();
  assert.deepEqual(b.posted[0].data, { source: 'gfl-ris-ext', type: 'ris-fill-result', reqId: 'r1', ok: false, error: 'page-changed' });
  b = loadBridge({ lastError: { message: 'x' }, reply: undefined });
  b.dispatch(REQ());
  await flush();
  assert.equal(b.posted[0].data.error, 'no-response');
  b = loadBridge({ reply: null });
  b.dispatch(REQ());
  await flush();
  assert.equal(b.posted[0].data.error, 'no-response');
  b = loadBridge({ sendThrows: true });
  b.dispatch(REQ());
  await flush();
  assert.equal(b.posted[0].data.error, 'no-response');
});

test('bridge 來源檢查:event.source 不是本頁 window、origin 不符、路徑不是 /kyc-review、source／type 不對 → 一律不處理(不轉發、不回覆)', async () => {
  const b = loadBridge();
  b.dispatch(REQ(), { source: { other: 1 } });
  b.dispatch(REQ(), { source: null });
  b.dispatch(REQ(), { origin: 'https://evil.example' });
  b.dispatch(REQ({ source: 'someone-else' }));
  b.dispatch(REQ({ type: 'ris-fill-result' }));
  b.dispatch(REQ({ reqId: undefined }));
  b.dispatch(REQ({ reqId: { a: 1 } }));
  b.dispatch(null);
  b.dispatch('ris-fill');
  await flush();
  assert.deepEqual(b.sent, []);
  assert.deepEqual(b.posted, []);
  const other = loadBridge({ pathname: '/admin' });
  other.dispatch(REQ());
  await flush();
  assert.deepEqual(other.sent, []);
  assert.deepEqual(other.posted, []);
  const beta = loadBridge({ origin: 'https://beta.gafferland.com', pathname: '/kyc-review' });
  beta.dispatch(REQ());
  await flush();
  assert.equal(beta.posted[0].origin, 'https://beta.gafferland.com');
});

const BAD_FORMS = [
  ['缺 form', undefined],
  ['form 不是物件', 'A123456789'],
  ['idnum 小寫', { ...GOOD, idnum: 'a123456789' }],
  ['idnum 居留證(第二碼 8)', { ...GOOD, idnum: 'A823456789' }],
  ['idnum 太短', { ...GOOD, idnum: 'A12345678' }],
  ['idnum 非字串', { ...GOOD, idnum: 123456789 }],
  ['TWY 93', { ...GOOD, applyTWY: '93' }],
  ['TWY 151', { ...GOOD, applyTWY: '151' }],
  ['TWY 數字型別', { ...GOOD, applyTWY: 110 }],
  ['TWY 空', { ...GOOD, applyTWY: '' }],
  ['MM 0', { ...GOOD, applyMM: '0' }],
  ['MM 13', { ...GOOD, applyMM: '13' }],
  ['MM 補零', { ...GOOD, applyMM: '05' }],
  ['DD 0', { ...GOOD, applyDD: '0' }],
  ['DD 32', { ...GOOD, applyDD: '32' }],
  ['siteId 4 碼', { ...GOOD, siteId: '6300' }],
  ['siteId 含字母', { ...GOOD, siteId: '63a00' }],
  ['siteId 去前導零', { ...GOOD, siteId: '9007' }],
  ['reason 0', { ...GOOD, applyReason: '0' }],
  ['reason 4', { ...GOOD, applyReason: '4' }],
  ['reason 12', { ...GOOD, applyReason: '12' }],
];

test('form 形狀驗證:bridge 回 bad-form 且不轉給背景;background 也各自拒絕(bad-form)', async () => {
  const b = loadBridge();
  for (const [name, form] of BAD_FORMS) {
    b.dispatch(REQ({ form, reqId: name }));
    await flush();
    const r = b.posted.find((p) => p.data.reqId === name);
    assert.ok(r, name);
    assert.deepEqual(r.data, { source: 'gfl-ris-ext', type: 'ris-fill-result', reqId: name, ok: false, error: 'bad-form' }, name);
  }
  assert.deepEqual(b.sent, [], '壞的 form 不得轉給背景');
  const bg = loadBg();
  for (const [name, form] of BAD_FORMS) {
    const { got } = sendRis(bg, { type: 'ris-fill', form }, goodSender(bg));
    assert.deepEqual(got, [{ ok: false, error: 'bad-form' }], name);
  }
  assert.deepEqual(bg.calls.tabsCreated, [], '壞的 form 不得開分頁');
});

test('form 形狀驗證:邊界值(民國 94／150 年、1／12 月、31 日、前導零代碼、居留證以外的 [12] 字號)都過;多餘欄位被丟掉', async () => {
  const b = loadBridge();
  const ok = [
    { ...GOOD, applyTWY: '94' },
    { ...GOOD, applyTWY: '150' },
    { ...GOOD, applyMM: '1', applyDD: '1' },
    { ...GOOD, applyMM: '12', applyDD: '31' },
    { ...GOOD, siteId: '09007', applyReason: '1' },
    { ...GOOD, idnum: 'Z223456789', applyReason: '2' },
    { ...GOOD, extra: 'x', note: '多餘' },
  ];
  for (const f of ok) {
    b.dispatch(REQ({ form: f, reqId: JSON.stringify(f) }));
  }
  await flush();
  assert.equal(b.sent.length, ok.length);
  for (const s of b.sent) assert.deepEqual(Object.keys(s.form).sort(), Object.keys(GOOD).sort());
});

// ───────────────────────────── background ris-fill ─────────────────────────────

test('background:合格 → tabs.create 只開 RIS_URL(active)→ 注入填表函式 → 回 ok;六欄被設值、各發 input＋change(bubbles)、游標放驗證碼欄', async () => {
  const b = loadBg();
  const { ret, got } = sendRis(b, { type: 'ris-fill', form: GOOD }, goodSender(b));
  assert.deepEqual(ret, [true]);
  await flush();
  assert.deepEqual(got, [{ ok: true }]);
  assert.deepEqual(plain(b.calls.tabsCreated), [{ url: RIS_URL, active: true }]);
  assert.equal(b.injected.length, 1);
  assert.equal(b.injected[0].hasFunc, true);
  assert.deepEqual(plain(b.injected[0].target), { tabId: 100 });
  assert.deepEqual(b.injected[0].args, [GOOD]);
  for (const k of Object.keys(GOOD)) assert.equal(b.dom.els[k].value, GOOD[k], k);
  assert.deepEqual(b.dom.touched, ['idnum', 'applyTWY', 'applyMM', 'applyDD', 'siteId', 'applyReason']);
  for (const k of Object.keys(GOOD)) {
    const ev = b.dom.events.filter((e) => e.id === k).map((e) => e.type);
    assert.deepEqual(ev, ['input', 'change'], k);
  }
  assert.ok(b.dom.events.every((e) => e.bubbles === true && e.value === GOOD[e.id]), '事件發在值已設好之後、且 bubbles');
  assert.equal(b.dom.cap.focused, 1);
  assert.equal(b.dom.events.filter((e) => e.id === 'captchaInput_captcha').length, 0);
  assert.deepEqual(b.local.m.has('form'), false);
});

test('background:beta 審核頁、路徑帶子路徑／查詢字串也可以', async () => {
  for (const url of ['https://beta.gafferland.com/kyc-review', 'https://admin.gafferland.com/kyc-review?id=1', 'https://admin.gafferland.com/kyc-review.html#x']) {
    const b = loadBg();
    const { got } = sendRis(b, { type: 'ris-fill', form: GOOD }, goodSender(b, url));
    await flush();
    assert.deepEqual(got, [{ ok: true }], url);
  }
});

test('background 來源檢查:別的 origin、別的路徑、無 tab、別的擴充功能 id、http → 不開分頁', async () => {
  const b = loadBg();
  const bad = [
    ['別的 origin', { id: b.id, tab: { url: 'https://evil.example/kyc-review' } }],
    ['像的網域', { id: b.id, tab: { url: 'https://admin.gafferland.com.evil.example/kyc-review' } }],
    ['http', { id: b.id, tab: { url: 'http://admin.gafferland.com/kyc-review' } }],
    ['別的路徑', { id: b.id, tab: { url: 'https://admin.gafferland.com/admin' } }],
    ['路徑只含 kyc-review', { id: b.id, tab: { url: 'https://admin.gafferland.com/x/kyc-review' } }],
    ['沒有 tab(popup／背景)', { id: b.id }],
    ['tab 沒 url', { id: b.id, tab: {} }],
    ['tab.url 壞掉', { id: b.id, tab: { url: 'not a url' } }],
  ];
  for (const [name, sender] of bad) {
    const { ret, got } = sendRis(b, { type: 'ris-fill', form: GOOD }, sender);
    assert.deepEqual(ret, [false], name);
    assert.deepEqual(got, [{ ok: false, error: 'bad-sender' }], name);
  }
  // 別的擴充功能送的:完全不理(連回應都沒有)
  const other = sendRis(b, { type: 'ris-fill', form: GOOD }, { id: 'other-ext', tab: { url: 'https://admin.gafferland.com/kyc-review' } });
  assert.deepEqual(other.ret, [false]);
  assert.deepEqual(other.got, []);
  await flush();
  assert.deepEqual(plain(b.calls.tabsCreated), []);
  assert.deepEqual(plain(b.injected), []);
});

test('background:分頁載入逾時(20 秒＝80 次輪詢)→ error timeout,不注入', async () => {
  let polls = 0;
  const b = loadBg({ tab: () => { polls++; return { id: 100, status: 'loading', url: '' }; } });
  const { got } = sendRis(b, { type: 'ris-fill', form: GOOD }, goodSender(b));
  await flush();
  assert.deepEqual(got, [{ ok: false, error: 'timeout' }]);
  assert.equal(polls, 80);
  assert.deepEqual(plain(b.injected), []);
});

test('background:載入完成但網址不在 IDCardReissue 底下(被導走)→ page-changed,不注入;分頁被關 → tab-closed', async () => {
  for (const url of ['https://www.ris.gov.tw/apply-idCard/app/other/x', 'https://www.ris.gov.tw/apply-idCard/app/idcard/IDCardReissueX/main', 'https://example.com/']) {
    const b = loadBg({ tab: () => ({ id: 100, status: 'complete', url }) });
    const { got } = sendRis(b, { type: 'ris-fill', form: GOOD }, goodSender(b));
    await flush();
    assert.deepEqual(got, [{ ok: false, error: 'page-changed' }], url);
    assert.deepEqual(plain(b.injected), [], url);
  }
  const b = loadBg({ tab: () => { throw new Error('No tab'); } });
  const { got } = sendRis(b, { type: 'ris-fill', form: GOOD }, goodSender(b));
  await flush();
  assert.deepEqual(got, [{ ok: false, error: 'tab-closed' }]);
});

test('background:載入中先 loading 再 complete → 等到 complete 才注入(blank 頁不算)', async () => {
  let n = 0;
  const seq = [
    { id: 100, status: 'loading', url: '' },
    { id: 100, status: 'complete', url: '' },
    { id: 100, status: 'complete', url: RIS_URL },
  ];
  const b = loadBg({ tab: () => seq[Math.min(n++, seq.length - 1)] });
  const { got } = sendRis(b, { type: 'ris-fill', form: GOOD }, goodSender(b));
  await flush();
  assert.deepEqual(got, [{ ok: true }]);
  assert.equal(n, 3);
});

test('background:注入被拒(沒權限等)→ inject-failed;tabs.create 失敗 → open-failed', async () => {
  let b = loadBg({ injectThrows: true });
  let r = sendRis(b, { type: 'ris-fill', form: GOOD }, goodSender(b));
  await flush();
  assert.deepEqual(r.got, [{ ok: false, error: 'inject-failed' }]);
  b = loadBg();
  b.chrome.tabs.create = async () => { throw new Error('boom'); };
  r = sendRis(b, { type: 'ris-fill', form: GOOD }, goodSender(b));
  await flush();
  assert.deepEqual(r.got, [{ ok: false, error: 'open-failed' }]);
});

// ── 填表函式(對假 DOM)─────────────────────────────────────────────────────

// 直接從 background.js 取出注入函式:靠 executeScript 收到的 func
async function captureFill() {
  const b = loadBg();
  let fn = null;
  const orig = b.chrome.scripting.executeScript;
  b.chrome.scripting.executeScript = async (inj) => { fn = inj.func; return orig(inj); };
  sendRis(b, { type: 'ris-fill', form: GOOD }, goodSender(b));
  await flush();
  assert.equal(typeof fn, 'function');
  return fn;
}

test('填表函式:任一欄位找不到 → page-changed 且一格都不動、不聚焦', async () => {
  const fill = await captureFill();
  for (const id of ['idnum', 'applyTWY', 'applyMM', 'applyDD', 'siteId', 'applyReason', 'captchaInput_captcha']) {
    const d = makeDoc({ missing: [id] });
    assert.deepEqual(plain(fill(GOOD, d.doc)), { ok: false, error: 'page-changed' }, id);
    assert.deepEqual(plain(d.touched), [], id);
    assert.deepEqual(plain(d.events), [], id);
    assert.equal(d.cap.focused, 0, id);
  }
});

test('填表函式:下拉沒有該選項(例如年份超出、發證地點代碼不存在)→ page-changed,不硬塞、一格都不動', async () => {
  const fill = await captureFill();
  const cases = [
    { id: 'applyTWY', value: '110' },
    { id: 'applyMM', value: '5' },
    { id: 'applyDD', value: '3' },
    { id: 'siteId', value: '63000' },
    { id: 'applyReason', value: '3' },
  ];
  for (const c of cases) {
    const d = makeDoc({ dropOption: c });
    assert.deepEqual(plain(fill(GOOD, d.doc)), { ok: false, error: 'page-changed' }, c.id);
    assert.deepEqual(plain(d.touched), [], c.id);
    assert.equal(d.cap.focused, 0, c.id);
  }
});

test('填表函式:成功時不碰驗證碼欄的值／事件、沒有任何 click／submit(假元素一碰就丟錯)', async () => {
  const fill = await captureFill();
  const d = makeDoc();
  assert.deepEqual(plain(fill(GOOD, d.doc)), { ok: true });
  assert.equal(d.cap.focused, 1);
  assert.equal(d.touched.length, 6);
});

test('填表函式:沒傳 doc 時用頁面的 document(注入時只傳 form 一個參數)', async () => {
  const b = loadBg();
  const { got } = sendRis(b, { type: 'ris-fill', form: GOOD }, goodSender(b));
  await flush();
  assert.deepEqual(got, [{ ok: true }]);
  assert.equal(b.injected[0].args.length, 1);
});

// ───────────────────────────── 原始碼守門 ─────────────────────────────

const FORBID = [
  ['chrome.storage', /chrome\.storage/],
  ['cookies', /cookies/],
  ['console.log(', /console\.log\(/],
  ['.submit(', /\.submit\(/],
  ['.click(', /\.click\(/],
];
const hits = (src) => FORBID.filter(([, re]) => re.test(src)).map(([n]) => n);

function risSection() {
  const a = BG_SRC.indexOf('// ── ris-fill begin');
  const z = BG_SRC.indexOf('// ── ris-fill end');
  assert.ok(a >= 0 && z > a, '找得到 ris-fill 段標記');
  return BG_SRC.slice(a, z);
}

test('原始碼守門:ris-bridge.js 與 background 的 ris-fill 段不含 chrome.storage／cookies／console.log(／.submit(／.click(', () => {
  assert.deepEqual(hits(BRIDGE_SRC), [], 'ris-bridge.js');
  assert.deepEqual(hits(risSection()), [], 'background ris-fill 段');
  // 掃描器自測
  assert.deepEqual(hits("chrome.storage.local.set({ f: form })"), ['chrome.storage']);
  assert.deepEqual(hits("chrome.cookies.getAll({})"), ['cookies']);
  assert.deepEqual(hits("console.log(form)"), ['console.log(']);
  assert.deepEqual(hits("f.submit()"), ['.submit(']);
  assert.deepEqual(hits("btn.click()"), ['.click(']);
  assert.deepEqual(hits("const a = 1;"), []);
});

test('原始碼守門:ris-fill 段與 ris-bridge.js 不 log／console 任何東西、不讀頁面內容(innerText／textContent／innerHTML／outerHTML／fetch／XMLHttpRequest)', () => {
  for (const [name, src] of [['bridge', BRIDGE_SRC], ['bg ris-fill', risSection()]]) {
    assert.ok(!/(?<![\w$])(?:log|console\.\w+)\s*\(/.test(src), `${name} 有 log／console 呼叫`);
    for (const w of ['innerText', 'textContent', 'innerHTML', 'outerHTML', 'XMLHttpRequest', 'document.cookie', 'localStorage', 'sessionStorage', 'indexedDB']) {
      assert.ok(!src.includes(w), `${name} 出現 ${w}`);
    }
    assert.ok(!/\bfetch\s*\(/.test(src), `${name} 出現 fetch`);
  }
});

test('原始碼守門:ris-fill 段只對驗證碼欄 focus、不對它賦值;分頁網址只有 RIS_URL(寫死的戶政司網址只在 background 一處)', () => {
  const sec = risSection();
  const capLines = sec.split('\n').filter((l) => /captcha/i.test(l) && !/^\s*\/\//.test(l));
  assert.ok(capLines.length >= 2, '掃得到驗證碼欄相關行');
  for (const l of capLines) assert.ok(!/\.value\s*=/.test(l) && !/dispatchEvent/.test(l), `碰了驗證碼欄: ${l}`);
  assert.equal((sec.match(/\btabs\s*\.\s*create\s*\(/g) || []).length, 1);
  assert.match(sec, /tabs\.create\(\{ url: RIS_URL, active: true \}\)/);
  assert.ok(!/ris\.gov\.tw/.test(BRIDGE_SRC), 'ris-bridge.js 不含戶政司網址');
  assert.ok(!/referrer/i.test(sec), '不帶 referrer');
});

test('原始碼守門:兩份 form 驗證規則一致(bridge 與 background 對同一組好壞樣本結論相同)', async () => {
  const b = loadBridge();
  const bg = loadBg();
  const samples = [...BAD_FORMS.map(([, f]) => f), GOOD, { ...GOOD, applyTWY: '94' }, { ...GOOD, applyTWY: '150' }, { ...GOOD, siteId: '09007' }];
  for (const f of samples) {
    const id = JSON.stringify(f) || 'undef';
    b.dispatch(REQ({ form: f, reqId: id }));
    await flush();
    const bridgeBad = b.posted.some((p) => p.data.reqId === id && p.data.error === 'bad-form');
    const { got } = sendRis(bg, { type: 'ris-fill', form: f }, goodSender(bg));
    const bgBad = got.length === 1 && got[0].error === 'bad-form';
    assert.equal(bridgeBad, bgBad, id);
  }
});

test('公開 repo:ris 相關檔案零密鑰樣式、零真實字號(只有假字號 A123456789)', () => {
  for (const [name, src] of [['ris-bridge.js', BRIDGE_SRC], ['background.js', BG_SRC], ['test/ris.test.js', fs.readFileSync(__filename, 'utf8')], ['manifest.json', fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8')], ['README.md', fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8')]]) {
    assert.ok(!/(sk-[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._-]{20,}|FETC_P=[A-Za-z0-9]{8,})/.test(src), `${name} 疑似密鑰`);
    const ids = (src.match(/\b[A-Z][12]\d{8}\b/g) || []).filter((x) => x !== 'A123456789' && x !== 'Z223456789');
    assert.deepEqual(ids, [], `${name} 出現非假值的字號樣式`);
  }
});
