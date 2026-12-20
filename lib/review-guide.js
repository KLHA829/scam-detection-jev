'use strict';

const { maskTurns, buildTranscript, DEFAULT_RECEIPT_CONTEXT_TURNS } = require('./context-llm');
const { createLlmReviewConfig, requestMaskedChat, withOfficialHosts } = require('./llm-review');
const { GUIDE_SYSTEM_PROMPT, guideSystemPrompt, parseGuide } = require('./review-prompt');

const GUIDE_MESSAGE_CAP = 10;
const sentences = new Intl.Segmenter('zh-HK', { granularity: 'sentence' });

function compactGuide(guide, maxChars) {
  const unquoted = guide
    .replace(/「[^」]*(?:」|$)|『[^』]*(?:』|$)|“[^”]*(?:”|$)|"[^"]*(?:"|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const parts = Array.from(sentences.segment(unquoted), ({ segment }) => segment)
    .filter((part) => /[\p{L}\p{N}]/u.test(part));
  let text = '';
  for (const part of parts.slice(0, 2)) {
    const next = (text + part).trimEnd();
    if ([...next].length > maxChars) break;
    text += part;
  }
  return text.trim() || null;
}

function receiptContextTurnsFromEnv(env = process.env) {
  const raw = env && env.CONTEXT_TURNS;
  if (raw == null || raw === '') return DEFAULT_RECEIPT_CONTEXT_TURNS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_RECEIPT_CONTEXT_TURNS;
  return Math.min(GUIDE_MESSAGE_CAP, Math.max(1, Math.floor(n)));
}

function skipped(reason, extra = {}) {
  return { guide: null, redacted: null, skipped: reason, ...extra };
}

/**
 * @param {Object} [options]
 * @param {string[]} [options.messages]
 * @param {import('./types').MaskClient} [options.maskClient]
 * @param {any} [options.maskCache]
 * @param {Record<string, any>} [options.llmOptions]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {boolean} [options.compact]
 */
async function explainSuspicion({ messages, maskClient, maskCache, llmOptions, env = process.env, compact = false } = {}) {
  const list = Array.isArray(messages)
    ? messages.map((line) => String(line || '').trim()).filter(Boolean).slice(-GUIDE_MESSAGE_CAP)
    : [];
  if (!list.length) return skipped('empty');
  if (!maskClient || typeof maskClient.maskMessages !== 'function') {
    return skipped('mask_unavailable');
  }

  let transcript;
  try {
    const turns = list.map((body) => ({ body, fromMe: false }));
    transcript = buildTranscript(await maskTurns(turns, maskClient, maskCache));
  } catch (err) {
    return skipped('mask_failed', {
      error: err && err.message ? err.message : String(err),
    });
  }
  const cfg = { ...createLlmReviewConfig(env), ...(llmOptions || {}) };
  const configuredMax = Number(env.REVIEW_GUIDE_MAX_CHARS);
  const maxChars = Number.isSafeInteger(configuredMax) && configuredMax > 0 ? configuredMax : 80;
  const prompt = compact ? guideSystemPrompt(maxChars) : GUIDE_SYSTEM_PROMPT;
  const res = await requestMaskedChat(cfg, withOfficialHosts(prompt, transcript), transcript);
  if (!res.ok) return skipped(res.reason, { redacted: transcript, ...res.extra });
  const parsed = parseGuide(res.content);
  if (!parsed.ok) return skipped('invalid_guide', { redacted: transcript });
  const guide = compact ? compactGuide(parsed.guide, maxChars) : parsed.guide;
  return guide ? { guide, redacted: transcript, skipped: null } : skipped('guide_too_long', { redacted: transcript });
}

module.exports = {
  DEFAULT_RECEIPT_CONTEXT_TURNS,
  GUIDE_MESSAGE_CAP,
  explainSuspicion,
  receiptContextTurnsFromEnv,
};
