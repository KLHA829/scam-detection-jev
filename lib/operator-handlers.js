'use strict';

const log = require('./log');
const { UNVERIFIED, AUTO_PAUSED_LINE } = require('./screening-status');
const { blockAndRename, unblockContact } = require('./wa-actions');
const { loadSenderContact } = require('./sender-contact');
const { personName, personDigits, personLabel, reviewPerson } = require('./decision-person');
const { isLidId, resolveRealNumber } = require('./lid');
const { applyReviewChoice, applyUnblockChoice } = require('./apply-review-choice');
const guided = require('./guided-action');
const { buildActionNotice } = require('./action-notice');
const { sendBotText, sendBotPoll } = require('./bot-message');
const { beginWarning, sendReviewExplanation } = require('./review-guide');
const { OPEN_MENU } = require('./operator-help');
const {
  SETUP_INTRO,
  SETUP_RECONFIGURE_INTRO,
  SETUP_CONFIRMATIONS,
  SETUP_POLL_NAME,
  SETUP_OPTIONS,
  SETUP_INVALID_ANSWER,
  SETUP_REMINDER,
  reviewReminder,
  firstContactWarning,
  reviewPollName,
  UNIDENTIFIED_WARNING,
  REVIEW_OPTIONS,
  UNBLOCK_OPTIONS,
  MENU_PAGES,
  buildMenuPage,
  buildMoreMenuPage,
  UNBLOCK_PICK_POLL_NAME,
  UNBLOCK_PICK_CANCEL,
  optionLabels,
} = require('./review-prompt');
const {
  normalizeOperatorText,
  serializedId,
  messageIdOf,
  voteChatId,
  rememberMenuPoll,
  routeSelfText,
  routeVote,
} = require('./self-chat');
const {
  OPERATOR_GUIDE_TEXT,
  OPERATOR_HELP_TEXT,
  parseOperatorCommand,
  shouldProcessSelfMessageBody,
  resolveUnblockCommand,
  unblockPickCandidates,
  formatRecentBlocksList,
  formatAmbiguousUnblock,
  formatAmbiguousKeepBlocked,
  loadRecentBlocksForCommands,
} = require('./operator-commands');

/**
 * @typedef {import('./types').WhatsAppTransport & {
 *   getSelfWid: () => string|null,
 *   isSelfChatId: (chatId: string) => Promise<boolean>|boolean,
 *   sendText: (to: string, text: string) => Promise<any>,
 *   sendPoll: (to: string, poll: any) => Promise<any>,
 *   getChat: (id: string) => Promise<any>,
 *   getContact?: (id: string) => Promise<any>,
 *   getChatContact: (chat: any) => Promise<any>,
 *   archiveChat: (chat: any) => Promise<any>,
 * }} OperatorTransport
 */

/**
 * @typedef {Object} ActionPacer
 * @property {(fn: () => Promise<any>) => Promise<any>} exclusive
 * @property {() => Promise<any>} pause
 * @property {number} [gapMs]
 */

/**
 * @typedef {Object} OperatorState
 * @property {() => boolean} pinned
 * @property {(mode: string) => any} choose
 * @property {(pollId: string) => any} rememberSetupPoll
 * @property {(pollId: string) => any} rememberReconfigurePoll
 * @property {() => any} [clearSetupPoll]
 * @property {() => boolean} [needsSetup]
 * @property {() => string} [mode]
 * @property {() => boolean} [paused]
 * @property {() => any} [pause]
 * @property {() => any} [resume]
 * @property {() => boolean} [awaitingChoice]
 * @property {(pollId: string) => boolean} [isSetupPoll]
 * @property {(now?: number) => boolean} [setupReminderDue]
 * @property {(now?: number) => any} [noteSetupReminder]
 */

/**
 * @typedef {Object} ReviewQueue
 * @property {(row: import('./types').ReviewQueueRecord) => any} add
 * @property {(pollId: string) => import('./types').ReviewQueueRecord|null|undefined} get
 * @property {(pollId: string, action?: import('./types').GuidedAction) => import('./types').ReviewQueueRecord|null|undefined} consume
 * @property {(record: import('./types').ReviewQueueRecord, patch: Partial<import('./types').GuidedAction>, beforeWrite?: boolean) => void} checkpoint
 * @property {(owner: string) => import('./types').ReviewQueueRecord[]} pendingActions
 * @property {(owner: string, blockId: string) => boolean} hasUndo
 * @property {() => string|null} [accountId]
 * @property {(pollId: string, options?: { sessionEnded?: boolean, accountId?: string|null, currentAccountId?: string|null }) => any} release
 * @property {(pollId: string) => boolean} isPendingVoid
 * @property {(pollId: string) => string|null} [voidReason]
 * @property {(pollId: string) => boolean} [isVoided]
 * @property {(pollId: string) => void} [settle]
 * @property {(pollId: string, reason: string) => any} [retire]
 * @property {() => import('./types').ReviewQueueRecord[]} [findOpenUnblock]
 * @property {() => import('./types').ReviewQueueRecord[]} [findOpenReview]
 * @property {() => number} [openReviewCount]
 * @property {() => boolean} [reviewQueueFull]
 * @property {(reason?: string) => number} [clearOpenReviews]
 * @property {(pollId: string, now?: number, replacementPollId?: string|null) => any} [noteReviewRepoll]
 * @property {(pollId: string, now?: number) => any} [noteReviewReminder]
 */

/**
 * @typedef {Object} ActionNoticeOptions
 * @property {() => boolean} [isCurrent]
 * @property {NodeJS.ProcessEnv} [env]
 * @property {import('./types').MaskClient} [maskClient]
 * @property {any} [maskCache]
 * @property {Record<string, any>} [llmReview]
 * @property {string} [listName]
 * @property {ActionPacer} pacer
 * @property {ReviewQueue} [reviewQueue]
 */

/**
 * @typedef {Object} UnblockPollInput
 * @property {string} chatId
 * @property {string|null} [blockId]
 * @property {string|null} [priorBlockId]
 * @property {string|null} [digits]
 * @property {string|null} [formattedNumber]
 * @property {string|null} [contactName]
 * @property {string|null} [blockContactName]
 * @property {import('./types').IncomingDecision} [decision]
 * @property {boolean} [renamed]
 * @property {boolean|null} [savedContact]
 * @property {string|null} [listName]
 * @property {boolean} [askedAgain]
 */

/**
 * @typedef {Object} OperatorDeps
 * @property {ReturnType<typeof import('./screening-status').createScreeningStatus>} [screening]
 * @property {NodeJS.ProcessEnv} [env]
 * @property {() => boolean} [isCurrent]
 * @property {OperatorTransport} transport
 * @property {OperatorState} operator
 * @property {ReviewQueue} reviewQueue
 * @property {ActionPacer} pacer
 * @property {any} [botContactNames]
 * @property {any} [stateDb]
 */

