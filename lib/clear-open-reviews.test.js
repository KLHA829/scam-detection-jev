'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
require('../scripts/block-log-test-setup');

const { handleWaMessage } = require('../whatsapp-bot');
const { createOperatorState } = require('./store/operator-mode');
const { createReviewQueue } = require('./store/review-queue');
const { createActionPacer } = require('./core/action-pacer');
const { createStubJevlikeClient } = require('../stub-jevlike');
const { scamLlmFetch } = require('../test/support/test-llm');
const { prefixBotMessage } = require('./core/bot-message');
const {
  CLEAR_REVIEWS_MENU_OPTION,
  CLEAR_REVIEWS_POLL_NAME,
  CLEAR_REVIEWS_OPTIONS,
  MENU_PAGES,
  MENU_POLL_NAME,
  MORE_MENU_OPTION,
  MORE_MENU_POLL_NAME,
  buildMenuPage,
  buildMoreMenuPage,
} = require('./core/review-prompt');
const {
  handleSelfMessage,
  handleVoteUpdate,
  sendMenuPoll,
  CLEARED_POLL_TEXT,
  voidedPollText,
  EXPIRED_MENU_POLL_TEXT,
} = require('./operator/handlers');
const { REVIEW_QUEUE_FULL_TEXT } = require('./operator/deliver-review');

const owner = 'me@c.us';

function tempDir(t, prefix = 'clear-open-reviews-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeTransport(selfWid = owner) {
  const sent = [];
  const writes = [];
  const nextId = () => `sent-${sent.length + 1}`;
  return {
    selfWid,
    handlers: {},
    sent,
    writes,
    on(event, fn) {
      this.handlers[event] = fn;
    },
    getSelfWid() {
      return this.selfWid;
    },
    async isSelfChatId(id) {
      return id === this.selfWid;
    },
    async sendText(_wid, text) {
      const id = nextId();
      sent.push({ kind: 'text', method: 'sendText', text, id });
      return { id: { _serialized: id } };
    },
    async sendPoll(_wid, poll) {
      const id = nextId();
      sent.push({ kind: 'poll', method: 'sendPoll', name: poll.name, options: poll.options, id });
      return { id: { _serialized: id } };
    },
    async getChat(id) {
      return { id, isGroup: false, isChannel: false };
    },
    async getContact(id) {
      const serialized = typeof id === 'string' ? id : id?._serialized || id?.id;
      return {
        id: serialized,
        isMyContact: false,
        isMe: false,
        name: '陌生人',
        pushname: '陌生人',
        number: String(serialized || '').replace(/\D/g, ''),
      };
    },
    async getChatContact(chat) {
      return this.getContact(typeof chat === 'string' ? chat : chat.id?._serialized || chat.id);
    },
    async archiveChat() {
      writes.push('archiveChat');
    },
    async blockContact() {
      writes.push('blockContact');
    },
    async saveContactName() {
      writes.push('saveContactName');
    },
    async deleteContactName() {
      writes.push('deleteContactName');
    },
    async unblockContact() {
      writes.push('unblockContact');
    },
    async muteChat() {
      writes.push('muteChat');
    },
    async unmuteChat() {
      writes.push('unmuteChat');
    },
    canBlockContact() {
      return true;
    },
    canUnblockContact() {
      return true;
    },
    canDeleteContactName() {
      return true;
    },
  };
}

function suspiciousMessage(messageId, chatId = '85260009999@c.us') {
  const digits = chatId.replace(/\D/g, '');
  return {
    fromMe: false,
    type: 'chat',
    body: '登入 https://malicious-block-test.invalid/login',
    from: chatId,
    id: messageId,
    notifyName: '陌生人',
    async getChat() {
      return { id: chatId, isGroup: false, isChannel: false };
    },
    async getContact() {
      return {
        id: chatId,
        isMyContact: false,
        isMe: false,
        name: '陌生人',
        pushname: '陌生人',
        number: digits,
      };
    },
  };
}

