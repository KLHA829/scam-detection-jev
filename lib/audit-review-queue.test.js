'use strict';

const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createReviewQueue } = require('./store/review-queue');
const { deliverGuidedReview } = require('./operator/deliver-review');
const { createRecentContext } = require('./pipeline/context-llm');
const { createLlmReviewCooldownStore } = require('./store/llm-review-cooldown');
const { VOIDED_POLL_TEXT } = require('./operator/handlers');
const { prefixBotMessage } = require('./core/bot-message');
const { llmChatResponse, primaryPathDeps } = require('../test/support/test-llm');
const { attachHandlers } = require('../whatsapp-bot');
const { withDb } = require('./store/db');

function itemsFromDb(filePath) {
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

it('retries guided delivery after a failed queue save and keeps the retry after restart', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-save-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'q.json');
  const queue = createReviewQueue({ filePath });
  let sends = 0;
  const options = {
    queue,
    result: { deferred: true, chatId: '1@c.us', messageId: 'dm-1', decision: { action: 'archive' } },
    sendPoll: async () => `poll-${++sends}`,
  };

  await withOpenFailure(filePath, () => true, async () => {
    await assert.rejects(deliverGuidedReview(options), /state database is temporarily unavailable|transient|EIO|EISDIR/);
  }, 'EISDIR');
  assert.equal(sends, 0, 'reservation failure must not send an unanswerable orphan poll');
  assert.equal(queue.findOpenByMessageId('dm-1'), null);

  const retry = await deliverGuidedReview(options);
  const reloaded = createReviewQueue({ filePath });
  assert.deepEqual({
    retry: retry.skipped,
    persistedPoll: reloaded.findOpenByMessageId('dm-1')?.pollId ?? null,
  }, {
    retry: null,
    persistedPoll: 'poll-1',
  });
  assert.equal(retry.pollId, 'poll-1');
  assert.equal(reloaded.get('poll-1')?.messageId, 'dm-1');
  assert.deepEqual(await deliverGuidedReview({ ...options, queue: reloaded }), { skipped: 'duplicate' });
  assert.equal(sends, 1);
});

it('accepts an unblock poll vote after a failed registration save and storage recovery', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-save-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'q.json');
  const queue = createReviewQueue({ filePath });
  withOpenFailure(filePath, () => true, () => {
    assert.throws(
      () => queue.add({ kind: 'unblock', pollId: 'unblock-1', chatId: 'chat', resolved: false }),
      /state database is temporarily unavailable|transient|EIO/,
    );
  });
  assert.equal(createReviewQueue({ filePath }).get('unblock-1'), null);

  const sent = [];
  const transport = {
    handlers: {},
    on(event, fn) { this.handlers[event] = fn; },
    getSelfWid: () => 'me@c.us',
    sendText: async (_id, text) => { sent.push(text); },
  };
  attachHandlers(transport, { operator: {}, reviewQueue: queue, pacer: { exclusive: (fn) => fn() } });
  await transport.handlers.vote_update({
    parentMessage: { id: { _serialized: 'unblock-1' } },
    selectedOptions: [{ name: '保持封鎖' }],
  });
  assert.deepEqual(sent, [prefixBotMessage('保持封鎖。')]);
  assert.equal(createReviewQueue({ filePath }).get('unblock-1').resolved, true);
});

