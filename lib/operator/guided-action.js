// @ts-check
'use strict';

const { randomUUID } = require('node:crypto');
const { appendBlockRecord, defaultBlockLogPath } = require('../store/block-log');
const { latestBlockChange } = require('./commands');
const { personDigits, personLabel } = require('../core/decision-person');
const log = require('../core/log');
const { sendBotText } = require('../core/bot-message');

const CHANGES = new Map([
  ['blockContact', '封鎖'],
  ['saveContactName', '加上標籤'],
  ['muteChat', '靜音'],
  ['archiveChat', '收埋對話'],
  ['unblockContact', '解除封鎖'],
  ['deleteContactName', '移除標籤'],
  ['unmuteChat', '取消靜音'],
]);

/** @typedef {import('./handlers').ReviewQueue} ReviewQueue */
/** @typedef {import('./handlers').OperatorTransport} Transport */
/** @typedef {import('../core/types').ReviewQueueRecord & {
 *  accountId: string, chatId: string, guidedAction: import('../core/types').GuidedAction,
 * }} Claim */

const busy = new WeakSet();
const activeTrackers = new WeakMap();

function intent(accountId, choice) {
  return { id: randomUUID(), accountId, choice, effects: {} };
}

/** @param {Transport} transport @param {ReviewQueue} queue @param {Claim} record */
function owned(transport, queue, record) {
  const owner = record.guidedAction.accountId;
  const account = queue.accountId?.();
  return Boolean(owner && owner === record.accountId && owner === transport.getSelfWid() && (!account || account === owner));
}

/**
 * A pre-dispatch failure cannot authorize a write. After dispatch even a rejected
 * promise can mean WhatsApp applied the change and the bridge lost the reply.
 * @param {Transport} transport
 * @param {ReviewQueue} queue
 * @param {Claim} record
 * @param {NodeJS.ProcessEnv} env
 * @param {() => boolean} [isCurrent]
 */
function trackGuidedAction(transport, queue, record, env, isCurrent = () => true, stateDb = null) {
  let stopped = false;
  let superseded = false;
  /** @type {() => void} */
  let resolveDone = () => {};
  const done = new Promise((resolve) => { resolveDone = () => resolve(undefined); });
  let person = {};
  const current = () => !stopped && !superseded && isCurrent() && owned(transport, queue, record) && !queue.isVoided?.(record.pollId);

  async function write(method, send) {
    const { effects } = record.guidedAction;
    if (!current() || effects[method]) throw new Error('inactive guided action');
    try {
      const changesBlock = method === 'blockContact' || method === 'unblockContact';
      const prior = changesBlock ? latestBlockChange(record.accountId, record.chatId, env, { stateDb }) : null;
      queue.checkpoint(record, {
        ...person,
        ...(changesBlock ? { priorBlockId: prior?.blockId || null } : {}),
        effects: { ...effects, [method]: 'attempted' },
      }, true);
    } catch (err) {
      stopped = true;
      log.error('guided action checkpoint failed before dispatch', { code: err.code });
      throw err;
    }

    let confirmed = false;
    try {
      const result = await send();
      if (result === false) throw new Error('WhatsApp did not confirm the change');
      confirmed = true;
      // The caller may update the per-account contact-name registry after a
      // successful response. Keep that update out of a newly linked account.
      if (!isCurrent() || !owned(transport, queue, record)) throw new Error('owner changed during guided action');
      return result;
    } finally {
      if (!confirmed) stopped = true;
      try {
        queue.checkpoint(record, { effects: { ...effects, [method]: confirmed ? 'confirmed' : 'uncertain' } });
      } catch (err) {
        stopped = true;
        log.error('guided action checkpoint failed after dispatch', { code: err.code });
      }
    }
  }

  // Instrument only the guided action's client. Existing contact checks and
  // pauses remain inside wa-actions, immediately before the actual API call.
  const client = new Proxy(transport, {
    get(target, key) {
      const fn = target[key];
      if (typeof fn !== 'function') return fn;
      return (...args) => {
        if (!current()) throw new Error('inactive guided action');
        if (typeof key === 'string' && CHANGES.has(key)) return write(key, () => fn.apply(target, args));
        return fn.apply(target, args);
      };
    },
  });
  const tracker = {
    client,
    current,
    observePerson(details) { person = details; },
    get stopped() { return stopped; },
    get superseded() { return superseded; },
    supersedeIfUnwritten() {
      const action = record.guidedAction;
      if (
        stopped ||
        action.choice === 'leave' ||
        action.choice === 'keep' ||
        Object.keys(action.effects).length > 0
      ) {
        return null;
      }
      superseded = true;
      return done;
    },
    finish() {
      if (activeTrackers.get(record) === tracker) activeTrackers.delete(record);
      resolveDone();
    },
  };
  activeTrackers.set(record, tracker);
  return tracker;
}

