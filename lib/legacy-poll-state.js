// @ts-check
'use strict';

const log = require('./log');
const {
  REVIEW_POLL_NAME,
  REVIEW_OPTIONS,
  UNBLOCK_POLL_NAME,
  UNBLOCK_OPTIONS,
  optionLabels,
} = require('./review-prompt');

function parseLegacySerializedPollId(value) {
  if (typeof value !== 'string') return null;
  const first = value.indexOf('_');
  const last = value.lastIndexOf('_');
  if (first <= 0 || last <= first + 1 || last === value.length - 1) return null;
  const marker = value.slice(0, first);
  if (marker !== 'true' && marker !== 'false') return null;
  return {
    fromMe: marker === 'true',
    chatId: value.slice(first + 1, last),
    stanzaId: value.slice(last + 1),
  };
}

function legacyStanzaId(value) {
  const parts = parseLegacySerializedPollId(value);
  return parts ? parts.stanzaId : null;
}

function legacySerializedPollIdForStanza(stanzaId, chatId) {
  if (!stanzaId || !chatId || parseLegacySerializedPollId(stanzaId)) return null;
  if (String(stanzaId).includes('_')) return null;
  return `true_${chatId}_${stanzaId}`;
}

function sentMessageId(value) {
  if (!value) return null;
  if (typeof value === 'string') return value;
  if (typeof value.id === 'string') return value.id;
  return (value.id && (value.id._serialized || value.id.id)) || null;
}

function transportSelfWid(transport) {
  return transport && typeof transport.getSelfWid === 'function'
    ? transport.getSelfWid()
    : null;
}

async function legacyPollOwnership(transport, pollId) {
  const parts = parseLegacySerializedPollId(pollId);
  if (!parts || !parts.fromMe) return false;
  const wid = transportSelfWid(transport);
  const lid = transport && typeof transport.getSelfLid === 'function'
    ? transport.getSelfLid()
    : null;
  if (parts.chatId === wid || (lid && parts.chatId === lid)) return true;
  if (transport && typeof transport.isSelfChatId === 'function') {
    try {
      if (await transport.isSelfChatId(parts.chatId)) return true;
    } catch {}
  }
  if (wid && /@c\.us$/i.test(parts.chatId) && parts.chatId !== wid) return false;
  return null;
}

function migrationNotice(row) {
  const target = [row && (row.listName || row.pushName), row && row.digits]
    .filter(Boolean)
    .join(' · ');
  const suffix = target ? `（${target}）` : '';
  const kind = row && row.kind === 'unblock' ? '解除封鎖' : '審核';
  return `WhatsApp 連接升級咗，之前嘅${kind}投票唔再有效${suffix}。請用下面新投票。`;
}

function pollSpec(row) {
  const unblock = row && row.kind === 'unblock';
  return {
    name: unblock ? UNBLOCK_POLL_NAME : REVIEW_POLL_NAME,
    options: optionLabels(unblock ? UNBLOCK_OPTIONS : REVIEW_OPTIONS),
    allowMultipleAnswers: false,
  };
}

async function reissueLegacyPoll(transport, queue, row, wid, exclusive) {
  const replacement = { ...row };
  const sourceMessageId = legacyStanzaId(row && row.messageId) || (row && row.messageId) || null;
  let pollId = null;
  await exclusive(async () => {
    if (
      row.kind !== 'unblock' &&
      sourceMessageId &&
      typeof transport.forwardMessage === 'function'
    ) {
      try {
        await transport.forwardMessage(sourceMessageId, wid);
      } catch {}
    }
    await transport.sendText(wid, migrationNotice(row));
    const sent = await transport.sendPoll(wid, pollSpec(row));
    pollId = sentMessageId(sent);
    if (!pollId) throw new Error('replacement poll id unavailable');
    Object.assign(replacement, {
      pollId,
      messageId: sourceMessageId,
      migratedFrom: row.pollId,
      createdAt: new Date().toISOString(),
      resolved: false,
    });
    delete replacement.resolvedAt;
    delete replacement.replacedBy;
    delete replacement.resolutionReason;
    if (!queue.replace(row.pollId, replacement)) {
      throw new Error('legacy poll was already resolved');
    }
  });
  return pollId;
}

/** @param {{ transport?: any, operator?: any, queue?: any, exclusive?: (fn: any) => any, logger?: typeof log }} [options] */
async function recoverLegacyPollState({
  transport,
  operator,
  queue,
  exclusive = (fn) => fn(),
  logger = log,
} = {}) {
  const result = { setupCleared: false, reissued: 0, skipped: 0, errors: 0 };

  if (operator && typeof operator.snapshot === 'function') {
    const snapshot = operator.snapshot();
    const setupPollId = typeof operator.setupPollId === 'function'
      ? operator.setupPollId()
      : snapshot.setupPollId;
    if (
      parseLegacySerializedPollId(setupPollId) &&
      typeof operator.clearSetupPoll === 'function'
    ) {
      operator.clearSetupPoll(setupPollId);
      result.setupCleared = true;
    }
  }

  const wid = transportSelfWid(transport);
  if (!transport || !wid || !queue || typeof queue.findOpen !== 'function') return result;

  for (const row of queue.findOpen()) {
    if (!parseLegacySerializedPollId(row && row.pollId)) continue;
    if (!row.chatId || row.voidReason) {
      result.skipped += 1;
      continue;
    }
    const ownership = await legacyPollOwnership(transport, row.pollId);
    if (ownership !== true) {
      if (ownership === false && typeof queue.resolve === 'function') {
        try {
          queue.resolve(row.pollId, { resolutionReason: 'legacy_wrong_account' });
        } catch (err) {
          result.errors += 1;
          logger.warn('legacy poll invalidation failed', {
            pollId: row.pollId,
            error: err && err.message ? err.message : String(err),
          });
        }
      }
      result.skipped += 1;
      continue;
    }
    try {
      await reissueLegacyPoll(transport, queue, row, wid, exclusive);
      result.reissued += 1;
    } catch (err) {
      result.errors += 1;
      logger.warn('legacy poll recovery failed', {
        pollId: row.pollId,
        error: err && err.message ? err.message : String(err),
      });
    }
  }
  if (result.setupCleared || result.reissued || result.skipped) {
    logger.info('legacy poll state recovery finished', { ...result });
  }
  return result;
}

module.exports = {
  parseLegacySerializedPollId,
  legacyStanzaId,
  legacySerializedPollIdForStanza,
  recoverLegacyPollState,
};
