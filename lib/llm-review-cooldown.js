// @ts-check
'use strict';

const path = require('path');
const log = require('./log');
const { createDbStateStore } = require('./store/db');
const { createAccountPartition, normalizeAccountId } = require('./store/account');

const DEFAULT_COOLDOWN_MS = 600_000;
const MAX_COOLDOWN_CHATS = 5000;

function llmReviewCooldownMs(env = process.env) {
  const raw =
    !env || env === process.env
      ? process.env.LLM_REVIEW_COOLDOWN_MS
      : Object.hasOwn(env, 'LLM_REVIEW_COOLDOWN_MS')
        ? env.LLM_REVIEW_COOLDOWN_MS
        : process.env.LLM_REVIEW_COOLDOWN_MS;
  if (raw == null || raw === '') return DEFAULT_COOLDOWN_MS;
  const n = Number(raw);
  return Number.isFinite(n) ? n : DEFAULT_COOLDOWN_MS;
}

function defaultLlmReviewCooldownPath(env = process.env) {
  if (env && env.LLM_REVIEW_COOLDOWN_PATH) return env.LLM_REVIEW_COOLDOWN_PATH;
  return path.join(process.cwd(), 'llm-review-cooldown.json');
}

function parseCooldownEntries(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const entries = raw.lastReviewByChat;
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
    return {};
  }
  return entries;
}

function pruneCooldownEntries(entries, cooldownMs, now) {
  const next = {};
  if (cooldownMs <= 0) return next;
  for (const [chatId, ts] of Object.entries(entries)) {
    const n = Number(ts);
    if (!chatId || !Number.isFinite(n)) continue;
    if (now - n < cooldownMs) next[chatId] = n;
  }
  return next;
}

const LEGACY_CORRUPT_KEY = 'legacy_corrupt:llm-review-cooldown';

function readCooldownRaw(db) {
  const rows = db.prepare(
    'SELECT account_id, chat_id, last_review_ms FROM llm_cooldowns ORDER BY rowid ASC',
  ).all();
  /** @type {Record<string, any>} */
  const byAccount = {};
  /** @type {Record<string, number>} */
  const flat = {};
  let hasNamed = false;
  for (const row of rows) {
    const accountId = row.account_id == null ? '' : String(row.account_id);
    const chatId = String(row.chat_id);
    const ts = Number(row.last_review_ms);
    if (!accountId) {
      flat[chatId] = ts;
    } else {
      hasNamed = true;
      if (!byAccount[accountId]) byAccount[accountId] = { lastReviewByChat: {} };
      byAccount[accountId].lastReviewByChat[chatId] = ts;
    }
  }
  if (hasNamed) return { version: 2, byAccount };
  return { lastReviewByChat: flat };
}

