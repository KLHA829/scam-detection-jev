'use strict';

const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { deliverGuidedReview, invalidatePendingGuidedReview } = require('./operator/deliver-review');
const { createReviewQueue } = require('./store/review-queue');

function queueForTest(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guided-edit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return createReviewQueue({ filePath: path.join(dir, 'queue.json') });
}

it('invalidatePendingGuidedReview returns 0 when message is absent', async (t) => {
  const queue = queueForTest(t);
  assert.equal(invalidatePendingGuidedReview(queue, 'missing'), 0);
});

it('a poll already in flight when edited is registered void rather than actionable', async (t) => {
  const queue = queueForTest(t);
  const delivery = await deliverGuidedReview({
    queue, result: { deferred: true, chatId: '1@c.us', messageId: 'm', reviewMessages: [] },
    sendPoll: async () => {
      assert.equal(invalidatePendingGuidedReview(queue, 'm'), 1);
      return { id: { _serialized: 'poll' } };
    },
  });
  assert.equal(delivery.pollId, 'poll');
  assert.equal(queue.get('poll').voidReason, 'edited');
  assert.equal(queue.findOpenByMessageId('m'), null);
});

it('a poll already in flight when revoked records voidReason revoked rather than edited', async (t) => {
  const queue = queueForTest(t);
  const delivery = await deliverGuidedReview({
    queue, result: { deferred: true, chatId: '1@c.us', messageId: 'm', reviewMessages: [] },
    sendPoll: async () => {
      assert.equal(invalidatePendingGuidedReview(queue, 'm', 'revoked'), 1);
      return { id: { _serialized: 'poll' } };
    },
  });
  assert.equal(delivery.pollId, 'poll');
  assert.equal(queue.get('poll').voidReason, 'revoked');
  assert.equal(queue.findOpenByMessageId('m'), null);
});

it('keeps a pre-delivery revocation distinct from an edit when cancellation predicates overlap', async (t) => {
  const queue = queueForTest(t);
  let writes = 0;
  const delivery = await deliverGuidedReview({
    queue,
    result: { deferred: true, chatId: '1@c.us', messageId: 'm', reviewMessages: [] },
    isEdited: () => true,
    isRevoked: () => true,
    sendText: async () => { writes += 1; },
    sendPoll: async () => { writes += 1; },
  });
  assert.equal(delivery.skipped, 'revoked');
  assert.equal(writes, 0);
});

it('does not archive an operator choice voided while waiting its turn', async () => {
  const { applyReviewChoice } = require('./operator/apply-review-choice');
  let voided = false;
  let archives = 0;
  const out = await applyReviewChoice({ chatId: 'c@c.us' }, 'archive', {
    getChat: async (id) => ({ id }),
    pause: async () => { voided = true; },
    isCurrent: () => !voided,
    archiveChat: async () => { archives += 1; },
  });
  assert.equal(out.voided, true);
  assert.equal(archives, 0);
});
