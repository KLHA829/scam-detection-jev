// @ts-check
'use strict';

const { createHash } = require('node:crypto');
const { readJsonFile, writeJsonFileAtomic } = require('./json-store');
const log = require('./log');

// The bridge journals 10,000 events. An edit can retire the original and its own revision.
const HISTORY_LIMIT = 20_000;
const EFFECTS = new Map([
  ['blockContact', '封鎖'],
  ['saveContactName', '改名'],
  ['muteChat', '靜音'],
  ['archiveChat', '封存'],
  ['deleteContactName', '移除標籤'],
]);

/**
 * @typedef {Object} InboundAttempt
 * @property {string} key
 * @property {string} accountId
 * @property {string} chatId
 * @property {string} listName
 * @property {string|null} digits
 * @property {string} at
 * @property {string[]} confirmed
 * @property {string|null} attempting
 * @property {boolean} [notified]
 */

function digest(parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('base64url');
}

/** Original deliveries have one identity, even if their display metadata changes.
 * Edits carry the target ID but no edit ID. Only the new content identifies a revision.
 */
function inboundRevision(accountId, chatId, messageId, editedBody) {
  const source = digest([accountId, chatId, messageId]);
  const key = editedBody == null ? source : digest([source, editedBody]);
  return { source, key };
}

function validKey(key) {
  return typeof key === 'string' && /^[\w-]{43}$/.test(key);
}

function validAttempt(row) {
  return row && validKey(row.key) && typeof row.accountId === 'string' && row.accountId &&
    typeof row.chatId === 'string' && row.chatId && typeof row.listName === 'string' &&
    (row.digits === null || (typeof row.digits === 'string' && /^\d+$/.test(row.digits))) &&
    typeof row.at === 'string' && Array.isArray(row.confirmed) &&
    (row.notified === undefined || typeof row.notified === 'boolean') &&
    row.confirmed.every((method) => EFFECTS.has(method)) &&
    (row.attempting === null || EFFECTS.has(row.attempting));
}

/**
 * The cursor acknowledges an ordered stream. These independent receipts survive a
 * cursor rollback, including the gap between sending an effect and receiving its reply.
 * @param {{filePath?: string|null, limit?: number}} [options]
 */
