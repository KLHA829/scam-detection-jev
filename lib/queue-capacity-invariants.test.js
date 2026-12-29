'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createReviewQueue } = require('./store/review-queue');
const { openStateDb, withDb } = require('./store/db');

const OVERFILL = 600;

/** Every kind of item that is not settled yet, keyed by poll ID. */
function seedUnsettled(queue) {
  const at = new Date(Date.now() - 60_000).toISOString();
  const add = (row) => queue.add({ createdAt: at, resolved: false, ...row });
  add({ pollId: 'review', messageId: 'm-review', chatId: 'a@c.us' });
  add({ pollId: 'review-reminder', reminderOf: 'review', messageId: 'm-review', chatId: 'a@c.us' });
  add({ pollId: 'unblock', kind: 'unblock', chatId: 'b@c.us' });
  add({ pollId: 'unblock-sibling', kind: 'unblock', chatId: 'b@c.us' });
  add({ pollId: 'picker-claimed', kind: 'unblock_pick', candidates: [] });
  add({ pollId: 'picker-open', kind: 'unblock_pick', candidates: [] });
  add({ pollId: 'open-review', messageId: 'm-open', chatId: 'c@c.us' });
  add({ pollId: 'open-unblock', kind: 'unblock', chatId: 'd@c.us' });
  add({ pollId: 'held', messageId: 'm-held', chatId: 'e@c.us', accountId: 'old@c.us', heldFor: 'old@c.us' });
  assert.ok(queue.consume('review'));
  assert.ok(queue.consume('unblock'));
  assert.ok(queue.consume('picker-claimed'));
  return {
    claimed: ['review', 'review-reminder', 'unblock', 'unblock-sibling', 'picker-claimed'],
    open: ['picker-open', 'open-review', 'open-unblock', 'held'],
  };
}

