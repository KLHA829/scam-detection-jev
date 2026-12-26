'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createReviewQueue, DEFAULT_MAX_OPEN } = require('./store/review-queue');
const { deliverGuidedReview, REVIEW_QUEUE_FULL_TEXT } = require('./operator/deliver-review');
const { createInboundDecisions } = require('./store/inbound-decisions');
const { prefixBotMessage } = require('./core/bot-message');
const { withDb } = require('./store/db');

function tempDir(t, prefix = 'review-tx-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function reviewResult(messageId, extra = {}) {
  return {
    deferred: true,
    messageId,
    chatId: '85290000000@c.us',
    formattedNumber: '85290000000',
    savedContact: false,
    pushName: '陌生',
    decision: { action: 'archive', archiveReason: 'llm_review_scam' },
    ...extra,
  };
}

function diskItems(filePath) {
  return withDb(filePath, (db) => {
    const rows = db.prepare('SELECT poll_id, data_json FROM review_items ORDER BY rowid ASC').all();
    return Object.fromEntries(rows.map((row) => [String(row.poll_id), JSON.parse(String(row.data_json))]));
  });
}

function withOpenFailure(filePath, shouldFail, fn, code = 'EIO') {
  const original = fs.openSync;
  let count = 0;
  fs.openSync = function patchedOpen(target, ...rest) {
    if (typeof target === 'string' && path.resolve(target) === path.resolve(filePath)) {
      count += 1;
      if (shouldFail(count)) {
        throw Object.assign(new Error(`${code}: injected write open failure`), { code });
      }
    }
    return original.call(this, target, ...rest);
  };
  const restore = () => { fs.openSync = original; };
  try {
    const out = fn(() => count);
    if (out && typeof out.then === 'function') return out.finally(restore);
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

describe('transactional review-card delivery', () => {
  it('persists the pending reservation before sendPoll and replaces it with the poll id', async (t) => {
    const filePath = path.join(tempDir(t), 'queue.json');
    const queue = createReviewQueue({ filePath });
    let reservedOnDisk = null;
    const texts = [];
    const delivered = await deliverGuidedReview({
      queue,
      result: reviewResult('m-pre'),
      sendText: async (text) => { texts.push(text); return { id: 'card-text' }; },
      sendPoll: async () => {
        const rows = Object.values(diskItems(filePath));
        reservedOnDisk = rows.find((row) => row.pendingReview);
        assert.ok(reservedOnDisk, 'reservation is durable before the poll is sent');
        assert.equal(reservedOnDisk.messageId, 'm-pre');
        assert.equal(reservedOnDisk.pollId, reservedOnDisk.reservationKey);
        return { id: 'poll-pre' };
      },
    });
    assert.equal(delivered.pollId, 'poll-pre');
    assert.equal(delivered.skipped, null);
    assert.equal(texts.length, 1);
    const finalItems = diskItems(filePath);
    assert.equal(Object.values(finalItems).some((row) => row.pendingReview), false);
    assert.equal(finalItems['poll-pre'].messageId, 'm-pre');
    assert.equal(finalItems[reservedOnDisk.pollId], undefined);
    assert.equal(queue.get('poll-pre').resolved, false);
  });

  it('sends neither card nor poll when the queue reservation cannot be persisted', async (t) => {
    const filePath = path.join(tempDir(t), 'queue.json');
    const queue = createReviewQueue({ filePath });
    let texts = 0;
    let polls = 0;
    const options = {
      queue,
      result: reviewResult('m-fail'),
      sendText: async () => { texts += 1; return { id: 'card' }; },
      sendPoll: async () => { polls += 1; return { id: 'poll-fail' }; },
    };
    await withOpenFailure(filePath, () => true, async () => {
      await assert.rejects(deliverGuidedReview(options), /state database is temporarily unavailable|transient|EIO|EISDIR/);
    }, 'EISDIR');
    assert.equal(texts, 0, 'no warning/card is sent when its queue row cannot be reserved');
    assert.equal(polls, 0, 'reservation failure must never send an orphan poll');
    assert.equal(queue.findOpenByMessageId('m-fail'), null);

    const retry = await deliverGuidedReview(options);
    assert.equal(retry.pollId, 'poll-fail');
    assert.equal(texts, 1);
    assert.equal(polls, 1);
    assert.equal(createReviewQueue({ filePath }).findOpenByMessageId('m-fail')?.pollId, 'poll-fail');
  });

  it('replaces a stale reservation left before sendPoll when the event replays', async (t) => {
    const filePath = path.join(tempDir(t), 'queue.json');
    const queue = createReviewQueue({ filePath });
    const staleKey = queue.reserveReview({ messageId: 'm-stale', chatId: '85290000000@c.us' });
    const restarted = createReviewQueue({ filePath });
    assert.equal(restarted.get(staleKey)?.pendingReview, true);
    assert.equal(restarted.findOpenByMessageId('m-stale'), null);
    const delivered = await deliverGuidedReview({
      queue: restarted,
      result: reviewResult('m-stale'),
      sendText: async () => ({ id: 'card-stale' }),
      sendPoll: async () => ({ id: 'poll-stale' }),
    });
    assert.equal(delivered.pollId, 'poll-stale');
    const onDisk = diskItems(filePath);
    assert.equal(onDisk[staleKey], undefined);
    assert.equal(onDisk['poll-stale'].messageId, 'm-stale');
    assert.equal(Object.values(onDisk).some((row) => row.pendingReview), false);
  });

  it('cancels the reservation cleanly when both the poll and text fallback fail', async (t) => {
    const filePath = path.join(tempDir(t), 'queue.json');
    const queue = createReviewQueue({ filePath });
    let texts = 0;
    const delivered = await deliverGuidedReview({
      queue,
      result: reviewResult('m-nopoll'),
      sendText: async () => {
        texts += 1;
        if (texts === 1) return { id: 'card' };
        throw new Error('fallback unavailable');
      },
      sendPoll: async () => { throw new Error('poll unavailable'); },
    });
    assert.equal(delivered.skipped, 'no_poll');
    assert.equal(delivered.pollId, null);
    assert.match(delivered.deliveryError, /poll unavailable/);
    assert.equal(queue.findOpenByMessageId('m-nopoll'), null);
    assert.equal(queue.openReviewCount(), 0);
    assert.equal(Object.values(diskItems(filePath)).some((row) => row.pendingReview), false);
  });

  it('keeps a poll answerable and flushes when final attach fails after sendPoll', async (t) => {
    const filePath = path.join(tempDir(t), 'queue.json');
    const queue = createReviewQueue({ filePath });
    let delivered;
    await withOpenFailure(filePath, (n) => n >= 2, async () => {
      delivered = await deliverGuidedReview({
        queue,
        result: reviewResult('m-finalize'),
        sendText: async () => ({ id: 'card-finalize' }),
        sendPoll: async () => ({ id: 'poll-finalize' }),
      });
    });
    assert.equal(delivered.pollId, 'poll-finalize');
    assert.match(delivered.deliveryError, /temporarily unavailable|EIO|transient/);
    assert.equal(queue.get('poll-finalize')?.messageId, 'm-finalize');
    assert.equal(queue.get('poll-finalize')?.pendingReview, undefined);
    assert.deepEqual(queue.findOpenReview().map((item) => item.pollId), ['poll-finalize']);
    const onDisk = diskItems(filePath);
    assert.equal(onDisk['poll-finalize'].messageId, 'm-finalize');
    assert.equal(Object.values(onDisk).some((row) => row.pendingReview), false);
  });

  it('reconciles a reservation from the inbound offer journal after a crash between sendPoll and attach', (t) => {
    const dir = tempDir(t);
    const filePath = path.join(dir, 'queue.json');
    const decisionPath = path.join(dir, 'decisions.json');
    const accountId = 'me@c.us';
    const chatId = '85290001111@c.us';
    const messageId = 'm-crash';
    const firstQueue = createReviewQueue({ filePath });
    firstQueue.setAccount(accountId);
    const reservationKey = firstQueue.reserveReview({
      messageId, chatId, savedContact: false, proposedAction: 'archive',
    });
    assert.ok(firstQueue.get(reservationKey)?.pendingReview);

    const firstDecisions = createInboundDecisions({ filePath: decisionPath });
    const ticket = firstDecisions.start({ accountId, chatId, messageId, reviewQueue: firstQueue });
    ticket.noteReview('poll-crash');

    // The process dies here: the queue only has the pending reservation, while the
    // inbound journal remembers the poll id that was already sent.
    const restartedQueue = createReviewQueue({ filePath });
    restartedQueue.setAccount(accountId);
    const restartedDecisions = createInboundDecisions({ filePath: decisionPath });
    const replayed = restartedDecisions.start({
      accountId, chatId, messageId, reviewQueue: restartedQueue,
    });
    assert.equal(replayed.replay, true, 'the offered revision is completed by the reconciled card');
    assert.equal(restartedQueue.get('poll-crash')?.messageId, messageId);
    assert.equal(restartedQueue.get('poll-crash')?.pendingReview, undefined);
    assert.equal(restartedQueue.get(reservationKey), null);
    assert.equal(restartedQueue.findOpenByMessageId(messageId)?.pollId, 'poll-crash');
    assert.ok(restartedQueue.consume('poll-crash'));
    const onDisk = diskItems(filePath);
    assert.equal(onDisk['poll-crash'].resolved, true);
    assert.equal(Object.values(onDisk).some((row) => row.pendingReview), false);
  });
});

describe('bounded unresolved review-card queue', () => {
  it('refuses to grow past REVIEW_QUEUE_MAX_OPEN and sends a clear Cantonese warning instead of a poll', async (t) => {
    const filePath = path.join(tempDir(t), 'queue.json');
    const queue = createReviewQueue({ filePath, env: { REVIEW_QUEUE_MAX_OPEN: '2' } });
    assert.equal(queue.maxOpenReviews(), 2);
    const texts = [];
    let polls = 0;
    const deliver = (messageId) => deliverGuidedReview({
      queue,
      result: reviewResult(messageId),
      sendText: async (text) => { texts.push(text); return { id: `text-${texts.length}` }; },
      sendPoll: async () => {
        polls += 1;
        return { id: `poll-${polls}` };
      },
    });

    assert.equal((await deliver('m-1')).pollId, 'poll-1');
    assert.equal((await deliver('m-2')).pollId, 'poll-2');
    assert.equal(queue.openReviewCount(), 2);
    const before = queue.findOpenReview().map((item) => item.pollId);
    assert.deepEqual(before, ['poll-1', 'poll-2']);

    const overflow = await deliver('m-3');
    assert.equal(overflow.skipped, 'queue_full');
    assert.equal(overflow.warningOnly, true);
    assert.equal(overflow.pollId, undefined);
    assert.equal(polls, 2, 'no poll is sent for an overflowing suspicious message');
    assert.equal(texts.length, 3);
    assert.equal(texts[2], prefixBotMessage(REVIEW_QUEUE_FULL_TEXT));
    assert.match(texts[2], /^🤖 /);
    assert.match(texts[2], /先停一停/);
    assert.match(texts[2], /太多/);
    assert.match(texts[2], /上限/);
    assert.match(texts[2], /舊/);
    assert.match(texts[2], /清走/);
    assert.equal(queue.openReviewCount(), 2);
    assert.deepEqual(queue.findOpenReview().map((item) => item.pollId), before, 'existing cards are never evicted');
    assert.equal(queue.findOpenByMessageId('m-3'), null);
    assert.throws(
      () => queue.add({ pollId: 'extra', messageId: 'm-extra', chatId: '85290000000@c.us', resolved: false }),
      /cap|full/i,
    );
    const onDisk = createReviewQueue({ filePath, env: { REVIEW_QUEUE_MAX_OPEN: '2' } });
    assert.equal(onDisk.openReviewCount(), 2);
    assert.deepEqual(onDisk.findOpenReview().map((item) => item.pollId), before);
  });

  it('lets a replayed message replace its own stale reservation at the cap', async (t) => {
    const filePath = path.join(tempDir(t), 'queue.json');
    const queue = createReviewQueue({ filePath, env: { REVIEW_QUEUE_MAX_OPEN: '2' } });
    const staleKey = queue.reserveReview({ messageId: 'm-replay', chatId: '85290000000@c.us' });
    const texts = [];
    let polls = 0;
    const deliver = (messageId) => deliverGuidedReview({
      queue,
      result: reviewResult(messageId),
      sendText: async (text) => { texts.push(text); return { id: `text-${texts.length}` }; },
      sendPoll: async () => {
        polls += 1;
        return { id: `poll-${polls}` };
      },
    });

    assert.equal((await deliver('m-other')).pollId, 'poll-1');
    assert.equal(queue.openReviewCount(), 2, 'one open card plus the stale pending reservation');
    assert.equal(queue.reviewQueueFull(), true);

    const replay = await deliver('m-replay');
    assert.equal(replay.skipped, null);
    assert.equal(replay.pollId, 'poll-2');
    assert.equal(texts.length, 2, 'no queue-full warning is sent for a replay replacing its own reservation');
    assert.equal(polls, 2);
    const onDisk = diskItems(filePath);
    assert.equal(onDisk[staleKey], undefined);
    assert.equal(onDisk['poll-2'].messageId, 'm-replay');
    assert.equal(onDisk['poll-1'].messageId, 'm-other');
    assert.equal(Object.values(onDisk).some((row) => row.pendingReview), false);
    assert.equal(queue.openReviewCount(), 2);
  });

  it('validates REVIEW_QUEUE_MAX_OPEN as a positive integer and falls back to the default', (t) => {
    const dir = tempDir(t);
    let n = 0;
    const make = (env) => createReviewQueue({ filePath: path.join(dir, `q-${++n}.json`), env });
    for (const value of ['0', '-1', '2.5', 'abc', '   ', undefined]) {
      assert.equal(make({ REVIEW_QUEUE_MAX_OPEN: value }).maxOpenReviews(), DEFAULT_MAX_OPEN, `invalid ${value}`);
    }
    assert.equal(make({ REVIEW_QUEUE_MAX_OPEN: '7' }).maxOpenReviews(), 7);
  });
});

describe('bulk clearing open review cards', () => {
  it('clears primary cards and reminder polls, frees the cap, and skips writes with nothing to clear', (t) => {
    const filePath = path.join(tempDir(t), 'queue.json');
    const env = { REVIEW_QUEUE_MAX_OPEN: '2' };
    const queue = createReviewQueue({ filePath, env });
    queue.setAccount('me@c.us');
    const createdAt = '2026-01-01T00:00:00.000Z';
    queue.add({ pollId: 'card-1', chatId: '1@c.us', accountId: 'me@c.us', safeFirstReview: true, createdAt, resolved: false });
    queue.add({ pollId: 'card-2', chatId: '2@c.us', accountId: 'me@c.us', safeFirstReview: true, createdAt, resolved: false });
    queue.add({
      pollId: 'rem-1', reminderOf: 'card-1', chatId: '1@c.us', accountId: 'me@c.us',
      createdAt, resolved: false, repoll: true, reopened: true,
    });
    assert.equal(queue.openReviewCount(), 2);
    assert.equal(queue.reviewQueueFull(), true);

    assert.equal(queue.clearOpenReviews(), 2);
    assert.equal(queue.openReviewCount(), 0);
    assert.equal(queue.reviewQueueFull(), false);
    for (const pollId of ['card-1', 'card-2', 'rem-1']) {
      const row = queue.get(pollId);
      assert.equal(row.resolved, true);
      assert.equal(row.voidReason, 'bulk_cleared');
      assert.equal(typeof row.resolvedAt, 'string');
      assert.equal(row.repoll, undefined);
      assert.equal(row.reopened, undefined);
    }

    queue.add({ pollId: 'card-3', chatId: '3@c.us', accountId: 'me@c.us', safeFirstReview: true, createdAt, resolved: false });
    assert.equal(queue.openReviewCount(), 1);
    const reloaded = createReviewQueue({ filePath, env });
    reloaded.setAccount('me@c.us');
    assert.equal(reloaded.get('card-1').resolved, true);
    assert.equal(reloaded.get('rem-1').resolved, true);
    assert.equal(reloaded.get('card-3').resolved, false);
    assert.deepEqual(reloaded.findOpenReview().map((item) => item.pollId), ['card-3']);

    assert.equal(reloaded.clearOpenReviews(), 1);
    const before = fs.readFileSync(filePath, 'utf8');
    const originalRename = fs.renameSync;
    fs.renameSync = function failIfWritten(src, dst) {
      if (dst === filePath) throw new Error('must not write when nothing matches');
      return originalRename.call(this, src, dst);
    };
    try {
      assert.equal(reloaded.clearOpenReviews(), 0);
    } finally {
      fs.renameSync = originalRename;
    }
    assert.equal(fs.readFileSync(filePath, 'utf8'), before);
  });

  it('leaves unblock, unblock_pick, pendingReview, claimed, held, resolved, and foreign rows untouched', (t) => {
    const filePath = path.join(tempDir(t), 'queue.json');
    const queue = createReviewQueue({ filePath });
    queue.setAccount('me@c.us');
    const base = { chatId: '1@c.us', accountId: 'me@c.us', createdAt: '2026-01-01T00:00:00.000Z', resolved: false };
    queue.add({ ...base, pollId: 'card-1', safeFirstReview: true });
    queue.add({ ...base, pollId: 'card-kind-review', kind: 'review', safeFirstReview: true });
    queue.add({ ...base, pollId: 'rem-1', reminderOf: 'card-1' });
    queue.add({ ...base, pollId: 'ub-1', kind: 'unblock' });
    queue.add({ ...base, pollId: 'pick-1', kind: 'unblock_pick' });
    queue.add({ ...base, pollId: 'resv-1', pendingReview: true });
    queue.add({ ...base, pollId: 'claim-1', claimed: true });
    queue.add({ ...base, pollId: 'held-1', heldFor: 'me@c.us' });
    queue.add({ ...base, pollId: 'done-1', resolved: true, resolvedAt: '2026-01-02T00:00:00.000Z', voidReason: 'edited' });
    queue.add({ ...base, pollId: 'foreign-1', accountId: 'other@c.us', safeFirstReview: true });

    const untouchedIds = ['ub-1', 'pick-1', 'resv-1', 'claim-1', 'held-1', 'done-1', 'foreign-1'];
    const before = Object.fromEntries(untouchedIds.map((id) => [id, { ...queue.get(id) }]));

    assert.equal(queue.clearOpenReviews(), 2);
    for (const id of ['card-1', 'card-kind-review', 'rem-1']) {
      assert.equal(queue.get(id).resolved, true);
      assert.equal(queue.get(id).voidReason, 'bulk_cleared');
    }
    for (const id of untouchedIds) {
      assert.deepEqual(queue.get(id), before[id], `${id} must stay untouched`);
    }
  });

  it('fails closed when the storage write fails without mutating open cards in memory', (t) => {
    const filePath = path.join(tempDir(t), 'queue.json');
    const queue = createReviewQueue({ filePath });
    queue.setAccount('me@c.us');
    queue.add({
      pollId: 'card-1', chatId: '1@c.us', accountId: 'me@c.us',
      createdAt: '2026-01-01T00:00:00.000Z', safeFirstReview: true, resolved: false,
    });
    const before = { ...queue.get('card-1') };
    const diskBefore = JSON.stringify(diskItems(filePath));
    withOpenFailure(filePath, () => true, () => {
      assert.throws(() => queue.clearOpenReviews(), /temporarily unavailable|EIO|transient/);
    });
    assert.deepEqual(queue.get('card-1'), before);
    assert.equal(queue.get('card-1').resolved, false);
    assert.deepEqual(queue.findOpenReview().map((item) => item.pollId), ['card-1']);
    assert.equal(JSON.stringify(diskItems(filePath)), diskBefore);
    assert.equal(queue.clearOpenReviews(), 1);
    assert.equal(queue.get('card-1').resolved, true);
    assert.equal(queue.get('card-1').voidReason, 'bulk_cleared');
  });

  it('does not count another account\'s open cards toward the cap', () => {
    const filePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'review-cap-account-')), 'queue.json');
    const env = { REVIEW_QUEUE_MAX_OPEN: '2' };
    const card = (id) => ({ pollId: id, messageId: id, chatId: `${id}@c.us`, createdAt: new Date().toISOString() });
    const old = createReviewQueue({ filePath, env });
    old.setAccount('old@c.us');
    old.add(card('old-1'));
    old.add(card('old-2'));
    assert.equal(old.reviewQueueFull(), true);

    const next = createReviewQueue({ filePath, env });
    next.setAccount('new@c.us');
    assert.equal(next.openReviewCount(), 0);
    assert.equal(next.reviewQueueFull(), false);
    next.reserveReview(card('new-1'));
    next.add(card('new-2'));
    assert.equal(next.reviewQueueFull(), true, 'its own cards still count');
    assert.throws(() => next.reserveReview(card('new-3')), { code: 'REVIEW_QUEUE_FULL' });

    next.setAccount('old@c.us');
    assert.equal(next.openReviewCount(), 2, 'the first account keeps its cards');
  });
});
