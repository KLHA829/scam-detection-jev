'use strict';

const { shouldIgnoreMessage } = require('../core/filters');
const {
  feedHostHitsInText,
  heuristicEnabled,
  isCuratedMaliciousHit,
  matchObviousScam,
  shortLinkHitInText,
} = require('./link-rules');
const {
  llmReviewEnabled,
  shouldTriggerLlmReview,
  reviewRedactedMessage,
  mergeLlmDecision,
} = require('./llm-review');
const {
  contextLlmEnabled,
  contextLlmMessageLimit,
  applyContextLlmDecision,
  clearsPitchLabel,
  reviewOpeningMessages,
  maskMessagesForLlm,
} = require('./context-llm');
const { receiptContextTurnsFromEnv } = require('./review-guide');
const { truncateInboundText } = require('./inbound-text');
const { applyBlockPolicy, savedContactStatus, pitchLabelEnabled, SUSPICIOUS_PITCH_CONTACT_NAME } = require('../core/block-policy');
const { appendBlockRecord, defaultBlockLogPath } = require('../store/block-log');
const { randomUUID } = require('node:crypto');
const {
  isChatLlmCooldownActive,
  recordChatLlmReviewSuccess,
} = require('../store/llm-review-cooldown');
const log = require('../core/log');

/**
 * @typedef {Object} LlmTrigger
 * @property {boolean} trigger
 * @property {string[]} reasons
 * @property {string|null} [skipped]
 */

/**
 * @typedef {Object} WhatsAppActionOutcome
 * @property {boolean} blocked
 * @property {boolean} archived
 * @property {boolean} renamed
 * @property {string} [blockId]
 */

/**
 * @typedef {Object} WhatsAppWriteResult
 * @property {import('../core/types').IncomingDecision} decision
 * @property {boolean|null|undefined} savedContact
 * @property {boolean} defer
 * @property {WhatsAppActionOutcome|null} outcome
 */

/**
 * @typedef {Object} ExecuteWhatsAppWriteInput
 * @property {import('../core/types').IncomingMessageInput} input
 * @property {import('../core/types').IncomingMessageDeps} deps
 * @property {import('../core/types').IncomingDecision} decision
 * @property {string} chatId
 * @property {string|null} formattedNumber
 * @property {boolean|null|undefined} savedContact
 * @property {((reason?: string|null) => Promise<any>)|undefined} archiveChat
 * @property {() => boolean} isCurrent
 * @property {() => boolean} [mustDefer]
 */

/**
 * @typedef {Object} ContactLabelOutcome
 * @property {boolean} [labelled]
 * @property {boolean} [cleared]
 * @property {string} [error]
 * @property {string} [skipped]
 */

/**
 * @typedef {Object} BlockContactOutcome
 * @property {boolean} [renamed]
 * @property {string} [blockId]
 * @property {boolean} [blocked]
 * @property {boolean} [muted]
 * @property {string[]} [errors]
 * @property {string} [skipped]
 */

const inflight = new Map();
/** @type {number} */
const REVIEW_MESSAGE_CAP = 10;
const SAFE_FAILURE_CODE_RE = /^[a-z0-9_:-]{1,64}$/;

/**
 * Never log free-form model reason text: it can echo unmasked PII. For failed
 * reviews keep only an internal static failure code so outages stay diagnosable.
 * @param {{ ok?: boolean, reason?: unknown } | null | undefined} review
 * @returns {Record<string, string | boolean>}
 */
function reviewLogFields(review) {
  if (!review) return {};
  if (review.ok === true) return { hasReason: Boolean(review.reason) };
  const reason = typeof review.reason === 'string' ? review.reason : '';
  return SAFE_FAILURE_CODE_RE.test(reason) ? { failureCode: reason } : {};
}

/**
 * @param {any} recentContext
 * @param {string} chatId
 * @param {string|undefined} currentBody
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string[]}
 */
function inboundReviewBodies(recentContext, chatId, currentBody, env = process.env) {
  const limit = Math.min(REVIEW_MESSAGE_CAP, receiptContextTurnsFromEnv(env));
  if (recentContext && typeof recentContext.recent === 'function') {
    const turns = typeof recentContext.receiptRecent === 'function'
      ? recentContext.receiptRecent(chatId)
      : recentContext.recent(chatId).filter((turn) => !turn.fromMe);
    const bodies = turns
      .filter((turn) => !turn.fromMe)
      .map((turn) => truncateInboundText(String(turn.body || '').trim(), { env }))
      .filter(Boolean);
    if (bodies.length) return bodies.slice(-limit);
  }
  const single = truncateInboundText(String(currentBody || '').trim(), { env });
  return single ? [single] : [];
}

