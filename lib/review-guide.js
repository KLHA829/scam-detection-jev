'use strict';

const { maskMessagesForLlm, buildTranscript, DEFAULT_RECEIPT_CONTEXT_TURNS } = require('./context-llm');
const { createLlmReviewConfig, requestMaskedChat, withOfficialHosts } = require('./llm-review');
const { GUIDE_SYSTEM_PROMPT, parseGuide } = require('./review-prompt');

const GUIDE_MESSAGE_CAP = 10;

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
 */
async function explainSuspicion({ messages, maskClient, maskCache, llmOptions, env = process.env } = {}) {
  const list = Array.isArray(messages)
    ? messages.map((line) => String(line || '').trim()).filter(Boolean).slice(-GUIDE_MESSAGE_CAP)
    : [];
  if (!list.length) return skipped('empty');
  if (!maskClient || typeof maskClient.maskMessages !== 'function') {
    return skipped('mask_unavailable');
  }

  let transcript;
  try {
    let masked;
    if (maskCache) {
      const cached = list.map((body) => maskCache.get(body));
      const seen = new Set();
      const pending = [];
      list.forEach((body, index) => {
        if (cached[index] != null || seen.has(body)) return;
        seen.add(body);
        pending.push(body);
      });
      const typingState = maskCache && typeof maskCache.state === 'function'
        ? maskCache.state()
        : undefined;
      const maskResult = await maskClient.maskMessages(pending);
      const freshMasked = maskMessagesForLlm(pending, maskResult, typingState);
      const fresh = new Map();
      pending.forEach((body, index) => {
        fresh.set(body, freshMasked[index]);
        maskCache.set(body, freshMasked[index]);
      });
      masked = list.map((body, index) => (cached[index] != null ? cached[index] : fresh.get(body)));
    } else {
      const maskResult = await maskClient.maskMessages(list);
      masked = maskMessagesForLlm(list, maskResult);
    }
    transcript = buildTranscript(masked);
  } catch (err) {
    return skipped('mask_failed', {
      error: err && err.message ? err.message : String(err),
    });
  }
  const cfg = { ...createLlmReviewConfig(env), ...(llmOptions || {}) };
  const res = await requestMaskedChat(cfg, withOfficialHosts(GUIDE_SYSTEM_PROMPT, transcript), transcript);
  if (!res.ok) return skipped(res.reason, { redacted: transcript, ...res.extra });
  const parsed = parseGuide(res.content);
  if (!parsed.ok) return skipped('invalid_guide', { redacted: transcript });
  return { guide: parsed.guide, redacted: transcript, skipped: null };
}

module.exports = {
  DEFAULT_RECEIPT_CONTEXT_TURNS,
  GUIDE_MESSAGE_CAP,
  explainSuspicion,
  receiptContextTurnsFromEnv,
};
