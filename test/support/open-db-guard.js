'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Windows refuses to delete or rename a file while SQLite holds it open; Linux
 * and macOS allow it. Apply the Windows rule everywhere so a test that removes
 * its temp dir before closing its database fails on every platform.
 */

/** @type {Map<object, string>} */
const openDatabases = new Map();

function loadSqlite() {
  const emitWarning = process.emitWarning;
  process.emitWarning = () => {};
  try {
    return require('node:sqlite');
  } finally {
    process.emitWarning = emitWarning;
  }
}

function realPath(target) {
  const resolved = path.resolve(String(target));
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function assertNoOpenDatabase(operation, target) {
  const root = realPath(target);
  for (const dbPath of openDatabases.values()) {
    if (dbPath === root || dbPath.startsWith(root + path.sep)) {
      throw Object.assign(
        new Error(
          `EBUSY: ${operation} '${target}' while SQLite database '${dbPath}' is still open. ` +
            'Windows rejects this. Call db.close() first, in the same t.after() or finally block. ' +
            't.after() hooks run in the order they were registered.',
        ),
        { code: 'EBUSY', path: String(target), syscall: operation },
      );
    }
  }
}

function installOpenDbGuard() {
  const sqlite = loadSqlite();
  const { DatabaseSync } = sqlite;

  sqlite.DatabaseSync = class GuardedDatabaseSync extends DatabaseSync {
    constructor(location, ...rest) {
      super(location, ...rest);
      if (location !== ':memory:') openDatabases.set(this, realPath(location));
    }

    close() {
      super.close();
      openDatabases.delete(this);
    }
  };

  for (const operation of ['rmSync', 'rmdirSync', 'unlinkSync', 'renameSync']) {
    const original = fs[operation];
    fs[operation] = function guarded(target, ...rest) {
      assertNoOpenDatabase(operation, target);
      return original.call(this, target, ...rest);
    };
  }
}

module.exports = { installOpenDbGuard };