for (const kind of ['review', 'unblock']) {
  it(`${kind} consumption survives a failed save and notifies the operator`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-save-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const filePath = path.join(dir, 'q.json');
    const queue = createReviewQueue({ filePath });
    assert.equal(queue.consume('missing'), null);
    queue.add({ kind, pollId: 'p', chatId: '1@c.us', resolved: false });
    const before = queue.get('p');
    const sent = [];
    let actions = 0;
    const transport = {
      handlers: {},
      on(event, fn) { this.handlers[event] = fn; },
      getSelfWid: () => 'me@c.us',
      sendText: async (_id, text) => { sent.push(text); },
      getChat: async () => { actions++; throw new Error('must not act'); },
    };
    attachHandlers(transport, {
      operator: {}, reviewQueue: queue,
      pacer: { exclusive: (fn) => fn() },
    });
    const diskResolvedBefore = itemsFromDb(filePath).p.resolved;
    await withOpenFailure(filePath, () => true, async () => {
      assert.throws(() => queue.consume('p'));
      assert.equal(queue.get('p'), before);
      assert.equal(queue.get('p').resolved, false);
      assert.equal(diskResolvedBefore, false);
      await transport.handlers.vote_update({
        parentMessage: { id: { _serialized: 'p' } },
        selectedOptions: [{ name: kind === 'unblock' ? '解除封鎖' : '只封存' }],
      });
      assert.equal(actions, 0);
      assert.equal(sent.length, 1);
      assert.match(sent[0], /我記唔低你嘅選擇/);
      assert.equal(queue.get('p').resolved, false);
    });
    assert.equal(queue.consume('p').resolved, true);
    assert.equal(queue.consume('p'), null);
    // Claimed but not settled: a restart before the action finished asks again.
    assert.equal(createReviewQueue({ filePath }).get('p').resolved, false);
    queue.settle('p');
    assert.equal(createReviewQueue({ filePath }).get('p').resolved, true);
  });
}