/**
 * @param {string|null|undefined} chatId
 * @param {() => Promise<any>} fn
 * @returns {Promise<any>}
 */
function withChatLock(chatId, fn) {
  const key = chatId || '_';
  const prev = inflight.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  const cleanup = () => {
    if (inflight.get(key) === settled) inflight.delete(key);
  };
  const settled = next.then(cleanup, cleanup);
  inflight.set(key, settled);
  return next;
}

/**
 * @param {import('../core/types').IncomingMessageInput} input
 * @param {import('../core/types').IncomingMessageDeps} deps
 * @returns {Promise<any>}
 */
async function processIncomingMessage(input, deps) {
  const {
    fromMe,
    isGroup,
    isChannel,
    type,
    isMe,
    body,
    chatId,
    savedContact,
    messageId,
  } = input;

  const ignored = shouldIgnoreMessage({
    fromMe,
    isGroup,
    isChannel,
    type,
    isMe,
    chatId,
    from: input.from,
  });
  if (ignored.ignore) {
    log.info(`skip message (${ignored.reason})`, { chatId: log.redactId(chatId) });
    return { ignored: true, reason: ignored.reason };
  }
  if (!chatId) {
    log.info('skip message (no_chat_id)');
    return { ignored: true, reason: 'no_chat_id' };
  }

  return withChatLock(chatId, () =>
    runIncomingMessage(input, deps, { body, chatId, savedContact, messageId }),
  );
}

/**
 * @param {boolean|null|undefined} savedContact
 * @param {any} recentContext
 * @param {string} chatId
 * @param {Array<{fromMe?: boolean, body?: string}>} turns
 * @returns {boolean}
 */
function isFirstContact(savedContact, recentContext, chatId, turns) {
  if (savedContact !== false) return false;
  return recentContext ? recentContext.firstContact(chatId) : turns.length === 1;
}

/**
 * @param {{type?: string, isGroup?: boolean, isChannel?: boolean, chatId?: string, body?: string, messageId?: string|null, editedFrom?: string|null}} msg
 * @param {Pick<import('../core/types').IncomingMessageDeps, 'recentContext'>} [deps]
 * @returns {boolean}
 */
function recordOutgoingMessage({ type, isGroup, isChannel, chatId, body, messageId, editedFrom }, deps = {}) {
  if (!deps.recentContext) return false;
  if (shouldIgnoreMessage({ type, isGroup, isChannel, chatId }).ignore) return false;
  deps.recentContext.push(chatId, body, { messageId, replaces: editedFrom, fromMe: true });
  return true;
}

/**
 * @template T
 * @param {import('../core/types').IncomingMessageDeps} deps
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function runExclusive(deps, fn) {
  if (typeof deps.exclusive !== 'function') return fn();
  /** @type {T|undefined} */
  let result;
  await deps.exclusive(async () => {
    result = await fn();
    return result;
  });
  return /** @type {T} */ (result);
}

/**
 * @param {ExecuteWhatsAppWriteInput} writeInput
 * @returns {Promise<WhatsAppWriteResult>}
 */
