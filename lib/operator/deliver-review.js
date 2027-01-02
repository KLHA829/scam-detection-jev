'use strict';

const { contactNameForBlock } = require('../core/block-policy');
const { messageIdOf } = require('./self-chat');
const { reviewPerson, personDigits } = require('../core/decision-person');
const { beginWarning, sendReviewExplanation } = require('../pipeline/review-guide');
const { prefixBotMessage } = require('../core/bot-message');
const log = require('../core/log');
const {
  reviewPollName,
  UNIDENTIFIED_WARNING,
  REVIEW_OPTIONS,
  SAFETY_ADVICE,
  optionLabels,
  localFacts,
  buildReviewCard,
} = require('../core/review-prompt');

const POLL_FALLBACK = `問卷出唔到。回覆呢條，打 ${optionLabels(REVIEW_OPTIONS).map((label, i) => `${i + 1} ${label}`).join('、')}。`;
const REVIEW_QUEUE_FULL_TEXT = [
  SAFETY_ADVICE,
  '而家未處理嘅可疑訊息提示卡太多，已經到咗上限。',
  '我冇再開新嘅問卷，亦冇改動任何對話。請喺下面問卷或者打「選單」揀「清走舊提示卡」，或者先處理舊嘅提示卡，之後再嚟過。',
].join('\n');
const REVIEW_QUEUE_WRITE_FAILED_NOTE = '我記唔低呢張提示卡，所以冇開問卷，亦冇改動任何對話。請先照上面咁做，遲啲再試。';
const REVIEW_QUEUE_WRITE_FAILURE_CODES = new Set([
  'EACCES', 'EPERM', 'EBUSY', 'ENOSPC', 'EIO', 'EROFS', 'EDQUOT',
  'STATE_DB_DEGRADED', 'STATE_DB_CORRUPT',
  'SQLITE_FULL', 'SQLITE_BUSY', 'SQLITE_READONLY', 'SQLITE_IOERR', 'SQLITE_CORRUPT', 'SQLITE_NOTADB',
]);
const REVIEW_QUEUE_WRITE_FAILURE_PATTERN = /^(?:refusing to overwrite|state database is (?:temporarily unavailable|corrupt)|EACCES|EPERM|EBUSY|ENOSPC|EIO|EROFS|EDQUOT)\b|database or disk is full|database is locked|disk I\/O error|readonly database|attempt to write a readonly database|database disk image is malformed|file is not a database/i;

function isQueueWriteFailure(err) {
  if (!err) return false;
  if (err.code && REVIEW_QUEUE_WRITE_FAILURE_CODES.has(err.code)) return true;
  return REVIEW_QUEUE_WRITE_FAILURE_PATTERN.test(String(err.message || ''));
}

const deliveries = new WeakMap();

/**
 * @typedef {Object} GuidedReviewOptions
 * @property {any} [result]
 * @property {import('../core/types').MaskClient} [maskClient]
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
 * @property {(pollId: string) => string | false | undefined} [heldFor] account to hold a late poll for, or false if its link is still valid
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

function reviewRecordFields(result, messageId) {
  const decision = result.decision || {};
  return {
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
  if (!who) {
    if (botText) {
      try {
        await botText(card);
      } catch (err) {
        deliveryError = err && err.message ? err.message : String(err);
      }
    }
    if (stopped()) return stop();
    return { skipped: 'unidentified', card, deliveryError, warningOnly: Boolean(sendText && !deliveryError) };
  }

  const sendQueueFullWarning = async () => {
    let error = null;
    if (botText) {
      try {
        await botText(REVIEW_QUEUE_FULL_TEXT);
      } catch (err) {
        error = err && err.message ? err.message : String(err);
      }
    }
    if (stopped()) return stop();
    return {
      skipped: 'queue_full',
      card: REVIEW_QUEUE_FULL_TEXT,
      deliveryError: error,
      warningOnly: Boolean(sendText && !error),
    };
  };
  const fields = reviewRecordFields(result, messageId);
  let reservationKey = null;
  if (queue && typeof queue.reserveReview === 'function') {
    try {
      reservationKey = queue.reserveReview(fields);
    } catch (err) {
      if (err && err.code === 'REVIEW_QUEUE_FULL') return sendQueueFullWarning();
      if (!isQueueWriteFailure(err)) throw err;
      const reserveError = err && err.message ? err.message : String(err);
      log.warn('review queue reservation write failed; sent warning-only fallback', {
        code: err && err.code ? err.code : 'write_failed',
        error: reserveError,
      });
      const warningText = `${card}\n${REVIEW_QUEUE_WRITE_FAILED_NOTE}`;
      let error = null;
      if (botText) {
        try {
          await botText(warningText);
        } catch (sendErr) {
          error = sendErr && sendErr.message ? sendErr.message : String(sendErr);
        }
      }
      if (stopped()) return stop();
      return {
        skipped: 'queue_write_failed',
        card: warningText,
        deliveryError: error,
        reserveError,
        warningOnly: Boolean(sendText && !error),
      };
    }
  }

  if (botText) {
    try {
      await botText(card);
    } catch (err) {
      deliveryError = err && err.message ? err.message : String(err);
    }
  }

  if (stopped()) {
    if (reservationKey) {
      try {
        queue.cancelReviewReservation?.(reservationKey);
      } catch { /* best-effort reservation cleanup */ }
    }
    return stop();
  }
  let pollId = null;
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
  if (!pollId) {
    if (reservationKey) {
      try {
        queue.cancelReviewReservation?.(reservationKey);
      } catch (err) {
        deliveryError = deliveryError || (err && err.message ? err.message : String(err));
      }
    }
    return { skipped: 'no_poll', deliveryError, card, pollId: null };
  }
  if (!queue) {
    return { skipped: null, deliveryError, card, pollId };
  }

  // Held for the account that sent it: a relink of that account asks again, any other closes it.
  // A confirmed poll on the same link stays actionable without a second send.
  const cancelReason = cancelled();
  const held = !cancelReason && typeof heldFor === 'function' ? heldFor(pollId) : undefined;
  const closed = Boolean(cancelReason) || (held === undefined && !isCurrent());
  const closedAt = new Date().toISOString();
  const closedFields = {
    resolved: closed,
    ...(closed ? { voidReason: cancelReason || 'session_ended', resolvedAt: closedAt } : {}),
    ...(typeof held === 'string' ? { accountId: held, heldFor: held } : {}),
  };
  if (reservationKey) {
    try {
      queue.finalizeReviewReservation(reservationKey, pollId, closedFields);
    } catch (err) {
      deliveryError = deliveryError || (err && err.message ? err.message : String(err));
    }
  } else {
    queue.add({ ...fields, ...closedFields, pollId });
  }
  return { skipped: null, deliveryError, card, pollId };
}

module.exports = {
  POLL_FALLBACK,
  REVIEW_QUEUE_FULL_TEXT,
  reviewContactName,
  deliverGuidedReview,
  invalidatePendingGuidedReview,
};