require('node:test').describe('review queue void-in-flight and corrupt JSON regressions', () => {
  const nodeFs = require('node:fs');
  const nodeOs = require('node:os');
  const nodePath = require('node:path');

  it('keeps an in-flight poll void when voidByMessageId runs before release', (t) => {
    const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'rq-tombstone-'));
    t.after(() => nodeFs.rmSync(dir, { recursive: true, force: true }));
    const filePath = nodePath.join(dir, 'queue.json');
    const queue = createReviewQueue({ filePath });
    queue.add({
      kind: 'review',
      pollId: 'p-inflight',
      messageId: 'm-inflight',
      chatId: '85290001111@c.us',
      createdAt: new Date().toISOString(),
    });
    const consumed = queue.consume('p-inflight');
    assert.ok(consumed);
    queue.voidByMessageId('m-inflight');
    queue.release('p-inflight');
    assert.equal(queue.get('p-inflight').resolved, true);
    assert.equal(queue.consume('p-inflight'), null);
    assert.equal(createReviewQueue({ filePath }).get('p-inflight').resolved, true);
  });

  it('does not find a poll whose void is pending after a failed write', (t) => {
    const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'rq-pending-void-'));
    t.after(() => nodeFs.rmSync(dir, { recursive: true, force: true }));
    const filePath = nodePath.join(dir, 'queue.json');
    const queue = createReviewQueue({ filePath });
    queue.add({
      kind: 'review',
      pollId: 'p1',
      messageId: 'm1',
      chatId: '85290001111@c.us',
      createdAt: new Date().toISOString(),
    });

    withOpenFailure(filePath, () => true, () => {
      assert.throws(() => queue.voidByMessageId('m1', 'edited'));
    });
    assert.equal(queue.isPendingVoid('p1'), true);
    assert.equal(queue.findOpenByMessageId('m1'), null);
    queue.add({
      kind: 'review',
      pollId: 'p2',
      messageId: 'm1',
      chatId: '85290001111@c.us',
      createdAt: new Date().toISOString(),
    });
    assert.equal(queue.findOpenByMessageId('m1').pollId, 'p2');
  });

  it('keeps scanning edited messages and blocking stale votes when review queue void save fails', async (t) => {
    const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'rq-edit-save-fail-'));
    t.after(() => nodeFs.rmSync(dir, { recursive: true, force: true }));
    const filePath = nodePath.join(dir, 'queue.json');
    const chatId = '85291234567@c.us';
    const queue = createReviewQueue({ filePath });
    queue.add({
      kind: 'review',
      pollId: 'poll-1',
      messageId: 'msg-1',
      chatId,
      createdAt: new Date().toISOString(),
    });

    const recentContext = createRecentContext({ limit: 10 });
    recentContext.push(chatId, 'Hello', { messageId: 'msg-1' });
    const llmCooldownStore = createLlmReviewCooldownStore();
    llmCooldownStore.set(chatId, Date.now());

    const maskedTexts = [];
    const archived = [];
    const sent = [];
    const transport = {
      handlers: {},
      on(event, fn) { this.handlers[event] = fn; },
      getSelfWid: () => 'me@c.us',
      sendText: async (_id, text) => { sent.push(text); },
      getChat: async (id) => ({ id }),
      archiveChat: async (chat) => { archived.push(chat.id?._serialized || chat.id); },
    };

    attachHandlers(transport, {
      reviewQueue: queue,
      recentContext,
      llmCooldownStore,
      operator: { mode: () => 'auto', awaitingChoice: () => false },
      pacer: { exclusive: (fn) => fn(), pause: async () => {} },
      env: { LLM_REVIEW_MIN_CONFIDENCE: '0.7', LLM_REVIEW_COOLDOWN_MS: '600000' },
      maskClient: {
        maskMessages: async (texts) => {
          maskedTexts.push(...texts);
          return { messages: texts.map(() => ({ spans: [] })) };
        },
      },
      llmReview: {
        enabled: true,
        apiUrl: 'http://llm.test/v1',
        fetchImpl: llmChatResponse({
          action: 'archive',
          strong: true,
          confidence: 0.95,
          reason: 'edited scam message',
        }),
      },
    });

    const editedBody = '請即提供驗證碼轉賬';
    const msg = {
      fromMe: false,
      type: 'chat',
      id: { _serialized: 'msg-1' },
      from: chatId,
      body: 'Hello',
      getChat: async () => ({ id: { _serialized: chatId }, isGroup: false }),
      getContact: async () => ({
        isMyContact: false,
        isMe: false,
        id: { _serialized: chatId },
        number: '85291234567',
      }),
    };

    await withOpenFailure(filePath, () => true, async () => {
      await transport.handlers.message_edit(msg, editedBody, 'Hello');

      assert.equal(queue.isPendingVoid('poll-1'), true);
      assert.ok(maskedTexts.includes(editedBody));
      assert.deepEqual(recentContext.recent(chatId), [{ fromMe: false, body: editedBody }]);
      assert.deepEqual(archived, [chatId]);

      await transport.handlers.vote_update({
        parentMessage: { id: { _serialized: 'poll-1' } },
        selectedOptions: [{ name: '只封存' }],
      });
      assert.deepEqual(archived, [chatId]);
      assert.ok(sent.includes(prefixBotMessage(VOIDED_POLL_TEXT)));
    });

    queue.add({
      kind: 'review',
      pollId: 'poll-2',
      messageId: 'msg-2',
      chatId,
      createdAt: new Date().toISOString(),
    });
    const reloaded = createReviewQueue({ filePath });
    assert.equal(reloaded.get('poll-1').resolved, true);
    assert.equal(reloaded.get('poll-1').voidReason, 'edited');
    assert.equal(reloaded.consume('poll-1'), null);
  });

  it('backs up corrupt queue JSON to .corrupt.* on startup', (t) => {
    const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'rq-corrupt-'));
    t.after(() => nodeFs.rmSync(dir, { recursive: true, force: true }));
    const filePath = nodePath.join(dir, 'queue.json');
    nodeFs.writeFileSync(filePath, '{corrupt');
    const queue = createReviewQueue({ filePath });
    assert.equal(queue.get('missing'), null);
    const files = nodeFs.readdirSync(dir);
    assert.ok(files.some((f) => f.startsWith('queue.json.corrupt.')));
  });

  it('holds and reminds cards that a transient startup read failure hid', (t) => {
    const builtInFs = require('fs');
    const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'rq-recover-hold-'));
    t.after(() => nodeFs.rmSync(dir, { recursive: true, force: true }));
    const filePath = nodePath.join(dir, 'queue.json');
    createReviewQueue({ filePath }).add({
      pollId: 'p-old',
      messageId: 'm-old',
      chatId: '85291234567@c.us',
      createdAt: new Date(Date.now() - 1000).toISOString(),
    });

    const origOpenSync = builtInFs.openSync;
    let queue;
    try {
      builtInFs.openSync = (target, ...rest) => {
        if (typeof target === 'string' && nodePath.resolve(target) === nodePath.resolve(filePath)) {
          const err = new Error('EBUSY');
          err.code = 'EBUSY';
          throw err;
        }
        return origOpenSync.call(builtInFs, target, ...rest);
      };
      queue = createReviewQueue({ filePath });
      // Still unreadable: a hold or release must fail so the caller retries, not report "no cards".
      assert.throws(() => queue.holdOpenReviews('85260000000@c.us'), /unreadable/);
      assert.throws(() => queue.releaseHeldReviews('85299999999@c.us'), /unreadable/);
    } finally {
      builtInFs.openSync = origOpenSync;
    }

    assert.deepEqual(queue.findOpenReview().map((item) => item.pollId), ['p-old']);
    assert.equal(queue.holdOpenReviews('85260000000@c.us'), 1);
    assert.equal(queue.noteReviewReminder('p-old'), null);
    assert.equal(queue.releaseHeldReviews('85299999999@c.us'), 1);
    assert.equal(queue.get('p-old').voidReason, 'account_changed');
  });

  it('reconciles voids recorded before startup transient read recovery and keeps >2000 unresolved polls', (t) => {
    const builtInFs = require('fs');
    const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'rq-recover-void-'));
    t.after(() => nodeFs.rmSync(dir, { recursive: true, force: true }));
    const filePath = nodePath.join(dir, 'queue.json');
    const initialQueue = createReviewQueue({ filePath });
    initialQueue.add({
      kind: 'review',
      pollId: 'p-old',
      messageId: 'm-edited-during-outage',
      chatId: '85291234567@c.us',
      createdAt: new Date().toISOString(),
    });

    const origOpenSync = builtInFs.openSync;
    let recovered;
    try {
      builtInFs.openSync = (target, ...rest) => {
        if (typeof target === 'string' && nodePath.resolve(target) === nodePath.resolve(filePath)) {
          const err = new Error('EBUSY');
          err.code = 'EBUSY';
          throw err;
        }
        return origOpenSync.call(builtInFs, target, ...rest);
      };
      recovered = createReviewQueue({ filePath });
      assert.deepEqual(recovered.voidByMessageId('m-edited-during-outage', 'edited'), []);
    } finally {
      builtInFs.openSync = origOpenSync;
    }

    withOpenFailure(filePath, () => true, () => {
      assert.throws(() =>
        recovered.add({
          kind: 'review',
          pollId: 'p-new',
          messageId: 'm-new',
          chatId: '85298887777@c.us',
          createdAt: new Date().toISOString(),
        }),
      );
    });

    recovered.add({
      kind: 'review',
      pollId: 'p-new',
      messageId: 'm-new',
      chatId: '85298887777@c.us',
      createdAt: new Date().toISOString(),
    });
    assert.equal(recovered.get('p-old').resolved, true);
    assert.equal(recovered.get('p-old').voidReason, 'edited');
    assert.equal(recovered.consume('p-old'), null);
    assert.equal(createReviewQueue({ filePath }).get('p-old').resolved, true);

    const largePath = nodePath.join(dir, 'large-queue.db');
    withDb(largePath, (db) => {
      db.transaction(() => {
        const stmt = db.prepare(
          'INSERT INTO review_items (poll_id, account_id, chat_id, message_id, kind, resolved, claimed, resolved_at, created_at, data_json) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        );
        for (let i = 0; i < 2005; i += 1) {
          const item = {
            kind: 'review',
            pollId: `open-${i}`,
            messageId: `msg-${i}`,
            chatId: '85290000000@c.us',
            resolved: false,
            createdAt: String(i).padStart(5, '0'),
          };
          stmt.run(`open-${i}`, null, item.chatId, item.messageId, 'review', 0, 0, null, item.createdAt, JSON.stringify(item));
        }
      });
    });
    const large = createReviewQueue({ filePath: largePath });
    assert.throws(() => large.add({
      kind: 'review',
      pollId: 'open-extra',
      messageId: 'msg-extra',
      chatId: '85290000000@c.us',
      resolved: false,
      createdAt: '99999',
    }), /cap|full/i);
    assert.equal(large.get('open-extra'), null, 'legacy overflow is not grown further');
    assert.ok(large.get('open-0'));
    assert.equal(large.get('open-0').resolved, false);
    assert.ok(createReviewQueue({ filePath: largePath }).get('open-0'));
  });
});