async function executeWhatsAppWrite({
  input,
  deps,
  decision,
  chatId,
  formattedNumber,
  savedContact,
  archiveChat,
  isCurrent,
  mustDefer = () => false,
}) {
  let writeDecision = decision;
  let writeSavedContact = savedContact;
  let defer = false;
  /** @type {WhatsAppActionOutcome|null} */
  let outcome = null;
  if (!isCurrent()) return { decision: writeDecision, savedContact: writeSavedContact, defer, outcome };
  if (mustDefer()) return { decision: writeDecision, savedContact: writeSavedContact, defer: true, outcome };
  if (writeDecision.action !== 'block' && writeDecision.action !== 'archive') {
    return { decision: writeDecision, savedContact: writeSavedContact, defer, outcome };
  }

  /** @type {BlockContactOutcome|null} */
  let blockResult = null;
  if (writeDecision.action === 'block' && typeof deps.blockContact === 'function') {
    try {
      blockResult = await deps.blockContact({
        contactName: writeDecision.contactName,
        digits: formattedNumber,
        blockReason: writeDecision.blockReason,
        archiveReason: writeDecision.archiveReason,
        chatId,
        canWrite: () => !mustDefer(),
      });
      if (blockResult && blockResult.skipped === 'stale') {
        return { decision: writeDecision, savedContact: writeSavedContact, defer: isCurrent(), outcome };
      }
      if (blockResult && blockResult.skipped === 'contact_not_unsaved') {
        writeDecision = /** @type {import('../core/types').IncomingDecision} */ ({ action: 'archive', archiveReason: writeDecision.archiveReason });
      }
    } catch (err) {
      blockResult = {
        renamed: false,
        blocked: false,
        muted: false,
        errors: [`block:${err && err.message ? err.message : String(err)}`],
      };
      log.error('block contact failed', { chatId: log.redactId(chatId), error: err.message });
    }
  }

  let archived = false;
  /** @type {any} */
  let archiveError = null;
  if (typeof archiveChat === 'function') {
    try {
      if (typeof deps.pauseAction === 'function') await deps.pauseAction();
      let canArchive = true;
      if (typeof deps.refreshContact === 'function') {
        const live = await deps.refreshContact().catch(() => null);
        // A name written by this bot (this block, or an earlier block or pitch label) is not a contact saved by the operator.
        const liveStatus = savedContactStatus(live, deps.botContactNames);
        canArchive = liveStatus === false ||
          (live?.contactsSynced !== false && live?.isMyContact === true && blockResult?.renamed === true &&
            live.name === writeDecision.contactName);
        if (!canArchive) {
          writeSavedContact = liveStatus;
          if (!blockResult?.blocked) {
            writeDecision = /** @type {import('../core/types').IncomingDecision} */ ({ action: 'archive', archiveReason: writeDecision.archiveReason });
            defer = true;
            return { decision: writeDecision, savedContact: writeSavedContact, defer, outcome };
          }
        }
      }
      if (canArchive && isCurrent() && !blockResult?.blocked && mustDefer()) {
        defer = true;
        return { decision: writeDecision, savedContact: writeSavedContact, defer, outcome };
      }
      if (canArchive && isCurrent() && !mustDefer()) {
        await archiveChat(writeDecision.archiveReason);
        archived = true;
      }
    } catch (err) {
      archiveError = err;
      log.error('archive failed', { chatId: log.redactId(chatId), error: err.message });
    }
  }

  let blockId;
  if (writeDecision.action === 'block') {
    const record = {
      blockId: randomUUID(),
      at: new Date().toISOString(),
      ...(typeof deps.accountId === 'string' && deps.accountId ? { accountId: deps.accountId } : {}),
      ...(deps.inboundKey ? { inboundKey: deps.inboundKey } : {}),
      chatId,
      digits: formattedNumber,
      pushName: input.pushName || input.contactName || null,
      archiveReason: writeDecision.archiveReason,
      blockReason: writeDecision.blockReason,
      heuristicId: writeDecision.heuristicId || null,
      contactName: writeDecision.contactName,
      savedContact: writeSavedContact ?? null,
      renamed: Boolean(blockResult && blockResult.renamed),
      blocked: Boolean(blockResult && blockResult.blocked),
      muted: Boolean(blockResult && blockResult.muted),
      archived,
      errors: [
        ...((blockResult && blockResult.errors) || []),
        ...(archiveError
          ? [`archive:${archiveError.message ? archiveError.message : String(archiveError)}`]
          : []),
      ],
    };
    try {
      if (typeof deps.recordBlock === 'function') {
        await deps.recordBlock(record);
      } else {
        appendBlockRecord(record, deps.stateDb || defaultBlockLogPath(deps.env || process.env), {
          env: deps.env || process.env,
        });
      }
      blockId = record.blockId;
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      record.errors.push(`log:${message}`);
      log.error('block log failed', { chatId: log.redactId(chatId), error: message });
    }
    const blockLog = record.blocked ? log.ok : log.warn;
    blockLog(
      record.blocked
        ? `blocked contact (${writeDecision.blockReason})`
        : `block incomplete (${writeDecision.blockReason})`,
      {
        chatId: log.redactId(chatId),
        contactId: log.redactId(formattedNumber),
        renamed: record.renamed,
        blocked: record.blocked,
        muted: record.muted,
      },
    );
  } else if (archived) {
    log.ok(`archived chat (${writeDecision.archiveReason})`, { chatId: log.redactId(chatId) });
  }

  outcome = {
    ...(blockId ? { blockId } : {}),
    blocked: Boolean(blockResult && blockResult.blocked),
    archived,
    renamed: Boolean(blockResult && blockResult.renamed),
  };
  return { decision: writeDecision, savedContact: writeSavedContact, defer, outcome };
}