function createInboundDecisions({ filePath = null, limit = HISTORY_LIMIT } = {}) {
  const completed = new Set();
  /** @type {Map<string, InboundAttempt>} */
  const pending = new Map();
  // An offered review may have reached WhatsApp before the queue saved its poll ID.
  /** @type {Map<string, string>} */
  const offered = new Map();
  // Track the latest uncompleted edit per message source so a newer edit durably retires
  // its predecessor even after a disconnect, restart, or failed card delivery.
  /** @type {Map<string, string>} */
  const revisions = new Map();
  let loaded = !filePath;
  let corrupt = false;
  let dirty = false;

  function load() {
    if (loaded || corrupt || !filePath) return loaded;
    const read = readJsonFile(filePath);
    if (!read.ok) {
      corrupt = read.corrupt;
      return false;
    }
    if (read.exists) {
      const state = read.data;
      if (state?.version !== 1 || !Array.isArray(state.completed) || !state.completed.every(validKey) ||
          !Array.isArray(state.pending) || state.pending.length > limit || !state.pending.every(validAttempt) ||
          !Array.isArray(state.offered) || !state.offered.every((pair) =>
            Array.isArray(pair) && validKey(pair[0]) && typeof pair[1] === 'string' && pair[1]) ||
          (state.revisions !== undefined && (!Array.isArray(state.revisions) || !state.revisions.every((pair) =>
            Array.isArray(pair) && validKey(pair[0]) && validKey(pair[1]))))) {
        log.error('invalid inbound decision history; automatic writes paused');
        corrupt = true;
        return false;
      }
      for (const key of state.completed.slice(-limit)) completed.add(key);
      for (const row of state.pending) pending.set(row.key, row);
      for (const [key, id] of state.offered.slice(-limit)) offered.set(key, id);
      if (state.revisions) {
        for (const [source, key] of state.revisions.slice(-limit)) revisions.set(source, key);
      }
    }
    loaded = true;
    return true;
  }

  function save() {
    if (!filePath) {
      dirty = false;
      return true;
    }
    if (!load()) return false;
    try {
      const state = {
        version: 1,
        completed: [...completed],
        pending: [...pending.values()],
        offered: [...offered],
        revisions: [...revisions],
      };
      writeJsonFileAtomic(filePath, state, { mode: 0o600, durable: true });
      dirty = false;
      return true;
    } catch (err) {
      log.error('inbound decision save failed', { code: err.code });
      return false;
    }
  }

  /**
   * @param {string} key
   * @param {string} [source]
   */
  function markCompleted(key, source) {
    pending.delete(key);
    offered.delete(key);
    if (source && revisions.get(source) === key) revisions.delete(source);
    completed.add(key);
    while (completed.size > limit) completed.delete(completed.values().next().value);
    dirty = true;
  }

  // Keep completed decisions in memory even when persisting the final receipt fails.
  // The pre-write attempt is still on disk, so a restart can only offer recovery.
  /**
   * @param {string} key
   * @param {string} [source]
   */
  function complete(key, source) {
    if (!load()) return false;
    markCompleted(key, source);
    return save();
  }

  /** @param {InboundAttempt} row */
  function checkpoint(row) {
    const previous = pending.get(row.key);
    if (!previous && pending.size >= limit) return false;
    pending.set(row.key, row);
    if (save()) return true;
    if (previous) pending.set(row.key, previous);
    else pending.delete(row.key);
    return false;
  }

  return {
    complete,
    notified(row) {
      if (pending.has(row.key)) checkpoint({ ...row, notified: true });
    },
    interrupted(accountId) {
      if (dirty) save();
      return load() ? [...pending.values()].filter((row) => row.accountId === accountId) : [];
    },
    isPending(row) {
      return pending.get(row.key) === row;
    },
    start({ accountId, chatId, messageId, editedBody, reviewQueue }) {
      const { source, key } = inboundRevision(accountId, chatId, messageId, editedBody);
      const identified = [accountId, chatId, messageId].every((id) => typeof id === 'string' && id.trim());
      const available = identified && load();
      const pollId = offered.get(key);
      if (available && pollId) {
        const row = reviewQueue?.get?.(pollId);
        if (row?.accountId === accountId && row.chatId === chatId && row.messageId === messageId) complete(key, source);
      }
      const replay = available && (completed.has(key) || pending.has(key));
      // An edit can be the first event we see, including a caption cleared to empty.
      const isEdit = !replay && available && editedBody != null && key !== source;
      const protectOriginal = isEdit && !completed.has(source) && !pending.has(source);
      const prevEdit = isEdit ? revisions.get(source) : null;
      const retirePrevEdit = Boolean(prevEdit && prevEdit !== key && !pending.has(prevEdit));
      let writable = !replay && available;
      if (isEdit) {
        const recordRevision = prevEdit !== key;
        if (protectOriginal) markCompleted(source);
        if (retirePrevEdit && prevEdit) markCompleted(prevEdit);
        if (recordRevision) {
          revisions.delete(source);
          revisions.set(source, key);
          while (revisions.size > limit) revisions.delete(revisions.keys().next().value);
        }
        if (protectOriginal || retirePrevEdit || recordRevision) {
          dirty = true;
          writable = save();
        }
      }
      const ticket = {
        source,
        key,
        chatId,
        replay,
        writable,
        restored: false,
        canWrite() {
          return ticket.writable && !pollId && !ticket.restored && !ticket.attempt?.attempting;
        },
        listName: '',
        digits: /** @type {string|null} */ (null),
        attempt: /** @type {InboundAttempt|null} */ (null),
        receiptSent: false,
        undoQueued: false,
        noteReview(id) {
          if (!id || !identified || !load() || pending.has(key)) return;
          offered.set(key, id);
          while (offered.size > limit) offered.delete(offered.keys().next().value);
          if (!save()) ticket.writable = false;
        },
        finish(result, current) {
          const attempt = ticket.attempt;
          if (attempt) {
            const blocked = attempt.confirmed.includes('blockContact');
            const needsReceipt = blocked || attempt.confirmed.includes('archiveChat');
            if (attempt.attempting || (blocked && !ticket.undoQueued) || (needsReceipt && !ticket.receiptSent)) return;
          } else {
            if (!current || !identified || pending.has(key)) return;
            // An edit skipped by policy has already invalidated its predecessor.
            // Replaying it later would void the card belonging to a newer edit.
            const skippedEdit = editedBody != null && (
              ['cooldown', 'disabled', 'empty', 'empty_body', 'no_inbound', 'mask_failed', 'mask_unavailable']
                .includes(result?.llmTrigger?.skipped) ||
              (result?.llmTrigger?.trigger && result?.llmReview?.ok === false)
            );
            const settled = ticket.writable && (result?.llmReview?.ok || skippedEdit);
            if (result?.deferred ? !ticket.receiptSent : !settled) return;
          }
          if (!complete(key, source)) ticket.writable = false;
        },
        async write(method, send) {
          const previous = ticket.attempt;
          const row = {
            key, accountId, chatId, listName: ticket.listName.slice(0, 256), digits: ticket.digits,
            at: previous?.at || new Date().toISOString(),
            confirmed: previous?.confirmed || [],
            attempting: method,
          };
          if (!ticket.canWrite() || previous?.confirmed.includes(method)) throw new Error('stale automatic write');
          if (!checkpoint(row)) {
            ticket.writable = false;
            throw new Error('automatic write lacks a durable decision');
          }
          ticket.attempt = row;
          const result = await send();
          if (result === false || pending.get(key) !== row) return result;
          ticket.attempt = { ...row, confirmed: [...row.confirmed, method], attempting: null };
          ticket.writable = checkpoint(ticket.attempt);
          return result;
        },
      };
      return ticket;
    },
  };
}

/** @typedef {ReturnType<ReturnType<typeof createInboundDecisions>['start']>} InboundDecision */

module.exports = { createInboundDecisions, EFFECTS };