it('reminds about an unanswered review card with a fresh poll, up to the cap, without acting', async (t) => {
  const { sendReviewRemindersIfDue } = require('./operator/handlers');
  const { createActionPacer } = require('./core/action-pacer');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-remind-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'q.json');
  const queue = createReviewQueue({ filePath });
  const pacer = createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } });
  const env = { REVIEW_REMINDER_MS: '1000', REVIEW_REMINDER_MAX: '2' };
  const texts = [];
  const polls = [];
  const transport = {
    getSelfWid: () => 'me@c.us',
    sendText: async (_wid, body) => { texts.push(body); },
    sendPoll: async (_wid, poll) => { polls.push(poll); return `remind-${polls.length}`; },
  };
  const t0 = Date.parse('2026-01-01T00:00:00Z');
  const card = (pollId, messageId, extra = {}) => ({
    pollId,
    messageId,
    chatId: `${messageId}@c.us`,
    listName: '陳生',
    digits: '+852 9123 4567',
    proposedAction: 'block',
    createdAt: new Date(t0).toISOString(),
    ...extra,
  });
  queue.add(card('open', 'dm-open'));
  queue.add(card('answered', 'dm-answered'));
  queue.consume('answered');
  queue.settle('answered');
  queue.add(card('edited', 'dm-edited'));
  queue.voidByMessageId('dm-edited', 'edited');
  queue.add({ kind: 'unblock', pollId: 'unblock', chatId: 'x@c.us', createdAt: new Date(t0).toISOString() });

  assert.equal(await sendReviewRemindersIfDue(transport, queue, pacer, t0 + 500, env), 0);
  assert.equal(await sendReviewRemindersIfDue(transport, queue, pacer, t0 + 1500, env), 1);
  assert.match(texts[0], /仲未決定/);
  assert.match(texts[0], /邊個：陳生 · 85291234567/);
  assert.match(polls[0].name, /邊個：陳生 · 85291234567/);
  assert.match(texts[0], /我唔會封鎖/);
  assert.deepEqual(polls[0].options, ['唔處理', '收埋對話（唔封鎖）', '封鎖同收埋對話']);
  assert.equal(queue.get('open').resolved, undefined);
  assert.equal(queue.get('remind-1').reminderOf, 'open');
  assert.equal(queue.get('remind-1').safeFirstReview, true);
  assert.equal(queue.get('open').safeFirstReview, undefined);

  // Not again before the interval; the count survives a restart; the re-sent poll is not itself reminded.
  assert.equal(await sendReviewRemindersIfDue(transport, queue, pacer, t0 + 2000, env), 0);
  const restarted = createReviewQueue({ filePath });
  assert.equal(await sendReviewRemindersIfDue(transport, restarted, pacer, t0 + 3000, env), 1);
  assert.equal(await sendReviewRemindersIfDue(transport, restarted, pacer, t0 + 9e9, env), 0);
  assert.equal(texts.length, 2);
  assert.equal(await sendReviewRemindersIfDue(transport, restarted, pacer, t0 + 9e9, { REVIEW_REMINDER_MS: '0' }), 0);

  // One answer on any of the card's polls closes the rest.
  assert.equal(restarted.consume('remind-2').proposedAction, 'block');
  assert.equal(restarted.get('open').resolved, true);
  assert.equal(restarted.get('remind-1').resolved, true);
  assert.equal(restarted.consume('open'), null);
});

