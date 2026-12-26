'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createReviewQueue } = require('./store/review-queue');
const { confirmReviewChoice, resendReviewPolls } = require('./operator/handlers');
const { deliverGuidedReview } = require('./operator/deliver-review');
const { SAFETY_ADVICE } = require('./core/review-prompt');
const { prefixBotMessage } = require('./core/bot-message');

function targetMatches(target, filePath) {
  return typeof target === 'string' && path.resolve(target) === path.resolve(filePath);
}

function withOpenFailure(filePath, code, fn) {
  const original = fs.openSync;
  fs.openSync = function patchedOpen(target, ...rest) {
    if (targetMatches(target, filePath)) {
      const err = new Error(`${code}: injected open failure`);
      err.code = code;
      throw err;
    }
    return original.call(this, target, ...rest);
  };
  const restore = () => { fs.openSync = original; };
  try {
    const out = fn();
    if (out && typeof out.then === 'function') return out.finally(restore);
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

function withRenameFailure(filePath, code, fn) {
  return withOpenFailure(filePath, code, fn);
}

function withBusyRename(filePath, fn) {
  return withOpenFailure(filePath, 'EBUSY', fn);
}

function makeTempQueue(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-write-fail-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'review-queue.json');
  const queue = createReviewQueue({ filePath });
  queue.setAccount('me@c.us');
  return { dir, filePath, queue };
}

const READ_ONLY_METHODS = new Set([
  'accountId',
  'setAccount',
  'get',
  'findOpenByMessageId',
  'hasEditVoid',
  'isPendingVoid',
  'voidReason',
  'isVoided',
  'findOpenReview',
  'findOpenUnblock',
  'pendingActions',
  'hasUndo',
  'openReviewCount',
  'maxOpenReviews',
  'reviewQueueFull',
]);

describe('voided in-flight review card on transient write failure', () => {
  it('never revives or re-polls a voided in-flight review card (or reminder sibling) after restart, and keeps per-account edit-void state', async (t) => {
    const { filePath, queue } = makeTempQueue(t);
    const createdAt = new Date().toISOString();
    queue.add({
      pollId: 'poll-1',
      messageId: 'msg-1',
      chatId: '85291234567@c.us',
      listName: 'Test',
      digits: '+852 9123 4567',
      proposedAction: 'archive',
      createdAt,
      resolved: false,
    });
    queue.add({
      pollId: 'rem-1',
      reminderOf: 'poll-1',
      messageId: 'msg-1',
      chatId: '85291234567@c.us',
      listName: 'Test',
      digits: '+852 9123 4567',
      proposedAction: 'archive',
      createdAt,
      resolved: false,
    });

    let failRename = false;
    const originalOpen = fs.openSync;
    fs.openSync = function patchedOpen(target, ...rest) {
      if (failRename && targetMatches(target, filePath)) {
        const err = new Error('EBUSY: injected write failure');
        err.code = 'EBUSY';
        throw err;
      }
      return originalOpen.call(this, target, ...rest);
    };

    const sentTexts = [];
    const sentPolls = [];
    const archived = [];
    const transport = {
      getSelfWid: () => 'me@c.us',
      sendText: async (_wid, text) => { sentTexts.push(text); },
      sendPoll: async (_wid, poll) => {
        sentPolls.push(poll);
        return `repoll-${sentPolls.length}`;
      },
      getChat: async (id) => ({ id }),
      getChatContact: async () => ({ isMyContact: false, number: '85291234567' }),
      archiveChat: async (chat) => { archived.push(chat.id); },
    };
    const pacer = {
      exclusive: (fn) => fn(),
      pause: async () => {
        queue.voidByMessageId('msg-1', 'edited');
        failRename = true;
      },
    };

    try {
      await confirmReviewChoice(transport, queue, pacer, 'archive', 'poll-1');

      // While disk is still unwritable, void state must hold in memory and stay per-account.
      assert.deepEqual(archived, [], 'voided choice must not archive');
      assert.equal(queue.isVoided('poll-1'), true);
      assert.equal(queue.hasEditVoid('msg-1'), true);
      assert.equal(queue.get('poll-1')?.resolved, true);
      assert.equal(queue.get('poll-1')?.claimed, undefined);
      assert.equal(queue.get('poll-1')?.voidReason, 'edited');
      assert.equal(queue.get('rem-1')?.resolved, true);
      assert.equal(queue.get('rem-1')?.claimed, undefined);
      assert.equal(queue.get('rem-1')?.voidReason, 'edited');

      // Keep #316/#321 account scoping: only edit-voided cards on the current account bypass cooldown.
      queue.setAccount('other@c.us');
      assert.equal(queue.hasEditVoid('msg-1'), false);
      queue.setAccount(null);
      assert.equal(queue.hasEditVoid('msg-1'), false);
      queue.setAccount('me@c.us');
      assert.equal(queue.hasEditVoid('msg-1'), true);
    } finally {
      failRename = false;
      fs.openSync = originalOpen;
    }

    // Once storage recovers, any queue call flushes the unsaved void to disk.
    assert.deepEqual(queue.findOpenReview(), []);

    // Restart: neither the main poll nor its reminder sibling revives or re-polls.
    const restarted = createReviewQueue({ filePath });
    restarted.setAccount('me@c.us');
    for (const pollId of ['poll-1', 'rem-1']) {
      const row = restarted.get(pollId);
      assert.equal(row?.resolved, true, `${pollId} stays closed after restart`);
      assert.equal(row?.claimed, undefined, `${pollId} clears claimed after restart`);
      assert.equal(row?.reopened, undefined, `${pollId} must not be reopened after restart`);
      assert.equal(row?.repoll, undefined, `${pollId} must not request repoll after restart`);
      assert.equal(row?.voidReason, 'edited', `${pollId} keeps voidReason after restart`);
    }
    assert.deepEqual(restarted.findOpenReview(), []);
    assert.equal(restarted.hasEditVoid('msg-1'), true);
    assert.equal(await resendReviewPolls(transport, restarted, { exclusive: (fn) => fn(), pause: async () => {} }), 0);
    assert.equal(sentPolls.length, 0);
  });

  it('preserves cards recovered during store.write() when saveDurable hits a write failure', (t) => {
    const { filePath, queue: seed } = makeTempQueue(t);
    seed.add({ pollId: 'card-a', messageId: 'msg-a', chatId: 'a@c.us', resolved: false });

    const originalOpen = fs.openSync;
    let opens = 0;
    fs.openSync = function patchedOpen(target, ...rest) {
      if (targetMatches(target, filePath)) {
        opens += 1;
        // 1: startup load fails; 2: add() recover fails; 3: store.write recover succeeds; 4: write fails.
        if (opens <= 2 || opens === 4) {
          const err = new Error('EBUSY: injected open failure');
          err.code = 'EBUSY';
          throw err;
        }
      }
      return originalOpen.call(this, target, ...rest);
    };

    let degraded;
    try {
      degraded = createReviewQueue({ filePath });
      degraded.setAccount('me@c.us');
      assert.throws(() =>
        degraded.add({ kind: 'unblock', pollId: 'ub-b', chatId: 'b@c.us', resolved: false }),
      );
    } finally {
      fs.openSync = originalOpen;
    }

    // Lookup triggers recovery flush; both recovered card-a and unblock ub-b must survive.
    assert.equal(degraded.get('card-a')?.resolved, false);
    assert.equal(degraded.get('ub-b')?.resolved, false);
    const restarted = createReviewQueue({ filePath });
    restarted.setAccount('me@c.us');
    assert.equal(restarted.get('card-a')?.resolved, false);
    assert.equal(restarted.get('ub-b')?.resolved, false);
  });
});

describe('class-wide invariant: every review-queue state transition survives a transient write failure', () => {
  const TRANSITIONS = [
    {
      method: 'add',
      label: 'add (review card — atomic, caller retries without losing existing cards)',
      run(t) {
        const { filePath, queue } = makeTempQueue(t);
        queue.add({ pollId: 'existing', messageId: 'm0', chatId: 'c0@c.us', resolved: false });
        assert.throws(() =>
          withBusyRename(filePath, () =>
            queue.add({ pollId: 'new-review', messageId: 'm1', chatId: 'c1@c.us', resolved: false }),
          ),
        );
        assert.equal(queue.get('new-review'), null);
        assert.ok(queue.get('existing'));
        const restarted = createReviewQueue({ filePath });
        restarted.setAccount('me@c.us');
        assert.ok(restarted.get('existing'));
        assert.equal(restarted.get('new-review'), null);
      },
    },
    {
      method: 'reserveReview',
      label: 'reserveReview (atomic before send — throws without a partial reservation)',
      run(t) {
        const { filePath, queue } = makeTempQueue(t);
        const existing = queue.reserveReview({ messageId: 'm0', chatId: 'c0@c.us' });
        assert.throws(() =>
          withBusyRename(filePath, () =>
            queue.reserveReview({ messageId: 'm1', chatId: 'c1@c.us' }),
          ),
        );
        assert.ok(queue.get(existing)?.pendingReview);
        const restarted = createReviewQueue({ filePath });
        restarted.setAccount('me@c.us');
        assert.ok(restarted.get(existing)?.pendingReview);
        assert.equal(restarted.findOpenByMessageId('m1'), null);
      },
    },
    {
      method: 'finalizeReviewReservation',
      label: 'finalizeReviewReservation (post-send — keeps poll answerable and flushes after recovery)',
      run(t) {
        const { filePath, queue } = makeTempQueue(t);
        const key = queue.reserveReview({ messageId: 'm-fin', chatId: 'c1@c.us' });
        assert.throws(() =>
          withBusyRename(filePath, () => queue.finalizeReviewReservation(key, 'poll-fin')),
        );
        assert.equal(queue.get('poll-fin')?.messageId, 'm-fin');
        const restarted = createReviewQueue({ filePath });
        restarted.setAccount('me@c.us');
        assert.equal(restarted.get('poll-fin')?.messageId, 'm-fin');
        assert.equal(restarted.get(key), null, 'reservation is replaced by the final poll row');
      },
    },
    {
      method: 'cancelReviewReservation',
      label: 'cancelReviewReservation (post-send failure — removal flushes after recovery)',
      run(t) {
        const { filePath, queue } = makeTempQueue(t);
        const key = queue.reserveReview({ messageId: 'm-cancel', chatId: 'c2@c.us' });
        assert.throws(() =>
          withBusyRename(filePath, () => queue.cancelReviewReservation(key)),
        );
        assert.equal(queue.get(key), null);
        const restarted = createReviewQueue({ filePath });
        restarted.setAccount('me@c.us');
        assert.equal(restarted.get(key), null);
      },
    },
    {
      method: 'reconcileReviewReservation',
      label: 'reconcileReviewReservation (post-crash — attaches poll id and flushes after recovery)',
      run(t) {
        const { filePath, queue } = makeTempQueue(t);
        const key = queue.reserveReview({ messageId: 'm-rec', chatId: 'c3@c.us' });
        assert.throws(() =>
          withBusyRename(filePath, () =>
            queue.reconcileReviewReservation('poll-rec', {
              accountId: 'me@c.us', chatId: 'c3@c.us', messageId: 'm-rec',
            }),
          ),
        );
        assert.equal(queue.get('poll-rec')?.messageId, 'm-rec');
        const restarted = createReviewQueue({ filePath });
        restarted.setAccount('me@c.us');
        assert.equal(restarted.get('poll-rec')?.messageId, 'm-rec');
        assert.equal(restarted.get(key), null);
      },
    },
    {
      method: 'add',
      label: 'add (unblock poll — already sent, retained and flushed after recovery)',
      run(t) {
        const { filePath, queue } = makeTempQueue(t);
        assert.throws(() =>
          withBusyRename(filePath, () =>
            queue.add({ kind: 'unblock', pollId: 'ub-1', chatId: 'c1@c.us', resolved: false }),
          ),
        );
        // Recovery flushes the unsaved unblock poll to disk.
        assert.equal(queue.findOpenUnblock().length, 1);
        const restarted = createReviewQueue({ filePath });
        restarted.setAccount('me@c.us');
        assert.equal(restarted.get('ub-1')?.resolved, false);
        assert.equal(restarted.findOpenUnblock().length, 1);
      },
    },
    {
      method: 'consume',
      label: 'consume (atomic — stays open and votable on retry)',
      run(t) {
        const { filePath, queue } = makeTempQueue(t);
        queue.add({ pollId: 'p1', messageId: 'm1', chatId: 'c1@c.us', resolved: false });
        assert.throws(() => withBusyRename(filePath, () => queue.consume('p1')));
        assert.equal(queue.get('p1')?.resolved, false);
        const restarted = createReviewQueue({ filePath });
        restarted.setAccount('me@c.us');
        assert.equal(restarted.get('p1')?.resolved, false);
        assert.ok(restarted.consume('p1'));
      },
    },
    {
      method: 'checkpoint',
      label: 'checkpoint (before dispatch must persist, after dispatch stays closed on failure)',
      run(t) {
        const { filePath, queue } = makeTempQueue(t);
        const owner = 'me@c.us';
        queue.add({ pollId: 'question', chatId: 'c1@c.us' });
        queue.add({ pollId: 'reminder', reminderOf: 'question', chatId: 'c1@c.us' });
        const row = queue.consume('reminder', { accountId: owner, id: 'decision', choice: 'block', effects: {} });
        const attempt = { effects: { blockContact: 'attempted' } };
        assert.throws(() => withBusyRename(filePath, () => queue.checkpoint(row, attempt, true)));
        assert.deepEqual(row.guidedAction.effects, {});
        assert.equal(createReviewQueue({ filePath }).get('question').reopened, true);
        queue.checkpoint(row, attempt, true);
        const reply = { effects: { blockContact: 'confirmed' } };
        assert.throws(() => withBusyRename(filePath, () => queue.checkpoint(row, reply)));
        const interrupted = createReviewQueue({ filePath });
        assert.deepEqual(interrupted.pendingActions(owner)[0].guidedAction.effects, attempt.effects);
        assert.deepEqual(interrupted.findOpenReview(), []);
        assert.equal(interrupted.release('question'), null, 'a sibling cannot reopen an attempted action');
        assert.equal(interrupted.release('reminder'), null);
        assert.deepEqual(interrupted.pendingActions('other@c.us'), []);
        assert.deepEqual(queue.pendingActions(owner)[0].guidedAction.effects, reply.effects);
        const recovered = createReviewQueue({ filePath });
        assert.deepEqual(recovered.pendingActions(owner)[0].guidedAction.effects, reply.effects);
        recovered.settle('reminder');
        assert.equal(recovered.get('question').claimed, undefined);
        assert.deepEqual(createReviewQueue({ filePath }).findOpenReview(), []);
      },
    },
    {
      method: 'settle',
      label: 'settle (post-action terminal — never revives completed card or sibling on restart)',
      run(t) {
        const { filePath, queue } = makeTempQueue(t);
        queue.add({ pollId: 'p1', messageId: 'm1', chatId: 'c1@c.us', resolved: false });
        queue.add({ pollId: 'r1', reminderOf: 'p1', messageId: 'm1', chatId: 'c1@c.us', resolved: false });
        assert.ok(queue.consume('p1'));
        assert.throws(() => withBusyRename(filePath, () => queue.settle('p1')));
        assert.equal(queue.get('p1')?.claimed, undefined);
        assert.equal(queue.get('r1')?.claimed, undefined);
        const restarted = createReviewQueue({ filePath });
        restarted.setAccount('me@c.us');
        assert.equal(restarted.get('p1')?.resolved, true);
        assert.equal(restarted.get('p1')?.reopened, undefined);
        assert.equal(restarted.get('r1')?.resolved, true);
        assert.equal(restarted.get('r1')?.reopened, undefined);
        assert.deepEqual(restarted.findOpenReview(), []);
      },
    },
    {
      method: 'retire',
      label: 'retire (post-action terminal — never revives retired poll on restart)',
      run(t) {
        const { filePath, queue } = makeTempQueue(t);
        queue.add({ kind: 'unblock', pollId: 'ub-1', chatId: 'c1@c.us', resolved: false, reopened: true });
        assert.throws(() => withBusyRename(filePath, () => queue.retire('ub-1', 'asked_again')));
        assert.equal(queue.get('ub-1')?.resolved, true);
        assert.equal(queue.get('ub-1')?.voidReason, 'asked_again');
        const restarted = createReviewQueue({ filePath });
        restarted.setAccount('me@c.us');
        assert.equal(restarted.get('ub-1')?.resolved, true);
        assert.equal(restarted.get('ub-1')?.voidReason, 'asked_again');
        assert.deepEqual(restarted.findOpenUnblock(), []);
      },
    },
    {
      method: 'voidByMessageId',
      label: 'voidByMessageId (open card — stays voided, blocks votes, and flushes on recovery)',
      run(t) {
        const { filePath, queue } = makeTempQueue(t);
        queue.add({ pollId: 'p1', messageId: 'm1', chatId: 'c1@c.us', resolved: false });
        withBusyRename(filePath, () => {
          assert.throws(() => queue.voidByMessageId('m1', 'edited'));
          assert.equal(queue.isPendingVoid('p1'), true);
          assert.equal(queue.isVoided('p1'), true);
          assert.equal(queue.hasEditVoid('m1'), true);
          assert.equal(queue.consume('p1'), null);
        });
        assert.deepEqual(queue.findOpenReview(), []);
        const restarted = createReviewQueue({ filePath });
        restarted.setAccount('me@c.us');
        assert.equal(restarted.get('p1')?.resolved, true);
        assert.equal(restarted.get('p1')?.voidReason, 'edited');
        assert.equal(restarted.hasEditVoid('m1'), true);
      },
    },
    {
      method: 'release',
      label: 'release (voided in-flight poll — settles as voided and never revives on restart)',
      run(t) {
        const { filePath, queue } = makeTempQueue(t);
        queue.add({ pollId: 'p1', messageId: 'm1', chatId: 'c1@c.us', resolved: false });
        queue.add({ pollId: 'r1', reminderOf: 'p1', messageId: 'm1', chatId: 'c1@c.us', resolved: false });
        assert.ok(queue.consume('p1'));
        queue.voidByMessageId('m1', 'edited');
        withBusyRename(filePath, () => {
          assert.throws(() => queue.release('p1'));
          assert.equal(queue.isVoided('p1'), true);
          assert.equal(queue.hasEditVoid('m1'), true);
        });
        assert.deepEqual(queue.findOpenReview(), []);
        const restarted = createReviewQueue({ filePath });
        restarted.setAccount('me@c.us');
        assert.equal(restarted.get('p1')?.resolved, true);
        assert.equal(restarted.get('p1')?.voidReason, 'edited');
        assert.equal(restarted.get('p1')?.reopened, undefined);
        assert.equal(restarted.get('r1')?.resolved, true);
        assert.equal(restarted.get('r1')?.voidReason, 'edited');
        assert.deepEqual(restarted.findOpenReview(), []);
      },
    },
    {
      method: 'release',
      label: 'release (non-voided failed choice — reopens for retry and flushes on recovery)',
      run(t) {
        const { filePath, queue } = makeTempQueue(t);
        queue.add({ pollId: 'p1', messageId: 'm1', chatId: 'c1@c.us', resolved: false });
        assert.ok(queue.consume('p1'));
        assert.throws(() => withBusyRename(filePath, () => queue.release('p1')));
        assert.equal(queue.get('p1')?.resolved, false);
        const restarted = createReviewQueue({ filePath });
        restarted.setAccount('me@c.us');
        assert.equal(restarted.get('p1')?.resolved, false);
        assert.equal(restarted.get('p1')?.reopened, undefined);
        assert.ok(restarted.consume('p1'));
      },
    },
    {
      method: 'holdOpenReviews',
      label: 'holdOpenReviews (atomic — throws so caller retries without losing cards)',
      run(t) {
        const { filePath, queue } = makeTempQueue(t);
        queue.add({ pollId: 'p1', messageId: 'm1', chatId: 'c1@c.us', createdAt: new Date(0).toISOString(), resolved: false });
        assert.throws(() => withBusyRename(filePath, () => queue.holdOpenReviews('me@c.us', Date.now())));
        assert.equal(queue.holdOpenReviews('me@c.us', Date.now()), 1);
        const restarted = createReviewQueue({ filePath });
        restarted.setAccount('me@c.us');
        assert.equal(restarted.get('p1')?.heldFor, 'me@c.us');
      },
    },
    {
      method: 'releaseHeldReviews',
      label: 'releaseHeldReviews (atomic — throws so caller retries without losing cards)',
      run(t) {
        const { filePath, queue } = makeTempQueue(t);
        queue.add({ pollId: 'p1', messageId: 'm1', chatId: 'c1@c.us', createdAt: new Date(0).toISOString(), resolved: false });
        queue.holdOpenReviews('me@c.us', Date.now());
        assert.throws(() => withBusyRename(filePath, () => queue.releaseHeldReviews('me@c.us')));
        assert.equal(queue.releaseHeldReviews('me@c.us'), 0);
        const restarted = createReviewQueue({ filePath });
        restarted.setAccount('me@c.us');
        assert.equal(restarted.get('p1')?.heldFor, undefined);
        assert.equal(restarted.get('p1')?.repoll, true);
      },
    },
    {
      method: 'noteReviewRepoll',
      label: 'noteReviewRepoll (post-send — retains replacement poll and clears repoll across restart)',
      run(t) {
        const { filePath, queue } = makeTempQueue(t);
        queue.add({ pollId: 'p1', messageId: 'm1', chatId: 'c1@c.us', createdAt: new Date(0).toISOString(), resolved: false, repoll: true });
        assert.throws(() => withBusyRename(filePath, () => queue.noteReviewRepoll('p1', Date.now(), 'repoll-1')));
        assert.equal(queue.get('p1')?.repoll, undefined);
        assert.equal(queue.get('repoll-1')?.reminderOf, 'p1');
        const restarted = createReviewQueue({ filePath });
        restarted.setAccount('me@c.us');
        assert.equal(restarted.get('p1')?.repoll, undefined);
        assert.equal(restarted.get('repoll-1')?.reminderOf, 'p1');
        assert.ok(restarted.consume('repoll-1'));
      },
    },
    {
      method: 'noteReviewReminder',
      label: 'noteReviewReminder (atomic before send — throws without losing card)',
      run(t) {
        const { filePath, queue } = makeTempQueue(t);
        queue.add({ pollId: 'p1', messageId: 'm1', chatId: 'c1@c.us', createdAt: new Date(0).toISOString(), resolved: false });
        assert.throws(() => withBusyRename(filePath, () => queue.noteReviewReminder('p1', Date.now())));
        const restarted = createReviewQueue({ filePath });
        restarted.setAccount('me@c.us');
        assert.equal(restarted.get('p1')?.resolved, false);
        assert.equal(restarted.get('p1')?.reminders, undefined);
      },
    },
    {
      method: 'clearOpenReviews',
      label: 'clearOpenReviews (atomic bulk clear — throws without mutating open cards)',
      run(t) {
        const { filePath, queue } = makeTempQueue(t);
        queue.add({ pollId: 'p1', messageId: 'm1', chatId: 'c1@c.us', resolved: false });
        assert.throws(() => withBusyRename(filePath, () => queue.clearOpenReviews()));
        assert.equal(queue.get('p1')?.resolved, false);
        const stillOpen = createReviewQueue({ filePath });
        stillOpen.setAccount('me@c.us');
        assert.equal(stillOpen.get('p1')?.resolved, false);
        assert.equal(queue.clearOpenReviews(), 1);
        const restarted = createReviewQueue({ filePath });
        restarted.setAccount('me@c.us');
        assert.equal(restarted.get('p1')?.resolved, true);
        assert.equal(restarted.get('p1')?.voidReason, 'bulk_cleared');
      },
    },
  ];

  it('covers every mutating method exposed by createReviewQueue', () => {
    const probe = createReviewQueue({ filePath: path.join(os.tmpdir(), `probe-wf-${process.pid}.json`) });
    const allMethods = Object.entries(probe)
      .filter(([, value]) => typeof value === 'function')
      .map(([name]) => name);
    const covered = new Set(TRANSITIONS.map((entry) => entry.method));
    for (const name of allMethods) {
      assert.ok(
        READ_ONLY_METHODS.has(name) || covered.has(name),
        `reviewQueue.${name} must be classified as read-only or covered in TRANSITIONS`,
      );
    }
  });

  for (const entry of TRANSITIONS) {
    it(`survives transient write failure: ${entry.label}`, (t) => entry.run(t));
  }
});

describe('safety warning survives a review-queue persistence failure', () => {
  const reviewResult = (messageId) => ({
    deferred: true,
    messageId,
    chatId: '85290000000@c.us',
    formattedNumber: '85290000000',
    savedContact: false,
    pushName: '陌生人',
    decision: { action: 'archive', archiveReason: 'llm_review_scam' },
  });

  for (const code of ['EACCES', 'ENOSPC']) {
    it(`still warns the owner and opens no poll when reserveReview fails with ${code}`, async (t) => {
      const { filePath, queue } = makeTempQueue(t);
      const texts = [];
      let polls = 0;
      const delivered = await withRenameFailure(filePath, code, () => deliverGuidedReview({
        queue,
        result: reviewResult(`m-${code}`),
        sendText: async (text) => { texts.push(text); return { id: `text-${texts.length}` }; },
        sendPoll: async () => { polls += 1; return { id: 'should-not-send' }; },
      }));

      assert.equal(delivered.skipped, 'queue_write_failed');
      assert.equal(delivered.warningOnly, true);
      assert.equal(delivered.pollId, undefined);
      assert.equal(delivered.deliveryError, null);
      assert.match(delivered.reserveError, new RegExp(`temporarily unavailable|${code}`));
      assert.equal(polls, 0, 'reservation failure must never send an orphan poll');
      assert.equal(texts.length, 1, 'the owner still receives the local safety warning');
      assert.equal(texts[0], prefixBotMessage(delivered.card));
      assert.ok(delivered.card.startsWith(SAFETY_ADVICE));
      assert.match(delivered.card, /邊個：陌生人 · 85290000000/);
      assert.match(delivered.card, /電話簿：未儲存號碼/);
      assert.match(delivered.card, /冇開問卷，亦冇改動任何對話/);
      assert.doesNotMatch(delivered.card, /投票|JSON|EACCES|ENOSPC|error|queue|disk/i);
      assert.equal(queue.findOpenByMessageId(`m-${code}`), null);
      assert.equal(queue.openReviewCount(), 0);
      assert.equal(fs.existsSync(filePath), false);
    });
  }

  it('still warns the owner when reserveReview refuses to overwrite after a transient read failure', async (t) => {
    const { filePath, queue } = makeTempQueue(t);
    queue.reserveReview = () => {
      throw new Error('refusing to overwrite review queue after transient read failure');
    };
    const texts = [];
    let polls = 0;
    const delivered = await deliverGuidedReview({
      queue,
      result: reviewResult('m-refuse-overwrite'),
      sendText: async (text) => { texts.push(text); return { id: `text-${texts.length}` }; },
      sendPoll: async () => { polls += 1; return { id: 'should-not-send' }; },
    });

    assert.equal(delivered.skipped, 'queue_write_failed');
    assert.equal(delivered.warningOnly, true);
    assert.equal(delivered.pollId, undefined);
    assert.equal(delivered.deliveryError, null);
    assert.match(delivered.reserveError, /refusing to overwrite/);
    assert.equal(polls, 0, 'reservation failure must never send an orphan poll');
    assert.equal(texts.length, 1, 'the owner still receives the local safety warning');
    assert.equal(texts[0], prefixBotMessage(delivered.card));
    assert.ok(delivered.card.startsWith(SAFETY_ADVICE));
    assert.match(delivered.card, /冇開問卷，亦冇改動任何對話/);
    assert.equal(queue.findOpenByMessageId('m-refuse-overwrite'), null);
    assert.equal(queue.openReviewCount(), 0);
    assert.equal(fs.existsSync(filePath), false);
  });

  it('still warns the owner when reserveReview fails with a raw ERR_SQLITE_ERROR disk-full error', async (t) => {
    const { filePath, queue } = makeTempQueue(t);
    queue.reserveReview = () => {
      const err = new Error('database or disk is full');
      err.code = 'ERR_SQLITE_ERROR';
      err.errcode = 13;
      throw err;
    };
    const texts = [];
    let polls = 0;
    const delivered = await deliverGuidedReview({
      queue,
      result: reviewResult('m-err-sqlite-full'),
      sendText: async (text) => { texts.push(text); return { id: `text-${texts.length}` }; },
      sendPoll: async () => { polls += 1; return { id: 'should-not-send' }; },
    });

    assert.equal(delivered.skipped, 'queue_write_failed');
    assert.equal(delivered.warningOnly, true);
    assert.equal(delivered.pollId, undefined);
    assert.equal(delivered.deliveryError, null);
    assert.match(delivered.reserveError, /database or disk is full/);
    assert.equal(polls, 0, 'reservation failure must never send an orphan poll');
    assert.equal(texts.length, 1, 'the owner still receives the local safety warning');
    assert.equal(texts[0], prefixBotMessage(delivered.card));
    assert.ok(delivered.card.startsWith(SAFETY_ADVICE));
    assert.match(delivered.card, /冇開問卷，亦冇改動任何對話/);
    assert.equal(queue.findOpenByMessageId('m-err-sqlite-full'), null);
    assert.equal(queue.openReviewCount(), 0);
    assert.equal(fs.existsSync(filePath), false);
  });

  it('still warns the owner when reserveReview fails with a raw ERR_SQLITE_ERROR corruption error', async (t) => {
    const { filePath, queue } = makeTempQueue(t);
    queue.reserveReview = () => {
      const err = new Error('database disk image is malformed');
      err.code = 'ERR_SQLITE_ERROR';
      err.errcode = 11;
      throw err;
    };
    const texts = [];
    let polls = 0;
    const delivered = await deliverGuidedReview({
      queue,
      result: reviewResult('m-err-sqlite-corrupt'),
      sendText: async (text) => { texts.push(text); return { id: `text-${texts.length}` }; },
      sendPoll: async () => { polls += 1; return { id: 'should-not-send' }; },
    });

    assert.equal(delivered.skipped, 'queue_write_failed');
    assert.equal(delivered.warningOnly, true);
    assert.equal(delivered.pollId, undefined);
    assert.equal(delivered.deliveryError, null);
    assert.match(delivered.reserveError, /database disk image is malformed/);
    assert.equal(polls, 0, 'reservation failure must never send an orphan poll');
    assert.equal(texts.length, 1, 'the owner still receives the local safety warning');
    assert.equal(texts[0], prefixBotMessage(delivered.card));
    assert.ok(delivered.card.startsWith(SAFETY_ADVICE));
    assert.match(delivered.card, /冇開問卷，亦冇改動任何對話/);
    assert.equal(queue.findOpenByMessageId('m-err-sqlite-corrupt'), null);
    assert.equal(queue.openReviewCount(), 0);
    assert.equal(fs.existsSync(filePath), false);
  });

  it('captures a fallback send failure cleanly without rejecting or opening a poll', async (t) => {
    const { filePath, queue } = makeTempQueue(t);
    let polls = 0;
    const delivered = await withRenameFailure(filePath, 'EIO', () => deliverGuidedReview({
      queue,
      result: reviewResult('m-send-fails'),
      sendText: async () => { throw new Error('send failed'); },
      sendPoll: async () => { polls += 1; return { id: 'should-not-send' }; },
    }));

    assert.equal(delivered.skipped, 'queue_write_failed');
    assert.equal(delivered.warningOnly, false);
    assert.equal(delivered.pollId, undefined);
    assert.equal(delivered.deliveryError, 'send failed');
    assert.match(delivered.reserveError, /temporarily unavailable|EIO/);
    assert.ok(delivered.card.startsWith(SAFETY_ADVICE));
    assert.equal(polls, 0);
    assert.equal(queue.findOpenByMessageId('m-send-fails'), null);
    assert.equal(queue.openReviewCount(), 0);
  });
});
