'use strict';

const path = require('path');
const log = require('../core/log');
const { createDbStateStore } = require('./db');
const { resolveInboundMaxChars, truncateInboundText: truncateCore } = require('../core/inbound-truncate');
const { loadTruncationHostMatchers } = require('./malicious-hosts');

const DEFAULT_CONTEXT_LLM_MESSAGES = 10;
const MAX_CONTEXT_LLM_MESSAGES = 10;
const DEFAULT_MAX_CHATS = 1000;
const DEFAULT_RECEIPT_CONTEXT_TURNS = 4;
const DEFAULT_RECENT_CONTEXT_TTL_MS = 14 * 24 * 60 * 60 * 1000;

function truncateInboundText(text, options = {}) {
  const env = options.env || process.env;
  return truncateCore(text, {
    ...options,
    ...loadTruncationHostMatchers(env),
  });
}

function boundedTurnLimit(value, fallback) {
  return Math.min(
    MAX_CONTEXT_LLM_MESSAGES,
    Math.max(1, Math.floor(Number(value) || fallback)),
  );
}

function defaultRecentContextPath(env = process.env) {
  if (env && env.RECENT_CONTEXT_PATH) return env.RECENT_CONTEXT_PATH;
  return path.join(process.cwd(), 'recent-context.json');
}

/**
 * `RECENT_CONTEXT_TTL_MS` in ms. Default 14 days; `0` disables age pruning;
 * invalid/negative values fall back to the default.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {number}
 */
function recentContextTtlMs(env = process.env) {
  const raw = env && env.RECENT_CONTEXT_TTL_MS;
  if (raw == null || raw === '') return DEFAULT_RECENT_CONTEXT_TTL_MS;
  const ms = Number(raw);
  if (!Number.isFinite(ms) || ms < 0) return DEFAULT_RECENT_CONTEXT_TTL_MS;
  return Math.floor(ms);
}

/**
 * @param {any} value
 * @returns {number | null}
 */
function parseTurnTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

function serializeTurn(turn) {
  return {
    messageId: typeof turn.messageId === 'string' && turn.messageId ? turn.messageId : null,
    fromMe: Boolean(turn.fromMe),
    body: turn.body,
    ...(Number.isFinite(turn.at) ? { at: turn.at } : {}),
  };
}

/**
 * @param {unknown} rawTurns
 * @param {number} cap
 * @param {{ inboundOnly?: boolean, maxBodyChars?: number, nowMs?: number, ttlMs?: number, stats?: { pruned: boolean, stamped: boolean } }} [options]
 */
function normalizeTurns(
  rawTurns,
  cap,
  { inboundOnly = false, maxBodyChars, nowMs, ttlMs, stats } = {},
) {
  if (!Array.isArray(rawTurns)) return [];
  const now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  const cutoff =
    typeof ttlMs === 'number' && Number.isFinite(ttlMs) && ttlMs > 0 ? now - ttlMs : null;
  const out = [];
  for (const item of rawTurns) {
    if (!item || typeof item !== 'object') continue;
    const rawBody = typeof item.body === 'string' ? item.body.trim() : '';
    const body = rawBody ? truncateInboundText(rawBody, { maxChars: maxBodyChars }) : '';
    if (!body) continue;
    if (inboundOnly && item.fromMe) continue;
    let at = parseTurnTimestamp(item.at);
    if (at === null) {
      at = now;
      if (stats) stats.stamped = true;
    }
    if (cutoff !== null && at < cutoff) {
      if (stats) stats.pruned = true;
      continue;
    }
    const fromMe = inboundOnly ? false : Boolean(item.fromMe);
    const messageId = typeof item.messageId === 'string' && item.messageId ? item.messageId : null;
    out.push({ messageId, fromMe, body, at });
  }
  return out.length > cap ? out.slice(-cap) : out;
}

/**
 * @param {any} raw
 * @param {number} cap
 * @param {number} receiptCap
 * @param {number} [maxBodyChars]
 * @param {{ nowMs?: number, ttlMs?: number, stats?: { pruned: boolean, stamped: boolean } }} [turnOptions]
 */
