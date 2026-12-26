// @ts-check
'use strict';

const crypto = require('crypto');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { parseJsonBody } = require('../json-body');
const { createDbStateStore, defaultBotStateDbPath, openStateDb } = require('../store/db');
const { isLogoutDisconnectReason } = require('../store/account');
const log = require('../log');

const WA_TRANSPORT = Symbol.for('scam-detection-jev.wa-transport');

const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:8767';
const DEFAULT_TIMEOUT_MS = 15000;
// The Go bridge and Mini-WhatsApp send a ping every 20 seconds.
const DEFAULT_SSE_IDLE_MS = 60000;
const INITIAL_RECONNECT_MS = 250;
const MAX_RECONNECT_MS = 5000;
const DEFAULT_BRIDGE_CRASH_BACKOFF_MAX_MS = 60000;
const DEFAULT_BRIDGE_HEALTHY_UPTIME_MS = 60000;
const MAX_HANDLED_SELF_IDS = 2000;
const MAX_PENDING_EVENTS = 200;
const CHAT_EVENTS = new Set(['message', 'message_create', 'message_edit', 'message_revoke', 'vote_update', 'chat_archived']);
const MAX_OWNER_KEY_CACHE = 16;
/** @type {Map<string, string>} */
const ownerKeyCache = new Map();
const SSE_FRAME_DELIMITER_RE = /\r?\n\r?\n/g;

// Keep raw owner numbers and message content out of the transport checkpoint.
function ownerKey(wid) {
  const cached = ownerKeyCache.get(wid);
  if (cached !== undefined) return cached;
  const key = crypto.createHash('sha256').update(wid).digest('hex');
  if (ownerKeyCache.size >= MAX_OWNER_KEY_CACHE) {
    ownerKeyCache.delete(ownerKeyCache.keys().next().value);
  }
  ownerKeyCache.set(wid, key);
  return key;
}

function eventTime(at) {
  return Number.isSafeInteger(at) && at > 0 && at <= Date.now() ? at : null;
}

