'use strict';

const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createActionPacer } = require('./core/action-pacer');
const { createOperatorState } = require('./store/operator-mode');
const { createReviewQueue } = require('./store/review-queue');
const { sendSetupPoll, sendMenuPoll, handleVoteUpdate, handleSelfMessage } = require('./operator/handlers');
const { prefixBotMessage } = require('./core/bot-message');
const {
  MENU_POLL_NAME,
  MORE_MENU_OPTION,
  MORE_MENU_POLL_NAME,
  MORE_MENU_OPTIONS,
  MENU_OPTIONS,
  MENU_PAGES,
  SETUP_POLL_NAME,
  buildMenuPage,
  parseMenuChoice,
  parseReviewChoice,
  parseSetupChoice,
  parseUnblockChoice,
} = require('./core/review-prompt');

const owner = '85260000000@c.us';
const openMenu = '開選單求助（唔改設定）';
const urgentHelp = '求助（過咗數、畀咗驗證碼或唔肯定）';
const practice = '防騙練習（假例子）';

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
  assert.equal((await tap(openMenu)).name, prefixBotMessage(MENU_POLL_NAME));
  const question = await tap(urgentHelp);
  assert.match(question.name, /唔好再過數.*驗證碼/);
  assert.match(question.name, /唔使打字/);
  assert.match(question.name, /唔好傳私人資料、密碼、驗證碼或者相/);
  assert.match(question.name, /緊急.*999/);
  assert.equal((await tap('返選單')).name, prefixBotMessage(MENU_POLL_NAME));
  for (const [option, detail] of [
    ['我已經過咗數', /截停/],
    ['我畀咗銀行驗證碼', /銀行驗證碼/],
    ['有筆錢唔係我畀嘅', /唔係我/],
  ]) {
    await tap(urgentHelp);
    const answer = await tap(option);
    assert.match(answer.name, /^🤖 即刻.*銀行/);
    assert.match(answer.name, /卡背面/);
    assert.match(answer.name, /唔好打訊息/);
    assert.match(answer.name, detail);
    assert.match(answer.name, /保留.*紀錄.*警署報案/);
    assert.doesNotMatch(answer.name, /https?:|18222/);
    assert.equal((await tap('返選單')).name, prefixBotMessage(MENU_POLL_NAME));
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
  assert.equal((await tap('返選單')).name, prefixBotMessage(MENU_POLL_NAME));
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
  for (const command of ['選單', 'ｍｅｎｕ', '求助', '點用']) {
    const count = polls.length;
    await type(command);
    assert.equal(polls.length, count + 1);
    assert.equal(polls.at(-1).name, prefixBotMessage(MENU_POLL_NAME));
  }
  await tap(MORE_MENU_OPTION.label);
  await tap('點用');
  assert.match(texts.at(-1), /求助.*過咗數.*驗證碼/);
  assert.match(texts.at(-1), /直接打「選單」/);
  assert.doesNotMatch(texts.at(-1), /打字指令/);
  for (const command of ['幫助', 'help', '　ＨＥＬＰ　']) {
    const count = polls.length;
    await type(command);
    assert.match(texts.at(-1), /打字指令/);
    assert.equal(polls.length, count + 1);
    assert.equal(polls.at(-1).name, prefixBotMessage(MENU_POLL_NAME));
    assert.ok(polls.at(-1).options.includes(urgentHelp));
  }
  assert.equal(operator.awaitingChoice(), true);
});

it('still shows help choices if the guide text fails, with advice when only text works', async (t) => {
  const { type, transport, texts, polls, tap } = await setup(t);
  await tap(openMenu);
  const sendText = transport.sendText;
  transport.sendText = async () => { throw new Error('text unavailable'); };
  await tap(MORE_MENU_OPTION.label);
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
  assert.match(texts.at(-1), /^🤖 即刻.*銀行/);
  assert.match(texts.at(-1), /選單/);
  assert.equal(operator.awaitingChoice(), true);
});

