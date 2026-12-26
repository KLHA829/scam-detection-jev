// @ts-check
'use strict';

const path = require('path');
const { createDbStateStore } = require('./db');
const { normalizeAccountId } = require('./account');

const MAX_ITEMS = 500;
const DEFAULT_MAX_OPEN = 200;
let reservationSequence = 0;

function sameSourceMessageId(stored, incoming) {
  return Boolean(stored && incoming && stored === incoming);
}

function maxOpenFromEnv(env) {
  const raw = env && env.REVIEW_QUEUE_MAX_OPEN;
  if (raw == null || String(raw).trim() === '') return DEFAULT_MAX_OPEN;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_MAX_OPEN;
}

function isReviewCardItem(item) {
  if (!item || item.reminderOf) return false;
  return !item.kind || item.kind === 'review';
}

function queueFullError(maxOpen) {
  const err = new Error(`review queue open card cap reached (${maxOpen})`);
  // @ts-ignore custom error code
  err.code = 'REVIEW_QUEUE_FULL';
  return err;
}

function newReservationKey(messageId) {
  reservationSequence += 1;
  const stamp = Date.now().toString(36);
  const salt = Math.random().toString(36).slice(2, 8);
  return `pending-review:${messageId || 'nomsg'}:${stamp}:${reservationSequence}:${salt}`;
}

function defaultReviewQueuePath(env = process.env) {
  if (env && env.REVIEW_QUEUE_PATH) return env.REVIEW_QUEUE_PATH;
  return path.join(process.cwd(), 'review-queue.json');
}

function parseQueueItems(raw) {
  if (!raw || typeof raw !== 'object' || !raw.items || typeof raw.items !== 'object' || Array.isArray(raw.items)) {
    return {};
  }
  /** @type {Record<string, any>} */
  const out = {};
  for (const [key, item] of Object.entries(raw.items)) {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      out[key] = item;
    }
  }
  return out;
}

function trimItems(items) {
  const entries = Object.entries(items);
  if (entries.length <= MAX_ITEMS) return items;
  const resolved = entries
    // A claimed poll is still being acted on and must stay releasable.
    .filter(([, item]) => item && item.resolved && !item.claimed)
    .sort((a, b) => String(a[1].resolvedAt || '').localeCompare(String(b[1].resolvedAt || '')));
  const next = { ...items };
  const overflow = entries.length - MAX_ITEMS;
  for (let i = 0; i < overflow && i < resolved.length; i += 1) {
    delete next[resolved[i][0]];
  }
  return next;
}

function hasOutcome(item, items) {
  const action = (item.claimedBy ? items[item.claimedBy] : item)?.guidedAction;
  return Boolean(action && (action.receipt || action.choice === 'leave' || action.choice === 'keep' ||
    !action.effects || Object.keys(action.effects).length));
}

/**
 * An attempted change is never offered again. Keep the claim and its siblings
 * closed until the owner gets the receipt and any outstanding undo. A new
 * choice is safe before dispatch. Older queues lack per-effect checkpoints.
 */
function reopenClaimed(items) {
  const next = { ...items };
  for (const [pollId, item] of Object.entries(items)) {
    if (!item || !item.claimed) continue;
    if (hasOutcome(item, items)) continue;
    const rest = { ...item, resolved: false, reopened: true };
    if (!item.kind && !item.reminderOf) {
      rest.repoll = true;
      rest.afterRestart = true;
    }
    delete rest.claimed;
    delete rest.claimedBy;
    delete rest.guidedAction;
    delete rest.resolvedAt;
    next[pollId] = rest;
  }
  return next;
}

const LEGACY_CORRUPT_KEY = 'legacy_corrupt:review-queue';

function readReviewItemsRaw(db) {
  const rows = db.prepare('SELECT poll_id, data_json FROM review_items ORDER BY rowid ASC').all();
  /** @type {Record<string, any>} */
  const items = {};
  for (const row of rows) {
    try {
      const item = JSON.parse(String(row.data_json));
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        items[String(row.poll_id)] = item;
      }
    } catch { /* skip malformed row */ }
  }
  return { items };
}

