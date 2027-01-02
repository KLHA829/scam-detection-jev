'use strict';

const log = require('../core/log');
const { sendBotText, sendBotPoll } = require('../core/bot-message');
const { reviewPerson } = require('../core/decision-person');
const {
  MENU_PAGES,
  buildMenuPage,
  buildMoreMenuPage,
  optionLabels,
  reviewReminder,
  reviewPollName,
  UNIDENTIFIED_WARNING,
  REVIEW_OPTIONS,
} = require('../core/review-prompt');
const { rememberMenuPoll, messageIdOf } = require('./self-chat');
const { loadRecentBlocksForCommands } = require('./commands');

/** @type {string} */
const PINNED_MODE_TEXT = '處理方式已經由幫你裝嘅人固定咗，喺呢度改唔到。想改，請搵佢。';

/** @type {string} */
const VOIDED_POLL_TEXT = '呢張問卷已經作廢：對方改咗訊息，所以我唔會封鎖，亦唔會收埋對話。';
/** @type {string} */
const REVOKED_POLL_TEXT = '對方收回咗呢條訊息，呢張覆核卡已作廢，所以我唔會封鎖，亦唔會收埋對話。想封鎖對方，請喺 WhatsApp 打開同佢嘅對話，自己撳「封鎖」。';
/** @type {string} */
const CLEARED_POLL_TEXT = '呢張舊提示卡已經一次過清走咗，冇封鎖亦冇收埋對話。';
const EXPIRED_REVIEW_POLL_TEXT = '呢張問卷已經過期，冇改任何嘢。如果仲想處理，請打「選單」再嚟過。';
const EXPIRED_MENU_POLL_TEXT = '呢個選單已經過期，請打「選單」開返新嘅。';

/**
 * @param {string|null|undefined} voidReason
 * @returns {string}
 */
function voidedPollText(voidReason) {
  if (voidReason === 'revoked') return REVOKED_POLL_TEXT;
  if (voidReason === 'bulk_cleared') return CLEARED_POLL_TEXT;
  return VOIDED_POLL_TEXT;
}

/**
 * @param {import('./flow-types').OperatorTransport|null|undefined} transport
 * @returns {string|null}
 */
function selfWid(transport) {
  return transport && typeof transport.getSelfWid === 'function'
    ? transport.getSelfWid()
    : null;
}

/**
 * @param {string|null|undefined} wid
 * @param {{reviewQueue?: import('./flow-types').ReviewQueue, env?: NodeJS.ProcessEnv, stateDb?: any}} [menuCtx]
 * @returns {boolean}
 */
function hasActiveBlocks(wid, { reviewQueue, env, stateDb } = {}) {
  try {
    if (reviewQueue && typeof reviewQueue.findOpenUnblock === 'function' && reviewQueue.findOpenUnblock().length > 0) {
      return true;
    }
    if (!wid) return false;
    return loadRecentBlocksForCommands(env, 1, { accountId: wid, stateDb }).length > 0;
  } catch (err) {
    log.warn('could not check active blocks for menu', {
      error: err && err.message ? err.message : String(err),
    });
    return false;
  }
}

/**
 * @param {{reviewQueue?: import('./flow-types').ReviewQueue, env?: NodeJS.ProcessEnv}} [menuCtx]
 * @returns {{openReviews: number, queueFull: boolean}}
 */
function reviewMenuState(menuCtx) {
  try {
    const reviewQueue = menuCtx && menuCtx.reviewQueue;
    const openReviews = reviewQueue && typeof reviewQueue.findOpenReview === 'function'
      ? reviewQueue.findOpenReview().length
      : 0;
    const queueFull = reviewQueue && typeof reviewQueue.reviewQueueFull === 'function'
      ? Boolean(reviewQueue.reviewQueueFull())
      : false;
    return { openReviews, queueFull };
  } catch (err) {
    log.warn('could not check open reviews for menu', {
      error: err && err.message ? err.message : String(err),
    });
    return { openReviews: 0, queueFull: false };
  }
}

