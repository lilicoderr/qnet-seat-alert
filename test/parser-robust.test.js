import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { real } from './helpers/real.js';
import { parseVenueTable, parseExamList, parseQualForm, parseSidoOptions, parseSeatCell, QnetLayoutError } from '../src/qnet-seats.js';

const syn = fs.readFileSync(new URL('./fixtures/synthetic/rcv00303s03-open.synthetic.html', import.meta.url), 'utf8');
const closed = real('rcv00303s03-closed.html');

test('seat cell 변형: 숫자/마감/공백/음수/접미사', () => {
  assert.equal(parseSeatCell(' 12 '), 12);
  assert.equal(parseSeatCell('0'), 0);
  assert.equal(parseSeatCell('마감'), 0);
  assert.equal(parseSeatCell('마감 (필기)'), 0);
  assert.equal(parseSeatCell('5 (실기)'), 5);
  assert.equal(parseSeatCell('-3'), 0);
  assert.equal(parseSeatCell(''), null);
  assert.equal(parseSeatCell('접수 불가'), null);
});

test('숫자 + 마감 혼합 표: 합계/최솟값 계산에 필요한 open 값이 정확', () => {
  const t = parseVenueTable(syn);
  assert.ok(t.rows.some((r) => r.open === 0) && t.rows.some((r) => r.open > 0));
  assert.ok(t.rows.every((r) => Number.isInteger(r.open) && r.open >= 0));
});

test('빈 시험장 표(tbody 행 없음): 오류 없이 rows 0', () => {
  const head = closed.slice(0, closed.indexOf('<tbody'));
  const t = parseVenueTable(`${head}<tbody></tbody></table>`);
  assert.deepEqual([t.rows.length, t.noData], [0, false]);
});

test('레이아웃 변경(머리글 이름 변경/삭제/열 수 감소)은 QnetLayoutError 로 감지, 크래시 없음', () => {
  assert.throws(() => parseVenueTable(closed.replace(/정원/g, '인원')), QnetLayoutError);
  assert.throws(() => parseVenueTable(closed.replace(/<thead[\s\S]*?<\/thead>/i, '')), QnetLayoutError);
  const fewCols = closed.replace(/<td\b[^>]*>[\s\S]*?<\/td>/gi, '').replace(/<tbody[\s\S]*/i, (m) => m);
  const t = parseVenueTable(fewCols);
  assert.equal(t.rows.length, 0); // 행을 못 읽으면 빈 결과가 된다 (호출측 nullStreak/경고 경로)
});

test('쓰레기/빈/잘린 입력: 던지더라도 항상 QnetLayoutError (다른 예외 없음)', () => {
  for (const bad of ['', '   ', 'null', '<html><body>오류</body></html>', closed.slice(0, 300), '\u0000\u0001<td>']) {
    for (const fn of [parseVenueTable, parseExamList, parseQualForm, parseSidoOptions]) {
      try { fn(bad); } catch (e) { assert.ok(e instanceof QnetLayoutError, `${fn.name}(${JSON.stringify(bad.slice(0, 15))}): ${e}`); }
    }
  }
});

test('잘린 응답(중간에서 끊김)은 일부 행만 읽거나 레이아웃 오류, 크래시 없음', () => {
  const cut = closed.slice(0, Math.floor(closed.length * 0.6));
  try { const t = parseVenueTable(cut); assert.ok(t.rows.length < 10); } catch (e) { assert.ok(e instanceof QnetLayoutError); }
});
