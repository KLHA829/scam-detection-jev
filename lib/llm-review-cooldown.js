// @ts-check
'use strict';

const path = require('path');
const log = require('./log');
const { createRecoverableJsonStore } = require('./json-store');

const DEFAULT_COOLDOWN_MS = 600_000;
const MAX_COOLDOWN_CHATS = 5000;

function envNumber(env, name, fallback) {
  const raw = env[name];
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function llmReviewCooldownMs(env = process.env) {
  const merged =
    env === process.env
      ? env
      : {
          ...process.env,
          ...env,
        };
  return envNumber(merged, 'LLM_REVIEW_COOLDOWN_MS', DEFAULT_COOLDOWN_MS);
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

/** @param {{ filePath?: string | null, env?: NodeJS.ProcessEnv }} [options] */
function createLlmReviewCooldownStore({ filePath = null, env = process.env } = {}) {
  const pathName = filePath || null;
  const lastReviewByChat = new Map();
  const deletedWhileDegraded = new Set();
  const cooldownEnv = env;

  function pruneInMemory(now = Date.now()) {
    const ms = llmReviewCooldownMs(cooldownEnv);
    for (const [chatId, ts] of lastReviewByChat) {
      if (ms <= 0 || now - ts >= ms) lastReviewByChat.delete(chatId);
    }
    while (lastReviewByChat.size > MAX_COOLDOWN_CHATS) {
      lastReviewByChat.delete(lastReviewByChat.keys().next().value);
    }
  }

  const store = createRecoverableJsonStore({
    filePath: pathName,
    label: 'LLM review cooldown',
    parse: parseCooldownEntries,
    empty: () => ({}),
    mergeRecovered(diskEntries) {
      const now = Date.now();
      const ms = llmReviewCooldownMs(cooldownEnv);
      const prunedDisk = pruneCooldownEntries(diskEntries, ms, now);
      const inMemory = [...lastReviewByChat.entries()];
      lastReviewByChat.clear();
      for (const [chatId, ts] of Object.entries(prunedDisk)) {
        if (!deletedWhileDegraded.has(chatId)) lastReviewByChat.set(chatId, ts);
      }
      for (const [chatId, ts] of inMemory) {
        const diskTs = lastReviewByChat.get(chatId);
        lastReviewByChat.delete(chatId);
        lastReviewByChat.set(chatId, diskTs == null ? ts : Math.max(diskTs, ts));
      }
      deletedWhileDegraded.clear();
      pruneInMemory(now);
    },
  });

  function serializeForDisk() {
    const now = Date.now();
    const ms = llmReviewCooldownMs(cooldownEnv);
    const obj = {};
    for (const [chatId, ts] of lastReviewByChat) {
      if (now - ts < ms) obj[chatId] = ts;
    }
    return { lastReviewByChat: obj };
  }

  function loadFromDisk() {
    if (!pathName) return;
    const now = Date.now();
    const ms = llmReviewCooldownMs(cooldownEnv);
    const loaded = store.load();
    const raw = loaded.state;
    const pruned = pruneCooldownEntries(raw, ms, now);
    lastReviewByChat.clear();
    deletedWhileDegraded.clear();
    for (const [chatId, ts] of Object.entries(pruned)) {
      lastReviewByChat.set(chatId, ts);
    }
    pruneInMemory(now);
    if (!store.isDegraded() && Object.keys(pruned).length !== Object.keys(raw).length) {
      try {
        store.write({ lastReviewByChat: pruned });
      } catch (err) {
        log.warn('failed to save pruned LLM review cooldown', {
          error: err?.message ?? String(err),
        });
      }
    }
  }

  function persistToDisk() {
    if (!pathName) return;
    store.write(serializeForDisk);
  }

  if (pathName) loadFromDisk();

  return {
    path: pathName,
    get(chatId) {
      if (!chatId) return undefined;
      store.recover();
      return lastReviewByChat.get(chatId);
    },
    set(chatId, ts) {
      if (!chatId) return;
      store.recover();
      deletedWhileDegraded.delete(chatId);
      pruneInMemory(typeof ts === 'number' && Number.isFinite(ts) ? ts : Date.now());
      lastReviewByChat.delete(chatId);
      lastReviewByChat.set(chatId, ts);
      while (lastReviewByChat.size > MAX_COOLDOWN_CHATS) {
        lastReviewByChat.delete(lastReviewByChat.keys().next().value);
      }
      persistToDisk();
    },
    delete(chatId) {
      if (!chatId) return;
      store.recover();
      if (store.isDegraded()) deletedWhileDegraded.add(chatId);
      lastReviewByChat.delete(chatId);
    },
    size() {
      store.recover();
      return lastReviewByChat.size;
    },
    clear() {
      if (store.isDegraded() && !store.recover()) {
        throw new Error('refusing to overwrite LLM review cooldown after transient read failure');
      }
      lastReviewByChat.clear();
      deletedWhileDegraded.clear();
      persistToDisk();
    },
    reload() {
      loadFromDisk();
    },
  };
}

const defaultStore = createLlmReviewCooldownStore();

function resolveStore(store) {
  return store || defaultStore;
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
