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

/** Settled choices, enough to push the queue well past capacity. */
function fillSettled(queue, count = OVERFILL, prefix = 'done') {
  for (let i = 0; i < count; i += 1) {
    queue.add({ pollId: `${prefix}-${i}`, messageId: `${prefix}-m-${i}`, chatId: 'z@c.us', resolved: false });
    queue.consume(`${prefix}-${i}`);
    queue.settle(`${prefix}-${i}`);
  }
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
    fillSettled(queue);
    const onDisk = savedIds(db);
    assert.ok(onDisk.size <= 500 + claimed.length + open.length, 'settled items are trimmed');
    for (const pollId of [...claimed, ...open]) {
      assert.ok(queue.get(pollId), `${pollId} stays in memory`);
      assert.ok(onDisk.has(pollId), `${pollId} stays on disk`);
    }
  });

  it('keeps every claimed choice reopenable after a restart past capacity', (t) => {
    const filePath = tempQueue(t);
    const db = trackDb(t, openStateDb(filePath));
    const { claimed, open } = seedUnsettled(createReviewQueue({ stateDb: db }));
    fillSettled(createReviewQueue({ stateDb: db }));
    const restarted = createReviewQueue({ stateDb: db });
    fillSettled(restarted, OVERFILL, 'after');
    for (const pollId of claimed) {
      const item = restarted.get(pollId);
      assert.ok(item, `${pollId} survives`);
      assert.equal(item.resolved, false, `${pollId} is open again after the restart`);
    }
    for (const pollId of open) assert.ok(restarted.get(pollId), `${pollId} survives`);
  });

  it('keeps every unsettled item when a read outage recovers at capacity', (t) => {
    const filePath = tempQueue(t);
    const seedDb = trackDb(t, openStateDb(filePath));
    const seeded = createReviewQueue({ stateDb: seedDb });
    const { claimed, open } = seedUnsettled(seeded);
    fillSettled(seeded, 495);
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
    fillSettled(queue, 50, 'post');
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
    fillSettled(queue);
    for (const pollId of ['review', 'review-reminder', 'unblock', 'unblock-sibling', 'picker-claimed', 'voided', 'open-review']) {
      assert.ok(!queue.get(pollId), `${pollId} is trimmed once settled`);
    }
    for (const pollId of open.filter((id) => id !== 'open-review')) assert.ok(queue.get(pollId), `${pollId} stays`);
  });
});