/** Seed settled rows directly in SQLite so tests exercise capacity trimming without thousands of per-row commits. */
function seedSettledRows(db, count, prefix = 'done') {
  const insert = db.prepare(
    'INSERT OR REPLACE INTO review_items (poll_id, account_id, chat_id, message_id, kind, resolved, claimed, resolved_at, created_at, data_json) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  db.exec('BEGIN IMMEDIATE');
  try {
    for (let i = 0; i < count; i += 1) {
      const pollId = `${prefix}-${i}`;
      const messageId = `${prefix}-m-${i}`;
      const resolvedAt = new Date(Date.now() + 1000 + i).toISOString();
      const item = { pollId, messageId, chatId: 'z@c.us', resolved: true, resolvedAt };
      insert.run(pollId, null, 'z@c.us', messageId, null, 1, 0, resolvedAt, null, JSON.stringify(item));
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/** Seed settled rows directly in SQLite and reload the queue so trim runs against real on-disk state. */
function fillSettled(queue, db, count = OVERFILL, prefix = 'done') {
  const liveTail = Math.min(5, count);
  if (count > liveTail) seedSettledRows(db, count - liveTail, prefix);
  const active = count > liveTail ? createReviewQueue({ stateDb: db }) : queue;
  for (let i = count - liveTail; i < count; i += 1) {
    active.add({ pollId: `${prefix}-${i}`, messageId: `${prefix}-m-${i}`, chatId: 'z@c.us', resolved: false });
    active.consume(`${prefix}-${i}`);
    active.settle(`${prefix}-${i}`);
  }
  return active;
}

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

function tempQueue(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-capacity-'));
  t.after(() => {
    closeTrackedDbs(t);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return path.join(dir, 'queue.json');
}

function savedIds(db) {
  const rows = db.prepare('SELECT poll_id FROM review_items').all();
  return new Set(rows.map((row) => String(row.poll_id)));
}

describe('trimming the review queue at capacity', () => {
  it('never drops a claimed, open or held item, in memory or on disk', (t) => {
    const filePath = tempQueue(t);
    const db = trackDb(t, openStateDb(filePath));
    const queue = createReviewQueue({ stateDb: db });
    const { claimed, open } = seedUnsettled(queue);
    const after = fillSettled(queue, db);
    const onDisk = savedIds(db);
    assert.ok(onDisk.size <= 500 + claimed.length + open.length, 'settled items are trimmed');
    for (const pollId of [...claimed, ...open]) {
      assert.ok(after.get(pollId), `${pollId} stays in memory`);
      assert.ok(onDisk.has(pollId), `${pollId} stays on disk`);
    }
  });

  it('keeps every claimed choice reopenable after a restart past capacity', (t) => {
    const filePath = tempQueue(t);
    const db = trackDb(t, openStateDb(filePath));
    const { claimed, open } = seedUnsettled(createReviewQueue({ stateDb: db }));
    fillSettled(createReviewQueue({ stateDb: db }), db);
    const restarted = createReviewQueue({ stateDb: db });
    const after = fillSettled(restarted, db, OVERFILL, 'after');
    for (const pollId of claimed) {
      const item = after.get(pollId);
      assert.ok(item, `${pollId} survives`);
      assert.equal(item.resolved, false, `${pollId} is open again after the restart`);
    }
    for (const pollId of open) assert.ok(after.get(pollId), `${pollId} survives`);
  });

  it('keeps every unsettled item when a read outage recovers at capacity', (t) => {
    const filePath = tempQueue(t);
    const seedDb = trackDb(t, openStateDb(filePath));
    const seeded = createReviewQueue({ stateDb: seedDb });
    const { claimed, open } = seedUnsettled(seeded);
    fillSettled(seeded, seedDb, 495);
    seedDb.close();
    const original = fs.openSync;
    let queue;
    try {
      fs.openSync = function busyOpen(target, ...rest) {
        if (typeof target === 'string' && path.resolve(target) === path.resolve(filePath)) {
          throw Object.assign(new Error('EBUSY: injected'), { code: 'EBUSY' });
        }
        return original.call(this, target, ...rest);
      };
      queue = createReviewQueue({ filePath });
      for (let i = 0; i < 20; i += 1) {
        try {
          queue.add({ pollId: `outage-${i}`, messageId: `outage-m-${i}`, chatId: 'y@c.us', resolved: true });
        } catch {
          // Writes may be refused until storage is readable again.
        }
      }
    } finally {
      fs.openSync = original;
    }
    queue.findOpenReview();
    for (const pollId of claimed) assert.ok(queue.get(pollId), `${pollId} survives the recovery merge`);
    for (const pollId of open) assert.ok(queue.get(pollId), `${pollId} survives the recovery merge`);
    withDb(filePath, (db) => seedSettledRows(db, 45, 'post'));
    const reloaded = createReviewQueue({ filePath });
    fillSettled(reloaded, trackDb(t, openStateDb(filePath)), 5, 'post-tail');
    const onDisk = withDb(filePath, (db) => savedIds(db));
    for (const pollId of [...claimed, ...open]) assert.ok(onDisk.has(pollId), `${pollId} is saved after recovery`);
  });

  it('lets settled and voided items go once they are settled', (t) => {
    const filePath = tempQueue(t);
    const db = trackDb(t, openStateDb(filePath));
    const queue = createReviewQueue({ stateDb: db });
    const { open } = seedUnsettled(queue);
    queue.add({ pollId: 'voided', messageId: 'm-voided', chatId: 'f@c.us', resolved: false });
    assert.ok(queue.consume('voided'));
    queue.voidByMessageId('m-voided', 'edited');
    queue.release('voided');
    queue.settle('review');
    queue.settle('unblock');
    queue.settle('picker-claimed');
    queue.voidByMessageId('m-open', 'edited');
    const after = fillSettled(queue, db);
    for (const pollId of ['review', 'review-reminder', 'unblock', 'unblock-sibling', 'picker-claimed', 'voided', 'open-review']) {
      assert.ok(!after.get(pollId), `${pollId} is trimmed once settled`);
    }
    for (const pollId of open.filter((id) => id !== 'open-review')) assert.ok(after.get(pollId), `${pollId} stays`);
  });
});
