// Discord 웹훅 전송.

import { discordMentionText, allowedMentionsFor } from './mentions.js';

const DEFAULT_FETCH = (...a) => globalThis.fetch(...a);

// 웹훅 URL 형식 검사 (실수로 다른 URL 보내는 것 방지)
export function isWebhookUrl(url) {
  return /^https:\/\/(discord(app)?\.com)\/api\/webhooks\/\d+\/[\w-]+/.test(String(url || ''));
}

export const FOOTER_TEXT = 'qnet-seat-alert · alert only';

// 풍부한 임베드 본문 생성 (순수 함수 — 스냅샷 테스트 가능). now 는 timestamp 주입용.
export function buildDiscordBody(payload, { username = 'Q-Net 빈자리 알림', now = new Date() } = {}) {
  const embed = {
    author: { name: username },
    title: payload.title?.slice(0, 256) || '알림',
    description: payload.description?.slice(0, 4000) || '',
    color: payload.color ?? 0x2b8a3e,
    footer: { text: FOOTER_TEXT },
    timestamp: now.toISOString(),
  };
  if (payload.url) embed.url = payload.url;
  if (Array.isArray(payload.fields) && payload.fields.length) {
    embed.fields = payload.fields.slice(0, 25).map((f) => ({
      name: String(f.name).slice(0, 256), value: String(f.value).slice(0, 1024), inline: !!f.inline,
    }));
  }
  // 임베드 제목 링크와 별개로 본문 끝에 눈에 띄는 링크 한 줄
  if (payload.url && payload.linkLabel) {
    embed.description = `${embed.description}

[${payload.linkLabel}](${payload.url})`.trim().slice(0, 4096);
  }
  // 멘션: 설정된 ID + 워처의 mention 텍스트. 본문에 실제로 있는 ID 만 핑되도록 allowed_mentions 를 좁힌다.
  const content = [discordMentionText(payload.mentions), payload.content].filter(Boolean).join(' ').slice(0, 2000);
  return { username, content, embeds: [embed], allowed_mentions: allowedMentionsFor(content) };
}

const DESC_MAX = 4000;
const FIELDS_MAX = 25;
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
let defaultSleep = sleepMs;
// 테스트용: 모든 웹훅 재시도 대기를 바꾼다 (실제 시간을 기다리지 않도록).
export function setWebhookSleep(fn = sleepMs) { defaultSleep = fn; }

// 긴 텍스트를 줄 경계에서 max 글자 이하 조각으로 나눈다 (표가 줄 중간에서 잘리지 않게).
export function splitText(text, max = DESC_MAX) {
  const out = [];
  let cur = '';
  for (const line of String(text || '').split('\n')) {
    const parts = line.length > max ? line.match(new RegExp(`[\\s\\S]{1,${max}}`, 'g')) : [line];
    for (const part of parts) {
      if (cur && cur.length + 1 + part.length > max) { out.push(cur); cur = part; } else cur = cur ? `${cur}\n${part}` : part;
    }
  }
  if (cur || !out.length) out.push(cur);
  return out;
}

// 하나의 payload 를 Discord 한도(설명 4000자, 필드 25개)에 맞는 여러 payload 로 나눈다. 첫 통에만 멘션/본문/링크.
export function splitPayload(payload) {
  const chunks = splitText(payload.description || '');
  const fields = Array.isArray(payload.fields) ? payload.fields : [];
  const fieldGroups = [];
  for (let k = 0; k < fields.length; k += FIELDS_MAX) fieldGroups.push(fields.slice(k, k + FIELDS_MAX));
  const n = Math.max(chunks.length, fieldGroups.length, 1);
  if (n === 1) return [payload];
  return Array.from({ length: n }, (_, k) => k === 0
    ? { ...payload, description: chunks[0] ?? '', fields: fieldGroups[0] || [], linkLabel: n === 1 ? payload.linkLabel : undefined, title: `${payload.title || ''} (1/${n})` }
    : { title: `${payload.title || ''} (${k + 1}/${n})`, description: chunks[k] || '', fields: fieldGroups[k] || [], color: payload.color, url: payload.url, ...(k === n - 1 && payload.linkLabel ? { linkLabel: payload.linkLabel } : {}) });
}

// retry_after (초, 또는 아주 큰 값이면 ms) / Retry-After 헤더 -> ms
async function rateLimitWaitMs(res) {
  let sec = Number(res.headers?.get?.('retry-after'));
  try {
    const j = await res.clone().json();
    if (j?.retry_after !== undefined) sec = Number(j.retry_after) * (j.retry_after < 100 ? 1 : 0.001);
  } catch { /* 헤더/기본값 사용 */ }
  const ms = Number.isFinite(sec) && sec > 0 ? sec * 1000 : 1000;
  return Math.min(Math.max(Math.ceil(ms), 500), 10000);
}

// 웹훅 POST: 429 는 retry_after 만큼, 5xx/네트워크 오류는 짧은 백오프로 최대 maxAttempts 번(기본 3).
// makeInit() 은 시도마다 새로 본문을 만든다 (multipart 재사용 방지).
export async function postWebhook(url, makeInit, { fetchImpl = DEFAULT_FETCH, sleepImpl = (ms) => defaultSleep(ms), maxAttempts = 3 } = {}) {
  let res;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      res = await fetchImpl(url, makeInit());
    } catch (e) {
      if (attempt === maxAttempts) throw new Error(`웹훅 연결 실패: ${e.message}`);
      await sleepImpl(1000 * attempt);
      continue;
    }
    if (res.ok || res.status === 204) return res;
    if (attempt === maxAttempts) break;
    if (res.status === 429) await sleepImpl(await rateLimitWaitMs(res));
    else if (res.status >= 500) await sleepImpl(1000 * attempt);
    else break;
  }
  const text = await res.text().catch(() => '');
  let hint = '';
  if (res.status === 404) hint = ' (웹훅이 삭제되었거나 URL 이 잘못됨)';
  else if (res.status === 401 || res.status === 403) hint = ' (웹훅 토큰이 유효하지 않음)';
  else if (res.status === 429) hint = ' (레이트리밋: 재시도 후에도 실패)';
  throw new Error(`웹훅 전송 실패 (${res.status})${hint} ${text.slice(0, 200)}`);
}

// 알림 1건 전송. payload: { title, description, url, fields, color, linkLabel }
// 한도를 넘으면 여러 통으로 나눠 순서대로 보낸다.
export async function sendAlert(webhookUrl, payload, { fetchImpl = DEFAULT_FETCH, username = 'Q-Net 빈자리 알림', sleepImpl } = {}) {
  if (!isWebhookUrl(webhookUrl)) throw new Error('올바른 Discord 웹훅 URL 이 아닙니다.');
  for (const part of splitPayload(payload)) {
    const body = JSON.stringify(buildDiscordBody(part, { username }));
    await postWebhook(webhookUrl, () => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body }), { fetchImpl, sleepImpl });
  }
  return true;
}
