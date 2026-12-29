// @ts-check
'use strict';

const { createHash } = require('node:crypto');
const { createDbStateStore } = require('./db');
const log = require('../core/log');

// Each of 10,000 journaled events can retire an original and an edit under two verified IDs.
const HISTORY_LIMIT = 40_000;
const EFFECTS = new Map([
  ['blockContact', '封鎖'],
  ['saveContactName', '改名'],
  ['muteChat', '靜音'],
  ['archiveChat', '收埋對話'],
  ['deleteContactName', '移除標籤'],
]);

/**
 * @typedef {Object} InboundAttempt
 * @property {string} key
 * @property {string|null} [aliasKey]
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
 * An edit is identified by its own ID as well as its content, so returning to earlier
 * text is a new revision. Events journaled by an older bridge carry no edit ID and keep
 * the content-only identity they were recorded under.
 */
function inboundRevision(accountId, chatId, messageId, editedBody, editId) {
  const source = digest([accountId, chatId, messageId]);
  const key = editedBody == null ? source : digest(editId ? [source, editedBody, editId] : [source, editedBody]);
  return { source, key };
}

function validKey(key) {
  return typeof key === 'string' && /^[\w-]{43}$/.test(key);
}

function validAttempt(row) {
  return row && validKey(row.key) && (row.aliasKey == null || validKey(row.aliasKey)) &&
    typeof row.accountId === 'string' && row.accountId &&
    typeof row.chatId === 'string' && row.chatId && typeof row.listName === 'string' &&
    (row.digits === null || (typeof row.digits === 'string' && /^\d+$/.test(row.digits))) &&
    typeof row.at === 'string' && Array.isArray(row.confirmed) &&
    (row.notified === undefined || typeof row.notified === 'boolean') &&
    row.confirmed.every((method) => EFFECTS.has(method)) &&
    (row.attempting === null || EFFECTS.has(row.attempting));
}

const LEGACY_CORRUPT_KEY = 'legacy_corrupt:inbound-decisions';

function readInboundRaw(db) {
  const completed = db.prepare('SELECT key FROM inbound_completed ORDER BY seq ASC')
    .all().map((row) => String(row.key));
  const pending = [];
  for (const row of db.prepare('SELECT data_json FROM inbound_pending ORDER BY rowid ASC').all()) {
    try {
      const parsed = JSON.parse(String(row.data_json));
      if (validAttempt(parsed)) pending.push(parsed);
    } catch { /* skip malformed row */ }
  }
  const offered = db.prepare('SELECT key, poll_id FROM inbound_offered ORDER BY seq ASC')
    .all().map((row) => /** @type {[string, string]} */ ([String(row.key), String(row.poll_id)]));
  const revisions = db.prepare('SELECT source, key FROM inbound_revisions ORDER BY seq ASC')
    .all().map((row) => /** @type {[string, string]} */ ([String(row.source), String(row.key)]));
  return { version: 1, completed, pending, offered, revisions };
}

