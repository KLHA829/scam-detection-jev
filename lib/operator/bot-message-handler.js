'use strict';

const log = require('../core/log');
const { processIncomingMessage, recordOutgoingMessage } = require('../pipeline/handle-incoming');
const { resolveRealNumber, phoneLookupId, verifiedChatAlias, isLidId } = require('../core/lid');
const { savedContactStatus } = require('../core/block-policy');
const { loadSenderContact } = require('./sender-contact');
const { blockAndRename, clearUnsavedContactLabel, labelUnsavedContact } = require('../clients/wa-actions');
const { deliverGuidedReview, POLL_FALLBACK } = require('./deliver-review');
const { MENU_PAGES } = require('../core/review-prompt');
const { chatListName } = require('../core/action-notice');
const { serializedId, messageIdOf, hasActiveMenuPollKind } = require('./self-chat');
const { sendBotPoll, prefixBotMessage } = require('../core/bot-message');
const { shouldIgnoreMessage } = require('../core/filters');
const { selfWid, sendActionNotice, sendMenuPoll, isSelfChatId } = require('./handlers');
const { recordChatLlmReviewSuccess } = require('../store/llm-review-cooldown');

/** @typedef {import('./flow-types').BotTransport} BotTransport */
/** @typedef {import('./flow-types').BotDeps} BotDeps */
/** @typedef {import('./flow-types').WhatsAppMessage} WhatsAppMessage */

function incomingMessageId(msg) {
  if (!msg) return null;
  if (typeof msg.id === 'string') return msg.id;
  return msg?.id?._serialized || msg?.id?.id || null;
}

/**
 * @param {WhatsAppMessage} msg
 * @param {{transport: BotTransport, recentContext?: any, editedFrom?: string|null, isCurrent?: () => boolean}} deps
 * @returns {Promise<void>}
 */
async function recordOwnMessage(msg, { transport, recentContext, editedFrom = null, isCurrent }) {
  if (!recentContext) return;
  let chat;
  try {
    chat = await msg.getChat();
  } catch (err) {
    log.warn('own message chat lookup failed', { error: err.message });
    return;
  }
  const chatId = serializedId(chat && chat.id);
  if (!chatId || chatId === selfWid(transport)) return;
  if (/@lid$/i.test(chatId)) {
    try {
      if (await isSelfChatId(transport, chatId)) return;
    } catch { /* self-chat check is best-effort */ }
  }
  if (isCurrent && !isCurrent()) return;
  recordOutgoingMessage(
    {
      type: msg.type,
      isGroup: Boolean(chat.isGroup),
      isChannel: Boolean(chat.isChannel),
      chatId,
      body: msg.body || '',
      messageId: incomingMessageId(msg),
      editedFrom,
    },
    { recentContext },
  );
}

// The sender contact is best effort: when it cannot be read, the message is
// still reviewed and its saved status is unknown, which never auto-acts.
/**
 * @param {WhatsAppMessage} msg
 * @returns {Promise<any>}
 */
async function loadMessageContact(msg) {
  try {
    return (await msg.getContact()) || null;
  } catch (err) {
    log.error('failed to load contact', { error: err.message });
    return null;
  }
}

/**
 * Critical operational alerts only: mask worker failures and LLM outages.
 * Detail is a fixed code-like token, never chat content or identifiers.
 * @param {any} caregiverAlert
 * @param {any} result
 */
function notifyOperationalResult(caregiverAlert, result) {
  if (!caregiverAlert || !result || result.ignored) return;
  const skipped = result.llmTrigger?.skipped;
  if (skipped === 'mask_failed' || skipped === 'mask_unavailable') {
    try {
      void Promise.resolve(caregiverAlert.notify?.('mask_worker_down', skipped)).catch(() => {});
    } catch { /* alert delivery failures must not block masking */ }
    return;
  }
  if (result.llmTrigger?.trigger && result.llmReview && result.llmReview.ok === false) {
    const reason = typeof result.llmReview.reason === 'string' ? result.llmReview.reason : 'llm_error';
    if (reason === 'mask_failed' || reason === 'mask_unavailable') {
      try {
        void Promise.resolve(caregiverAlert.notify?.('mask_worker_down', reason)).catch(() => {});
      } catch { /* alert delivery failures must not block masking */ }
    } else if (reason !== 'daily_budget_exceeded') {
      try {
        void Promise.resolve(caregiverAlert.notify?.('llm_outage', reason)).catch(() => {});
      } catch { /* alert delivery failures must not interrupt handling */ }
    }
  }
}

/**
 * @param {WhatsAppMessage} msg
 * @param {BotDeps & {transport: BotTransport, heldFor?: (pollId: string) => string | false | undefined}} options
 * @returns {Promise<any>}
 */