/**
 * @param {{deps: import('../core/types').IncomingMessageDeps, decision: import('../core/types').IncomingDecision, chatId: string, formattedNumber: string|null, isCurrent: () => boolean}} labelInput
 * @returns {Promise<ContactLabelOutcome|null>}
 */
async function executeContactLabel({ deps, decision, chatId, formattedNumber, isCurrent }) {
  if (!isCurrent() || typeof deps.labelContact !== 'function') return null;
  let labelOutcome;
  try {
    labelOutcome = await deps.labelContact({
      digits: formattedNumber,
      contactName: decision.contactName,
      chatId,
      canWrite: isCurrent,
    });
  } catch (err) {
    labelOutcome = { labelled: false, error: err && err.message ? err.message : String(err) };
    log.error('label contact failed', { chatId: log.redactId(chatId), error: labelOutcome.error });
  }
  if (labelOutcome && labelOutcome.labelled) {
    log.ok(`labelled contact (${decision.labelReason})`, { chatId: log.redactId(chatId) });
  }
  return labelOutcome;
}

/**
 * @param {{deps: import('../core/types').IncomingMessageDeps, chatId: string, formattedNumber: string|null, isCurrent: () => boolean}} clearInput
 * @returns {Promise<ContactLabelOutcome|null>}
 */
async function executeClearContactLabel({ deps, chatId, formattedNumber, isCurrent }) {
  if (!isCurrent() || typeof deps.clearContactLabel !== 'function') return null;
  let clearOutcome;
  try {
    clearOutcome = await deps.clearContactLabel({
      digits: formattedNumber,
      contactName: SUSPICIOUS_PITCH_CONTACT_NAME,
      chatId,
      canWrite: isCurrent,
    });
  } catch (err) {
    clearOutcome = { cleared: false, error: err && err.message ? err.message : String(err) };
    log.error('clear contact label failed', { chatId: log.redactId(chatId), error: clearOutcome.error });
  }
  if (clearOutcome && clearOutcome.cleared) {
    log.ok('cleared contact label (context_llm_no_action)', { chatId: log.redactId(chatId) });
  }
  return clearOutcome;
}

/**
 * @param {import('../core/types').IncomingMessageInput} input
 * @param {import('../core/types').IncomingMessageDeps} deps
 * @param {{body?: string, chatId: string, savedContact: boolean|null|undefined, messageId?: string|null}} context
 * @returns {Promise<any>}
 */