it('voids reminder polls with their card and does not repeat a reminder whose send failed', async (t) => {
  const { sendReviewRemindersIfDue } = require('./operator/handlers');
  const { createActionPacer } = require('./core/action-pacer');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-remind-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
  const pacer = createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } });
  const env = { REVIEW_REMINDER_MS: '1000', REVIEW_REMINDER_MAX: '3' };
  const t0 = Date.parse('2026-01-01T00:00:00Z');
  let fail = true;
  let n = 0;
  const transport = {
    getSelfWid: () => 'me@c.us',
    sendText: async () => { if (fail) throw new Error('offline'); },
    sendPoll: async () => `remind-${++n}`,
  };
  queue.add({ pollId: 'open', messageId: 'dm-1', chatId: '1@c.us', createdAt: new Date(t0).toISOString() });

  assert.equal(await sendReviewRemindersIfDue(transport, queue, pacer, t0 + 1500, env), 0);
  assert.equal(queue.get('open').reminders, 1);
  assert.equal(await sendReviewRemindersIfDue(transport, queue, pacer, t0 + 1600, env), 0);
  fail = false;
  assert.equal(await sendReviewRemindersIfDue(transport, queue, pacer, t0 + 3000, env), 1);

  queue.voidByMessageId('dm-1', 'edited');
  assert.equal(queue.get('remind-1').voidReason, 'edited');
  assert.equal(queue.consume('remind-1'), null);
  assert.equal(await sendReviewRemindersIfDue(transport, queue, pacer, t0 + 9e9, env), 0);
});