async function handleWaMessage(msg, {
  transport,
  screening,
  pacer,
  recentContext,
  maskClient,
  llmReview,
  contextLlm,
  env,
  operator,
  caregiverAlert,
  reviewQueue,
  llmCooldownStore,
  botContactNames,
  userRestoredChats,
  inbound,
  stateDb = null,
  bypassLlmCooldown = false,
  editedFrom = null,
  isCurrent = () => true,
  isEdited = () => false,
  isRevoked = () => false,
  heldFor,
  waitTurn = async () => {},
  releaseTurn = () => {},
}) {
  const preIgnore = shouldIgnoreMessage({
    fromMe: Boolean(msg.fromMe),
    type: msg.type,
    chatId: msg.from,
    from: msg.from,
  });
  if (preIgnore.ignore) {
    log.info(`skip message (${preIgnore.reason})`, { chatId: log.redactId(msg.from || null) });
    return { ignored: true, reason: preIgnore.reason };
  }

  let chat;
  try {
    chat = await msg.getChat();
  } catch (err) {
    log.error('failed to load chat', { error: err.message });
    return null;
  }
  const contact = await loadMessageContact(msg);

  const chatId = serializedId(chat && chat.id) || msg.from;
  const contactId = serializedId(contact && contact.id);
  const senderId = msg.author || msg.from || chatId;
  const extraIds = [senderId, chatId].filter(Boolean);
  // Without the sender's own record a LID saved flag is unread, so the saved
  // status stays unknown even when the phone-number contact says unsaved.
  const readSender = async (senderContact) =>
    senderContact ? loadSenderContact(transport, { senderId, contact: senderContact, botContactNames }) : null;
  const sender = await readSender(contact);
  const checkAlias = userRestoredChats && isCurrent() && selfWid(transport);
  const { alias, conflict } = checkAlias
    ? await verifiedChatAlias(transport, chatId)
    : { alias: null, conflict: false };
  if (!isCurrent()) return null;
  const matchesChat = (id) => !id || id === chatId || id === alias;
  const uncertain = conflict || (checkAlias && isLidId(chatId) && !alias) ||
    (alias && ![senderId, contactId, serializedId(sender?.id)].every(matchesChat));
  if (alias && !uncertain) {
    // Discover a counterpart that was missing at restore time or in a legacy file.
    if (userRestoredChats.has?.(chatId)) userRestoredChats.record(alias);
    else if (userRestoredChats.has?.(alias)) userRestoredChats.record(chatId);
    inbound?.bindAlias(alias);
    if (inbound?.duplicate()) return { ignored: true, reason: 'replayed_alias' };
  }
  const restored = () => Boolean(userRestoredChats &&
    (userRestoredChats.isProtected(chatId) || (alias && userRestoredChats.isProtected(alias))));
  const restoredDegraded = () => Boolean(userRestoredChats && userRestoredChats.isDegraded?.());
  const listName = chatListName(uncertain ? contact : sender || contact, msg);
  if (inbound) {
    inbound.listName = listName;
    if (chatId !== (msg.chatId || msg.from)) inbound.writable = false;
  }
  const refreshSender = async () => {
    const live = await readSender(await loadMessageContact(msg));
    return alias && !matchesChat(serializedId(live?.id)) ? null : live;
  };

  // Contact lookups finish in any order; the chat still sees messages in arrival order.
  await waitTurn();
  const finishCheck = screening?.beginCheck();
  const result = await processIncomingMessage(
    {
      fromMe: Boolean(msg.fromMe),
      isGroup: Boolean(chat.isGroup),
      isChannel: Boolean(chat.isChannel),
      type: msg.type,
      isMe: Boolean(contact && contact.isMe),
      pushName: msg.notifyName || (contact && (contact.pushname || contact.name)),
      contactName: (sender && sender.name) || (contact && (contact.name || contact.pushname)),
      body: msg.body || '',
      isForwarded: msg.isForwarded === true,
      chatId,
      savedContact: uncertain ? null : savedContactStatus(sender, botContactNames),
      userRestored: restored(),
      userRestoredDegraded: restoredDegraded(),
      messageId: incomingMessageId(msg),
    },
    {
      env,
      stateDb,
      accountId: selfWid(transport),
      maskClient,
      llmReview,
      contextLlm,
      recentContext,
      resolveNumber: async () => {
        if (uncertain && isLidId(chatId)) return { digits: null, unresolvedLid: true };
        const phone = isLidId(chatId) && alias ? alias : phoneLookupId(chatId, contactId);
        const resolved = await resolveRealNumber(transport, phone, contact);
        if (inbound) inbound.digits = resolved.digits;
        return resolved;
      },
      canAutoWrite: () => !inbound || inbound.canWrite(),
      inboundKey: inbound?.key,
      archiveChat: async () => {
        if (!transport || typeof transport.archiveChat !== 'function') {
          throw new Error('transport archiveChat unavailable');
        }
        await transport.archiveChat(chat);
      },
      refreshContact: refreshSender,
      exclusive: (fn) => pacer.exclusive(fn),
      operatorMode: operator ? operator.mode() : 'auto',
      paused: operator ? Boolean(operator.paused?.()) : false,
      holdBlock: operator ? operator.awaitingChoice() : false,
      liveState: () => ({
        operatorMode: operator ? operator.mode() : 'auto',
        paused: operator ? Boolean(operator.paused?.()) : false,
        holdBlock: operator ? operator.awaitingChoice() : false,
        userRestored: restored(),
        userRestoredDegraded: restoredDegraded(),
      }),
      pauseAction: () => pacer.pause(),
      llmCooldownStore,
      botContactNames,
      bypassLlmCooldown,
      deferCooldownRecord: Boolean(reviewQueue),
      editedFrom,
      isCurrent,
      blockContact: (info) =>
        blockAndRename({
          client: transport,
          contact,
          chat,
          digits: info && info.digits,
          contactName: info && info.contactName,
          pause: () => pacer.pause(),
          refreshUnsavedContact: refreshSender,
          botContactNames,
          extraIds,
          isCurrent: () => isCurrent() && (info?.canWrite?.() ?? true),
        }),
      hasContactLabel: (info) =>
        Boolean(
          botContactNames &&
            info &&
            (botContactNames.wroteForNumber(info.digits, info.contactName) ||
              (sender &&
                botContactNames.wrote(sender) &&
                sender.name &&
                sender.name.trim() === info.contactName)),
        ),
      clearContactLabel: (info) =>
        clearUnsavedContactLabel({
          client: transport,
          digits: info && info.digits,
          contactName: info && info.contactName,
          pause: () => pacer.pause(),
          refreshUnsavedContact: refreshSender,
          botContactNames,
          extraIds,
          isCurrent: () => isCurrent() && (info?.canWrite?.() ?? true),
        }),
      labelContact: (info) =>
        labelUnsavedContact({
          client: transport,
          digits: info && info.digits,
          contactName: info && info.contactName,
          pause: () => pacer.pause(),
          refreshUnsavedContact: refreshSender,
          botContactNames,
          extraIds,
          isCurrent: () => isCurrent() && (info?.canWrite?.() ?? true),
        }),
    },
  ).finally(releaseTurn);
  notifyOperationalResult(caregiverAlert, result);
  if (inbound?.duplicate()) return { ignored: true, reason: 'replayed_alias' };
  if (isCurrent()) finishCheck?.(result);
  // A lost reply can mean the operation succeeded. Only offer recovery, never another write.
  if (inbound?.attempt?.attempting) return result;
  if (inbound && !inbound.writable && !inbound.attempt && ['archive', 'block'].includes(result?.decision?.action)) {
    result.deferred = true;
  }
  if (result && !result.deferred && !result.stale && (isCurrent() || result.blocked || result.archived)) {
    const notice = await sendActionNotice(transport, result, {
      isCurrent,
      env,
      maskClient,
      maskCache: recentContext ? recentContext.maskCache(chatId) : null,
      llmReview,
      listName,
      pacer,
      reviewQueue,
    });
    if (inbound && notice?.pollId) inbound.undoQueued = true;
    if (notice?.explanation) result.explanation = notice.explanation;
  }
  if (!result || !result.deferred || !reviewQueue || !isCurrent()) return result;
  const wid = selfWid(transport);
  if (!wid) {
    log.error('guided review has no self chat', { chatId: log.redactId(chatId) });
    return result;
  }
  try {
    const delivered = await deliverGuidedReview({
      isCurrent,
      isEdited,
      isRevoked,
      heldFor,
      result: { ...result, listName },
      maskClient,
      maskCache: recentContext ? recentContext.maskCache(chatId) : null,
      llmReview,
      env,
      queue: reviewQueue,
      exclusive: (fn) => pacer.exclusive(fn),
      sendText: async (text) => {
        const body = prefixBotMessage(text);
        const sent = await transport.sendText(wid, body);
        if (body.endsWith(POLL_FALLBACK)) inbound?.noteReview(messageIdOf(sent));
        return sent;
      },
      sendPoll: async (name, options) => {
        const sent = await sendBotPoll(transport, wid, { name, options, allowMultipleAnswers: false });
        inbound?.noteReview(messageIdOf(sent));
        return sent;
      },
    });
    if (delivered?.skipped === 'queue_full' && isCurrent() && operator) {
      await pacer.exclusive(async () => {
        if (!isCurrent()) return;
        if (hasActiveMenuPollKind(operator, 'clear_reviews')) return;
        await sendMenuPoll(
          transport,
          MENU_PAGES.clear_reviews,
          operator,
          { reviewQueue, env, stateDb },
        );
      });
    }
    if ((delivered?.warningOnly || delivered?.pollId) && isCurrent()) {
      if (inbound) inbound.receiptSent = true;
      if (result.cooldownEligible) recordChatLlmReviewSuccess(chatId, { store: llmCooldownStore });
    }
    if (delivered?.explanation) result.explanation = delivered.explanation;
    if (delivered && delivered.deliveryError) {
      log.warn('guided card or poll failed', {
        chatId: log.redactId(chatId),
        error: delivered.deliveryError,
      });
    }
  } catch (err) {
    log.error('guided review failed', { chatId: log.redactId(chatId), error: err.message });
  }
  return result;
}


module.exports = {
  incomingMessageId,
  recordOwnMessage,
  loadMessageContact,
  notifyOperationalResult,
  handleWaMessage,
};
