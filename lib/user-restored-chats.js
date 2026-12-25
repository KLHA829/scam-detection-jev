// @ts-check
'use strict';

const fs = require('fs');
const path = require('path');
const log = require('./log');
const { createRecoverableJsonStore } = require('./json-store');
const { createAccountPartition } = require('./account-scope');
const { notifyOperationalEvent } = require('./caregiver-alert');

const MAX_ENTRIES = 5000;

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} ids
 * @returns {{ ok: boolean, malformed: boolean }}
 */
function validateChatIds(ids) {
  if (!Array.isArray(ids)) return { ok: false, malformed: false };
  const malformed = ids.some((id) => typeof id !== 'string' || id.length === 0);
  return { ok: true, malformed };
}

/**
 * @param {unknown} bucket
 * @returns {{ ok: boolean, malformed: boolean }}
 */
function validateBucket(bucket) {
  if (!isPlainObject(bucket) || !Object.hasOwn(bucket, 'chatIds')) {
    return { ok: false, malformed: false };
  }
  return validateChatIds(bucket.chatIds);
}

/**
 * Structural schema check for user-restored-chats.json. Syntactically valid
 * JSON with the wrong shape must not silently parse as an empty restore set.
 * @param {unknown} raw
 * @returns {{ ok: boolean, malformed: boolean }}
 */
function validateRestoredChatsSchema(raw) {
  if (!isPlainObject(raw)) return { ok: false, malformed: false };
  const hasChatIds = Object.hasOwn(raw, 'chatIds');
  const hasByAccount = Object.hasOwn(raw, 'byAccount');
  const hasLegacy = Object.hasOwn(raw, 'legacy');
  if (!hasChatIds && !hasByAccount && !hasLegacy) {
    return { ok: Object.keys(raw).length === 0, malformed: false };
  }
  let malformed = false;
  if (hasChatIds) {
    const result = validateChatIds(raw.chatIds);
    if (!result.ok) return { ok: false, malformed: false };
    malformed = malformed || result.malformed;
  }
  if (hasByAccount) {
    if (!isPlainObject(raw.byAccount)) return { ok: false, malformed: false };
    for (const bucket of Object.values(raw.byAccount)) {
      const result = validateBucket(bucket);
      if (!result.ok) return { ok: false, malformed: false };
      malformed = malformed || result.malformed;
    }
  }
  if (hasLegacy) {
    const result = validateBucket(raw.legacy);
    if (!result.ok) return { ok: false, malformed: false };
    malformed = malformed || result.malformed;
  }
  return { ok: true, malformed };
}

function backupCorruptFile(filePath, mode) {
  const backup = `${filePath}.corrupt.${Date.now()}`;
  try {
    if (!fs.existsSync(backup)) fs.copyFileSync(filePath, backup);
    if (mode != null && process.platform !== 'win32') {
      try {
        fs.chmodSync(backup, mode);
      } catch {}
    }
  } catch {}
}

function defaultUserRestoredChatsPath(env = process.env) {
  if (env && env.USER_RESTORED_CHATS_PATH) return env.USER_RESTORED_CHATS_PATH;
  return path.join(process.cwd(), 'user-restored-chats.json');
}

function parseChatIds(raw) {
  const ids = raw && raw.chatIds;
  return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string' && id) : [];
}

/**
 * 1:1 chats the user moved out of the archive. The user has overruled an
 * archive there, so model verdicts on that chat only alert the operator, as
 * for a saved contact.
 */
