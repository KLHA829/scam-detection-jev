'use strict';

const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createActionPacer } = require('./action-pacer');
const { createOperatorState } = require('./operator-mode');
const { createReviewQueue } = require('./review-queue');
const { sendSetupPoll, handleVoteUpdate, handleSelfMessage } = require('./operator-handlers');
const {
  MENU_POLL_NAME, MENU_PAGES, parseMenuChoice, parseReviewChoice, parseSetupChoice, parseUnblockChoice,
} = require('./review-prompt');

const owner = '85260000000@c.us';
const openMenu = '開選單求助（唔改設定）';
const urgentHelp = '求助（過咗數、畀咗驗證碼或唔肯定）';

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-help-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const operator = createOperatorState({ env: {}, filePath: path.join(dir, 'mode.json') });
  const reviewQueue = createReviewQueue({ filePath: path.join(dir, 'queue.json') });
  const polls = [];
  const texts = [];
  const transport = {
    getSelfWid: () => owner,
    isSelfChatId: (id) => id === owner,
    async sendPoll(wid, poll) {
      assert.equal(wid, owner);
      assert.equal(poll.allowMultipleAnswers, false);
      const id = `poll-${polls.length}`;
      polls.push({ ...poll, id });
      return { id };
    },
    async sendText(wid, text) {
      assert.equal(wid, owner);
      texts.push(text);
    },
  };
  const deps = { transport, operator, reviewQueue, pacer: createActionPacer({ env: {} }) };
  const setupId = await sendSetupPoll(transport, operator);
  const vote = (label, overrides) => handleVoteUpdate({
    voter: owner, chatId: owner, parentMessageId: polls.at(-1).id, selectedOptions: [label], ...overrides,
  }, deps);
  async function tap(label) {
    const before = polls.length;
    assert.ok(polls.at(-1).options.includes(label), `missing option ${label}`);
    await vote(label);
    assert.equal(polls.length, before + 1);
    return polls.at(-1);
  }
  const type = (body) => handleSelfMessage({
    body, type: 'chat', fromMe: true, getChat: async () => ({ id: owner }),
  }, deps);
  return { setupId, transport, operator, reviewQueue, polls, texts, vote, tap, type };
}

it('routes each menu label unambiguously, separately from setup and real actions', () => {
  for (const page of Object.values(MENU_PAGES)) {
    const labels = page.options.map((option) => option.label.normalize('NFKC'));
    assert.equal(new Set(labels).size, labels.length);
    for (const { label, id } of page.options) {
      assert.equal(parseMenuChoice(label), id);
      assert.equal(parseSetupChoice(label), null);
      assert.equal(parseReviewChoice(label), null);
      assert.equal(parseUnblockChoice(label), null);
    }
  }
});

it('opens Hong Kong help before setup without a prior alert, a model or a mode change', async (t) => {
  const { operator, reviewQueue, setupId, tap, vote, texts } = await setup(t);
  const before = operator.snapshot();
  assert.equal(parseSetupChoice(openMenu, true), null);
  assert.equal((await tap(openMenu)).name, MENU_POLL_NAME);
  const question = await tap(urgentHelp);
  assert.match(question.name, /唔好再過數.*驗證碼/);
  assert.match(question.name, /唔使打字/);
  assert.match(question.name, /唔好傳私人資料、密碼、驗證碼或者相/);
  assert.match(question.name, /緊急.*999/);
  assert.equal((await tap('返選單')).name, MENU_POLL_NAME);
  for (const [option, detail] of [
    ['我已經過咗數', /截停/],
    ['我畀咗銀行驗證碼', /銀行驗證碼/],
    ['有筆錢唔係我畀嘅', /唔係我/],
  ]) {
    await tap(urgentHelp);
    const answer = await tap(option);
    assert.match(answer.name, /^即刻.*銀行/);
    assert.match(answer.name, /卡背面/);
    assert.match(answer.name, /唔好打訊息/);
    assert.match(answer.name, detail);
    assert.match(answer.name, /保留.*紀錄.*警署報案/);
    assert.doesNotMatch(answer.name, /https?:|18222/);
    assert.equal((await tap('返選單')).name, MENU_POLL_NAME);
  }
  await tap(urgentHelp);
  const account = await tap('我畀咗 WhatsApp 驗證碼');
  assert.match(account.name, /打電話.*親友/);
  assert.match(account.name, /已連結裝置.*登出.*雙重認證/s);
  assert.match(account.name, /WhatsApp.*重新登入/);
  assert.match(account.name, /唔好.*驗證碼/);
  assert.doesNotMatch(account.name, /https?:|銀行卡/);
  await tap('再揀其他情況');
  const unsure = await tap('唔肯定，想問人');
  assert.match(unsure.name, /18222.*24 小時.*查詢/);
  assert.match(unsure.name, /就近警署報案/);
  assert.match(unsure.name, /緊急.*999/);
  assert.equal((await tap('返選單')).name, MENU_POLL_NAME);
  assert.equal(texts.length, 1, 'setup intro only');
  assert.deepEqual(reviewQueue.findOpenReview(), []);
  assert.deepEqual(reviewQueue.findOpenUnblock(), []);
  assert.deepEqual(operator.snapshot(), before);
  await vote('每次問我先', { parentMessageId: setupId });
  assert.equal(operator.awaitingChoice(), false);
  assert.equal(operator.mode(), 'guided');
});

