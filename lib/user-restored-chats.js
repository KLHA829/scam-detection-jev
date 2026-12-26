// @ts-check
'use strict';

const path = require('path');
const log = require('./log');
const { createDbStateStore } = require('./store/db');
const { createAccountPartition, normalizeAccountId } = require('./store/account');

const MAX_ENTRIES = 5000;

function defaultUserRestoredChatsPath(env = process.env) {
  if (env && env.USER_RESTORED_CHATS_PATH) return env.USER_RESTORED_CHATS_PATH;
  return path.join(process.cwd(), 'user-restored-chats.json');
}

function parseChatIds(raw) {
  const ids = raw && raw.chatIds;
  return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string' && id) : [];
}

const LEGACY_CORRUPT_KEY = 'legacy_corrupt:user-restored-chats';

function readRestoredRaw(db) {
  const rows = db.prepare(
    'SELECT account_id, chat_id FROM user_restored_chats ORDER BY seq ASC, rowid ASC',
  ).all();
  /** @type {Record<string, any>} */
  const byAccount = {};
  /** @type {string[]} */
  const flat = [];
  let hasNamed = false;
  for (const row of rows) {
    const accountId = row.account_id == null ? '' : String(row.account_id);
    const chatId = String(row.chat_id);
    if (!accountId) {
      flat.push(chatId);
    } else {
      hasNamed = true;
      if (!byAccount[accountId]) byAccount[accountId] = { chatIds: [] };
      byAccount[accountId].chatIds.push(chatId);
    }
  }
  if (hasNamed) return { version: 2, byAccount };
  return { chatIds: flat };
}

function writeRestoredRaw(db, raw) {
  db.prepare('DELETE FROM user_restored_chats').run();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const stmt = db.prepare(
    'INSERT INTO user_restored_chats (account_id, chat_id, seq) VALUES (?, ?, ?)',
  );
  let seq = 0;
  const writeBucket = (accountId, bucket) => {
    const ids = parseChatIds(bucket);
    for (const chatId of ids) {
      seq += 1;
      stmt.run(accountId, chatId, seq);
    }
  };
  if (raw.byAccount && typeof raw.byAccount === 'object' && !Array.isArray(raw.byAccount)) {
    for (const [rawId, bucket] of Object.entries(raw.byAccount)) {
      const accountId = normalizeAccountId(rawId);
      if (!accountId) continue;
      writeBucket(accountId, bucket);
    }
  } else {
    writeBucket('', raw);
  }
}

/**
 * 1:1 chats the user moved out of the archive. The user has overruled an
 * archive there, so model verdicts on that chat only alert the operator, as
 * for a saved contact.
 */
/** @param {{ filePath?: string | null, stateDb?: any, onCorrupt?: (reason: string) => any }} [options] */
function createUserRestoredChats({ filePath = null, stateDb = null, onCorrupt } = {}) {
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

  const store = createDbStateStore({
    stateDb,
    dbPath: filePath,
    label: 'user-restored chats',
    onCorrupt,
    legacyCorruptKey: LEGACY_CORRUPT_KEY,
    corruptLoadsRows: true,
    readRaw: readRestoredRaw,
    parse: partition.parse,
    empty: partition.empty,
    writeRaw: writeRestoredRaw,
    mergeRecovered: partition.mergeRecovered,
  });
  const pathName = store.path;

  let corruptOnLoad = false;
  const loaded = store.load();
  corruptOnLoad = Boolean(loaded.corrupt);
  if (loaded.corrupt) {
    log.error('user-restored chats corrupt; treating every chat as protected until repaired', {
      path: pathName,
    });
  }
  partition.loadState(loaded.state);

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
      if (migrated && !store.isCorrupt()) {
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
      if (store.isCorrupt()) return;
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
     * Restored, or unknown because the store cannot be read or was corrupt; either
     * way ordinary automatic writes go to the review card.
     * @param {string | null | undefined} chatId
     */
    isProtected(chatId) {
      if (corruptOnLoad || store.isCorrupt()) return true;
      if (!store.recover() || store.isCorrupt()) return true;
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