function makeHarness(t, { cards = 2 } = {}) {
  const dir = tempDir(t);
  const blockLogPath = path.join(dir, 'blocks.jsonl');
  const env = {
    WA_ACTION_GAP_MS: '0',
    BOT_STATE_DB_PATH: blockLogPath,
    CONTEXT_LLM_ENABLED: '0',
    LLM_REVIEW_COOLDOWN_MS: '0',
    LLM_REVIEW_MIN_CONFIDENCE: '0.7',
    REVIEW_QUEUE_MAX_OPEN: String(Math.max(cards, 2)),
  };
  const queue = createReviewQueue({ filePath: path.join(dir, 'queue.json'), env });
  queue.setAccount(owner);
  for (let i = 1; i <= cards; i += 1) {
    queue.add({
      pollId: `card-${i}`,
      messageId: `m-${i}`,
      chatId: `8526000000${i}@c.us`,
      accountId: owner,
      safeFirstReview: true,
      savedContact: false,
      pushName: '陌生人',
      createdAt: `2026-01-0${i}T00:00:00.000Z`,
      resolved: false,
    });
  }
  if (cards > 0) {
    queue.add({
      pollId: 'rem-1',
      reminderOf: 'card-1',
      messageId: 'm-1',
      chatId: '85260000001@c.us',
      accountId: owner,
      safeFirstReview: true,
      savedContact: false,
      createdAt: '2026-01-01T01:00:00.000Z',
      resolved: false,
    });
  }
  const operator = createOperatorState({ env: {}, filePath: path.join(dir, 'mode.json') });
  operator.setAccount(owner);
  operator.choose('guided');
  const transport = makeTransport(owner);
  const pacer = createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } });
  const deps = { transport, operator, reviewQueue: queue, pacer, env };
  const lastPoll = () => [...transport.sent].reverse().find((item) => item.kind === 'poll');
  const lastPollId = () => lastPoll()?.id || null;
  const vote = (label, pollId = lastPollId()) => handleVoteUpdate({
    voter: owner,
    chatId: owner,
    parentMessageId: pollId,
    selectedOptions: [label],
  }, deps);
  const type = (body) => handleSelfMessage({
    body,
    type: 'chat',
    fromMe: true,
    hasQuotedMsg: false,
    async getChat() {
      return { id: owner };
    },
  }, deps);
  const replyTo = (body, quotedId) => handleSelfMessage({
    body,
    type: 'chat',
    fromMe: true,
    hasQuotedMsg: true,
    async getQuotedMessageId() {
      return quotedId;
    },
    async getChat() {
      return { id: owner };
    },
  }, deps);
  return {
    deps,
    env,
    queue,
    operator,
    transport,
    pacer,
    blockLogPath,
    lastPoll,
    lastPollId,
    vote,
    type,
    replyTo,
  };
}

function waDeps(h) {
  return {
    transport: h.transport,
    pacer: h.pacer,
    recentContext: null,
    env: h.env,
    maskClient: createStubJevlikeClient(),
    llmReview: {
      enabled: true,
      apiUrl: 'http://llm.test/v1',
      fetchImpl: scamLlmFetch({ action: 'block', strong: true, confidence: 0.95, reason: 'listed_host' }),
      sleep: async () => {},
    },
    operator: h.operator,
    reviewQueue: h.queue,
  };
}