function writeCooldownRaw(db, raw) {
  db.prepare('DELETE FROM llm_cooldowns').run();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const stmt = db.prepare(
    'INSERT INTO llm_cooldowns (account_id, chat_id, last_review_ms) VALUES (?, ?, ?)',
  );
  const writeBucket = (accountId, bucket) => {
    const entries = parseCooldownEntries(bucket);
    for (const [chatId, rawTs] of Object.entries(entries)) {
      const ts = Number(rawTs);
      if (!chatId || !Number.isFinite(ts)) continue;
      stmt.run(accountId, chatId, ts);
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

/** @param {{ filePath?: string | null, stateDb?: any, env?: NodeJS.ProcessEnv, onCorrupt?: (reason: string) => any }} [options] */
function createLlmReviewCooldownStore({ filePath = null, stateDb = null, env = process.env, onCorrupt } = {}) {
  const cooldownEnv = env;

  function pruneBucket(bucket, now = Date.now()) {
    const ms = llmReviewCooldownMs(cooldownEnv);
    for (const [chatId, ts] of bucket.lastReviewByChat) {
      if (ms <= 0 || now - ts >= ms) bucket.lastReviewByChat.delete(chatId);
    }
    while (bucket.lastReviewByChat.size > MAX_COOLDOWN_CHATS) {
      bucket.lastReviewByChat.delete(bucket.lastReviewByChat.keys().next().value);
    }
  }

  let prunedOnLoad = false;

  const partition = createAccountPartition({
    createBucket: () => ({
      /** @type {Map<string, number>} */
      lastReviewByChat: new Map(),
      /** @type {Set<string>} */
      deletedWhileDegraded: new Set(),
    }),
    isEmpty: (bucket) => bucket.lastReviewByChat.size === 0,
    parseBucket: parseCooldownEntries,
    applyParsed(bucket, rawEntries) {
      const now = Date.now();
      const ms = llmReviewCooldownMs(cooldownEnv);
      const pruned = pruneCooldownEntries(rawEntries, ms, now);
      if (Object.keys(pruned).length !== Object.keys(rawEntries).length) {
        prunedOnLoad = true;
      }
      bucket.lastReviewByChat.clear();
      bucket.deletedWhileDegraded.clear();
      for (const [chatId, ts] of Object.entries(pruned)) {
        bucket.lastReviewByChat.set(chatId, ts);
      }
      pruneBucket(bucket, now);
    },
    mergeRecoveredBucket(bucket, diskEntries) {
      const now = Date.now();
      const ms = llmReviewCooldownMs(cooldownEnv);
      const prunedDisk = pruneCooldownEntries(diskEntries, ms, now);
      const inMemory = [...bucket.lastReviewByChat.entries()];
      bucket.lastReviewByChat.clear();
      for (const [chatId, ts] of Object.entries(prunedDisk)) {
        if (!bucket.deletedWhileDegraded.has(chatId)) bucket.lastReviewByChat.set(chatId, ts);
      }
      for (const [chatId, ts] of inMemory) {
        const diskTs = bucket.lastReviewByChat.get(chatId);
        bucket.lastReviewByChat.delete(chatId);
        bucket.lastReviewByChat.set(chatId, diskTs == null ? ts : Math.max(diskTs, ts));
      }
      bucket.deletedWhileDegraded.clear();
      pruneBucket(bucket, now);
    },
    serializeBucket(bucket) {
      const now = Date.now();
      const ms = llmReviewCooldownMs(cooldownEnv);
      /** @type {Record<string, number>} */
      const obj = {};
      for (const [chatId, ts] of bucket.lastReviewByChat) {
        if (now - ts < ms) obj[chatId] = ts;
      }
      return { lastReviewByChat: obj };
    },
  });

  const store = createDbStateStore({
    stateDb,
    dbPath: filePath,
    env,
    label: 'LLM review cooldown',
    onCorrupt,
    durable: false,
    legacyCorruptKey: LEGACY_CORRUPT_KEY,
    readRaw: readCooldownRaw,
    parse: partition.parse,
    empty: partition.empty,
    writeRaw: writeCooldownRaw,
    mergeRecovered: partition.mergeRecovered,
  });
  const pathName = store.path;

  function loadFromDisk() {
    if (!pathName) return;
    prunedOnLoad = false;
    const loaded = store.load();
    partition.loadState(loaded.state);
    if (!store.isDegraded() && prunedOnLoad) {
      try {
        store.write(() => partition.serialize());
      } catch (err) {
        log.warn('failed to save pruned LLM review cooldown', {
          error: err?.message ?? String(err),
        });
      }
    }
  }

  function persistToDisk() {
    if (!pathName) return;
    store.write(() => partition.serialize());
  }

  if (pathName) loadFromDisk();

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
          persistToDisk();
        } catch (err) {
          log.warn('failed to persist LLM review cooldown', {
            error: err?.message ?? String(err),
          });
        }
      }
    },
    get(chatId) {
      if (!chatId) return undefined;
      store.recover();
      const bucket = partition.readBucket();
      return bucket ? bucket.lastReviewByChat.get(chatId) : undefined;
    },
    set(chatId, ts) {
      if (!chatId) return;
      store.recover();
      const bucket = partition.writeBucket();
      if (!bucket) return;
      bucket.deletedWhileDegraded.delete(chatId);
      pruneBucket(bucket, typeof ts === 'number' && Number.isFinite(ts) ? ts : Date.now());
      bucket.lastReviewByChat.delete(chatId);
      bucket.lastReviewByChat.set(chatId, ts);
      while (bucket.lastReviewByChat.size > MAX_COOLDOWN_CHATS) {
        bucket.lastReviewByChat.delete(bucket.lastReviewByChat.keys().next().value);
      }
      persistToDisk();
    },
    delete(chatId) {
      if (!chatId) return;
      store.recover();
      const bucket = partition.writeBucket();
      if (!bucket) return;
      if (store.isDegraded()) bucket.deletedWhileDegraded.add(chatId);
      bucket.lastReviewByChat.delete(chatId);
    },
    size() {
      store.recover();
      const bucket = partition.readBucket();
      return bucket ? bucket.lastReviewByChat.size : 0;
    },
    clear() {
      if (store.isDegraded() && !store.recover()) {
        throw new Error('refusing to overwrite LLM review cooldown after transient read failure');
      }
      if (!partition.clearCurrentBucket()) return;
      persistToDisk();
    },
    reload() {
      loadFromDisk();
    },
  };
}

/** @type {ReturnType<typeof createLlmReviewCooldownStore> | null} */
let defaultStore = null;

function resolveStore(store) {
  if (store) return store;
  if (!defaultStore) defaultStore = createLlmReviewCooldownStore();
  return defaultStore;
}

/**
 * @param {string} chatId
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ store?: any, now?: number | null }} [options]
 */
function isChatLlmCooldownActive(chatId, env = process.env, { store = null, now = null } = {}) {
  const ms = llmReviewCooldownMs(env);
  if (ms <= 0 || !chatId) return false;
  const activeStore = resolveStore(store);
  const last = activeStore.get(chatId);
  if (last == null) return false;
  const t = now == null ? Date.now() : now;
  if (t - last < ms) return true;
  if (typeof activeStore.delete === 'function') activeStore.delete(chatId);
  return false;
}

/**
 * Record after a completed primary or context LLM review (ok response).
 * @param {string} chatId
 * @param {{ store?: any, now?: number | null }} [options]
 */
function recordChatLlmReviewSuccess(chatId, { store = null, now = null } = {}) {
  if (!chatId) return;
  try {
    resolveStore(store).set(chatId, now == null ? Date.now() : now);
  } catch (err) {
    log.warn('failed to persist LLM review cooldown', {
      chatId,
      error: err?.message ?? String(err),
    });
  }
}

module.exports = {
  DEFAULT_COOLDOWN_MS,
  llmReviewCooldownMs,
  defaultLlmReviewCooldownPath,
  createLlmReviewCooldownStore,
  isChatLlmCooldownActive,
  recordChatLlmReviewSuccess,
};
