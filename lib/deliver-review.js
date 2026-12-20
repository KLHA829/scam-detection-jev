'use strict';

const { contactNameForBlock } = require('./block-policy');
const { messageIdOf } = require('./self-chat');
const { explainSuspicion } = require('./review-guide');
const { sendReviewVoice } = require('./review-voice');
const { createAbortDeadline } = require('./abort-deadline');
const log = require('./log');
const {
  REVIEW_POLL_NAME,
  REVIEW_OPTIONS,
  optionLabels,
  localFacts,
  buildReviewCard,
} = require('./review-prompt');

const POLL_FALLBACK = `投票出唔到。回覆呢條，打 ${optionLabels(REVIEW_OPTIONS).map((label, i) => `${i + 1} ${label}`).join('、')}。`;

const deliveries = new WeakMap();
const pendingVoice = new WeakMap();

/**
 * @typedef {Object} GuidedReviewOptions
 * @property {any} [result]
 * @property {import('./types').MaskClient} [maskClient]
 * @property {any} [maskCache]
 * @property {Record<string, any>} [llmReview]
 * @property {NodeJS.ProcessEnv} [env]
 * @property {any} [queue]
 * @property {() => Promise<any>} [forward]
 * @property {(text: string) => Promise<any>} [sendText]
 * @property {(name: string, options: string[]) => Promise<any>} [sendPoll]
 * @property {(fn: () => any) => any} [exclusive]
 * @property {() => boolean} [isCurrent] false once the WhatsApp session that started the review has ended
 * @property {() => boolean} [isEdited] true once the sender edited the reviewed message
 * @property {(pollId: string) => string | undefined} [heldFor] account to hold a poll for, when it was sent as its session ended
 * @property {{
 *   ttsClient: NonNullable<ReturnType<typeof import('./canto-tts-client').createCantoTtsClient>>,
 *   send: (wav: Buffer, signal: AbortSignal) => Promise<any>,
 *   isSessionCurrent: () => boolean,
 *   sessionSignal?: AbortSignal,
 * }} [voice]
 */

function invalidatePendingGuidedReview(queue, messageId) {
  for (const job of pendingVoice.get(queue)?.values() || []) {
    if (job.messageId === messageId) job.controller.abort();
  }
  const pending = deliveries.get(queue)?.pending.get(messageId);
  if (!pending || pending.cancelled) return 0;
  pending.cancelled = true;
  return 1;
}

/** @param {GuidedReviewOptions} [options] */
async function deliverGuidedReview(options = {}) {
  const { result, queue } = options;
  if (!result || !result.deferred) return { skipped: 'not_deferred' };
  if (!queue) return prepareGuidedReview(options);
  let state = deliveries.get(queue);
  if (!state) {
    state = { pending: new Map(), chats: new Map() };
    deliveries.set(queue, state);
  }
  const messageId = result.messageId;
  if (messageId && ((state.pending.has(messageId) && !state.pending.get(messageId).cancelled) || queue.findOpenByMessageId(messageId))) {
    return { skipped: 'duplicate' };
  }
  const pending = { cancelled: false };
  if (messageId) state.pending.set(messageId, pending);
  const previous = state.chats.get(result.chatId) || Promise.resolve();
  const run = previous.then(() => prepareGuidedReview({
    ...options,
    isEdited: () => pending.cancelled || Boolean(options.isEdited && options.isEdited()),
  }));
  const settled = run.catch(() => {});
  state.chats.set(result.chatId, settled);
  try {
    return await run;
  } finally {
    if (messageId && state.pending.get(messageId) === pending) state.pending.delete(messageId);
    if (state.chats.get(result.chatId) === settled) state.chats.delete(result.chatId);
  }
}

function reviewContactName(result) {
  if (!result || result.savedContact !== false) return null;
  if (result && result.decision && result.decision.contactName) {
    return result.decision.contactName;
  }
  return contactNameForBlock();
}

/** @param {GuidedReviewOptions} [options] */
async function prepareGuidedReview({
  result,
  maskClient,
  maskCache,
  llmReview,
  env,
  queue,
  forward,
  sendText,
  sendPoll,
  exclusive = (fn) => fn(),
  isCurrent = () => true,
  isEdited = () => false,
  heldFor,
  voice,
} = {}) {
  if (isEdited()) return { skipped: 'edited' };
  if (!isCurrent()) return { skipped: 'stale' };
  if (!result || !result.deferred) return { skipped: 'not_deferred' };
  const messageId = result.messageId || null;
  if (queue && messageId && queue.findOpenByMessageId(messageId)) {
    return { skipped: 'duplicate' };
  }

  const facts = localFacts({
    decision: result.decision,
    heuristic: result.heuristic,
    savedContact: result.savedContact,
    pushName: result.pushName,
    digits: result.formattedNumber,
  });
  const explained = await explainSuspicion({
    messages: result.reviewMessages,
    maskClient,
    maskCache,
    llmOptions: llmReview,
    env,
  });
  const card = buildReviewCard({ facts, guide: explained.guide });

  return exclusive(() => deliverGuidedCard({
    result, queue, messageId, explained, card, forward, sendText, sendPoll, isCurrent, isEdited, heldFor, voice, maskClient,
  }));
}

