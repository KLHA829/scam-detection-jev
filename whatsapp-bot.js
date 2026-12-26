'use strict';

require('dotenv').config();

const qrcode = require('qrcode-terminal');

const log = require('./lib/log');
const { writeQrFile, removeQrFile } = require('./lib/qr-pairing');
const { createWhatsAppTransport } = require('./lib/wa-transport/whatsmeow');
const { createMaskClient } = require('./lib/jevlike-client');
const {
  processIncomingMessage,
  recordOutgoingMessage,
} = require('./lib/handle-incoming');
const { resolveRealNumber, phoneLookupId, verifiedChatAlias, isLidId } = require('./lib/lid');
const { createLlmReviewConfig, resolveChatCompletionsUrl } = require('./lib/llm-review');
const {
  contextLlmEnabled,
  contextLlmMessageLimit,
  createRecentContext,
} = require('./lib/context-llm');
const { blockAndRename, clearUnsavedContactLabel, labelUnsavedContact } = require('./lib/wa-actions');
const { savedContactStatus } = require('./lib/block-policy');
const { loadSenderContact } = require('./lib/sender-contact');
const { createBotContactNames } = require('./lib/bot-contact-names');
const { createUserRestoredChats } = require('./lib/user-restored-chats');
const { createInboundDecisions, EFFECTS } = require('./lib/inbound-decisions');
const { deliverInboundRecovery } = require('./lib/inbound-recovery');
const { isLogoutDisconnectReason, setAccountOnStores } = require('./lib/store/account');
const { defaultBotStateDbPath, openStateDb } = require('./lib/store/db');
const { migrateLegacyStateFiles } = require('./lib/store/migrate-legacy');
const { createActionPacer } = require('./lib/action-pacer');
const { createOperatorState } = require('./lib/operator-mode');
const { createCaregiverAlert } = require('./lib/caregiver-alert');
const { createScreeningStatus } = require('./lib/screening-status');
const { createReviewQueue } = require('./lib/review-queue');
const { deliverGuidedReview, invalidatePendingGuidedReview, POLL_FALLBACK } = require('./lib/deliver-review');
const { MENU_PAGES } = require('./lib/review-prompt');
const { receiptContextTurnsFromEnv } = require('./lib/review-guide');
const { chatListName } = require('./lib/action-notice');
const { serializedId, messageIdOf, hasActiveMenuPollKind } = require('./lib/self-chat');
const { sendBotText, sendBotPoll, prefixBotMessage } = require('./lib/bot-message');
const { shouldIgnoreMessage } = require('./lib/filters');
const {
  selfWid,
  sendActionNotice,
  sendMenuPoll,
  recoverGuidedActions,
  sendSetupPoll,
  sendSetupReminderIfDue,
  resendReviewPolls,
  sendReviewRemindersIfDue,
  handleSelfMessage,
  handleVoteUpdate,
  isSelfChatId,
} = require('./lib/operator-handlers');
const {
  loadMaliciousHosts,
  startMaliciousHostsWatcher,
  stopMaliciousHostsWatcher,
} = require('./lib/malicious-hosts');
const {
  createLlmReviewCooldownStore,
  recordChatLlmReviewSuccess,
} = require('./lib/llm-review-cooldown');

/**
 * @typedef {import('./lib/types').WhatsAppTransport & {
 *   name?: string,
 *   inboundDecisionPath?: string|null,
 *   stateDb?: any,
 *   getSelfWid: () => string|null,
 *   isSelfChatId: (chatId: string) => Promise<boolean>|boolean,
 *   sendText: (to: string, text: string) => Promise<any>,
 *   sendPoll: (to: string, poll: any) => Promise<any>,
 *   forwardMessage?: (messageId: string|null, targetChatId: string) => Promise<any>,
 *   getChat: (id: string) => Promise<any>,
 *   getChatContact: (chat: any) => Promise<any>,
 *   archiveChat: (chat: any) => Promise<any>,
 *   on: (event: string, handler: (...args: any[]) => any) => any,
 *   initialize: () => Promise<any>,
 *   destroy?: () => Promise<any>,
 * }} BotTransport
 */

/**
 * @typedef {import('./lib/operator-handlers').ReviewQueue & {
 *   voidByMessageId: (messageId: string|null, reason: string) => any[],
 *   holdOpenReviews?: (accountId: string|null, before?: number) => number,
 *   releaseHeldReviews?: (accountId: string) => number,
 *   hasEditVoid?: (messageId: string|null) => boolean,
 * }} BotReviewQueue
 */

/**
 * @typedef {Object} BotDeps
 * @property {import('./lib/types').MaskClient} [maskClient]
 * @property {Record<string, any>} [llmReview]
 * @property {Record<string, any>} [contextLlm]
 * @property {NodeJS.ProcessEnv} [env]
 * @property {import('./lib/operator-handlers').ActionPacer} pacer
 * @property {any} [recentContext]
 * @property {ReturnType<typeof createOperatorState>} operator
 * @property {ReturnType<typeof createScreeningStatus>} [screening]
 * @property {BotReviewQueue} reviewQueue
 * @property {any} [llmCooldownStore]
 * @property {any} [botContactNames]
 * @property {any} [userRestoredChats]
 * @property {any} [caregiverAlert]
 * @property {any} [stateDb]
 * @property {import('./lib/inbound-decisions').InboundDecision} [inbound]
 * @property {boolean} [bypassLlmCooldown]
 * @property {string|null} [editedFrom]
 * @property {() => boolean} [isCurrent]
 * @property {() => boolean} [isEdited]
 * @property {() => boolean} [isRevoked]
 * @property {() => Promise<unknown>} [waitTurn]
 * @property {() => void} [releaseTurn]
 */

const DEFAULT_INBOUND_MAX_CONCURRENCY = 4;

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {number}
 */