function normalizeChatEntry(raw, cap, receiptCap, maxBodyChars, turnOptions = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const chatId = typeof raw.chatId === 'string' ? raw.chatId.trim() : '';
  if (!chatId) return null;
  const localStats = { pruned: false, stamped: false };
  const modelList = normalizeTurns(raw.modelList, cap, { ...turnOptions, maxBodyChars, stats: localStats });
  const receiptList = normalizeTurns(raw.receiptList, receiptCap, {
    ...turnOptions,
    inboundOnly: true,
    maxBodyChars,
    stats: localStats,
  });
  if (turnOptions.stats) {
    if (localStats.pruned) turnOptions.stats.pruned = true;
    if (localStats.stamped) turnOptions.stats.stamped = true;
  }
  if (localStats.pruned && !modelList.length && !receiptList.length) return null;
  const inboundCountFromLists = Math.min(
    2,
    Math.max(
      modelList.filter((t) => !t.fromMe).length,
      receiptList.length,
    ),
  );
  const rawInbound = Number(raw.inbound);
  const inbound = Number.isInteger(rawInbound)
    ? Math.max(inboundCountFromLists, Math.min(2, Math.max(0, rawInbound)))
    : inboundCountFromLists;
  const firstMessageId =
    inbound === 1 && typeof raw.firstMessageId === 'string' && raw.firstMessageId
      ? raw.firstMessageId
      : null;
  const replied = Boolean(raw.replied) || modelList.some((t) => t.fromMe);
  if (!modelList.length && !receiptList.length && inbound === 0 && !replied) return null;
  return {
    chatId,
    chat: {
      modelList,
      receiptList,
      inbound,
      firstMessageId,
      replied,
    },
  };
}

/**
 * @param {any} raw
 * @param {number} cap
 * @param {number} receiptCap
 * @param {number} [maxBodyChars]
 * @param {{ nowMs?: number, ttlMs?: number }} [options]
 */
function parseRecentContextData(raw, cap, receiptCap, maxBodyChars, options = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { accountId: null, entries: [], pruned: false, stamped: false };
  }
  const accountId =
    typeof raw.accountId === 'string' && raw.accountId.trim() ? raw.accountId.trim() : null;
  const rawChats = Array.isArray(raw.chats) ? raw.chats : [];
  const stats = { pruned: false, stamped: false };
  const entries = [];
  for (let i = 0; i < rawChats.length; i += 1) {
    const item = rawChats[i];
    const normalized = normalizeChatEntry(item, cap, receiptCap, maxBodyChars, {
      nowMs: options.nowMs,
      ttlMs: options.ttlMs,
      stats,
    });
    if (normalized) {
      const diskSeq = item && Number.isFinite(item._diskSeq) ? Number(item._diskSeq) : i;
      entries.push({ ...normalized, seq: diskSeq });
    }
  }
  const maxSeq = Number.isFinite(raw.maxSeq) ? Number(raw.maxSeq) : entries.length - 1;
  return { accountId, entries, pruned: stats.pruned, stamped: stats.stamped, maxSeq };
}

function applyTurnEdit(list, turn, old, cap) {
  let at = turn.messageId ? list.findLastIndex((entry) => entry.messageId === turn.messageId) : -1;
  if (at === -1 && old) {
    if (!turn.messageId) {
      at = list.findLastIndex((entry) => entry.fromMe === turn.fromMe && entry.body === old);
    } else {
      let match = -1;
      let count = 0;
      for (let i = 0; i < list.length; i += 1) {
        const entry = list[i];
        if (!entry.messageId && entry.fromMe === turn.fromMe && entry.body === old) {
          match = i;
          count += 1;
        }
      }
      if (count === 1) at = match;
    }
  }
  if (at !== -1 && turn.fromMe && turn.body) {
    list[at] = turn;
  } else {
    if (at !== -1) list.splice(at, 1);
    if (turn.body) list.push(turn);
  }
  while (list.length > cap) list.shift();
  return at !== -1;
}