/**
 * The tap-only way into what the typed commands do. Best effort: a failed menu never fails its caller.
 * @param {import('./flow-types').OperatorTransport} transport
 * @param {{name: string, options: {id: string, label: string}[], fallback?: string}} [page]
 * @param {any} [operator] remembers the newest menu poll so older menu polls expire
 * @param {{reviewQueue?: import('./flow-types').ReviewQueue, env?: NodeJS.ProcessEnv, stateDb?: any}} [menuCtx]
 * @returns {Promise<string|null|void>}
 */
async function sendMenuPoll(transport, page, operator, menuCtx) {
  const wid = selfWid(transport);
  if (!wid) return;
  const { openReviews, queueFull } = reviewMenuState(menuCtx);
  const resolvedPage = !page || page === MENU_PAGES.menu
    ? buildMenuPage({ operator, hasBlocks: hasActiveBlocks(wid, menuCtx), openReviews, queueFull })
    : page === MENU_PAGES.more
      ? buildMoreMenuPage({ openReviews })
      : page;
  try {
    const sent = await sendBotPoll(transport, wid, {
      name: resolvedPage.name,
      options: optionLabels(resolvedPage.options),
      allowMultipleAnswers: false,
    });
    const pollId = messageIdOf(sent);
    if (pollId) {
      rememberMenuPoll(operator, pollId, page === MENU_PAGES.clear_reviews ? 'clear_reviews' : null);
      return pollId;
    }
  } catch (err) {
    log.error('menu poll failed', { error: err && err.message ? err.message : String(err) });
  }
  // Only an explicitly requested help page needs fallback advice. A failed
  // courtesy menu after a completed action must leave its receipt last.
  if (!page) return;
  const advice = resolvedPage.fallback || resolvedPage.name;
  try {
    await sendBotText(transport, wid, `${advice}\n問卷暫時開唔到。想再試，喺呢度打「選單」。`);
  } catch (err) {
    log.error('menu text failed', { error: err?.message || String(err) });
  }
}

/**
 * @param {import('./flow-types').OperatorDeps} deps
 * @param {string} wid
 * @param {string} text
 * @returns {Promise<void>}
 */
async function sendHelpText({ transport, pacer, operator, reviewQueue, env, stateDb }, wid, text) {
  await pacer.exclusive(async () => {
    try {
      await sendBotText(transport, wid, text);
    } catch (err) {
      log.error('help text failed', { error: err?.message || String(err) });
    }
    await sendMenuPoll(transport, MENU_PAGES.menu, operator, { reviewQueue, env, stateDb });
  });
}

/**
 * @param {import('./flow-types').OperatorTransport} transport
 * @param {string} wid
 * @param {import('../core/types').ReviewQueueRecord} item
 * @param {import('./flow-types').ReviewQueue} queue
 * @returns {Promise<string|null>}
 */
async function sendReviewPollMessage(transport, wid, item, queue) {
  const who = reviewPerson(item);
  if (!who) {
    await sendBotText(transport, wid, UNIDENTIFIED_WARNING);
    const current = queue.get(item.pollId);
    if (current && current.accountId === item.accountId && current.chatId === item.chatId) {
      queue.retire?.(item.pollId, 'unidentified');
    }
    return null;
  }
  await sendBotText(transport, wid, reviewReminder(who, item.savedContact));
  if (!item.messageId) return null;
  return messageIdOf(await sendBotPoll(transport, wid, {
    name: reviewPollName(who, item.savedContact),
    options: optionLabels(REVIEW_OPTIONS),
    allowMultipleAnswers: false,
  }));
}

/**
 * Re-send polls for open review cards whose previous poll died on logout/re-link (`repoll: true`).
 * Poll replacement is recovery, not an optional reminder, so it runs regardless of reminder config.
 * @param {import('./flow-types').OperatorTransport} transport
 * @param {import('./flow-types').ReviewQueue|null|undefined} queue
 * @param {import('./flow-types').ActionPacer} pacer
 * @param {number} [now]
 * @returns {Promise<number>} replacement polls sent
 */