function writeInboundRaw(db, state) {
  if (state && state.incremental === true) {
    if (state.completedRemoved && state.completedRemoved.length > 0) {
      const delCompleted = db.prepare('DELETE FROM inbound_completed WHERE key = ?');
      for (const key of state.completedRemoved) delCompleted.run(key);
    }
    if (state.completedAdded && state.completedAdded.length > 0) {
      const insCompleted = db.prepare('INSERT OR IGNORE INTO inbound_completed (key) VALUES (?)');
      for (const key of state.completedAdded) insCompleted.run(key);
    }
    if (state.pendingDeleted && state.pendingDeleted.length > 0) {
      const delPending = db.prepare('DELETE FROM inbound_pending WHERE key = ?');
      for (const key of state.pendingDeleted) delPending.run(key);
    }
    if (state.pendingUpserted && state.pendingUpserted.length > 0) {
      const upsertPending = db.prepare(
        'INSERT INTO inbound_pending (key, account_id, data_json) VALUES (?, ?, ?) ' +
        'ON CONFLICT(key) DO UPDATE SET account_id = excluded.account_id, data_json = excluded.data_json',
      );
      for (const row of state.pendingUpserted) {
        upsertPending.run(row.key, row.accountId || '', JSON.stringify(row));
      }
    }
    if (state.offeredDeleted && state.offeredDeleted.length > 0) {
      const delOffered = db.prepare('DELETE FROM inbound_offered WHERE key = ?');
      for (const key of state.offeredDeleted) delOffered.run(key);
    }
    if (state.offeredUpserted && state.offeredUpserted.length > 0) {
      const upsertOffered = db.prepare(
        'INSERT INTO inbound_offered (key, poll_id) VALUES (?, ?) ' +
        'ON CONFLICT(key) DO UPDATE SET poll_id = excluded.poll_id',
      );
      for (const [key, pollId] of state.offeredUpserted) upsertOffered.run(key, pollId);
    }
    if (state.revisionsDeleted && state.revisionsDeleted.length > 0) {
      const delRevision = db.prepare('DELETE FROM inbound_revisions WHERE source = ?');
      for (const source of state.revisionsDeleted) delRevision.run(source);
    }
    if (state.revisionsUpserted && state.revisionsUpserted.length > 0) {
      const delRevision = db.prepare('DELETE FROM inbound_revisions WHERE source = ?');
      const insRevision = db.prepare('INSERT INTO inbound_revisions (source, key) VALUES (?, ?)');
      for (const [source, key] of state.revisionsUpserted) {
        delRevision.run(source);
        insRevision.run(source, key);
      }
    }
    return;
  }
  db.prepare('DELETE FROM inbound_completed').run();
  db.prepare('DELETE FROM inbound_pending').run();
  db.prepare('DELETE FROM inbound_offered').run();
  db.prepare('DELETE FROM inbound_revisions').run();
  const completedStmt = db.prepare('INSERT OR IGNORE INTO inbound_completed (key) VALUES (?)');
  for (const key of state.completed || []) completedStmt.run(key);
  const pendingStmt = db.prepare(
    'INSERT INTO inbound_pending (key, account_id, data_json) VALUES (?, ?, ?)',
  );
  for (const row of state.pending || []) {
    pendingStmt.run(row.key, row.accountId || '', JSON.stringify(row));
  }
  const offeredStmt = db.prepare(
    'INSERT OR IGNORE INTO inbound_offered (key, poll_id) VALUES (?, ?)',
  );
  for (const [key, pollId] of state.offered || []) offeredStmt.run(key, pollId);
  const revisionsStmt = db.prepare(
    'INSERT OR IGNORE INTO inbound_revisions (source, key) VALUES (?, ?)',
  );
  for (const [source, key] of state.revisions || []) revisionsStmt.run(source, key);
}

function parseInboundState02(state, limit) {
  if (!state || typeof state !== 'object' || state.version !== 1 ||
      !Array.isArray(state.completed) || !state.completed.every(validKey) ||
      !Array.isArray(state.pending) || state.pending.length > limit || !state.pending.every(validAttempt) ||
      !Array.isArray(state.offered) || !state.offered.every((pair) =>
        Array.isArray(pair) && validKey(pair[0]) && typeof pair[1] === 'string' && pair[1]) ||
      (state.revisions !== undefined && (!Array.isArray(state.revisions) || !state.revisions.every((pair) =>
        Array.isArray(pair) && validKey(pair[0]) && validKey(pair[1]))))) {
    log.error('invalid inbound decision history; automatic writes paused');
    throw Object.assign(new Error('invalid inbound decision history'), { code: 'STATE_DB_CORRUPT' });
  }
  return state;
}

/**
 * The cursor acknowledges an ordered stream. These independent receipts survive a
 * cursor rollback, including the gap between sending an effect and receiving its reply.
 * @param {{stateDb?: any, filePath?: string|null, cursorPath?: string|null, dbPath?: string|null, limit?: number, env?: NodeJS.ProcessEnv, onCorrupt?: (reason: string) => any}} [options]
 */
