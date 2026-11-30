import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backoffMs, retryAfterMs, runWatcher } from '../src/engine.js';
import { memoryStore } from '../src/store.js';

const W = { id: 'r', type: 'seats', url: 'https://x.test/' };

test('backoffMs: 지터는 +-25%, 상한(maxMs)을 절대 넘지 않음', () => {
  assert.equal(backoffMs(0, 1000, 30000, () => 0), 750);
  assert.equal(backoffMs(0, 1000, 30000, () => 1), 1250);
  assert.equal(backoffMs(10, 1000, 30000, () => 1), 30000);
});

test('retryAfterMs: 초/날짜 해석, 상한 적용, 헤더 없으면 null', () => {
  const h = (v) => ({ headers: new Headers(v ? { 'retry-after': v } : {}) });
  assert.equal(retryAfterMs(h('3')), 3000);
  assert.equal(retryAfterMs(h('999')), 30000);
  assert.equal(retryAfterMs(h(null)), null);
  assert.equal(retryAfterMs(h('abc')), null);
});

test('503 + Retry-After: 백오프보다 긴 대기를 따른다', async () => {
  let n = 0; const waits = [];
  const fetchImpl = async () => (++n < 2 ? new Response('', { status: 503, headers: { 'retry-after': '7' } }) : new Response('잔여 2석'));
  const r = await runWatcher(W, { store: memoryStore(), fetchImpl, sleepImpl: async (ms) => waits.push(ms) });
  assert.equal(r.ok, true);
  assert.equal(waits[0], 7000);
});

test('재시도는 retries 로 한정: 계속 실패하면 정확히 retries+1 번만 요청', async () => {
  let n = 0;
  const r = await runWatcher(W, { store: memoryStore(), fetchImpl: async () => { n++; throw new Error('ECONNRESET'); }, sleepImpl: async () => {}, retries: 2 });
  assert.equal(r.ok, false);
  assert.equal(n, 3);
});

test('파서 경고: 신호가 없으면 1번만 다시 가져오고, 복구되면 nullStreak 0', async () => {
  let n = 0; const waits = [];
  const fetchImpl = async () => (++n === 1 ? new Response('<html>loading</html>') : new Response('잔여 5석'));
  const r = await runWatcher(W, { store: memoryStore(), fetchImpl, sleepImpl: async (ms) => waits.push(ms) });
  assert.equal(n, 2);
  assert.equal(r.parserRetried, 1);
  assert.equal(r.available, 5);
  assert.equal(r.nullStreak, 0);
  assert.ok(waits[0] >= 1500 && waits[0] <= 2500 * 3, `wait ${waits[0]}`);
});

test('파서 경고가 계속되면 상한(1회 재시도) 후 nullStreak 증가, 이전 신호 보존', async () => {
  let n = 0; const store = memoryStore();
  store.set('r', { signal: 0, kind: 'seats', failures: 0, nullStreak: 0 });
  const r = await runWatcher(W, { store, fetchImpl: async () => { n++; return new Response('<html>x</html>'); }, sleepImpl: async () => {} });
  assert.equal(n, 2);
  assert.equal(r.nullStreak, 1);
  assert.equal(store.get('r').signal, 0);
});

test('parserRetries: 0 이면 재시도 없음, 최대 2회로 제한', async () => {
  let n = 0;
  const f = async () => { n++; return new Response('<html>x</html>'); };
  await runWatcher(W, { store: memoryStore(), fetchImpl: f, sleepImpl: async () => {}, parserRetries: 0 });
  assert.equal(n, 1);
  n = 0;
  await runWatcher(W, { store: memoryStore(), fetchImpl: f, sleepImpl: async () => {}, parserRetries: 9 });
  assert.equal(n, 3);
});
