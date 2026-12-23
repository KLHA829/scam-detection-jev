// @ts-check
'use strict';

const path = require('path');
const log = require('./log');
const { createRecoverableJsonStore } = require('./json-store');
const { createAccountPartition } = require('./account-scope');

const MAX_ENTRIES = 5000;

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

  const store = createRecoverableJsonStore({
    filePath: pathName,
    label: 'user-restored chats',
    parse: partition.parse,
    empty: partition.empty,
    mergeRecovered: partition.mergeRecovered,
    writeOptions: { mode: 0o600, durable: true },
  });

  let corruptOnLoad = false;
  if (pathName) {
    const loaded = store.load();
    corruptOnLoad = Boolean(loaded.corrupt);
    if (corruptOnLoad) {
      log.error('user-restored chats corrupt; treating every chat as protected until repaired', {
        path: pathName,
      });
    }
    partition.loadState(loaded.state);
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
      if (corruptOnLoad || store.isCorrupt() || !store.recover()) return true;
      const bucket = partition.readBucket();
      return Boolean(bucket && chatId != null && bucket.has(String(chatId)));
    },
    /** True while restored state is unknown because of a corrupt or unreadable file. */
    isDegraded() {
      return corruptOnLoad || store.isDegraded();
    },
  };
}

module.exports = {
  createUserRestoredChats,
  defaultUserRestoredChatsPath,
};
