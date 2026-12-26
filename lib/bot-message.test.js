'use strict';

require('../scripts/block-log-test-setup');

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createActionPacer } = require('./core/action-pacer');
const {
  BOT_PREFIX,
  MAX_POLL_NAME_LENGTH,
  stripBotPrefix,
  prefixBotMessage,
  prefixBotPollName,
  prefixBotPoll,
  sendBotText,
  sendBotPoll,
} = require('./core/bot-message');
const { createOperatorState } = require('./store/operator-mode');
const { createReviewQueue } = require('./store/review-queue');
const { handleSelfMessage, handleVoteUpdate, sendSetupPoll } = require('./operator/handlers');
const { parseOperatorCommand, shouldProcessSelfMessageBody } = require('./operator/commands');
const {
  MENU_POLL_NAME,
  parseReviewChoice,
  parseSetupChoice,
  parseMenuChoice,
} = require('./core/review-prompt');
const { routeSelfText, routeVote } = require('./operator/self-chat');

describe('bot self-chat prefix helper', () => {
  it('prefixes once and never double-prefixes', () => {
    assert.equal(BOT_PREFIX, '🤖 ');
    assert.equal(prefixBotMessage('你好'), '🤖 你好');
    assert.equal(prefixBotMessage('🤖 你好'), '🤖 你好');
    assert.equal(prefixBotMessage(prefixBotMessage('你好')), '🤖 你好');
    assert.equal(prefixBotMessage('🤖🤖 你好'), '🤖 你好');
    assert.equal(prefixBotMessage('🤖 \uFE0F 你好'), '🤖 你好');
    assert.equal(prefixBotMessage(''), '🤖 ');
    assert.equal(stripBotPrefix('🤖 你好'), '你好');
    assert.equal(stripBotPrefix('🤖 🤖 你好'), '你好');
    assert.equal(stripBotPrefix('你好'), '你好');
  });

  it('prefixes poll titles within the WhatsApp poll question limit and leaves options alone', () => {
    const long = `要唔要解除封鎖 ${'陳'.repeat(300)}？`;
    const prefixed = prefixBotPollName(long);
    assert.ok(prefixed.startsWith(BOT_PREFIX));
    assert.ok(prefixed.length <= MAX_POLL_NAME_LENGTH);
    const clippedCjk = prefixBotPollName('陳'.repeat(300));
    assert.equal(clippedCjk, `${BOT_PREFIX}${'陳'.repeat(MAX_POLL_NAME_LENGTH - BOT_PREFIX.length)}`);
    assert.ok(clippedCjk.length <= MAX_POLL_NAME_LENGTH);
    const clippedEmoji = prefixBotPollName(`${'a'.repeat(251)}😀😀`);
    assert.equal(clippedEmoji, `${BOT_PREFIX}${'a'.repeat(251)}`);
    assert.ok(clippedEmoji.length <= MAX_POLL_NAME_LENGTH);
    assert.equal(prefixBotPollName('想解除封鎖邊個？'), '🤖 想解除封鎖邊個？');
    const poll = {
      name: '想解除封鎖邊個？',
      options: ['阿明', '唔使喇'],
      allowMultipleAnswers: false,
    };
    const sent = prefixBotPoll(poll);
    assert.notEqual(sent, poll);
    assert.deepEqual(sent, {
      name: '🤖 想解除封鎖邊個？',
      options: ['阿明', '唔使喇'],
      allowMultipleAnswers: false,
    });
    assert.equal(poll.name, '想解除封鎖邊個？');
    assert.deepEqual(prefixBotPoll({ name: '🤖 已加' }).name, '🤖 已加');
    assert.equal(prefixBotPoll(null), null);
    assert.deepEqual(prefixBotPoll({ options: ['a', 'b'] }), { options: ['a', 'b'] });
  });

  it('sends prefixed text and polls through the transport', async () => {
    const calls = [];
    const transport = {
      async sendText(to, text) { calls.push(['text', to, text]); return 'text-id'; },
      async sendPoll(to, poll) { calls.push(['poll', to, poll]); return 'poll-id'; },
    };
    assert.equal(await sendBotText(transport, 'me@c.us', '提示'), 'text-id');
    assert.equal(await sendBotPoll(transport, 'me@c.us', { name: '揀一個', options: ['甲', '乙'] }), 'poll-id');
    assert.deepEqual(calls, [
      ['text', 'me@c.us', '🤖 提示'],
      ['poll', 'me@c.us', { name: '🤖 揀一個', options: ['甲', '乙'] }],
    ]);
  });
});