/** @param {{ filePath?: string | null }} [options] */
function createUserRestoredChats({ filePath = null } = {}) {
  const pathName = filePath || null;
  let dirty = false;

  const partition = createAccountPartition({
    createBucket: () => /** @type {Set<string>} */ (new Set()),
    isEmpty: (bucket) => bucket.size === 0,
    parseBucket: parseChatIds,
    applyParsed(bucket, ids) {
      for (const id of ids.slice(-MAX_ENTRIES)) bucket.add(id);
    },
    mergeRecoveredBucket(bucket, diskIds) {
      // Recovered disk IDs go first so newer restores in memory take precedence.
      const merged = new Set(diskIds);
      for (const id of bucket) {
        merged.delete(id);
        merged.add(id);
      }
      while (merged.size > MAX_ENTRIES) {
        const oldest = merged.values().next().value;
        if (oldest === undefined) break;
        merged.delete(oldest);
      }
      bucket.clear();
      for (const id of merged) bucket.add(id);
    },
    serializeBucket(bucket) {
      return { chatIds: [...bucket] };
    },
  });

  let schemaCorrupt = false;
  /** @param {string} reason */
  function markSchemaCorrupt(reason) {
    if (schemaCorrupt) return;
    schemaCorrupt = true;
    if (!pathName) return;
    log.error('user-restored chats has invalid schema; treating every chat as protected until repaired', {
      path: pathName,
      reason,
    });
    backupCorruptFile(pathName, 0o600);
    void Promise.resolve(notifyOperationalEvent('state_corrupt', reason)).catch(() => {});
  }

  /**
   * @param {any} raw
   * @returns {{ byAccount: Array<[string, string[]]>, unscoped: string[], rejected?: boolean }}
   */
  function parseValidated(raw) {
    const validation = validateRestoredChatsSchema(raw);
    if (!validation.ok) {
      markSchemaCorrupt('schema_invalid');
      return { byAccount: [], unscoped: [], rejected: true };
    }
    if (validation.malformed) markSchemaCorrupt('schema_malformed');
    const plain = /** @type {Record<string, any>} */ (raw);
    const input =
      !Object.hasOwn(plain, 'byAccount') && Object.hasOwn(plain, 'legacy') && !Object.hasOwn(plain, 'chatIds')
        ? { chatIds: plain.legacy.chatIds }
        : plain;
    const parsed = partition.parse(input);
    return validation.malformed ? { ...parsed, rejected: false } : parsed;
  }

  const store = createRecoverableJsonStore({
    filePath: pathName,
    label: 'user-restored chats',
    parse: parseValidated,
    empty: partition.empty,
    mergeRecovered(diskState) {
      if (diskState && /** @type {any} */ (diskState).rejected) return;
      partition.mergeRecovered(diskState);
    },
    writeOptions: { mode: 0o600, durable: true },
  });

  let corruptOnLoad = false;
  if (pathName) {
    const loaded = store.load();
    corruptOnLoad = Boolean(loaded.corrupt) || schemaCorrupt;
    if (loaded.corrupt) {
      log.error('user-restored chats corrupt; treating every chat as protected until repaired', {
        path: pathName,
      });
    }
    if (!(loaded.state && /** @type {any} */ (loaded.state).rejected)) {
      partition.loadState(loaded.state);
    }
  }

  function persist() {
    store.write(() => partition.serialize());
  }

  return {
    path: pathName,
    accountId() {
      store.recover();
      return partition.accountId();
    },
    /** @param {string | null | undefined} nextAccountId */
    setAccount(nextAccountId) {
      store.recover();
      const { migrated } = partition.setAccount(nextAccountId);
      if (migrated) {
        try {
          persist();
          dirty = false;
        } catch (err) {
          dirty = true;
          log.warn('failed to save user-restored chats', { error: err && err.message ? err.message : String(err) });
        }
      }
    },
    /** @param {string | null | undefined} chatId */
    record(chatId) {
      const id = chatId == null ? '' : String(chatId);
      if (!id) return;
      store.recover();
      const bucket = partition.writeBucket();
      if (!bucket) return;
      if (bucket.has(id) && !dirty) return;
      bucket.delete(id);
      bucket.add(id);
      while (bucket.size > MAX_ENTRIES) {
        const oldest = bucket.values().next().value;
        if (oldest === undefined) break;
        bucket.delete(oldest);
      }
      try {
        persist();
        dirty = false;
      } catch (err) {
        dirty = true;
        log.warn('failed to save user-restored chats', { error: err && err.message ? err.message : String(err) });
      }
    },
    /** @param {string | null | undefined} chatId */
    has(chatId) {
      store.recover();
      const bucket = partition.readBucket();
      return Boolean(bucket && chatId != null && bucket.has(String(chatId)));
    },
    /**
     * Restored, or unknown because the file cannot be read or was corrupt; either
     * way ordinary automatic writes go to the review card.
     * @param {string | null | undefined} chatId
     */
    isProtected(chatId) {
      if (corruptOnLoad || schemaCorrupt || store.isCorrupt() || !store.recover()) return true;
      const bucket = partition.readBucket();
      return Boolean(bucket && chatId != null && bucket.has(String(chatId)));
    },
    /** True while restored state is unknown because of a corrupt or unreadable file. */
    isDegraded() {
      return corruptOnLoad || schemaCorrupt || store.isDegraded();
    },
  };
}

module.exports = {
  createUserRestoredChats,
  defaultUserRestoredChatsPath,
};