/**
 * @typedef {Object} OperatorCommand
 * @property {string} kind
 * @property {string|null} [digits]
 */

/**
 * @typedef {Object} SelfChatMessage
 * @property {string} type
 * @property {string} [body]
 * @property {boolean} [fromMe]
 * @property {boolean} [isForwarded]
 * @property {boolean} [hasQuotedMsg]
 * @property {() => Promise<any>} getChat
 * @property {() => Promise<string|null>} [getQuotedMessageId]
 */

/** @type {string} */
const PINNED_MODE_TEXT = '處理方式已經由幫你裝嘅人固定咗，喺呢度改唔到。想改，請搵佢。';

/** @type {string} */
const VOIDED_POLL_TEXT = '呢張問卷已經作廢：對方改咗訊息，所以我唔會封鎖，亦唔會收埋對話。';
/** @type {string} */
const REVOKED_POLL_TEXT = '對方收回咗呢條訊息，呢張覆核卡已作廢，唔使再揀。';
/** @type {string} */
const CLEARED_POLL_TEXT = '呢張舊提示卡已經一次過清走咗，冇封鎖亦冇收埋對話。';

/**
 * @param {string|null|undefined} voidReason
 * @returns {string}
 */
function voidedPollText(voidReason) {
  if (voidReason === 'revoked') return REVOKED_POLL_TEXT;
  if (voidReason === 'bulk_cleared') return CLEARED_POLL_TEXT;
  return VOIDED_POLL_TEXT;
}
const EXPIRED_REVIEW_POLL_TEXT = '呢張問卷已經過期，冇改任何嘢。如果仲想處理，請打「選單」再嚟過。';
const EXPIRED_MENU_POLL_TEXT = '呢個選單已經過期，請打「選單」開返新嘅。';
const KEEP_AFTER_RESTART_TEXT = '今次冇再改動。請喺 WhatsApp「設定」嘅封鎖名單核對對方有冇被封鎖。';
const REASKED_TEXT = '我上次處理呢個選擇嗰陣重新啟動咗，唔肯定做完未，所以今次冇再做。請喺新嘅問卷再揀一次。';
const STALE_BLOCK_TEXT = '呢張問卷已經過時，冇改動。想解除封鎖，請喺選單再揀一次。';

/**
 * @param {import('./types').WhatsAppTransport|null|undefined} transport
 * @returns {string|null}
 */
function selfWid(transport) {
  return transport && typeof transport.getSelfWid === 'function'
    ? transport.getSelfWid()
    : null;
}

/**
 * @param {OperatorTransport} transport
 * @param {ReviewQueue|null|undefined} queue
 * @param {ActionPacer} pacer
 * @param {UnblockPollInput|null|undefined} row
 * @returns {Promise<string|null>}
 */
async function sendUnblockPoll(transport, queue, pacer, row) {
  const wid = selfWid(transport);
  if (!wid || !queue || !row || !row.chatId) return null;
  const name = personName(row);
  const digits = personDigits(row);
  try {
    if (!digits) {
      await sendBotText(transport, wid, '搵唔到對方嘅電話號碼。請喺 WhatsApp「設定」嘅封鎖名單核對，再解除封鎖。');
      return null;
    }
    const sent = await sendBotPoll(transport, wid, {
      name: `要唔要解除封鎖 ${name}（${digits}）？`,
      options: optionLabels(UNBLOCK_OPTIONS),
      allowMultipleAnswers: false,
    });
    const pollId = messageIdOf(sent);
    if (!pollId || selfWid(transport) !== wid) return null;
    queue.add({
      kind: 'unblock',
      accountId: wid,
      pollId,
      safeFirstUnblock: true,
      blockId: row.blockId ?? null,
      ...(row.priorBlockId !== undefined ? { priorBlockId: row.priorBlockId } : {}),
      chatId: row.chatId,
      digits,
      contactName: row.contactName || (row.decision && row.decision.contactName) || null,
      blockContactName:
        row.blockContactName ||
        row.contactName ||
        (row.decision && row.decision.contactName) ||
        null,
      renamed: row.renamed,
      savedContact: row.savedContact,
      listName: row.listName || null,
      ...(row.askedAgain ? { askedAgain: true } : {}),
      createdAt: new Date().toISOString(),
      resolved: false,
    });
    return pollId;
  } catch (err) {
    log.error('unblock poll failed', {
      chatId: log.redactId(row.chatId),
      error: err && err.message ? err.message : String(err),
    });
    return null;
  }
}

/**
 * @param {string|null|undefined} wid
 * @param {{reviewQueue?: ReviewQueue, env?: NodeJS.ProcessEnv, stateDb?: any}} [menuCtx]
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
 * @param {{reviewQueue?: ReviewQueue, env?: NodeJS.ProcessEnv}} [menuCtx]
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
 * @param {OperatorTransport} transport
 * @param {{name: string, options: {id: string, label: string}[], fallback?: string}} [page]
 * @param {any} [operator] remembers the newest menu poll so older menu polls expire
 * @param {{reviewQueue?: ReviewQueue, env?: NodeJS.ProcessEnv, stateDb?: any}} [menuCtx]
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
 * @param {OperatorTransport} transport
 * @param {any} result
 * @param {ActionNoticeOptions} options
 */
async function sendActionNotice(transport, result, {
  maskClient, maskCache, llmReview, env, listName, pacer, reviewQueue, isCurrent = () => true,
}) {
  const action = result && result.decision && result.decision.action;
  if (!result || result.ignored || result.deferred) return;
  const warnFirstContact = result.decision?.warnFirstContact;
  if (!warnFirstContact && action !== 'archive' && action !== 'block') return;
  const wid = selfWid(transport);
  if (!wid) {
    log.warn('self chat unavailable; action notice not sent', { chatId: log.redactId(result.chatId) });
    return;
  }
  const blocked = action === 'block' ? Boolean(result.blocked) : false;
  try {
    const canExplain = beginWarning(reviewQueue || pacer, isCurrent);
    if (warnFirstContact) {
      await pacer.exclusive(async () => {
        if (isCurrent()) await sendBotText(transport, wid, firstContactWarning(result.formattedNumber));
      });
      return;
    }
    const notice = buildActionNotice({
      action,
      blocked,
      archived: Boolean(result.archived),
      listName,
      digits: result.formattedNumber,
      decision: result.decision,
      heuristic: result.heuristic,
      offerUnblock: blocked,
    });
    let receiptSent = false;
    const pollId = await pacer.exclusive(async () => {
      try {
        await sendBotText(transport, wid, notice);
        receiptSent = true;
      } catch (err) {
        log.error('action notice failed', {
          chatId: log.redactId(result.chatId),
          error: err && err.message ? err.message : String(err),
        });
      }
      if (result.blocked) {
        return sendUnblockPoll(transport, reviewQueue, pacer, {
          ...result,
          listName,
          digits: result.formattedNumber,
          contactName: result.decision && result.decision.contactName,
          renamed: result.renamed,
          savedContact: result.savedContact,
        });
      }
    });
    if (!receiptSent) return { pollId };
    return {
      pollId,
      explanation: sendReviewExplanation({
        messages: result.reviewMessages, maskClient, maskCache, llmReview, env,
        digits: result.formattedNumber, queue: reviewQueue, pollId, isCurrent: canExplain,
        sendText: (text) => sendBotText(transport, wid, text),
        exclusive: (fn) => pacer.exclusive(fn),
      }),
    };
  } catch (err) {
    log.error('action notice failed', {
      chatId: log.redactId(result.chatId),
      error: err && err.message ? err.message : String(err),
    });
  }
}

