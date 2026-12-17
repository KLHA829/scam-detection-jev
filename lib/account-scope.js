// @ts-check
'use strict';

const MAX_ACCOUNTS = 20;

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function normalizeAccountId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed || null;
}

/**
 * @param {unknown} reason
 * @returns {boolean}
 */
function isLogoutDisconnectReason(reason) {
  return /logged[_ -]?out|logout|device[_ -]?removed/i.test(String(reason || ''));
}

/**
 * Shared account-partitioned state container for per-account JSON stores.
 *
 * Lifecycle modes:
 * - `'unscoped'`: before any `setAccount(...)` call (standalone tests and legacy files).
 *   Reads/writes target the unscoped bucket and serialize in the legacy flat format when
 *   no account partitions exist.
 * - `'scoped'`: an account is linked (`currentAccountId` is non-null). Reads/writes target
 *   only `buckets.get(currentAccountId)`. On the first transition from `'unscoped'` to
 *   `'scoped'`, that account is recorded as `legacyOwnerAccountId` and any legacy unscoped
 *   data (already loaded or recovered later after a transient startup read error) migrates
 *   only into `legacyOwnerAccountId`'s bucket — never into a different account.
 * - `'logged_out'`: after `setAccount(null)` (logout / QR). Reads see no entries, writes
 *   are ignored, and existing per-account buckets remain intact so a same-account re-link
 *   restores state without leaking it to another account. If `setAccount(null)` happens
 *   before any account was ever bound, legacy unscoped ownership is unknown, so newly
 *   linked accounts cannot claim legacy flat-file data.
 *
 * @template T
 * @template R
 * @param {{
 *   createBucket: () => T,
 *   isEmpty: (bucket: T) => boolean,
 *   parseBucket: (raw: any) => R,
 *   applyParsed: (bucket: T, parsed: R) => void,
 *   mergeRecoveredBucket: (bucket: T, parsed: R) => void,
 *   serializeBucket: (bucket: T) => any,
 *   maxAccounts?: number,
 * }} options
 */