it('invariant: every repoll review card gets a fresh votable poll under every reminder config without sending disabled reminders', async (t) => {
  const { EventEmitter } = require('events');
  const { createActionPacer } = require('./core/action-pacer');
  const { createOperatorState } = require('./store/operator-mode');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repoll-invariant-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const prevMs = process.env.REVIEW_REMINDER_MS;
  const prevMax = process.env.REVIEW_REMINDER_MAX;
  t.after(() => {
    if (prevMs === undefined) delete process.env.REVIEW_REMINDER_MS;
    else process.env.REVIEW_REMINDER_MS = prevMs;
    if (prevMax === undefined) delete process.env.REVIEW_REMINDER_MAX;
    else process.env.REVIEW_REMINDER_MAX = prevMax;
  });

  const configs = [
    { label: 'REVIEW_REMINDER_MS=0', ms: '0', max: '3', remindersOff: true },
    { label: 'REVIEW_REMINDER_MAX=0', ms: '1000', max: '0', remindersOff: true },
    { label: 'both disabled', ms: '0', max: '0', remindersOff: true },
    { label: 'reminders enabled', ms: '86400000', max: '3', remindersOff: false },
  ];

  const settle = () => new Promise((resolve) => setTimeout(resolve, 40));
  const oldIso = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();

  for (let idx = 0; idx < configs.length; idx += 1) {
    const cfg = configs[idx];
    process.env.REVIEW_REMINDER_MS = cfg.ms;
    process.env.REVIEW_REMINDER_MAX = cfg.max;

    const queue = createReviewQueue({ filePath: path.join(dir, `q-${idx}.json`) });
    const operator = createOperatorState({ env: {}, filePath: path.join(dir, `op-${idx}.json`) });
    operator.setAccount('85211111111@c.us');
    operator.choose('guided');
    const pacer = createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } });

    const texts = [];
    const polls = [];
    const transport = Object.assign(new EventEmitter(), {
      getSelfWid: () => '85211111111@c.us',
      sendText: async (_wid, body) => { texts.push(body); },
      sendPoll: async (_wid, poll) => {
        const id = `fresh-${idx}-${polls.length + 1}`;
        polls.push({ id, poll });
        return id;
      },
    });

    const { maskClient, llmReview } = primaryPathDeps();
    attachHandlers(transport, { operator, reviewQueue: queue, pacer, maskClient, llmReview });
    transport.emit('ready');
    await settle();

    // 4 cards (> REVIEW_REMINDERS_PER_CHECK=3), including one already over reminder cap.
    const cards = [
      { pollId: 'orig-1', messageId: 'dm-1', reminders: 0 },
      { pollId: 'orig-2', messageId: 'dm-2', reminders: 0 },
      { pollId: 'orig-3', messageId: 'dm-3', reminders: 0 },
      { pollId: 'orig-4', messageId: 'dm-4', reminders: 99 },
    ];
    for (const c of cards) {
      queue.add({
        pollId: c.pollId,
        messageId: c.messageId,
        chatId: `${c.messageId}@c.us`,
        listName: '陳生',
        digits: '+852 9123 4567',
        proposedAction: 'archive',
        reminders: c.reminders,
        createdAt: oldIso,
      });
    }

    // Same-account logout + re-link: releaseHeldReviews marks every card repoll: true.
    transport.emit('qr', 'relink-qr');
    transport.emit('ready');
    await settle();

    assert.equal(polls.length, cards.length, `${cfg.label}: every repoll card must get a fresh poll`);
    assert.equal(texts.length, cards.length, `${cfg.label}: every repoll card must get its self-chat prompt`);
    for (let i = 0; i < cards.length; i += 1) {
      const orig = queue.get(cards[i].pollId);
      assert.equal(orig.repoll, undefined, `${cfg.label}: ${cards[i].pollId} repoll must clear`);
      assert.equal(orig.reminders, cards[i].reminders, `${cfg.label}: ${cards[i].pollId} repoll must not consume reminder count`);
      const fresh = queue.get(polls[i].id);
      assert.equal(fresh.reminderOf, cards[i].pollId, `${cfg.label}: fresh poll must link to ${cards[i].pollId}`);
      assert.ok(queue.consume(polls[i].id), `${cfg.label}: fresh poll ${polls[i].id} must be votable`);
      assert.equal(queue.get(cards[i].pollId).resolved, true, `${cfg.label}: voting fresh poll must resolve ${cards[i].pollId}`);
    }

    // Non-repoll overdue card: reminders-off must still send zero reminders; reminders-on sends one.
    const beforeTexts = texts.length;
    const beforePolls = polls.length;
    queue.add({
      pollId: 'non-repoll',
      messageId: 'dm-non-repoll',
      chatId: 'dm-non-repoll@c.us',
      listName: '李太',
      digits: '+852 9876 5432',
      proposedAction: 'archive',
      createdAt: oldIso,
    });
    transport.emit('ready');
    await settle();

    if (cfg.remindersOff) {
      assert.equal(texts.length, beforeTexts, `${cfg.label}: disabled reminders must not send reminder text`);
      assert.equal(polls.length, beforePolls, `${cfg.label}: disabled reminders must not send reminder poll`);
      assert.equal(queue.get('non-repoll').reminders, undefined, `${cfg.label}: disabled reminders must not increment count`);
    } else {
      assert.equal(texts.length, beforeTexts + 1, `${cfg.label}: enabled reminders must still remind overdue non-repoll card`);
      assert.equal(polls.length, beforePolls + 1, `${cfg.label}: enabled reminders must still send poll for overdue non-repoll card`);
      assert.equal(queue.get('non-repoll').reminders, 1, `${cfg.label}: enabled reminders must increment count`);
    }
  }
});