/**
 * @param {OperatorTransport} transport
 * @param {OperatorState} operator
 * @param {{reconfigure?: boolean, screening?: OperatorDeps['screening']}} [options]
 * @returns {Promise<string|null>}
 */
async function sendSetupPoll(transport, operator, { reconfigure = false, screening } = {}) {
  const wid = selfWid(transport);
  if (!wid) {
    log.warn('self chat unavailable; operator setup not sent');
    return null;
  }
  const intro = reconfigure ? SETUP_RECONFIGURE_INTRO : SETUP_INTRO;
  const status = screening?.describe({ nextStep: '請撳下面問卷揀一個。' }) ?? UNVERIFIED;
  await sendBotText(transport, wid, `${status}\n\n${intro}`);
  const sent = await sendBotPoll(transport, wid, {
    name: SETUP_POLL_NAME,
    options: optionLabels([...SETUP_OPTIONS, OPEN_MENU]),
    allowMultipleAnswers: false,
  });
  const id = messageIdOf(sent);
  if (!id || selfWid(transport) !== wid) return null;
  if (reconfigure) operator.rememberReconfigurePoll(id);
  else operator.rememberSetupPoll(id);
  return id;
}

/**
 * Nudge an owner who has left the first-run poll unanswered.
 * @param {OperatorTransport} transport
 * @param {OperatorState} operator
 * @param {number} [now]
 * @returns {Promise<boolean>}
 */
async function sendSetupReminderIfDue(transport, operator, now = Date.now()) {
  if (typeof operator.setupReminderDue !== 'function' || !operator.setupReminderDue(now)) {
    return false;
  }
  const wid = selfWid(transport);
  if (!wid) return false;
  await sendBotText(transport, wid, SETUP_REMINDER);
  if (selfWid(transport) !== wid) return false;
  operator.noteSetupReminder?.(now);
  return true;
}

const DEFAULT_REVIEW_REMINDER_MS = 24 * 60 * 60 * 1000;
const DEFAULT_REVIEW_REMINDER_MAX = 3;
const REVIEW_REMINDERS_PER_CHECK = 3;

/**
 * @param {any} value
 * @param {number} fallback
 */
