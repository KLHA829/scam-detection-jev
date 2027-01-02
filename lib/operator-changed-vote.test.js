'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { miniOperator, waitFor } = require('../test/support/mini-operator');
const { createOperatorState } = require('./store/operator-mode');
const { createReviewQueue } = require('./store/review-queue');
const { createActionPacer } = require('./core/action-pacer');
const { handleVoteUpdate, routeVote } = {
  ...require('./operator/handlers'),
  ...require('./operator/self-chat'),
};

const STRANGER = '85261110001@c.us';
const SAVED_CLINIC = '85261110002@c.us';
const SCAM_LINK = '你有一份速遞未清關，請即補交手續費 https://malicious-block-test.invalid/pay';

function texts(bot, since) {
  const all = bot.actions();
  return all.slice(0, all.length - since)
    .filter((a) => a.op === 'sendText')
    .map((a) => a.text)
    .reverse();
}

describe('corrected single-choice poll votes', () => {
  it('offers a fresh unblock poll when the owner corrects 保持封鎖 to 解除封鎖', async (t) => {
    const bot = await miniOperator(t, { env: { OPERATOR_MODE: '' } });
    await waitFor(() => bot.operator.pendingSetupPollId(), 'setup');
    await bot.tap(bot.lastPoll(), '每次問我先');
    await bot.inbound(STRANGER, SCAM_LINK);
    await bot.tap(bot.lastPoll(), '封鎖同收埋對話');
    const blocked = () => bot.mini.snapshot().contacts.find((c) => c.id === STRANGER).blocked;
    assert.equal(blocked(), true);
    const undo = bot.actions().find((a) => a.op === 'sendPoll' && a.options.includes('解除封鎖'));
    assert.ok(undo, 'the bot offers an unblock poll');

    await bot.tap(undo, '保持封鎖');
    const before = bot.actions().length;
    await bot.tap(undo, '解除封鎖');
    const freshUndo = bot.actions().slice(0, bot.actions().length - before)
      .find((a) => a.op === 'sendPoll' && a.options.includes('解除封鎖'));
    assert.ok(freshUndo, 'a corrected vote must ask again with a fresh unblock poll');
    assert.equal(blocked(), true, 'must not unblock directly from an already-resolved poll');

    await bot.tap(freshUndo, '解除封鎖');
    assert.equal(blocked(), false);
  });

  it('switches from 幫我自動處理 to 每次問我先 on a corrected setup vote, while keeping the reverse ignored', async (t) => {
    const bot = await miniOperator(t, { env: { OPERATOR_MODE: '' } });
    await waitFor(() => bot.operator.pendingSetupPollId(), 'setup');
    const setup = bot.lastPoll();
    await bot.tap(setup, '幫我自動處理');
    assert.equal(bot.operator.mode(), 'auto');

    await bot.tap(setup, '每次問我先');
    assert.equal(bot.operator.mode(), 'guided');
    await bot.inbound(STRANGER, SCAM_LINK);
    const blocked = bot.actions().filter((a) => a.op === 'blockContact').map((a) => a.id);
    assert.deepEqual(blocked, []);

    // Moving from guided back to auto on an answered poll stays ignored.
    assert.deepEqual(
      routeVote({ parentMessageId: setup.id, selectedOptions: ['幫我自動處理'] }, {
        operator: bot.operator,
        queue: bot.queue,
      }),
      { kind: 'ignore' },
    );
  });

  it('explains that nobody was blocked when correcting 唔處理 to 封鎖 on a settled review card', async (t) => {
    const bot = await miniOperator(t, { env: { OPERATOR_MODE: '' } });
    await waitFor(() => bot.operator.pendingSetupPollId(), 'setup');
    await bot.tap(bot.lastPoll(), '每次問我先');
    await bot.inbound(STRANGER, SCAM_LINK);
    const card = bot.lastPoll();
    await bot.tap(card, '唔處理');
    const before = bot.actions().length;
    await bot.tap(card, '封鎖同收埋對話');
    const replies = texts(bot, before);
    const done = bot.actions().some((a) => a.op === 'blockContact' && a.id === STRANGER);
    assert.equal(done, false, 'a settled card must never block retroactively');
    assert.ok(replies.some((text) => /唔處理/.test(text) && /冇封鎖/.test(text) && /WhatsApp/.test(text)),
      `expected clear explanation, got ${JSON.stringify(replies)}`);
  });

  it('honours a vote corrected before the bot restarted without blocking the saved contact', async (t) => {
    const bot = await miniOperator(t);
    await bot.inbound(SAVED_CLINIC, SCAM_LINK);
    const card = bot.lastPoll();
    assert.ok(card.options.includes('封鎖同收埋對話'));
    const seq = () => Number(bot.cursor().split(':')[1]);
    const voted = seq() + 2;
    await bot.stop();
    bot.mini.votePoll({ pollId: card.id, selectedOptions: ['封鎖同收埋對話'] });
    bot.mini.votePoll({ pollId: card.id, selectedOptions: ['唔處理'] });
    await bot.start();
    await waitFor(() => seq() >= voted, 'both votes to be handled');
    const clinic = bot.mini.snapshot().contacts.find((c) => c.id === SAVED_CLINIC);
    assert.equal(Boolean(clinic.blocked), false, 'the saved contact must not be blocked after correction');
  });

  it('applies the final choice deterministically across triple-tap corrections before any write starts', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vote-triple-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const owner = '85290000000@c.us';
    const queue = createReviewQueue({ filePath: path.join(dir, 'queue.json') });
    queue.setAccount(owner);
    queue.add({
      pollId: 'card-1',
      accountId: owner,
      chatId: SAVED_CLINIC,
      digits: '85261110002',
      messageId: 'm1',
      resolved: false,
      createdAt: new Date().toISOString(),
    });
    const operator = createOperatorState({ env: {}, filePath: path.join(dir, 'mode.json') });
    operator.setAccount(owner);
    operator.choose('guided');

    let releaseChat;
    let chatEntered;
    const chatStarted = new Promise((resolve) => { chatEntered = resolve; });
    const chatGate = new Promise((resolve) => { releaseChat = resolve; });
    const sent = [];
    const writes = [];
    let firstChat = true;
    const transport = {
      getSelfWid: () => owner,
      isSelfChatId: async (id) => id === owner,
      getChat: async (id) => {
        if (firstChat) {
          firstChat = false;
          chatEntered();
          await chatGate;
        }
        return { id: { _serialized: id } };
      },
      getChatContact: async () => ({ id: { _serialized: SAVED_CLINIC }, isMyContact: true, name: 'Clinic' }),
      blockContact: async () => { writes.push('blockContact'); return true; },
      saveContactName: async () => { writes.push('saveContactName'); return true; },
      muteChat: async () => { writes.push('muteChat'); return true; },
      archiveChat: async () => { writes.push('archiveChat'); return true; },
      sendText: async (_to, text) => { sent.push(text); return { id: `t-${sent.length}` }; },
    };
    const deps = {
      transport,
      operator,
      reviewQueue: queue,
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      env: { WA_ACTION_GAP_MS: '0' },
    };
    const vote = (label) => handleVoteUpdate({
      chatId: owner,
      voter: owner,
      parentMessageId: 'card-1',
      selectedOptions: [label],
    }, deps);

    const first = vote('封鎖同收埋對話');
    await chatStarted;
    const second = vote('唔處理');
    const third = vote('收埋對話（唔封鎖）');
    releaseChat();
    await Promise.all([first, second, third]);

    assert.deepEqual(writes, ['archiveChat']);
    assert.equal(queue.get('card-1').guidedAction.choice, 'archive');
    assert.ok(sent.some((text) => /已收埋對話/.test(text)), JSON.stringify(sent));
  });
});