function writeReviewItemsRaw(db, raw) {
  const items =
    raw && typeof raw === 'object' && raw.items && typeof raw.items === 'object' && !Array.isArray(raw.items)
      ? raw.items
      : raw && typeof raw === 'object' && !Array.isArray(raw)
        ? raw
        : {};
  const existing = new Map();
  for (const row of db.prepare('SELECT poll_id, data_json FROM review_items').all()) {
    existing.set(String(row.poll_id), String(row.data_json));
  }
  const upsert = db.prepare(
    'INSERT INTO review_items (poll_id, account_id, chat_id, message_id, kind, resolved, claimed, resolved_at, created_at, data_json) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
    'ON CONFLICT(poll_id) DO UPDATE SET account_id = excluded.account_id, chat_id = excluded.chat_id, ' +
    'message_id = excluded.message_id, kind = excluded.kind, resolved = excluded.resolved, ' +
    'claimed = excluded.claimed, resolved_at = excluded.resolved_at, created_at = excluded.created_at, ' +
    'data_json = excluded.data_json',
  );
  const seen = new Set();
  for (const [pollId, item] of Object.entries(items)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const key = String(pollId);
    const json = JSON.stringify(item);
    seen.add(key);
    if (existing.get(key) === json) continue;
    upsert.run(
      key,
      normalizeAccountId(item.accountId) || null,
      typeof item.chatId === 'string' ? item.chatId : null,
      typeof item.messageId === 'string' ? item.messageId : null,
      typeof item.kind === 'string' ? item.kind : null,
      item.resolved ? 1 : 0,
      item.claimed ? 1 : 0,
      typeof item.resolvedAt === 'string' ? item.resolvedAt : null,
      typeof item.createdAt === 'string' ? item.createdAt : null,
      json,
    );
  }
  const del = db.prepare('DELETE FROM review_items WHERE poll_id = ?');
  for (const pollId of existing.keys()) {
    if (!seen.has(pollId)) del.run(pollId);
  }
}