it('teaches independent verification with fictional choices alongside real pending cases', async (t) => {
  const { operator, reviewQueue, polls, tap, texts } = await setup(t);
  await tap('幫我自動處理');
  reviewQueue.add({ pollId: 'live', chatId: '85261112222@c.us', resolved: false });
  reviewQueue.add({ kind: 'unblock', pollId: 'undo', chatId: '85263334444@c.us', resolved: false });
  const state = () => [operator.path, reviewQueue.path].map((file) => fs.readFileSync(file, 'utf8'));
  const before = state();
  const textCount = texts.length;
  const start = polls.length;
  await tap(MORE_MENU_OPTION.label);
  const example = await tap(practice);
  assert.match(example.name, /唔使真係打電話/);
  assert.match(example.name, /唔會改設定/);
  assert.match(example.name, /新號碼.*阿女.*過數/);
  assert.match(example.name, /邊個號碼/);
  assert.equal((await tap('返選單')).name, prefixBotMessage(MENU_POLL_NAME));
  for (const [answer, explanation] of [
    ['訊息入面嘅新號碼', /新號碼.*騙徒/],
    ['我平時打畀阿女嘅舊號碼', /啱喇/],
    ['冇舊號碼，點算？', /信得過.*當面/],
  ]) {
    await tap(MORE_MENU_OPTION.label);
    await tap(practice);
    const feedback = await tap(answer);
    assert.match(feedback.name, explanation);
    assert.match(feedback.name, /唔好過數/);
    if (answer !== '冇舊號碼，點算？') {
      assert.match(feedback.name, /原本儲低.*係咪你叫我過數/);
    }
    assert.ok(feedback.options.includes('再練一次'));
    assert.equal((await tap('返選單')).name, prefixBotMessage(MENU_POLL_NAME));
  }
  for (const { name, options } of polls.slice(start)) {
    if (name === prefixBotMessage(MENU_POLL_NAME)) continue;
    if (name === prefixBotMessage(MORE_MENU_POLL_NAME)) continue;
    assert.ok(name.startsWith(prefixBotMessage(practice)));
    assert.doesNotMatch([name, ...options].join('\n'), /https?:|www\.|\d|@/i);
    assert.ok(options.includes('返選單'));
  }
  assert.deepEqual(state(), before);
  assert.equal(texts.length, textCount);
});

it('keeps a failed practice poll fictional and gives the safe answer locally', async (t) => {
  const { transport, tap, vote, texts, operator } = await setup(t);
  await tap(openMenu);
  await tap(MORE_MENU_OPTION.label);
  transport.sendPoll = async () => ({});
  await vote(practice);
  const fallback = texts.at(-1);
  assert.ok(fallback.startsWith(prefixBotMessage(practice)));
  assert.match(fallback, /原本儲低.*係咪你叫我過數/);
  assert.match(fallback, /選單/);
  assert.doesNotMatch(fallback, /https?:|www\.|\d|@/i);
  assert.equal(operator.awaitingChoice(), true);
});


it('expires old menu polls and rejects expired review polls with a calm notice', async (t) => {
  const { operator, reviewQueue, polls, texts, vote, tap } = await setup(t);
  await tap(openMenu);
  const oldMenuPoll = polls.at(-1).id;
  await tap(MORE_MENU_OPTION.label);
  await tap('點用');
  const pollsBefore = polls.length;
  await vote('幫人解除封鎖', { parentMessageId: oldMenuPoll });
  assert.equal(polls.length, pollsBefore);
  assert.match(texts.at(-1), /選單已經過期.*打「選單」/);
  assert.deepEqual(reviewQueue.findOpenUnblock(), []);

  await vote('封鎖同收埋對話', { parentMessageId: 'ancient-review-poll' });
  assert.match(texts.at(-1), /問卷已經過期.*冇改任何嘢/);
  assert.deepEqual(reviewQueue.findOpenReview(), []);
  assert.equal(operator.awaitingChoice(), true);
});

