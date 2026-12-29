'use strict';

const { maskTurns, buildTranscript, DEFAULT_RECEIPT_CONTEXT_TURNS } = require('./context-llm');
const {
  createLlmReviewConfig,
  requestMaskedChat,
  semanticMaskingEnabled,
  withOfficialHosts,
  withSemanticMaskLegend,
  wrapUntrustedTranscript,
} = require('./llm-review');
const { GUIDE_SYSTEM_PROMPT, parseGuide, guideLine } = require('../core/review-prompt');
const log = require('../core/log');

const GUIDE_MESSAGE_CAP = 10;
const latestWarnings = new WeakMap();

// A late explanation must not appear under another chat's warning or poll.
function beginWarning(ownerQueue, isCurrent) {
  const token = {};
  if (ownerQueue) latestWarnings.set(ownerQueue, token);
  return () => isCurrent() && (!ownerQueue || latestWarnings.get(ownerQueue) === token);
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
 * @param {import('../core/types').MaskClient} [options.maskClient]
 * @param {any} [options.maskCache]
 * @param {Record<string, any>} [options.llmOptions]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {() => boolean} [options.isCurrent]
 */
async function explainSuspicion({ messages, maskClient, maskCache, llmOptions, env = process.env, isCurrent = () => true } = {}) {
  const list = Array.isArray(messages)
    ? messages.map((line) => String(line || '').trim()).filter(Boolean).slice(-GUIDE_MESSAGE_CAP)
    : [];
  if (!list.length) return skipped('empty');
  if (!maskClient || typeof maskClient.maskMessages !== 'function') {
    return skipped('mask_unavailable');
  }

  let maskedMessages;
  try {
    const turns = list.map((body) => ({ body, fromMe: false }));
    maskedMessages = await maskTurns(turns, maskClient, maskCache, { env });
  } catch (err) {
    return skipped('mask_failed', {
      error: err && err.message ? err.message : String(err),
    });
  }
  if (!isCurrent()) return skipped('stale');
  const transcript = buildTranscript(maskedMessages);
  const cfg = { ...createLlmReviewConfig(env), ...(llmOptions || {}) };
  const configuredMax = Number(env.REVIEW_GUIDE_MAX_CHARS);
  const maxChars = Number.isSafeInteger(configuredMax) && configuredMax > 0 ? configuredMax : 80;
  const guideSystemPrompt = withOfficialHosts(
    withSemanticMaskLegend(GUIDE_SYSTEM_PROMPT, semanticMaskingEnabled(env)),
    transcript,
  );
  const res = await requestMaskedChat(cfg, guideSystemPrompt, wrapUntrustedTranscript(transcript));
  if (!res.ok) return skipped(res.reason, { redacted: transcript, ...res.extra });
  const parsed = parseGuide(res.content);
  if (!parsed.ok) return skipped('invalid_guide', { redacted: transcript });
  if ([...parsed.guide].length > maxChars) return skipped('guide_too_long', { redacted: transcript });
  return { guide: parsed.guide, redacted: transcript, skipped: null };
}

// Only the final send uses the write queue. The caller can acknowledge the
// inbound event and accept a vote while masking or the model is still busy.
async function sendReviewExplanation({
  messages, maskClient, maskCache, llmReview, env, digits, queue, pollId, isCurrent, sendText, exclusive,
}) {
  function relevant() {
    if (!isCurrent()) return false;
    if (!pollId || !queue?.get) return true;
    const item = queue.get(pollId);
    return item && !item.resolved && item.heldFor === undefined && !queue.isPendingVoid?.(pollId);
  }
  try {
    if (!relevant()) return skipped('stale');
    const explained = await explainSuspicion({
      messages, maskClient, maskCache, llmOptions: llmReview, env, isCurrent: relevant,
    });
    if (!explained.guide) return explained;
    return await exclusive(async () => {
      if (!relevant()) return skipped('stale');
      await sendText(guideLine(explained.guide, digits));
      return explained;
    });
  } catch {
    log.warn('optional review explanation unavailable');
    return skipped('delivery_failed');
  }
}

module.exports = {
  DEFAULT_RECEIPT_CONTEXT_TURNS,
  beginWarning,
  sendReviewExplanation,
  explainSuspicion,
  receiptContextTurnsFromEnv,
};