/** @param {{ filePath?: string | null, env?: NodeJS.ProcessEnv, stateDb?: any, onCorrupt?: (reason: string) => any }} [options] */
function createReviewQueue({ filePath = null, env = process.env, stateDb = null, onCorrupt } = {}) {
  const maxOpen = maxOpenFromEnv(env);
  let data = { items: /** @type {Record<string, any>} */ ({}) };
  /** @type {Map<string, { reason: string, at: string }>} */
  const pendingVoids = new Map();
  /** @type {Map<string, { reason: string, at: string }>} */
  const pendingMessageVoids = new Map();
  const voidedInFlightPolls = new Map();
  const consumptions = new WeakMap();
  /** @type {string | null} */
  let currentAccountId = null;
  let loggedOut = false;

  /** @param {any} item */
  function belongsToCurrentAccount(item) {
    if (!item) return false;
    if (loggedOut) return false;
    if (item.heldFor !== undefined) return false;
    if (item.reopened && !item.accountId && currentAccountId) return false;
    if (currentAccountId && item.accountId && item.accountId !== currentAccountId) return false;
    return true;
  }

  /** Cards kept for another account cannot be answered here, so they do not use this one's cap. */
  function countOpenReviews() {
    return Object.values(data.items)
      .filter((item) => isReviewCardItem(item) && !item.resolved && belongsToCurrentAccount(item)).length;
  }
  let dirty = false;

  function pendingMessageVoidFor(storedMessageId) {
    for (const [messageId, voided] of pendingMessageVoids) {
      if (sameSourceMessageId(storedMessageId, messageId)) return voided;
    }
    return null;
  }

  const store = createDbStateStore({
    stateDb,
    dbPath: filePath,
    env,
    label: 'review queue',
    onCorrupt,
    legacyCorruptKey: LEGACY_CORRUPT_KEY,
    readRaw: readReviewItemsRaw,
    parse: parseQueueItems,
    empty: () => ({}),
    writeRaw: writeReviewItemsRaw,
    mergeRecovered(diskItems) {
      const recovered = {};
      for (const [pollId, row] of Object.entries(diskItems)) {
        const pendingVoid =
          row && !row.resolved && row.kind !== 'unblock' && row.messageId
            ? pendingMessageVoidFor(row.messageId)
            : null;
        if (pendingVoid) dirty = true;
        recovered[pollId] = pendingVoid
          ? { ...row, resolved: true, resolvedAt: pendingVoid.at, voidReason: pendingVoid.reason }
          : row;
      }
      data = { items: trimItems({ ...reopenClaimed(recovered), ...data.items }) };
      pendingMessageVoids.clear();
    },
  });
  const pathName = store.path;

  data = { items: reopenClaimed(store.load().state) };

  /** Unsaved transitions (voids, settles, retirements, releases) flush once storage recovers, so a restart cannot revive or lose them. */
  function recover() {
    const readable = store.recover();
    if (readable && (dirty || pendingVoids.size > 0)) {
      try {
        save();
      } catch { /* best-effort save before throwing */ }
    }
    return readable;
  }

  function save(items = data.items, remove = []) {
    let next = { items };
    /** @type {string[]} */
    let flushedVoids = [];
    store.write(() => {
      const merged = { ...data.items, ...items };
      for (const id of remove) delete merged[id];
      flushedVoids = [];
      if (pendingVoids.size > 0) {
        for (const [pollId, pending] of pendingVoids) {
          const row = merged[pollId];
          if (row && (!row.resolved || row.claimed) && row.kind !== 'unblock') {
            const nextRow = {
              ...row,
              resolved: true,
              resolvedAt: row.resolvedAt || pending.at,
              voidReason: pending.reason,
            };
            delete nextRow.claimed;
            merged[pollId] = nextRow;
          }
          flushedVoids.push(pollId);
        }
      }
      next = { items: trimItems(merged) };
      return next;
    });
    data = next;
    dirty = false;
    for (const pollId of flushedVoids) pendingVoids.delete(pollId);
    for (const pollId of voidedInFlightPolls.keys()) {
      if (!data.items[pollId]) voidedInFlightPolls.delete(pollId);
    }
  }

  /**
   * Persist a post-action transition whose external effect already happened: on a transient
   * write failure, keep the new state in memory and mark dirty so recover()/save() flushes it.
   * @param {Record<string, any>} items
   */
  function saveDurable(items) {
    try {
      save(items);
    } catch (err) {
      data.items = trimItems({ ...data.items, ...items });
      dirty = true;
      throw err;
    }
  }

  return {
    path: pathName,
    accountId() {
      return currentAccountId;
    },
    /** @param {string | null | undefined} nextAccountId */
    setAccount(nextAccountId) {
      const next = normalizeAccountId(nextAccountId);
      if (!next) {
        loggedOut = true;
        currentAccountId = null;
        return;
      }
      loggedOut = false;
      currentAccountId = next;
    },
    get(pollId) {
      if (!pollId) return null;
      recover();
      return data.items[pollId] || null;
    },
    findOpenByMessageId(messageId) {
      if (!messageId) return null;
      recover();
      return (
        Object.entries(data.items).find(
          ([pollId, item]) =>
            belongsToCurrentAccount(item) &&
            !item.resolved &&
            !item.pendingReview &&
            !pendingVoids.has(pollId) &&
            sameSourceMessageId(item.messageId, messageId),
        )?.[1] || null
      );
    },
    add(record) {
      if (!record || !record.pollId) throw new Error('review poll id required');
      recover();
      const storedRecord =
        currentAccountId && record.accountId === undefined
          ? { ...record, accountId: currentAccountId }
          : record;
      if (isReviewCardItem(storedRecord) && !storedRecord.resolved) {
        const existing = data.items[storedRecord.pollId];
        const replacingOpen = isReviewCardItem(existing) && !existing.resolved;
        if (!replacingOpen && countOpenReviews() >= maxOpen) {
          throw queueFullError(maxOpen);
        }
      }
      const items = { ...data.items, [storedRecord.pollId]: storedRecord };
      // Keep already-sent unblock polls actionable in this process and flush once storage recovers.
      if (storedRecord.kind === 'unblock') saveDurable(items);
      else save(items);
      return storedRecord;
    },
    openReviewCount() {
      recover();
      return countOpenReviews();
    },
    maxOpenReviews() {
      recover();
      return maxOpen;
    },
    reviewQueueFull() {
      recover();
      return countOpenReviews() >= maxOpen;
    },
    clearOpenReviews(reason = 'bulk_cleared') {
      recover();
      const matches = Object.entries(data.items).filter(([pollId, item]) =>
        item &&
        belongsToCurrentAccount(item) &&
        (!item.kind || item.kind === 'review') &&
        !item.resolved &&
        !item.pendingReview &&
        !item.claimed &&
        !pendingVoids.has(pollId));
      if (matches.length === 0) return 0;
      const items = { ...data.items };
      const at = new Date().toISOString();
      let cleared = 0;
      for (const [pollId, item] of matches) {
        if (isReviewCardItem(item)) cleared += 1;
        const next = { ...item, resolved: true, resolvedAt: at, voidReason: reason };
        delete next.repoll;
        delete next.reopened;
        items[pollId] = next;
      }
      save(items);
      return cleared;
    },
    /**
     * Persist a pending review card before its poll is sent, so a crash or failed
     * attach cannot leave an answerable-looking poll with no queue row.
     * @param {Record<string, any>} record
     * @returns {string} durable reservation key
     */
    reserveReview(record) {
      recover();
      if (!record || typeof record !== 'object') throw new Error('review reservation required');
      const storedRecord =
        currentAccountId && record.accountId === undefined
          ? { ...record, accountId: currentAccountId }
          : record;
      const stale = record.messageId
        ? Object.entries(data.items)
          .filter(([, item]) =>
            item && item.pendingReview && !item.resolved &&
            sameSourceMessageId(item.messageId, record.messageId) &&
            item.chatId === record.chatId &&
            (item.accountId ?? null) === (storedRecord.accountId ?? null))
          .map(([key]) => key)
        : [];
      if (countOpenReviews() - stale.length >= maxOpen) {
        throw queueFullError(maxOpen);
      }
      const reservationKey = newReservationKey(record.messageId);
      /** @type {Record<string, any>} */
      const reservation = {
        ...storedRecord,
        pollId: reservationKey,
        reservationKey,
        pendingReview: true,
        resolved: false,
      };
      delete reservation.voidReason;
      delete reservation.resolvedAt;
      delete reservation.heldFor;
      const items = { ...data.items, [reservationKey]: reservation };
      save(items, stale);
      return reservationKey;
    },
    /**
     * Attach the sent poll id to a reserved review card in one durable transition.
     * @param {string} reservationKey
     * @param {string} pollId
     * @param {Record<string, any>} [patch]
     */
    finalizeReviewReservation(reservationKey, pollId, patch = {}) {
      recover();
      if (!reservationKey) throw new Error('review reservation key required');
      if (!pollId) throw new Error('review poll id required');
      const row = data.items[reservationKey];
      if (!row) {
        if (data.items[pollId]) return data.items[pollId];
        throw new Error('review reservation not found');
      }
      const finalized = { ...row, ...patch, pollId };
      if (row.resolved && !patch.resolved) {
        finalized.resolved = true;
        if (row.resolvedAt) finalized.resolvedAt = row.resolvedAt;
        if (row.voidReason) finalized.voidReason = row.voidReason;
      }
      delete finalized.reservationKey;
      delete finalized.pendingReview;
      const items = { ...data.items, [pollId]: finalized };
      const remove = pollId === reservationKey ? [] : [reservationKey];
      if (remove.length) delete items[reservationKey];
      try {
        save(items, remove);
      } catch (err) {
        const next = { ...data.items, [pollId]: finalized };
        if (remove.length) delete next[reservationKey];
        data.items = trimItems(next);
        dirty = true;
        throw err;
      }
      return data.items[pollId] || finalized;
    },
    /** Remove a reservation when no poll was delivered; replay can then try cleanly. */
    cancelReviewReservation(reservationKey) {
      recover();
      if (!reservationKey) return null;
      const row = data.items[reservationKey];
      if (!row) return null;
      if (row.resolved && row.voidReason) return row;
      const items = { ...data.items };
      delete items[reservationKey];
      try {
        save(items, [reservationKey]);
      } catch (err) {
        const next = { ...data.items };
        delete next[reservationKey];
        data.items = trimItems(next);
        dirty = true;
        throw err;
      }
      return row;
    },
    /**
     * Recover a poll sent just before a crash for a still-pending reservation.
     * @param {string} pollId
     * @param {{ accountId?: string|null, chatId?: string, messageId?: string|null }} [match]
     */
    reconcileReviewReservation(pollId, match = {}) {
      recover();
      if (!pollId || !match.messageId) return null;
      const found = Object.entries(data.items).find(([key, item]) =>
        item && item.pendingReview && item.reservationKey === key &&
        sameSourceMessageId(item.messageId, match.messageId) &&
        (!match.chatId || item.chatId === match.chatId) &&
        (!match.accountId || item.accountId == null || item.accountId === match.accountId));
      if (!found) return null;
      return this.finalizeReviewReservation(found[0], pollId);
    },
    /** @param {string} pollId @param {import('../core/types').GuidedAction} [action] */
    consume(pollId, action) {
      recover();
      const item = data.items[pollId];
      if (!item || item.resolved || item.reopened || pendingVoids.has(pollId) || !belongsToCurrentAccount(item)) return null;
      if (action && (!action.accountId || (item.accountId && item.accountId !== action.accountId) ||
          (currentAccountId && currentAccountId !== action.accountId))) return null;
      const consumed = {
        ...item, resolved: true, claimed: true, resolvedAt: new Date().toISOString(),
        ...(action ? { accountId: action.accountId, guidedAction: action } : {}),
      };
      const items = { ...data.items, [pollId]: consumed };
      const previous = [[pollId, item]];
      // One answer closes every poll asking the same question: unblock polls for a chat,
      // and a review card together with the polls its reminders re-sent.
      const sameQuestion = item.kind === 'unblock'
        ? (sibling) => Boolean(item.chatId) && sibling.kind === 'unblock' && sibling.chatId === item.chatId
        : (sibling, id) => !item.kind && !sibling.kind &&
            (sibling.reminderOf || id) === (item.reminderOf || pollId);
      {
        for (const [id, sibling] of Object.entries(items)) {
          if (
            id !== pollId &&
            belongsToCurrentAccount(sibling) &&
            !sibling.resolved &&
            sameQuestion(sibling, id)
          ) {
            if (action && sibling.accountId && sibling.accountId !== action.accountId) continue;
            items[id] = {
              ...sibling, resolved: true, claimed: true, resolvedAt: consumed.resolvedAt,
              ...(action ? { accountId: action.accountId, claimedBy: pollId } : {}),
            };
            previous.push([id, sibling]);
          }
        }
      }
      save(items);
      consumptions.set(consumed, previous.map(([id, before]) => ({ id, before, after: items[id] })));
      return consumed;
    },
    /**
     * Keep the claimed row's identity for edit invalidation and sibling rollback.
     * Before dispatch, a failed save authorizes nothing. After a response, keep
     * the observation in memory and flush it with the next successful write.
     * @param {import('../core/types').ReviewQueueRecord} record
     * @param {Partial<import('../core/types').GuidedAction>} patch
     * @param {boolean} [beforeWrite]
     */
    checkpoint(record, patch, beforeWrite = false) {
      recover();
      const previous = record.guidedAction;
      if (!previous || !record.claimed || data.items[record.pollId] !== record ||
          (beforeWrite && !belongsToCurrentAccount(record))) throw new Error('inactive guided action');
      record.guidedAction = { ...previous, ...patch };
      try {
        save();
      } catch (err) {
        if (beforeWrite) record.guidedAction = previous;
        else dirty = true;
        throw err;
      }
    },
    pendingActions(owner) {
      if (!recover() || !owner) return [];
      return Object.values(data.items).filter((item) =>
        item.claimed && item.accountId === owner && item.guidedAction?.accountId === owner && belongsToCurrentAccount(item));
    },
    hasUndo(owner, blockId) {
      recover();
      return Object.values(data.items).some((item) => item.kind === 'unblock' &&
        item.accountId === owner && item.blockId === blockId && item.voidReason !== 'account_changed');
    },
    /** Whether an earlier edit already voided a review card of this message for the current account, or recorded one during a read outage. */
    hasEditVoid(messageId) {
      if (!messageId) return false;
      recover();
      if (loggedOut) return false;
      if (pendingMessageVoidFor(messageId)) return true;
      return Object.entries(data.items).some(([pollId, item]) => {
        if (!item || item.kind || !belongsToCurrentAccount(item) || !sameSourceMessageId(item.messageId, messageId)) {
          return false;
        }
        const pending = pendingVoids.get(pollId);
        const voidReason = item.voidReason || voidedInFlightPolls.get(pollId) || (pending && pending.reason);
        return voidReason === 'edited';
      });
    },
    /** The claimed choice finished (applied or answered), so a restart must not ask again and a later edit no longer voids it mid-run. */
    settle(pollId) {
      recover();
      voidedInFlightPolls.delete(pollId);
      const item = data.items[pollId];
      if (!item) return;
      if (!item.claimed) {
        consumptions.delete(item);
        return;
      }
      const items = { ...data.items };
      const rows = consumptions.get(item) || Object.entries(items)
        .filter(([id, row]) => id === pollId || (row.claimedBy === pollId && row.accountId === item.accountId))
        .map(([id, after]) => ({ id, after }));
      for (const { id, after } of rows) {
        if (items[id] === after) {
          items[id] = { ...after };
          delete items[id].claimed;
        }
      }
      try {
        saveDurable(items);
      } finally {
        consumptions.delete(item);
      }
    },
    /**
     * Close an open item without acting on it, e.g. a reopened poll asked again on a new one.
     * @param {string} pollId
     * @param {string} reason
     */
    retire(pollId, reason) {
      recover();
      const item = data.items[pollId];
      if (!item || item.resolved) return null;
      const next = { ...item, resolved: true, resolvedAt: new Date().toISOString(), voidReason: reason };
      saveDurable({ ...data.items, [pollId]: next });
      return next;
    },
    isPendingVoid(pollId) {
      return pendingVoids.has(pollId);
    },
    /** Why a review card was voided, including a void whose save is still pending. */
    voidReason(pollId) {
      if (!pollId) return null;
      recover();
      const item = data.items[pollId];
      return item?.voidReason || voidedInFlightPolls.get(pollId) || pendingVoids.get(pollId)?.reason || null;
    },
    /** An edit or revoke voided this poll, including while its claimed choice is being applied. */
    isVoided(pollId) {
      return Boolean(
        pendingVoids.has(pollId) ||
        voidedInFlightPolls.has(pollId) ||
        data.items[pollId]?.voidReason,
      );
    },
    voidByMessageId(messageId, reason) {
      if (!messageId) return [];
      recover();
      if (store.isDegraded()) {
        pendingMessageVoids.set(messageId, {
          reason: reason || 'edited',
          at: new Date().toISOString(),
        });
      }
      /** Claimed polls whose choice is still being applied: the edit voids them too. */
      const inFlight = [];
      for (const [pollId, item] of Object.entries(data.items)) {
        if (item && item.resolved && item.kind !== 'unblock' && sameSourceMessageId(item.messageId, messageId) && consumptions.has(item)) {
          voidedInFlightPolls.set(pollId, reason || 'edited');
          inFlight.push({ ...item, voidReason: reason || 'edited' });
        }
      }
      const matches = Object.entries(data.items).filter(
        ([, item]) => item && !item.resolved && item.kind !== 'unblock' && sameSourceMessageId(item.messageId, messageId),
      );
      if (matches.length === 0) return inFlight;
      const items = { ...data.items };
      const at = new Date().toISOString();
      const voided = matches.map(([pollId, item]) => {
        const next = { ...item, resolved: true, resolvedAt: at, voidReason: reason };
        items[pollId] = next;
        return next;
      });
      try {
        save(items);
      } catch (err) {
        // Refuse stale votes even if storage recovers before the edit is retried.
        const voidReason = reason || 'edited';
        for (const [pollId] of matches) {
          pendingVoids.set(pollId, { reason: voidReason, at });
        }
        throw err;
      }
      for (const [pollId] of matches) pendingVoids.delete(pollId);
      return [...voided, ...inFlight];
    },
    /**
     * @param {string} pollId
     * @param {{ sessionEnded?: boolean, accountId?: string|null, currentAccountId?: string|null }} [options]
     */
    release(pollId, options = {}) {
      recover();
      const item = data.items[pollId];
      if (!item || hasOutcome(item, data.items)) return null;
      if (pendingVoids.has(pollId) || voidedInFlightPolls.has(pollId)) {
        const pending = pendingVoids.get(pollId);
        const voidReason =
          voidedInFlightPolls.get(pollId) ||
          (pending && pending.reason) ||
          item.voidReason ||
          'edited';
        const settled = { ...item };
        delete settled.claimed;
        const items = {
          ...data.items,
          [pollId]: {
            ...settled,
            resolved: true,
            resolvedAt: item.resolvedAt || (pending && pending.at) || new Date().toISOString(),
            voidReason,
          },
        };
        // Reminder polls closed by the same answer are voided too, so a restart does not reopen them.
        for (const { id, after } of consumptions.get(item) || []) {
          if (id === pollId || items[id] !== after) continue;
          const sibling = { ...after, voidReason };
          delete sibling.claimed;
          items[id] = sibling;
        }
        try {
          saveDurable(items);
        } finally {
          consumptions.delete(item);
          voidedInFlightPolls.delete(pollId);
          pendingVoids.delete(pollId);
        }
        return null;
      }
      const items = { ...data.items };
      const previous = consumptions.get(item);
      if (previous) {
        for (const { id, before, after } of previous) {
          if (items[id] === after) {
            items[id] = { ...before, resolved: false, ...(item.guidedAction ? { accountId: item.accountId } : {}) };
          }
        }
      } else {
        items[pollId] = { ...item, resolved: false };
        delete items[pollId].resolvedAt;
        delete items[pollId].claimed;
      }
      if (options && options.sessionEnded) {
        const owner = options.accountId ?? item.accountId ?? null;
        const current = options.currentAccountId ?? null;
        const ids = previous ? previous.map(({ id }) => id) : [pollId];
        for (const id of ids) {
          const restored = items[id];
          if (!restored || restored.resolved) continue;
          if (current && owner && current === owner) {
            if (!restored.kind) items[id] = { ...restored, repoll: true };
          } else {
            items[id] = { ...restored, heldFor: owner };
          }
        }
      }
      try {
        saveDurable(items);
      } finally {
        consumptions.delete(item);
      }
      return data.items[pollId];
    },
    /**
     * On logout or account switch: set aside all open queue items (review cards,
     * unblock polls, unblock pickers) created up to `before`, remembering which
     * account they belong to. Held items are neither reminded about nor actionable.
     * @param {string|null} accountId
     * @param {number} [before]
     * @returns {number} items held
     */
    holdOpenReviews(accountId, before = Date.now()) {
      // Unreadable storage may hide another account's items: the caller retries rather than assume none.
      if (!recover()) throw new Error('review queue unreadable');
      const open = Object.entries(data.items).filter(([, item]) =>
        item && !item.resolved && item.heldFor === undefined &&
        !(Date.parse(item.createdAt || '') > before));
      if (open.length === 0) return 0;
      const items = { ...data.items };
      for (const [pollId, item] of open) {
        items[pollId] = { ...item, heldFor: item.accountId || accountId || '' };
      }
      save(items);
      return open.length;
    },
    /**
     * Once an account is linked: its own held items become open again (ordinary review
     * cards are re-polled at the next check); items belonging to another (or an unknown)
     * account are closed, since their polls and contacts belong to that account.
     * @param {string} accountId
     * @returns {number} items closed
     */
    releaseHeldReviews(accountId) {
      // Unreadable storage may hide another account's items: the caller retries rather than assume none.
      if (!recover()) throw new Error('review queue unreadable');
      const held = Object.entries(data.items).filter(([, item]) => item && !item.resolved && item.heldFor !== undefined);
      const foreignOpen = Object.entries(data.items).filter(
        ([, item]) =>
          item &&
          !item.resolved &&
          item.heldFor === undefined &&
          Boolean(item.accountId) &&
          item.accountId !== accountId,
      );
      if (held.length === 0 && foreignOpen.length === 0) return 0;
      const items = { ...data.items };
      const at = new Date().toISOString();
      let closed = 0;
      for (const [pollId, item] of held) {
        const { heldFor, ...rest } = item;
        // Logout wipes the bridge's poll store, so ordinary review cards must be re-polled.
        if (heldFor && heldFor === accountId) {
          items[pollId] = rest.pendingReview ? rest : !rest.kind ? { ...rest, repoll: true } : rest;
        } else {
          items[pollId] = { ...rest, resolved: true, resolvedAt: at, voidReason: 'account_changed' };
          closed += 1;
        }
      }
      for (const [pollId, item] of foreignOpen) {
        items[pollId] = { ...item, resolved: true, resolvedAt: at, voidReason: 'account_changed' };
        closed += 1;
      }
      save(items);
      return closed;
    },
    /** Open review cards, oldest first; held cards and polls re-sent by a reminder are left out. */
    findOpenReview() {
      recover();
      return Object.entries(data.items)
        .filter(([pollId, item]) =>
          belongsToCurrentAccount(item) && !item.resolved && !item.kind && !item.reminderOf &&
          !item.pendingReview && !pendingVoids.has(pollId))
        .map(([pollId, item]) => ({ ...item, pollId }))
        .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    },
    /**
     * Record that a reopened review card's dead poll has been replaced after a same-account re-link.
     * Replacing a poll is recovery, not a reminder, so it does not consume the reminder allowance.
     * @param {string} pollId
     * @param {number} [now]
     * @param {string|null} [replacementPollId]
     */
    noteReviewRepoll(pollId, now = Date.now(), replacementPollId = null) {
      recover();
      const item = data.items[pollId];
      if (!item || item.resolved || !belongsToCurrentAccount(item) || !item.repoll || pendingVoids.has(pollId)) {
        return null;
      }
      const at = new Date(now).toISOString();
      const updated = {
        ...item,
        repoll: undefined,
        remindedAt: at,
      };
      const items = { ...data.items, [pollId]: updated };
      if (replacementPollId) {
        items[replacementPollId] = {
          ...updated,
          pollId: replacementPollId,
          safeFirstReview: true,
          reminderOf: pollId,
          reopened: undefined,
          reminders: undefined,
          remindedAt: undefined,
          createdAt: at,
        };
      }
      saveDurable(items);
      return updated;
    },
    /**
     * @param {string} pollId
     * @param {number} [now]
     */
    noteReviewReminder(pollId, now = Date.now()) {
      recover();
      const item = data.items[pollId];
      if (!item || item.resolved || !belongsToCurrentAccount(item) || item.repoll || pendingVoids.has(pollId)) return null;
      const next = {
        ...item,
        reminders: (Number(item.reminders) || 0) + 1,
        remindedAt: new Date(now).toISOString(),
      };
      save({ ...data.items, [pollId]: next });
      return next;
    },
    findOpenUnblock() {
      recover();
      return Object.entries(data.items)
        .filter(([, item]) => belongsToCurrentAccount(item) && !item.resolved && item.kind === 'unblock')
        .map(([pollId, item]) => ({ pollId, ...item }))
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    },
  };
}

module.exports = {
  DEFAULT_MAX_OPEN,
  defaultReviewQueuePath,
  createReviewQueue,
};