/** @param {any} options */
async function deliverGuidedCard({
  result, queue, messageId, explained, card, forward, sendText, sendPoll, isCurrent, isEdited, heldFor, voice, maskClient,
}) {
  const stopped = () => isEdited() || !isCurrent();
  const stop = () => ({ skipped: isEdited() ? 'edited' : 'stale' });
  if (stopped()) return stop();
  let forwarded = false;
  let forwardError = null;
  let cardSent = false;
  if (typeof forward === 'function') {
    try {
      await forward();
      forwarded = true;
    } catch (err) {
      forwardError = err && err.message ? err.message : String(err);
    }
  }
  if (stopped()) return stop();
  if (typeof sendText === 'function') {
    try {
      await sendText(card);
      cardSent = true;
    } catch (err) {
      const cardError = err && err.message ? err.message : String(err);
      forwardError = forwardError || cardError;
    }
  }

  let pollId = null;
  if (stopped()) return stop();
  if (typeof sendPoll === 'function') {
    try {
      pollId = messageIdOf(await sendPoll(REVIEW_POLL_NAME, optionLabels(REVIEW_OPTIONS)));
    } catch (err) {
      pollId = null;
      forwardError = forwardError || (err && err.message ? err.message : String(err));
    }
  }
  const pollSent = Boolean(pollId);
  if (!pollId && !stopped() && typeof sendText === 'function') {
    try {
      pollId = messageIdOf(await sendText(POLL_FALLBACK));
    } catch (err) {
      pollId = null;
      forwardError = forwardError || (err && err.message ? err.message : String(err));
    }
  }
  if (!pollId || !queue) {
    return {
      skipped: pollId ? null : 'no_poll',
      forwarded,
      forwardError,
      guide: explained.guide,
      redacted: explained.redacted,
      card,
      pollId,
    };
  }

  const decision = result.decision || {};
  // Held for the account that sent it: a relink of that account asks again, any other closes it.
  // Only an edit voids the card; a session that ended holds it instead.
  const edited = isEdited();
  const held = !edited && typeof heldFor === 'function' ? heldFor(pollId) : undefined;
  const closed = edited || (held === undefined && !isCurrent());
  const closedAt = new Date().toISOString();
  queue.add({
    pollId,
    safeFirstReview: true,
    messageId,
    chatId: result.chatId,
    digits: result.formattedNumber || null,
    savedContact: result.savedContact ?? null,
    pushName: result.pushName || null,
    listName: result.listName || result.pushName || null,
    archiveReason: decision.archiveReason || null,
    blockReason: decision.blockReason || null,
    heuristicId: (result.heuristic && result.heuristic.id) || decision.heuristicId || null,
    contactName: reviewContactName(result),
    proposedAction: decision.action,
    createdAt: new Date().toISOString(),
    resolved: closed,
    ...(closed ? { voidReason: edited ? 'edited' : 'session_ended', resolvedAt: closedAt } : {}),
    ...(held !== undefined ? { accountId: held, heldFor: held } : {}),
  });
  if (voice && messageId && cardSent && pollSent && explained.guide && !closed && held === undefined) {
    void queueVoice({ voice, queue, pollId, messageId, guide: explained.guide, result, maskClient }).catch(() => {
      log.warn('guided voice note failed', { stage: 'queue' });
    });
  }
  return {
    skipped: null,
    forwarded,
    forwardError,
    guide: explained.guide,
    redacted: explained.redacted,
    card,
    pollId,
  };
}

async function queueVoice({ voice, queue, pollId, messageId, guide, result, maskClient }) {
  let jobs = pendingVoice.get(queue);
  if (!jobs) {
    jobs = new Map();
    pendingVoice.set(queue, jobs);
  }
  if (jobs.has(pollId)) return;
  const { controller, dispose } = createAbortDeadline(voice.ttsClient.timeoutMs, voice.sessionSignal);
  jobs.set(pollId, { messageId, controller });
  try {
    const current = () => voice.isSessionCurrent() && !queue.isVoided?.(pollId) &&
      queue.findOpenByMessageId(messageId)?.pollId === pollId;
    await sendReviewVoice({
      guide, result, maskClient, ttsClient: voice.ttsClient, sendVoiceNote: voice.send, current,
      signal: controller.signal,
    });
  } finally {
    dispose();
    jobs.delete(pollId);
  }
}

module.exports = {
  POLL_FALLBACK,
  reviewContactName,
  deliverGuidedReview,
  invalidatePendingGuidedReview,
};