function nonNegativeInt(value, fallback) {
  if (value == null || String(value).trim() === '') return fallback;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

/**
 * @param {OperatorTransport} transport
 * @param {string} wid
 * @param {import('./types').ReviewQueueRecord} item
 * @param {ReviewQueue} queue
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
 * @param {OperatorTransport} transport
 * @param {ReviewQueue|null|undefined} queue
 * @param {ActionPacer} pacer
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
 * Nudge an owner who has left a review card unanswered for REVIEW_REMINDER_MS (default 24h;
 * 0 disables), at most REVIEW_REMINDER_MAX (default 3) times per card. Each reminder re-sends
 * the poll so the owner need not scroll back; it never archives or blocks.
 * @param {OperatorTransport} transport
 * @param {ReviewQueue|null|undefined} queue
 * @param {ActionPacer} pacer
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

/**
 * @param {OperatorTransport} transport
 * @param {OperatorState} operator
 * @param {string} mode
 * @param {OperatorDeps['screening']} [screening]
 * @param {{reviewQueue?: ReviewQueue, env?: NodeJS.ProcessEnv, stateDb?: any}} [menuCtx]
 * @returns {Promise<void>}
 */
async function confirmOperatorMode(transport, operator, mode, screening, menuCtx) {
  const wid = selfWid(transport);
  if (!wid) return;
  if (operator.pinned()) {
    await sendBotText(transport, wid, PINNED_MODE_TEXT);
    return;
  }
  let confirmation;
  let nextStep;
  let paused = false;
  try {
    const saved = operator.choose(mode);
    if (saved?.transientError || saved?.needsSetup || saved?.mode !== mode) {
      throw new Error('operator mode not confirmed');
    }
    paused = saved?.paused === true;
    confirmation = SETUP_CONFIRMATIONS[mode === 'guided' ? 'guided' : 'auto'];
  } catch {
    log.warn('could not confirm saved operator mode');
    confirmation = '確認唔到有冇記低你嘅選擇。';
    nextStep = '請撳「改處理方式」再揀一次。';
  }
  const lines = [confirmation];
  if (mode === 'auto' && paused) lines.push(AUTO_PAUSED_LINE);
  lines.push(screening?.describe({ nextStep }) ?? UNVERIFIED);
  await sendBotText(transport, wid, lines.join('\n'));
  await sendMenuPoll(transport, undefined, operator, menuCtx);
}

/**
 * Claim an open review/unblock poll for one vote, replying in self-chat when it cannot be claimed.
 * @param {OperatorTransport} transport
 * @param {ReviewQueue} queue
 * @param {ActionPacer} pacer
 * @param {string} pollId
 * @param {'review'|'unblock'} kind
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [choice]
 * @param {any} [stateDb]
 * @returns {Promise<{wid: string, record: any}|null>}
 */
async function consumeChoice(transport, queue, pacer, pollId, kind, env = process.env, choice, stateDb = null) {
  const wid = selfWid(transport);
  const existing = queue.get(pollId);
  if (!existing || !wid || (existing.accountId && existing.accountId !== wid) || existing.heldFor !== undefined) return null;
  if (existing.resolved) {
    await answerDuplicate(transport, queue, pacer, pollId, env, stateDb);
    return null;
  }
  if (existing.reopened) {
    if (!existing.accountId) return null;
    await askAgainAfterRestart(transport, queue, pacer, wid, pollId, existing, env, stateDb);
    return null;
  }
  let record;
  try {
    record = queue.consume(pollId, choice ? guided.intent(wid, choice) : undefined);
    if (record?.guidedAction) guided.busy.add(record);
  } catch (err) {
    log.error(`${kind} choice save failed`, { error: err.message });
    await pacer.exclusive(() => sendBotText(transport, wid, '我記唔低你嘅選擇，所以冇做任何嘢。請遲啲再撳一次。'));
    return null;
  }
  if (!record) {
    const voidReason = kind === 'review' && queue.isPendingVoid(pollId)
      ? (queue.voidReason?.(pollId) || 'edited')
      : null;
    await sendBotText(transport, wid, voidReason ? voidedPollText(voidReason) : '已經處理咗。');
    return null;
  }
  return { wid, record };
}

async function answerDuplicate(transport, queue, pacer, pollId, env = process.env, stateDb = null) {
  const owner = selfWid(transport);
  const item = queue.get(pollId);
  if (!owner || !item || (item.accountId && item.accountId !== owner)) return;
  const record = item.claimedBy ? queue.get(item.claimedBy) : item;
  if (record?.guidedAction) {
    if (record.guidedAction.accountId !== owner) return;
    if (guided.busy.has(record)) return sendBotText(transport, owner, guided.progressText(record));
    if (record.claimed) return guided.recoverGuidedActions(transport, queue, pacer, env, sendUnblockPoll, record, stateDb);
    if (!record.guidedAction.receipt || Object.values(record.guidedAction.effects).some((status) => status !== 'confirmed')) {
      return sendBotText(transport, owner, guided.interruptedText(record));
    }
  }
  await sendBotText(transport, owner, '已經處理咗。');
}

function recoverGuidedActions(transport, queue, pacer, env = process.env, stateDb = null) {
  return guided.recoverGuidedActions(transport, queue, pacer, env, sendUnblockPoll, undefined, stateDb);
}

/** @param {() => boolean} [sameSession] @param {any} [operator] */
async function finishGuidedChoice(transport, queue, pacer, record, result, tracked, env, stale = false, sameSession = undefined, operator = undefined, stateDb = null) {
  const { pollId, accountId } = record;
  const unblock = record.kind === 'unblock';
  try {
    const attempted = Object.keys(record.guidedAction.effects).length > 0;
    if (!attempted && !result.ok) {
      const sessionEnded = Boolean(
        ((sameSession && !sameSession()) || selfWid(transport) !== accountId) &&
        (unblock || !queue.isVoided?.(pollId)),
      );
      releaseFailedChoice(
        queue,
        pollId,
        unblock ? 'unblock' : 'review',
        result,
        sessionEnded ? { sessionEnded: true, accountId, currentAccountId: selfWid(transport) } : undefined,
      );
      if (stale) queue.retire?.(pollId, 'superseded');
      await pacer.exclusive(async () => {
        if (selfWid(transport) !== accountId) return;
        if (stale) {
          await sendBotText(transport, accountId, STALE_BLOCK_TEXT);
          await sendMenuPoll(transport, undefined, operator, { reviewQueue: queue, env, stateDb });
        } else if (tracked.stopped) {
          await sendBotText(transport, accountId, '我記唔低你嘅選擇，所以冇做任何嘢。請遲啲再撳一次。');
        } else {
          await sendBotText(
            transport,
            accountId,
            result.voided ? voidedPollText(queue.voidReason?.(pollId)) : result.text,
          );
        }
      });
      return;
    }
    let receipt = result.text;
    if (tracked.stopped || !result.ok || (record.guidedAction.effects.blockContact && !result.blocked)) {
      receipt = guided.interruptedText(record);
    } else if (result.unblocked) receipt = `${personLabel(record)}\n${result.text}`;
    else if (result.action === 'keep' && record.askedAgain) receipt = KEEP_AFTER_RESTART_TEXT;
    try {
      queue.checkpoint(record, { receipt });
    } catch (err) {
      log.error('guided receipt checkpoint pending', { code: err.code });
    }
    await guided.deliver(transport, queue, pacer, record, env, sendUnblockPoll, stateDb);
    if (unblock && selfWid(transport) === accountId && record.guidedAction.notified) {
      await pacer.exclusive(() => selfWid(transport) === accountId && sendMenuPoll(transport, undefined, operator, { reviewQueue: queue, env, stateDb }));
    }
  } finally {
    guided.busy.delete(record);
  }
}

/**
 * A vote on a poll reopened by a restart may be a replay of one that already acted:
 * never act on it, ask again on a new poll instead.
 * @param {OperatorTransport} transport
 * @param {ReviewQueue} queue
 * @param {ActionPacer} pacer
 * @param {string} wid
 * @param {string} pollId
 * @param {import('./types').ReviewQueueRecord} item
 * @param {NodeJS.ProcessEnv} env
 * @param {any} [stateDb]
 */
async function askAgainAfterRestart(transport, queue, pacer, wid, pollId, item, env, stateDb = null) {
  if (!item.kind) {
    await pacer.exclusive(() => sendBotText(transport, wid, REASKED_TEXT));
    await resendReviewPolls(transport, queue, pacer);
    return;
  }
  const openReopened = item.kind === 'unblock' && typeof queue.findOpenUnblock === 'function'
    ? queue.findOpenUnblock().filter((poll) => poll.reopened && poll.chatId === item.chatId)
    : [];
  let deadPolls = openReopened.length ? openReopened.map((poll) => poll.pollId) : [pollId];
  // Each explanation and its new poll go out as one step, so concurrent re-asks never interleave
  // one contact's explanation above another contact's poll.
  let asked;
  if (item.kind === 'unblock') {
    const row = { ...item, chatId: String(item.chatId || ''), askedAgain: true };
    asked = Boolean(await pacer.exclusive(async () => {
      await sendBotText(transport, wid, reaskedUnblockText(item));
      const latest = guided.currentBlockChange(queue, wid, row.chatId, env, stateDb);
      if (!matchesBlock(row, latest)) {
        if (openReopened.length) {
          deadPolls = openReopened.filter((poll) => !matchesBlock(poll, latest)).map((poll) => poll.pollId);
        }
        await sendBotText(transport, wid, STALE_BLOCK_TEXT);
        return true;
      }
      return sendUnblockPoll(transport, queue, pacer, { ...row, blockId: latest?.blockId ?? null });
    }));
  } else {
    asked = await sendUnblockPickPoll({ transport, reviewQueue: queue, pacer, env, stateDb }, wid, REASKED_TEXT);
  }
  // Close the dead polls only once the new question is out, so a crash or failed send still asks again.
  if (asked) for (const id of deadPolls) queue.retire?.(id, 'asked_again');
}

/**
 * @param {import('./types').ReviewQueueRecord} item
 * @returns {string}
 */
function reaskedUnblockText(item) {
  return `${REASKED_TEXT}\n邊個：${personLabel(item)}`;
}

/**
 * @param {ReviewQueue} queue
 * @param {string} pollId
 * @param {'review'|'unblock'} kind
 * @param {{ok: boolean}} result
 * @param {{sessionEnded?: boolean, accountId?: string|null, currentAccountId?: string|null}} [options]
 */
function releaseFailedChoice(queue, pollId, kind, result, options) {
  try {
    if (result.ok) queue.settle?.(pollId);
    else queue.release(pollId, options);
  } catch (err) {
    log.error(`${kind} choice release failed`, { pollId, error: err && err.message ? err.message : String(err) });
  }
}

/**
 * @param {OperatorTransport} transport
 * @param {ReviewQueue} queue
 * @param {ActionPacer} pacer
 * @param {string} choice
 * @param {string} pollId
 * @param {{botContactNames?: any, env?: NodeJS.ProcessEnv, isCurrent?: () => boolean, operator?: any, stateDb?: any}} [options]
 * @returns {Promise<void>}
 */
async function confirmReviewChoice(transport, queue, pacer, choice, pollId, { botContactNames, env = process.env, isCurrent, operator, stateDb = null } = {}) {
  const pending = queue.get(pollId);
  if (pending && !pending.resolved && !reviewPerson(pending)) {
    const owner = selfWid(transport);
    if (!owner || (pending.accountId && pending.accountId !== owner)) return;
    queue.retire?.(pollId, 'unidentified');
    await pacer.exclusive(() => sendBotText(transport, owner, UNIDENTIFIED_WARNING));
    return;
  }
  const claimed = await consumeChoice(transport, queue, pacer, pollId, 'review', env, choice, stateDb);
  if (!claimed) return;
  const { wid, record } = claimed;
  const tracked = guided.trackGuidedAction(transport, queue, record, env, isCurrent, stateDb);
  const { client } = tracked;
  const result = await applyReviewChoice(record, choice, {
    env,
    stateDb,
    accountId: wid,
    actionId: record.guidedAction.id,
    observePerson: tracked.observePerson,
    isCurrent: tracked.current,
    exclusive: (fn) => pacer.exclusive(fn),
    pause: () => pacer.pause(),
    getChat: (id) => client.getChat(id),
    getContact: async (chat) => {
      const contact = await client.getChatContact(chat);
      return (await loadSenderContact(client, { senderId: record.chatId, contact, botContactNames })) || contact;
    },
    refreshContact: async (chat) =>
      loadSenderContact(client, {
        senderId: record.chatId,
        contact: await client.getChatContact(chat),
        botContactNames,
      }),
    botContactNames,
    archiveChat: async (chat) => {
      await client.archiveChat(chat);
    },
    blockContact: ({ chat, contact, record: row, contactName, canRenameContact, isCurrent: canWrite }) =>
      blockAndRename({
        client,
        contact,
        chat,
        digits: row.digits,
        contactName,
        canRenameContact,
        isCurrent: canWrite,
        pause: () => pacer.pause(),
        botContactNames,
        extraIds: [record.chatId],
      }),
  });
  await finishGuidedChoice(transport, queue, pacer, record, result, tracked, env, false, isCurrent, operator, stateDb);
}

/**
 * @param {OperatorTransport} transport
 * @param {ReviewQueue} queue
 * @param {ActionPacer} pacer
 * @param {string} choice
 * @param {string} pollId
 * @param {{botContactNames?: any, env?: NodeJS.ProcessEnv, isCurrent?: () => boolean, operator?: any, stateDb?: any}} [options]
 * @returns {Promise<void>}
 */
async function confirmUnblockChoice(transport, queue, pacer, choice, pollId, { botContactNames, env = process.env, isCurrent, operator, stateDb = null } = {}) {
  const pending = queue.get(pollId);
  const owner = selfWid(transport);
  if (!pending || pending.kind !== 'unblock' || !owner || (pending.accountId && pending.accountId !== owner)) return;
  // Validate before claiming, since a claim closes sibling polls for this chat.
  const change = !pending.resolved && !pending.reopened
    ? guided.currentBlockChange(queue, owner, pending.chatId, env, stateDb) : null;
  if (!pending.resolved && !pending.reopened && !matchesBlock(pending, change)) {
    queue.retire?.(pollId, 'superseded');
    await pacer.exclusive(async () => {
      await sendBotText(transport, owner, STALE_BLOCK_TEXT);
      await sendMenuPoll(transport, undefined, operator, { reviewQueue: queue, env, stateDb });
    });
    return;
  }
  const claimed = await consumeChoice(transport, queue, pacer, pollId, 'unblock', env, choice, stateDb);
  if (!claimed) return;
  const { wid, record } = claimed;
  const tracked = guided.trackGuidedAction(transport, queue, record, env, isCurrent, stateDb);
  const { client } = tracked;
  const resolveContact = async (chat) => {
    const raw = await client.getChatContact(chat);
    return (await loadSenderContact(client, { senderId: record.chatId, contact: raw, botContactNames })) || raw;
  };
  const refreshVerifiedContact = async (chat) =>
    loadSenderContact(client, {
      senderId: record.chatId,
      contact: await client.getChatContact(chat),
      botContactNames,
    });
  let stale = false;
  const result = await applyUnblockChoice(record, choice, {
    env,
    stateDb,
    accountId: wid,
    actionId: record.guidedAction.id,
    exclusive: (fn) => pacer.exclusive(fn),
    pause: () => pacer.pause(),
    getChat: (id) => client.getChat(id),
    getContact: resolveContact,
    unblockContact: ({ chat, contact, digits, blockContactName, renamed, savedContact }) =>
      unblockContact({
        client,
        contact,
        chat,
        digits,
        blockContactName,
        renamed,
        savedContact,
        unmute: change?.muted !== false,
        pause: () => pacer.pause(),
        canUnblockNow: async () => {
          const latest = await resolveContact(chat);
          const samePerson = serializedId(contact?.id) === serializedId(latest?.id) &&
            await matchesPerson(client, record, latest);
          stale = !samePerson || selfWid(transport) !== wid ||
            !matchesBlock(record, guided.currentBlockChange(queue, wid, record.chatId, env, stateDb));
          return !stale;
        },
        refreshContact: refreshVerifiedContact,
        botContactNames,
        extraIds: [record.chatId],
      }),
  });
  await finishGuidedChoice(transport, queue, pacer, record, result, tracked, env, stale, isCurrent, operator, stateDb);
}

/**
 * A legacy poll without a revision can still refer to an unlogged block.
 * Never let it authorize a newer logged block, even with the same digits.
 * @param {any} record
 * @param {Record<string, any>|null} latest
 */
function matchesBlock(record, latest) {
  // An interrupted write has no confirmed log row. Its offer expires at
  // the first change to the history that preceded the attempt.
  if (record.priorBlockId !== undefined) return record.priorBlockId === (latest?.blockId ?? null);
  if (!latest) return !record.blockId;
  if (latest.unblocked || latest.uncertain === 'unblock' || personDigits(latest) !== personDigits(record)) return false;
  if (record.blockId !== undefined) return record.blockId === latest.blockId;
  return Boolean(latest.at && record.createdAt && latest.at < record.createdAt);
}

function currentSavedName(contact, record) {
  const name = contact?.name?.trim();
  if (!name || name === record.blockContactName || name === record.contactName) return null;
  return contact.isMyContact === true ? name : null;
}

async function matchesPerson(transport, record, contact) {
  const id = serializedId(contact?.id);
  const digits = personDigits(record);
  if (!id || !digits) return false;
  const savedName = currentSavedName(contact, record);
  if (savedName && personName({ listName: savedName }) !== personName(record)) return false;
  const current = await resolveRealNumber(transport, record.chatId, contact);
  if (current.digits !== digits) return false;
  if (id !== record.chatId) {
    const target = await resolveRealNumber(transport, id, contact);
    if (target.digits !== digits) return false;
  }
  if (!isLidId(id) && contact.number && personDigits({ digits: contact.number }) !== digits) return false;
  return true;
}

/** @param {OperatorDeps} deps @param {string} wid @param {any} record */
async function askToUnblock(deps, wid, record) {
  const { transport, reviewQueue, pacer } = deps;
  return pacer.exclusive(async () => {
    const contact = await transport.getContact?.(record.chatId);
    const latest = guided.currentBlockChange(reviewQueue, wid, record.chatId, deps.env, deps.stateDb);
    if (selfWid(transport) !== wid) return false;
    if (!matchesBlock(record, latest)) {
      await sendBotText(transport, wid, STALE_BLOCK_TEXT);
      await sendMenuPoll(transport, undefined, deps.operator, { reviewQueue, env: deps.env, stateDb: deps.stateDb });
      return true;
    }
    const sent = await sendUnblockPoll(transport, reviewQueue, pacer, {
      ...record,
      listName: currentSavedName(contact, record) || record.listName,
      blockId: record.priorBlockId !== undefined ? record.blockId : latest?.blockId ?? null,
      askedAgain: Boolean(latest?.uncertain),
    });
    if (!sent && personDigits(record)) {
      await sendBotText(transport, wid, '出唔到確認問卷，冇改動。請遲啲再試，或者喺 WhatsApp 封鎖名單解除封鎖。');
    }
    return Boolean(sent);
  });
}

/**
 * Ask which recently blocked person to unblock.
 * @param {Pick<OperatorDeps, 'transport' | 'reviewQueue' | 'pacer' | 'env' | 'stateDb'>} deps
 * @param {string} wid
 * @param {string} [intro] sent right before the picker, in the same step
 * @returns {Promise<boolean>} false when the picker could not be sent
 */
async function sendUnblockPickPoll(deps, wid, intro) {
  const { transport, reviewQueue, pacer } = deps;
  const candidates = unblockPickCandidates(loadRecentBlocksForCommands(deps.env, 20, { accountId: wid, stateDb: deps.stateDb }));
  if (candidates.length === 0) {
    await pacer.exclusive(async () => {
      if (intro) await sendBotText(transport, wid, intro);
      await sendBotText(transport, wid, '最近冇封鎖紀錄。');
    });
    return true;
  }
  const sent = await pacer.exclusive(async () => {
    if (intro) await sendBotText(transport, wid, intro);
    return sendBotPoll(transport, wid, {
      name: UNBLOCK_PICK_POLL_NAME,
      options: [...candidates.map((c) => c.label), UNBLOCK_PICK_CANCEL],
      allowMultipleAnswers: false,
    });
  });
  const pollId = messageIdOf(sent);
  if (!pollId || selfWid(transport) !== wid) return false;
  reviewQueue.add({
    kind: 'unblock_pick',
    accountId: wid,
    pollId,
    candidates,
    createdAt: new Date().toISOString(),
    resolved: false,
  });
  return true;
}

/**
 * @param {string} label
 * @param {string} pollId
 * @param {OperatorDeps} deps
 * @returns {Promise<void>}
 */
async function confirmUnblockPick(label, pollId, deps) {
  const { transport, reviewQueue, pacer } = deps;
  const claimed = await consumeChoice(transport, reviewQueue, pacer, pollId, 'unblock', deps.env, undefined, deps.stateDb);
  if (!claimed) return;
  const { wid, record } = claimed;
  const picked = (record.candidates || []).find((c) => c && c.label === label);
  if (!picked) {
    reviewQueue.settle?.(pollId);
    await pacer.exclusive(() => sendBotText(transport, wid, '好，冇改動。'));
    return;
  }
  const candidate = picked.record && picked.record.blockId === undefined && !picked.record.createdAt
    ? { ...picked.record, createdAt: record.createdAt }
    : picked.record;
  const ok = await askToUnblock(deps, wid, candidate);
  const sessionEnded = Boolean(!ok && selfWid(transport) !== wid);
  releaseFailedChoice(
    reviewQueue,
    pollId,
    'unblock',
    { ok },
    sessionEnded ? { sessionEnded: true, accountId: wid, currentAccountId: selfWid(transport) } : undefined,
  );
}

/**
 * @param {OperatorDeps} deps
 * @param {string} wid
 * @returns {Promise<void>}
 */
async function reconfigureMode(deps, wid) {
  if (deps.operator.pinned()) {
    await sendBotText(deps.transport, wid, PINNED_MODE_TEXT);
    return;
  }
  await sendSetupPoll(deps.transport, deps.operator, { reconfigure: true, screening: deps.screening });
}

/**
 * Run the menu option the owner tapped.
 * @param {string} choice
 * @param {OperatorDeps} deps
 * @returns {Promise<void>}
 */
async function handleMenuChoice(choice, deps) {
  const wid = selfWid(deps.transport);
  if (!wid) return;
  if (choice === 'mode') await reconfigureMode(deps, wid);
  else if (choice === 'clear_reviews') {
    let open = 0;
    try {
      open = deps.reviewQueue?.findOpenReview?.().length || 0;
    } catch (err) {
      log.warn('could not check open reviews for clear menu', {
        error: err && err.message ? err.message : String(err),
      });
    }
    if (open === 0) {
      await deps.pacer.exclusive(async () => {
        await sendBotText(deps.transport, wid, '而家冇未處理嘅舊提示卡，冇改動。');
        await sendMenuPoll(deps.transport, undefined, deps.operator, deps);
      });
    } else {
      await deps.pacer.exclusive(() => sendMenuPoll(
        deps.transport,
        MENU_PAGES.clear_reviews,
        deps.operator,
        deps,
      ));
    }
  } else if (choice === 'clear_reviews_confirm') {
    let cleared;
    try {
      cleared = deps.reviewQueue?.clearOpenReviews?.('bulk_cleared') ?? 0;
    } catch (err) {
      log.error('clear open reviews save failed', {
        error: err && err.message ? err.message : String(err),
      });
      await deps.pacer.exclusive(() => sendBotText(
        deps.transport,
        wid,
        '我記唔低呢次清除，所以冇改動。請遲啲再試。',
      ));
      return;
    }
    await deps.pacer.exclusive(async () => {
      await sendBotText(
        deps.transport,
        wid,
        cleared > 0
          ? `已一次過清走 ${cleared} 張舊提示卡。冇封鎖，亦冇收埋任何對話。`
          : '而家冇未處理嘅舊提示卡，冇改動。',
      );
      await sendMenuPoll(deps.transport, undefined, deps.operator, deps);
    });
  } else if (choice === 'status') await handleOperatorCommand({ kind: 'status' }, deps, wid);
  else if (choice === 'pause' || choice === 'resume') {
    await handleOperatorCommand({ kind: choice }, deps, wid);
  } else if (choice === 'blocks') await handleOperatorCommand({ kind: 'list_blocks' }, deps, wid);
  else if (choice === 'help') await sendHelpText(deps, wid, OPERATOR_GUIDE_TEXT);
  else if (choice === 'unblock') await sendUnblockPickPoll(deps, wid);
  else if (Object.hasOwn(MENU_PAGES, choice)) {
    await deps.pacer.exclusive(() => sendMenuPoll(
      deps.transport,
      MENU_PAGES[choice],
      deps.operator,
      { reviewQueue: deps.reviewQueue, env: deps.env, stateDb: deps.stateDb },
    ));
  }
}

/**
 * @param {OperatorDeps} deps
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
 * @param {OperatorCommand} cmd
 * @param {OperatorDeps} deps
 * @param {string} wid
 * @returns {Promise<void>}
 */
async function handleOperatorCommand(cmd, deps, wid) {
  const { transport, reviewQueue, pacer, botContactNames } = deps;

  if (cmd.kind === 'status') {
    await pacer.exclusive(async () => {
      if (selfWid(transport) !== wid || deps.isCurrent?.() === false) return;
      await sendBotText(transport, wid, deps.screening?.report() ?? UNVERIFIED);
    });
    return;
  }
  if (cmd.kind === 'help') {
    await sendHelpText(deps, wid, OPERATOR_HELP_TEXT);
    return;
  }
  if (cmd.kind === 'list_blocks') {
    const rows = loadRecentBlocksForCommands(deps.env, 20, { accountId: wid, stateDb: deps.stateDb });
    const text = formatRecentBlocksList(rows, { limit: 5 });
    await pacer.exclusive(() => sendBotText(transport, wid, text));
    return;
  }
  if (cmd.kind === 'pause' || cmd.kind === 'resume') {
    const wantPaused = cmd.kind === 'pause';
    let ok = false;
    try {
      if (wantPaused) deps.operator.pause?.();
      else deps.operator.resume?.();
      ok = (deps.operator.paused?.() === true) === wantPaused;
    } catch (err) {
      log.warn('could not save pause state', {
        error: err && err.message ? err.message : String(err),
      });
    }
    const reply = !ok
      ? '記唔低，所以冇改動。請遲啲再試。'
      : wantPaused
        ? '已暫停自動處理。我唔會再封鎖、收埋對話或者改聯絡人名。想開返，打「恢復」或者揀「恢復自動處理」。'
        : '已恢復自動處理。';
    await pacer.exclusive(async () => {
      await sendBotText(transport, wid, reply);
      if (ok) await sendMenuPoll(transport, undefined, deps.operator, deps);
    });
    return;
  }

  const openUnblock =
    reviewQueue && typeof reviewQueue.findOpenUnblock === 'function'
      ? reviewQueue.findOpenUnblock()
      : [];

  if (cmd.kind === 'keep_blocked') {
    if (openUnblock.length === 0) {
      await pacer.exclusive(() => sendBotText(transport, wid, '而家冇待決定嘅解除封鎖問題。'));
      return;
    }
    if (openUnblock.length > 1) {
      await pacer.exclusive(() =>
        sendBotText(transport, wid, formatAmbiguousKeepBlocked(openUnblock.map((row) => ({ ...row, displayName: row.listName || row.contactName })))),
      );
      return;
    }
    await confirmUnblockChoice(transport, reviewQueue, pacer, 'keep', openUnblock[0].pollId, {
      env: deps.env,
      botContactNames,
      operator: deps.operator,
      stateDb: deps.stateDb,
    });
    return;
  }

  if (cmd.kind === 'unblock') {
    // A short number may be a row on an old list. Show the picker, never
    // guess who was meant from a one- or two-digit phone suffix.
    if (cmd.digits && cmd.digits.length < 3) {
      await sendUnblockPickPoll(deps, wid);
      return;
    }
    if (!cmd.digits && !openUnblock.length && loadRecentBlocksForCommands(deps.env, 2, { accountId: wid, stateDb: deps.stateDb }).length > 1) {
      await sendUnblockPickPoll(deps, wid);
      return;
    }
    const target = resolveUnblockCommand(cmd.digits, { env: deps.env, openUnblockPolls: openUnblock, accountId: wid, stateDb: deps.stateDb });
    if (target.kind === 'not_found') {
      await pacer.exclusive(() => sendBotText(transport, wid, '搵唔到符合嘅封鎖紀錄。'));
      return;
    }
    if (target.kind === 'ambiguous') {
      await pacer.exclusive(() => sendBotText(transport, wid, formatAmbiguousUnblock(target.candidates)));
      return;
    }
    const record = target.kind === 'poll' ? reviewQueue.get(target.pollId) : target.record;
    if (record) await askToUnblock(deps, wid, record);
  }
}

/**
 * @param {OperatorTransport|null|undefined} transport
 * @param {string|null|undefined} chatId
 * @returns {Promise<boolean>}
 */
async function isSelfChatId(transport, chatId) {
  if (!transport || !chatId) return false;
  return transport.isSelfChatId(chatId);
}

// Text the owner typed (chat or a media caption); cards, polls, lists, and
// forwarded messages carry text from elsewhere and must never run operator commands.
/** @type {Set<string>} */
const OPERATOR_TEXT_TYPES = new Set(['chat', 'image', 'video', 'document']);

/**
 * @param {SelfChatMessage} msg
 * @param {OperatorDeps} deps
 * @returns {Promise<void>}
 */
async function handleSelfMessage(msg, deps) {
  if (!msg || msg.fromMe === false || msg.isForwarded === true || !OPERATOR_TEXT_TYPES.has(msg.type)) return;
  const body = normalizeOperatorText(msg.body);
  if (!shouldProcessSelfMessageBody(body, Boolean(msg.hasQuotedMsg))) return;
  const wid = selfWid(deps.transport);
  if (!wid) return;
  let isSelf;
  let chatId;
  try {
    const chat = await msg.getChat();
    chatId = serializedId(chat && chat.id);
    isSelf = await isSelfChatId(deps.transport, chatId);
  } catch (err) {
    log.warn('self chat check failed', { error: err.message });
    return;
  }
  if (!isSelf) return;

  /** @type {string|null} */
  let quotedId = null;
  if (msg.hasQuotedMsg && typeof msg.getQuotedMessageId === 'function') {
    try {
      quotedId = await msg.getQuotedMessageId();
    } catch (err) {
      log.warn('quoted message unavailable', { error: err.message });
    }
  }
  if (msg.hasQuotedMsg && !quotedId) return;
  if (wid !== selfWid(deps.transport) || deps.isCurrent?.() === false) return;
  const route = routeSelfText({
    body,
    quotedId,
    operator: deps.operator,
    queue: deps.reviewQueue,
  });
  if (route.kind === 'reconfigure') {
    await reconfigureMode(deps, wid);
    return;
  }
  if (route.kind === 'menu') {
    await handleMenuChoice('menu', deps);
    return;
  }
  if (route.kind === 'setup') {
    await confirmOperatorMode(
      deps.transport,
      deps.operator,
      route.mode,
      deps.screening,
      { reviewQueue: deps.reviewQueue, env: deps.env, stateDb: deps.stateDb },
    );
    return;
  }
  if (route.kind === 'setup_hint') {
    await sendBotText(deps.transport, wid, SETUP_INVALID_ANSWER);
    return;
  }
  if (route.kind === 'already') {
    await answerDuplicate(deps.transport, deps.reviewQueue, deps.pacer, route.pollId, deps.env);
    return;
  }
  if (route.kind === 'voided') {
    await sendBotText(deps.transport, wid, voidedPollText(route.voidReason));
    return;
  }
  if (route.kind === 'review' || route.kind === 'unblock') {
    const confirm = route.kind === 'review' ? confirmReviewChoice : confirmUnblockChoice;
    await confirm(deps.transport, deps.reviewQueue, deps.pacer, route.choice, route.pollId, deps);
    return;
  }

  // An unmatched reply belongs to its quote, never to the latest block.
  if (msg.hasQuotedMsg) return;
  const operatorCmd = parseOperatorCommand(body);
  if (operatorCmd.kind !== 'ignore') {
    await handleOperatorCommand(operatorCmd, deps, wid);
  }
}

/**
 * @param {any} vote
 * @param {OperatorDeps} deps
 * @returns {Promise<void>}
 */
async function handleVoteUpdate(vote, deps) {
  if (!vote || !deps.operator || !deps.reviewQueue) return;
  const owner = selfWid(deps.transport);
  if (!owner) return;
  const parent = vote.parentMessage || vote.parentMsg || null;
  if (vote.isForwarded === true || (parent && parent.isForwarded === true)) return;
  const chatId = voteChatId(vote);
  const voterId = serializedId(vote.voter);
  for (const candidateId of [chatId, voterId]) {
    if (!candidateId) continue;
    let isSelf;
    try {
      isSelf = await isSelfChatId(deps.transport, candidateId);
    } catch (err) {
      log.warn('vote self chat check failed', {
        error: err && err.message ? err.message : String(err),
      });
      return;
    }
    if (!isSelf) return;
  }
  if (owner !== selfWid(deps.transport) || deps.isCurrent?.() === false) return;
  const route = routeVote(vote, {
    operator: deps.operator,
    queue: deps.reviewQueue,
  });
  if (route.kind === 'setup') {
    await confirmOperatorMode(
      deps.transport,
      deps.operator,
      route.mode,
      deps.screening,
      { reviewQueue: deps.reviewQueue, env: deps.env, stateDb: deps.stateDb },
    );
  } else if (route.kind === 'menu' && route.choice) {
    await handleMenuChoice(route.choice, deps);
  } else if (route.kind === 'unblock_pick') {
    await confirmUnblockPick(route.label, route.pollId, deps);
  } else if (route.kind === 'already') {
    await answerDuplicate(deps.transport, deps.reviewQueue, deps.pacer, route.pollId, deps.env);
  } else if (route.kind === 'voided') {
    const wid = selfWid(deps.transport);
    if (wid) await sendBotText(deps.transport, wid, voidedPollText(route.voidReason));
  } else if (route.kind === 'expired') {
    const wid = selfWid(deps.transport);
    if (wid) await sendBotText(deps.transport, wid, EXPIRED_REVIEW_POLL_TEXT);
  } else if (route.kind === 'expired_menu') {
    const wid = selfWid(deps.transport);
    if (wid) await sendBotText(deps.transport, wid, EXPIRED_MENU_POLL_TEXT);
  } else if (route.kind === 'review') {
    await confirmReviewChoice(
      deps.transport,
      deps.reviewQueue,
      deps.pacer,
      route.choice,
      route.pollId,
      deps,
    );
  } else if (route.kind === 'unblock') {
    await confirmUnblockChoice(
      deps.transport,
      deps.reviewQueue,
      deps.pacer,
      route.choice,
      route.pollId,
      deps,
    );
  }
}

module.exports = {
  VOIDED_POLL_TEXT,
  REVOKED_POLL_TEXT,
  CLEARED_POLL_TEXT,
  voidedPollText,
  EXPIRED_REVIEW_POLL_TEXT,
  EXPIRED_MENU_POLL_TEXT,
  selfWid,
  sendUnblockPoll,
  sendActionNotice,
  recoverGuidedActions,
  sendMenuPoll,
  confirmUnblockPick,
  sendSetupPoll,
  sendSetupReminderIfDue,
  resendReviewPolls,
  sendReviewRemindersIfDue,
  confirmOperatorMode,
  confirmReviewChoice,
  confirmUnblockChoice,
  handleSelfMessage,
  handleVoteUpdate,
  isSelfChatId,
};
