'use strict';

const log = require('../core/log');
const guided = require('./guided-action');
const { personName, personDigits, personLabel } = require('../core/decision-person');
const { isLidId, resolveRealNumber } = require('../core/lid');
const { unblockContact } = require('../clients/wa-actions');
const { loadSenderContact } = require('./sender-contact');
const { applyUnblockChoice } = require('./apply-review-choice');
const { sendBotText, sendBotPoll } = require('../core/bot-message');
const {
  UNBLOCK_OPTIONS,
  UNBLOCK_PICK_POLL_NAME,
  UNBLOCK_PICK_CANCEL,
  optionLabels,
} = require('../core/review-prompt');
const { serializedId, messageIdOf } = require('./self-chat');
const { unblockPickCandidates, loadRecentBlocksForCommands } = require('./commands');
const { selfWid, sendMenuPoll, voidedPollText, resendReviewPolls } = require('./menu-flow');

const KEEP_AFTER_RESTART_TEXT = '今次冇再改動。請喺 WhatsApp「設定」嘅封鎖名單核對對方有冇被封鎖。';
const REASKED_TEXT = '我上次處理呢個選擇嗰陣重新啟動咗，唔肯定做完未，所以今次冇再做。請喺新嘅問卷再揀一次。';
const STALE_BLOCK_TEXT = '呢張問卷已經過時，冇改動。想解除封鎖，請喺選單再揀一次。';

/**
 * @param {import('./flow-types').OperatorTransport} transport
 * @param {import('./flow-types').ReviewQueue|null|undefined} queue
 * @param {import('./flow-types').ActionPacer} pacer
 * @param {import('./flow-types').UnblockPollInput|null|undefined} row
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

/** @param {import('./flow-types').OperatorDeps} deps @param {string} wid @param {any} record */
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
 * @param {Pick<import('./flow-types').OperatorDeps, 'transport' | 'reviewQueue' | 'pacer' | 'env' | 'stateDb'>} deps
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
 * @param {import('./flow-types').OperatorDeps} deps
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
 * Claim an open review/unblock poll for one vote, replying in self-chat when it cannot be claimed.
 * @param {import('./flow-types').OperatorTransport} transport
 * @param {import('./flow-types').ReviewQueue} queue
 * @param {import('./flow-types').ActionPacer} pacer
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
    if (!attempted && tracked.superseded) {
      const sessionEnded = Boolean(
        ((sameSession && !sameSession()) || selfWid(transport) !== accountId) &&
        (unblock || !queue.isVoided?.(pollId)),
      );
      releaseFailedChoice(
        queue,
        pollId,
        unblock ? 'unblock' : 'review',
        { ok: false },
        sessionEnded ? { sessionEnded: true, accountId, currentAccountId: selfWid(transport) } : undefined,
      );
      return;
    }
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
    tracked.finish?.();
  }
}

/**
 * A vote on a poll reopened by a restart may be a replay of one that already acted:
 * never act on it, ask again on a new poll instead.
 * @param {import('./flow-types').OperatorTransport} transport
 * @param {import('./flow-types').ReviewQueue} queue
 * @param {import('./flow-types').ActionPacer} pacer
 * @param {string} wid
 * @param {string} pollId
 * @param {import('../core/types').ReviewQueueRecord} item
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
 * @param {import('../core/types').ReviewQueueRecord} item
 * @returns {string}
 */
function reaskedUnblockText(item) {
  return `${REASKED_TEXT}\n邊個：${personLabel(item)}`;
}

/**
 * @param {import('./flow-types').ReviewQueue} queue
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
 * @param {import('./flow-types').OperatorTransport} transport
 * @param {import('./flow-types').ReviewQueue} queue
 * @param {import('./flow-types').ActionPacer} pacer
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

module.exports = {
  sendUnblockPoll,
  matchesBlock,
  matchesPerson,
  currentSavedName,
  askToUnblock,
  sendUnblockPickPoll,
  confirmUnblockPick,
  consumeChoice,
  answerDuplicate,
  recoverGuidedActions,
  finishGuidedChoice,
  askAgainAfterRestart,
  reaskedUnblockText,
  releaseFailedChoice,
  confirmUnblockChoice,
};
