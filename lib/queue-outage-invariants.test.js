'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createReviewQueue } = require('./store/review-queue');

/** Arguments that exercise each queue method without touching the card under test. */
const ARGS = {
  get: ['other'],
  findOpenByMessageId: ['other-msg'],
  add: [{ pollId: 'other', messageId: 'other-msg', chatId: 'o@c.us', resolved: false }],
  consume: ['missing'],
  hasEditVoid: ['other-msg'],
  settle: ['missing'],
  retire: ['missing', 'asked_again'],
  isPendingVoid: ['missing'],
  voidReason: ['missing'],
  isVoided: ['missing'],
  voidByMessageId: ['other-msg', 'edited'],
  release: ['missing'],
  holdOpenReviews: ['me@c.us'],
  releaseHeldReviews: ['me@c.us'],
  findOpenReview: [],
  noteReviewRepoll: ['missing'],
  noteReviewReminder: ['missing'],
  findOpenUnblock: [],
};

/** Methods that never read or write the file, so they cannot be the call that recovers it. */
const NO_STORAGE = new Set(['accountId', 'setAccount', 'isPendingVoid', 'isVoided']);

function busyRead(filePath, fn) {
  const original = fs.readFileSync;
  fs.readFileSync = function read(target, ...rest) {
    if (target === filePath) throw Object.assign(new Error('EBUSY: injected'), { code: 'EBUSY' });
    return original.call(this, target, ...rest);
  };
  try {
    return fn();
  } finally {
    fs.readFileSync = original;
  }
}

function outageWithEdits(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-outage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'queue.json');
  const seed = createReviewQueue({ filePath });
  seed.add({ pollId: 'card-1', messageId: 'msg-1', chatId: 'a@c.us', resolved: false });
  seed.add({ pollId: 'card-2', messageId: 'msg-2', chatId: 'b@c.us', resolved: false });
  const queue = busyRead(filePath, () => {
    const degraded = createReviewQueue({ filePath });
    degraded.voidByMessageId('msg-1', 'edited');
    degraded.voidByMessageId('msg-2', 'edited');
    return degraded;
  });
  return { filePath, queue };
}

function assertVoidsSaved(filePath, label) {
  const restarted = createReviewQueue({ filePath });
  for (const pollId of ['card-1', 'card-2']) {
    const item = restarted.get(pollId);
    assert.equal(item?.resolved, true, `${label}: ${pollId} stays closed after a restart`);
    assert.equal(item?.voidReason, 'edited', `${label}: ${pollId} keeps its void reason`);
  }
}

describe('edits recorded during a review-queue read outage', () => {
  const methods = Object.entries(createReviewQueue({ filePath: path.join(os.tmpdir(), `probe-${process.pid}.json`) }))
    .filter(([, value]) => typeof value === 'function')
    .map(([name]) => name);

  for (const name of methods) {
    it(`are saved when ${name} is the first call after storage recovers`, (t) => {
      const { filePath, queue } = outageWithEdits(t);
      try {
        queue[name](...(ARGS[name] || []));
      } catch {
        // The call's own result does not matter; only what reaches the disk.
      }
      if (NO_STORAGE.has(name)) {
        queue.findOpenReview();
        assertVoidsSaved(filePath, `${name} then findOpenReview`);
        return;
      }
      assertVoidsSaved(filePath, name);
    });
  }

  it('leave recover() as the only way out of a degraded read', () => {
    const source = fs.readFileSync(path.join(__dirname, 'store', 'review-queue.js'), 'utf8');
    const direct = source.match(/store\.recover\(\)/g) || [];
    assert.equal(direct.length, 1, 'only recover() itself may call store.recover()');
  });
});
