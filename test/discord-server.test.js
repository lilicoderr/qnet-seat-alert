// 가짜 웹훅 서버(로컬 http)로 Discord 전송 동작 검증. 실제 Discord 는 호출하지 않는다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { sendAlert, splitText, splitPayload, postWebhook } from '../src/discord.js';
import { sendWithImage } from '../src/table-image.js';

const URL_OK = 'https://discord.com/api/webhooks/1/tok';

// fetch 를 로컬 서버로 돌리는 어댑터 (웹훅 URL 검사는 통과시키고 요청만 가짜 서버로).
async function fake(handler) {
  const hits = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const hit = { ct: req.headers['content-type'] || '', raw, json: /json/.test(req.headers['content-type'] || '') ? JSON.parse(raw) : null };
      hits.push(hit);
      handler(hit, res, hits.length);
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}/hook`;
  return { hits, fetchImpl: (_u, init) => fetch(base, init), close: () => srv.close() };
}

test('429 + retry_after: 기다린 뒤 재전송, 서버는 2번 받는다', async () => {
  const s = await fake((h, res, n) => {
    if (n === 1) { res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' }); res.end('{"retry_after":0.05,"global":false}'); } else { res.writeHead(204); res.end(); }
  });
  const waits = [];
  assert.equal(await sendAlert(URL_OK, { title: 't' }, { fetchImpl: s.fetchImpl, sleepImpl: async (ms) => waits.push(ms) }), true);
  assert.equal(s.hits.length, 2);
  assert.deepEqual(waits, [500]); // 0.05s -> 하한 500ms
  s.close();
});

test('429 가 계속되면 3번째에서 포기하고 오류 (무한 재시도 없음)', async () => {
  const s = await fake((h, res) => { res.writeHead(429, { 'content-type': 'application/json' }); res.end('{"retry_after":2}'); });
  const waits = [];
  await assert.rejects(sendAlert(URL_OK, { title: 't' }, { fetchImpl: s.fetchImpl, sleepImpl: async (ms) => waits.push(ms) }), /429.*레이트리밋/);
  assert.equal(s.hits.length, 3);
  assert.deepEqual(waits, [2000, 2000]);
  s.close();
});

test('5xx 는 재시도 후 성공, 404/401 은 즉시 포기하고 힌트 포함', async () => {
  const a = await fake((h, res, n) => { res.writeHead(n < 3 ? 502 : 204); res.end(); });
  assert.equal(await sendAlert(URL_OK, { title: 't' }, { fetchImpl: a.fetchImpl, sleepImpl: async () => {} }), true);
  assert.equal(a.hits.length, 3);
  a.close();
  const b = await fake((h, res) => { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"message":"Unknown Webhook","code":10015}'); });
  await assert.rejects(sendAlert(URL_OK, { title: 't' }, { fetchImpl: b.fetchImpl, sleepImpl: async () => {} }), /404.*삭제/);
  assert.equal(b.hits.length, 1);
  b.close();
});

test('네트워크 오류는 재시도 후 오류, 오류 메시지에 웹훅 URL 이 없다', async () => {
  let n = 0;
  const f = async () => { n++; throw new Error('ECONNREFUSED'); };
  await assert.rejects(sendAlert(URL_OK, { title: 't' }, { fetchImpl: f, sleepImpl: async () => {} }), (e) => /ECONNREFUSED/.test(e.message) && !e.message.includes('tok'));
  assert.equal(n, 3);
});

test('splitText: 줄 경계에서 나누고 모든 조각이 한도 이하, 내용 보존', () => {
  const lines = Array.from({ length: 300 }, (_, i) => `서울 | 시험장${i} | 마감`);
  const text = lines.join('\n');
  const parts = splitText(text, 4000);
  assert.ok(parts.length > 1 && parts.every((p) => p.length <= 4000));
  assert.equal(parts.join('\n'), text);
  assert.ok(splitText('x'.repeat(9000), 4000).every((p) => p.length <= 4000));
});

test('긴 표/필드는 여러 통(1/n)으로 순서대로 전송되고 멘션은 첫 통에만', async () => {
  const s = await fake((h, res) => { res.writeHead(204); res.end(); });
  const description = Array.from({ length: 400 }, (_, i) => `행 ${i} 잔여 ${i % 7}`).join('\n');
  const fields = Array.from({ length: 30 }, (_, i) => ({ name: `f${i}`, value: 'v' }));
  await sendAlert(URL_OK, { title: '현황', description, fields, mentions: { users: ['123'] }, content: '<@123>' }, { fetchImpl: s.fetchImpl });
  assert.ok(s.hits.length >= 2);
  s.hits.forEach((h, i) => {
    const e = h.json.embeds[0];
    assert.ok(e.description.length <= 4096 && (e.fields || []).length <= 25 && e.title.length <= 256);
    assert.match(e.title, new RegExp(`\(${i + 1}/${s.hits.length}\)`));
    assert.equal(i === 0, !!h.json.content);
  });
  s.close();
});

test('짧은 알림은 그대로 1통 (분할 없음)', () => {
  const p = { title: 't', description: 'd', fields: [{ name: 'a', value: 'b' }] };
  assert.deepEqual(splitPayload(p), [p]);
});

test('이미지(multipart) 전송도 429 후 재시도하며 매번 새 본문을 만든다', async () => {
  const s = await fake((h, res, n) => { if (n === 1) { res.writeHead(429, { 'content-type': 'application/json' }); res.end('{"retry_after":0.5}'); } else { res.writeHead(204); res.end(); } });
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const t0 = Date.now();
  await sendWithImage({ type: 'discord', url: URL_OK }, png, { caption: 'c', fetchImpl: s.fetchImpl });
  assert.equal(s.hits.length, 2);
  assert.ok(Date.now() - t0 >= 450);
  assert.ok(s.hits.every((h) => /multipart/.test(h.ct) && h.raw.includes('qnet-status.png')));
  s.close();
});

test('postWebhook: 4xx(400) 은 재시도 없이 즉시 실패', async () => {
  let n = 0;
  await assert.rejects(postWebhook('u', () => ({}), { fetchImpl: async () => { n++; return new Response('bad', { status: 400 }); }, sleepImpl: async () => {} }), /400/);
  assert.equal(n, 1);
});