async function runIncomingMessage(input, deps = {}, { body, chatId, savedContact, messageId }) {
  const env = deps.env || process.env;
  const { resolveNumber, archiveChat, maskClient, isCurrent = () => true } = deps;
  const resolved = resolveNumber
    ? await resolveNumber()
    : { digits: null, unresolvedLid: false, source: 'wid' };
  if (!isCurrent()) return null;

  const formattedNumber = resolved.unresolvedLid ? null : resolved.digits || null;
  if (resolved.unresolvedLid) {
    log.warn('unresolved @lid; LID digits are not a phone number', { chatId: log.redactId(chatId) });
  }

  const trimmedBody = String(body || '').trim();
  const maskBody = truncateInboundText(trimmedBody, { env });
  const currentHeuristic = matchObviousScam(trimmedBody, env);
  const curatedHit = isCuratedMaliciousHit(currentHeuristic);
  let currentFeedHit = false;
  try {
    currentFeedHit = heuristicEnabled(env) && Boolean(feedHostHitsInText(trimmedBody));
  } catch { /* feed heuristic failure means no feed hit */ }

  const contextOn =
    (deps.contextLlm && deps.contextLlm.enabled != null
      ? Boolean(deps.contextLlm.enabled)
      : contextLlmEnabled(env));
  if (deps.recentContext) {
    deps.recentContext.push(chatId, maskBody, { messageId, replaces: deps.editedFrom });
  }

  const heuristic = currentHeuristic;
  const llmOpts = deps.llmReview || null;
  const llmOn =
    llmOpts && llmOpts.enabled != null
      ? Boolean(llmOpts.enabled)
      : llmReviewEnabled(env);

  log.scan('message inbound', {
    chatId: log.redactId(chatId),
    heuristic: heuristic.hit ? heuristic.id : null,
    digits: log.redactId(formattedNumber),
    savedContact: Boolean(savedContact),
    llmOn,
    contextOn,
  });

  let decision = /** @type {import('../core/types').IncomingDecision} */ ({ action: 'ignore', archiveReason: null });
  // A chat the user moved out of the archive is protected from ordinary model verdicts like a saved contact.
  // A corrupt/unreadable restored-chats file is unknown state: treat every chat as protected.
  const modelSavedContact =
    input.userRestoredDegraded === true || (input.userRestored === true && !curatedHit)
      ? true
      : savedContact;

  /** @type {LlmTrigger} */
  let llmTrigger;
  /** @type {import('../core/types').LlmReviewResult|import('../core/types').ContextLlmResult|null} */
  let llmReview = null;
  let clearLabel = false;
  /** @type {import('../core/types').MaskedText|null} */
  let redacted = null;
  const llmCooldownStore = deps.llmCooldownStore;
  const llmCooldownActive = () =>
    !deps.bypassLlmCooldown &&
    !curatedHit &&
    isChatLlmCooldownActive(chatId, env, { store: llmCooldownStore });

  const skipEmptyBody = !trimmedBody && (!contextOn || !deps.editedFrom);
  const contextTurns = () => (deps.recentContext
    ? deps.recentContext.recent(chatId)
    : [{ fromMe: false, body: maskBody }]).slice(-contextLlmMessageLimit(env));
  let cachedContextTurns;
  const getContextTurns = () => {
    if (cachedContextTurns === undefined) cachedContextTurns = contextTurns();
    return cachedContextTurns;
  };
  if (!llmOn) {
    llmTrigger = shouldTriggerLlmReview({ env, enabled: false });
  } else if (skipEmptyBody) {
    llmTrigger = {
      trigger: false,
      reasons: [],
      skipped: 'empty_body',
    };
  } else if (contextOn && getContextTurns().length > 0 &&
    !getContextTurns().some((turn) => !turn.fromMe && String(turn.body || '').trim())) {
    // Removing the sender's last text leaves only the user's own words, which are not a verdict on the sender.
    llmTrigger = { trigger: false, reasons: [], skipped: 'no_inbound' };
    log.info('context llm skipped', { chatId: log.redactId(chatId), skipped: 'no_inbound' });
  } else if (contextOn) {
    if (llmCooldownActive()) {
      llmTrigger = {
        trigger: false,
        reasons: [],
        skipped: 'cooldown',
      };
      log.info('context llm skipped', { chatId: log.redactId(chatId), skipped: 'cooldown' });
    } else {
      const turns = getContextTurns();
      // Restored-chat protection defers writes but never changes who counts as a first contact.
      const firstContact = isFirstContact(savedContact, deps.recentContext, chatId, turns);
      const reviewed = await reviewOpeningMessages({
        turns,
        maskClient,
        maskCache: deps.recentContext ? deps.recentContext.maskCache(chatId) : null,
        llmOptions: { ...(llmOpts || {}), ...(deps.contextLlm || {}), enabled: true },
        heuristic: currentHeuristic,
        feedHit: currentFeedHit,
        chatId,
        savedContact,
        firstContact,
        isForwarded: input.isForwarded === true,
        localEvidenceStores: deps.localEvidenceStores || null,
        env,
      });
      llmTrigger = reviewed.trigger;
      /** @type {import('../core/types').ContextLlmResult|null} */
      const contextReview = reviewed.llmReview;
      llmReview = contextReview;
      redacted = reviewed.redacted;
      if (llmTrigger.trigger) {
        log.scan('context llm', {
          chatId: log.redactId(chatId),
          messages: turns.length,
          action: contextReview && contextReview.action,
          ok: contextReview && contextReview.ok,
          ...reviewLogFields(contextReview),
        });
      } else if (llmTrigger.skipped) {
        log.info('context llm skipped', { chatId: log.redactId(chatId), skipped: llmTrigger.skipped });
      }
      decision = applyContextLlmDecision(decision, llmReview, {
        savedContact: modelSavedContact,
        firstContact,
        heuristic: currentHeuristic,
        env,
      });
      clearLabel = decision.action === 'ignore' && clearsPitchLabel(llmReview, { savedContact, env });
    }
  } else {
    const triggerOptions = { env, enabled: llmOn };
    llmTrigger = shouldTriggerLlmReview(triggerOptions);

    if (llmTrigger.trigger && llmCooldownActive()) {
      llmTrigger = {
        trigger: false,
        reasons: llmTrigger.reasons,
        skipped: 'cooldown',
      };
      log.info('llm review skipped', { chatId: log.redactId(chatId), skipped: 'cooldown' });
    }

    if (llmTrigger.trigger) {
      let maskedText = null;
      const source = maskBody;
      if (!maskClient || typeof maskClient.maskMessages !== 'function') {
        llmTrigger = {
          trigger: false,
          reasons: llmTrigger.reasons,
          skipped: 'mask_unavailable',
        };
        log.info('llm review skipped', { chatId: log.redactId(chatId), skipped: 'mask_unavailable' });
      } else {
        try {
          const maskResult = await maskClient.maskMessages([source]);
          maskedText = maskMessagesForLlm([source], maskResult, undefined, { env })[0];
        } catch (err) {
          llmTrigger = {
            trigger: false,
            reasons: llmTrigger.reasons,
            skipped: 'mask_failed',
          };
          log.info('llm review skipped', {
            chatId: log.redactId(chatId),
            skipped: 'mask_failed',
            error: err && err.message ? err.message : String(err),
          });
        }
      }
      if (maskedText == null || !llmTrigger.trigger) {
        llmReview = null;
      } else {
        redacted = maskedText;
        log.scan('llm review (masked only)', {
          chatId: log.redactId(chatId),
          reasons: llmTrigger.reasons,
          redactedChars: String(maskedText).length,
        });
        let shortLinkHit;
        try {
          shortLinkHit = heuristicEnabled(env) && shortLinkHitInText(source);
        } catch {
          shortLinkHit = false;
        }
        /** @type {import('../core/types').LlmReviewResult} */
        const singleReview = await reviewRedactedMessage(redacted, {
          ...llmOpts,
          heuristic: currentHeuristic,
          enabled: true,
          feedHit: currentFeedHit,
          shortLinkHit,
          env,
        });
        llmReview = singleReview;
        const prior = decision;
        decision = mergeLlmDecision(decision, singleReview, { env });
        if (
          decision.action === 'archive' &&
          (prior.action !== 'archive' ||
            prior.archiveReason !== decision.archiveReason)
        ) {
          log.scan('llm review archive', {
            chatId: log.redactId(chatId),
            label: singleReview.label,
            ...reviewLogFields(singleReview),
          });
        } else if (decision.action === 'archive') {
          log.scan('llm review keep archive', {
            chatId: log.redactId(chatId),
            label: singleReview.label,
            ok: singleReview.ok,
            ...reviewLogFields(singleReview),
            archiveReason: decision.archiveReason,
          });
        } else {
          log.scan('llm review no archive', {
            chatId: log.redactId(chatId),
            label: singleReview.label,
            ok: singleReview.ok,
            ...reviewLogFields(singleReview),
          });
        }
      }
    }
  }

  if (!isCurrent()) return null;
  const cooldownEligible =
    llmTrigger.trigger && llmReview?.ok === true && decision.action === 'archive';

  // Mode and restorations can change while the model answers, so each write reads them again.
  const liveState = () => {
    const live = typeof deps.liveState === 'function' ? deps.liveState() : {};
    return {
      operatorMode: live.operatorMode ?? deps.operatorMode,
      holdBlock: live.holdBlock ?? deps.holdBlock,
      paused: (live.paused ?? deps.paused) === true,
      userRestored: input.userRestored === true || live.userRestored === true,
      userRestoredDegraded:
        input.userRestoredDegraded === true || live.userRestoredDegraded === true,
    };
  };
  // Restoring a conversation prevents new actions against it. The owner can
  // still let automatic mode remove a mistaken label that the bot wrote.
  // Paused mode is an emergency brake: no archive, block, label or label clear.
  // Unknown restored state (corrupt/unreadable file) defers every automatic write.
  const mayChangeContact = (live) =>
    deps.canAutoWrite?.() !== false &&
    savedContact === false &&
    !live.holdBlock &&
    !live.userRestoredDegraded &&
    live.operatorMode !== 'guided' &&
    !live.paused;
  const mustDefer = () => {
    const live = liveState();
    return !mayChangeContact(live) || live.userRestoredDegraded || (live.userRestored && !curatedHit);
  };
  const mayLabel = () => isCurrent() && !mustDefer();

  decision = applyBlockPolicy(decision, {
    savedContact,
    heuristic: currentHeuristic,
    env,
  });
  if (decision.action === 'label' && !pitchLabelEnabled(env)) {
    decision = /** @type {import('../core/types').IncomingDecision} */ ({
      action: 'ignore',
      archiveReason: decision.archiveReason,
      ...(decision.warnFirstContact ? { warnFirstContact: true } : {}),
    });
  }
  if (liveState().holdBlock && decision.action === 'block') {
    decision = /** @type {import('../core/types').IncomingDecision} */ ({
      action: 'archive',
      archiveReason: decision.archiveReason,
      heldBlock: true,
    });
  }

  const writes = decision.action === 'block' || decision.action === 'archive';
  let defer = writes && mustDefer();
  /** @type {ContactLabelOutcome|null} */
  let labelOutcome = null;
  if (decision.action === 'label' && typeof deps.labelContact === 'function') {
    labelOutcome = await runExclusive(deps, () => executeContactLabel({
      deps,
      decision,
      chatId,
      formattedNumber,
      isCurrent: mayLabel,
    }));
  }

  /** @type {ContactLabelOutcome|null} */
  let clearOutcome = null;
  const labelledByBot = typeof deps.hasContactLabel === 'function' &&
    deps.hasContactLabel({ digits: formattedNumber, contactName: SUSPICIOUS_PITCH_CONTACT_NAME }) === true;
  if (clearLabel && labelledByBot && deps.canAutoWrite?.() !== false && typeof deps.clearContactLabel === 'function') {
    clearOutcome = await runExclusive(deps, () => executeClearContactLabel({
      deps,
      chatId,
      formattedNumber,
      isCurrent: () => isCurrent() && mayChangeContact(liveState()),
    }));
  }

  /** @type {WhatsAppActionOutcome|null} */
  let actionOutcome = null;
  let stale = false;
  if (writes && !defer) {
    const writeResult = await runExclusive(deps, () => executeWhatsAppWrite({
      input,
      deps,
      decision,
      chatId,
      formattedNumber,
      savedContact,
      archiveChat,
      isCurrent,
      mustDefer,
    }));
    decision = writeResult.decision;
    savedContact = writeResult.savedContact;
    if (writeResult.defer) defer = true;
    actionOutcome = writeResult.outcome;
    if (!isCurrent() && !actionOutcome?.blocked && !actionOutcome?.archived) {
      stale = true;
    }
  }
  if (
    cooldownEligible &&
    ((defer && !deps.deferCooldownRecord && isCurrent()) || actionOutcome?.archived)
  ) {
    recordChatLlmReviewSuccess(chatId, { store: llmCooldownStore });
  }

  return {
    ignored: false,
    stale,
    decision,
    heuristic,
    formattedNumber,
    resolved,
    llmTrigger,
    llmReview,
    redacted,
    deferred: Boolean(defer),
    cooldownEligible: Boolean(cooldownEligible),
    reviewMessages:
      decision.action === 'block' || decision.action === 'archive'
        ? inboundReviewBodies(deps.recentContext, chatId, body, env)
        : [],
    blocked: Boolean(actionOutcome && actionOutcome.blocked),
    archived: Boolean(actionOutcome && actionOutcome.archived),
    renamed: Boolean(actionOutcome && actionOutcome.renamed),
    ...(actionOutcome?.blockId ? { blockId: actionOutcome.blockId } : {}),
    labelled: Boolean(labelOutcome && labelOutcome.labelled),
    labelCleared: Boolean(clearOutcome && clearOutcome.cleared),
    savedContact: savedContact === null ? null : Boolean(savedContact),
    userRestored: liveState().userRestored,
    pushName: input.pushName || input.contactName || null,
    body: String(body || ''),
    chatId,
    messageId: messageId || null,
  };
}

module.exports = {
  get inflightSize() { return inflight.size; },
  withChatLock,
  processIncomingMessage,
  recordOutgoingMessage,
};
