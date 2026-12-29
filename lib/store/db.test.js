'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  defaultBotStateDbPath,
  isStateDb,
  openStateDb,
  withDb,
  readMeta,
  writeMeta,
} = require('./db');

const trackedDbs = new WeakMap();

function trackDb(t, db) {
  let list = trackedDbs.get(t);
  if (!list) {
    list = [];
    trackedDbs.set(t, list);
  }
  list.push(db);
  return db;
}

function closeTrackedDbs(t) {
  const list = trackedDbs.get(t);
  if (!list) return;
  for (const db of list.splice(0)) {
    try { db.close(); } catch { /* best-effort test cleanup */ }
  }
}

function tempDir(t, prefix = 'state-db-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    closeTrackedDbs(t);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function withOpenSyncFailure(dbPath, code, fn) {
  const original = fs.openSync;
  fs.openSync = function patchedOpen(target, ...rest) {
    if (typeof target === 'string' && path.resolve(target) === path.resolve(dbPath)) {
      const err = new Error(`${code}: injected open failure`);
      err.code = code;
      throw err;
    }
    return original.call(this, target, ...rest);
  };
  try {
    return fn();
  } finally {
    fs.openSync = original;
  }
}

describe('state database path and handle', () => {
  it('defaults to ./bot-state.db and honours BOT_STATE_DB_PATH', () => {
    assert.equal(defaultBotStateDbPath({}), path.join(process.cwd(), 'bot-state.db'));
    assert.equal(defaultBotStateDbPath({ BOT_STATE_DB_PATH: '/tmp/custom.db' }), '/tmp/custom.db');
  });

  it('recognises state db handles', (t) => {
    const dir = tempDir(t);
    const db = trackDb(t, openStateDb(path.join(dir, 'bot-state.db')));
    assert.equal(isStateDb(db), true);
    assert.equal(isStateDb({}), false);
    assert.equal(isStateDb(null), false);
  });

  it('creates the schema, WAL mode, full sync, foreign keys, permissions, and caches statements', (t) => {
    const dir = tempDir(t);
    const nested = path.join(dir, 'state');
    const dbPath = path.join(nested, 'bot-state.db');
    const db = trackDb(t, openStateDb(dbPath, { durable: true }));
    assert.equal(db.isDegraded(), false);
    assert.equal(db.isCorrupt(), false);
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(db.prepare('PRAGMA synchronous').get().synchronous, 2);
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout, 5000);
    assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
      .map((row) => row.name);
    for (const table of [
      'meta', 'operator_mode', 'review_items', 'llm_cooldowns', 'bot_contact_names',
      'user_restored_chats', 'recent_context', 'bridge_cursors', 'bridge_checkpoints',
      'bridge_handled_self_ids', 'inbound_completed', 'inbound_pending', 'inbound_offered',
      'inbound_revisions', 'block_log',
    ]) {
      assert.ok(tables.includes(table), `missing table ${table}`);
    }
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all()
      .map((row) => row.name);
    for (const index of [
      'idx_review_items_resolved_kind', 'idx_review_items_message_id',
      'idx_review_items_chat_id', 'idx_block_log_chat_id',
    ]) {
      assert.ok(indexes.includes(index), `missing index ${index}`);
    }
    const stmt = db.prepare('SELECT 1 AS one');
    assert.equal(db.prepare('SELECT 1 AS one'), stmt);
    writeMeta(db, 'probe', 'one');
    assert.equal(readMeta(db, 'probe'), 'one');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(nested).mode & 0o777, 0o700);
      assert.equal(fs.statSync(dbPath).mode & 0o777, 0o600);
    }
  });

  it('reopens an existing schema without rewriting data and keeps file permissions private', (t) => {
    const dir = tempDir(t);
    const dbPath = path.join(dir, 'bot-state.db');
    const first = openStateDb(dbPath);
    writeMeta(first, 'key', 'value');
    first.close();
    first.close();
    if (process.platform !== 'win32') fs.chmodSync(dbPath, 0o644);
    const second = trackDb(t, openStateDb(dbPath));
    assert.equal(second.prepare('PRAGMA user_version').get().user_version, 1);
    assert.equal(readMeta(second, 'key'), 'value');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(dbPath).mode & 0o777, 0o600);
    }
  });

  it('backs up corrupt databases, notifies onCorrupt, and fails closed', (t) => {
    const dir = tempDir(t);
    const dbPath = path.join(dir, 'bot-state.db');
    const corrupt = '{not a sqlite database';
    fs.writeFileSync(dbPath, corrupt);
    const reasons = [];
    const db = trackDb(t, openStateDb(dbPath, { onCorrupt: (reason) => reasons.push(reason) }));
    assert.equal(db.isDegraded(), true);
    assert.equal(db.isCorrupt(), true);
    assert.deepEqual(reasons, ['sqlite_corrupt']);
    assert.throws(() => db.prepare('SELECT 1'), { code: 'STATE_DB_CORRUPT' });
    assert.throws(() => db.transaction(() => 1), { code: 'STATE_DB_CORRUPT' });
    assert.throws(() => db.exec('SELECT 1'), { code: 'STATE_DB_CORRUPT' });
    assert.equal(fs.readFileSync(dbPath, 'utf8'), corrupt);
    const backups = fs.readdirSync(dir).filter((name) => name.startsWith('bot-state.db.corrupt.'));
    assert.equal(backups.length, 1);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(dir, backups[0])).mode & 0o777, 0o600);
    }
    assert.equal(db.recover(), false);
  });

  for (const code of ['EBUSY', 'EACCES', 'EPERM']) {
    it(`returns a transient degraded handle on ${code} and recovers once open succeeds`, (t) => {
      const dir = tempDir(t);
      const dbPath = path.join(dir, 'bot-state.db');
      const seed = trackDb(t, openStateDb(dbPath));
      writeMeta(seed, 'seed', 'yes');
      seed.close();
      const reasons = [];
      const db = trackDb(t, withOpenSyncFailure(dbPath, code, () =>
        openStateDb(dbPath, { onCorrupt: (reason) => reasons.push(reason) })));
      assert.equal(db.isDegraded(), true);
      assert.equal(db.isCorrupt(), false);
      assert.deepEqual(reasons, []);
      assert.throws(() => db.prepare('SELECT 1'), { code });
      assert.equal(db.recover(), true);
      assert.equal(db.isDegraded(), false);
      assert.equal(db.isCorrupt(), false);
      assert.equal(readMeta(db, 'seed'), 'yes');
    });
  }

  it('uses transaction with BEGIN IMMEDIATE and nested SAVEPOINT rollback', (t) => {
    const dir = tempDir(t);
    const db = trackDb(t, openStateDb(path.join(dir, 'bot-state.db')));
    db.transaction(() => {
      writeMeta(db, 'outer', '1');
      assert.throws(() => db.transaction(() => {
        writeMeta(db, 'inner', '2');
        throw new Error('rollback inner');
      }), /rollback inner/);
      writeMeta(db, 'after', '3');
    });
    assert.equal(readMeta(db, 'outer'), '1');
    assert.equal(readMeta(db, 'inner'), null);
    assert.equal(readMeta(db, 'after'), '3');
    assert.throws(() => db.transaction(() => {
      writeMeta(db, 'outer-rollback', 'x');
      throw new Error('rollback outer');
    }), /rollback outer/);
    assert.equal(readMeta(db, 'outer-rollback'), null);
  });

  it('supports an in-memory database without touching disk', (t) => {
    const db = openStateDb(':memory:');
    t.after(() => db.close());
    assert.equal(db.path, ':memory:');
    assert.equal(db.isDegraded(), false);
    writeMeta(db, 'mem', 'yes');
    assert.equal(readMeta(db, 'mem'), 'yes');
  });

  it('withDb reuses a persistent handle and opens/closes standalone string paths', (t) => {
    const dir = tempDir(t);
    const dbPath = path.join(dir, 'bot-state.db');
    const db = trackDb(t, openStateDb(dbPath));
    let seen = null;
    withDb(db, (inner) => { seen = inner; writeMeta(inner, 'a', '1'); });
    assert.equal(seen, db);
    assert.equal(readMeta(db, 'a'), '1');
    db.close();

    withDb(dbPath, (inner) => {
      assert.notEqual(inner, db);
      assert.equal(readMeta(inner, 'a'), '1');
      writeMeta(inner, 'b', '2');
    });
    // The standalone connection was closed; no WAL sidecar remains locked.
    assert.equal(fs.existsSync(dbPath), true);
    const renamed = path.join(dir, 'renamed.db');
    fs.renameSync(dbPath, renamed);
    fs.renameSync(renamed, dbPath);
    assert.equal(withDb(dbPath, (inner) => readMeta(inner, 'b')), '2');
  });

  it('does not emit the SQLite ExperimentalWarning', () => {
    const result = spawnSync(
      process.execPath,
      ['-e', "require('./lib/store/db.js')"],
      { cwd: path.join(__dirname, '..', '..'), encoding: 'utf8' },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /ExperimentalWarning: SQLite/);
  });

  it('defaults to synchronous=FULL when loaded without the test setup preload', (t) => {
    const dir = tempDir(t);
    const dbPath = path.join(dir, 'prod-sync.db');
    const result = spawnSync(
      process.execPath,
      [
        '-e',
        `const { openStateDb } = require('./lib/store/db.js');
         const db = openStateDb(${JSON.stringify(dbPath)});
         console.log(db.prepare('PRAGMA synchronous').get().synchronous);
         db.close();`,
      ],
      { cwd: path.join(__dirname, '..', '..'), encoding: 'utf8' },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), '2');
  });
});