describe('bot prefix does not break self-chat parsing or matching', () => {
  it('accepts commands, menu text, and quoted choices copied with the robot prefix', () => {
    assert.deepEqual(parseOperatorCommand('🤖 解除 85291234567'), { kind: 'unblock', digits: '85291234567' });
    assert.equal(parseOperatorCommand('🤖 狀態').kind, 'status');
    assert.equal(shouldProcessSelfMessageBody('🤖 選單', false), true);
    assert.equal(shouldProcessSelfMessageBody('🤖 你好', false), false);
    assert.equal(parseMenuChoice('🤖 開選單求助（唔改設定）'), 'menu');
    assert.equal(parseReviewChoice('🤖 2 收埋先，唔封鎖'), 'archive');
    assert.equal(parseSetupChoice('🤖 每次問我先'), 'guided');
    const queue = createReviewQueue({ filePath: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bot-prefix-')), 'q.json') });
    queue.add({ pollId: 'poll-1', chatId: 'c@c.us', safeFirstReview: true, resolved: false });
    assert.deepEqual(routeSelfText({ body: '🤖 2', quotedId: 'poll-1', queue }), {
      kind: 'review', choice: 'archive', pollId: 'poll-1',
    });
    assert.deepEqual(routeSelfText({ body: '🤖 選單' }), { kind: 'menu' });
    const route = routeVote({
      selectedOptions: [{ name: '封鎖同收埋對話' }],
      parentMessage: { id: 'poll-1' },
    }, { queue });
    assert.equal(route.choice, 'block');
  });

  it('prefixes setup notices and menus, and does not echo-loop on the bot’s own messages', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-prefix-self-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const owner = '85260000000@c.us';
    const texts = [];
    const polls = [];
    const transport = {
      getSelfWid: () => owner,
      isSelfChatId: (id) => id === owner,
      async getChat(id) { return { id }; },
      async sendText(_wid, text) { texts.push(text); return { id: `text-${texts.length}` }; },
      async sendPoll(_wid, poll) {
        polls.push(poll);
        return { id: { _serialized: `poll-${polls.length}` } };
      },
    };
    const operator = createOperatorState({ env: {}, filePath: path.join(dir, 'mode.json') });
    const reviewQueue = createReviewQueue({ filePath: path.join(dir, 'queue.json') });
    const deps = { transport, operator, reviewQueue, pacer: createActionPacer({ env: {} }) };
    await sendSetupPoll(transport, operator);
    assert.ok(texts[0].startsWith(BOT_PREFIX));
    assert.equal(polls[0].name, prefixBotMessage('見到可疑訊息，你想我點做？'));
    assert.deepEqual(polls[0].options, ['每次問我先', '幫我自動處理', '開選單求助（唔改設定）']);

    const type = (body, quotedId) => handleSelfMessage({
      body,
      type: 'chat',
      fromMe: true,
      hasQuotedMsg: Boolean(quotedId),
      getQuotedMessageId: async () => quotedId,
      getChat: async () => ({ id: owner }),
    }, deps);

    const sentBeforeEcho = texts.length;
    const pollsBeforeEcho = polls.length;
    await type(texts[0]);
    await type(`🤖 ${MENU_POLL_NAME}`);
    await type(prefixBotMessage('我記唔低你嘅選擇，所以冇做任何嘢。請遲啲再試。'));
    assert.equal(texts.length, sentBeforeEcho, 'bot-authored text must not trigger replies');
    assert.equal(polls.length, pollsBeforeEcho, 'bot-authored text must not trigger menus');

    await type('選單');
    assert.equal(polls.length, pollsBeforeEcho + 1);
    assert.equal(polls.at(-1).name, prefixBotMessage(MENU_POLL_NAME));
    await handleVoteUpdate({
      voter: owner,
      chatId: owner,
      parentMessageId: 'poll-1',
      selectedOptions: ['每次問我先'],
    }, deps);
    assert.equal(operator.mode(), 'guided');

    const pollsAfterVote = polls.length;
    await type('🤖 選單');
    assert.equal(polls.length, pollsAfterVote + 1);
    assert.equal(polls.at(-1).name, prefixBotMessage(MENU_POLL_NAME));
  });
});
