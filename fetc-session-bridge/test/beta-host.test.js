'use strict';
// T-L(ENV-SPLIT b1 改動 9):擴充功能 2.3.1 起允許測試站 beta.gafferland.com;其他網域仍拒。
// 讀真的 manifest.json,不靠 helpers/fake-chrome 的 HOSTS。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const core = require('../agent-core');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const manifest = JSON.parse(read('manifest.json'));
const HOSTS = manifest.host_permissions;
const BETA = 'https://beta.gafferland.com';

function pairEnv(baseUrl) {
  const store = new Map();
  const calls = [];
  return {
    store,
    calls,
    opts: {
      fetch: async (url, init) => { calls.push({ url, init }); return { status: 200, json: async () => ({ ok: true, agentId: 'ag-beta', token: 'TOK-synthetic', name: '測試電腦' }) }; },
      storage: { async set(o) { for (const [k, v] of Object.entries(o)) store.set(k, v); } },
      baseUrl,
      code: ' k7m2q9xa ',
      version: '2.3.1',
      hostPatterns: HOSTS,
    },
  };
}

test('beta 可配對:isHostPermitted(含 /collect 路徑)為 true、resolveBaseUrl 去尾斜線', () => {
  assert.equal(core.isHostPermitted(BETA, HOSTS), true);
  assert.equal(core.isHostPermitted(BETA + '/collect', HOSTS), true);
  assert.equal(core.resolveBaseUrl(BETA + '/'), BETA);
});

test('beta 可配對:pairAgent 打 beta 的 etag-agent-pair、存的 baseUrl 是 beta', async () => {
  const e = pairEnv(BETA);
  const r = await core.pairAgent(e.opts);
  assert.deepEqual(r, { ok: true, name: '測試電腦' });
  assert.equal(e.calls.length, 1);
  assert.equal(e.calls[0].url, BETA + '/api/collect?action=etag-agent-pair');
  assert.equal(e.store.get('agent').baseUrl, BETA);
  assert.deepEqual(JSON.parse(e.calls[0].init.body), { code: 'K7M2Q9XA', version: '2.3.1' });
});

test('其他網域仍拒:isHostPermitted 為 false', () => {
  for (const u of [
    'https://gafferland.com',
    'https://www.gafferland.com',
    'http://beta.gafferland.com',
    'https://evil.beta.gafferland.com',
    'https://beta.gafferland.com.evil.com',
    'https://gafferland.vercel.app',
    'https://gafferland-git-beta-x.vercel.app',
  ]) {
    assert.equal(core.isHostPermitted(u, HOSTS), false, u);
  }
});

test('其他網域仍拒:pairAgent 回 host-not-permitted 且零 fetch(gafferland.vercel.app 屬舊網域,resolveBaseUrl 先換回預設 admin,不在此列)', async () => {
  for (const u of [
    'https://gafferland.com',
    'https://www.gafferland.com',
    'http://beta.gafferland.com',
    'https://evil.beta.gafferland.com',
    'https://beta.gafferland.com.evil.com',
    'https://gafferland-git-beta-x.vercel.app',
  ]) {
    const e = pairEnv(u);
    const r = await core.pairAgent(e.opts);
    assert.deepEqual(r, { ok: false, reason: 'host-not-permitted' }, u);
    assert.equal(e.calls.length, 0, u);
    assert.equal(e.store.size, 0, u);
  }
});

test('預設不變:DEFAULT_BASE_URL 仍是正式站 admin;留空仍配正式站;設定頁提示字同時含兩個網域', () => {
  assert.equal(core.DEFAULT_BASE_URL, 'https://admin.gafferland.com');
  assert.equal(core.resolveBaseUrl(''), 'https://admin.gafferland.com');
  const opt = read('options.js');
  assert.match(opt, /目前只允許 admin\.gafferland\.com、beta\.gafferland\.com/);
});