/**
 * Cancel an in-flight vote only if no WhatsApp write has been attempted yet.
 * @param {any} record
 * @returns {Promise<void>|null}
 */
function supersedeIfUnwritten(record) {
  if (!record || !busy.has(record)) return null;
  const tracker = activeTrackers.get(record);
  return tracker ? tracker.supersedeIfUnwritten() : null;
}

// An unconfirmed write may have taken effect, so undo must not assume it did not.
/** @param {import('../core/types').GuidedAction['effects']} effects */
function muteOutcome(effects) {
  if (!effects.muteChat) return false;
  return effects.muteChat === 'confirmed' ? true : undefined;
}

// An unconfirmed write may have taken effect. Leave it unknown so undo can
// compare the exact expected label against the current contact before removal.
/** @param {import('../core/types').GuidedAction} action */
function renameOutcome(action) {
  const effect = action.effects.saveContactName;
  if (!effect) return false;
  return effect === 'confirmed' ? true : undefined;
}

/** @param {Claim} record */
function recoveryPerson(record) {
  const action = record.guidedAction;
  return {
    ...record,
    listName: action.listName || record.listName || record.pushName || null,
    savedContact: action.savedContact ?? record.savedContact,
    renamed: renameOutcome(action),
  };
}

/** @param {Claim} record */
function progressText(record) {
  const done = Object.entries(record.guidedAction.effects)
    .filter(([, state]) => state === 'confirmed')
    .map(([method]) => CHANGES.get(method));
  const progress = done.length ? `已完成：${done.join('、')}。\n` : '';
  return `${personLabel(recoveryPerson(record))}\n${progress}處理緊，請等一等，唔使再撳。`;
}

/** @param {Claim} record */
function interruptedText(record) {
  const { effects, choice } = record.guidedAction;
  const lines = [`上次處理中斷，冇再改動。\n邊個：${personLabel(recoveryPerson(record))}`];
  if (choice === 'leave' || choice === 'keep') return lines.join('\n');
  for (const [method, status] of Object.entries(effects)) {
    const label = CHANGES.get(method);
    lines.push(status === 'confirmed' ? `當時已完成：${label}` : `未能確認：${label}`);
  }
  if (effects.blockContact || effects.unblockContact) {
    lines.push('請喺 WhatsApp「設定」嘅封鎖名單核對。');
  }
  if (effects.archiveChat || choice === 'unblock') lines.push('搵唔到對話，可以喺「已封存」入面搵返。');
  if (choice === 'unblock' && effects.unblockContact) lines.push('請檢查對話有冇靜音，同埋聯絡人名稱。');
  return lines.join('\n');
}

/**
 * A confirmed or possible block must be reversible even if the history
 * append failed. Accept the queued revision only while its predecessor is
 * still the latest disk change. A subsequent undo also retires the old poll.
 * @param {ReviewQueue} queue
 */
function withPendingChanges(queue, owner, chatId, latest) {
  const pending = queue.pendingActions?.(owner) || [];
  const unlogged = pending.filter((row) => row.chatId === chatId &&
    row.guidedAction?.priorBlockId === (latest?.blockId ?? null));
  if (!unlogged.length) return latest;
  const row = unlogged.sort((a, b) => String(a.resolvedAt).localeCompare(String(b.resolvedAt))).at(-1);
  const action = row?.guidedAction;
  if (!action) return latest;
  return {
    blockId: action.id, digits: personDigits(row), chatId,
    muted: muteOutcome(action.effects),
    uncertain: action.effects.unblockContact ? 'unblock' : 'block',
  };
}

function currentBlockChange(queue, owner, chatId, env, stateDb = null) {
  return withPendingChanges(queue, owner, chatId, latestBlockChange(owner, chatId, env, { stateDb }));
}

/**
 * The JSONL history is separate from the queue. Repair only the exact gap
 * after the revision observed just before dispatch. A newer decision wins.
 * @param {Claim} record
 * @param {ReviewQueue} queue
 * @param {NodeJS.ProcessEnv} env
 */