it('retires old unidentifiable reviews once when reminders or relinks would revive them', async (t) => {
  const { resendReviewPolls, sendReviewRemindersIfDue } = require('./operator/handlers');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unknown-repoll-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
  const texts = [];
  const polls = [];
  const transport = {
    getSelfWid: () => 'me@c.us',
    sendText: async (_wid, body) => { texts.push(body); },
    sendPoll: async (_wid, poll) => { polls.push(poll); return 'unsafe'; },
  };
  const pacer = { exclusive: (fn) => fn() };
  for (const repoll of [true, false]) {
    const pollId = 'old-' + repoll;
    queue.add({ pollId, messageId: pollId, chatId: '55555@lid', repoll, createdAt: new Date(0).toISOString() });
    await resendReviewPolls(transport, queue, pacer);
    await sendReviewRemindersIfDue(transport, queue, pacer, Date.now(), {});
    assert.equal(queue.get(pollId).voidReason, 'unidentified');
  }
  assert.deepEqual(polls, []);
  assert.equal(texts.length, 2);
  for (const text of texts) assert.match(text, /認唔到.*冇改/);
});

it('retries a failed repoll on the next check and skips registering polls voided mid-send', async (t) => {
  const { resendReviewPolls } = require('./operator/handlers');
  const { createActionPacer } = require('./core/action-pacer');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repoll-edge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
  const pacer = createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } });
  const t0 = Date.parse('2026-01-01T00:00:00Z');

  queue.add({ pollId: 'retry-card', messageId: 'dm-retry', chatId: '1@c.us', createdAt: new Date(t0).toISOString() });
  queue.add({ pollId: 'void-card', messageId: 'dm-void', chatId: '2@c.us', createdAt: new Date(t0).toISOString() });
  queue.holdOpenReviews('me@c.us');
  queue.releaseHeldReviews('me@c.us');

  let failRetry = true;
  let seq = 0;
  const transport = {
    getSelfWid: () => 'me@c.us',
    sendText: async () => {},
    sendPoll: async () => {
      seq += 1;
      if (seq === 1 && failRetry) throw new Error('offline');
      if (seq === 2) queue.voidByMessageId('dm-void', 'edited');
      return `repoll-${seq}`;
    },
  };

  // First pass: retry-card fails sendPoll (keeps repoll: true); void-card is edited mid-send (not registered).
  assert.equal(await resendReviewPolls(transport, queue, pacer, t0 + 1000), 0);
  assert.equal(queue.get('retry-card').repoll, true);
  assert.equal(queue.get('repoll-2'), null);
  assert.equal(queue.get('void-card').voidReason, 'edited');

  // Second pass: retry-card succeeds and gets a votable replacement poll.
  failRetry = false;
  assert.equal(await resendReviewPolls(transport, queue, pacer, t0 + 2000), 1);
  assert.equal(queue.get('retry-card').repoll, undefined);
  assert.equal(queue.get('repoll-3').reminderOf, 'retry-card');
  assert.ok(queue.consume('repoll-3'));
  assert.equal(queue.get('retry-card').resolved, true);
});
function withBusyRead(filePath, fn) {
  const original = fs.readFileSync;
  fs.readFileSync = (target, ...rest) => {
    if (target === filePath) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    return original.call(fs, target, ...rest);
  };
  try {
    return fn();
  } finally {
    fs.readFileSync = original;
  }
}