function createInboundDecisions({
  stateDb = null,
  filePath = null,
  cursorPath = null,
  dbPath = null,
  limit = HISTORY_LIMIT,
  env = process.env,
  onCorrupt,
} = {}) {
  const targetPath = filePath ?? cursorPath ?? dbPath ?? null;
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
  let loaded = false;
  let corrupt = false;
  let dirty = false;
  let needsFullSync = false;
  const delta = {
    /** @type {Set<string>} */
    completedAdded: new Set(),
    /** @type {Set<string>} */
    completedRemoved: new Set(),
    /** @type {Map<string, InboundAttempt>} */
    pendingUpserted: new Map(),
    /** @type {Set<string>} */
    pendingDeleted: new Set(),
    /** @type {Map<string, string>} */
    offeredUpserted: new Map(),
    /** @type {Set<string>} */
    offeredDeleted: new Set(),
    /** @type {Map<string, string>} */
    revisionsUpserted: new Map(),
    /** @type {Set<string>} */
    revisionsDeleted: new Set(),
  };

  function clearDelta() {
    delta.completedAdded.clear();
    delta.completedRemoved.clear();
    delta.pendingUpserted.clear();
    delta.pendingDeleted.clear();
    delta.offeredUpserted.clear();
    delta.offeredDeleted.clear();
    delta.revisionsUpserted.clear();
    delta.revisionsDeleted.clear();
  }

  function addCompletedKey(key) {
    if (completed.has(key)) return;
    completed.add(key);
    delta.completedRemoved.delete(key);
    delta.completedAdded.add(key);
  }

  function evictCompletedOverflow() {
    while (completed.size > limit) {
      const oldest = completed.values().next().value;
      if (oldest === undefined) break;
      completed.delete(oldest);
      delta.completedAdded.delete(oldest);
      delta.completedRemoved.add(oldest);
    }
  }

  function removePendingKey(key) {
    if (!pending.delete(key)) return;
    delta.pendingUpserted.delete(key);
    delta.pendingDeleted.add(key);
  }

  function removeOfferedKey(key) {
    if (!offered.delete(key)) return;
    delta.offeredUpserted.delete(key);
    delta.offeredDeleted.add(key);
  }

  function removeRevisionKey(source) {
    if (!revisions.delete(source)) return;
    delta.revisionsUpserted.delete(source);
    delta.revisionsDeleted.add(source);
  }

  const emptyState = () => ({ version: 1, completed: [], pending: [], offered: [], revisions: [] });
  const store = createDbStateStore({
    stateDb,
    dbPath: targetPath,
    env,
    label: 'inbound decisions',
    onCorrupt,
    legacyCorruptKey: LEGACY_CORRUPT_KEY,
    readRaw: readInboundRaw,
    parse: (raw) => parseInboundState02(raw, limit),
    empty: emptyState,
    writeRaw: writeInboundRaw,
  });

  function applyState(state) {
    const trimmed =
      state.completed.length > limit ||
      state.offered.length > limit ||
      Boolean(state.revisions && state.revisions.length > limit);
    for (const key of state.completed.slice(-limit)) completed.add(key);
    for (const row of state.pending) pending.set(row.key, row);
    for (const [key, id] of state.offered.slice(-limit)) offered.set(key, id);
    if (state.revisions) {
      for (const [source, key] of state.revisions.slice(-limit)) revisions.set(source, key);
    }
    clearDelta();
    needsFullSync = trimmed;
  }

  function load() {
    if (loaded || corrupt) return loaded;
    const res = store.load();
    if (res.corrupt) {
      corrupt = true;
      log.error('invalid inbound decision history; automatic writes paused');
      return false;
    }
    if (res.transientError) return false;
    applyState(res.state);
    loaded = true;
    return true;
  }

  function save() {
    if (!load()) return false;
    try {
      const state = needsFullSync
        ? {
            version: 1,
            completed: [...completed],
            pending: [...pending.values()],
            offered: [...offered],
            revisions: [...revisions],
          }
        : {
            incremental: true,
            completedAdded: [...delta.completedAdded],
            completedRemoved: [...delta.completedRemoved],
            pendingUpserted: [...delta.pendingUpserted.values()],
            pendingDeleted: [...delta.pendingDeleted],
            offeredUpserted: [...delta.offeredUpserted],
            offeredDeleted: [...delta.offeredDeleted],
            revisionsUpserted: [...delta.revisionsUpserted],
            revisionsDeleted: [...delta.revisionsDeleted],
          };
      store.write(state);
      clearDelta();
      needsFullSync = false;
      dirty = false;
      return true;
    } catch (err) {
      needsFullSync = true;
      log.error('inbound decision save failed', { code: err && err.code });
      return false;
    }
  }

  /**
   * @param {string} key
   * @param {string|null} [aliasKey]
   * @param {string} [source]
   */
  function markCompleted(key, aliasKey = pending.get(key)?.aliasKey, source) {
    removePendingKey(key);
    removeOfferedKey(key);
    if (source && revisions.get(source) === key) removeRevisionKey(source);
    addCompletedKey(key);
    if (aliasKey) addCompletedKey(aliasKey);
    evictCompletedOverflow();
    dirty = true;
  }

  // Keep completed decisions in memory even when persisting the final receipt fails.
  // The pre-write attempt is still on disk, so a restart can only offer recovery.
  /**
   * @param {string} key
   * @param {string|null} [aliasKey]
   * @param {string} [source]
   */
  function complete(key, aliasKey = pending.get(key)?.aliasKey, source) {
    if (!load()) return false;
    markCompleted(key, aliasKey, source);
    return save();
  }

  function alreadyHandled(key) {
    if (completed.has(key) || pending.has(key)) return true;
    for (const row of pending.values()) {
      if (row.aliasKey === key) return true;
    }
    return false;
  }

  /** @param {InboundAttempt} row */
  function checkpoint(row) {
    const previous = pending.get(row.key);
    if (!previous && pending.size >= limit) return false;
    pending.set(row.key, row);
    delta.pendingDeleted.delete(row.key);
    delta.pendingUpserted.set(row.key, row);
    if (save()) return true;
    if (previous) pending.set(row.key, previous);
    else pending.delete(row.key);
    needsFullSync = true;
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
    start({ accountId, chatId, messageId, editedBody, editId, reviewQueue, onAlias }) {
      const { source, key } = inboundRevision(accountId, chatId, messageId, editedBody, editId);
      const identified = [accountId, chatId, messageId].every((id) => typeof id === 'string' && id.trim());
      const available = identified && load();
      function reconcileOffer(revision, peer) {
        const pollId = offered.get(revision);
        if (!available || !pollId) return;
        let row;
        try {
          row = reviewQueue?.get?.(pollId);
          if (!row && typeof reviewQueue?.reconcileReviewReservation === 'function') {
            row = reviewQueue.reconcileReviewReservation(pollId, { accountId, chatId: peer, messageId });
          }
        } catch {
          // A transient queue write failure leaves the offer journaled for the next replay.
          return;
        }
        if (row?.accountId === accountId && row.chatId === peer && row.messageId === messageId) {
          complete(revision, undefined, revision === key ? source : undefined);
        }
      }
      reconcileOffer(key, chatId);
      const replay = available && alreadyHandled(key);
      // An edit can be the first event we see, including a caption cleared to empty.
      const isEdit = !replay && available && editedBody != null && key !== source;
      const protectOriginal = isEdit && !alreadyHandled(source);
      const prevEdit = isEdit ? revisions.get(source) : null;
      const retirePrevEdit = Boolean(prevEdit && prevEdit !== key && !alreadyHandled(prevEdit));
      let writable = !replay && available;
      if (isEdit) {
        const recordRevision = prevEdit !== key;
        if (protectOriginal) markCompleted(source);
        if (retirePrevEdit && prevEdit) markCompleted(prevEdit);
        if (recordRevision) {
          revisions.delete(source);
          revisions.set(source, key);
          delta.revisionsDeleted.delete(source);
          delta.revisionsUpserted.set(source, key);
          while (revisions.size > limit) {
            const oldest = revisions.keys().next().value;
            if (oldest === undefined) break;
            removeRevisionKey(oldest);
          }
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
        aliasId: /** @type {string|null} */ (null),
        aliasKey: /** @type {string|null} */ (null),
        aliasSource: /** @type {string|null} */ (null),
        reviewedEdit() {
          if (!available || editedBody == null) return false;
          const card = reviewQueue?.findOpenByMessageId?.(messageId);
          if (!card?.chatId || card.chatId === chatId || card.accountId !== accountId) return false;
          const peer = inboundRevision(accountId, card.chatId, messageId, editedBody, editId);
          reconcileOffer(peer.key, card.chatId);
          return alreadyHandled(peer.key);
        },
        bindAlias(alias) {
          ticket.aliasId = alias;
          if (!available) return;
          const peer = inboundRevision(accountId, alias, messageId, editedBody, editId);
          ticket.aliasKey = peer.key;
          ticket.aliasSource = peer.source;
          reconcileOffer(peer.key, alias);
          if (peer.key !== peer.source && !alreadyHandled(peer.source) && !complete(peer.source)) ticket.writable = false;
          onAlias?.(peer.source, peer.key);
        },
        duplicate() {
          return !ticket.attempt && (alreadyHandled(key) || Boolean(ticket.aliasKey && alreadyHandled(ticket.aliasKey)));
        },
        replay,
        writable,
        restored: false,
        canWrite() {
          if (offered.has(key) || (ticket.aliasKey && offered.has(ticket.aliasKey))) return false;
          return ticket.writable && !ticket.restored && !ticket.attempt?.attempting && !ticket.duplicate();
        },
        listName: '',
        digits: /** @type {string|null} */ (null),
        attempt: /** @type {InboundAttempt|null} */ (null),
        receiptSent: false,
        undoQueued: false,
        noteReview(id) {
          if (!id || !identified || !load() || pending.has(key)) return;
          offered.set(key, id);
          delta.offeredDeleted.delete(key);
          delta.offeredUpserted.set(key, id);
          while (offered.size > limit) {
            const oldest = offered.keys().next().value;
            if (oldest === undefined) break;
            removeOfferedKey(oldest);
          }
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
          if (!complete(key, ticket.aliasKey, source)) ticket.writable = false;
        },
        async write(method, send) {
          const previous = ticket.attempt;
          const row = {
            key, aliasKey: ticket.aliasKey, accountId, chatId, listName: ticket.listName.slice(0, 256), digits: ticket.digits,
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