function reconcileHistory(record, queue, env, stateDb = null) {
  const { effects, id, priorBlockId } = record.guidedAction;
  const state = effects.blockContact || effects.unblockContact;
  if (!state) return 'recorded';
  const { accountId, chatId, resolvedAt } = record;
  const latest = latestBlockChange(accountId, chatId, env, { stateDb });
  if (withPendingChanges(queue, accountId, chatId, latest)?.blockId !== id) return 'superseded';
  if (latest?.blockId === id) return 'recorded';
  if ((latest?.blockId ?? null) !== priorBlockId) return 'superseded';
  const { listName, savedContact, renamed, contactName } = recoveryPerson(record);
  const block = Boolean(effects.blockContact);
  const confirmed = state === 'confirmed';
  const entry = {
    blockId: id, at: resolvedAt, accountId, chatId, source: 'operator', interrupted: true,
    digits: personDigits(record) || null, listName, savedContact, renamed,
    contactName: renamed === false ? null : contactName,
    blocked: block && confirmed,
    unblocked: !block && confirmed,
    muted: muteOutcome(effects),
    archived: effects.archiveChat === 'confirmed',
    ...(!confirmed ? { uncertain: block ? 'block' : 'unblock' } : {}),
  };
  try {
    appendBlockRecord(entry, stateDb || defaultBlockLogPath(env), { env });
    return 'recorded';
  } catch (err) {
    log.error('guided action history append pending', { code: err.code });
    return 'pending';
  }
}

/**
 * Delivery is independently retryable. The queue can keep a sent undo in
 * memory when its disk write fails. Checkpointing it also flushes that poll.
 * @param {Transport} transport
 * @param {ReviewQueue} queue
 * @param {import('./handlers').ActionPacer} pacer
 * @param {Claim} record
 * @param {NodeJS.ProcessEnv} env
 * @param {typeof import('./handlers').sendUnblockPoll} sendUndo
 */
async function deliver(transport, queue, pacer, record, env, sendUndo, stateDb = null) {
  await pacer.exclusive(async () => {
    if (!owned(transport, queue, record) || !record.claimed || queue.get(record.pollId) !== record) return;
    const action = record.guidedAction;
    if (!queue.pendingActions(action.accountId).includes(record)) return;
    let history;
    try {
      history = reconcileHistory(record, queue, env, stateDb);
    } catch (err) {
      log.error('could not recover guided action history', { code: err.code });
    }
    if (!action.notified) {
      try {
        const text = history === 'superseded'
          ? `${personLabel(recoveryPerson(record))}\n之後已經有新嘅處理紀錄。今次冇再改動。`
          : action.receipt || interruptedText(record);
        await sendBotText(transport, action.accountId, text);
        queue.checkpoint(record, { notified: true });
      } catch (err) {
        log.error('guided action receipt pending', { code: err.code });
      }
    }
    if (!owned(transport, queue, record) || !history) return;
    if (action.effects.blockContact && history !== 'superseded' && !action.undoSent) {
      const person = recoveryPerson(record);
      const existing = queue.hasUndo(action.accountId, action.id);
      if (!personDigits(person)) {
        await sendBotText(transport, action.accountId, '搵唔到對方嘅電話號碼。請喺 WhatsApp「設定」嘅封鎖名單核對，再解除封鎖。');
      } else if (!existing) {
        const sent = await sendUndo(transport, queue, pacer, {
          ...person, blockId: action.id, askedAgain: action.effects.blockContact !== 'confirmed',
        });
        if (!sent) return;
      }
      queue.checkpoint(record, { undoSent: true });
    }
    if (record.guidedAction.notified && history !== 'pending') queue.settle?.(record.pollId);
  });
}

/**
 * @param {Transport} transport
 * @param {ReviewQueue} queue
 * @param {import('./handlers').ActionPacer} pacer
 * @param {NodeJS.ProcessEnv} env
 * @param {typeof import('./handlers').sendUnblockPoll} sendUndo
 * @param {Claim} [only]
 */
async function recoverGuidedActions(transport, queue, pacer, env, sendUndo, only, stateDb = null) {
  const owner = transport.getSelfWid();
  if (!owner || !queue.pendingActions) return;
  const pending = /** @type {Claim[]} */ (queue.pendingActions(owner));
  for (const row of pending) {
    if ((only && row !== only) || busy.has(row)) continue;
    busy.add(row);
    try {
      await deliver(transport, queue, pacer, row, env, sendUndo, stateDb);
    } catch (err) {
      log.error('guided action recovery pending', { code: err.code });
    } finally {
      busy.delete(row);
    }
  }
}

module.exports = { intent, trackGuidedAction, supersedeIfUnwritten, busy, deliver, recoverGuidedActions, progressText, interruptedText, currentBlockChange, renameOutcome, muteOutcome };
