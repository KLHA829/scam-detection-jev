'use strict';

const log = require('./log');
const { UNVERIFIED } = require('./screening-status');
const { collectReply } = require('./image-candidates');
const { blockAndRename, unblockContact } = require('./wa-actions');
const { loadSenderContact } = require('./sender-contact');
const { applyReviewChoice, applyUnblockChoice } = require('./apply-review-choice');
const { composeActionNotice } = require('./action-notice');
const {
  SETUP_INTRO,
  SETUP_RECONFIGURE_INTRO,
  SETUP_CONFIRMATIONS,
  SETUP_POLL_NAME,
  SETUP_OPTIONS,
  SETUP_INVALID_ANSWER,
  SETUP_REMINDER,
  reviewReminder,
  REVIEW_POLL_NAME,
  REVIEW_OPTIONS,
  UNBLOCK_OPTIONS,
  MENU_POLL_NAME,
  MENU_OPTIONS,
  UNBLOCK_PICK_POLL_NAME,
  UNBLOCK_PICK_CANCEL,
  optionLabels,
} = require('./review-prompt');
const {
  isShortOwnerText,
  normalizeOperatorText,
  serializedId,
  messageIdOf,
  voteChatId,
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
 * @property {() => boolean} [awaitingChoice]
 * @property {(pollId: string) => boolean} [isSetupPoll]
 * @property {() => string|null} [pendingSetupPollId]
 * @property {(now?: number) => boolean} [setupReminderDue]
 * @property {(now?: number) => any} [noteSetupReminder]
 */

/**
 * @typedef {Object} ReviewQueue
 * @property {(row: import('./types').ReviewQueueRecord) => any} add
 * @property {(pollId: string) => import('./types').ReviewQueueRecord|null|undefined} get
 * @property {(pollId: string) => import('./types').ReviewQueueRecord|null|undefined} consume
 * @property {(pollId: string) => any} release
 * @property {(pollId: string) => boolean} isPendingVoid
 * @property {(pollId: string) => boolean} [isVoided]
 * @property {(pollId: string) => void} [settle]
 * @property {(pollId: string, reason: string) => any} [retire]
 * @property {() => import('./types').ReviewQueueRecord[]} [findOpenUnblock]
 * @property {() => import('./types').ReviewQueueRecord[]} [findOpenReview]
 * @property {(pollId: string, now?: number, replacementPollId?: string|null) => any} [noteReviewRepoll]
 * @property {(pollId: string, now?: number) => any} [noteReviewReminder]
 */

/**
 * @typedef {Object} ActionNoticeOptions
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
 * @property {boolean} [canCollectImage]
 * @property {boolean} [hasQuotedMsg]
 * @property {() => Promise<any>} getChat
 * @property {() => Promise<string|null>} [getQuotedMessageId]
 */

/** @type {string} */
const PINNED_MODE_TEXT = '處理方式已經由幫你裝嘅人固定咗，喺呢度改唔到。想改，請搵佢。';

/** @type {string} */
const VOIDED_POLL_TEXT = '呢張問卷已經作廢：對方改咗訊息，所以我唔會封鎖，亦唔會收埋對話。';
const KEEP_AFTER_RESTART_TEXT = '冇再改動。如果上次已經解除咗封鎖，對方而家冇被封鎖；想再封鎖，請喺 WhatsApp 直接封鎖佢。';
const REASKED_TEXT = '我上次處理呢個選擇嗰陣重新啟動咗，唔肯定做完未，所以今次冇再做。請喺新嘅問卷再揀一次。';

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
  const name = row.listName || row.contactName || row.blockContactName || row.decision?.contactName || '未知';
  const digits = row.digits || row.formattedNumber || null;
  try {
    const sent = await transport.sendPoll(wid, {
      name: `要唔要解除封鎖 ${name}（${digits || '未知'}）？`,
      options: optionLabels(UNBLOCK_OPTIONS),
      allowMultipleAnswers: false,
    });
    const pollId = messageIdOf(sent);
    if (!pollId) return null;
    queue.add({
      kind: 'unblock',
      pollId,
      safeFirstUnblock: true,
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
      chatId: row.chatId,
      error: err && err.message ? err.message : String(err),
    });
    return null;
  }
}

/**
 * The tap-only way into what the typed commands do. Best effort: a failed menu never fails its caller.
 * @param {OperatorTransport} transport
 * @returns {Promise<void>}
 */
