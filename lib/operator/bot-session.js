'use strict';

const log = require('../core/log');
const { sendBotText } = require('../core/bot-message');
const { removeQrFile } = require('../clients/qr-pairing');
const { createCaregiverAlert } = require('../clients/caregiver-alert');
const { createInboundDecisions, EFFECTS } = require('../store/inbound-decisions');
const { setAccountOnStores } = require('../store/account');
const { createScreeningStatus } = require('./screening-status');
const { deliverInboundRecovery } = require('./inbound-recovery');
const { messageIdOf } = require('./self-chat');
const {
  selfWid,
  recoverGuidedActions,
  sendSetupPoll,
  sendSetupReminderIfDue,
  resendReviewPolls,
  sendReviewRemindersIfDue,
} = require('./handlers');
const { resolveInboundMaxConcurrency, createConcurrencyLimiter } = require('./bot-concurrency');
const { handleWaMessage, incomingMessageId } = require('./bot-message-handler');
const { registerBotEvents } = require('./bot-events');

/** @typedef {import('./flow-types').BotTransport} BotTransport */
/** @typedef {import('./flow-types').BotDeps} BotDeps */
/** @typedef {import('./flow-types').BotReviewQueue} BotReviewQueue */
/** @typedef {import('./flow-types').WhatsAppMessage} WhatsAppMessage */
/** @typedef {import('./flow-types').BotDeps & {transport: BotTransport, heldFor?: (pollId: string) => string | false | undefined}} HandleWaOptions */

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
  /** @type {(id: string|null, inProgress: boolean) => boolean} */
  let voidEditedReview = () => false;
  let generation = 0;
  const initialOwner = selfWid(transport);
  let loggedOut = !initialOwner;
  let stopped = false;
  let activeSessionId = transport.getSessionId?.();
  let activeStoreId = transport.getStoreId?.();
  // A link may span multiple transport sessions, but never a logout, owner/store
  // switch or unexplained session rotation, even if the original owner returns.
  let linkGeneration = 0;
  /** @type {Promise<void>|null} */
  let reconnecting = null;
  let wake = () => {};

  function beginReconnect() {
    generation++;
    reconnecting ??= new Promise((resolve) => { wake = resolve; });
  }

  function endReconnect(sameOwner = false) {
    const store = transport.getStoreId?.();
    const unannounced = !reconnecting && activeSessionId !== transport.getSessionId?.();
    if (!sameOwner || store !== activeStoreId || unannounced) linkGeneration++;
    activeStoreId = store;
    reconnecting = null;
    wake();
  }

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
  /** @param {{ operatorWork?: boolean, inbound?: import('../store/inbound-decisions').InboundDecision }} [options] */
  function session({ operatorWork = false, inbound } = {}) {
    const owner = selfWid(transport);
    const sessionId = transport.getSessionId?.();
    const started = generation;
    const startedLink = linkGeneration;
    const sameLink = () => Boolean(owner) && !stopped && !loggedOut && startedLink === linkGeneration &&
      owner === activeAccountId && selfWid(transport) === owner && activeStoreId === transport.getStoreId?.();
    const current = () => sameLink() && generation === started && transport.getSessionId?.() === sessionId;
    const canResume = () => Boolean(activeStoreId) && sameLink() && generation !== started;
    let attemptedSend = false;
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
          // Guided warnings and polls are writes too, even if their replies are lost.
          if (inbound && (key === 'sendText' || key === 'sendPoll' || key === 'forwardMessage')) attemptedSend = true;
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
      canResume,
      writeAttempted: () => attemptedSend || Boolean(inbound?.attempt),
      /** @param {string} pollId */
      heldFor: (pollId) => {
        // A temporary disconnect does not erase the poll store like a logout does.
        if (pollId && canResume()) {
          latePolls.delete(pollId);
          return false;
        }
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
    const startDecision = () => decisions.start({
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
    let inbound = startDecision();
    const source = id && inbound.source;
    // An optional explanation can still be running after the review is complete.
    const previous = source && inFlight.get(source);
    const prior = previous?.pending ? previous : null;
    if (prior && prior.key === inbound.key && (prior.current() || prior.canResume())) return prior.pending;
    if (inbound.replay) return recoverInterrupted(inbound.key);
    if (options) {
      // Retire a stale poll before any asynchronous lookup. If this exact edit
      // was already handled for the open card, keep that card while verifying
      // the alternate ID. Only the verified mapping can deduplicate the event.
      if (!inbound.reviewedEdit()) options.bypassLlmCooldown = voidEditedReview(id, Boolean(prior));
    }
    let event = session({ inbound });
    const revision = {
      inbound, key: inbound.key, current: event.isCurrent, canResume: event.canResume,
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
        for (;;) {
          // Never renew a stale write guard. Each attempt captures its own session.
          const attempt = event;
          const isCurrent = () => attempt.isCurrent() && !isEdited();
          let result;
          try {
            if (isCurrent()) {
              result = await inboundLimit.run(() => isCurrent() ? handleWaMessage(msg, {
                ...attempt, ...options, isCurrent, isEdited, isRevoked, waitTurn: () => before,
                // A pre-send disconnect can still invalidate a guided review.
                releaseTurn: () => { if (attempt.writeAttempted() || isEdited()) releaseTurn(); },
              }) : null);
            }
          } catch (err) {
            if (attempt.isCurrent()) throw err;
          }
          if (attempt.isCurrent() || result?.ignored) return result;
          if (attempt.writeAttempted()) {
            // Retire an uncertain warning even under a new journal ID. Automatic
            // effects have their own pending receipt for recovery, never replay.
            if (source && !inbound.attempt && !inbound.duplicate()) decisions.complete(inbound.key, inbound.aliasKey, source);
            return { ...result, skipped: 'replay_gap' };
          }
          // Keep this chat's turn and cursor reservation, not a global worker slot.
          while (!isEdited() && attempt.canResume() && reconnecting) await reconnecting;
          if (isEdited()) return result;
          if (!connected || !attempt.canResume()) return { skipped: 'replay_gap' };
          inbound = startDecision();
          if (inbound.replay) return recoverInterrupted(inbound.key);
          event = session({ inbound });
          revision.inbound = inbound;
          revision.current = event.isCurrent;
          revision.canResume = event.canResume;
          if (source) activeRevisions.set(inbound.key, event.isCurrent);
        }
      })();
      const result = await revision.pending;
      releaseTurn();
      explanation = result?.explanation;
      inbound.finish(result, event.isCurrent() && !isEdited());
      if (!inbound.writable && accountId && event.isCurrent() && result && !result.ignored) {
        const status = session();
        await deps.pacer.exclusive(() => sendBotText(status.transport, accountId,
          '我暫時記唔低處理結果。請檢查 WhatsApp 入面嘅對話。'));
      }
      if (event.isCurrent() && !isEdited()) await screening.flush();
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
    endReconnect();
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


  const eventCtx = {
    transport,
    get deps() {
      return deps;
    },
    screening,
    decisions,
    caregiverAlert,
    qrOutPath,
    accountScopedStores,
    inFlight,
    heldBeforeReady,
    sendAlert,
    session,
    beginReconnect,
    endReconnect,
    holdUntilReady,
    recoverInterrupted,
    handleCurrent,
    clearSessionContextOnLogout,
    clearPendingSetupPoll,
    runOperatorSetup,
    releaseReviewCards,
    holdReviewCards,
    get connected() {
      return connected;
    },
    set connected(value) {
      connected = value;
    },
    get loggedOut() {
      return loggedOut;
    },
    set loggedOut(value) {
      loggedOut = value;
    },
    get generation() {
      return generation;
    },
    set generation(value) {
      generation = value;
    },
    get activeSessionId() {
      return activeSessionId;
    },
    set activeSessionId(value) {
      activeSessionId = value;
    },
    get activeAccountId() {
      return activeAccountId;
    },
    set activeAccountId(value) {
      activeAccountId = value;
    },
    get missedBeforeReady() {
      return missedBeforeReady;
    },
    set missedBeforeReady(value) {
      missedBeforeReady = value;
    },
  };

  ({ voidEditedReview } = registerBotEvents(eventCtx));

  function stop() {
    if (stopped) return;
    stopped = true;
    endReconnect();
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

module.exports = {
  attachHandlers,
};