async function resendReviewPolls(transport, queue, pacer, now = Date.now()) {
  const wid = selfWid(transport);
  if (!wid || !queue || typeof queue.findOpenReview !== 'function') return 0;
  const pending = queue.findOpenReview().filter((item) => Boolean(item.repoll));
  let sent = 0;
  for (const item of pending) {
    try {
      await pacer.exclusive(async () => {
        const current = queue.get(item.pollId);
        if (!current || current.resolved || current.heldFor !== undefined || !current.repoll || queue.isPendingVoid(item.pollId)) {
          return;
        }
        const pollId = await sendReviewPollMessage(transport, wid, current, queue);
        if (current.messageId && !pollId) return;
        // Re-check inside noteReviewRepoll: an edit or logout during send voids/holds the card.
        if (queue.noteReviewRepoll?.(item.pollId, now, pollId)) sent += 1;
      });
    } catch (err) {
      log.error('review repoll failed', { error: err && err.message ? err.message : String(err) });
    }
  }
  return sent;
}

/**
 * @param {any} value
 * @param {number} fallback
 */
function nonNegativeInt(value, fallback) {
  if (value == null || String(value).trim() === '') return fallback;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

const DEFAULT_REVIEW_REMINDER_MS = 24 * 60 * 60 * 1000;
const DEFAULT_REVIEW_REMINDER_MAX = 3;
const REVIEW_REMINDERS_PER_CHECK = 3;

/**
 * Nudge an owner who has left a review card unanswered for REVIEW_REMINDER_MS (default 24h;
 * 0 disables), at most REVIEW_REMINDER_MAX (default 3) times per card. Each reminder re-sends
 * the poll so the owner need not scroll back; it never archives or blocks.
 * @param {import('./flow-types').OperatorTransport} transport
 * @param {import('./flow-types').ReviewQueue|null|undefined} queue
 * @param {import('./flow-types').ActionPacer} pacer
 * @param {number} [now]
 * @param {Record<string, any>} [env]
 * @returns {Promise<number>} reminders sent
 */
async function sendReviewRemindersIfDue(transport, queue, pacer, now = Date.now(), env = process.env) {
  const wid = selfWid(transport);
  if (!wid || !queue || typeof queue.findOpenReview !== 'function') return 0;
  const intervalMs = nonNegativeInt(env && env.REVIEW_REMINDER_MS, DEFAULT_REVIEW_REMINDER_MS);
  const max = nonNegativeInt(env && env.REVIEW_REMINDER_MAX, DEFAULT_REVIEW_REMINDER_MAX);
  if (intervalMs === 0 || max === 0) return 0;
  const due = queue.findOpenReview().filter((item) => {
    if (item.repoll) return false;
    if ((Number(item.reminders) || 0) >= max) return false;
    const since = Date.parse(item.remindedAt || item.createdAt || '');
    return Number.isFinite(since) && now - since >= intervalMs;
  }).slice(0, REVIEW_REMINDERS_PER_CHECK);
  let sent = 0;
  for (const item of due) {
    try {
      await pacer.exclusive(async () => {
        const pre = queue.get(item.pollId);
        if (!pre || pre.resolved || pre.heldFor !== undefined || queue.isPendingVoid(item.pollId) || selfWid(transport) !== wid) {
          return;
        }
        // Counted before sending, so a failed save or send cannot repeat the reminder every check.
        if (!queue.noteReviewReminder?.(item.pollId, now)) return;
        const pollId = await sendReviewPollMessage(transport, wid, item, queue);
        sent += 1;
        if (!pollId) return;
        const current = queue.get(item.pollId);
        // An edit or logout that arrived while sending voids/holds the card; its fresh poll must not stay answerable.
        if (!current || current.resolved || current.heldFor !== undefined || queue.isPendingVoid(item.pollId)) return;
        queue.add({
          ...current,
          pollId,
          safeFirstReview: true,
          reminderOf: item.pollId,
          reopened: undefined,
          reminders: undefined,
          remindedAt: undefined,
          createdAt: new Date(now).toISOString(),
        });
      });
    } catch (err) {
      log.error('review reminder failed', { error: err && err.message ? err.message : String(err) });
    }
  }
  return sent;
}

module.exports = {
  PINNED_MODE_TEXT,
  VOIDED_POLL_TEXT,
  REVOKED_POLL_TEXT,
  CLEARED_POLL_TEXT,
  EXPIRED_REVIEW_POLL_TEXT,
  EXPIRED_MENU_POLL_TEXT,
  voidedPollText,
  selfWid,
  sendMenuPoll,
  sendHelpText,
  sendReviewPollMessage,
  resendReviewPolls,
  sendReviewRemindersIfDue,
};