it('builds a context-aware slim primary menu with 3–5 top-level options', async (t) => {
  const { operator } = await setup(t);
  const labels = (page) => page.options.map((option) => option.label);
  const base = [urgentHelp, '睇檢查狀態'];
  const more = MORE_MENU_OPTION.label;

  const beforeSetup = buildMenuPage({ operator });
  assert.deepEqual(labels(beforeSetup), [...base, more]);
  assert.equal(beforeSetup.name, MENU_POLL_NAME);
  assert.match(beforeSetup.fallback, /唔好再過數/);

  operator.choose('guided');
  assert.deepEqual(labels(buildMenuPage({ operator })), [...base, more]);

  operator.choose('auto');
  const activeAuto = buildMenuPage({ operator });
  assert.deepEqual(labels(activeAuto), [...base, '暫停自動處理', more]);
  assert.ok(!labels(activeAuto).includes('恢復自動處理'));

  operator.pause();
  const pausedAuto = buildMenuPage({ operator });
  assert.deepEqual(labels(pausedAuto), [...base, '恢復自動處理', more]);
  assert.ok(!labels(pausedAuto).includes('暫停自動處理'));

  operator.resume();
  const autoWithBlocks = buildMenuPage({ operator, hasBlocks: true });
  assert.deepEqual(labels(autoWithBlocks), [...base, '暫停自動處理', '幫人解除封鎖', more]);

  for (const page of [beforeSetup, activeAuto, pausedAuto, autoWithBlocks]) {
    assert.ok(page.options.length >= 3 && page.options.length <= 5);
    assert.equal(page.name, MENU_POLL_NAME);
    assert.equal(page.fallback, MENU_PAGES.urgent_help.fallback);
  }
});