function isLoopbackHostname(hostname) {
  const clean = String(hostname || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (!clean) return false;
  if (clean === 'localhost' || clean === '::1') return true;
  return net.isIPv4(clean) && clean.startsWith('127.');
}

function validateBridgeBaseUrl(rawUrl, { requireHttp = false } = {}) {
  const input = String(rawUrl || DEFAULT_BRIDGE_URL).trim();
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw new Error(`Invalid WA_BRIDGE_URL: ${input}`);
  }
  if (requireHttp && parsed.protocol !== 'http:') {
    throw new Error(`Auto-started wa-bridge only supports http:// URLs: ${input}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`WA_BRIDGE_URL must use http or https: ${input}`);
  }
  if (!isLoopbackHostname(parsed.hostname)) {
    throw new Error(`WA_BRIDGE_URL must point to loopback (127.0.0.1, localhost, or ::1): ${input}`);
  }
  return parsed.origin;
}

function parseTimeoutMs(raw, fallback = DEFAULT_TIMEOUT_MS) {
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Exponential crash-loop backoff for the auto-started Go bridge. The counter resets
 * only when the previous run stayed healthy/connected for at least `resetMs`.
 * @param {{ baseMs: number, maxMs: number, resetMs: number }} options
 */
function createBridgeCrashBackoff({ baseMs, maxMs, resetMs }) {
  const base = Math.max(1, Math.min(baseMs, maxMs));
  const max = Math.max(base, maxMs);
  let delayMs = base;
  let crashes = 0;
  return {
    next(healthyUptimeMs = 0) {
      if (healthyUptimeMs >= resetMs) {
        delayMs = base;
        crashes = 0;
      }
      const wait = delayMs;
      delayMs = Math.min(wait * 2, max);
      crashes += 1;
      return wait;
    },
    get crashes() {
      return crashes;
    },
    get maxMs() {
      return max;
    },
  };
}

function allocateLoopbackPort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, host, () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close((err) => {
        if (err) reject(err);
        else if (!port) reject(new Error('failed to allocate loopback port'));
        else resolve(port);
      });
    });
  });
}

function defaultBridgeBinaryPath() {
  const exe = process.platform === 'win32' ? 'wa-bridge.exe' : 'wa-bridge';
  return path.join(__dirname, '..', '..', 'wa-bridge', exe);
}

function defaultCursorPath(env = process.env) {
  return defaultBotStateDbPath(env);
}

function parseBridgeCursorEntries(entries) {
  /** @type {Array<[string, string]>} */
  const out = [];
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return out;
  for (const [k, v] of Object.entries(entries)) {
    if (k && typeof v === 'string' && v) out.push([k, v]);
  }
  return out;
}

function emptyBridgeState() {
  return {
    cursorsByStore: /** @type {Array<[string, string]>} */ ([]),
    cursorsByUrl: /** @type {Array<[string, string]>} */ ([]),
    checkpoints: /** @type {Array<[string, any]>} */ ([]),
    handledSelfIds: /** @type {string[]} */ ([]),
  };
}

function parseBridgeState(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyBridgeState();
  const handledSelfIds = Array.isArray(raw.handledSelfIds)
    ? raw.handledSelfIds
        .slice(-MAX_HANDLED_SELF_IDS)
        .filter((id) => typeof id === 'string' && id)
    : [];
  return {
    cursorsByStore: parseBridgeCursorEntries(raw.cursorsByStore),
    cursorsByUrl: parseBridgeCursorEntries(raw.cursorsByUrl),
    checkpoints: Object.entries(raw.checkpoints || {}).filter(([, value]) =>
      value && typeof value.owner === 'string' && Array.isArray(value.pending)),
    handledSelfIds,
  };
}

const LEGACY_CURSOR_CORRUPT_KEY = 'legacy_corrupt:wa-bridge-cursor';

function readBridgeRaw(db) {
  /** @type {Record<string, string>} */
  const cursorsByStore = {};
  /** @type {Record<string, string>} */
  const cursorsByUrl = {};
  const cursorRows = db.prepare(
    'SELECT store_key, cursor_id, is_legacy_url FROM bridge_cursors ORDER BY rowid ASC',
  ).all();
  for (const row of cursorRows) {
    if (Number(row.is_legacy_url) === 1) cursorsByUrl[String(row.store_key)] = String(row.cursor_id);
    else cursorsByStore[String(row.store_key)] = String(row.cursor_id);
  }
  /** @type {Record<string, any>} */
  const checkpoints = {};
  const checkpointRows = db.prepare(
    'SELECT store_key, owner, data_json FROM bridge_checkpoints ORDER BY rowid ASC',
  ).all();
  for (const row of checkpointRows) {
    try {
      const parsed = JSON.parse(String(row.data_json));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (typeof parsed.owner !== 'string') parsed.owner = String(row.owner);
        if (Array.isArray(parsed.pending)) checkpoints[String(row.store_key)] = parsed;
      }
    } catch { /* skip malformed row */ }
  }
  const handledSelfIds = db.prepare(
    'SELECT message_id FROM bridge_handled_self_ids ORDER BY seq ASC',
  ).all().map((row) => String(row.message_id));
  return { cursorsByStore, cursorsByUrl, checkpoints, handledSelfIds };
}

function writeBridgeRaw(db, raw) {
  db.prepare('DELETE FROM bridge_cursors').run();
  db.prepare('DELETE FROM bridge_checkpoints').run();
  db.prepare('DELETE FROM bridge_handled_self_ids').run();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const cursorStmt = db.prepare(
    'INSERT OR IGNORE INTO bridge_cursors (store_key, cursor_id, is_legacy_url) VALUES (?, ?, ?)',
  );
  for (const [key, id] of Object.entries(raw.cursorsByStore || {})) {
    if (key && typeof id === 'string' && id) cursorStmt.run(key, id, 0);
  }
  for (const [key, id] of Object.entries(raw.cursorsByUrl || {})) {
    if (key && typeof id === 'string' && id) cursorStmt.run(key, id, 1);
  }
  const checkpointStmt = db.prepare(
    'INSERT INTO bridge_checkpoints (store_key, owner, data_json) VALUES (?, ?, ?)',
  );
  for (const [key, value] of Object.entries(raw.checkpoints || {})) {
    if (!key || !value || typeof value !== 'object' || typeof value.owner !== 'string' ||
        !Array.isArray(value.pending)) continue;
    checkpointStmt.run(key, value.owner, JSON.stringify(value));
  }
  const handledStmt = db.prepare(
    'INSERT OR IGNORE INTO bridge_handled_self_ids (message_id) VALUES (?)',
  );
  const ids = Array.isArray(raw.handledSelfIds) ? raw.handledSelfIds.slice(-MAX_HANDLED_SELF_IDS) : [];
  for (const id of ids) {
    if (typeof id === 'string' && id) handledStmt.run(id);
  }
}

/** @param {{ stateDb?: any, dbPath?: string | null, env?: NodeJS.ProcessEnv, onCorrupt?: (reason: string) => any }} [options] */
function createBridgeStateStore({ stateDb = null, dbPath = null, env = process.env, onCorrupt } = {}) {
  const cursorsByStore = new Map();
  const checkpoints = new Map();
  const legacyCursorsByUrl = new Map();
  const handledSelfIds = new Set();
  const migratedLegacyUrls = new Set();

  function applyState(state) {
    for (const [k, v] of state.cursorsByStore) cursorsByStore.set(k, v);
    for (const [k, v] of state.checkpoints) checkpoints.set(k, v);
    for (const [k, v] of state.cursorsByUrl) legacyCursorsByUrl.set(k, v);
    for (const id of state.handledSelfIds) handledSelfIds.add(id);
  }

  function mergeRecovered(diskState) {
    for (const [k, v] of diskState.checkpoints) {
      const current = checkpoints.get(k);
      if (!current) checkpoints.set(k, v);
      else if (current.owner === v.owner) {
        current.pending = [...new Set([...v.pending, ...current.pending])];
        current.gap ??= v.gap;
        current.at ??= v.at;
      }
    }
    const inMemoryStoreCursors = [...cursorsByStore.entries()];
    cursorsByStore.clear();
    for (const [k, v] of diskState.cursorsByStore) cursorsByStore.set(k, v);
    for (const [k, v] of inMemoryStoreCursors) cursorsByStore.set(k, v);

    const inMemoryLegacyCursors = [...legacyCursorsByUrl.entries()];
    legacyCursorsByUrl.clear();
    for (const [k, v] of diskState.cursorsByUrl) {
      if (!migratedLegacyUrls.has(k)) legacyCursorsByUrl.set(k, v);
    }
    for (const [k, v] of inMemoryLegacyCursors) legacyCursorsByUrl.set(k, v);
    migratedLegacyUrls.clear();

    const mergedIds = new Set(diskState.handledSelfIds);
    for (const id of handledSelfIds) {
      mergedIds.delete(id);
      mergedIds.add(id);
    }
    while (mergedIds.size > MAX_HANDLED_SELF_IDS) {
      const oldest = mergedIds.values().next().value;
      if (oldest === undefined) break;
      mergedIds.delete(oldest);
    }
    handledSelfIds.clear();
    for (const id of mergedIds) handledSelfIds.add(id);
  }

  const store = createDbStateStore({
    stateDb,
    dbPath,
    env,
    label: 'wa-bridge cursor',
    onCorrupt,
    durable: false,
    legacyCorruptKey: LEGACY_CURSOR_CORRUPT_KEY,
    readRaw: readBridgeRaw,
    parse: parseBridgeState,
    empty: emptyBridgeState,
    writeRaw: writeBridgeRaw,
    mergeRecovered,
  });

  function persist() {
    if (!store.path) return true;
    if (store.isCorrupt()) return false;
    try {
      store.write(() => ({
        cursorsByStore: Object.fromEntries(cursorsByStore),
        cursorsByUrl: Object.fromEntries(legacyCursorsByUrl),
        checkpoints: Object.fromEntries(checkpoints),
        handledSelfIds: Array.from(handledSelfIds).slice(-MAX_HANDLED_SELF_IDS),
      }));
      return true;
    } catch (err) {
      log.warn('wa-bridge cursor save failed', {
        error: err && err.message ? err.message : String(err),
      });
      return false;
    }
  }

  applyState(store.load().state);

  return {
    persist,
    bind(cursorKey, wid) {
      store.recover();
      const owner = ownerKey(wid);
      const previous = checkpoints.get(cursorKey);
      if (previous?.owner === owner) return previous;
      if (previous) cursorsByStore.delete(cursorKey);
      const checkpoint = { owner, pending: [], at: null, gap: null };
      checkpoints.set(cursorKey, checkpoint);
      return checkpoint;
    },
    priorLink(cursorKey, wid) {
      const owner = ownerKey(wid);
      for (const [key, entry] of checkpoints) {
        if (entry.owner === owner && key !== cursorKey) return { wid, key, checkpoint: entry };
      }
      return undefined;
    },
    /** Cursors are keyed by the bridge's durable store id; URL keys predate it. */
    getCursor(cursorKey, legacyUrl, wid) {
      if (!cursorKey) return '';
      store.recover();
      const checkpoint = checkpoints.get(cursorKey);
      if (checkpoint && wid && checkpoint.owner !== ownerKey(wid)) return '';
      return cursorsByStore.get(cursorKey) || (legacyUrl && legacyCursorsByUrl.get(legacyUrl)) || '';
    },
    setCursor(cursorKey, id, legacyUrl) {
      if (!cursorKey || !id) return true;
      store.recover();
      const migrated = Boolean(legacyUrl) && legacyCursorsByUrl.delete(legacyUrl);
      if (legacyUrl && store.isDegraded()) migratedLegacyUrls.add(legacyUrl);
      if (cursorsByStore.get(cursorKey) === id && !migrated) return true;
      cursorsByStore.set(cursorKey, id);
      return persist();
    },
    isDegraded() {
      store.recover();
      return store.isDegraded();
    },
    hasHandledSelfId(id) {
      if (!id) return false;
      store.recover();
      return handledSelfIds.has(id);
    },
    markHandledSelfId(id) {
      if (!id) return;
      store.recover();
      if (handledSelfIds.has(id)) return;
      handledSelfIds.add(id);
      while (handledSelfIds.size > MAX_HANDLED_SELF_IDS) {
        const oldest = handledSelfIds.values().next().value;
        handledSelfIds.delete(oldest);
      }
      persist();
    },
  };
}

function normalizeContactPayload(data) {
  if (!data || typeof data !== 'object') return null;
  return {
    id: typeof data.id === 'string' && data.id ? data.id : null,
    number: typeof data.number === 'string' && data.number ? data.number : undefined,
    name: typeof data.name === 'string' ? data.name : undefined,
    pushname: typeof data.pushname === 'string' ? data.pushname : undefined,
    isMyContact: typeof data.isMyContact === 'boolean' ? data.isMyContact : undefined,
    // A cached name can set isMyContact even before the address book is ready.
    contactsSynced: data.contactsSynced === true,
    isMe: Boolean(data.isMe),
  };
}

function parseSseBlock(block) {
  let id = '';
  let event = 'message';
  const dataLines = [];
  for (const rawLine of block.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(':')) continue;
    const colon = rawLine.indexOf(':');
    const field = colon >= 0 ? rawLine.slice(0, colon) : rawLine;
    let value = colon >= 0 ? rawLine.slice(colon + 1) : '';
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'id') id = value;
    else if (field === 'event') event = value;
    else if (field === 'data') dataLines.push(value);
  }
  if (dataLines.length === 0) return null;
  try {
    return { id, event, payload: JSON.parse(dataLines.join('\n')) };
  } catch {
    return null;
  }
}

const BIND_CONFLICT_RE = /bind:|address already in use|only one usage of each socket address/i;

// The Go sidecar only needs OS/runtime basics and its own feature flags. Keep
// provider and mask-worker secrets (OPENAI_API_KEY, LLM_REVIEW_API_KEY,
// JEVLIKE_API_KEY, ...) out of the spawned child environment.
const BRIDGE_CHILD_ENV_EXACT = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'SystemRoot',
  'SystemDrive',
  'ComSpec',
  'PATHEXT',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'OS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'GOMEMLIMIT',
].map((key) => key.toUpperCase()));
const BRIDGE_CHILD_ENV_PREFIXES = ['WA_BRIDGE_'];

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @param {Record<string, string | undefined>} [overrides]
 * @returns {NodeJS.ProcessEnv}
 */
function bridgeChildEnv(env = process.env, overrides = {}) {
  /** @type {NodeJS.ProcessEnv} */
  const out = {};
  if (env && typeof env === 'object') {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) continue;
      const upper = key.toUpperCase();
      if (
        BRIDGE_CHILD_ENV_EXACT.has(upper) ||
        BRIDGE_CHILD_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))
      ) {
        out[key] = value;
      }
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function hasNonEmptyEnv(value) {
  return value != null && String(value).trim() !== '';
}

function resolveAutoStart(options, env) {
  if (options.autoStart !== undefined) {
    return Boolean(options.autoStart);
  }
  const raw = env && env.WA_BRIDGE_AUTO_START != null
    ? String(env.WA_BRIDGE_AUTO_START).trim().toLowerCase()
    : '';
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;
  const externalConfigured =
    hasNonEmptyEnv(options.baseUrl) ||
    hasNonEmptyEnv(env && env.WA_BRIDGE_URL) ||
    hasNonEmptyEnv(options.token) ||
    hasNonEmptyEnv(env && env.WA_BRIDGE_TOKEN);
  return !externalConfigured;
}

/**
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   baseUrl?: string,
 *   token?: string,
 *   timeoutMs?: number,
 *   reconnectBaseMs?: number,
 *   reconnectMaxMs?: number,
 *   crashBackoffBaseMs?: number,
 *   crashBackoffMaxMs?: number,
 *   crashResetMs?: number,
 *   healthyUptimeMs?: number,
 *   now?: () => number,
 *   autoStart?: boolean,
 *   binPath?: string,
 *   binArgs?: string[],
 *   dbPath?: string,
 *   cursorPath?: string | null,
 *   stateDb?: any,
 *   onCorrupt?: (reason: string) => any,
 *   fetchImpl?: typeof fetch,
 * }} [options]
 */
function createWhatsmeowTransport(options = {}) {
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch is required for whatsmeow transport');
  }

  const autoStart = resolveAutoStart(options, env);
  const binPath = options.binPath || env.WA_BRIDGE_BIN || defaultBridgeBinaryPath();
  const binArgs = Array.isArray(options.binArgs) ? options.binArgs : [];
  const dbPath = options.dbPath || env.WA_BRIDGE_DB_PATH || path.join(process.cwd(), 'wa-bridge.db');
  const timeoutMs = parseTimeoutMs(options.timeoutMs ?? env.WA_BRIDGE_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
  const configuredIdleMs = parseTimeoutMs(env.WA_BRIDGE_SSE_IDLE_MS, DEFAULT_SSE_IDLE_MS);
  const sseIdleMs = configuredIdleMs >= DEFAULT_SSE_IDLE_MS && configuredIdleMs <= 2147483647
    ? configuredIdleMs : DEFAULT_SSE_IDLE_MS;
  const reconnectBaseMs = parseTimeoutMs(options.reconnectBaseMs, INITIAL_RECONNECT_MS);
  const reconnectMaxMs = parseTimeoutMs(options.reconnectMaxMs, MAX_RECONNECT_MS);
  const crashBackoffMaxMs = parseTimeoutMs(
    options.crashBackoffMaxMs ?? env.WA_BRIDGE_CRASH_BACKOFF_MAX_MS,
    DEFAULT_BRIDGE_CRASH_BACKOFF_MAX_MS,
  );
  const crashBackoffBaseMs = parseTimeoutMs(options.crashBackoffBaseMs, reconnectBaseMs);
  const crashResetMs = parseTimeoutMs(
    options.crashResetMs ?? options.healthyUptimeMs,
    DEFAULT_BRIDGE_HEALTHY_UPTIME_MS,
  );
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const bridgeCrashBackoff = createBridgeCrashBackoff({
    baseMs: crashBackoffBaseMs,
    maxMs: crashBackoffMaxMs,
    resetMs: crashResetMs,
  });

  const explicitUrl = hasNonEmptyEnv(options.baseUrl)
    ? String(options.baseUrl).trim()
    : hasNonEmptyEnv(env && env.WA_BRIDGE_URL)
      ? String(env.WA_BRIDGE_URL).trim()
      : '';
  const configuredUrl = autoStart
    ? (explicitUrl ? validateBridgeBaseUrl(explicitUrl, { requireHttp: true }) : '')
    : validateBridgeBaseUrl(explicitUrl || DEFAULT_BRIDGE_URL);
  let baseUrl = configuredUrl;
  const configuredToken = String(options.token ?? env.WA_BRIDGE_TOKEN ?? '').trim();
  const autoRotateToken = autoStart && !configuredToken;
  let token = configuredToken;

  if (!autoStart && !token) {
    throw new Error('WA_BRIDGE_TOKEN is required when connecting to an external wa-bridge');
  }

  /** @type {any} */
  let ownedMemoryDb = null;
  /** @type {any} */
  let sharedStateDb = options.stateDb || null;
  /** @type {string | null} */
  let inboundDecisionPath = null;
  /** @type {any} */
  let stateStore;
  if (sharedStateDb) {
    stateStore = createBridgeStateStore({
      stateDb: sharedStateDb,
      env,
      onCorrupt: options.onCorrupt,
    });
  } else if (options.cursorPath === null) {
    ownedMemoryDb = openStateDb(':memory:', { env, onCorrupt: options.onCorrupt });
    sharedStateDb = ownedMemoryDb;
    stateStore = createBridgeStateStore({
      stateDb: sharedStateDb,
      env,
      onCorrupt: options.onCorrupt,
    });
  } else {
    const cursorFile = options.cursorPath !== undefined
      ? options.cursorPath
      : defaultCursorPath(env);
    stateStore = createBridgeStateStore({
      dbPath: cursorFile,
      env,
      onCorrupt: options.onCorrupt,
    });
    inboundDecisionPath = cursorFile;
  }

  // The bot's own sends must never come back as operator text if the bridge echoes them.
  /** @param {any} data */
  function ownSentId(data) {
    const id = data && typeof data.id === 'string' ? data.id : null;
    if (id) stateStore.markHandledSelfId(id);
    return id;
  }

  /** @type {Map<string, Array<Function>>} */
  const listeners = new Map();
  /** @type {string|null} */
  let selfWid = null;
  /** @type {string|null} */
  let selfLid = null;
  let sessionId = '';
  let cursorKey = '';
  let lastEventId = '';
  let checkpoint;
  let reportedInterruptedBatch;
  const activeWriteGaps = new Set();
  let lastLink;
  let interruptedHold;
  let destroyed = false;
  let initialized = false;
  let readyEmitted = false;
  let streamStalled = false;
  /** @type {string|null} */
  let readyEpoch = null;
  /** @type {AbortController | null} */
  let sseAbort = null;
  /** @type {NodeJS.Timeout | null} */
  let reconnectTimer = null;
  /** @type {import('child_process').ChildProcess | null} */
  let bridgeChild = null;
  let bridgeChildDead = false;
  /** @type {number | null} */
  let bridgeHealthyAt = null;
  let pendingCrashHealthyUptime = 0;
  /** @type {(() => void) | null} */
  let exitCleanup = null;
  /** @type {(() => void) | null} */
  let sigtermCleanup = null;
  /** @type {(() => void) | null} */
  let sigintCleanup = null;

  /** @typedef {{ id: string, checkpoint: any, at: number|null, newBoundary: boolean, readyEpoch: string, done: boolean, settled?: Promise<void> }} Commit */
  /** @type {Commit[]} */
  const pendingCommits = [];
  /** @type {Map<string, Commit>} */
  const uncommittedById = new Map();

  function emitGap(entry) {
    const gap = entry.gap;
    if (!gap || !readyEmitted || !selfWid || checkpoint !== entry) return;
    void invokeListeners('replay_gap', {
      since: eventTime(gap.since),
      until: eventTime(gap.until),
      notified: gap.notified === true,
      acknowledge() {
        if (entry.gap !== gap) return;
        gap.notified = true;
        stateStore.persist();
      },
    });
  }

  // Persist uncertainty before moving the cursor. A process restart can retry
  // an unsent notice, and an already delivered one remains in the status view.
  function recordGap(reason, since = checkpoint?.at) {
    if (!checkpoint) return;
    const writeGap = reason === 'journal_write' || reason === 'cursor_write';
    if (writeGap && activeWriteGaps.has(reason)) return;
    const key = `${reason}:${lastEventId}`;
    const prior = checkpoint.gap;
    if (prior?.key === key) return;
    checkpoint.gap = {
      key, since: prior && !prior.notified ? prior.since : eventTime(since),
      until: Date.now(), notified: false,
    };
    if (writeGap) activeWriteGaps.add(reason);
    stateStore.persist();
    emitGap(checkpoint);
  }

  function resetCommits() {
    pendingCommits.length = 0;
    uncommittedById.clear();
    checkpoint = undefined;
    activeWriteGaps.clear();
  }

  function flushCompletedCursors() {
    let advanced = false;
    while (pendingCommits.length > 0 && pendingCommits[0].done) {
      const finished = pendingCommits.shift();
      if (finished && finished.id) {
        uncommittedById.delete(finished.id);
        if (finished.checkpoint) {
          const entry = finished.checkpoint;
          // A missing tail can strand a whole batch of reservations. A ready
          // frame belongs to the current epoch, after historical replay.
          // Retire stale IDs atomically with the cursor that supersedes them.
          entry.pending = entry.pending.filter((id) => {
            if (uncommittedById.has(id)) return true;
            if (finished.newBoundary || (finished.readyEpoch && epochOfEventId(id) !== finished.readyEpoch)) return false;
            return !alreadyCommitted(id, finished.id);
          });
          if (finished.at) entry.at = finished.at;
        }
        lastEventId = finished.id;
        advanced = true;
      }
    }
    if (advanced) {
      if (stateStore.setCursor(cursorKey, lastEventId, baseUrl)) activeWriteGaps.delete('cursor_write');
      else recordGap('cursor_write');
    }
  }

  function epochOfEventId(id) {
    if (typeof id !== 'string') return '';
    const idx = id.indexOf(':');
    return idx > 0 ? id.slice(0, idx) : '';
  }

  function resetReadiness() {
    readyEmitted = false;
    readyEpoch = null;
    sessionId = '';
  }

  function emitReadyOnce(epoch = '', force = false) {
    if (readyEmitted && !force) {
      if (epoch && readyEpoch && epoch !== readyEpoch) {
        readyEpoch = epoch;
        return invokeListeners('ready');
      }
      if (epoch && !readyEpoch) {
        readyEpoch = epoch;
      }
      return Promise.resolve();
    }
    readyEmitted = true;
    readyEpoch = epoch || readyEpoch || null;
    return invokeListeners('ready');
  }

  function invokeListeners(event, ...args) {
    const list = listeners.get(event);
    if (!list || list.length === 0) return Promise.resolve();
    const tasks = [];
    for (const fn of [...list]) {
      try {
        tasks.push(Promise.resolve(fn(...args)));
      } catch (err) {
        tasks.push(Promise.reject(err));
      }
    }
    const started = checkpoint;
    return Promise.allSettled(tasks).then((results) => {
      if (started === checkpoint && CHAT_EVENTS.has(event) && results.some((r) => r.status === 'rejected')) {
        recordGap('listener');
      }
    });
  }

  async function apiRequest(method, urlPath, body) {
    if (!baseUrl) throw new Error('wa-bridge is not initialized');
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      /** @type {Record<string, string>} */
      const headers = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      if (method !== 'GET' && sessionId) headers['X-WA-Session'] = sessionId;
      /** @type {RequestInit} */
      const init = { method, headers, signal: ac.signal };
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      const res = await fetchImpl(`${baseUrl}${urlPath}`, init);
      const json = parseJsonBody(await res.text());
      if (!res.ok) {
        const msg = (json && json.error) || `wa-bridge HTTP ${res.status}`;
        const err = new Error(msg);
        /** @type {any} */ (err).status = res.status;
        throw err;
      }
      return json;
    } finally {
      clearTimeout(timer);
    }
  }

  function clearSelfIdentity() {
    selfWid = null;
    selfLid = null;
  }

  /**
   * @param {any} source
   * @returns {{ nextWid: string | null, nextLid: string | null, changed: boolean }}
   */
  function resolveNextIdentity(source) {
    let nextWid = selfWid;
    let nextLid = selfLid;
    if (source && typeof source === 'object') {
      const incomingWid = typeof source.selfWid === 'string' && source.selfWid ? source.selfWid : null;
      const incomingLid = typeof source.selfLid === 'string' && source.selfLid ? source.selfLid : null;
      if (incomingWid && selfWid && incomingWid !== selfWid) {
        nextLid = incomingLid;
      } else if ('selfLid' in source) {
        nextLid = incomingLid;
      } else if (incomingLid) {
        nextLid = incomingLid;
      }
      if (incomingWid) {
        nextWid = incomingWid;
      } else if ('selfWid' in source) {
        nextWid = null;
        if (!('selfLid' in source)) nextLid = null;
      }
    }
    return { nextWid, nextLid, changed: nextWid !== selfWid || nextLid !== selfLid };
  }

  /** @param {any} health */
  function isHealthReady(health) {
    return Boolean(health && (health.state === 'ready' || (health.connected && health.loggedIn)));
  }

  /**
   * Every self-identity and readiness mutation routes through these lifecycle transitions so
   * listeners (and per-account stores) never fall out of sync with `getSelfWid()`.
   * @param {any} source
   * @param {string} [epoch]
   */
  function transitionReady(source, epoch = '') {
    const prevWid = selfWid;
    if (typeof source?.selfWid !== 'string' || !source.selfWid.trim()) {
      if (prevWid) return transitionDisconnected('logged_out');
      resetReadiness();
      return Promise.resolve();
    }
    const { nextWid, nextLid, changed } = resolveNextIdentity(source);
    const nextSession = typeof source?.sessionId === 'string' ? source.sessionId : '';
    const ownerChanged = checkpoint && checkpoint.owner !== ownerKey(nextWid);
    if (ownerChanged) {
      resetCommits();
      lastEventId = '';
    }
    if (ownerChanged || (prevWid && prevWid !== nextWid) || nextSession !== sessionId) {
      resetReadiness();
    }
    sessionId = nextSession;
    checkpoint = stateStore.bind(cursorKey, nextWid);
    if (lastLink?.wid !== nextWid) lastLink = stateStore.priorLink(cursorKey, nextWid);
    selfWid = nextWid;
    selfLid = nextLid;
    if (autoStart && bridgeHealthyAt == null) bridgeHealthyAt = now();
    const firstReady = !readyEmitted || changed;
    const ready = emitReadyOnce(epoch, changed);
    if (firstReady && checkpoint.gap) emitGap(checkpoint);
    if (lastLink?.wid === nextWid && lastLink.key !== cursorKey && !lastEventId && !checkpoint.gap) {
      recordGap('store_changed', lastLink.checkpoint.at);
    }
    if (interruptedHold?.key === cursorKey && (!interruptedHold.owner || interruptedHold.owner === checkpoint.owner)) {
      recordGap('interrupted_hold');
    }
    interruptedHold = undefined;
    lastLink = { wid: nextWid, key: cursorKey, checkpoint };
    return ready;
  }

  /**
   * @param {any} [reason]
   * @param {number} [lastActivityAt]
   */
  function transitionDisconnected(reason = 'disconnected', lastActivityAt) {
    const disconnectReason = reason || 'disconnected';
    resetReadiness();
    bridgeHealthyAt = null;
    if (isLogoutDisconnectReason(disconnectReason)) {
      clearSelfIdentity();
    }
    return invokeListeners('disconnected', disconnectReason, lastActivityAt);
  }

  /** @param {any} qr */
  function transitionQr(qr) {
    if (typeof qr !== 'string' || !qr) return undefined;
    resetReadiness();
    bridgeHealthyAt = null;
    clearSelfIdentity();
    return invokeListeners('qr', qr);
  }

  /** @param {any} [reason] */
  function transitionAuthFailure(reason = 'auth_failure') {
    const hadIdentity = selfWid !== null || selfLid !== null;
    resetReadiness();
    bridgeHealthyAt = null;
    clearSelfIdentity();
    const disconnectTask = hadIdentity ? invokeListeners('disconnected', 'logged_out') : Promise.resolve();
    const failureTask = invokeListeners('auth_failure', reason || 'auth_failure');
    return Promise.all([disconnectTask, failureTask]).then(() => undefined);
  }

  /**
   * Bridge bearer-token rejection (HTTP 401/403) is a sidecar transport error, not a WhatsApp
   * account logout: surface `auth_failure` without clearing `selfWid` or per-account stores.
   * @param {any} [reason]
   */
  function transitionBridgeAuthFailure(reason = 'bridge_auth_failure') {
    resetReadiness();
    bridgeHealthyAt = null;
    return invokeListeners('auth_failure', reason || 'bridge_auth_failure');
  }

  function captureCrashHealthyUptime() {
    if (bridgeHealthyAt == null) return;
    const uptime = Math.max(0, now() - bridgeHealthyAt);
    if (uptime > pendingCrashHealthyUptime) pendingCrashHealthyUptime = uptime;
    bridgeHealthyAt = null;
  }

  /** @param {any} health */
  function transitionHealth(health) {
    if (!health || typeof health !== 'object') return Promise.resolve();
    if (isHealthReady(health)) {
      return transitionReady(health);
    }
    const incomingWid = typeof health.selfWid === 'string' && health.selfWid ? health.selfWid : null;
    const loggedOut =
      health.state === 'awaiting_qr' ||
      health.state === 'qr' ||
      (health.loggedIn === false && !incomingWid) ||
      (selfWid !== null && incomingWid !== null && incomingWid !== selfWid);
    if (loggedOut) {
      if (selfWid !== null || selfLid !== null || readyEmitted) {
        return transitionDisconnected('logged_out');
      }
      resetReadiness();
      clearSelfIdentity();
      return Promise.resolve();
    }
    if (readyEmitted) {
      return transitionDisconnected('disconnected');
    }
    return Promise.resolve();
  }

  function selectCursor(health) {
    // Bridges predating `storeId` are only identifiable by their fixed external URL.
    const nextCursorKey =
      health && typeof health.storeId === 'string' && health.storeId
        ? health.storeId
        : autoStart
          ? ''
          : baseUrl;
    const differentOwner = checkpoint && typeof health?.selfWid === 'string' && health.selfWid &&
      checkpoint.owner !== ownerKey(health.selfWid);
    if (nextCursorKey !== cursorKey || differentOwner) {
      const previousKey = cursorKey;
      resetCommits();
      cursorKey = nextCursorKey;
      lastEventId = stateStore.getCursor(cursorKey, previousKey ? '' : baseUrl, health?.selfWid);
    } else if (!lastEventId && cursorKey) {
      lastEventId = stateStore.getCursor(cursorKey, baseUrl, health?.selfWid);
    }
  }

  async function refreshHealth() {
    const health = await apiRequest('GET', '/health');
    selectCursor(health);
    return health;
  }

  function buildMessageObject(data) {
    const id = typeof data.id === 'string' && data.id ? data.id : null;
    const chatId = typeof data.chatId === 'string' && data.chatId ? data.chatId : data.from || null;
    const senderId = data.author || data.from || chatId;
    return {
      id,
      editId: typeof data.editId === 'string' && data.editId ? data.editId : null,
      chatId,
      from: typeof data.from === 'string' && data.from ? data.from : chatId,
      author: typeof data.author === 'string' && data.author ? data.author : null,
      fromMe: Boolean(data.fromMe),
      type: typeof data.type === 'string' && data.type ? data.type : 'chat',
      body: typeof data.body === 'string' ? data.body : '',
      isForwarded: data.isForwarded === true,
      notifyName: typeof data.notifyName === 'string' && data.notifyName ? data.notifyName : undefined,
      hasQuotedMsg: Boolean(data.hasQuotedMsg || data.quotedId),
      async getChat() {
        return {
          id: chatId,
          isGroup: Boolean(data.isGroup),
          isChannel: Boolean(data.isChannel),
        };
      },
      async getContact() {
        if (!senderId) return null;
        return transport.getContact(senderId);
      },
      async getQuotedMessageId() {
        return typeof data.quotedId === 'string' && data.quotedId ? data.quotedId : null;
      },
      async forward(targetChatId) {
        if (!id) throw new Error('message id unavailable for forward');
        await apiRequest('POST', '/v1/message/forward', {
          messageId: id,
          targetChatId,
        });
      },
    };
  }

  function alreadyCommitted(id, cursor = lastEventId) {
    if (!id || !cursor) return false;
    if (id === cursor) return true;
    const epoch = epochOfEventId(id);
    return epoch && epoch === epochOfEventId(cursor) &&
      Number(id.slice(epoch.length + 1)) <= Number(cursor.slice(epoch.length + 1));
  }

  // Reserve before a listener can write to WhatsApp. If Node dies after a
  // write but before earlier frames finish, its outcome is unknown on retry.
  function reserveChatEvent(id) {
    if (stateStore.isDegraded()) {
      recordGap('cursor_write');
      return false;
    }
    if (!checkpoint || !id) {
      recordGap('unknown_cursor');
      return false;
    }
    if (checkpoint.pending.includes(id)) {
      if (reportedInterruptedBatch !== checkpoint) recordGap('uncertain_action');
      reportedInterruptedBatch = checkpoint;
      return false;
    }
    if (checkpoint.pending.length >= MAX_PENDING_EVENTS) {
      recordGap('cursor_write');
      return false;
    }
    checkpoint.pending.push(id);
    if (stateStore.persist()) return true;
    recordGap('cursor_write');
    return false;
  }

  // Every accepted frame finishes its commit, including an explicit skip.
  function dispatchBridgeEvent(frame, readyWork = /** @type {Promise<void>|undefined} */ (undefined)) {
    const type = frame.payload?.type || frame.event;
    if (frame.id && uncommittedById.has(frame.id)) {
      if (type === 'replay_gap') routeBridgeEvent(frame);
      return;
    }
    // An invalid cursor can point beyond the actual live boundary.
    const newBoundary = type === 'replay_gap' && frame.payload?.data?.reason === 'unknown_cursor';
    if (!newBoundary && alreadyCommitted(frame.id)) return;
    /** @type {Commit} */
    const commit = {
      id: frame.id || '', checkpoint, at: eventTime(frame.payload?.at),
      newBoundary, readyEpoch: type === 'ready' ? epochOfEventId(frame.id) : '', done: false,
    };
    if (commit.id) {
      pendingCommits.push(commit);
      uncommittedById.set(commit.id, commit);
    }

    let work;
    try {
      const data = frame.payload?.data;
      if (CHAT_EVENTS.has(type) && (!data || typeof data !== 'object' || Array.isArray(data))) {
        recordGap('invalid_event');
        work = Promise.resolve();
      } else if (CHAT_EVENTS.has(type) && !reserveChatEvent(commit.id)) {
        work = Promise.resolve();
      } else {
        work = Promise.resolve(readyWork || routeBridgeEvent(frame));
      }
    } catch (err) {
      work = Promise.reject(err);
    }
    commit.settled = work
      .catch((err) => {
        if (commit.checkpoint === checkpoint) recordGap('invalid_event');
        log.error('wa-bridge SSE event handling failed; skipping event', {
          eventId: commit.id,
          event: frame.event,
          error: err && err.message ? err.message : String(err),
        });
      })
      .finally(() => {
        commit.done = true;
        flushCompletedCursors();
      });
  }

  /** @returns {Promise<void> | void} */
  function routeBridgeEvent(frame) {
    const envelope = frame.payload || {};
    const type = envelope.type || frame.event;
    const data = envelope.data && typeof envelope.data === 'object' ? envelope.data : {};
    if (envelope.superseded === true && ['disconnected', 'auth_failure', 'authenticated', 'ready'].includes(type)) return;

    if (type === 'qr') {
      return transitionQr(data.qr);
    } else if (type === 'authenticated') {
      return invokeListeners('authenticated');
    } else if (type === 'auth_failure') {
      return transitionAuthFailure(data.reason);
    } else if (type === 'disconnected') {
      return transitionDisconnected(data.reason);
    } else if (type === 'message') {
      return invokeListeners('message', buildMessageObject(data));
    } else if (type === 'message_create') {
      const msg = buildMessageObject(data);
      if (msg.fromMe && msg.id) {
        if (stateStore.hasHandledSelfId(msg.id)) return;
        if (stateStore.isDegraded()) {
          log.warn('skipping self-chat message_create while bridge state store is degraded', {
            messageId: msg.id,
          });
          return;
        }
        stateStore.markHandledSelfId(msg.id);
      }
      return invokeListeners('message_create', msg);
    } else if (type === 'message_edit') {
      const msg = buildMessageObject(data);
      const newBody = typeof data.newBody === 'string' ? data.newBody : msg.body;
      const prevBody = typeof data.prevBody === 'string' ? data.prevBody : null;
      return invokeListeners('message_edit', msg, newBody, prevBody);
    } else if (type === 'message_revoke') {
      const msg = buildMessageObject(data);
      if (!msg.id) return;
      return invokeListeners('message_revoke', msg);
    } else if (type === 'vote_update') {
      return invokeListeners('vote_update', {
        parentMessageId: typeof data.parentMessageId === 'string' ? data.parentMessageId : null,
        selectedOptions: Array.isArray(data.selectedOptions)
          ? data.selectedOptions.map((s) => String(s)).filter(Boolean)
          : [],
        ...(typeof data.chatId === 'string' && data.chatId ? { chatId: data.chatId } : {}),
        ...(typeof data.voter === 'string' && data.voter ? { voter: data.voter } : {}),
        ...(typeof data.isForwarded === 'boolean' ? { isForwarded: data.isForwarded } : {}),
      });
    } else if (type === 'replay_gap') {
      // Recovered events follow this frame; an incomplete gap means some could not be replayed.
      const details = { reason: data.reason || 'unknown', recovered: Number(data.recovered) || 0 };
      if (data.complete === true) log.warn('wa-bridge SSE replay gap recovered from journal', details);
      else {
        log.error('wa-bridge SSE replay gap: events may be lost', details);
        recordGap(typeof data.reason === 'string' ? data.reason : 'unknown');
      }
    } else if (type === 'chat_archived') {
      const chatId = typeof data.chatId === 'string' && data.chatId ? data.chatId : null;
      const archived = typeof data.archived === 'boolean' ? data.archived : undefined;
      const wasArchived = typeof data.wasArchived === 'boolean' ? data.wasArchived : undefined;
      if (chatId && typeof archived === 'boolean' && typeof wasArchived === 'boolean') {
        return invokeListeners(
          'chat_archived',
          {
            id: chatId,
            isGroup: Boolean(data.isGroup),
            isChannel: Boolean(data.isChannel),
          },
          archived,
          wasArchived,
        );
      }
    }
    return undefined;
  }

  async function openSseStream(signal, handshakeTimeoutMs) {
    // Pending work can commit into a newer epoch while the bridge prepares
    // replay from this request's cursor. Remember the bounded overlap.
    const accepted = new Set(uncommittedById.keys());
    /** @type {Record<string, string>} */
    const headers = {
      Accept: 'text/event-stream',
      Authorization: `Bearer ${token}`,
    };
    if (lastEventId) headers['Last-Event-ID'] = lastEventId;
    if (cursorKey && cursorKey !== baseUrl) headers['X-WA-Bridge-Store-Id'] = cursorKey;

    const handshakeAc = new AbortController();
    const onParentAbort = () => handshakeAc.abort();
    if (signal.aborted) handshakeAc.abort();
    else signal.addEventListener('abort', onParentAbort, { once: true });

    let timedOut = false;
    const timer =
      handshakeTimeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            handshakeAc.abort();
          }, handshakeTimeoutMs)
        : null;

    let res;
    try {
      res = await fetchImpl(`${baseUrl}/v1/events`, {
        method: 'GET',
        headers,
        signal: handshakeAc.signal,
      });
    } catch (err) {
      if (timedOut) {
        throw new Error(`wa-bridge SSE handshake timed out after ${handshakeTimeoutMs}ms`, { cause: err });
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      signal.removeEventListener('abort', onParentAbort);
    }

    if (!res.ok) {
      const err = new Error(`wa-bridge SSE HTTP ${res.status}`);
      /** @type {any} */ (err).status = res.status;
      throw err;
    }
    if (!res.body || typeof res.body.getReader !== 'function') {
      throw new Error('wa-bridge SSE response has no readable body');
    }
    const streamStore = res.headers?.get('X-WA-Bridge-Store-Id');
    if (streamStore && streamStore !== cursorKey) {
      handshakeAc.abort();
      throw Object.assign(new Error('wa-bridge store changed during SSE handshake'), { status: 409 });
    }
    return { res, accepted, abort: () => handshakeAc.abort() };
  }

  async function readSseBody({ res, accepted }, ac, health) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    // The journaled bridge holds chat events until readiness. Older bridges
    // can deliver them first. Never move their cursor past the held batch.
    const held = [];
    let heldOwnerKey;
    let overflow = false;
    let resume;
    function armWatchdog() {
      const lastActivityAt = Date.now();
      const timer = setTimeout(() => {
        if (destroyed || ac.signal.aborted) return;
        log.warn('wa-bridge SSE heartbeat timed out; reconnecting', { sseIdleMs });
        if (!streamStalled && (readyEmitted || selfWid)) void transitionDisconnected('sse_stalled', lastActivityAt);
        streamStalled = true;
        ac.abort();
      }, sseIdleMs);
      timer.unref?.();
      return timer;
    }

    let timer = armWatchdog();
    const stop = () => {
      clearTimeout(timer);
      resume?.();
      void reader.cancel().catch(() => {});
    };
    ac.signal.addEventListener('abort', stop, { once: true });

    async function dispatch(frame, readyWork = /** @type {Promise<void>|undefined} */ (undefined)) {
      if (ac.signal.aborted) return;
      // Pause consumption at the head of the commit queue. A slow listener
      // cannot accumulate unbounded work or prevent a disconnect from closing.
      if (pendingCommits.length >= MAX_PENDING_EVENTS) {
        await new Promise((resolve) => {
          resume = resolve;
          void pendingCommits[0].settled?.then(resolve);
        });
        resume = undefined;
      }
      if (!ac.signal.aborted) dispatchBridgeEvent(frame, readyWork);
    }

    async function acceptBlock(block) {
      const frame = parseSseBlock(block);
      const type = frame?.payload?.type || frame?.event;
      if ((typeof frame?.payload?.type === 'string' && frame.payload.type) || block.trim() === ': ping') {
        clearTimeout(timer);
        timer = armWatchdog();
        if (streamStalled) {
          streamStalled = false;
          // A newer lifecycle event takes precedence over the pre-handshake health snapshot.
          if (health?.selfWid && isHealthReady(health) && !['qr', 'auth_failure', 'disconnected', 'ready'].includes(type)) {
            void transitionHealth(health);
          }
        }
      }
      if (!frame || (!frame.payload?.type && !/^event:/m.test(block))) {
        if (/^(?:id|event):/m.test(block)) recordGap('invalid_event');
        return;
      }
      if (streamStalled) return;
      if (type !== 'replay_gap' && accepted.has(frame.id)) return;
      const data = frame.payload?.data;
      // Health can change between the initial GET and subscription. In
      // particular an unknown cursor returns only a gap, with no ready frame.
      if (type === 'replay_gap' && !readyEmitted && !held.length) {
        const key = cursorKey;
        const current = await refreshHealth();
        if (ac.signal.aborted || cursorKey !== key) {
          ac.abort();
          return;
        }
        if (isHealthReady(current)) void transitionHealth(current);
      }
      if (type === 'ready') {
        if (typeof data?.selfWid !== 'string' || !data.selfWid.trim()) {
          void transitionReady(data);
          return;
        }
        const previousKey = cursorKey;
        const epoch = epochOfEventId(frame.id);
        if (typeof data.storeId === 'string' && data.storeId) selectCursor(data);
        else if (!readyEmitted || selfWid !== data.selfWid || (epoch && epoch !== epochOfEventId(lastEventId))) {
          await refreshHealth();
        }
        if (ac.signal.aborted) return;
        const readyWork = transitionReady(data, epoch);
        const sameLink = previousKey === cursorKey && (heldOwnerKey ? heldOwnerKey === checkpoint.owner :
          held.every((item) => !item.id || !epoch || epochOfEventId(item.id) === epoch));
        if (sameLink) {
          for (const item of held) await dispatch(item);
        }
        held.length = 0;
        if (overflow && sameLink) {
          recordGap('pre_ready_limit');
          // Resume before this ready frame so the journal can supply the rest.
          ac.abort();
          return;
        }
        overflow = false;
        return dispatch(frame, readyWork);
      }
      if ((!readyEmitted || !selfWid) && (CHAT_EVENTS.has(type) || type === 'replay_gap')) {
        if (!held.length) heldOwnerKey = checkpoint?.owner;
        if (held.length < MAX_PENDING_EVENTS) held.push(frame);
        else overflow = true;
        return;
      }
      if (type === 'replay_gap' && data?.retry === true) {
        await dispatch({ ...frame, id: '' });
        ac.abort();
        return;
      }
      if (held.length) {
        if (type === 'qr' || type === 'auth_failure' ||
            (type === 'disconnected' && isLogoutDisconnectReason(data?.reason))) {
          held.length = 0;
          overflow = false;
        } else {
          return dispatch({ ...frame, id: '' });
        }
      }
      return dispatch(frame);
    }
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (ac.signal.aborted) return;
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let start = 0;
        for (;;) {
          SSE_FRAME_DELIMITER_RE.lastIndex = start;
          const match = SSE_FRAME_DELIMITER_RE.exec(buffer);
          if (!match) break;
          const block = buffer.slice(start, match.index);
          start = match.index + match[0].length;
          await acceptBlock(block);
          if (ac.signal.aborted) return;
        }
        if (start > 0) buffer = buffer.slice(start);
      }
      buffer += decoder.decode();
      if (buffer.trim()) await acceptBlock(buffer);
    } finally {
      if (held.length) interruptedHold = { key: cursorKey, owner: heldOwnerKey };
      clearTimeout(timer);
      ac.signal.removeEventListener('abort', stop);
      try {
        reader.releaseLock();
      } catch { /* best-effort reader release */ }
    }
  }

  function scheduleSseLoop(initialStream) {
    let delay = reconnectBaseMs;
    let firstStream = initialStream || null;

    const waitReconnect = (ms) => /** @type {Promise<void>} */ (new Promise((resolve) => {
      if (destroyed) {
        resolve(undefined);
        return;
      }
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        resolve(undefined);
      }, ms);
    }));

    const run = async () => {
      while (!destroyed) {
        let streamHandle = firstStream;
        firstStream = null;
        if (!streamHandle && autoStart && bridgeChildDead) {
          const waitMs = bridgeCrashBackoff.next(pendingCrashHealthyUptime);
          pendingCrashHealthyUptime = 0;
          log.warn('wa-bridge crash-loop backoff before respawn', {
            delayMs: waitMs,
            crashes: bridgeCrashBackoff.crashes,
            maxMs: bridgeCrashBackoff.maxMs,
          });
          await waitReconnect(waitMs);
          if (destroyed) return;
        }
        const ac = new AbortController();
        sseAbort = ac;
        const startedAt = now();
        const onAbort = () => {
          if (streamHandle) streamHandle.abort();
        };
        ac.signal.addEventListener('abort', onAbort, { once: true });

        try {
          let health;
          if (!streamHandle) {
            if (autoStart && bridgeChildDead) await spawnBridgeIfNeeded();
            health = await refreshHealth();
            streamHandle = await openSseStream(ac.signal, timeoutMs);
            // After a stall, a successful handshake alone cannot prove that events flow again.
            if (!streamStalled || !isHealthReady(health)) void transitionHealth(health);
          }
          await readSseBody(streamHandle, ac, health);
        } catch (err) {
          if (destroyed) return;
          const status = /** @type {any} */ (err) && /** @type {any} */ (err).status;
          if (status === 401 || status === 403) {
            log.error('wa-bridge authentication rejected', { status });
            void transitionBridgeAuthFailure(`wa-bridge HTTP ${status}`);
            return;
          }
          if (!ac.signal.aborted || bridgeChildDead) {
            log.warn('wa-bridge SSE disconnected; retrying', {
              error: err && err.message ? err.message : String(err),
            });
          }
        } finally {
          ac.signal.removeEventListener('abort', onAbort);
          if (sseAbort === ac) sseAbort = null;
        }
        if (destroyed) return;
        if (autoStart && bridgeChildDead) continue;
        if (now() - startedAt > 5000) delay = reconnectBaseMs;
        await waitReconnect(delay);
        delay = Math.min(delay * 2, reconnectMaxMs);
      }
    };

    void run();
  }

  /** @type {{ exited: Promise<void>, stderrClosed: Promise<void>, stdoutClosed: Promise<void>, isBindConflict: () => boolean } | null} */
  let lastSpawnMeta = null;
  /** @type {Promise<void> | null} */
  let stopPromise = null;
  /** @type {Promise<void> | null} */
  let signalShutdownPromise = null;

  function detachExitCleanups() {
    if (exitCleanup) {
      process.removeListener('exit', exitCleanup);
      exitCleanup = null;
    }
    if (sigtermCleanup) {
      process.removeListener('SIGTERM', sigtermCleanup);
      sigtermCleanup = null;
    }
    if (sigintCleanup) {
      process.removeListener('SIGINT', sigintCleanup);
      sigintCleanup = null;
    }
  }

  async function stopSpawnedBridge() {
    detachExitCleanups();
    if (stopPromise) return stopPromise;
    if (bridgeChild) {
      const child = bridgeChild;
      bridgeChild = null;
      if (child.pid != null && child.exitCode == null && child.signalCode == null) {
        stopPromise = /** @type {Promise<void>} */ (new Promise((resolve) => {
          const timer = setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch { /* best-effort kill after SIGTERM timeout */ }
            resolve();
          }, 3000);
          child.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
          try {
            child.stdin?.end();
          } catch { /* best-effort stdin close */ }
          try {
            child.kill('SIGTERM');
          } catch { /* best-effort termination */ }
        })).finally(() => {
          stopPromise = null;
        });
        await stopPromise;
      }
    }
  }

  async function waitForChildBindConflict(waitMs) {
    if (!lastSpawnMeta || configuredUrl || destroyed) return false;
    const meta = lastSpawnMeta;
    const raceTimeout = (promise, ms) => {
      let timer;
      return Promise.race([
        promise,
        new Promise((resolve) => {
          timer = setTimeout(resolve, ms);
        }),
      ]).finally(() => clearTimeout(timer));
    };
    await raceTimeout(meta.exited, waitMs);
    await raceTimeout(Promise.all([meta.stderrClosed, meta.stdoutClosed]), 50);
    return meta.isBindConflict();
  }

  async function spawnBridgeAttempt() {
    await stopSpawnedBridge();
    bridgeChildDead = false;
    bridgeHealthyAt = null;
    pendingCrashHealthyUptime = 0;
    if (autoRotateToken || !token) {
      token = crypto.randomBytes(32).toString('hex');
    }

    let bindHost = '127.0.0.1';
    let port;
    if (configuredUrl) {
      const parsed = new URL(configuredUrl);
      bindHost = parsed.hostname.replace(/^\[|\]$/g, '');
      port = parsed.port || '80';
      baseUrl = configuredUrl;
    } else {
      port = String(await allocateLoopbackPort(bindHost));
      baseUrl = `http://${bindHost}:${port}`;
    }

    const child = spawn(binPath, binArgs, {
      env: bridgeChildEnv(env, {
        WA_BRIDGE_HOST: bindHost,
        WA_BRIDGE_PORT: port,
        WA_BRIDGE_TOKEN: token,
        WA_BRIDGE_DB_PATH: dbPath,
        WA_BRIDGE_WATCH_STDIN: '1',
      }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdin?.on('error', () => {});
    let stdoutRemainder = '';
    const stdoutClosed = child.stdout
      ? new Promise((resolve) => {
          const logStdoutLine = (rawLine) => {
            const line = rawLine.trim();
            if (line) log.warn('wa-bridge stdout', { message: line });
          };
          child.stdout.on('data', (chunk) => {
            stdoutRemainder += String(chunk);
            let newlineAt = stdoutRemainder.indexOf('\n');
            while (newlineAt !== -1) {
              logStdoutLine(stdoutRemainder.slice(0, newlineAt).replace(/\r$/, ''));
              stdoutRemainder = stdoutRemainder.slice(newlineAt + 1);
              newlineAt = stdoutRemainder.indexOf('\n');
            }
            if (stdoutRemainder.length > 4096) {
              logStdoutLine(stdoutRemainder.slice(0, 4096));
              stdoutRemainder = stdoutRemainder.slice(4096);
            }
          });
          child.stdout.on('end', () => {
            if (stdoutRemainder) {
              logStdoutLine(stdoutRemainder);
              stdoutRemainder = '';
            }
          });
          child.stdout.once('close', resolve);
        })
      : Promise.resolve();
    let stderrTail = '';
    const stderrClosed = child.stderr
      ? new Promise((resolve) => {
          child.stderr.on('data', (chunk) => {
            const text = String(chunk);
            stderrTail = (stderrTail + text).slice(-4096);
            const line = text.trim();
            if (line) log.warn('wa-bridge stderr', { message: line });
          });
          child.stderr.once('close', resolve);
        })
      : Promise.resolve();
    bridgeChild = child;

    exitCleanup = () => {
      try {
        child.kill();
      } catch { /* best-effort stop */ }
    };
    const makeSignalCleanup = (signal) => () => {
      detachExitCleanups();
      if (process.listenerCount(signal) === 0) {
        destroyed = true;
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        if (sseAbort) {
          sseAbort.abort();
          sseAbort = null;
        }
        signalShutdownPromise = stopSpawnedBridge().finally(() => {
          process.exit(128 + (signal === 'SIGINT' ? 2 : 15));
        });
      } else {
        try {
          child.kill('SIGTERM');
        } catch { /* best-effort termination */ }
      }
    };
    sigtermCleanup = makeSignalCleanup('SIGTERM');
    sigintCleanup = makeSignalCleanup('SIGINT');
    process.once('exit', exitCleanup);
    process.once('SIGTERM', sigtermCleanup);
    process.once('SIGINT', sigintCleanup);

    /** @type {Error|null} */
    let exitError = null;
    let startupComplete = false;
    let resolveExited;
    const exited = new Promise((resolve) => {
      resolveExited = resolve;
    });
    const isBindConflict = () =>
      !configuredUrl && !destroyed && BIND_CONFLICT_RE.test(stderrTail);
    lastSpawnMeta = { exited, stderrClosed, stdoutClosed, isBindConflict };

    child.once('error', (err) => {
      const code = /** @type {NodeJS.ErrnoException} */ (err).code;
      exitError =
        code === 'ENOENT'
          ? new Error(
              `wa-bridge binary not found at ${binPath}. Run "npm run wa-bridge:build".`,
              { cause: err },
            )
          : err;
      bridgeChildDead = true;
      resolveExited();
      if (startupComplete && !destroyed) {
        captureCrashHealthyUptime();
        log.error('wa-bridge child errored; will restart', { error: err.message });
        if (sseAbort) sseAbort.abort();
        void transitionDisconnected('bridge_error');
      } else {
        resetReadiness();
      }
    });
    child.once('exit', (code, signal) => {
      const intentionalStop = bridgeChild !== child;
      if (bridgeChild === child) bridgeChild = null;
      bridgeChildDead = true;
      if (!destroyed && !exitError) {
        exitError = new Error(`wa-bridge exited early (code=${code}, signal=${signal})`);
      }
      resolveExited();
      if (startupComplete && !destroyed && !intentionalStop) {
        captureCrashHealthyUptime();
        log.error('wa-bridge child exited unexpectedly; will restart', { code, signal });
        if (sseAbort) sseAbort.abort();
        void transitionDisconnected('bridge_exited');
      } else {
        resetReadiness();
      }
    });

    const buildExitError = async (err) => {
      await Promise.race([
        Promise.all([stderrClosed, stdoutClosed]),
        new Promise((resolve) => setTimeout(resolve, 50)),
      ]);
      await stopSpawnedBridge();
      return Object.assign(err, { bindConflict: isBindConflict() });
    };

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (exitError) {
        throw await buildExitError(exitError);
      }
      try {
        await refreshHealth();
        if (exitError) {
          throw await buildExitError(exitError);
        }
        if (bridgeChildDead) {
          throw await buildExitError(new Error('wa-bridge exited during startup'));
        }
        startupComplete = true;
        return;
      } catch (err) {
        if (err && /** @type {any} */ (err).bindConflict !== undefined) {
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    if (exitError) {
      throw await buildExitError(exitError);
    }
    await stopSpawnedBridge();
    throw new Error(`wa-bridge did not become healthy within ${timeoutMs}ms`);
  }

  async function spawnBridgeIfNeeded() {
    if (!autoStart) return;
    const maxAttempts = configuredUrl ? 1 : 3;
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        await spawnBridgeAttempt();
        return;
      } catch (err) {
        lastErr = err;
        if (attempt < maxAttempts && err && /** @type {any} */ (err).bindConflict && !destroyed) {
          log.warn('wa-bridge ephemeral port bind conflict; retrying', {
            attempt,
            error: /** @type {any} */ (err).message,
          });
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  }

  async function connectInitialBridgeAndSse() {
    const maxAttempts = autoStart && !configuredUrl ? 3 : 1;
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        if (autoStart) await spawnBridgeAttempt();
        let health = await refreshHealth();
        const ac = new AbortController();
        sseAbort = ac;
        let initialStream;
        try {
          initialStream = await openSseStream(ac.signal, timeoutMs);
        } catch (err) {
          if (/** @type {any} */ (err)?.status !== 409 || destroyed) throw err;
          health = await refreshHealth();
          initialStream = await openSseStream(ac.signal, timeoutMs);
        }
        return { health, initialStream };
      } catch (err) {
        lastErr = err;
        if (sseAbort) {
          sseAbort.abort();
          sseAbort = null;
        }
        const retryable =
          attempt < maxAttempts &&
          autoStart &&
          !configuredUrl &&
          !destroyed &&
          (Boolean(/** @type {any} */ (err)?.bindConflict) || (await waitForChildBindConflict(timeoutMs)));
        await stopSpawnedBridge();
        if (retryable) {
          log.warn('wa-bridge ephemeral port bind conflict; retrying', {
            attempt,
            error: /** @type {any} */ (err).message,
          });
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  }

  const transport = {
    [WA_TRANSPORT]: true,
    name: 'whatsmeow',
    stateDb: sharedStateDb,
    inboundDecisionPath,
    get baseUrl() {
      return baseUrl;
    },
    async initialize() {
      if (initialized || destroyed) return;
      initialized = true;
      let initialStream;
      let health;
      try {
        ({ health, initialStream } = await connectInitialBridgeAndSse());
      } catch (err) {
        initialized = false;
        if (sseAbort) {
          sseAbort.abort();
          sseAbort = null;
        }
        await stopSpawnedBridge();
        if (signalShutdownPromise) {
          await signalShutdownPromise;
          return;
        }
        throw err;
      }
      const healthTransition = transitionHealth(health);
      scheduleSseLoop(initialStream);
      void healthTransition;
    },
    async destroy() {
      destroyed = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (sseAbort) {
        sseAbort.abort();
        sseAbort = null;
      }
      await stopSpawnedBridge();
      if (ownedMemoryDb) {
        try { ownedMemoryDb.close(); } catch { /* best-effort close */ }
        ownedMemoryDb = null;
      }
    },
    getSelfWid() {
      return selfWid;
    },
    getSessionId() {
      return sessionId;
    },
    getSelfLid() {
      return selfLid;
    },
    on(event, handler) {
      let list = listeners.get(event);
      if (!list) {
        list = [];
        listeners.set(event, list);
      }
      list.push(handler);
    },
    async sendText(chatId, text) {
      const data = await apiRequest('POST', '/v1/send/text', { chatId, text });
      return { id: ownSentId(data) };
    },
    async sendPoll(chatId, { name, options: pollOptions, allowMultipleAnswers = false }) {
      const data = await apiRequest('POST', '/v1/send/poll', {
        chatId,
        name,
        options: pollOptions,
        allowMultipleAnswers: Boolean(allowMultipleAnswers),
      });
      return { id: ownSentId(data) };
    },
    async forwardMessage(messageId, targetChatId) {
      if (!messageId) throw new Error('message id unavailable for forward');
      if (!targetChatId) throw new Error('target chat id unavailable for forward');
      await apiRequest('POST', '/v1/message/forward', { messageId, targetChatId });
    },
    async getChat(chatId) {
      const id = typeof chatId === 'string' ? chatId : '';
      if (!id) return null;
      return {
        id,
        isGroup: /@g\.us$/i.test(id),
        isChannel: /@newsletter$/i.test(id),
      };
    },
    async getContact(contactId) {
      if (!contactId) return null;
      try {
        const data = await apiRequest(
          'GET',
          `/v1/contact?id=${encodeURIComponent(String(contactId))}`,
        );
        return normalizeContactPayload(data);
      } catch {
        return null;
      }
    },
    async getChatContact(chat) {
      const id = typeof chat === 'string' ? chat : chat && chat.id;
      if (!id) return null;
      return transport.getContact(id);
    },
    async archiveChat(chat) {
      const chatId = typeof chat === 'string' ? chat : chat && chat.id;
      if (!chatId) throw new Error('chatId is required for archive');
      await apiRequest('POST', '/v1/chat/archive', { chatId, archived: true });
    },
    async muteChat(chat) {
      const chatId = typeof chat === 'string' ? chat : chat && chat.id;
      if (!chatId) return false;
      await apiRequest('POST', '/v1/chat/mute', { chatId, muted: true });
      return true;
    },
    async unmuteChat(chat) {
      const chatId = typeof chat === 'string' ? chat : chat && chat.id;
      if (!chatId) return false;
      await apiRequest('POST', '/v1/chat/mute', { chatId, muted: false });
      return true;
    },
    canBlockContact(contact) {
      return Boolean(contact && contact.id);
    },
    async blockContact(contact) {
      const id = typeof contact === 'string' ? contact : contact && contact.id;
      if (!id) throw new Error('contact.block unavailable');
      await apiRequest('POST', '/v1/contact/block', { id, blocked: true });
    },
    canUnblockContact(contact) {
      return Boolean(contact && contact.id);
    },
    async unblockContact(contact) {
      const id = typeof contact === 'string' ? contact : contact && contact.id;
      if (!id) throw new Error('contact.unblock unavailable');
      await apiRequest('POST', '/v1/contact/block', { id, blocked: false });
    },
    async saveContactName(phone, name) {
      await apiRequest('POST', '/v1/contact/label', { phone, name });
    },
    async deleteContactName(phone, expectedName) {
      await apiRequest('DELETE', '/v1/contact/label', { phone, expectedName });
    },
    async resolveLidMappings(ids) {
      const list = Array.isArray(ids) ? ids : [ids];
      const data = await apiRequest('POST', '/v1/lid/resolve', { ids: list });
      return Array.isArray(data && data.mappings) ? data.mappings : [];
    },
    async isSelfChatId(chatId) {
      if (!chatId) return false;
      if (selfWid && chatId === selfWid) return true;
      if (selfLid && chatId === selfLid) return true;
      if (!selfWid) return false;
      try {
        const mappings = await transport.resolveLidMappings([selfWid]);
        return mappings.some(
          ({ lid, pn }) =>
            (pn === selfWid && lid === chatId) || (lid === selfWid && pn === chatId),
        );
      } catch {
        return false;
      }
    },
  };

  return transport;
}

const SUPPORTED_TRANSPORTS = ['whatsmeow'];

function isWaTransport(value) {
  return Boolean(value && typeof value === 'object' && value[WA_TRANSPORT] === true);
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 */
function resolveTransportName(env = process.env) {
  const raw = env && env.WA_TRANSPORT != null ? String(env.WA_TRANSPORT).trim().toLowerCase() : '';
  if (raw) return raw;
  return 'whatsmeow';
}

/** @param {{ env?: NodeJS.ProcessEnv, dbPath?: string, stateDb?: any }} [options] */
function createWhatsAppTransport({ env = process.env, dbPath = undefined, stateDb = undefined } = {}) {
  const effectiveDbPath =
    dbPath ||
    (hasNonEmptyEnv(env && env.WA_BRIDGE_DB_PATH)
      ? String(env && env.WA_BRIDGE_DB_PATH).trim()
      : path.join(process.cwd(), 'wa-bridge.db'));
  const name = resolveTransportName(env);
  if (name === 'whatsmeow') {
    return createWhatsmeowTransport({ env, dbPath: effectiveDbPath, stateDb });
  }
  throw new Error(
    `Unsupported WA_TRANSPORT "${name}" (supported: ${SUPPORTED_TRANSPORTS.join(', ')})`,
  );
}

module.exports = {
  WA_TRANSPORT,
  SUPPORTED_TRANSPORTS,
  isWaTransport,
  resolveTransportName,
  createWhatsAppTransport,
  DEFAULT_BRIDGE_CRASH_BACKOFF_MAX_MS,
  DEFAULT_BRIDGE_HEALTHY_UPTIME_MS,
  createBridgeCrashBackoff,
  isLoopbackHostname,
  validateBridgeBaseUrl,
  parseSseBlock,
  bridgeChildEnv,
  createWhatsmeowTransport,
};
