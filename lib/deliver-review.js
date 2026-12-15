'use strict';

const { contactNameForBlock } = require('./block-policy');
const { messageIdOf } = require('./self-chat');
const { explainSuspicion } = require('./review-guide');
const {
  REVIEW_POLL_NAME,
  REVIEW_OPTIONS,
  optionLabels,
  localFacts,
  buildReviewCard,
} = require('./review-prompt');

const POLL_FALLBACK = '投票出唔到。回覆呢條，打 1 封鎖並封存、2 只封存、3 留低。';

const deliveries = new WeakMap();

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
 * @property {() => boolean} [isCurrent]
 * @property {(pollId: string) => string | undefined} [heldFor] account to hold a poll for, when it was sent as its session ended
 */

function invalidatePendingGuidedReview(queue, messageId) {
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
  const run = previous.then(() => prepareGuidedReview({ ...options, isCurrent: () => !pending.cancelled }));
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
  heldFor,
} = {}) {
  if (!isCurrent()) return { skipped: 'edited' };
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
    result, queue, messageId, explained, card, forward, sendText, sendPoll, isCurrent, heldFor,
  }));
}

/** @param {any} options */
async function deliverGuidedCard({
  result, queue, messageId, explained, card, forward, sendText, sendPoll, isCurrent, heldFor,
}) {
  if (!isCurrent()) return { skipped: 'edited' };
  let forwarded = false;
  let forwardError = null;
  if (typeof forward === 'function') {
    try {
      await forward();
      forwarded = true;
    } catch (err) {
      forwardError = err && err.message ? err.message : String(err);
    }
  }
  if (!isCurrent()) return { skipped: 'edited' };
  if (typeof sendText === 'function') {
    try {
      await sendText(card);
    } catch (err) {
      const cardError = err && err.message ? err.message : String(err);
      forwardError = forwardError || cardError;
    }
  }

  let pollId = null;
  if (!isCurrent()) return { skipped: 'edited' };
  if (typeof sendPoll === 'function') {
    try {
      pollId = messageIdOf(await sendPoll(REVIEW_POLL_NAME, optionLabels(REVIEW_OPTIONS)));
    } catch (err) {
      pollId = null;
      forwardError = forwardError || (err && err.message ? err.message : String(err));
    }
  }
  if (!pollId && isCurrent() && typeof sendText === 'function') {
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
  const held = typeof heldFor === 'function' ? heldFor(pollId) : undefined;
  queue.add({
    pollId,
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
    resolved: !isCurrent(),
    ...(!isCurrent() ? { voidReason: 'edited', resolvedAt: new Date().toISOString() } : {}),
    ...(held !== undefined && isCurrent() ? { accountId: held, heldFor: held } : {}),
  });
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

module.exports = {
  POLL_FALLBACK,
  reviewContactName,
  deliverGuidedReview,
  invalidatePendingGuidedReview,
};