it('shows the unblock shortcut for open unblock polls or active blocks in the live menu', async (t) => {
  {
    const { operator, reviewQueue, type, polls } = await setup(t);
    operator.choose('auto');
    await type('選單');
    assert.deepEqual(polls.at(-1).options, [urgentHelp, '睇檢查狀態', '暫停自動處理', MORE_MENU_OPTION.label]);
    reviewQueue.add({ kind: 'unblock', pollId: 'open-ub', chatId: '85261110001@c.us', digits: '85261110001', resolved: false });
    await type('選單');
    assert.deepEqual(polls.at(-1).options, [
      urgentHelp, '睇檢查狀態', '暫停自動處理', '幫人解除封鎖', MORE_MENU_OPTION.label,
    ]);
    operator.pause();
    await type('選單');
    assert.deepEqual(polls.at(-1).options, [
      urgentHelp, '睇檢查狀態', '恢復自動處理', '幫人解除封鎖', MORE_MENU_OPTION.label,
    ]);
  }
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-help-blocks-'));
    const previousLog = process.env.BOT_STATE_DB_PATH;
    process.env.BOT_STATE_DB_PATH = path.join(dir, 'blocks.jsonl');
    t.after(() => {
      if (previousLog == null) delete process.env.BOT_STATE_DB_PATH;
      else process.env.BOT_STATE_DB_PATH = previousLog;
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const { appendBlockRecord } = require('./store/block-log');
    appendBlockRecord({
      chatId: '85261110001@c.us', digits: '85261110001', pushName: '陳生',
      blocked: true, accountId: owner, at: new Date().toISOString(),
    }, process.env.BOT_STATE_DB_PATH);
    const { operator, type, polls } = await setup(t);
    operator.choose('auto');
    await type('選單');
    assert.deepEqual(polls.at(-1).options, [
      urgentHelp, '睇檢查狀態', '暫停自動處理', '幫人解除封鎖', MORE_MENU_OPTION.label,
    ]);
  }
});

it('reaches every secondary item through 更多功能 and keeps legacy label votes working', async (t) => {
  for (const label of MORE_MENU_OPTIONS.map((option) => option.label)) {
    const { tap, vote, polls, texts } = await setup(t);
    await tap(openMenu);
    await tap(MORE_MENU_OPTION.label);
    if (label === '幫人解除封鎖' || label === '睇最近封鎖咗邊個') {
      const before = polls.length;
      await vote(label);
      assert.equal(polls.length, before);
      assert.match(texts.at(-1), /最近冇封鎖紀錄/);
      continue;
    }
    const next = await tap(label);
    if (label === '改處理方式') {
      assert.equal(next.name, prefixBotMessage(SETUP_POLL_NAME));
    } else if (label === practice) {
      assert.ok(next.name.startsWith(prefixBotMessage(practice)));
    } else if (label === '點用') {
      assert.match(texts.at(-1), /撳問卷就得/);
      assert.equal(next.name, prefixBotMessage(MENU_POLL_NAME));
    } else if (label === '返選單') {
      assert.equal(next.name, prefixBotMessage(MENU_POLL_NAME));
    }
  }

  for (const [label, check] of [
    ['點用', ({ next, texts }) => {
      assert.match(texts.at(-1), /撳問卷就得/);
      assert.equal(next.name, prefixBotMessage(MENU_POLL_NAME));
    }],
    ['睇最近封鎖咗邊個', ({ texts }) => assert.match(texts.at(-1), /最近冇封鎖紀錄/)],
    ['幫人解除封鎖', ({ texts }) => assert.match(texts.at(-1), /最近冇封鎖紀錄/)],
    ['改處理方式', ({ next }) => assert.equal(next.name, prefixBotMessage(SETUP_POLL_NAME))],
  ]) {
    const { tap, vote, polls, texts } = await setup(t);
    await tap(openMenu);
    await vote(label);
    check({ next: polls.at(-1), texts });
  }
});

it('keeps every menu option label unambiguous across all menu pages', () => {
  const byLabel = new Map();
  for (const [pageName, page] of Object.entries(MENU_PAGES)) {
    const labels = page.options.map((option) => option.label.normalize('NFKC'));
    assert.equal(new Set(labels).size, labels.length, `${pageName} repeats a label`);
    for (const option of page.options) {
      const key = option.label.normalize('NFKC');
      if (byLabel.has(key)) {
        assert.equal(byLabel.get(key), option.id, `label ${option.label} maps to two actions`);
      } else {
        byLabel.set(key, option.id);
      }
      assert.equal(parseMenuChoice(option.label), option.id);
    }
  }
  assert.deepEqual(MORE_MENU_OPTIONS.map((option) => option.label), [
    '改處理方式', practice, '幫人解除封鎖', '睇最近封鎖咗邊個', '點用', '返選單',
  ]);
  assert.ok(MENU_OPTIONS.some((option) => option.id === MORE_MENU_OPTION.id && option.label === MORE_MENU_OPTION.label));
});

it('sends no fallback text for a failed courtesy menu but does for explicit pages', async () => {
  const texts = [];
  const transport = {
    getSelfWid: () => owner,
    async sendText(_wid, text) { texts.push(text); },
    async sendPoll() { throw new Error('poll unavailable'); },
  };
  await sendMenuPoll(transport, undefined, {}, {});
  assert.deepEqual(texts, [], 'a failed courtesy menu must leave the receipt last');
  await sendMenuPoll(transport, MENU_PAGES.menu, {}, {});
  assert.equal(texts.length, 1);
  assert.match(texts.at(-1), /唔好再過數/);
  assert.match(texts.at(-1), /問卷暫時開唔到/);
  await sendMenuPoll(transport, MENU_PAGES.more, {}, {});
  assert.equal(texts.length, 2);
  assert.match(texts.at(-1), /問卷暫時開唔到/);
});

it('keeps sendMenuPoll best-effort when the block log or unblock queue cannot be read', async (t) => {
  const badDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-help-block-dir-'));
  t.after(() => fs.rmSync(badDir, { recursive: true, force: true }));
  const sent = [];
  const transport = {
    getSelfWid: () => owner,
    async sendText() { throw new Error('fallback text must not be sent'); },
    async sendPoll(_wid, poll) { sent.push(poll); return { id: `menu-${sent.length}` }; },
  };
  await sendMenuPoll(transport, undefined, {}, { env: { BOT_STATE_DB_PATH: badDir } });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].name, prefixBotMessage(MENU_POLL_NAME));
  assert.deepEqual(sent[0].options, [urgentHelp, '睇檢查狀態', MORE_MENU_OPTION.label]);

  await sendMenuPoll(transport, undefined, {}, {
    reviewQueue: { findOpenUnblock() { throw new Error('queue unreadable'); } },
    env: { BOT_STATE_DB_PATH: path.join(badDir, 'missing.jsonl') },
  });
  assert.equal(sent.length, 2);
  assert.equal(sent[1].name, prefixBotMessage(MENU_POLL_NAME));
  assert.deepEqual(sent[1].options, [urgentHelp, '睇檢查狀態', MORE_MENU_OPTION.label]);
});