function mergeRecoveredChat(diskChat, memChat, cap, receiptCap) {
  const modelList = diskChat.modelList.map((turn) => ({ ...turn }));
  for (const turn of memChat.modelList) {
    applyTurnEdit(modelList, turn, '', cap);
  }
  const receiptList = diskChat.receiptList.map((turn) => ({ ...turn }));
  for (const turn of memChat.receiptList) {
    applyTurnEdit(receiptList, turn, '', receiptCap);
  }
  const sameFirst =
    diskChat.inbound === 1 &&
    memChat.inbound === 1 &&
    Boolean(diskChat.firstMessageId) &&
    diskChat.firstMessageId === memChat.firstMessageId;
  const inbound = sameFirst ? 1 : Math.min(2, diskChat.inbound + memChat.inbound);
  const firstMessageId =
    inbound === 1 ? memChat.firstMessageId || diskChat.firstMessageId || null : null;
  const replied = Boolean(diskChat.replied || memChat.replied);
  return {
    modelList,
    receiptList,
    inbound,
    firstMessageId,
    replied,
    ...(memChat.typingState ? { typingState: memChat.typingState } : {}),
  };
}

function noteInboundMessage(chat, messageId) {
  if (chat.inbound >= 2) return;
  if (chat.inbound === 1 && messageId && chat.firstMessageId === messageId) return;
  chat.inbound += 1;
  chat.firstMessageId = chat.inbound === 1 ? messageId || null : null;
}

const LEGACY_CORRUPT_KEY = 'legacy_corrupt:recent-context';
const RECENT_CONTEXT_ACCOUNT_KEY = 'recent_context.account_id';

function readRecentContextRaw(db) {
  const accountRow = db.prepare('SELECT value FROM meta WHERE key = ?').get(RECENT_CONTEXT_ACCOUNT_KEY);
  let accountId = accountRow && typeof accountRow.value === 'string' && accountRow.value.trim()
    ? accountRow.value.trim()
    : null;
  const rows = db.prepare(
    'SELECT chat_id, account_id, seq, data_json FROM recent_context ORDER BY seq ASC, rowid ASC',
  ).all();
  const chats = [];
  let maxSeq = -1;
  for (const row of rows) {
    const rowSeq = Number(row.seq);
    if (Number.isFinite(rowSeq) && rowSeq > maxSeq) maxSeq = rowSeq;
    try {
      const chat = JSON.parse(String(row.data_json));
      if (chat && typeof chat === 'object' && !Array.isArray(chat)) {
        if (!chat.chatId && row.chat_id) chat.chatId = String(row.chat_id);
        if (Number.isFinite(rowSeq)) chat._diskSeq = rowSeq;
        chats.push(chat);
        if (!accountId && typeof row.account_id === 'string' && row.account_id.trim()) {
          accountId = row.account_id.trim();
        }
      }
    } catch { /* skip malformed row */ }
  }
  return { version: 1, accountId, chats, maxSeq };
}

