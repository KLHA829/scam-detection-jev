// @ts-check
'use strict';

const path = require('path');
const log = require('../../core/log');
const { openStateDb } = require('../../store/db');
const { isLogoutDisconnectReason } = require('../../store/account');
const { apiRequest, parseTimeoutMs, parseSseBlock } = require('./http-client');
const {
  DEFAULT_BRIDGE_CRASH_BACKOFF_MAX_MS,
  DEFAULT_BRIDGE_HEALTHY_UPTIME_MS,
  isLoopbackHostname,
  validateBridgeBaseUrl,
  createBridgeCrashBackoff,
  bridgeChildEnv,
  hasNonEmptyEnv,
  resolveAutoStart,
  effectiveDbPath,
  defaultBridgeBinaryPath,
  createBridgeProcess,
} = require('./bridge-process');
const { createBridgeStateStore, defaultCursorPath, ownerKey } = require('./bridge-state');
const {
  DEFAULT_SSE_IDLE_MS,
  INITIAL_RECONNECT_MS,
  MAX_RECONNECT_MS,
  createSseEngine,
} = require('./sse-stream');
const { createContactsMethods } = require('./contacts');

const WA_TRANSPORT = Symbol.for('scam-detection-jev.wa-transport');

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
  const timeoutMs = parseTimeoutMs(options.timeoutMs ?? env.WA_BRIDGE_TIMEOUT_MS, 15000);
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
    : validateBridgeBaseUrl(explicitUrl || 'http://127.0.0.1:8767');
  const initialBaseUrl = configuredUrl;
  const configuredToken = String(options.token ?? env.WA_BRIDGE_TOKEN ?? '').trim();
  const autoRotateToken = autoStart && !configuredToken;
  const initialToken = configuredToken;

  if (!autoStart && !configuredToken) {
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

  const ctx = /** @type {any} */ ({
    env,
    fetchImpl,
    autoStart,
    binPath,
    binArgs,
    dbPath,
    timeoutMs,
    sseIdleMs,
    reconnectBaseMs,
    reconnectMaxMs,
    crashBackoffMaxMs,
    crashBackoffBaseMs,
    crashResetMs,
    now,
    bridgeCrashBackoff,
    explicitUrl,
    configuredUrl,
    baseUrl: initialBaseUrl,
    configuredToken,
    autoRotateToken,
    token: initialToken,
    ownedMemoryDb,
    sharedStateDb,
    inboundDecisionPath,
    stateStore,
    // The bot's own sends must never come back as operator text if the bridge echoes them.
    /** @param {any} data */
    ownSentId(data) {
      const id = data && typeof data.id === 'string' ? data.id : null;
      if (id) stateStore.markHandledSelfId(id);
      return id;
    },
    /** @type {Map<string, Array<Function>>} */
    listeners: new Map(),
    /** @type {string|null} */
    selfWid: null,
    /** @type {string|null} */
    selfLid: null,
    sessionId: '',
    cursorKey: '',
    lastEventId: '',
    checkpoint: undefined,
    reportedInterruptedBatch: undefined,
    activeWriteGaps: new Set(),
    lastLink: undefined,
    interruptedHold: undefined,
    destroyed: false,
    initialized: false,
    readyEmitted: false,
    streamStalled: false,
    /** @type {string|null} */
    readyEpoch: null,
    /** @type {AbortController | null} */
    sseAbort: null,
    /** @type {NodeJS.Timeout | null} */
    reconnectTimer: null,
    /** @type {import('child_process').ChildProcess | null} */
    bridgeChild: null,
    bridgeChildDead: false,
    /** @type {number | null} */
    bridgeHealthyAt: null,
    pendingCrashHealthyUptime: 0,
    /** @type {(() => void) | null} */
    exitCleanup: null,
    /** @type {(() => void) | null} */
    sigtermCleanup: null,
    /** @type {(() => void) | null} */
    sigintCleanup: null,
    /** @type {any[]} */
    pendingCommits: [],
    /** @type {Map<string, any>} */
    uncommittedById: new Map(),
    /** @type {any} */
    lastSpawnMeta: null,
    /** @type {Promise<void> | null} */
    stopPromise: null,
    /** @type {Promise<void> | null} */
    signalShutdownPromise: null,
    /** @type {any} */
    transport: null,
  });

  function clearSelfIdentity() {
    ctx.selfWid = null;
    ctx.selfLid = null;
  }

  /**
   * @param {any} source
   * @returns {{ nextWid: string | null, nextLid: string | null, changed: boolean }}
   */
  function resolveNextIdentity(source) {
    let nextWid = ctx.selfWid;
    let nextLid = ctx.selfLid;
    if (source && typeof source === 'object') {
      const incomingWid = typeof source.selfWid === 'string' && source.selfWid ? source.selfWid : null;
      const incomingLid = typeof source.selfLid === 'string' && source.selfLid ? source.selfLid : null;
      if (incomingWid && ctx.selfWid && incomingWid !== ctx.selfWid) {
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
    return { nextWid, nextLid, changed: nextWid !== ctx.selfWid || nextLid !== ctx.selfLid };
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
    const prevWid = ctx.selfWid;
    if (typeof source?.selfWid !== 'string' || !source.selfWid.trim()) {
      if (prevWid) return transitionDisconnected('logged_out');
      ctx.resetReadiness();
      return Promise.resolve();
    }
    const { nextWid, nextLid, changed } = resolveNextIdentity(source);
    const nextSession = typeof source?.sessionId === 'string' ? source.sessionId : '';
    const ownerChanged = ctx.checkpoint && ctx.checkpoint.owner !== ownerKey(nextWid);
    if (ownerChanged) {
      ctx.resetCommits();
      ctx.lastEventId = '';
    }
    if (!ctx.checkpoint || ownerChanged || (prevWid && prevWid !== nextWid) || nextSession !== ctx.sessionId) {
      ctx.resetReadiness();
    }
    ctx.sessionId = nextSession;
    ctx.checkpoint = stateStore.bind(ctx.cursorKey, nextWid);
    if (ctx.lastLink?.wid !== nextWid) ctx.lastLink = stateStore.priorLink(ctx.cursorKey, nextWid);
    ctx.selfWid = nextWid;
    ctx.selfLid = nextLid;
    if (autoStart && ctx.bridgeHealthyAt == null) ctx.bridgeHealthyAt = now();
    const firstReady = !ctx.readyEmitted || changed;
    const ready = ctx.emitReadyOnce(epoch, changed);
    if (firstReady && ctx.checkpoint.gap) ctx.emitGap(ctx.checkpoint);
    if (ctx.lastLink?.wid === nextWid && ctx.lastLink.key !== ctx.cursorKey && !ctx.lastEventId && !ctx.checkpoint.gap) {
      ctx.recordGap('store_changed', ctx.lastLink.checkpoint.at);
    }
    if (ctx.interruptedHold?.key === ctx.cursorKey && (!ctx.interruptedHold.owner || ctx.interruptedHold.owner === ctx.checkpoint.owner)) {
      ctx.recordGap('interrupted_hold');
    }
    ctx.interruptedHold = undefined;
    ctx.lastLink = { wid: nextWid, key: ctx.cursorKey, checkpoint: ctx.checkpoint };
    return ready;
  }

  /**
   * @param {any} [reason]
   * @param {number} [lastActivityAt]
   */
  function transitionDisconnected(reason = 'disconnected', lastActivityAt) {
    const disconnectReason = reason || 'disconnected';
    ctx.resetReadiness();
    ctx.bridgeHealthyAt = null;
    if (isLogoutDisconnectReason(disconnectReason)) {
      clearSelfIdentity();
    }
    return ctx.invokeListeners('disconnected', disconnectReason, lastActivityAt);
  }

  /** @param {any} qr */
  function transitionQr(qr) {
    if (typeof qr !== 'string' || !qr) return undefined;
    ctx.resetReadiness();
    ctx.bridgeHealthyAt = null;
    clearSelfIdentity();
    return ctx.invokeListeners('qr', qr);
  }

  /** @param {any} [reason] */
  function transitionAuthFailure(reason = 'auth_failure') {
    const hadIdentity = ctx.selfWid !== null || ctx.selfLid !== null;
    ctx.resetReadiness();
    ctx.bridgeHealthyAt = null;
    clearSelfIdentity();
    const disconnectTask = hadIdentity ? ctx.invokeListeners('disconnected', 'logged_out') : Promise.resolve();
    const failureTask = ctx.invokeListeners('auth_failure', reason || 'auth_failure');
    return Promise.all([disconnectTask, failureTask]).then(() => undefined);
  }

  /**
   * Bridge bearer-token rejection (HTTP 401/403) is a sidecar transport error, not a WhatsApp
   * account logout: surface `auth_failure` without clearing `selfWid` or per-account stores.
   * @param {any} [reason]
   */
  function transitionBridgeAuthFailure(reason = 'bridge_auth_failure') {
    ctx.resetReadiness();
    ctx.bridgeHealthyAt = null;
    return ctx.invokeListeners('auth_failure', reason || 'bridge_auth_failure');
  }

  function captureCrashHealthyUptime() {
    if (ctx.bridgeHealthyAt == null) return;
    const uptime = Math.max(0, now() - ctx.bridgeHealthyAt);
    if (uptime > ctx.pendingCrashHealthyUptime) ctx.pendingCrashHealthyUptime = uptime;
    ctx.bridgeHealthyAt = null;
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
      (ctx.selfWid !== null && incomingWid !== null && incomingWid !== ctx.selfWid);
    if (loggedOut) {
      if (ctx.selfWid !== null || ctx.selfLid !== null || ctx.readyEmitted) {
        return transitionDisconnected('logged_out');
      }
      ctx.resetReadiness();
      clearSelfIdentity();
      return Promise.resolve();
    }
    if (ctx.readyEmitted) {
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
          : ctx.baseUrl;
    const differentOwner = ctx.checkpoint && typeof health?.selfWid === 'string' && health.selfWid &&
      ctx.checkpoint.owner !== ownerKey(health.selfWid);
    if (nextCursorKey !== ctx.cursorKey || differentOwner) {
      const previousKey = ctx.cursorKey;
      ctx.resetCommits();
      ctx.cursorKey = nextCursorKey;
      ctx.lastEventId = stateStore.getCursor(ctx.cursorKey, previousKey ? '' : ctx.baseUrl, health?.selfWid);
    } else if (!ctx.lastEventId && ctx.cursorKey) {
      ctx.lastEventId = stateStore.getCursor(ctx.cursorKey, ctx.baseUrl, health?.selfWid);
    }
  }

  async function refreshHealth() {
    const health = await ctx.apiRequest('GET', '/health');
    selectCursor(health);
    return health;
  }

  Object.assign(ctx, {
    clearSelfIdentity,
    resolveNextIdentity,
    isHealthReady,
    transitionReady,
    transitionDisconnected,
    transitionQr,
    transitionAuthFailure,
    transitionBridgeAuthFailure,
    captureCrashHealthyUptime,
    transitionHealth,
    selectCursor,
    refreshHealth,
  });

  const processApi = createBridgeProcess(ctx);
  Object.assign(ctx, processApi);
  const sseApi = createSseEngine(ctx);
  Object.assign(ctx, sseApi);
  ctx.apiRequest = (method, urlPath, body) => apiRequest(ctx, method, urlPath, body);

  async function connectInitialBridgeAndSse() {
    const maxAttempts = ctx.autoStart && !ctx.configuredUrl ? 3 : 1;
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        if (ctx.autoStart) await ctx.spawnBridgeAttempt();
        let health = await ctx.refreshHealth();
        const ac = new AbortController();
        ctx.sseAbort = ac;
        let initialStream;
        try {
          initialStream = await ctx.openSseStream(ac.signal, ctx.timeoutMs);
        } catch (err) {
          if (/** @type {any} */ (err)?.status !== 409 || ctx.destroyed) throw err;
          health = await ctx.refreshHealth();
          initialStream = await ctx.openSseStream(ac.signal, ctx.timeoutMs);
        }
        return { health, initialStream };
      } catch (err) {
        lastErr = err;
        if (ctx.sseAbort) {
          ctx.sseAbort.abort();
          ctx.sseAbort = null;
        }
        const retryable =
          attempt < maxAttempts &&
          ctx.autoStart &&
          !ctx.configuredUrl &&
          !ctx.destroyed &&
          (Boolean(/** @type {any} */ (err)?.bindConflict) || (await ctx.waitForChildBindConflict(ctx.timeoutMs)));
        await ctx.stopSpawnedBridge();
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

  const contactMethods = createContactsMethods(ctx);
  const transport = {
    [WA_TRANSPORT]: true,
    name: 'whatsmeow',
    stateDb: ctx.sharedStateDb,
    inboundDecisionPath: ctx.inboundDecisionPath,
    get baseUrl() {
      return ctx.baseUrl;
    },
    async initialize() {
      if (ctx.initialized || ctx.destroyed) return;
      ctx.initialized = true;
      let initialStream;
      let health;
      try {
        ({ health, initialStream } = await connectInitialBridgeAndSse());
      } catch (err) {
        ctx.initialized = false;
        if (ctx.sseAbort) {
          ctx.sseAbort.abort();
          ctx.sseAbort = null;
        }
        await ctx.stopSpawnedBridge();
        if (ctx.signalShutdownPromise) {
          await ctx.signalShutdownPromise;
          return;
        }
        throw err;
      }
      const healthTransition = ctx.transitionHealth(health);
      ctx.scheduleSseLoop(initialStream);
      void healthTransition;
    },
    async destroy() {
      ctx.destroyed = true;
      if (ctx.reconnectTimer) {
        clearTimeout(ctx.reconnectTimer);
        ctx.reconnectTimer = null;
      }
      if (ctx.sseAbort) {
        ctx.sseAbort.abort();
        ctx.sseAbort = null;
      }
      await ctx.stopSpawnedBridge();
      if (ctx.ownedMemoryDb) {
        try { ctx.ownedMemoryDb.close(); } catch { /* best-effort close */ }
        ctx.ownedMemoryDb = null;
      }
    },
    getSelfWid() {
      return ctx.selfWid;
    },
    getSessionId() {
      return ctx.sessionId;
    },
    getStoreId() {
      // A legacy URL cursor is not proof of continuity across a reconnect.
      return ctx.cursorKey && ctx.cursorKey !== ctx.baseUrl ? ctx.cursorKey : null;
    },
    getSelfLid() {
      return ctx.selfLid;
    },
    on(event, handler) {
      let list = ctx.listeners.get(event);
      if (!list) {
        list = [];
        ctx.listeners.set(event, list);
      }
      list.push(handler);
    },
    ...contactMethods,
  };
  ctx.transport = transport;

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
  const resolvedDbPath = effectiveDbPath({ env, dbPath });
  const name = resolveTransportName(env);
  if (name === 'whatsmeow') {
    return createWhatsmeowTransport({ env, dbPath: resolvedDbPath, stateDb });
  }
  throw new Error(
    `Unsupported WA_TRANSPORT "${name}" (supported: ${SUPPORTED_TRANSPORTS.join(', ')})`,
  );
}

const createWhatsAppClient = createWhatsAppTransport;

module.exports = {
  WA_TRANSPORT,
  SUPPORTED_TRANSPORTS,
  isWaTransport,
  resolveTransportName,
  effectiveDbPath,
  createWhatsAppTransport,
  createWhatsAppClient,
  DEFAULT_BRIDGE_CRASH_BACKOFF_MAX_MS,
  DEFAULT_BRIDGE_HEALTHY_UPTIME_MS,
  createBridgeCrashBackoff,
  isLoopbackHostname,
  validateBridgeBaseUrl,
  parseSseBlock,
  bridgeChildEnv,
  createWhatsmeowTransport,
};