describe('tap-only clear open reviews', () => {
  it('hitting REVIEW_QUEUE_MAX_OPEN sends the warning then the clear-reviews poll without adding a queue row', async (t) => {
    const h = makeHarness(t, { cards: 2 });
    assert.equal(h.queue.reviewQueueFull(), true);
    const result = await handleWaMessage(suspiciousMessage('m-overflow'), waDeps(h));
    assert.equal(result.deferred, true);

    const warning = h.transport.sent.find(
      (item) => item.kind === 'text' && item.text === prefixBotMessage(REVIEW_QUEUE_FULL_TEXT),
    );
    assert.ok(warning, 'queue-full warning must be sent');
    const warningIndex = h.transport.sent.indexOf(warning);
    const poll = h.transport.sent[warningIndex + 1];
    assert.equal(poll?.kind, 'poll');
    assert.equal(poll.name, prefixBotMessage(CLEAR_REVIEWS_POLL_NAME));
    assert.deepEqual(poll.options, CLEAR_REVIEWS_OPTIONS.map((option) => option.label));
    assert.equal(h.queue.openReviewCount(), 2);
    assert.deepEqual(h.queue.findOpenReview().map((item) => item.pollId), ['card-1', 'card-2']);
    assert.equal(h.queue.findOpenByMessageId('m-overflow'), null);
    assert.deepEqual(h.transport.writes, []);
  });

  it('keeps one active clear poll through a queue-full burst and offers it again after returning to the menu', async (t) => {
    const h = makeHarness(t, { cards: 2 });
    await handleWaMessage(suspiciousMessage('m-burst-1'), waDeps(h));
    await handleWaMessage(suspiciousMessage('m-burst-2'), waDeps(h));
    const warnings = h.transport.sent.filter(
      (item) => item.kind === 'text' && item.text === prefixBotMessage(REVIEW_QUEUE_FULL_TEXT),
    );
    assert.equal(warnings.length, 2, 'both queue-full messages still get the safety warning');
    const clearPolls = h.transport.sent.filter(
      (item) => item.kind === 'poll' && item.name === prefixBotMessage(CLEAR_REVIEWS_POLL_NAME),
    );
    assert.equal(clearPolls.length, 1, 'a burst must not expire the active clear poll');
    const activePollId = clearPolls[0].id;

    await h.vote('全部唔處理（清走舊提示卡）', activePollId);
    const replies = h.transport.sent.map((item) => item.text).filter(Boolean);
    assert.ok(replies.includes(prefixBotMessage('已一次過清走 2 張舊提示卡。冇封鎖，亦冇收埋任何對話。')));
    assert.equal(replies.includes(prefixBotMessage(EXPIRED_MENU_POLL_TEXT)), false);
    assert.equal(h.queue.openReviewCount(), 0);
    assert.deepEqual(h.transport.writes, []);

    const h2 = makeHarness(t, { cards: 2 });
    await handleWaMessage(suspiciousMessage('m-cancel-1'), waDeps(h2));
    const firstPoll = h2.lastPoll();
    assert.equal(firstPoll.name, prefixBotMessage(CLEAR_REVIEWS_POLL_NAME));
    await h2.vote('唔清，返選單', firstPoll.id);
    assert.equal(h2.lastPoll().name, prefixBotMessage(MENU_POLL_NAME));
    assert.equal(h2.queue.openReviewCount(), 2);

    const beforeFresh = h2.transport.sent.length;
    await handleWaMessage(suspiciousMessage('m-cancel-2'), waDeps(h2));
    const freshSent = h2.transport.sent.slice(beforeFresh);
    assert.ok(freshSent.some(
      (item) => item.kind === 'text' && item.text === prefixBotMessage(REVIEW_QUEUE_FULL_TEXT),
    ));
    const freshPolls = freshSent.filter(
      (item) => item.kind === 'poll' && item.name === prefixBotMessage(CLEAR_REVIEWS_POLL_NAME),
    );
    assert.equal(freshPolls.length, 1);
    assert.notEqual(freshPolls[0].id, firstPoll.id);
  });

  it('shows the clear option in the primary menu only when full and in 更多功能 only when cards are open', () => {
    const labels = (page) => page.options.map((option) => option.label);
    const operator = { mode: () => 'guided', paused: () => false, needsSetup: () => false };
    const normal = buildMenuPage({ operator, openReviews: 2, queueFull: false });
    assert.equal(labels(normal).includes(CLEAR_REVIEWS_MENU_OPTION.label), false);
    const full = buildMenuPage({ operator, openReviews: 2, queueFull: true });
    const fullLabels = labels(full);
    assert.ok(fullLabels.includes(CLEAR_REVIEWS_MENU_OPTION.label));
    assert.equal(
      fullLabels.indexOf(CLEAR_REVIEWS_MENU_OPTION.label),
      fullLabels.indexOf(MORE_MENU_OPTION.label) - 1,
    );

    assert.deepEqual(buildMoreMenuPage({ openReviews: 0 }), MENU_PAGES.more);
    assert.equal(labels(MENU_PAGES.more).includes(CLEAR_REVIEWS_MENU_OPTION.label), false);
    const moreLabels = labels(buildMoreMenuPage({ openReviews: 1 }));
    assert.ok(moreLabels.includes(CLEAR_REVIEWS_MENU_OPTION.label));
    assert.equal(
      moreLabels.indexOf(CLEAR_REVIEWS_MENU_OPTION.label),
      moreLabels.indexOf('返選單') - 1,
    );
  });

  it('sendMenuPoll reflects queue state and stays best-effort when queue reads throw', async () => {
    const transport = makeTransport(owner);
    const operator = {};
    let openReviews = 2;
    let queueFull = true;
    const queue = {
      findOpenReview() {
        return Array.from({ length: openReviews }, (_, i) => ({ pollId: `p-${i}` }));
      },
      reviewQueueFull() {
        return queueFull;
      },
    };

    await sendMenuPoll(transport, undefined, operator, { reviewQueue: queue });
    assert.ok(transport.sent.at(-1).options.includes(CLEAR_REVIEWS_MENU_OPTION.label));
    queueFull = false;
    await sendMenuPoll(transport, undefined, operator, { reviewQueue: queue });
    assert.equal(transport.sent.at(-1).options.includes(CLEAR_REVIEWS_MENU_OPTION.label), false);
    await sendMenuPoll(transport, MENU_PAGES.more, operator, { reviewQueue: queue });
    assert.ok(transport.sent.at(-1).options.includes(CLEAR_REVIEWS_MENU_OPTION.label));
    openReviews = 0;
    await sendMenuPoll(transport, MENU_PAGES.more, operator, { reviewQueue: queue });
    assert.equal(transport.sent.at(-1).options.includes(CLEAR_REVIEWS_MENU_OPTION.label), false);

    for (const badQueue of [
      {
        findOpenReview() { throw new Error('queue unreadable'); },
        reviewQueueFull() { return true; },
      },
      {
        findOpenReview() { return [{ pollId: 'p-0' }]; },
        reviewQueueFull() { throw new Error('queue unreadable'); },
      },
    ]) {
      const before = transport.sent.length;
      await sendMenuPoll(transport, undefined, operator, { reviewQueue: badQueue });
      assert.equal(transport.sent.length, before + 1);
      assert.equal(transport.sent.at(-1).kind, 'poll');
      assert.equal(transport.sent.at(-1).name, prefixBotMessage(MENU_POLL_NAME));
      assert.equal(transport.sent.at(-1).options.includes(CLEAR_REVIEWS_MENU_OPTION.label), false);
    }
  });

  it('cancel option leaves every open card untouched', async (t) => {
    const h = makeHarness(t, { cards: 2 });
    await h.type('選單');
    await h.vote(MORE_MENU_OPTION.label);
    assert.equal(h.lastPoll().name, prefixBotMessage(MORE_MENU_POLL_NAME));
    assert.ok(h.lastPoll().options.includes(CLEAR_REVIEWS_MENU_OPTION.label));

    await h.vote(CLEAR_REVIEWS_MENU_OPTION.label);
    assert.equal(h.lastPoll().name, prefixBotMessage(CLEAR_REVIEWS_POLL_NAME));
    assert.deepEqual(h.lastPoll().options, ['唔清，返選單', '全部唔處理（清走舊提示卡）']);

    await h.vote('唔清，返選單');
    assert.equal(h.lastPoll().name, prefixBotMessage(MENU_POLL_NAME));
    assert.equal(h.queue.openReviewCount(), 2);
    for (const id of ['card-1', 'card-2', 'rem-1']) {
      assert.equal(h.queue.get(id).resolved, false);
      assert.equal(h.queue.get(id).voidReason, undefined);
    }
    assert.deepEqual(h.transport.writes, []);
  });

  it('reports no change when clearing with no open cards', async (t) => {
    const h = makeHarness(t, { cards: 0 });
    await sendMenuPoll(h.transport, MENU_PAGES.clear_reviews, h.operator, h.deps);
    const confirmPollId = h.lastPollId();
    assert.equal(h.lastPoll().name, prefixBotMessage(CLEAR_REVIEWS_POLL_NAME));
    await h.vote('全部唔處理（清走舊提示卡）', confirmPollId);
    assert.equal(h.transport.sent.at(-2).text, prefixBotMessage('而家冇未處理嘅舊提示卡，冇改動。'));
    assert.equal(h.lastPoll().name, prefixBotMessage(MENU_POLL_NAME));

    await h.type('選單');
    await h.vote(CLEAR_REVIEWS_MENU_OPTION.label);
    assert.equal(h.transport.sent.at(-2).text, prefixBotMessage('而家冇未處理嘅舊提示卡，冇改動。'));
    assert.equal(h.lastPoll().name, prefixBotMessage(MENU_POLL_NAME));
    assert.equal(h.queue.openReviewCount(), 0);
    assert.deepEqual(h.transport.writes, []);
  });

  it('confirm clears all open cards with zero WhatsApp writes and lets a fresh card be created', async (t) => {
    const h = makeHarness(t, { cards: 2 });
    await h.type('選單');
    await h.vote(MORE_MENU_OPTION.label);
    await h.vote(CLEAR_REVIEWS_MENU_OPTION.label);
    const confirmPollId = h.lastPollId();
    assert.equal(h.lastPoll().name, prefixBotMessage(CLEAR_REVIEWS_POLL_NAME));

    await h.vote('全部唔處理（清走舊提示卡）', confirmPollId);
    const confirmation = h.transport.sent.at(-2);
    assert.equal(confirmation.kind, 'text');
    assert.equal(confirmation.text, prefixBotMessage('已一次過清走 2 張舊提示卡。冇封鎖，亦冇收埋任何對話。'));
    assert.equal(h.lastPoll().name, prefixBotMessage(MENU_POLL_NAME));
    assert.equal(h.queue.openReviewCount(), 0);
    assert.deepEqual(h.queue.findOpenReview(), []);
    for (const id of ['card-1', 'card-2', 'rem-1']) {
      assert.equal(h.queue.get(id).resolved, true);
      assert.equal(h.queue.get(id).voidReason, 'bulk_cleared');
    }
    assert.deepEqual(h.transport.writes, []);
    assert.equal(fs.existsSync(h.blockLogPath), false);

    const beforeFresh = h.transport.sent.length;
    const fresh = await handleWaMessage(suspiciousMessage('m-fresh'), waDeps(h));
    assert.equal(fresh.deferred, true);
    assert.equal(h.queue.openReviewCount(), 1);
    assert.equal(h.queue.findOpenReview()[0].messageId, 'm-fresh');
    const freshSent = h.transport.sent.slice(beforeFresh);
    assert.equal(
      freshSent.some((item) => item.kind === 'text' && item.text === prefixBotMessage(REVIEW_QUEUE_FULL_TEXT)),
      false,
    );
    assert.ok(freshSent.some((item) => item.kind === 'poll' && /點處理/.test(item.name)));
    assert.deepEqual(h.transport.writes, []);
  });

  it('a later tap on a bulk-cleared card replies with the cleared notice and performs zero writes', async (t) => {
    const h = makeHarness(t, { cards: 2 });
    assert.equal(h.queue.clearOpenReviews(), 2);
    const sentBefore = h.transport.sent.length;
    await h.vote('封鎖同收埋對話', 'card-1');
    assert.equal(h.transport.sent.length, sentBefore + 1);
    assert.equal(h.transport.sent.at(-1).kind, 'text');
    assert.equal(h.transport.sent.at(-1).text, prefixBotMessage(CLEARED_POLL_TEXT));
    assert.equal(voidedPollText('bulk_cleared'), CLEARED_POLL_TEXT);
    assert.notEqual(CLEARED_POLL_TEXT, voidedPollText('edited'));

    const quotedBefore = h.transport.sent.length;
    await h.replyTo('封鎖同收埋對話', 'card-2');
    assert.equal(h.transport.sent.length, quotedBefore + 1);
    assert.equal(h.transport.sent.at(-1).text, prefixBotMessage(CLEARED_POLL_TEXT));
    assert.deepEqual(h.transport.writes, []);
    assert.equal(fs.existsSync(h.blockLogPath), false);
  });

  it('clear_reviews_confirm fails closed on a write failure and sends a retry notice', async (t) => {
    const h = makeHarness(t, { cards: 2 });
    await h.type('選單');
    await h.vote(MORE_MENU_OPTION.label);
    await h.vote(CLEAR_REVIEWS_MENU_OPTION.label);
    const confirmPollId = h.lastPollId();

    const originalOpen = fs.openSync;
    fs.openSync = (target, ...rest) => {
      if (typeof target === 'string' && path.resolve(target) === path.resolve(h.queue.path)) {
        throw Object.assign(new Error('EBUSY: injected clear write failure'), { code: 'EBUSY' });
      }
      return originalOpen.call(fs, target, ...rest);
    };
    const sentBefore = h.transport.sent.length;
    try {
      await h.vote('全部唔處理（清走舊提示卡）', confirmPollId);
    } finally {
      fs.openSync = originalOpen;
    }
    assert.equal(h.transport.sent.length, sentBefore + 1);
    const reply = h.transport.sent.at(-1);
    assert.equal(reply.kind, 'text');
    assert.equal(reply.text, prefixBotMessage('我記唔低呢次清除，所以冇改動。請遲啲再試。'));
    assert.doesNotMatch(reply.text, /已一次過清走/);
    assert.equal(h.queue.openReviewCount(), 2);
    for (const id of ['card-1', 'card-2']) {
      assert.equal(h.queue.get(id).resolved, false);
      assert.equal(h.queue.get(id).voidReason, undefined);
    }
    assert.deepEqual(h.transport.writes, []);
  });

  it('rejects expired, forwarded, and non-self clear votes without clearing', async (t) => {
    const h = makeHarness(t, { cards: 2 });
    await h.type('選單');
    await h.vote(MORE_MENU_OPTION.label);
    await h.vote(CLEAR_REVIEWS_MENU_OPTION.label);
    const clearPollId = h.lastPollId();

    const sentBefore = h.transport.sent.length;
    await handleVoteUpdate({
      voter: owner,
      chatId: owner,
      parentMessageId: clearPollId,
      selectedOptions: ['全部唔處理（清走舊提示卡）'],
      isForwarded: true,
    }, h.deps);
    await handleVoteUpdate({
      voter: owner,
      chatId: 'stranger@c.us',
      parentMessageId: clearPollId,
      selectedOptions: ['全部唔處理（清走舊提示卡）'],
    }, h.deps);
    await handleVoteUpdate({
      voter: 'stranger@c.us',
      parentMessageId: clearPollId,
      selectedOptions: ['全部唔處理（清走舊提示卡）'],
    }, h.deps);
    assert.equal(h.transport.sent.length, sentBefore);
    assert.equal(h.queue.openReviewCount(), 2);

    await h.type('選單');
    assert.equal(h.lastPoll().name, prefixBotMessage(MENU_POLL_NAME));
    const expiredBefore = h.transport.sent.length;
    await handleVoteUpdate({
      voter: owner,
      chatId: owner,
      parentMessageId: clearPollId,
      selectedOptions: ['全部唔處理（清走舊提示卡）'],
    }, h.deps);
    assert.equal(h.transport.sent.length, expiredBefore + 1);
    assert.equal(h.transport.sent.at(-1).text, prefixBotMessage(EXPIRED_MENU_POLL_TEXT));
    assert.equal(h.queue.openReviewCount(), 2);
    assert.deepEqual(h.transport.writes, []);
  });
});