function createAccountPartition({
  createBucket,
  isEmpty,
  parseBucket,
  applyParsed,
  mergeRecoveredBucket,
  serializeBucket,
  maxAccounts = MAX_ACCOUNTS,
}) {
  const accountCap = Math.max(1, Math.floor(Number(maxAccounts) || MAX_ACCOUNTS));
  /** @type {Map<string, T>} */
  const buckets = new Map();
  /** @type {T} */
  let unscoped = createBucket();
  /** @type {'unscoped' | 'scoped' | 'logged_out'} */
  let mode = 'unscoped';
  /** @type {string | null} */
  let currentAccountId = null;
  /** @type {string | null} */
  let legacyOwnerAccountId = null;
  /** @type {boolean} */
  let legacyClaimBlocked = false;
  /** @type {boolean} */
  let legacyMigratedPendingPersist = false;

  /**
   * @param {string} acctId
   * @param {T} bucket
   */
  function setBoundedBucket(acctId, bucket) {
    buckets.delete(acctId);
    buckets.set(acctId, bucket);
    while (buckets.size > accountCap) {
      const oldest = buckets.keys().next().value;
      if (oldest === undefined) break;
      buckets.delete(oldest);
    }
  }

  /**
   * @param {string} acctId
   * @returns {T}
   */
  function getOrCreateBucket(acctId) {
    let bucket = buckets.get(acctId);
    if (!bucket) {
      bucket = createBucket();
      setBoundedBucket(acctId, bucket);
    } else {
      buckets.delete(acctId);
      buckets.set(acctId, bucket);
    }
    return bucket;
  }

  /** @returns {{ byAccount: Array<[string, R]>, unscoped: R }} */
  function empty() {
    return { byAccount: [], unscoped: parseBucket(null) };
  }

  /**
   * @param {any} raw
   * @returns {{ byAccount: Array<[string, R]>, unscoped: R }}
   */
  function parse(raw) {
    if (
      raw &&
      typeof raw === 'object' &&
      !Array.isArray(raw) &&
      raw.byAccount &&
      typeof raw.byAccount === 'object' &&
      !Array.isArray(raw.byAccount)
    ) {
      /** @type {Array<[string, R]>} */
      const byAccount = [];
      for (const [rawId, rawBucket] of Object.entries(raw.byAccount)) {
        const acctId = normalizeAccountId(rawId);
        if (!acctId) continue;
        byAccount.push([acctId, parseBucket(rawBucket)]);
      }
      return { byAccount, unscoped: parseBucket(null) };
    }
    return { byAccount: [], unscoped: parseBucket(raw) };
  }

  /**
   * @param {{ byAccount: Array<[string, R]>, unscoped: R }} diskState
   */
  function loadState(diskState) {
    buckets.clear();
    unscoped = createBucket();
    legacyMigratedPendingPersist = false;
    for (const [acctId, parsed] of diskState.byAccount.slice(-accountCap)) {
      const bucket = createBucket();
      applyParsed(bucket, parsed);
      if (!isEmpty(bucket)) setBoundedBucket(acctId, bucket);
    }
    applyParsed(unscoped, diskState.unscoped);
  }

  /**
   * @param {{ byAccount: Array<[string, R]>, unscoped: R }} diskState
   */
  function mergeRecovered(diskState) {
    for (const [acctId, parsed] of diskState.byAccount) {
      const existing = buckets.get(acctId);
      if (!existing) {
        const bucket = createBucket();
        applyParsed(bucket, parsed);
        if (!isEmpty(bucket)) setBoundedBucket(acctId, bucket);
      } else {
        mergeRecoveredBucket(existing, parsed);
        if (isEmpty(existing)) buckets.delete(acctId);
      }
    }
    const probe = createBucket();
    applyParsed(probe, diskState.unscoped);
    if (!isEmpty(probe)) {
      if (mode === 'unscoped') {
        mergeRecoveredBucket(unscoped, diskState.unscoped);
      } else if (legacyOwnerAccountId) {
        const target = getOrCreateBucket(legacyOwnerAccountId);
        mergeRecoveredBucket(target, diskState.unscoped);
        if (isEmpty(target)) buckets.delete(legacyOwnerAccountId);
        else legacyMigratedPendingPersist = true;
      }
    }
  }

  /**
   * @param {string | null | undefined} nextAccountId
   * @returns {{ changed: boolean, migrated: boolean }}
   */
  function setAccount(nextAccountId) {
    const next = normalizeAccountId(nextAccountId);
    if (!next) {
      const changed = mode !== 'logged_out' || currentAccountId !== null;
      if (mode === 'unscoped' && !legacyOwnerAccountId) {
        legacyClaimBlocked = true;
      }
      mode = 'logged_out';
      currentAccountId = null;
      unscoped = createBucket();
      return { changed, migrated: false };
    }
    let migrated = false;
    if (!legacyOwnerAccountId && !legacyClaimBlocked) {
      legacyOwnerAccountId = next;
    }
    if (mode === 'unscoped' && !isEmpty(unscoped)) {
      const existing = buckets.get(next);
      if (!existing) {
        setBoundedBucket(next, unscoped);
      } else {
        mergeRecoveredBucket(existing, parseBucket(serializeBucket(unscoped)));
      }
      unscoped = createBucket();
      migrated = true;
    } else if (legacyMigratedPendingPersist && next === legacyOwnerAccountId) {
      legacyMigratedPendingPersist = false;
      migrated = true;
    }
    const changed = mode !== 'scoped' || currentAccountId !== next;
    mode = 'scoped';
    currentAccountId = next;
    if (buckets.has(next)) {
      const bucket = /** @type {T} */ (buckets.get(next));
      buckets.delete(next);
      buckets.set(next, bucket);
    }
    return { changed, migrated };
  }

  /** @returns {T | null} */
  function readBucket() {
    if (mode === 'logged_out') return null;
    if (mode === 'unscoped') return unscoped;
    if (!currentAccountId) return null;
    return buckets.get(currentAccountId) || null;
  }

  /** @returns {T | null} */
  function writeBucket() {
    if (mode === 'logged_out') return null;
    if (mode === 'unscoped') return unscoped;
    if (!currentAccountId) return null;
    return getOrCreateBucket(currentAccountId);
  }

  function clearCurrentBucket() {
    if (mode === 'logged_out') return false;
    if (mode === 'unscoped') {
      unscoped = createBucket();
      return true;
    }
    if (!currentAccountId) return false;
    buckets.delete(currentAccountId);
    return true;
  }

  /** @returns {any} */
  function serialize() {
    for (const [acctId, bucket] of [...buckets.entries()]) {
      if (isEmpty(bucket)) buckets.delete(acctId);
    }
    if (mode === 'unscoped' && buckets.size === 0) {
      return serializeBucket(unscoped);
    }
    /** @type {Record<string, any>} */
    const byAccount = {};
    for (const [acctId, bucket] of buckets) {
      if (!isEmpty(bucket)) byAccount[acctId] = serializeBucket(bucket);
    }
    return { version: 2, byAccount };
  }

  return {
    parse,
    empty,
    loadState,
    mergeRecovered,
    setAccount,
    accountId() {
      return currentAccountId;
    },
    isLoggedOut() {
      return mode === 'logged_out';
    },
    readBucket,
    writeBucket,
    clearCurrentBucket,
    serialize,
  };
}

/**
 * Apply `setAccount(accountId)` to every per-account store that supports it.
 * @param {Array<{ setAccount?: (accountId: string | null) => any } | null | undefined>} stores
 * @param {string | null} accountId
 */
function setAccountOnStores(stores, accountId) {
  const normalized = normalizeAccountId(accountId);
  for (const store of stores) {
    if (store && typeof store.setAccount === 'function') {
      store.setAccount(normalized);
    }
  }
}

module.exports = {
  MAX_ACCOUNTS,
  normalizeAccountId,
  isLogoutDisconnectReason,
  createAccountPartition,
  setAccountOnStores,
};
