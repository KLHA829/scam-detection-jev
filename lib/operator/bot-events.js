'use strict';

const qrcode = require('qrcode-terminal');
const log = require('../core/log');
const { writeQrFile, removeQrFile } = require('../clients/qr-pairing');
const { verifiedChatAlias } = require('../core/lid');
const { isLogoutDisconnectReason, setAccountOnStores } = require('../store/account');
const { clearChatLlmCooldown } = require('../store/llm-review-cooldown');
const { invalidatePendingGuidedReview } = require('./deliver-review');
const { serializedId } = require('./self-chat');
const { selfWid, handleSelfMessage, handleVoteUpdate } = require('./handlers');
const { incomingMessageId, recordOwnMessage } = require('./bot-message-handler');

/** @typedef {import('./flow-types').WhatsAppMessage} WhatsAppMessage */

/**
 * @param {any} ctx
 */
function registerBotEvents(ctx) {
  ctx.transport.on('qr', (qr) => {
    ctx.connected = false;
    ctx.clearSessionContextOnLogout();
    ctx.sendAlert('wa_logged_out', 'qr_login_required');
    log.info('scan QR to link WhatsApp Web');
    qrcode.generate(qr, { small: true });
    if (ctx.qrOutPath) {
      try {
        writeQrFile(qr, ctx.qrOutPath);
        log.info('saved QR pairing page', { path: ctx.qrOutPath });
      } catch (err) {
        log.warn('QR pairing page write failed', { path: ctx.qrOutPath, error: err.message });
      }
    }
  });

  ctx.transport.on('authenticated', () => {
    log.ok('WhatsApp session authenticated');
  });

  ctx.transport.on('auth_failure', (m) => {
    ctx.endReconnect();
    const reason = String(m && typeof m === 'object' && m.message ? m.message : m || '');
    if (reason === 'bridge_auth_failure' || /(?:^|wa-bridge\s+(?:SSE\s+)?)HTTP\s+(?:401|403)\b/i.test(reason)) {
      ctx.screening.disconnect();
      ctx.sendAlert('bridge_auth_failure', 'bridge_token_rejected');
      log.error('wa-bridge authentication rejected', m);
      return;
    }
    ctx.screening.disconnect();
    ctx.sendAlert('wa_logged_out', 'auth_failure');
    log.error('auth failure', m);
  });

  ctx.transport.on('replay_gap', ctx.screening.replayGap);

  ctx.transport.on('ready', () => {
    if (ctx.qrOutPath) {
      try {
        removeQrFile(ctx.qrOutPath);
      } catch (err) {
        log.warn('QR pairing page cleanup failed', { path: ctx.qrOutPath, error: err.message });
      }
    }
    const currentAccountId =
      typeof ctx.transport.getSelfWid === 'function' ? ctx.transport.getSelfWid() : null;
    const relinked = ctx.loggedOut && ctx.generation > 0;
    const sessionId = ctx.transport.getSessionId?.();
    ctx.endReconnect(!ctx.loggedOut && currentAccountId && currentAccountId === ctx.activeAccountId);
    if (ctx.activeSessionId !== sessionId) ctx.generation += 1;
    ctx.activeSessionId = sessionId;
    if (!currentAccountId) {
      ctx.connected = false;
      ctx.loggedOut = true;
      if (ctx.activeAccountId) ctx.clearSessionContextOnLogout();
      else ctx.screening.disconnect();
      return;
    }
    ctx.loggedOut = false;
    const switchedAccount = Boolean(ctx.activeAccountId && currentAccountId !== ctx.activeAccountId);
    if (switchedAccount) {
      ctx.generation += 1;
      ctx.deps.recentContext?.clear?.();
      ctx.holdReviewCards(ctx.activeAccountId);
    }
    ctx.activeAccountId = currentAccountId;
    setAccountOnStores(ctx.accountScopedStores, currentAccountId);
    // A cold QR screen has no owner to clear until now, and a direct account
    // switch must clear the incoming owner's expired poll rather than the old one.
    if (relinked || switchedAccount) ctx.clearPendingSetupPoll();
    const reviewCardsReleased = ctx.releaseReviewCards();
    log.ok('WhatsApp client ready');
    ctx.connected = Boolean(currentAccountId);
    ctx.screening.ready(currentAccountId);
    ctx.runOperatorSetup({ reviewCardsReleased });
    void ctx.recoverInterrupted();
    const held = ctx.heldBeforeReady.splice(0);
    // A direct callback outside the journaled adapter carries no store ID.
    // Only a matching known account can safely claim it.
    if (ctx.missedBeforeReady === currentAccountId || ctx.missedBeforeReady === null || held.some(({ owner }) => !owner)) {
      ctx.screening.replayGap({});
    }
    ctx.missedBeforeReady = undefined;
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

  ctx.transport.on('message', async (msg) => {
    try {
      return await ctx.handleCurrent(msg);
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
    if (ctx.loggedOut) return ctx.holdUntilReady(() => handleEdit(msg, newBody, prevBody));
    if (msg && msg.fromMe) {
      await recordOwnMessage(msg, {
        ...ctx.session({ operatorWork: true }),
        editedFrom: typeof prevBody === 'string' ? prevBody : null,
      });
      return;
    }
    return ctx.handleCurrent(msg, { editedFrom: typeof prevBody === 'string' ? prevBody : null });
  }

  function voidEditedReview(id, inProgress) {
    const invalidated = ctx.deps.reviewQueue
      ? invalidatePendingGuidedReview(ctx.deps.reviewQueue, id, 'edited')
      : 0;
    let hadVoid = false;
    if (ctx.deps.reviewQueue) {
      try {
        hadVoid = ctx.deps.reviewQueue.voidByMessageId(id, 'edited').length > 0;
      } catch (err) {
        hadVoid = true;
        log.warn('review queue void save failed; continuing edit scan', {
          messageId: id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    // An edit of a message whose card was voided by an edit is reviewed again even after recovery.
    return hadVoid || invalidated > 0 || inProgress || Boolean(ctx.deps.reviewQueue?.hasEditVoid?.(id));
  }

  function voidRevokedReview(id, chatIds) {
    const invalidated = ctx.deps.reviewQueue
      ? invalidatePendingGuidedReview(ctx.deps.reviewQueue, id, 'revoked')
      : 0;
    let hadVoid = false;
    if (ctx.deps.reviewQueue) {
      try {
        hadVoid = ctx.deps.reviewQueue.voidByMessageId(id, 'revoked').length > 0;
      } catch (err) {
        hadVoid = true;
        log.warn('review queue void save failed; continuing revoke cancellation', {
          messageId: id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    // The voided card no longer covers this person, so their next message is reviewed.
    if (hadVoid) for (const chatId of chatIds) clearChatLlmCooldown(chatId, { store: ctx.deps.llmCooldownStore });
    return hadVoid || invalidated > 0;
  }

  async function handleRevoke(msg) {
    const id = incomingMessageId(msg);
    if (!id) return;
    if (ctx.loggedOut) return ctx.holdUntilReady(() => handleRevoke(msg));
    const event = ctx.session({ operatorWork: true });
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
    for (const revision of ctx.inFlight.values()) {
      if (revision.messageId !== id) continue;
      revision.revoked = true;
      addChat(revision.chatId);
      addChat(revision.inbound.chatId);
      addChat(revision.inbound.aliasId);
    }
    // The delete can name the person's other ID, so add the one the card was raised for.
    addChat(ctx.deps.reviewQueue?.findOpenByMessageId?.(id)?.chatId);
    voidRevokedReview(id, chatIds);
    if (ctx.deps.recentContext && typeof ctx.deps.recentContext.push === 'function') {
      const fromMe = Boolean(msg?.fromMe);
      for (const chatId of chatIds) {
        ctx.deps.recentContext.push(chatId, '', { messageId: id, fromMe });
      }
    }
  }

  ctx.transport.on('message_edit', async (msg, newBody, prevBody) => {
    try {
      return await handleEdit(msg, newBody, prevBody);
    } catch (err) {
      log.error('message edit handler failed', { error: err.message });
    }
  });

  ctx.transport.on('message_revoke', async (msg) => {
    try {
      return await handleRevoke(msg);
    } catch (err) {
      log.error('message revoke handler failed', { error: err.message });
    }
  });

  ctx.transport.on('message_create', async (msg) => {
    try {
      if (!msg.fromMe) return;
      const event = ctx.session({ operatorWork: true });
      if (!event.isCurrent()) return;
      await recordOwnMessage(msg, event);
      if (ctx.deps.operator && event.isCurrent()) await handleSelfMessage(msg, event);
    } catch (err) {
      log.error('self chat handler failed', { error: err.message });
    }
  });

  ctx.transport.on('chat_archived', async (chat, archived, wasArchived) => {
    // The bot only ever archives, so a chat leaving the archive is the user overruling it.
    if (ctx.loggedOut || selfWid(ctx.transport) !== ctx.activeAccountId) return;
    if (archived !== false || wasArchived !== true || !chat || chat.isGroup) return;
    const chatId = serializedId(chat.id);
    if (!chatId) return;
    const record = (id) => {
      for (const revision of ctx.inFlight.values()) {
        const { inbound } = revision;
        if (!revision.current() || (inbound.chatId !== id && inbound.aliasId !== id)) continue;
        if (inbound.attempt) inbound.restored = true;
        // A restore can race the next write while a fresh alias lookup is pending.
        if (inbound.aliasId) ctx.deps.userRestoredChats?.record(inbound.chatId === id ? inbound.aliasId : inbound.chatId);
      }
      ctx.deps.userRestoredChats?.record(id);
    };
    record(chatId);
    if (!ctx.deps.userRestoredChats) return;
    const event = ctx.session();
    const { alias } = await verifiedChatAlias(event.transport, chatId);
    if (alias && event.isCurrent()) record(alias);
    log.info('chat restored by user; model verdicts only alert from now on', { chatId: log.redactId(chatId) });
  });

  ctx.transport.on('vote_update', async (vote) => {
    try {
      if (!ctx.deps.operator || !ctx.deps.reviewQueue) return;
      const event = ctx.session({ operatorWork: true });
      if (event.isCurrent()) await handleVoteUpdate(vote, event);
    } catch (err) {
      log.error('vote handler failed', { error: err.message });
    }
  });

  ctx.transport.on('disconnected', (reason, lastActivityAt) => {
    if (isLogoutDisconnectReason(reason)) {
      ctx.clearSessionContextOnLogout();
      ctx.sendAlert('wa_logged_out', 'logout_disconnect');
    } else {
      ctx.beginReconnect();
      ctx.screening.disconnect(false, lastActivityAt);
      ctx.sendAlert('wa_disconnected', 'transport_disconnected');
    }
    ctx.connected = false;
    log.warn('disconnected', { reason });
  });

  return { voidEditedReview, voidRevokedReview };
}

module.exports = {
  registerBotEvents,
};