function writeRecentContextRaw(db, raw) {
  const accountId =
    raw && typeof raw === 'object' && typeof raw.accountId === 'string' && raw.accountId.trim()
      ? raw.accountId.trim()
      : null;
  if (raw && raw.incremental === true) {
    if (raw.syncAccountMeta) {
      if (accountId) {
        db.prepare(
          'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        ).run(RECENT_CONTEXT_ACCOUNT_KEY, accountId);
      } else {
        db.prepare('DELETE FROM meta WHERE key = ?').run(RECENT_CONTEXT_ACCOUNT_KEY);
      }
    }
    if (Array.isArray(raw.deletedChatIds) && raw.deletedChatIds.length > 0) {
      const delStmt = db.prepare('DELETE FROM recent_context WHERE chat_id = ?');
      for (const chatId of raw.deletedChatIds) delStmt.run(chatId);
    }
    if (Array.isArray(raw.upsertedChats) && raw.upsertedChats.length > 0) {
      const upsertStmt = db.prepare(
        'INSERT INTO recent_context (chat_id, account_id, seq, data_json) VALUES (?, ?, ?, ?) ' +
        'ON CONFLICT(chat_id) DO UPDATE SET account_id = excluded.account_id, seq = excluded.seq, data_json = excluded.data_json',
      );
      for (const item of raw.upsertedChats) {
        if (!item || !item.chat || typeof item.chat !== 'object') continue;
        const chatId = typeof item.chat.chatId === 'string' ? item.chat.chatId.trim() : '';
        if (!chatId) continue;
        upsertStmt.run(chatId, accountId, item.seq, JSON.stringify({ ...item.chat, chatId }));
      }
    }
    return;
  }
  db.prepare('DELETE FROM recent_context').run();
  if (accountId) {
    db.prepare(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run(RECENT_CONTEXT_ACCOUNT_KEY, accountId);
  } else {
    db.prepare('DELETE FROM meta WHERE key = ?').run(RECENT_CONTEXT_ACCOUNT_KEY);
  }
  const chats = raw && typeof raw === 'object' && Array.isArray(raw.chats) ? raw.chats : [];
  const stmt = db.prepare(
    'INSERT INTO recent_context (chat_id, account_id, seq, data_json) VALUES (?, ?, ?, ?)',
  );
  let seq = 0;
  for (const chat of chats) {
    if (!chat || typeof chat !== 'object' || Array.isArray(chat)) continue;
    const chatId = typeof chat.chatId === 'string' ? chat.chatId.trim() : '';
    if (!chatId) continue;
    stmt.run(chatId, accountId, seq, JSON.stringify({ ...chat, chatId }));
    seq += 1;
  }
}

/**
 * Recent bodies of a chat in two independent windows, oldest first. The mixed
 * model window holds inbound and user turns; the receipt window holds inbound
 * turns only. A turn evicted from either window does not return when a later
 * turn is removed. Replace by message ID, or by previous body for callers
 * without IDs.
 * @param {{
 *   limit?: number,
 *   receiptLimit?: number,
 *   maxChats?: number,
 *   filePath?: string | null,
 *   env?: NodeJS.ProcessEnv,
 *   now?: (() => number) | number,
 *   stateDb?: any,
 *   onCorrupt?: (reason: string) => any,
 * }} [options]
 */
function createRecentContext({
  limit = DEFAULT_CONTEXT_LLM_MESSAGES,
  receiptLimit = DEFAULT_RECEIPT_CONTEXT_TURNS,
  maxChats = DEFAULT_MAX_CHATS,
  filePath = null,
  env = process.env,
  now = Date.now,
  stateDb = null,
  onCorrupt,
} = {}) {
  const maxBodyChars = resolveInboundMaxChars(env);
  const ttlMs = recentContextTtlMs(env);
  const currentTime = () => {
    const value = typeof now === 'function' ? now() : now;
    return Number.isFinite(value) ? value : Date.now();
  };
  const chatCap = Number.isFinite(maxChats) ? Math.max(1, Math.floor(maxChats)) : DEFAULT_MAX_CHATS;
  const cap = boundedTurnLimit(limit, DEFAULT_CONTEXT_LLM_MESSAGES);
  const receiptCap = boundedTurnLimit(receiptLimit, DEFAULT_RECEIPT_CONTEXT_TURNS);
  const chats = new Map();
  /** @type {Map<string, number>} */
  const chatSeq = new Map();
  let nextSeq = 0;
  /** @type {Set<string>} */
  const dirtyChats = new Set();
  /** @type {Set<string>} */
  const deletedChats = new Set();
  let needsFullSync = false;
  /** @type {string | null} */
  let currentAccountId = null;
  const emptyWindows = (entry) => !entry.modelList.length && !entry.receiptList.length;
  const pruneTypingTokens = (chat) => {
    if (!chat.typingState || !(chat.typingState.tokenByText instanceof Map)) return;
    if (chat.typingState.tokenByText.size === 0) return;
    const activeTokens = new Set();
    for (const list of [chat.modelList, chat.receiptList]) {
      for (const turn of list) {
        if (typeof turn.masked !== 'string') continue;
        for (const match of turn.masked.matchAll(/<[A-Z]+_\d+>/g)) activeTokens.add(match[0]);
      }
    }
    for (const [raw, token] of chat.typingState.tokenByText) {
      if (!activeTokens.has(token)) chat.typingState.tokenByText.delete(raw);
    }
  };
  const setBounded = (chatId, chat, { trackDirty = true } = {}) => {
    chats.delete(chatId);
    chats.set(chatId, chat);
    if (trackDirty) {
      chatSeq.set(chatId, nextSeq);
      nextSeq += 1;
      deletedChats.delete(chatId);
      dirtyChats.add(chatId);
    }
    if (chats.size <= chatCap) return;
    let evict = chats.keys().next().value;
    for (const [key, entry] of chats) {
      if (emptyWindows(entry)) {
        evict = key;
        break;
      }
    }
    if (evict !== undefined) {
      chats.delete(evict);
      chatSeq.delete(evict);
      if (trackDirty) {
        dirtyChats.delete(evict);
        deletedChats.add(evict);
      }
    }
  };
  /** Turns removed by an edit while the file was unreadable; recovery must not bring them back. */
  /** @type {Array<{chatId: string, messageId: any, old: string, fromMe: boolean}>} */
  const removedWhileUnreadable = [];
  let saveAfterRecovery = false;
  const dropRemoved = (chatId, chat) => {
    for (const removed of removedWhileUnreadable) {
      if (removed.chatId !== chatId) continue;
      const turn = { messageId: removed.messageId, fromMe: removed.fromMe, body: '' };
      applyTurnEdit(chat.modelList, turn, removed.old, cap);
      if (!removed.fromMe) applyTurnEdit(chat.receiptList, turn, removed.old, receiptCap);
    }
    return chat;
  };
  const store = createDbStateStore({
    stateDb,
    dbPath: filePath,
    env,
    label: 'recent context',
    onCorrupt,
    durable: false,
    legacyCorruptKey: LEGACY_CORRUPT_KEY,
    readRaw: readRecentContextRaw,
    parse: (raw) =>
      parseRecentContextData(raw, cap, receiptCap, maxBodyChars, {
        nowMs: currentTime(),
        ttlMs,
      }),
    empty: () => ({ accountId: null, entries: [], pruned: false, stamped: false, maxSeq: -1 }),
    writeRaw: writeRecentContextRaw,
    mergeRecovered(diskState) {
      const sameAccount =
        !diskState.accountId || !currentAccountId || diskState.accountId === currentAccountId;
      if (!sameAccount) {
        removedWhileUnreadable.length = 0;
        needsFullSync = true;
        return;
      }
      if (!currentAccountId && diskState.accountId) currentAccountId = diskState.accountId;
      const inMemory = [...chats.entries()];
      chats.clear();
      chatSeq.clear();
      for (const { chatId, chat } of diskState.entries) {
        setBounded(chatId, dropRemoved(chatId, chat), { trackDirty: false });
      }
      saveAfterRecovery =
        removedWhileUnreadable.length > 0 ||
        diskState.pruned === true ||
        diskState.stamped === true;
      removedWhileUnreadable.length = 0;
      for (const [chatId, chat] of inMemory) {
        const recovered = chats.get(chatId);
        const merged = recovered ? mergeRecoveredChat(recovered, chat, cap, receiptCap) : chat;
        pruneTypingTokens(merged);
        setBounded(chatId, merged, { trackDirty: false });
      }
      needsFullSync = true;
    },
  });
  const pathName = store.path;
  const recoverFromDisk = () => {
    const readable = store.recover();
    // Removals applied during recovery exist only in memory until saved.
    if (saveAfterRecovery) {
      saveAfterRecovery = false;
      safePersist();
    }
    return readable;
  };
  const serializeChatEntry = (chatId, chat) => ({
    chatId,
    modelList: chat.modelList.map(serializeTurn),
    receiptList: chat.receiptList.map(serializeTurn),
    inbound: chat.inbound,
    firstMessageId: chat.inbound === 1 && chat.firstMessageId ? chat.firstMessageId : null,
    replied: Boolean(chat.replied),
  });
  const snapshotForDisk = () => ({
    version: 1,
    accountId: currentAccountId,
    chats: [...chats.entries()].map(([chatId, chat]) => serializeChatEntry(chatId, chat)),
  });
  const deltaForDisk = () => ({
    incremental: true,
    accountId: currentAccountId,
    syncAccountMeta: false,
    deletedChatIds: [...deletedChats],
    upsertedChats: [...dirtyChats]
      .filter((chatId) => chats.has(chatId))
      .map((chatId) => ({
        seq: chatSeq.get(chatId) ?? nextSeq++,
        chat: serializeChatEntry(chatId, chats.get(chatId)),
      })),
  });
  const persist = ({ forceOverwrite = false } = {}) => {
    let wroteFull = false;
    store.write(() => {
      // Decide inside the serializer callback so any recover() -> mergeRecovered()
      // triggered by store.write() can promote this write to a full snapshot.
      wroteFull = forceOverwrite || needsFullSync;
      return wroteFull ? snapshotForDisk() : deltaForDisk();
    }, { forceOverwrite });
    if (wroteFull) {
      chatSeq.clear();
      let seq = 0;
      for (const chatId of chats.keys()) {
        chatSeq.set(chatId, seq);
        seq += 1;
      }
      nextSeq = seq;
      saveAfterRecovery = false;
    }
    dirtyChats.clear();
    deletedChats.clear();
    needsFullSync = false;
  };
  const safePersist = (options) => {
    try {
      persist(options);
    } catch (err) {
      needsFullSync = true;
      log.warn('failed to save recent context', {
        error: err && err.message ? err.message : String(err),
      });
    }
  };
  const pruneExpiredState = () => {
    if (ttlMs <= 0) return false;
    const cutoff = currentTime() - ttlMs;
    let changed = false;
    for (const [chatId, chat] of chats) {
      const modelLength = chat.modelList.length;
      const receiptLength = chat.receiptList.length;
      chat.modelList = chat.modelList.filter((turn) => !Number.isFinite(turn.at) || turn.at >= cutoff);
      chat.receiptList = chat.receiptList.filter((turn) => !Number.isFinite(turn.at) || turn.at >= cutoff);
      if (chat.modelList.length !== modelLength || chat.receiptList.length !== receiptLength) {
        changed = true;
        pruneTypingTokens(chat);
        if (!chat.modelList.length && !chat.receiptList.length) {
          chats.delete(chatId);
          chatSeq.delete(chatId);
          dirtyChats.delete(chatId);
          deletedChats.add(chatId);
        } else {
          if (!chatSeq.has(chatId)) {
            chatSeq.set(chatId, nextSeq);
            nextSeq += 1;
          }
          deletedChats.delete(chatId);
          dirtyChats.add(chatId);
        }
      }
    }
    return changed;
  };
  if (pathName) {
    const loadResult = store.load();
    const loaded = loadResult.state;
    currentAccountId = loaded.accountId;
    const overflow = loaded.entries.length > chatCap;
    for (let i = 0; i < loaded.entries.length; i += 1) {
      const { chatId, chat, seq } = loaded.entries[i];
      setBounded(chatId, chat, { trackDirty: false });
      if (chats.has(chatId)) {
        chatSeq.set(chatId, Number.isFinite(seq) ? Number(seq) : i);
      }
    }
    nextSeq = Math.max(loaded.entries.length, (Number.isFinite(loaded.maxSeq) ? loaded.maxSeq : -1) + 1);
    dirtyChats.clear();
    deletedChats.clear();
    needsFullSync = Boolean(loaded.pruned || loaded.stamped || overflow || loadResult.corrupt);
    if (loaded.pruned || loaded.stamped) safePersist();
  }
  return {
    path: pathName,
    limit: cap,
    receiptLimit: receiptCap,
    accountId() {
      recoverFromDisk();
      return currentAccountId;
    },
    /** @param {string | null | undefined} nextAccountId */
    setAccount(nextAccountId) {
      recoverFromDisk();
      const next =
        typeof nextAccountId === 'string' && nextAccountId.trim() ? nextAccountId.trim() : null;
      if (next === currentAccountId) return;
      currentAccountId = next;
      needsFullSync = true;
      safePersist();
    },
    hasChats() {
      recoverFromDisk();
      return chats.size > 0;
    },
    /**
     * @param {string} chatId
     * @param {string} text
     * @param {Object} [details]
     * @param {string|null} [details.messageId]
     * @param {string|null} [details.replaces]
     * @param {boolean} [details.fromMe]
     */
    push(chatId, text, { messageId, replaces, fromMe = false } = {}) {
      recoverFromDisk();
      const pruned = pruneExpiredState();
      const persistPruned = () => {
        if (pruned) safePersist();
      };
      if (!chatId) {
        persistPruned();
        return;
      }
      const body = truncateInboundText(String(text || '').trim(), { maxChars: maxBodyChars });
      const existing = chats.get(chatId);
      const old = truncateInboundText(String(replaces || '').trim(), { maxChars: maxBodyChars });
      if (!body && !old && !messageId) {
        persistPruned();
        return;
      }
      if (!body && store.isDegraded()) removedWhileUnreadable.push({ chatId, messageId, old, fromMe });
      const chat = existing || {
        modelList: [],
        receiptList: [],
        inbound: 0,
        firstMessageId: null,
        replied: false,
      };
      const turn = { messageId, fromMe, body, at: currentTime() };
      const matchedModel = applyTurnEdit(chat.modelList, turn, old, cap);
      const matchedReceipt = fromMe
        ? false
        : applyTurnEdit(chat.receiptList, turn, old, receiptCap);
      if (!body && !matchedModel && !matchedReceipt) {
        persistPruned();
        return;
      }
      if (body && !matchedModel && !matchedReceipt) {
        if (fromMe) chat.replied = true;
        else noteInboundMessage(chat, messageId);
      }
      pruneTypingTokens(chat);
      setBounded(chatId, chat);
      safePersist();
    },
    recent(chatId) {
      recoverFromDisk();
      if (!chatId) return [];
      return (chats.get(chatId)?.modelList || []).map(({ fromMe, body }) => ({ fromMe, body }));
    },
    receiptRecent(chatId) {
      recoverFromDisk();
      if (!chatId) return [];
      return (chats.get(chatId)?.receiptList || []).map(({ body }) => ({ fromMe: false, body }));
    },
    /**
     * Masked bodies of the chat's current turns, so each turn is masked once. The mask depends
     * on the text alone; an edit or a turn falling out of the window drops its entry.
     */
    maskCache(chatId) {
      recoverFromDisk();
      const eachTurn = (visit) => {
        const chat = chats.get(chatId);
        if (!chat) return;
        for (const entry of chat.modelList) visit(entry);
        for (const entry of chat.receiptList) visit(entry);
      };
      return {
        get: (body) => {
          let found;
          eachTurn((entry) => {
            if (found == null && entry.body === body && entry.masked != null) found = entry.masked;
          });
          return found;
        },
        set(body, masked) {
          eachTurn((entry) => {
            if (entry.body === body) entry.masked = masked;
          });
        },
        // One typing state per chat, so a value keeps its token across reviews
        // and two different values never share one. Without it, cached turns
        // numbered in an earlier batch collide with fresh ones.
        state() {
          const chat = chats.get(chatId);
          if (!chat) return { tokenByText: new Map(), countByType: new Map() };
          if (!chat.typingState) chat.typingState = { tokenByText: new Map(), countByType: new Map() };
          return chat.typingState;
        },
      };
    },
    /** One inbound message so far and no reply from the user, however small the windows. */
    firstContact(chatId) {
      recoverFromDisk();
      const chat = chatId ? chats.get(chatId) : null;
      return Boolean(chat) && chat.inbound === 1 && !chat.replied;
    },
    clear() {
      chats.clear();
      chatSeq.clear();
      dirtyChats.clear();
      deletedChats.clear();
      nextSeq = 0;
      currentAccountId = null;
      needsFullSync = true;
      safePersist({ forceOverwrite: true });
    },
  };
}

module.exports = {
  DEFAULT_CONTEXT_LLM_MESSAGES,
  DEFAULT_MAX_CHATS,
  DEFAULT_RECEIPT_CONTEXT_TURNS,
  DEFAULT_RECENT_CONTEXT_TTL_MS,
  defaultRecentContextPath,
  recentContextTtlMs,
  createRecentContext,
};
