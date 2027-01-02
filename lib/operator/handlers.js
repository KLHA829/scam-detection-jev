'use strict';

const log = require('../core/log');
const { UNVERIFIED } = require('./screening-status');
const { sendBotText } = require('../core/bot-message');
const { SETUP_INVALID_ANSWER, MENU_PAGES } = require('../core/review-prompt');
const {
  normalizeOperatorText,
  serializedId,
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
  formatRecentBlocksList,
  formatAmbiguousUnblock,
  formatAmbiguousKeepBlocked,
  loadRecentBlocksForCommands,
} = require('./commands');
const {
  VOIDED_POLL_TEXT,
  REVOKED_POLL_TEXT,
  CLEARED_POLL_TEXT,
  selfWid,
  sendMenuPoll,
  sendHelpText,
  voidedPollText,
  EXPIRED_REVIEW_POLL_TEXT,
  EXPIRED_MENU_POLL_TEXT,
  resendReviewPolls,
  sendReviewRemindersIfDue,
} = require('./menu-flow');
const { reconfigureMode, confirmOperatorMode, sendSetupPoll, sendSetupReminderIfDue } = require('./setup-flow');
const {
  sendUnblockPoll,
  sendUnblockPickPoll,
  confirmUnblockPick,
  askToUnblock,
  answerDuplicate,
  recoverGuidedActions,
  confirmUnblockChoice,
} = require('./unblock-flow');
const { confirmReviewChoice, sendActionNotice } = require('./review-flow');
const guided = require('./guided-action');

const pendingVoteCorrections = new WeakMap();

const PRIOR_LEAVE_TEXT = '呢張問卷之前已經揀咗「唔處理」，所以我冇封鎖亦冇改動。如果而家想封鎖對方，請喺 WhatsApp 打開同佢嘅對話，自己撳「封鎖」。';
const PRIOR_ARCHIVE_TEXT = '呢張問卷之前已經揀咗「收埋對話（唔封鎖）」，所以我冇封鎖對方。如果而家想封鎖對方，請喺 WhatsApp 打開同佢嘅對話，自己撳「封鎖」。';

/**
 * Handle a moved single-choice poll vote when the owner taps a different option.
 * Returns true if the correction was handled.
 * @param {string} owner
 * @param {string} pollId
 * @param {string} choice
 * @param {OperatorDeps} deps
 * @returns {Promise<boolean>}
 */
async function handleChangedVote(owner, pollId, choice, deps) {
  const item = deps.reviewQueue.get(pollId);
  if (!item || (item.accountId && item.accountId !== owner)) return false;
  const record = item.claimedBy ? deps.reviewQueue.get(item.claimedBy) : item;
  const action = record && record.guidedAction;
  if (!action || action.accountId !== owner || pollId !== record.pollId) {
    return false;
  }
  const existingMap = pendingVoteCorrections.get(deps.reviewQueue);
  if (choice === action.choice && !(existingMap && existingMap.has(pollId))) {
    return false;
  }
  const wait = guided.supersedeIfUnwritten(record);
  if (wait) {
    let map = pendingVoteCorrections.get(deps.reviewQueue);
    if (!map) {
      map = new Map();
      pendingVoteCorrections.set(deps.reviewQueue, map);
    }
    const token = Symbol('vote-correction');
    map.set(pollId, token);
    await wait;
    if (map.get(pollId) !== token) return true;
    map.delete(pollId);
    if (owner !== selfWid(deps.transport) || deps.isCurrent?.() === false) return true;
    const confirm = item.kind === 'unblock' ? confirmUnblockChoice : confirmReviewChoice;
    await confirm(deps.transport, deps.reviewQueue, deps.pacer, choice, pollId, deps);
    return true;
  }
  if (guided.busy.has(record) || record.claimed) return false;
  if (item.kind === 'unblock' && action.choice === 'keep' && choice === 'unblock') {
    await askToUnblock(deps, owner, record);
    return true;
  }
  if ((!item.kind || item.kind === 'review') && action.choice === 'leave' && (choice === 'block' || choice === 'archive')) {
    await sendBotText(deps.transport, owner, PRIOR_LEAVE_TEXT);
    return true;
  }
  if ((!item.kind || item.kind === 'review') && action.choice === 'archive' && choice === 'block') {
    await sendBotText(deps.transport, owner, PRIOR_ARCHIVE_TEXT);
    return true;
  }
  return false;
}

/** @typedef {import('./flow-types').OperatorTransport} OperatorTransport */
/** @typedef {import('./flow-types').ActionPacer} ActionPacer */
/** @typedef {import('./flow-types').OperatorState} OperatorState */
/** @typedef {import('./flow-types').ReviewQueue} ReviewQueue */
/** @typedef {import('./flow-types').ActionNoticeOptions} ActionNoticeOptions */
/** @typedef {import('./flow-types').UnblockPollInput} UnblockPollInput */
/** @typedef {import('./flow-types').OperatorDeps} OperatorDeps */
/** @typedef {import('./flow-types').OperatorCommand} OperatorCommand */
/** @typedef {import('./flow-types').SelfChatMessage} SelfChatMessage */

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
    if (route.choice && await handleChangedVote(owner, route.pollId, route.choice, deps)) return;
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