async function sendMenuPoll(transport) {
  const wid = selfWid(transport);
  if (!wid) return;
  try {
    await transport.sendPoll(wid, {
      name: MENU_POLL_NAME,
      options: optionLabels(MENU_OPTIONS),
      allowMultipleAnswers: false,
    });
  } catch (err) {
    log.error('menu poll failed', { error: err && err.message ? err.message : String(err) });
  }
}

/**
 * @param {OperatorTransport} transport
 * @param {any} result
 * @param {ActionNoticeOptions} options
 * @returns {Promise<void>}
 */
async function sendActionNotice(transport, result, { maskClient, maskCache, llmReview, listName, pacer, reviewQueue }) {
  const action = result && result.decision && result.decision.action;
  if (!result || result.ignored || result.deferred) return;
  if (action !== 'archive' && action !== 'block') return;
  const wid = selfWid(transport);
  if (!wid) {
    log.warn('self chat unavailable; action notice not sent', { chatId: result.chatId });
    return;
  }
  const blocked = action === 'block' ? Boolean(result.blocked) : false;
  try {
    const notice = await composeActionNotice({
      messages: result.reviewMessages,
      maskClient,
      maskCache,
      llmOptions: llmReview,
      env: process.env,
      action,
      blocked,
      archived: Boolean(result.archived),
      listName,
      digits: result.formattedNumber,
      decision: result.decision,
      heuristic: result.heuristic,
      offerUnblock: blocked,
    });
    await pacer.exclusive(async () => {
      try {
        await transport.sendText(wid, notice.text);
      } catch (err) {
        log.error('action notice failed', {
          chatId: result.chatId,
          error: err && err.message ? err.message : String(err),
        });
      }
      if (result.blocked) {
        await sendUnblockPoll(transport, reviewQueue, pacer, {
          ...result,
          listName,
          digits: result.formattedNumber,
          contactName: result.decision && result.decision.contactName,
          renamed: result.renamed,
          savedContact: result.savedContact,
        });
      }
    });
  } catch (err) {
    log.error('action notice failed', {
      chatId: result.chatId,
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
  await transport.sendText(wid, `${status}\n\n${intro}`);
  const sent = await transport.sendPoll(wid, {
    name: SETUP_POLL_NAME,
    options: optionLabels(SETUP_OPTIONS),
    allowMultipleAnswers: false,
  });
  const id = messageIdOf(sent);
  if (!id) return null;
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
  await transport.sendText(wid, SETUP_REMINDER);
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
 * @returns {Promise<string|null>}
 */
async function sendReviewPollMessage(transport, wid, item) {
  const who = [item.listName, item.digits].filter(Boolean).join(' · ');
  await transport.sendText(wid, reviewReminder(who));
  if (!item.messageId) return null;
  return messageIdOf(await transport.sendPoll(wid, {
    name: REVIEW_POLL_NAME,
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
        const pollId = await sendReviewPollMessage(transport, wid, current);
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
        // Counted before sending, so a failed save or send cannot repeat the reminder every check.
        if (!queue.noteReviewReminder?.(item.pollId, now)) return;
        const pollId = await sendReviewPollMessage(transport, wid, item);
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
 * @returns {Promise<void>}
 */
async function confirmOperatorMode(transport, operator, mode, screening) {
  const wid = selfWid(transport);
  if (!wid) return;
  if (operator.pinned()) {
    await transport.sendText(wid, PINNED_MODE_TEXT);
    return;
  }
  let confirmation;
  let nextStep;
  try {
    const saved = operator.choose(mode);
    if (saved?.transientError || saved?.needsSetup || saved?.mode !== mode) {
      throw new Error('operator mode not confirmed');
    }
    confirmation = SETUP_CONFIRMATIONS[mode === 'guided' ? 'guided' : 'auto'];
  } catch {
    log.warn('could not confirm saved operator mode');
    confirmation = '確認唔到有冇記低你嘅選擇。';
    nextStep = '請撳「改處理方式」再揀一次。';
  }
  await transport.sendText(wid, `${confirmation}\n${screening?.describe({ nextStep }) ?? UNVERIFIED}`);
  await sendMenuPoll(transport);
}

/**
 * Claim an open review/unblock poll for one vote, replying in self-chat when it cannot be claimed.
 * @param {OperatorTransport} transport
 * @param {ReviewQueue} queue
 * @param {ActionPacer} pacer
 * @param {string} pollId
 * @param {'review'|'unblock'} kind
 * @returns {Promise<{wid: string, record: any}|null>}
 */
async function consumeChoice(transport, queue, pacer, pollId, kind) {
  const wid = selfWid(transport);
  const existing = queue.get(pollId);
  if (!existing || !wid) return null;
  if (existing.resolved) {
    await transport.sendText(wid, '已經處理咗。');
    return null;
  }
  if (existing.reopened) {
    await askAgainAfterRestart(transport, queue, pacer, wid, pollId, existing);
    return null;
  }
  let record;
  try {
    record = queue.consume(pollId);
  } catch (err) {
    log.error(`${kind} choice save failed`, { error: err.message });
    await pacer.exclusive(() => transport.sendText(wid, '我記唔低你嘅選擇，所以冇做任何嘢。請遲啲再撳一次。'));
    return null;
  }
  if (!record) {
    const voided = kind === 'review' && queue.isPendingVoid(pollId);
    await transport.sendText(wid, voided ? VOIDED_POLL_TEXT : '已經處理咗。');
    return null;
  }
  return { wid, record };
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
 */
async function askAgainAfterRestart(transport, queue, pacer, wid, pollId, item) {
  if (!item.kind) {
    await pacer.exclusive(() => transport.sendText(wid, REASKED_TEXT));
    await resendReviewPolls(transport, queue, pacer);
    return;
  }
  const deadPolls = item.kind === 'unblock' && typeof queue.findOpenUnblock === 'function'
    ? queue.findOpenUnblock().filter((poll) => poll.reopened && poll.chatId === item.chatId).map((poll) => poll.pollId)
    : [pollId];
  // Each explanation and its new poll go out as one step, so concurrent re-asks never interleave
  // one contact's explanation above another contact's poll.
  let asked;
  if (item.kind === 'unblock') {
    const row = { ...item, chatId: String(item.chatId || ''), askedAgain: true };
    asked = Boolean(await pacer.exclusive(async () => {
      await transport.sendText(wid, reaskedUnblockText(item));
      return sendUnblockPoll(transport, queue, pacer, row);
    }));
  } else {
    asked = await sendUnblockPickPoll({ transport, reviewQueue: queue, pacer }, wid, REASKED_TEXT);
  }
  // Close the dead polls only once the new question is out, so a crash or failed send still asks again.
  if (asked) for (const id of deadPolls) queue.retire?.(id, 'asked_again');
}

/**
 * @param {import('./types').ReviewQueueRecord} item
 * @returns {string}
 */
function reaskedUnblockText(item) {
  const name = item.listName || item.contactName || item.blockContactName || '未知';
  return `${REASKED_TEXT}\n邊個：${name}\n電話：${item.digits || '未知'}`;
}

/**
 * @param {ReviewQueue} queue
 * @param {string} pollId
 * @param {'review'|'unblock'} kind
 * @param {{ok: boolean}} result
 */
function releaseFailedChoice(queue, pollId, kind, result) {
  try {
    if (result.ok) queue.settle?.(pollId);
    else queue.release(pollId);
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
 * @param {{botContactNames?: any}} [options]
 * @returns {Promise<void>}
 */
async function confirmReviewChoice(transport, queue, pacer, choice, pollId, { botContactNames } = {}) {
  const claimed = await consumeChoice(transport, queue, pacer, pollId, 'review');
  if (!claimed) return;
  const { wid, record } = claimed;
  const result = await applyReviewChoice(record, choice, {
    accountId: wid,
    isCurrent: () => !queue.isVoided?.(pollId),
    exclusive: (fn) => pacer.exclusive(fn),
    pause: () => pacer.pause(),
    getChat: (id) => transport.getChat(id),
    getContact: async (chat) => {
      const contact = await transport.getChatContact(chat);
      return (await loadSenderContact(transport, { senderId: record.chatId, contact, botContactNames })) || contact;
    },
    refreshContact: async (chat) =>
      loadSenderContact(transport, {
        senderId: record.chatId,
        contact: await transport.getChatContact(chat),
        botContactNames,
      }),
    botContactNames,
    archiveChat: async (chat) => {
      await transport.archiveChat(chat);
    },
    blockContact: ({ chat, contact, record: row, contactName, canRenameContact, isCurrent }) =>
      blockAndRename({
        client: transport,
        contact,
        chat,
        digits: row.digits,
        contactName,
        canRenameContact,
        isCurrent,
        pause: () => pacer.pause(),
        botContactNames,
        extraIds: [record.chatId],
      }),
  });
  releaseFailedChoice(queue, pollId, 'review', result);
  await pacer.exclusive(async () => {
    await transport.sendText(wid, result.voided ? VOIDED_POLL_TEXT : result.text);
    if (result.blocked) {
      await sendUnblockPoll(transport, queue, pacer, {
        chatId: record.chatId,
        digits: record.digits,
        contactName: record.contactName,
        blockContactName: record.contactName,
        renamed: result.renamed,
        savedContact: result.savedContact,
        listName: record.listName,
      });
    }
  });
}

/**
 * @param {OperatorTransport} transport
 * @param {ReviewQueue} queue
 * @param {ActionPacer} pacer
 * @param {string} choice
 * @param {string} pollId
 * @param {{botContactNames?: any}} [options]
 * @returns {Promise<void>}
 */
async function confirmUnblockChoice(transport, queue, pacer, choice, pollId, { botContactNames } = {}) {
  const claimed = await consumeChoice(transport, queue, pacer, pollId, 'unblock');
  if (!claimed) return;
  const { wid, record } = claimed;
  const resolveContact = async (chat) => {
    const raw = await transport.getChatContact(chat);
    return (await loadSenderContact(transport, { senderId: record.chatId, contact: raw, botContactNames })) || raw;
  };
  const refreshVerifiedContact = async (chat) =>
    loadSenderContact(transport, {
      senderId: record.chatId,
      contact: await transport.getChatContact(chat),
      botContactNames,
    });
  const result = await applyUnblockChoice(record, choice, {
    accountId: wid,
    exclusive: (fn) => pacer.exclusive(fn),
    pause: () => pacer.pause(),
    getChat: (id) => transport.getChat(id),
    getContact: resolveContact,
    unblockContact: ({ chat, contact, digits, blockContactName, renamed, savedContact }) =>
      unblockContact({
        client: transport,
        contact,
        chat,
        digits,
        blockContactName,
        renamed,
        savedContact,
        pause: () => pacer.pause(),
        refreshContact: refreshVerifiedContact,
        botContactNames,
        extraIds: [record.chatId],
      }),
  });
  releaseFailedChoice(queue, pollId, 'unblock', result);
  // Asked again after a restart: the earlier unblock may already have run, so "keep" changes nothing.
  const text = result.action === 'keep' && record.askedAgain ? KEEP_AFTER_RESTART_TEXT : result.text;
  await pacer.exclusive(async () => {
    await transport.sendText(wid, text);
    if (result.ok) await sendMenuPoll(transport);
  });
}

/**
 * Unblock a chat named by a block-log record, closing any open unblock poll for it.
 * @param {Record<string, any>} record
 * @param {OperatorDeps} deps
 * @param {string} wid
 * @returns {Promise<{ok: boolean, text: string}>}
 */
async function unblockLoggedRecord(record, deps, wid) {
  const { transport, reviewQueue, pacer, botContactNames } = deps;
  const result = await applyUnblockChoice(record, 'unblock', {
    accountId: wid,
    exclusive: (fn) => pacer.exclusive(fn),
    pause: () => pacer.pause(),
    getChat: (id) => transport.getChat(id),
    getContact: async (chat, row) => {
      const raw = await transport.getChatContact(chat);
      return (await loadSenderContact(transport, { senderId: row && row.chatId, contact: raw, botContactNames })) || raw;
    },
    unblockContact: ({ chat, contact, record: row, digits, blockContactName, renamed, savedContact }) =>
      unblockContact({
        client: transport,
        contact,
        chat,
        digits,
        blockContactName,
        renamed,
        savedContact,
        pause: () => pacer.pause(),
        refreshContact: async (c) =>
          loadSenderContact(transport, {
            senderId: row && row.chatId,
            contact: await transport.getChatContact(c),
            botContactNames,
          }),
        botContactNames,
        extraIds: row && row.chatId ? [row.chatId] : [],
      }),
  });
  await pacer.exclusive(() => transport.sendText(wid, result.text));
  if (result.ok && reviewQueue && typeof reviewQueue.findOpenUnblock === 'function') {
    for (const poll of reviewQueue.findOpenUnblock()) {
      // Nothing is left to run for these, so they are settled at once and stay closed after a restart.
      if (poll.chatId !== record.chatId) continue;
      if (poll.reopened) reviewQueue.retire?.(poll.pollId, 'unblocked');
      else if (reviewQueue.consume(poll.pollId)) reviewQueue.settle?.(poll.pollId);
    }
  }
  return result;
}

/**
 * Ask which recently blocked person to unblock.
 * @param {Pick<OperatorDeps, 'transport' | 'reviewQueue' | 'pacer'>} deps
 * @param {string} wid
 * @param {string} [intro] sent right before the picker, in the same step
 * @returns {Promise<boolean>} false when the picker could not be sent
 */
async function sendUnblockPickPoll(deps, wid, intro) {
  const { transport, reviewQueue, pacer } = deps;
  const candidates = unblockPickCandidates(loadRecentBlocksForCommands(process.env, 20, { accountId: wid }));
  if (candidates.length === 0) {
    await pacer.exclusive(async () => {
      if (intro) await transport.sendText(wid, intro);
      await transport.sendText(wid, '最近冇封鎖紀錄。');
    });
    return true;
  }
  const sent = await pacer.exclusive(async () => {
    if (intro) await transport.sendText(wid, intro);
    return transport.sendPoll(wid, {
      name: UNBLOCK_PICK_POLL_NAME,
      options: [...candidates.map((c) => c.label), UNBLOCK_PICK_CANCEL],
      allowMultipleAnswers: false,
    });
  });
  const pollId = messageIdOf(sent);
  if (!pollId) return false;
  reviewQueue.add({
    kind: 'unblock_pick',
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
  const claimed = await consumeChoice(transport, reviewQueue, pacer, pollId, 'unblock');
  if (!claimed) return;
  const { wid, record } = claimed;
  const picked = (record.candidates || []).find((c) => c && c.label === label);
  if (!picked) {
    reviewQueue.settle?.(pollId);
    await pacer.exclusive(() => transport.sendText(wid, '好，冇改動。'));
    return;
  }
  // The picker may be old: only undo the block it listed, never a newer one on the same chat.
  const current = unblockPickCandidates(loadRecentBlocksForCommands(process.env, Infinity, { accountId: wid }), { limit: Infinity })
    .find((c) => c.record.chatId === picked.record.chatId);
  if (!current || current.at !== picked.at) {
    reviewQueue.settle?.(pollId);
    await pacer.exclusive(async () => {
      await transport.sendText(wid, '呢張問卷已經過時，冇改動。想解除封鎖，請喺選單再揀一次。');
      await sendMenuPoll(transport);
    });
    return;
  }
  const result = await unblockLoggedRecord(picked.record, deps, wid);
  releaseFailedChoice(reviewQueue, pollId, 'unblock', result);
}

/**
 * @param {OperatorDeps} deps
 * @param {string} wid
 * @returns {Promise<void>}
 */
async function reconfigureMode(deps, wid) {
  if (deps.operator.pinned()) {
    await deps.transport.sendText(wid, PINNED_MODE_TEXT);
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
  else if (choice === 'status') await handleOperatorCommand({ kind: 'status' }, deps, wid);
  else if (choice === 'blocks') await handleOperatorCommand({ kind: 'list_blocks' }, deps, wid);
  else if (choice === 'help') await deps.pacer.exclusive(() => deps.transport.sendText(wid, OPERATOR_GUIDE_TEXT));
  else if (choice === 'unblock') await sendUnblockPickPoll(deps, wid);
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
      await transport.sendText(wid, deps.screening?.report() ?? UNVERIFIED);
    });
    return;
  }
  if (cmd.kind === 'help') {
    await pacer.exclusive(() => transport.sendText(wid, OPERATOR_HELP_TEXT));
    return;
  }
  if (cmd.kind === 'list_blocks') {
    const rows = loadRecentBlocksForCommands(process.env, 20, { accountId: wid });
    const text = formatRecentBlocksList(rows, { limit: 5 });
    await pacer.exclusive(() => transport.sendText(wid, text));
    return;
  }

  const openUnblock =
    reviewQueue && typeof reviewQueue.findOpenUnblock === 'function'
      ? reviewQueue.findOpenUnblock()
      : [];

  if (cmd.kind === 'keep_blocked') {
    if (openUnblock.length === 0) {
      await pacer.exclusive(() => transport.sendText(wid, '而家冇待決定嘅解除封鎖問題。'));
      return;
    }
    if (openUnblock.length > 1) {
      await pacer.exclusive(() =>
        transport.sendText(wid, formatAmbiguousKeepBlocked(openUnblock.map((row) => ({ ...row, displayName: row.listName || row.contactName })))),
      );
      return;
    }
    await confirmUnblockChoice(transport, reviewQueue, pacer, 'keep', openUnblock[0].pollId, {
      botContactNames,
    });
    return;
  }

  if (cmd.kind === 'unblock') {
    const target = resolveUnblockCommand(cmd.digits, { openUnblockPolls: openUnblock, accountId: wid });
    if (target.kind === 'not_found') {
      await pacer.exclusive(() => transport.sendText(wid, '搵唔到符合嘅封鎖紀錄。'));
      return;
    }
    if (target.kind === 'ambiguous') {
      await pacer.exclusive(() => transport.sendText(wid, formatAmbiguousUnblock(target.candidates)));
      return;
    }
    if (target.kind === 'poll') {
      await confirmUnblockChoice(transport, reviewQueue, pacer, 'unblock', target.pollId, {
        botContactNames,
      });
      return;
    }
    await unblockLoggedRecord(target.record, deps, wid);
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
  const awaitingFirstChoice =
    typeof deps.operator.pendingSetupPollId === 'function' &&
    Boolean(deps.operator.pendingSetupPollId());
  if (
    !awaitingFirstChoice &&
    !isShortOwnerText(body) &&
    !shouldProcessSelfMessageBody(body, Boolean(msg.hasQuotedMsg))
  ) {
    return;
  }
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
  if (chatId && await collectReply(msg, deps, wid, chatId, quotedId, body)) return;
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
    await deps.pacer.exclusive(() => sendMenuPoll(deps.transport));
    return;
  }
  if (route.kind === 'setup') {
    await confirmOperatorMode(deps.transport, deps.operator, route.mode, deps.screening);
    return;
  }
  if (route.kind === 'setup_hint') {
    await deps.transport.sendText(wid, SETUP_INVALID_ANSWER);
    return;
  }
  if (route.kind === 'already') {
    await deps.transport.sendText(wid, '已經處理咗。');
    return;
  }
  if (route.kind === 'voided') {
    await deps.transport.sendText(wid, VOIDED_POLL_TEXT);
    return;
  }
  if (route.kind === 'review' || route.kind === 'unblock') {
    const confirm = route.kind === 'review' ? confirmReviewChoice : confirmUnblockChoice;
    await confirm(deps.transport, deps.reviewQueue, deps.pacer, route.choice, route.pollId, {
      botContactNames: deps.botContactNames,
    });
    return;
  }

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
  const route = routeVote(vote, {
    operator: deps.operator,
    queue: deps.reviewQueue,
  });
  if (route.kind === 'setup') {
    await confirmOperatorMode(deps.transport, deps.operator, route.mode, deps.screening);
  } else if (route.kind === 'menu' && route.choice) {
    await handleMenuChoice(route.choice, deps);
  } else if (route.kind === 'unblock_pick') {
    await confirmUnblockPick(route.label, route.pollId, deps);
  } else if (route.kind === 'already') {
    const wid = selfWid(deps.transport);
    if (wid) await deps.transport.sendText(wid, '已經處理咗。');
  } else if (route.kind === 'voided') {
    const wid = selfWid(deps.transport);
    if (wid) await deps.transport.sendText(wid, VOIDED_POLL_TEXT);
  } else if (route.kind === 'review') {
    await confirmReviewChoice(
      deps.transport,
      deps.reviewQueue,
      deps.pacer,
      route.choice,
      route.pollId,
      { botContactNames: deps.botContactNames },
    );
  } else if (route.kind === 'unblock') {
    await confirmUnblockChoice(
      deps.transport,
      deps.reviewQueue,
      deps.pacer,
      route.choice,
      route.pollId,
      { botContactNames: deps.botContactNames },
    );
  }
}

module.exports = {
  VOIDED_POLL_TEXT,
  selfWid,
  sendUnblockPoll,
  sendActionNotice,
  sendMenuPoll,
  handleMenuChoice,
  confirmUnblockPick,
  sendSetupPoll,
  sendSetupReminderIfDue,
  resendReviewPolls,
  sendReviewRemindersIfDue,
  confirmOperatorMode,
  confirmReviewChoice,
  confirmUnblockChoice,
  handleOperatorCommand,
  handleSelfMessage,
  handleVoteUpdate,
  isSelfChatId,
  OPERATOR_TEXT_TYPES,
};
