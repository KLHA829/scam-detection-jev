// @ts-check
'use strict';

const fs = require('fs');
const path = require('path');
const log = require('../core/log');

/**
 * Load node:sqlite while hiding only Node's ExperimentalWarning for it.
 * Real errors and every other warning still propagate unchanged.
 */
function loadSqlite() {
  const originalEmitWarning = process.emitWarning;
  process.emitWarning = /** @type {any} */ (function emitWarning(warning, ...args) {
    const message = typeof warning === 'string' ? warning : warning && /** @type {any} */ (warning).message;
    if (/SQLite is an experimental feature/i.test(String(message || ''))) return;
    return originalEmitWarning.call(process, warning, ...args);
  });
  try {
    return require('node:sqlite');
  } finally {
    process.emitWarning = originalEmitWarning;
  }
}

const { DatabaseSync } = loadSqlite();

const STATE_DB_MARK = Symbol.for('scam-detection-jev.state-db');
const TEST_FAST_SYNC_MARK = Symbol.for('scam-detection-jev.test-fast-sync');
const SCHEMA_VERSION = 1;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS operator_mode (
  account_id TEXT PRIMARY KEY,
  updated_at INTEGER NOT NULL,
  data_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS review_items (
  poll_id TEXT PRIMARY KEY,
  account_id TEXT,
  chat_id TEXT,
  message_id TEXT,
  kind TEXT,
  resolved INTEGER NOT NULL DEFAULT 0,
  claimed INTEGER NOT NULL DEFAULT 0,
  resolved_at TEXT,
  created_at TEXT,
  data_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_review_items_resolved_kind ON review_items(resolved, kind);
CREATE INDEX IF NOT EXISTS idx_review_items_message_id ON review_items(message_id);
CREATE INDEX IF NOT EXISTS idx_review_items_chat_id ON review_items(chat_id);
CREATE TABLE IF NOT EXISTS llm_cooldowns (
  account_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  last_review_ms INTEGER NOT NULL,
  PRIMARY KEY (account_id, chat_id)
);
CREATE TABLE IF NOT EXISTS bot_contact_names (
  account_id TEXT NOT NULL,
  contact_key TEXT NOT NULL,
  name TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (account_id, contact_key)
);
CREATE TABLE IF NOT EXISTS user_restored_chats (
  account_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (account_id, chat_id)
);
CREATE TABLE IF NOT EXISTS recent_context (
  chat_id TEXT PRIMARY KEY,
  account_id TEXT,
  seq INTEGER NOT NULL,
  data_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bridge_cursors (
  store_key TEXT PRIMARY KEY,
  cursor_id TEXT NOT NULL,
  is_legacy_url INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS bridge_checkpoints (
  store_key TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  data_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bridge_handled_self_ids (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT UNIQUE NOT NULL
);
CREATE TABLE IF NOT EXISTS inbound_completed (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT UNIQUE NOT NULL
);
CREATE TABLE IF NOT EXISTS inbound_pending (
  key TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  data_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS inbound_offered (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT UNIQUE NOT NULL,
  poll_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS inbound_revisions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT UNIQUE NOT NULL,
  key TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS block_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT,
  chat_id TEXT,
  at_ms INTEGER,
  active INTEGER NOT NULL DEFAULT 0,
  data_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_block_log_chat_id ON block_log(chat_id, id);
`;

/** @param {NodeJS.ProcessEnv} [env] */
function defaultBotStateDbPath(env = process.env) {
  if (env && env.BOT_STATE_DB_PATH) return env.BOT_STATE_DB_PATH;
  return path.join(process.cwd(), 'bot-state.db');
}

/** @param {unknown} value */
function isStateDb(value) {
  if (!value || typeof value !== 'object') return false;
  const candidate = /** @type {any} */ (value);
  if (candidate[STATE_DB_MARK] === true) return true;
  return typeof candidate.prepare === 'function' &&
    typeof candidate.transaction === 'function' &&
    typeof candidate.isDegraded === 'function' &&
    typeof candidate.isCorrupt === 'function' &&
    typeof candidate.close === 'function' &&
    typeof candidate.path === 'string';
}

/** @param {any} err */
function errorMessage(err) {
  return err && err.message ? String(err.message) : String(err);
}

/** @param {any} err */
function isCorruptDbError(err) {
  const errcode = err && typeof err === 'object' ? Number(err.errcode) : NaN;
  if (errcode === 11 || errcode === 26) return true;
  const code = err && typeof err === 'object' ? String(err.code || '') : '';
  if (/SQLITE_(?:CORRUPT|NOTADB)/i.test(code)) return true;
  return /file is not a database|database disk image is malformed|database corruption|malformed database/i
    .test(errorMessage(err));
}

/** @param {any} err */
function isTransientDbError(err) {
  const code = err && typeof err === 'object' ? String(err.code || '') : '';
  if (['EBUSY', 'EACCES', 'EPERM', 'SQLITE_BUSY', 'SQLITE_CANTOPEN', 'STATE_DB_DEGRADED'].includes(code)) {
    return true;
  }
  const errcode = err && typeof err === 'object' ? Number(err.errcode) : NaN;
  if (errcode === 5 || errcode === 14) return true;
  return /unable to open database file|database is locked|resource busy/i.test(errorMessage(err));
}

/** @param {any} cause */
function unavailableCode(cause) {
  const code = cause && typeof cause === 'object' && typeof cause.code === 'string'
    ? cause.code
    : '';
  if (code && code !== 'ERR_SQLITE_ERROR') return code;
  return 'STATE_DB_DEGRADED';
}

/** @param {boolean} corrupt @param {any} [cause] */
function unavailableError(corrupt, cause = null) {
  const message = corrupt
    ? 'state database is corrupt'
    : cause && cause.message
      ? String(cause.message)
      : 'state database is temporarily unavailable';
  const err = new Error(message);
  /** @type {any} */ (err).code = corrupt
    ? 'STATE_DB_CORRUPT'
    : unavailableCode(cause);
  /** @type {any} */ (err).stateDbUnavailable = true;
  /** @type {any} */ (err).stateDbCorrupt = corrupt;
  if (!corrupt && cause && typeof cause === 'object') {
    /** @type {any} */ (err).errcode = cause.errcode;
    /** @type {any} */ (err).cause = cause;
  }
  return err;
}

/** @param {any} err @param {boolean} corrupt */
function isUnavailableError(err, corrupt) {
  if (err && typeof err === 'object' && err.stateDbUnavailable) {
    return Boolean(err.stateDbCorrupt) === Boolean(corrupt);
  }
  const code = err && typeof err === 'object' ? String(err.code || '') : '';
  return code === (corrupt ? 'STATE_DB_CORRUPT' : 'STATE_DB_DEGRADED');
}

/** @param {string} dirPath */
function ensurePrivateDir(dirPath) {
  const created = fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (created && process.platform !== 'win32') {
    try {
      fs.chmodSync(dirPath, 0o700);
    } catch { /* best-effort chmod */ }
  }
}

/** @param {string} dbPath */
function tightenDbFilePerms(dbPath) {
  if (!dbPath || dbPath === ':memory:' || process.platform === 'win32') return;
  for (const target of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      if (fs.existsSync(target) && fs.statSync(target).isFile()) fs.chmodSync(target, 0o600);
    } catch { /* best-effort chmod */ }
  }
}

/** @param {string} dbPath */
function probeStateFile(dbPath) {
  let stat;
  try {
    stat = fs.statSync(dbPath);
  } catch (err) {
    if (err && /** @type {any} */ (err).code === 'ENOENT') {
      const fd = fs.openSync(dbPath, 'a+', 0o600);
      try {
        /* create with private permissions before SQLite opens it */
      } finally {
        fs.closeSync(fd);
      }
      return;
    }
    throw err;
  }
  if (!stat || !stat.isFile()) return;
  const fd = fs.openSync(dbPath, 'r+');
  try {
    /* accessible for read/write */
  } finally {
    fs.closeSync(fd);
  }
}

/** @param {string} dbPath */
function backupCorruptDb(dbPath) {
  if (!dbPath || dbPath === ':memory:') return null;
  const backup = `${dbPath}.corrupt.${Date.now()}`;
  for (const suffix of ['', '-wal', '-shm']) {
    const source = `${dbPath}${suffix}`;
    try {
      if (!fs.existsSync(source)) continue;
      const target = `${backup}${suffix}`;
      fs.copyFileSync(source, target);
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(target, 0o600);
        } catch { /* best-effort chmod */ }
      }
    } catch { /* corrupt backup is best-effort */ }
  }
  return backup;
}

/** @param {any} onCorrupt @param {string} reason */
function notifyCorrupt(onCorrupt, reason) {
  if (typeof onCorrupt !== 'function') return;
  try {
    const result = onCorrupt(reason);
    if (result && typeof result.catch === 'function') void result.catch(() => {});
  } catch { /* alert callbacks must not break storage */ }
}

/** @type {Map<string, string>} */
const verifiedFiles = new Map();

/** @param {string} dbPath */
function fileStamp(dbPath) {
  try {
    const stat = fs.statSync(dbPath);
    return `${stat.size}:${stat.mtimeMs}`;
  } catch {
    return null;
  }
}

function defaultDurable() {
  return !/** @type {any} */ (globalThis)[TEST_FAST_SYNC_MARK];
}

/**
 * Open the built-in SQLite state database. Corrupt databases are copied aside
 * and fail closed; transient open failures return a handle that can recover.
 * @param {string} [dbPath]
 * @param {{ onCorrupt?: (reason: string) => any, env?: NodeJS.ProcessEnv, ephemeral?: boolean, durable?: boolean }} [options]
 */
function openStateDb(
  dbPath = defaultBotStateDbPath(),
  { onCorrupt, env = process.env, ephemeral = false, durable = defaultDurable() } = {},
) {
  const pathName = dbPath || defaultBotStateDbPath(env);
  /** @type {any} */
  let rawDb = null;
  let degraded = false;
  let corrupt = false;
  let closed = false;
  let sidecarPermsTightened = false;
  /** @type {any} */
  let lastError = null;
  let depth = 0;
  let savepointCounter = 0;
  /** @type {Map<string, any>} */
  const statementCache = new Map();
  /** @type {Set<string>} */
  const legacyTransients = new Set();

  /** @param {any} raw */
  function resetStatementCache(raw) {
    statementCache.clear();
    rawDb = raw;
    degraded = false;
    corrupt = false;
    closed = false;
    sidecarPermsTightened = false;
    lastError = null;
  }

  function handleUnavailable() {
    throw unavailableError(corrupt, lastError);
  }

  function openInternal() {
    try {
      const isMemory = pathName === ':memory:';
      if (!isMemory) {
        ensurePrivateDir(path.dirname(pathName));
        probeStateFile(pathName);
        tightenDbFilePerms(pathName);
        const stat = fs.statSync(pathName);
        if (stat.isFile() && stat.size > 0 && stat.size < 100) {
          throw Object.assign(new Error('file is not a database'), { errcode: 26 });
        }
      }
      const db = new DatabaseSync(pathName);
      let stage = 'pragmas';
      try {
        db.exec('PRAGMA busy_timeout = 5000');
        if (!isMemory) {
          if (!ephemeral) {
            db.exec('PRAGMA journal_mode = WAL');
            db.exec(durable === false ? 'PRAGMA synchronous = OFF' : 'PRAGMA synchronous = FULL');
          } else {
            db.exec(durable === false ? 'PRAGMA synchronous = OFF' : 'PRAGMA synchronous = NORMAL');
          }
        }
        db.exec('PRAGMA foreign_keys = ON');
        stage = 'quick_check';
        const resolvedPath = isMemory ? null : path.resolve(pathName);
        const skipQuickCheck = isMemory || Boolean(
          ephemeral && resolvedPath && verifiedFiles.get(resolvedPath) === fileStamp(pathName),
        );
        if (!skipQuickCheck) {
          const quick = db.prepare('PRAGMA quick_check').all();
          const value = quick.length === 1 && quick[0] ? Object.values(quick[0])[0] : null;
          if (value !== 'ok') throw Object.assign(new Error('state database quick_check failed'), { errcode: 11 });
        }
        stage = 'schema';
        const versionRow = db.prepare('PRAGMA user_version').get();
        const version = versionRow ? Number(Object.values(versionRow)[0]) : 0;
        if (!(version >= SCHEMA_VERSION)) {
          db.exec('BEGIN IMMEDIATE');
          try {
            db.exec(SCHEMA_SQL);
            db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
            db.exec('COMMIT');
          } catch (err) {
            try { db.exec('ROLLBACK'); } catch { /* best-effort rollback */ }
            throw err;
          }
        }
      } catch (err) {
        try { db.close(); } catch { /* best-effort close */ }
        if (stage === 'quick_check' || isCorruptDbError(err)) {
          const backup = backupCorruptDb(pathName);
          log.error('state database corrupt; failing closed', {
            path: pathName,
            backup,
            error: errorMessage(err),
          });
          degraded = true;
          corrupt = true;
          lastError = err;
          notifyCorrupt(onCorrupt, 'sqlite_corrupt');
          return false;
        }
        throw err;
      }
      resetStatementCache(db);
      tightenDbFilePerms(pathName);
      return true;
    } catch (err) {
      const isCorrupt = isCorruptDbError(err);
      if (isCorrupt) {
        const backup = backupCorruptDb(pathName);
        log.error('state database corrupt; failing closed', {
          path: pathName,
          backup,
          error: errorMessage(err),
        });
        notifyCorrupt(onCorrupt, 'sqlite_corrupt');
      } else {
        log.error('failed to open state database; using degraded fail-closed handle', {
          path: pathName,
          code: err && /** @type {any} */ (err).code,
          error: errorMessage(err),
        });
      }
      rawDb = null;
      degraded = true;
      corrupt = isCorrupt;
      closed = false;
      lastError = err;
      return false;
    }
  }

  openInternal();

  const handle = {
    [STATE_DB_MARK]: true,
    path: pathName,
    get lastError() {
      return lastError;
    },
    prepare(sql) {
      if (closed || degraded || !rawDb) handleUnavailable();
      let statement = statementCache.get(sql);
      if (!statement) {
        statement = rawDb.prepare(sql);
        statementCache.set(sql, statement);
      }
      return statement;
    },
    exec(sql) {
      if (closed || degraded || !rawDb) handleUnavailable();
      return rawDb.exec(sql);
    },
    transaction(fn) {
      if (closed || degraded || !rawDb) handleUnavailable();
      if (depth === 0) {
        rawDb.exec('BEGIN IMMEDIATE');
        depth += 1;
        try {
          const result = fn();
          rawDb.exec('COMMIT');
          if (!sidecarPermsTightened) {
            tightenDbFilePerms(pathName);
            sidecarPermsTightened = true;
          }
          return result;
        } catch (err) {
          try { rawDb.exec('ROLLBACK'); } catch { /* best-effort rollback */ }
          throw err;
        } finally {
          depth -= 1;
        }
      }
      savepointCounter += 1;
      const name = `state_sp_${savepointCounter}`;
      rawDb.exec(`SAVEPOINT ${name}`);
      depth += 1;
      try {
        const result = fn();
        rawDb.exec(`RELEASE SAVEPOINT ${name}`);
        return result;
      } catch (err) {
        try {
          rawDb.exec(`ROLLBACK TO SAVEPOINT ${name}`);
          rawDb.exec(`RELEASE SAVEPOINT ${name}`);
        } catch { /* best-effort rollback */ }
        throw err;
      } finally {
        depth -= 1;
      }
    },
    close() {
      if (closed) return;
      closed = true;
      statementCache.clear();
      if (rawDb) {
        tightenDbFilePerms(pathName);
        try { rawDb.close(); } catch { /* best-effort close */ }
        rawDb = null;
      }
    },
    isDegraded() {
      return degraded || corrupt;
    },
    isCorrupt() {
      return corrupt;
    },
    /** @param {string} key */
    markLegacyTransient(key) {
      if (typeof key === 'string' && key) legacyTransients.add(key);
    },
    /** @param {string} key */
    isLegacyTransient(key) {
      return legacyTransients.has(key);
    },
    /** @param {string} [key] */
    clearLegacyTransient(key) {
      if (key == null) legacyTransients.clear();
      else legacyTransients.delete(key);
    },
    recover() {
      if (corrupt) return false;
      if (!degraded && rawDb && !closed) return true;
      if (closed) closed = false;
      return openInternal();
    },
  };

  return handle;
}

/**
 * Run `fn` against a state db. Persistent handles are used directly; string
 * paths open and close within the call so Windows tests never leave a handle
 * open behind a temp directory cleanup.
 * @template T
 * @param {any} dbOrPath
 * @param {(db: any) => T} fn
 * @param {{ onCorrupt?: (reason: string) => any, env?: NodeJS.ProcessEnv, durable?: boolean }} [options]
 * @returns {T}
 */
function withDb(dbOrPath, fn, { onCorrupt, env = process.env, durable = defaultDurable() } = {}) {
  if (isStateDb(dbOrPath)) {
    const db = /** @type {any} */ (dbOrPath);
    if (db.isDegraded() && !db.isCorrupt()) {
      try { db.recover(); } catch { /* handled below */ }
    }
    return fn(db);
  }
  const dbPath = typeof dbOrPath === 'string' && dbOrPath
    ? dbOrPath
    : defaultBotStateDbPath(env);
  const db = openStateDb(dbPath, { onCorrupt, env, ephemeral: true, durable });
  try {
    return fn(db);
  } finally {
    const healthy = !db.isDegraded();
    try { db.close(); } catch { /* best-effort close */ }
    if (healthy && dbPath !== ':memory:') {
      const stamp = fileStamp(dbPath);
      if (stamp != null) verifiedFiles.set(path.resolve(dbPath), stamp);
    }
  }
}

/** @param {any} db @param {string} key */
function readMeta(db, key) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row && typeof row.value === 'string' ? row.value : null;
}

/** @param {any} db @param {string} key @param {string} value */
function writeMeta(db, key, value) {
  db.prepare(
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value);
}

/** @param {any} db @param {string} key */
function deleteMeta(db, key) {
  db.prepare('DELETE FROM meta WHERE key = ?').run(key);
}

/**
 * SQLite-backed replacement for the old recoverable JSON state store.
 * Keeps the same load/recover/write/corruption lifecycle while storing
 * normalized rows through `readRaw`/`writeRaw`.
 * @template T
 * @param {{
 *   stateDb?: any,
 *   dbPath?: string | null,
 *   env?: NodeJS.ProcessEnv,
 *   label: string,
 *   onCorrupt?: (reason: string) => any,
 *   legacyCorruptKey?: string | null,
 *   corruptLoadsRows?: boolean,
 *   durable?: boolean,
 *   readRaw: (db: any) => any,
 *   parse?: (raw: any) => T,
 *   empty: () => T,
 *   writeRaw: (db: any, raw: any) => void,
 *   mergeRecovered?: (diskState: T) => void,
 * }} options
 */
function createDbStateStore({
  stateDb = null,
  dbPath = null,
  env = process.env,
  label,
  onCorrupt,
  legacyCorruptKey = null,
  corruptLoadsRows = false,
  durable = defaultDurable(),
  readRaw,
  parse = (raw) => /** @type {T} */ (raw),
  empty,
  writeRaw,
  mergeRecovered,
}) {
  const sharedDb = stateDb || null;
  const useMemory = !sharedDb && (dbPath == null || dbPath === '' || dbPath === ':memory:');
  const memoryHandle = useMemory ? openStateDb(':memory:', { env, onCorrupt }) : null;
  const pathDb = sharedDb ? sharedDb.path : useMemory ? null : String(dbPath);
  const legacyTransientKey = legacyCorruptKey
    ? legacyCorruptKey.replace(/^legacy_corrupt:/, '')
    : null;
  let diskReadFailed = false;
  let diskCorrupt = false;

  function hasLegacyTransient() {
    if (!legacyTransientKey) return false;
    return Boolean(
      (sharedDb && sharedDb.isLegacyTransient?.(legacyTransientKey)) ||
      (memoryHandle && memoryHandle.isLegacyTransient?.(legacyTransientKey)),
    );
  }

  /** @param {(db: any) => any} fn */
  function run(fn) {
    if (sharedDb) return withDb(sharedDb, fn, { env, onCorrupt });
    if (memoryHandle) return withDb(memoryHandle, fn, { env, onCorrupt });
    return withDb(pathDb, fn, { env, onCorrupt, durable });
  }

  /** @param {any} db */
  function ensureOpen(db) {
    if (db.isDegraded()) throw unavailableError(db.isCorrupt(), db.lastError || null);
  }

  function read() {
    try {
      if (hasLegacyTransient()) {
        return { state: empty(), transientError: true, corrupt: false, exists: true };
      }
      if (!sharedDb && !memoryHandle && pathDb && !fs.existsSync(pathDb)) {
        return { state: empty(), transientError: false, corrupt: false, exists: false };
      }
      return run((db) => {
        ensureOpen(db);
        const marker = legacyCorruptKey ? readMeta(db, legacyCorruptKey) : null;
        if (marker && !corruptLoadsRows) {
          return { state: empty(), transientError: false, corrupt: true, exists: true };
        }
        const raw = readRaw(db);
        const state = parse(raw);
        return {
          state,
          transientError: false,
          corrupt: Boolean(marker),
          exists: true,
        };
      });
    } catch (err) {
      const isCorrupt = isCorruptDbError(err) || isUnavailableError(err, true) ||
        Boolean(sharedDb && sharedDb.isCorrupt && sharedDb.isCorrupt()) ||
        Boolean(memoryHandle && memoryHandle.isCorrupt && memoryHandle.isCorrupt());
      const transient = !isCorrupt && (
        isUnavailableError(err, false) ||
        isTransientDbError(err) ||
        Boolean(sharedDb && sharedDb.isDegraded && sharedDb.isDegraded())
      );
      log.error(`failed to read ${label} state`, {
        path: pathDb,
        corrupt: isCorrupt,
        transient,
        error: errorMessage(err),
      });
      return {
        state: empty(),
        transientError: transient,
        corrupt: isCorrupt,
        exists: true,
      };
    }
  }

  function load() {
    const loaded = read();
    diskReadFailed = loaded.transientError;
    diskCorrupt = Boolean(loaded.corrupt);
    if (diskCorrupt) {
      log.error(`${label} state corrupt; failing closed`, { path: pathDb });
    }
    return loaded;
  }

  function recover() {
    if (!pathDb && !sharedDb && !memoryHandle) return true;
    if (!diskReadFailed) return true;
    const check = read();
    if (check.transientError) return false;
    if (check.corrupt) {
      diskCorrupt = true;
      diskReadFailed = false;
      log.error(`${label} state corrupt during recovery; failing closed`, { path: pathDb });
      return false;
    }
    if (typeof mergeRecovered === 'function') mergeRecovered(check.state);
    diskReadFailed = false;
    diskCorrupt = false;
    return true;
  }

  /**
   * @param {(() => any) | any} serialize
   * @param {{ forceOverwrite?: boolean }} [options]
   */
  function write(serialize, { forceOverwrite = false } = {}) {
    if (diskReadFailed && !forceOverwrite && !recover()) {
      throw new Error(`refusing to overwrite ${label} after transient read failure`);
    }
    const payload = typeof serialize === 'function' ? serialize() : serialize;
    run((db) => {
      ensureOpen(db);
      db.transaction(() => {
        writeRaw(db, payload);
        if (legacyCorruptKey) deleteMeta(db, legacyCorruptKey);
      });
    });
    diskCorrupt = false;
    if (forceOverwrite) diskReadFailed = false;
  }

  return {
    path: pathDb,
    read,
    load,
    recover,
    write,
    isDegraded() {
      return diskReadFailed || diskCorrupt ||
        Boolean(sharedDb && sharedDb.isDegraded && sharedDb.isDegraded()) ||
        Boolean(memoryHandle && memoryHandle.isDegraded && memoryHandle.isDegraded());
    },
    isCorrupt() {
      return diskCorrupt ||
        Boolean(sharedDb && sharedDb.isCorrupt && sharedDb.isCorrupt()) ||
        Boolean(memoryHandle && memoryHandle.isCorrupt && memoryHandle.isCorrupt());
    },
  };
}

module.exports = {
  defaultBotStateDbPath,
  isStateDb,
  openStateDb,
  withDb,
  createDbStateStore,
  readMeta,
  writeMeta,
  deleteMeta,
};
