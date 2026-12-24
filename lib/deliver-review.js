'use strict';

const { contactNameForBlock } = require('./block-policy');
const { messageIdOf } = require('./self-chat');
const { reviewPerson, personDigits } = require('./decision-person');
const { beginWarning, sendReviewExplanation } = require('./review-guide');
const { prefixBotMessage } = require('./bot-message');
const {
  reviewPollName,
  UNIDENTIFIED_WARNING,
  REVIEW_OPTIONS,
  optionLabels,
  localFacts,
  buildReviewCard,
} = require('./review-prompt');

const POLL_FALLBACK = `問卷出唔到。回覆呢條，打 ${optionLabels(REVIEW_OPTIONS).map((label, i) => `${i + 1} ${label}`).join('、')}。`;

const deliveries = new WeakMap();

/**
 * @typedef {Object} GuidedReviewOptions
 * @property {any} [result]
 * @property {import('./types').MaskClient} [maskClient]
 * @property {any} [maskCache]
 * @property {Record<string, any>} [llmReview]
 * @property {NodeJS.ProcessEnv} [env]
 * @property {any} [queue]
 * @property {(text: string) => Promise<any>} [sendText]
 * @property {(name: string, options: string[]) => Promise<any>} [sendPoll]
 * @property {(fn: () => any) => any} [exclusive]
 * @property {() => boolean} [isCurrent] false once the WhatsApp session that started the review has ended
 * @property {() => boolean} [isEdited] true once the sender edited the reviewed message
 * @property {() => boolean} [isRevoked] true once the sender revoked the reviewed message
 * @property {(pollId: string) => string | undefined} [heldFor] account to hold a poll for, when it was sent as its session ended
 */

function invalidatePendingGuidedReview(queue, messageId, reason = 'edited') {
  const pending = deliveries.get(queue)?.pending.get(messageId);
  if (!pending || pending.cancelled) return 0;
  pending.cancelled = true;
  pending.cancelReason = reason === 'revoked' ? 'revoked' : 'edited';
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
  const pending = { cancelled: false, cancelReason: null };
  if (messageId) state.pending.set(messageId, pending);
  const previous = state.chats.get(result.chatId) || Promise.resolve();
  const cancellationReason = () => {
    if (pending.cancelReason) return pending.cancelReason;
    if (options.isRevoked && options.isRevoked()) return 'revoked';
    if (options.isEdited && options.isEdited()) return 'edited';
    return null;
  };
  const run = previous.then(() => prepareGuidedReview({
    ...options,
    isEdited: () => cancellationReason() !== null,
    isRevoked: () => cancellationReason() === 'revoked',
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
  sendText,
  sendPoll,
  exclusive = (fn) => fn(),
  isCurrent = () => true,
  isEdited = () => false,
  isRevoked = () => false,
  heldFor,
} = {}) {
  const cancelled = () => (isRevoked() ? 'revoked' : isEdited() ? 'edited' : null);
  if (cancelled()) return { skipped: cancelled() };
  if (!isCurrent()) return { skipped: 'stale' };
  if (!result || !result.deferred) return { skipped: 'not_deferred' };
  const messageId = result.messageId || null;
  if (queue && messageId && queue.findOpenByMessageId(messageId)) {
    return { skipped: 'duplicate' };
  }

  const who = reviewPerson(result);
  const facts = localFacts({
    decision: result.decision,
    heuristic: result.heuristic,
    pushName: who,
    savedContact: result.savedContact,
  });
  const card = buildReviewCard({ facts: who ? facts : `${facts}\n${UNIDENTIFIED_WARNING}` });
  const canExplain = beginWarning(queue, () => isCurrent() && !cancelled());
  const delivered = await exclusive(() => deliverGuidedCard({
    result, queue, messageId, card, who, sendText, sendPoll, isCurrent, isEdited, isRevoked, heldFor,
  }));
  if (!delivered.pollId || delivered.deliveryError || !sendText) return delivered;
  return {
    ...delivered,
    explanation: sendReviewExplanation({
      messages: result.reviewMessages, maskClient, maskCache, llmReview, env,
      digits: personDigits(result), queue, pollId: delivered.pollId,
      isCurrent: canExplain,
      sendText: (text) => sendText(prefixBotMessage(text)),
      exclusive,
    }),
  };
}

/** @param {any} options */
async function deliverGuidedCard({
  result, queue, messageId, card, who, sendText, sendPoll, isCurrent, isEdited, isRevoked, heldFor,
}) {
  const cancelled = () => (isRevoked() ? 'revoked' : isEdited() ? 'edited' : null);
  const stopped = () => Boolean(cancelled()) || !isCurrent();
  const stop = () => ({ skipped: cancelled() || 'stale' });
  if (stopped()) return stop();
  const botText = typeof sendText === 'function'
    ? (text) => sendText(prefixBotMessage(text))
    : null;
  let deliveryError = null;
  if (botText) {
    try {
      await botText(card);
    } catch (err) {
      deliveryError = err && err.message ? err.message : String(err);
    }
  }

  let pollId = null;
  if (stopped()) return stop();
  if (!who) {
    return { skipped: 'unidentified', card, deliveryError, warningOnly: Boolean(sendText && !deliveryError) };
  }
  const question = reviewPollName(who, result.savedContact);
  if (typeof sendPoll === 'function') {
    try {
      pollId = messageIdOf(await sendPoll(prefixBotMessage(question), optionLabels(REVIEW_OPTIONS)));
    } catch (err) {
      pollId = null;
      deliveryError = deliveryError || (err && err.message ? err.message : String(err));
    }
  }
  if (!pollId && !stopped() && botText) {
    try {
      pollId = messageIdOf(await botText(`${question}\n${POLL_FALLBACK}`));
    } catch (err) {
      pollId = null;
      deliveryError = deliveryError || (err && err.message ? err.message : String(err));
    }
  }
  if (!pollId || !queue) {
    return { skipped: pollId ? null : 'no_poll', deliveryError, card, pollId };
  }

  const decision = result.decision || {};
  // Held for the account that sent it: a relink of that account asks again, any other closes it.
  // Only an edit or revoke voids the card; a session that ended holds it instead.
  const cancelReason = cancelled();
  const held = !cancelReason && typeof heldFor === 'function' ? heldFor(pollId) : undefined;
  const closed = Boolean(cancelReason) || (held === undefined && !isCurrent());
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
    ...(closed ? { voidReason: cancelReason || 'session_ended', resolvedAt: closedAt } : {}),
    ...(held !== undefined ? { accountId: held, heldFor: held } : {}),
  });
  return { skipped: null, deliveryError, card, pollId };
}

module.exports = {
  POLL_FALLBACK,
  reviewContactName,
  deliverGuidedReview,
  invalidatePendingGuidedReview,
};