it('keeps an edit invalidation made during a read outage after restart', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-void-outage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'q.json');
  createReviewQueue({ filePath }).add({ pollId: 'p', messageId: 'm', chatId: 'c@c.us' });
  const queue = withBusyRead(filePath, () => {
    const degraded = createReviewQueue({ filePath });
    degraded.voidByMessageId('m', 'edited');
    return degraded;
  });
  assert.equal(queue.get('p').voidReason, 'edited');
  assert.equal(createReviewQueue({ filePath }).get('p').voidReason, 'edited');
});

it('counts an edit void only for the current account, never answered, logged out, or held', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-has-review-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
  queue.setAccount('a@c.us');
  queue.add({ pollId: 'a-void', messageId: 'm-a', chatId: 'c@c.us', accountId: 'a@c.us', resolved: true, voidReason: 'edited' });
  queue.add({ pollId: 'a-answered', messageId: 'm-done', chatId: 'c@c.us', accountId: 'a@c.us', resolved: true });
  queue.add({ pollId: 'held', messageId: 'm-held', chatId: 'c@c.us', accountId: 'a@c.us', heldFor: 'a@c.us', resolved: true, voidReason: 'edited' });
  assert.equal(queue.hasEditVoid('m-a'), true);
  assert.equal(queue.hasEditVoid('m-done'), false, 'an answered card does not count as an edit void');
  assert.equal(queue.hasEditVoid('m-held'), false, 'a card held for a re-link does not count');
  queue.setAccount('b@c.us');
  assert.equal(queue.hasEditVoid('m-a'), false, "another account's card does not count");
  queue.setAccount(null);
  assert.equal(queue.hasEditVoid('m-a'), false, 'nothing counts while logged out');
});

it('keeps reminder polls closed after a restart when an edit voids the answered card', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rq-void-siblings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'queue.json');
  const queue = createReviewQueue({ filePath });
  queue.add({ pollId: 'p', chatId: 'c@c.us', messageId: 'm1' });
  queue.add({ pollId: 'r', chatId: 'c@c.us', messageId: 'm1', reminderOf: 'p' });
  assert.ok(queue.consume('p'));
  queue.voidByMessageId('m1');
  queue.release('p');
  const reloaded = createReviewQueue({ filePath });
  assert.equal(reloaded.get('r').resolved, true);
  assert.equal(reloaded.consume('r'), null);
});

it('never trims a claimed choice when the queue reaches capacity', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-claim-cap-'));
  try {
    const filePath = path.join(dir, 'q.json');
    const queue = createReviewQueue({ filePath });
    queue.add({ pollId: 'claimed', messageId: 'm', chatId: 'c@c.us' });
    assert.ok(queue.consume('claimed'));
    for (let i = 0; i < 505; i++) {
      queue.add({ pollId: 'done-' + i, messageId: 'd' + i, chatId: 'd@c.us' });
      queue.consume('done-' + i);
      queue.settle('done-' + i);
    }
    assert.ok(queue.get('claimed'));
    queue.release('claimed');
    assert.equal(createReviewQueue({ filePath }).get('claimed').resolved, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