it('returns to the menu from 點用 and typed help even with an unanswered setup poll', async (t) => {
  const { type, operator, texts, polls, tap } = await setup(t);
  await type('選單');
  assert.equal(polls.at(-1).name, MENU_POLL_NAME);
  await tap('點用');
  assert.match(texts.at(-1), /求助.*過咗數.*驗證碼/);
  assert.doesNotMatch(texts.at(-1), /打字指令/);
  for (const command of ['幫助', 'help']) {
    const count = polls.length;
    await type(command);
    assert.match(texts.at(-1), /打字指令/);
    assert.equal(polls.length, count + 1);
    assert.equal(polls.at(-1).name, MENU_POLL_NAME);
    assert.ok(polls.at(-1).options.includes(urgentHelp));
  }
  assert.equal(operator.awaitingChoice(), true);
});

it('still shows help choices if the guide text fails, with advice when only text works', async (t) => {
  const { type, transport, texts, polls, tap } = await setup(t);
  await tap(openMenu);
  const sendText = transport.sendText;
  transport.sendText = async () => { throw new Error('text unavailable'); };
  await tap('點用');
  assert.ok(polls.at(-1).options.includes(urgentHelp));
  transport.sendText = sendText;
  transport.sendPoll = async () => { throw new Error('poll unavailable'); };
  await type('選單');
  assert.match(texts.at(-1), /銀行.*重新登入.*18222/s);
});

it('keeps help votes separate from live review and unblock decisions', async (t) => {
  const { vote, tap, reviewQueue, polls, operator } = await setup(t);
  reviewQueue.add({ pollId: 'review', chatId: '1@c.us', resolved: false });
  reviewQueue.add({ kind: 'unblock', pollId: 'undo', chatId: '2@c.us', resolved: false });
  await tap(openMenu);
  const before = polls.length;
  for (const invalid of [
    { voter: 'other@c.us' }, { chatId: 'other@c.us' }, { isForwarded: true },
    { parentMessageId: 'review' }, { parentMessageId: 'undo' },
    { selectedOptions: [urgentHelp, '改處理方式'] }, { selectedOptions: [] },
  ]) await vote(urgentHelp, invalid);
  assert.equal(polls.length, before);
  await tap(urgentHelp);
  await tap('我已經過咗數');
  await tap('返選單');
  assert.equal(reviewQueue.get('review').resolved, false);
  assert.equal(reviewQueue.get('undo').resolved, false);
  assert.equal(operator.awaitingChoice(), true);
});

it('gives local text advice if the help poll or its result cannot be sent', async (t) => {
  const { transport, vote, tap, texts, operator } = await setup(t);
  await tap(openMenu);
  const send = transport.sendPoll;
  transport.sendPoll = async () => { throw new Error('poll unavailable'); };
  await vote(urgentHelp);
  assert.match(texts.at(-1), /卡背面/);
  assert.match(texts.at(-1), /18222.*查詢/);
  assert.match(texts.at(-1), /警署報案/);
  assert.match(texts.at(-1), /緊急.*999/);
  transport.sendPoll = send;
  await tap(urgentHelp);
  transport.sendPoll = async () => ({});
  await vote('我畀咗銀行驗證碼');
  assert.match(texts.at(-1), /^即刻.*銀行/);
  assert.match(texts.at(-1), /選單/);
  assert.equal(operator.awaitingChoice(), true);
});