function resolveInboundMaxConcurrency(env = process.env) {
  const raw = env && env.INBOUND_MAX_CONCURRENCY;
  if (raw == null || String(raw).trim() === '') return DEFAULT_INBOUND_MAX_CONCURRENCY;
  const trimmed = String(raw).trim();
  if (!/^[0-9]+$/.test(trimmed)) {
    throw new RangeError(
      `[ERROR] INBOUND_MAX_CONCURRENCY 必須係正整數（收到 ${JSON.stringify(String(raw))}）。\n` +
      `INBOUND_MAX_CONCURRENCY must be a positive integer (got ${JSON.stringify(String(raw))}).`,
    );
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(
      `[ERROR] INBOUND_MAX_CONCURRENCY 必須係正整數（收到 ${JSON.stringify(String(raw))}）。\n` +
      `INBOUND_MAX_CONCURRENCY must be a positive integer (got ${JSON.stringify(String(raw))}).`,
    );
  }
  return value;
}

/**
 * @typedef {Object} ConcurrencyLimiter
 * @property {number} limit
 * @property {number} active
 * @property {number} pending
 * @property {<T>(task: () => Promise<T>|T) => Promise<T>} run
 */

/**
 * FIFO awaited concurrency limiter.
 * @param {number} limit
 * @returns {ConcurrencyLimiter}
 */
function createConcurrencyLimiter(limit) {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new RangeError('concurrency limit must be a positive integer');
  }
  let active = 0;
  /** @type {Array<() => void>} */
  const waiting = [];
  /** @returns {Promise<void>} */
  function acquire() {
    if (active < limit) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      waiting.push(() => resolve(undefined));
    });
  }
  function release() {
    const next = waiting.shift();
    if (next) next();
    else active -= 1;
  }
  return {
    limit,
    get active() {
      return active;
    },
    get pending() {
      return waiting.length;
    },
    async run(task) {
      await acquire();
      try {
        return await task();
      } finally {
        release();
      }
    },
  };
}

/**
 * @typedef {Object} WhatsAppMessage
 * @property {any} [id]
 * @property {string|null} [editId]
 * @property {boolean} [fromMe]
 * @property {string} [type]
 * @property {string} [from]
 * @property {string} [chatId]
 * @property {string} [author]
 * @property {string} [body]
 * @property {string} [notifyName]
 * @property {boolean} [isForwarded]
 * @property {() => Promise<any>} getChat
 * @property {() => Promise<any>} getContact
 */

/**
 * @param {any} msg
 * @returns {string|null}
 */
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
 * @param {BotDeps & {transport: BotTransport, heldFor?: (pollId: string) => string | undefined}} options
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

const SETUP_REMINDER_CHECK_MS = 60 * 60 * 1000;
/** Messages that arrive after a QR scan but before `ready` are held up to this count. */
const PRE_READY_HOLD_MAX = 200;

/**
 * @param {BotTransport} transport
 * @param {BotDeps} deps
 * @returns {{ stop: () => void }}
 */
