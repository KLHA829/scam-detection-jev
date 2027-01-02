'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { openStateDb } = require('../lib/store/db');

const makeDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'open-db-guard-'));

describe('open database guard', () => {
  it('rejects deleting or renaming an open database, as Windows does', () => {
    const dir = makeDir();
    const dbPath = path.join(dir, 'bot-state.db');
    const db = openStateDb(dbPath);
    try {
      assert.throws(() => fs.rmSync(dir, { recursive: true, force: true }), { code: 'EBUSY' });
      assert.throws(() => fs.unlinkSync(dbPath), { code: 'EBUSY' });
      assert.throws(() => fs.renameSync(dbPath, `${dbPath}.moved`), { code: 'EBUSY' });
      assert.equal(fs.existsSync(dbPath), true);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    assert.equal(fs.existsSync(dir), false);
  });

  it('allows deleting a sibling directory whose name is a prefix of the open one', () => {
    const dir = makeDir();
    const sibling = `${dir}-longer`;
    fs.mkdirSync(sibling);
    const db = openStateDb(path.join(sibling, 'bot-state.db'));
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      assert.equal(fs.existsSync(dir), false);
    } finally {
      db.close();
      fs.rmSync(sibling, { recursive: true, force: true });
    }
  });

  it('ignores in-memory databases', () => {
    const dir = makeDir();
    const cwd = process.cwd();
    // Opened from inside `dir`, so a guard that treated ':memory:' as a file would object.
    process.chdir(dir);
    const db = openStateDb(':memory:');
    process.chdir(cwd);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      assert.equal(fs.existsSync(dir), false);
    } finally {
      db.close();
    }
  });
});