function attachHandlers(transport, deps) {
  const inboundLimit = createConcurrencyLimiter(
    resolveInboundMaxConcurrency(deps.env || process.env),
  );
  const caregiverAlert = deps.caregiverAlert || createCaregiverAlert({ env: deps.env || process.env });
  const screening = createScreeningStatus(transport, deps);
  deps = { ...deps, screening, caregiverAlert, stateDb: deps.stateDb || transport.stateDb || null };
  const sendAlert = (event, detail) => {
    try {
      void Promise.resolve(caregiverAlert.notify?.(event, detail)).catch(() => {});
    } catch { /* alert delivery failures must not break handling */ }
  };
  const qrOutPath = String((deps.env || process.env).WA_QR_OUT_PATH || '').trim();
  const decisions = createInboundDecisions({
    stateDb: transport.stateDb || null,
    filePath: transport.stateDb ? null : transport.inboundDecisionPath,
    env: deps.env,
  });
  const recovering = new Set();
  // Edits replace inFlight by source while the older revision can still be finishing a write.
  const activeRevisions = new Map();
  const inFlight = new Map();
  let generation = 0;
  const initialOwner = selfWid(transport);
  let loggedOut = !initialOwner;

  /** @type {Array<{ owner: string|null, replay: () => Promise<unknown>, done: () => void }>} */
  const heldBeforeReady = [];
  /** @type {string|null|undefined} */
  let missedBeforeReady;

  /**
   * Holds an event until `ready` names the account this new session belongs to.
   * Settles only once handled, so the bridge replays it after a restart before then.
   * @param {() => Promise<unknown>} replay
   */
  function holdUntilReady(replay) {
    if (heldBeforeReady.length >= PRE_READY_HOLD_MAX) {
      if (missedBeforeReady === undefined) log.warn('messages exceeded the pre-ready hold; coverage uncertain');
      missedBeforeReady = selfWid(transport);
      return Promise.resolve({ skipped: 'replay_gap' });
    }
    return new Promise((done) => {
      heldBeforeReady.push({ owner: selfWid(transport), replay, done: () => done({ skipped: 'not_ready' }) });
    });
  }

  // Work started in one linked session must not reach the next one, even for the same number.
  /** @param {{ operatorWork?: boolean, inbound?: import('./lib/inbound-decisions').InboundDecision }} [options] */
  function session({ operatorWork = false, inbound } = {}) {
    const owner = selfWid(transport);
    const sessionId = transport.getSessionId?.();
    const started = generation;
    const current = () => Boolean(owner) && !loggedOut && generation === started &&
      owner === activeAccountId && selfWid(transport) === owner && transport.getSessionId?.() === sessionId;
    const check = () => {
      if (!current()) throw new Error('WhatsApp account changed');
    };
    /** Review polls that reached the account after this session ended. */
    const latePolls = new Set();
    const client = new Proxy(transport, {
      get(target, key) {
        const value = target[key];
        if (typeof value !== 'function') return value;
        if (key === 'getSelfWid') return () => current() ? owner : null;
        return (...args) => {
          check();
          if (inbound && typeof key === 'string' && EFFECTS.has(key)) {
            return inbound.write(key, () => value.apply(target, args));
          }
          const result = value.apply(target, args);
          if (inbound?.attempt && key === 'sendText') {
            return Promise.resolve(result).then((sent) => {
              inbound.receiptSent = true;
              decisions.notified(inbound.attempt);
              return sent;
            });
          }
          if (key !== 'sendPoll') return result;
          return Promise.resolve(result).then((sent) => {
            if (!current()) {
              if (operatorWork) check();
              const pollId = messageIdOf(sent);
              if (!pollId) check();
              latePolls.add(pollId);
            }
            return sent;
          });
        };
      },
    });
    // A name write may finish after the backing store has changed accounts.
    const names = deps.botContactNames;
    return {
      ...deps,
      botContactNames: names && {
        wrote: (contact) => current() && names.wrote(contact),
        wroteForNumber: (...args) => current() && names.wroteForNumber(...args),
        record: (...args) => current() && names.record(...args),
        forget: (...args) => current() && names.forget(...args),
      },
      inbound,
      transport: client,
      isCurrent: current,
      /** @param {string} pollId */
      heldFor: (pollId) => {
        // A poll this session sent counts as late once the session ends before it is recorded.
        if (pollId && !current()) latePolls.add(pollId);
        return latePolls.has(pollId) ? owner || '' : undefined;
      },
      sentLate: () => latePolls.size > 0,
    };
  }

  /** @param {string} [onlyKey] */
  async function recoverInterrupted(onlyKey) {
    const owner = selfWid(transport);
    if (!owner || loggedOut) return;
    const event = session({ operatorWork: true });
    for (const row of decisions.interrupted(owner)) {
      if (onlyKey && row.key !== onlyKey && row.aliasKey !== onlyKey) continue;
      if (!event.isCurrent() || !decisions.isPending(row) || recovering.has(row.key) || activeRevisions.get(row.key)?.()) continue;
      recovering.add(row.key);
      try {
        if (await deliverInboundRecovery(row, event, () => decisions.notified(row))) decisions.complete(row.key);
      } catch (err) {
        log.error('interrupted inbound decision needs recovery', { error: err.message });
      } finally {
        recovering.delete(row.key);
      }
    }
  }
  /** @type {Map<string, Promise<unknown>>} */
  const arrivals = new Map();
  /** @type {number|null} */
  let setupInFlight = null;
  /**
   * @param {WhatsAppMessage} msg
   * @param {{bypassLlmCooldown?: boolean, editedFrom?: string|null}} [options]
   * @returns {Promise<any>}
   */
  async function handleCurrent(msg, options) {
    if (loggedOut) return holdUntilReady(() => handleCurrent(msg, options));
    const id = incomingMessageId(msg);
    const accountId = selfWid(transport);
    const key = msg.chatId || msg.from || '';
    const inbound = decisions.start({
      accountId, chatId: key, messageId: id,
      editedBody: options ? msg.body || '' : null,
      editId: options ? msg.editId : null,
      reviewQueue: deps.reviewQueue,
      onAlias(peerSource, peerKey) {
        if (!options || !peerSource) return;
        const peer = inFlight.get(peerSource);
        if (peer && peer !== revision && peer.key !== peerKey) {
          peer.edited = true;
          if (peer.current() && !peer.inbound.attempt) decisions.complete(peer.key);
        }
      },
    });
    const source = id && inbound.source;
    // An optional explanation can still be running after the review is complete.
    const previous = source && inFlight.get(source);
    const prior = previous?.pending ? previous : null;
    if (prior?.current() && prior.key === inbound.key) return prior.pending;
    if (inbound.replay) return recoverInterrupted(inbound.key);
    if (options) {
      // Retire a stale poll before any asynchronous lookup. If this exact edit
      // was already handled for the open card, keep that card while verifying
      // the alternate ID. Only the verified mapping can deduplicate the event.
      if (!inbound.reviewedEdit()) options.bypassLlmCooldown = voidEditedReview(id, Boolean(prior));
    }
    const event = session({ inbound });
    const revision = {
      inbound, key: inbound.key, current: event.isCurrent,
      messageId: id, chatId: key,
      edited: false, revoked: false,
      pending: /** @type {ReturnType<typeof handleWaMessage>|null} */ (null),
    };
    if (source) {
      inFlight.set(source, revision);
      activeRevisions.set(inbound.key, event.isCurrent);
    }
    const isRevoked = () => revision.revoked;
    const isEdited = () => revision.revoked || revision.edited || (Boolean(source) && inFlight.get(source) !== revision);
    const isCurrent = () => event.isCurrent() && !isEdited();
    const chatKey = JSON.stringify([accountId, key]);
    const before = arrivals.get(chatKey) || Promise.resolve();
    /** @type {() => void} */
    let releaseTurn = () => {};
    const mine = new Promise((resolve) => { releaseTurn = () => resolve(undefined); });
    const queued = before.then(() => mine);
    arrivals.set(chatKey, queued);
    let explanation;
    try {
      revision.pending = (async () => {
        await before;
        return inboundLimit.run(() =>
          handleWaMessage(msg, { ...event, ...options, isCurrent, isEdited, isRevoked, waitTurn: () => before, releaseTurn }),
        );
      })();
      const result = await revision.pending;
      explanation = result?.explanation;
      inbound.finish(result, isCurrent());
      if (!inbound.writable && accountId && event.isCurrent() && result && !result.ignored) {
        const status = session();
        await deps.pacer.exclusive(() => sendBotText(status.transport, accountId,
          '我暫時記唔低處理結果。請檢查 WhatsApp 入面嘅對話。'));
      }
      if (isCurrent()) await screening.flush();
      return result;
    } finally {
      releaseTurn();
      if (arrivals.get(chatKey) === queued) arrivals.delete(chatKey);
      // A card held for a relink that already happened is released (or closed) now.
      if (event.sentLate() && connected && releaseReviewCards()) runOperatorSetup();
      // Keep edit checks live for the optional note. It is no longer a
      // pending inbound review, so it cannot bypass the edit cooldown.
      revision.pending = null;
      const releaseRevision = () => {
        if (source && inFlight.get(source) === revision) inFlight.delete(source);
      };
      if (explanation) void explanation.then(releaseRevision, releaseRevision);
      else releaseRevision();
      if (activeRevisions.get(inbound.key) === event.isCurrent) activeRevisions.delete(inbound.key);
      if (inbound.attempt && event.isCurrent()) await recoverInterrupted(inbound.key);
    }
  }

  const accountScopedStores = [
    deps.operator,
    deps.recentContext,
    deps.reviewQueue,
    deps.llmCooldownStore,
    deps.botContactNames,
    deps.userRestoredChats,
  ];

  /** @type {string|null} */
  let activeAccountId = deps.recentContext?.accountId?.() || initialOwner;
  if (activeAccountId) {
    setAccountOnStores(accountScopedStores, activeAccountId);
  }
  if (!initialOwner) deps.operator?.setAccount?.(null);

  function clearPendingSetupPoll() {
    try {
      deps.operator?.clearSetupPoll?.();
    } catch (err) {
      log.warn('failed to clear pending setup poll on re-pair', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** @type {{accountId: string|null, at: number}|null} a hold on the review cards that is not saved yet */
  let pendingReviewHold = null;

  /** @param {string} step @param {unknown} err */
  function warnReviewCards(step, err) {
    log.warn(`failed to ${step} review cards on re-pair`, {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  function settleReviewHold() {
    if (!pendingReviewHold) return true;
    try {
      deps.reviewQueue?.holdOpenReviews?.(pendingReviewHold.accountId, pendingReviewHold.at);
      pendingReviewHold = null;
    } catch (err) {
      warnReviewCards('hold', err);
    }
    return !pendingReviewHold;
  }

  /** Logout or account switch: set the open review cards aside until `ready` names the account. */
  function holdReviewCards(accountId) {
    if (!pendingReviewHold) pendingReviewHold = { accountId, at: Date.now() };
    settleReviewHold();
  }

  /** @returns {boolean} false while cards of another account may still be open */
  function releaseReviewCards() {
    const accountId = typeof transport.getSelfWid === 'function' ? transport.getSelfWid() : null;
    if (!settleReviewHold() || !accountId) return false;
    try {
      deps.reviewQueue?.releaseHeldReviews?.(accountId);
      return true;
    } catch (err) {
      warnReviewCards('release', err);
      return false;
    }
  }

  function clearSessionContextOnLogout() {
    screening.disconnect(true);
    generation++;
    loggedOut = true;
    missedBeforeReady = undefined;
    for (const held of heldBeforeReady.splice(0)) held.done();
    holdReviewCards(activeAccountId);
    if (activeAccountId !== null) {
      activeAccountId = null;
      deps.recentContext?.clear?.();
      clearPendingSetupPoll();
    } else if (deps.recentContext?.hasChats?.()) {
      deps.recentContext.clear();
    }
    setAccountOnStores(accountScopedStores, null);
  }

  let connected = false;
  let activeSessionId = transport.getSessionId?.();
  const stopHeartbeat = caregiverAlert.startHeartbeat?.({
    isHealthy: () => connected && screening.healthy(),
  });

  /** @param {{ reviewCardsReleased?: boolean }} [options] */
  function runOperatorSetup({ reviewCardsReleased } = {}) {
    if (!deps.operator) return;
    const { transport: client, isCurrent } = session({ operatorWork: true });
    if (!isCurrent()) return;
    // An interrupted block needs recovery even when a setup poll is still pending.
    if (deps.reviewQueue && deps.pacer) {
      void recoverGuidedActions(client, deps.reviewQueue, deps.pacer, deps.env, deps.stateDb)
        .catch((err) => log.error('guided recovery failed', { error: err.message }));
    }
    if (setupInFlight === generation) return;
    const started = generation;
    setupInFlight = started;
    (async () => {
      if (deps.operator.needsSetup()) await sendSetupPoll(client, deps.operator, { screening });
      else await sendSetupReminderIfDue(client, deps.operator);
      if (!isCurrent()) return;
      const released = reviewCardsReleased !== undefined ? reviewCardsReleased : releaseReviewCards();
      if (deps.reviewQueue && deps.pacer && released) {
        await resendReviewPolls(client, deps.reviewQueue, deps.pacer);
        if (isCurrent()) await sendReviewRemindersIfDue(client, deps.reviewQueue, deps.pacer);
      }
    })()
      .catch((err) => {
        log.error('operator setup failed', { error: err.message });
      })
      .finally(() => {
        if (setupInFlight === started) setupInFlight = null;
      });
  }

  // A long-running bot gets no second `ready`, so unanswered first-run and review polls are re-checked hourly.
  const setupReminderTimer = setInterval(() => {
    if (connected) {
      runOperatorSetup();
      void recoverInterrupted();
    }
  }, SETUP_REMINDER_CHECK_MS);
  if (typeof setupReminderTimer.unref === 'function') setupReminderTimer.unref();

  transport.on('qr', (qr) => {
    connected = false;
    clearSessionContextOnLogout();
    sendAlert('wa_logged_out', 'qr_login_required');
    log.info('scan QR to link WhatsApp Web');
    qrcode.generate(qr, { small: true });
    if (qrOutPath) {
      try {
        writeQrFile(qr, qrOutPath);
        log.info('saved QR pairing page', { path: qrOutPath });
      } catch (err) {
        log.warn('QR pairing page write failed', { path: qrOutPath, error: err.message });
      }
    }
  });

  transport.on('authenticated', () => {
    log.ok('WhatsApp session authenticated');
  });

  transport.on('auth_failure', (m) => {
    const reason = String(m && typeof m === 'object' && m.message ? m.message : m || '');
    if (reason === 'bridge_auth_failure' || /(?:^|wa-bridge\s+(?:SSE\s+)?)HTTP\s+(?:401|403)\b/i.test(reason)) {
      screening.disconnect();
      sendAlert('bridge_auth_failure', 'bridge_token_rejected');
      log.error('wa-bridge authentication rejected', m);
      return;
    }
    screening.disconnect();
    sendAlert('wa_logged_out', 'auth_failure');
    log.error('auth failure', m);
  });

  transport.on('replay_gap', screening.replayGap);

  transport.on('ready', () => {
    if (qrOutPath) {
      try {
        removeQrFile(qrOutPath);
      } catch (err) {
        log.warn('QR pairing page cleanup failed', { path: qrOutPath, error: err.message });
      }
    }
    const currentAccountId =
      typeof transport.getSelfWid === 'function' ? transport.getSelfWid() : null;
    const relinked = loggedOut && generation > 0;
    const sessionId = transport.getSessionId?.();
    if (activeSessionId !== sessionId) generation++;
    activeSessionId = sessionId;
    if (!currentAccountId) {
      connected = false;
      loggedOut = true;
      if (activeAccountId) clearSessionContextOnLogout();
      else screening.disconnect();
      return;
    }
    loggedOut = false;
    const switchedAccount = Boolean(activeAccountId && currentAccountId !== activeAccountId);
    if (switchedAccount) {
      generation++;
      deps.recentContext?.clear?.();
      holdReviewCards(activeAccountId);
    }
    activeAccountId = currentAccountId;
    setAccountOnStores(accountScopedStores, currentAccountId);
    // A cold QR screen has no owner to clear until now, and a direct account
    // switch must clear the incoming owner's expired poll rather than the old one.
    if (relinked || switchedAccount) clearPendingSetupPoll();
    const reviewCardsReleased = releaseReviewCards();
    log.ok('WhatsApp client ready');
    connected = Boolean(currentAccountId);
    screening.ready(currentAccountId);
    runOperatorSetup({ reviewCardsReleased });
    void recoverInterrupted();
    const held = heldBeforeReady.splice(0);
    // A direct callback outside the journaled adapter carries no store ID.
    // Only a matching known account can safely claim it.
    if (missedBeforeReady === currentAccountId || missedBeforeReady === null || held.some(({ owner }) => !owner)) {
      screening.replayGap({});
    }
    missedBeforeReady = undefined;
    for (const { owner, replay, done } of held) {
      if (owner !== currentAccountId) {
        done();
        continue;
      }
      replay()
        .catch((err) => {
          log.error('held message handler failed', { error: err.message });
        })
        .finally(done);
    }
  });

  transport.on('message', async (msg) => {
    try {
      await handleCurrent(msg);
    } catch (err) {
      log.error('message handler failed', { error: err.message });
    }
  });

  /**
   * @param {WhatsAppMessage} msg
   * @param {unknown} newBody
   * @param {unknown} prevBody
   * @returns {Promise<unknown>}
   */
  async function handleEdit(msg, newBody, prevBody) {
    if (typeof newBody === 'string') {
      if (newBody === prevBody) return;
      if (msg) msg.body = newBody;
    }
    // Nothing is recorded or voided until `ready` names the account the edit belongs to.
    if (loggedOut) return holdUntilReady(() => handleEdit(msg, newBody, prevBody));
    if (msg && msg.fromMe) {
      await recordOwnMessage(msg, {
        ...session({ operatorWork: true }),
        editedFrom: typeof prevBody === 'string' ? prevBody : null,
      });
      return;
    }
    return handleCurrent(msg, { editedFrom: typeof prevBody === 'string' ? prevBody : null });
  }

  function voidEditedReview(id, inProgress) {
    const invalidated = deps.reviewQueue
      ? invalidatePendingGuidedReview(deps.reviewQueue, id, 'edited')
      : 0;
    let hadVoid = false;
    if (deps.reviewQueue) {
      try {
        hadVoid = deps.reviewQueue.voidByMessageId(id, 'edited').length > 0;
      } catch (err) {
        hadVoid = true;
        log.warn('review queue void save failed; continuing edit scan', {
          messageId: id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    // An edit of a message whose card was voided by an edit is reviewed again even after recovery.
    return hadVoid || invalidated > 0 || inProgress || Boolean(deps.reviewQueue?.hasEditVoid?.(id));
  }

  function voidRevokedReview(id) {
    const invalidated = deps.reviewQueue
      ? invalidatePendingGuidedReview(deps.reviewQueue, id, 'revoked')
      : 0;
    let hadVoid = false;
    if (deps.reviewQueue) {
      try {
        hadVoid = deps.reviewQueue.voidByMessageId(id, 'revoked').length > 0;
      } catch (err) {
        hadVoid = true;
        log.warn('review queue void save failed; continuing revoke cancellation', {
          messageId: id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return hadVoid || invalidated > 0;
  }

  async function handleRevoke(msg) {
    const id = incomingMessageId(msg);
    if (!id) return;
    if (loggedOut) return holdUntilReady(() => handleRevoke(msg));
    const event = session({ operatorWork: true });
    if (!event.isCurrent()) return;
    const chatIds = new Set();
    const addChat = (value) => {
      const idValue = serializedId(value);
      if (idValue) chatIds.add(idValue);
    };
    addChat(msg?.chatId);
    addChat(msg?.from);
    if (chatIds.size === 0 && msg && typeof msg.getChat === 'function') {
      try {
        const chat = await msg.getChat();
        addChat(chat && chat.id);
      } catch { /* chat lookup for revoke tracking is best-effort */ }
    }
    for (const revision of inFlight.values()) {
      if (revision.messageId !== id) continue;
      revision.revoked = true;
      addChat(revision.chatId);
      addChat(revision.inbound.chatId);
      addChat(revision.inbound.aliasId);
    }
    voidRevokedReview(id);
    if (deps.recentContext && typeof deps.recentContext.push === 'function') {
      const fromMe = Boolean(msg?.fromMe);
      for (const chatId of chatIds) {
        deps.recentContext.push(chatId, '', { messageId: id, fromMe });
      }
    }
  }

  transport.on('message_edit', async (msg, newBody, prevBody) => {
    try {
      return await handleEdit(msg, newBody, prevBody);
    } catch (err) {
      log.error('message edit handler failed', { error: err.message });
    }
  });

  transport.on('message_revoke', async (msg) => {
    try {
      return await handleRevoke(msg);
    } catch (err) {
      log.error('message revoke handler failed', { error: err.message });
    }
  });

  transport.on('message_create', async (msg) => {
    try {
      if (!msg.fromMe) return;
      const event = session({ operatorWork: true });
      if (!event.isCurrent()) return;
      await recordOwnMessage(msg, event);
      if (deps.operator && event.isCurrent()) await handleSelfMessage(msg, event);
    } catch (err) {
      log.error('self chat handler failed', { error: err.message });
    }
  });

  transport.on('chat_archived', async (chat, archived, wasArchived) => {
    // The bot only ever archives, so a chat leaving the archive is the user overruling it.
    if (loggedOut || selfWid(transport) !== activeAccountId) return;
    if (archived !== false || wasArchived !== true || !chat || chat.isGroup) return;
    const chatId = serializedId(chat.id);
    if (!chatId) return;
    const record = (id) => {
      for (const revision of inFlight.values()) {
        const { inbound } = revision;
        if (!revision.current() || (inbound.chatId !== id && inbound.aliasId !== id)) continue;
        if (inbound.attempt) inbound.restored = true;
        // A restore can race the next write while a fresh alias lookup is pending.
        if (inbound.aliasId) deps.userRestoredChats?.record(inbound.chatId === id ? inbound.aliasId : inbound.chatId);
      }
      deps.userRestoredChats?.record(id);
    };
    record(chatId);
    if (!deps.userRestoredChats) return;
    const event = session();
    const { alias } = await verifiedChatAlias(event.transport, chatId);
    if (alias && event.isCurrent()) record(alias);
    log.info('chat restored by user; model verdicts only alert from now on', { chatId: log.redactId(chatId) });
  });

  transport.on('vote_update', async (vote) => {
    try {
      if (!deps.operator || !deps.reviewQueue) return;
      const event = session({ operatorWork: true });
      if (event.isCurrent()) await handleVoteUpdate(vote, event);
    } catch (err) {
      log.error('vote handler failed', { error: err.message });
    }
  });

  transport.on('disconnected', (reason, lastActivityAt) => {
    if (isLogoutDisconnectReason(reason)) {
      clearSessionContextOnLogout();
      sendAlert('wa_logged_out', 'logout_disconnect');
    } else {
      generation++;
      screening.disconnect(false, lastActivityAt);
      sendAlert('wa_disconnected', 'transport_disconnected');
    }
    connected = false;
    log.warn('disconnected', { reason });
  });

  let stopped = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    try {
      clearInterval(setupReminderTimer);
    } catch (err) {
      log.warn('setup reminder timer cleanup failed', { error: err instanceof Error ? err.message : String(err) });
    }
    try {
      if (typeof stopHeartbeat === 'function') stopHeartbeat();
      else if (typeof caregiverAlert.stopHeartbeat === 'function') caregiverAlert.stopHeartbeat();
    } catch (err) {
      log.warn('heartbeat cleanup failed', { error: err instanceof Error ? err.message : String(err) });
    }
    if (qrOutPath) {
      try {
        removeQrFile(qrOutPath);
      } catch (err) {
        log.warn('QR pairing page cleanup failed', { path: qrOutPath, error: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  return { stop };
}

class StartupPreflightError extends Error {
  /**
   * @param {string} code
   * @param {string} zh
   * @param {string} en
   * @param {unknown} [cause]
   */
  constructor(code, zh, en, cause) {
    super(`[ERROR] ${zh}\n${en}`);
    this.name = 'StartupPreflightError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

function isMaskAuthError(err, detail) {
  return Boolean(err && err.status === 401) || /\b401\b|unauthori[sz]ed/i.test(detail);
}

/**
 * Fail fast before WhatsApp connects: the mask worker must be loaded and accept
 * the configured key, and review needs a real endpoint when enabled.
 * @param {{env?: NodeJS.ProcessEnv, maskClient?: any, llmReview?: any}} [options]
 */
async function runStartupPreflight({ env = process.env, maskClient, llmReview } = {}) {
  if (!maskClient || typeof maskClient.health !== 'function') {
    throw new StartupPreflightError(
      'mask_health_unavailable',
      '本機遮罩服務缺少健康檢查（health()），所以助手唔會啟動。請設定 JEVLIKE_BASE_URL 指向 python jevlike_serve.py。',
      'Local PII mask worker health check is unavailable, so the bot will not start. Set JEVLIKE_BASE_URL to python jevlike_serve.py.',
    );
  }
  let health;
  try {
    health = await maskClient.health();
  } catch (err) {
    const detail = err && err.message ? err.message : String(err);
    if (isMaskAuthError(err, detail)) {
      throw new StartupPreflightError(
        'mask_auth_failed',
        `本機遮罩服務驗證失敗（401）：JEVLIKE_API_KEY 可能同 worker 唔一致。請檢查 JEVLIKE_API_KEY 同 JEVLIKE_BASE_URL：${detail}`,
        `Local PII mask worker authentication failed (401); JEVLIKE_API_KEY likely does not match the worker. Check JEVLIKE_API_KEY and JEVLIKE_BASE_URL: ${detail}`,
        err,
      );
    }
    throw new StartupPreflightError(
      'mask_not_ready',
      `本機遮罩服務未準備好（GET /health 未回報 ok=true 同 pii_mask=true）：${detail}\n請先啟動 python jevlike_serve.py 並檢查 JEVLIKE_BASE_URL。`,
      `Local PII mask worker is not ready (GET /health did not report ok=true and pii_mask=true): ${detail}\nStart python jevlike_serve.py and check JEVLIKE_BASE_URL.`,
      err,
    );
  }
  if (!health || health.ok !== true || health.pii_mask !== true) {
    throw new StartupPreflightError(
      'mask_not_ready',
      '本機遮罩服務未準備好（GET /health 未回報 ok=true 同 pii_mask=true）。請先啟動 python jevlike_serve.py 並載入遮罩模型。',
      'Local PII mask worker is not ready (GET /health did not report ok=true and pii_mask=true). Start python jevlike_serve.py and load the PII mask model.',
    );
  }
  if (typeof maskClient.maskMessages !== 'function') {
    throw new StartupPreflightError(
      'mask_unavailable',
      '本機遮罩客戶端缺少 maskMessages()，所以助手唔會啟動。',
      'Local PII mask client has no maskMessages(), so the bot will not start.',
    );
  }
  try {
    const smoke = await maskClient.maskMessages(['ok']);
    if (!smoke || !Array.isArray(smoke.messages)) {
      throw new Error('incomplete mask');
    }
  } catch (err) {
    const detail = err && err.message ? err.message : String(err);
    if (isMaskAuthError(err, detail)) {
      throw new StartupPreflightError(
        'mask_auth_failed',
        `本機遮罩服務驗證失敗（401）：JEVLIKE_API_KEY 可能同 worker 唔一致。請設定同 worker 一樣嘅 JEVLIKE_API_KEY：${detail}`,
        `Local PII mask worker authentication failed (401); JEVLIKE_API_KEY likely does not match the worker. Set the same JEVLIKE_API_KEY as the worker: ${detail}`,
        err,
      );
    }
    throw new StartupPreflightError(
      'mask_smoke_failed',
      `本機遮罩服務快速驗證失敗，未能遮罩測試訊息：${detail}\n請檢查 JEVLIKE_BASE_URL、JEVLIKE_API_KEY 同 worker 日誌。`,
      `Local PII mask worker smoke check failed while masking a test message: ${detail}\nCheck JEVLIKE_BASE_URL, JEVLIKE_API_KEY and the worker log.`,
      err,
    );
  }

  const config = llmReview || createLlmReviewConfig(env);
  let llmUrl = '';
  if (config.enabled) {
    llmUrl = resolveChatCompletionsUrl(config.apiUrl);
    if (!llmUrl) {
      throw new StartupPreflightError(
        'llm_url_missing',
        '已開啟 AI 檢查（LLM_REVIEW_ENABLED），但未設定有效嘅 LLM_REVIEW_API_URL、OPENAI_BASE_URL 或 OPENAI_API_BASE。請設定 HTTP(S) 端點，或設 LLM_REVIEW_ENABLED=false。',
        'LLM review is enabled (LLM_REVIEW_ENABLED) but LLM_REVIEW_API_URL / OPENAI_BASE_URL / OPENAI_API_BASE is not configured. Set a valid HTTP(S) endpoint or set LLM_REVIEW_ENABLED=false.',
      );
    }
  }
  return { health, llmUrl: llmUrl || null };
}

/**
 * @typedef {Object} GracefulShutdownOptions
 * @property {{ destroy?: () => any } | null} [transport]
 * @property {{ stop?: () => void } | null} [cleanup]
 * @property {(() => void) | null} [stopWatcher]
 * @property {NodeJS.ProcessEnv} [env]
 * @property {number} [timeoutMs]
 * @property {(code: number) => void} [onExit]
 * @property {any} [stateDb]
 */

/**
 * Build an idempotent shutdown runner. Every step is individually guarded so a
 * failure in one cleanup step never skips the next.
 * @param {GracefulShutdownOptions} [options]
 * @returns {(signal?: string) => Promise<number>}
 */
function createGracefulShutdown({
  transport = null,
  cleanup = null,
  stopWatcher = null,
  env = process.env,
  timeoutMs = 5000,
  onExit,
  stateDb = null,
} = {}) {
  /** @type {Promise<number> | null} */
  let inFlight = null;
  const timeout = Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : 5000;

  return function shutdown(signal) {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      log.info('shutting down WhatsApp bot', { signal });
      try {
        cleanup?.stop?.();
      } catch (err) {
        log.warn('shutdown cleanup failed', { error: err && err.message ? err.message : String(err) });
      }
      try {
        stopWatcher?.();
      } catch (err) {
        log.warn('shutdown watcher cleanup failed', { error: err && err.message ? err.message : String(err) });
      }
      const qrOutPath = String(((env || process.env).WA_QR_OUT_PATH) || '').trim();
      if (qrOutPath) {
        try {
          removeQrFile(qrOutPath);
        } catch (err) {
          log.warn('QR pairing page cleanup failed', { path: qrOutPath, error: err && err.message ? err.message : String(err) });
        }
      }

      let code = 0;
      const destroy = transport && typeof transport.destroy === 'function'
        ? transport.destroy.bind(transport)
        : null;
      if (destroy) {
        /** @type {ReturnType<typeof setTimeout> | null} */
        let timer = null;
        try {
          await Promise.race([
            Promise.resolve().then(() => destroy()),
            new Promise((_resolve, reject) => {
              timer = setTimeout(() => reject(new Error('transport destroy timed out')), timeout);
              if (timer && typeof timer.unref === 'function') timer.unref();
            }),
          ]);
        } catch (err) {
          code = 1;
          log.warn('transport destroy failed or timed out during shutdown', {
            error: err && err.message ? err.message : String(err),
          });
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
      try {
        stateDb?.close?.();
      } catch (err) {
        log.warn('state database close failed', { error: err && err.message ? err.message : String(err) });
      }
      try {
        onExit?.(code);
      } catch (err) {
        log.warn('shutdown exit handler failed', { error: err && err.message ? err.message : String(err) });
      }
      return code;
    })();
    return inFlight;
  };
}

/**
 * @param {{env?: NodeJS.ProcessEnv, maskClient?: any, llmReview?: any, caregiverAlert?: any, stateDb?: any, stateDbPath?: string, preflight?: Function, transport?: BotTransport, signalTarget?: any, installSignalHandlers?: boolean, stopWatcher?: () => void, shutdownTimeoutMs?: number, onExit?: (code: number) => void}} [options]
 * @returns {Promise<void>}
 */
async function main(options = {}) {
  const env = options.env || process.env;
  const inboundMaxConcurrency = resolveInboundMaxConcurrency(env);
  const maskClient = options.maskClient || createMaskClient(env);
  const llmReview = options.llmReview || createLlmReviewConfig(env);
  const preflight = options.preflight || runStartupPreflight;
  await preflight({ env, maskClient, llmReview });
  const contextOn = contextLlmEnabled(env);
  const pacer = createActionPacer({ env });
  const contextMessages = contextLlmMessageLimit(env);
  const caregiverAlert = options.caregiverAlert || createCaregiverAlert({ env });
  const onCorrupt = (reason) => {
    try {
      void Promise.resolve(caregiverAlert.notify?.('state_corrupt', reason)).catch(() => {});
    } catch { /* alert delivery failures must not break storage */ }
  };
  const stateDb = options.stateDb || openStateDb(
    options.stateDbPath || defaultBotStateDbPath(env),
    { env, onCorrupt },
  );

  /** @type {{ stop?: () => void } | null} */
  let cleanup = null;
  let removeSignalListeners = () => {};
  const stopWatcher = options.stopWatcher || stopMaliciousHostsWatcher;
  try {
    migrateLegacyStateFiles(stateDb, { env, onCorrupt });
    const recentContext = createRecentContext({
      limit: contextMessages,
      receiptLimit: receiptContextTurnsFromEnv(env),
      stateDb,
      env,
      onCorrupt,
    });
    const operator = createOperatorState({ env, stateDb, onCorrupt });
    const reviewQueue = createReviewQueue({ env, stateDb, onCorrupt });
    const llmCooldownStore = createLlmReviewCooldownStore({
      stateDb,
      env,
      onCorrupt,
    });
    const botContactNames = createBotContactNames({
      stateDb,
      onCorrupt,
    });
    const userRestoredChats = createUserRestoredChats({
      stateDb,
      onCorrupt,
    });
    const transport = options.transport || createWhatsAppTransport({ env, stateDb });

    try {
      const hosts = loadMaliciousHosts();
      startMaliciousHostsWatcher({
        onReload: (reloaded) => {
          log.info('malicious hosts reloaded', { count: reloaded.length });
        },
        onError: (err) => {
          log.warn('malicious hosts reload failed; keeping previous list', {
            error: err.message,
          });
        },
      });
      log.info('malicious hosts loaded', { count: hosts.length });
    } catch (err) {
      log.error('malicious hosts load failed', { error: err.message });
      process.exit(1);
    }

    log.info('starting WhatsApp scam-risk bot (mask + LLM primary, malicious-host block)', {
      waTransport: transport.name,
      maskWorker: maskClient.baseURL,
      waActionGapMs: pacer.gapMs,
      inboundMaxConcurrency,
      llmReviewEnabled: Boolean(llmReview.enabled),
      llmReviewModel: llmReview.enabled ? llmReview.model : null,
      contextLlmEnabled: contextOn,
      contextLlmMessages: contextOn ? contextMessages : 0,
      operatorMode: operator.mode(),
      operatorPaused: Boolean(operator.paused?.()),
      operatorSetup: operator.needsSetup(),
      caregiverWebhook: caregiverAlert.config.webhookEnabled,
      heartbeat: caregiverAlert.config.heartbeatEnabled,
    });

    cleanup = attachHandlers(transport, {
      env,
      maskClient,
      llmReview,
      pacer,
      recentContext,
      operator,
      reviewQueue,
      llmCooldownStore,
      botContactNames,
      userRestoredChats,
      caregiverAlert,
      stateDb,
    });

    const shouldInstallHandlers =
      options.installSignalHandlers ?? (options.signalTarget ? true : require.main === module);
    const signalTarget = shouldInstallHandlers ? (options.signalTarget || process) : null;
    if (signalTarget) {
      const defaultOnExit = signalTarget === process ? (code) => process.exit(code) : undefined;
      const exitHandler = options.onExit || defaultOnExit;
      const shutdown = createGracefulShutdown({
        transport,
        cleanup,
        stopWatcher,
        stateDb,
        env,
        timeoutMs: options.shutdownTimeoutMs,
        onExit: (code) => {
          removeSignalListeners();
          if (typeof exitHandler === 'function') exitHandler(code);
        },
      });
      const onTerm = () => {
        void shutdown('SIGTERM');
      };
      const onInt = () => {
        void shutdown('SIGINT');
      };
      removeSignalListeners = () => {
        const off = typeof signalTarget.off === 'function'
          ? signalTarget.off.bind(signalTarget)
          : typeof signalTarget.removeListener === 'function'
            ? signalTarget.removeListener.bind(signalTarget)
            : null;
        if (!off) return;
        off('SIGTERM', onTerm);
        off('SIGINT', onInt);
      };
      signalTarget.on('SIGTERM', onTerm);
      signalTarget.on('SIGINT', onInt);
    }

    await transport.initialize();
  } catch (err) {
    removeSignalListeners();
    try {
      cleanup?.stop?.();
    } catch (cleanupErr) {
      log.warn('startup cleanup failed', {
        error: cleanupErr && cleanupErr.message ? cleanupErr.message : String(cleanupErr),
      });
    }
    try {
      stopWatcher?.();
    } catch (watcherErr) {
      log.warn('startup watcher cleanup failed', {
        error: watcherErr && watcherErr.message ? watcherErr.message : String(watcherErr),
      });
    }
    try {
      stateDb?.close?.();
    } catch (closeErr) {
      log.warn('state database close failed', {
        error: closeErr && closeErr.message ? closeErr.message : String(closeErr),
      });
    }
    throw err;
  }
}

module.exports = {
  createMaskClient,
  createWhatsAppTransport,
  createGracefulShutdown,
  StartupPreflightError,
  runStartupPreflight,
  handleWaMessage,
  attachHandlers,
  main,
  resolveInboundMaxConcurrency,
  createConcurrencyLimiter,
  DEFAULT_INBOUND_MAX_CONCURRENCY,
};

if (require.main === module) {
  main().catch((err) => {
    if (err && (err.name === 'StartupPreflightError' || /^\[ERROR\]/.test(String(err.message || '')))) {
      console.error(err.message);
    } else {
      log.error('fatal', { error: err.message });
    }
    process.exit(1);
  });
}
