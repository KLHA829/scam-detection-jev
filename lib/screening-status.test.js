'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { parse } = require('dotenv');
const { attachHandlers } = require('../whatsapp-bot');
const { createMaskClient } = require('./clients/jevlike-client');
const { createLlmReviewConfig } = require('./pipeline/llm-review');
const { createOperatorState } = require('./store/operator-mode');
const { createReviewQueue } = require('./store/review-queue');
const { createActionPacer } = require('./core/action-pacer');
const { createScreeningStatus } = require('./operator/screening-status');
const { createLlmReviewCooldownStore } = require('./store/llm-review-cooldown');
const { llmChatResponse } = require('../test/support/test-llm');
const { createStubJevlikeClient } = require('../stub-jevlike');

const tick = () => new Promise((resolve) => setImmediate(resolve));
const sender = '85260000001@c.us';
const message = '我嘅電話係 91234567，請睇 https://malicious-block-test.invalid';
const benign = { action: 'no_action', label: 'not_scam', confidence: 0.95 };

async function boot(t, settings = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'screening-status-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { LLM_REVIEW_API_URL: 'http://model.invalid/v1', WA_ACTION_GAP_MS: '0', ...settings };
  const operator = createOperatorState({ env, filePath: path.join(dir, 'mode.json') });
  const reviewQueue = createReviewQueue({ filePath: path.join(dir, 'queue.json') });
  const handlers = {};
  const calls = { texts: [], polls: [], prompts: [], writes: [] };
  const transport = {
    owner: 'owner@c.us',
    getSelfWid() { return this.owner; },
    isSelfChatId(id) { return id === this.owner; },
    on(event, handler) { handlers[event] = handler; },
    async sendText(to, text) {
      assert.equal(to, this.owner);
      calls.texts.push(text);
      return { id: 'text-' + calls.texts.length };
    },
    async sendPoll(to, poll) {
      assert.equal(to, this.owner);
      calls.polls.push(poll);
      return { id: 'poll-' + calls.polls.length };
    },
    async archiveChat() { calls.writes.push('archive'); },
    async blockContact() { calls.writes.push('block'); },
    async saveContactName() { calls.writes.push('rename'); },
    async muteChat() { calls.writes.push('mute'); },
  };
  const stub = createStubJevlikeClient();
  const worker = createMaskClient(env, {
    fetchImpl: async (url, init) => Response.json(await stub.maskMessages(JSON.parse(init.body).messages)),
  });
  const model = { reply: llmChatResponse(benign) };
  const llmReview = {
    ...createLlmReviewConfig(env),
    sleep: async () => {},
    fetchImpl: async (url, init) => {
      calls.prompts.push(JSON.parse(init.body).messages.at(-1).content);
      return model.reply(url, init);
    },
  };
  const cooldown = createLlmReviewCooldownStore({ env });
  attachHandlers(transport, {
    env, operator, reviewQueue, pacer: createActionPacer({ env }),
    maskClient: worker, llmReview, llmCooldownStore: cooldown,
  });
  let id = 0;
  const inbound = (body = message, chat = sender) => handlers.message({
    type: 'chat', from: chat, id: 'dm-' + (++id), body,
    getChat: async () => ({ id: chat }),
    getContact: async () => ({ id: chat, isMyContact: false }),
  });
  const command = (body) => handlers.message_create({
    type: 'chat', body, fromMe: true, getChat: async () => ({ id: transport.owner }),
  });
  const tap = (option, pollId = operator.setupPollId()) =>
    handlers.vote_update({ parentMessageId: pollId, selectedOptions: [option] });

  handlers.ready();
  await tick();
  return { calls, transport, handlers, model, worker, operator, reviewQueue, cooldown, inbound, command, tap };
}

describe('owner screening status through production handlers', () => {
  it('clears the replay-gap health block after a later successful check', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'screening-health-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const operator = createOperatorState({ env: {}, filePath: path.join(dir, 'mode.json') });
    const texts = [];
    const transport = {
      getSelfWid: () => 'owner@c.us',
      async sendText(_to, text) {
        texts.push(text);
        return { id: `text-${texts.length}` };
      },
    };
    const screening = createScreeningStatus(transport, {
      env: { LLM_REVIEW_API_URL: 'http://model.invalid/v1' },
      maskClient: createStubJevlikeClient(),
      operator,
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
    });
    screening.ready('owner@c.us');
    assert.equal(screening.healthy(), true);
    const since = Date.parse('2026-01-02T01:00:00Z');
    screening.replayGap({ since, until: since + 60000 });
    assert.equal(screening.healthy(), false);
    const finish = screening.beginCheck();
    finish({
      llmTrigger: { trigger: 'context_llm' },
      llmReview: { ok: true, confidence: 0.95, label: 'not_scam' },
      redacted: 'masked',
    });
    assert.equal(screening.healthy(), true);
    assert.match(screening.describe(), /可能漏咗檢查/);
  });

  const example = parse(fs.readFileSync(path.join(__dirname, '..', '.env.example')));
  for (const [name, config, reason] of [
    ['the shipped example', { ...example, LLM_REVIEW_API_URL: example.LLM_REVIEW_API_URL }, /未設定好/],
    ['an invalid endpoint', { LLM_REVIEW_API_URL: 'bad endpoint' }, /未設定好/],
    ['disabled review', { LLM_REVIEW_ENABLED: 'false' }, /功能關咗/],
  ]) {
    it('distinguishes a saved preference from unavailable screening with ' + name, async (t) => {
      const { calls, operator, tap, command, inbound, reviewQueue } = await boot(t, config);
      assert.match(calls.texts[0], reason);
      await tap('幫我自動處理');
      assert.equal(operator.mode(), 'auto');
      assert.match(calls.texts.at(-1), /已記低.*自動處理/);
      assert.match(calls.texts.at(-1), reason);
      assert.match(calls.texts.at(-1), /畀幫你裝嘅人睇/);
      assert.doesNotMatch(calls.texts.at(-1), /模型|API|端點|遮罩|LLM|伺服器|指令|設定檔/);
      assert.doesNotMatch(calls.texts.at(-1), /每次都會|已啟用|上次成功/);
      assert.ok(calls.polls.at(-1).options.includes('睇檢查狀態'));
      await inbound();
      await inbound();
      await tap('睇檢查狀態', 'poll-2');
      assert.match(calls.texts.at(-1), reason);
      assert.match(calls.texts.at(-1), /自動處理/);
      await command('狀態');
      assert.equal(calls.texts.at(-1), calls.texts.at(-2));
      assert.equal(calls.prompts.length, 0);
      assert.deepEqual(calls.writes, []);
      assert.deepEqual(reviewQueue.findOpenReview(), []);
    });
  }

  it('announces a startup problem once when a pinned mode skips setup', async (t) => {
    const { handlers, calls, inbound, command } = await boot(t, { OPERATOR_MODE: 'guided', LLM_REVIEW_ENABLED: '0' });
    assert.equal(calls.texts.length, 1);
    assert.match(calls.texts[0], /功能關咗/);
    handlers.ready();
    await inbound();
    await inbound();
    assert.equal(calls.texts.length, 1);
    await command('ＳＴＡＴＵＳ');
    assert.match(calls.texts.at(-1), /每次問我先/);
    assert.match(calls.texts.at(-1), /功能關咗/);
    assert.deepEqual(calls.polls, []);
  });

  it('shows an invalid worker setting before a message arrives', async (t) => {
    const { calls, command, operator } = await boot(t, { JEVLIKE_BASE_URL: 'invalid url' });
    assert.match(calls.texts[0], /未設定好/);
    await command('狀態');
    assert.match(calls.texts.at(-1), /仲未揀處理方式/);
    assert.equal(operator.awaitingChoice(), true);
    assert.equal(calls.prompts.length, 0);
  });

  it('never confirms a choice that could not be saved', async (t) => {
    const { calls, tap, command, operator } = await boot(t);
    const originalOpen = fs.openSync;
    fs.openSync = (target, ...rest) => {
      if (typeof target === 'string' && path.resolve(target) === path.resolve(operator.path)) {
        throw Object.assign(new Error('ENOSPC: injected write failure'), { code: 'ENOSPC' });
      }
      return originalOpen.call(fs, target, ...rest);
    };
    try {
      await tap('每次問我先');
    } finally {
      fs.openSync = originalOpen;
    }
    assert.match(calls.texts.at(-1), /確認唔到.*記低/);
    assert.match(calls.texts.at(-1), /撳「改處理方式」再揀一次/);
    assert.doesNotMatch(calls.texts.at(-1), /已記低/);
    assert.equal(operator.awaitingChoice(), true);
    await command('狀態');
    assert.match(calls.texts.at(-1), /仲未揀處理方式/);
  });

  it('keeps cooldown, unknown and low-confidence results out of successful checks', async (t) => {
    const { calls, command, inbound, cooldown, model } = await boot(t, {
      CONTEXT_LLM_ENABLED: '0', LLM_REVIEW_COOLDOWN_MS: '600000',
    });
    cooldown.set(sender, Date.now());
    await inbound('早晨');
    assert.equal(calls.prompts.length, 0);
    for (const reply of [{ label: 'unknown', confidence: 0.9 }, { ...benign, confidence: 0.1 }]) {
      model.reply = llmChatResponse(reply);
      await inbound();
      await command('狀態');
      assert.match(calls.texts.at(-1), /睇唔出係咪騙案/);
      assert.doesNotMatch(calls.texts.at(-1), /上次成功檢查|又可以檢查/);
    }
    assert.equal(calls.prompts.length, 2, 'a curated link bypasses cooldown');
    assert.deepEqual(calls.writes, []);
  });

  it('reviews and blocks on a listed link that the message text touches', async (t) => {
    const scam = { action: 'archive', strong: true, pitch: false, confidence: 0.9 };
    for (const body of ['確認：\n1. https://hutong.biz/a', '確認：\n1.https://hutong.biz/a', '確認👉https://hutong.biz👈']) {
      const guided = await boot(t, { LLM_REVIEW_COOLDOWN_MS: '600000' });
      guided.model.reply = llmChatResponse(scam);
      await guided.inbound('你好，請提供驗證碼');
      const cards = guided.calls.polls.length;
      await guided.inbound(body);
      assert.equal(guided.calls.polls.length, cards + 1, `the cooldown does not hide the warning: ${body}`);
      assert.doesNotMatch(guided.calls.prompts.join('\n'), /hutong\.biz/);

      const automatic = await boot(t, { OPERATOR_MODE: 'auto' });
      automatic.model.reply = llmChatResponse({ ...scam, strong: false });
      await automatic.inbound(body);
      assert.deepEqual([...automatic.calls.writes].sort(), ['archive', 'block', 'mute', 'rename'], body);
    }
  });

  it('reports a first model failure, retries a failed notice on reconnect and forgets another account', async (t) => {
    const { calls, transport, handlers, command, model, inbound } = await boot(t, { OPERATOR_MODE: 'guided' });
    const send = transport.sendText;
    let attempts = 0;
    transport.sendText = async () => { attempts++; return { id: null }; };
    model.reply = llmChatResponse(benign, 503);
    await inbound();
    await inbound();
    assert.equal(attempts, 1);
    assert.equal(calls.texts.length, 0);
    transport.sendText = send;
    handlers.disconnected('network');
    handlers.ready();
    await tick();
    assert.equal(calls.texts.length, 1);
    assert.match(calls.texts[0], /暫時檢查唔到/);
    assert.match(calls.texts[0], /畀幫你裝嘅人睇/);
    await inbound();
    assert.equal(calls.texts.length, 1);
    model.reply = llmChatResponse(benign);
    await inbound();
    assert.match(calls.texts.at(-1), /又可以檢查/);

    transport.sendText = async () => { throw new Error('offline'); };
    model.reply = llmChatResponse(benign, 503);
    await inbound();
    transport.sendText = send;
    transport.owner = 'next@c.us';
    handlers.ready();
    await tick();
    assert.equal(calls.texts.length, 2);
    await command('狀態');
    assert.match(calls.texts.at(-1), /未有成功檢查/);
    assert.doesNotMatch(calls.texts.at(-1), /上次成功檢查|暫時檢查唔到/);
  });

  it('shows a broken model response even when HTTP and confidence look good', async (t) => {
    const { calls, model, inbound } = await boot(t, { OPERATOR_MODE: 'auto', CONTEXT_LLM_ENABLED: '0' });
    model.reply = llmChatResponse({ label: 'invalid', confidence: 1, should_archive: true });
    await inbound();
    assert.equal(calls.texts.length, 1);
    assert.match(calls.texts[0], /暫時檢查唔到/);
    assert.deepEqual(calls.writes, []);
  });

  it('keeps an undelivered screening outage when the stream also stalls', async (t) => {
    const { calls, handlers, transport, command, model, inbound } = await boot(t, { OPERATOR_MODE: 'guided' });
    model.reply = llmChatResponse(benign, 503);
    t.mock.method(transport, 'sendText').mock.mockImplementationOnce(async () => ({ id: null }));
    await inbound();
    assert.deepEqual(calls.texts, []);
    handlers.disconnected('sse_stalled', Date.now() - 60000);
    handlers.ready();
    await tick();
    assert.equal(calls.texts.length, 2);
    assert.match(calls.texts[0], /暫時檢查唔到訊息/);
    assert.match(calls.texts[1], /可能漏咗檢查/);
    handlers.ready();
    await tick();
    assert.equal(calls.texts.length, 2);
    await command('狀態');
    assert.match(calls.texts.at(-1), /暫時檢查唔到訊息/);
    assert.doesNotMatch(calls.texts.join(''), /又可以檢查|上次成功檢查/);
  });

  it('keeps an uncertain interval visible after a good masked check and scopes it to the same owner', async (t) => {
    const { calls, handlers, transport, command, inbound } = await boot(t, { OPERATOR_MODE: 'guided' });
    const since = Date.parse('2026-01-02T01:00:00Z');
    const until = since + 60000;
    let acknowledged = 0;
    t.mock.method(transport, 'sendText').mock.mockImplementationOnce(async () => ({ id: null }));
    handlers.replay_gap({ since, until, acknowledge: () => { acknowledged++; } });
    await tick();
    assert.equal(acknowledged, 0);
    handlers.disconnected('network');
    handlers.ready();
    await tick();
    assert.equal(acknowledged, 1);
    assert.equal(calls.texts.length, 1);
    assert.match(calls.texts[0], /09:00.*09:01.*可能漏咗檢查。\n請睇返嗰陣收到嘅訊息。/);
    await inbound();
    assert.equal(calls.prompts.length, 1);
    assert.equal(calls.texts.length, 1);
    await command('狀態');
    assert.match(calls.texts.at(-1), /上次成功檢查/);
    assert.match(calls.texts.at(-1), /09:00.*09:01.*可能漏咗檢查/);
    assert.match(calls.texts.at(-1), /請睇返嗰陣收到嘅訊息。$/);
    assert.doesNotMatch(calls.texts.join(''), /SSE|SQLite|worker|LLM|API|重啟/);
    transport.owner = 'next@c.us';
    handlers.ready();
    await command('狀態');
    assert.doesNotMatch(calls.texts.at(-1), /可能漏咗檢查|09:00|09:01|上次成功檢查/);
    assert.deepEqual(calls.writes, []);
  });

  it('refreshes the stream-gap notice end time across a later non-logout disconnect', async (t) => {
    const { calls, handlers, transport } = await boot(t, { OPERATOR_MODE: 'guided' });
    let now = Date.parse('2026-01-02T01:00:00Z');
    t.mock.method(Date, 'now', () => now);
    const send = transport.sendText;
    transport.sendText = async () => { throw new Error('offline'); };

    handlers.disconnected('sse_stalled', now);
    now += 60000;
    handlers.ready();
    await tick();
    handlers.disconnected('network');
    now += 120000;
    transport.sendText = send;
    handlers.ready();
    await tick();
    assert.equal(calls.texts.length, 1);
    assert.match(calls.texts[0], /09:00.*09:03/);
  });

  it('does not recover from a slow successful check started before a newer failure', async (t) => {
    const { calls, model, inbound, command } = await boot(t, { OPERATOR_MODE: 'guided' });
    let release;
    let started;
    const waiting = new Promise((resolve) => { started = resolve; });
    model.reply = () => new Promise((resolve) => { release = resolve; started(); });
    const slow = inbound();
    await waiting;
    model.reply = async () => { throw new Error('timeout'); };
    await inbound(message, '85260000002@c.us');
    release(await llmChatResponse(benign)());
    await slow;
    await command('狀態');
    assert.match(calls.texts.at(-1), /暫時檢查唔到/);
    assert.doesNotMatch(calls.texts.join(''), /又可以檢查|上次成功檢查/);
    assert.deepEqual(calls.writes, []);
  });

  it('ignores a late failure from a check started before a newer recovery', async (t) => {
    const { calls, model, inbound, command } = await boot(t, { OPERATOR_MODE: 'guided' });
    let failSlow;
    let started;
    const waiting = new Promise((resolve) => { started = resolve; });
    model.reply = () => new Promise((resolve, reject) => { failSlow = reject; started(); });
    const slow = inbound(message, '85260000001@c.us');
    await waiting;
    model.reply = async () => { throw new Error('timeout'); };
    await inbound(message, '85260000002@c.us');
    model.reply = llmChatResponse(benign);
    await inbound(message, '85260000003@c.us');
    failSlow(new Error('late timeout'));
    await slow;
    await command('狀態');
    assert.doesNotMatch(calls.texts.at(-1), /暫時檢查唔到/);
    assert.match(calls.texts.at(-1), /上次成功檢查/);
  });

  it('preserves the earliest unsent gap across failed sends and a second outage', async (t) => {
    const { calls, transport, handlers, model, inbound, command } = await boot(t, { OPERATOR_MODE: 'guided' });
    let now = Date.parse('2026-01-02T01:00:00Z');
    t.mock.method(Date, 'now', () => now);
    const send = transport.sendText;
    transport.sendText = async () => { throw new Error('offline'); };

    model.reply = llmChatResponse(benign, 503);
    await inbound(message, '85260000001@c.us');
    now += 60000;
    model.reply = llmChatResponse(benign);
    await inbound(message, '85260000002@c.us');
    now += 60000;
    model.reply = llmChatResponse(benign, 503);
    await inbound(message, '85260000003@c.us');

    transport.sendText = send;
    handlers.disconnected('network');
    handlers.ready();
    await tick();
    assert.match(calls.texts.at(-1), /09:00/);
    now += 60000;
    model.reply = llmChatResponse(benign);
    await inbound(message, '85260000004@c.us');
    assert.match(calls.texts.at(-1), /09:00.*09:03/);
    await command('狀態');
    assert.match(calls.texts.at(-1), /上次成功檢查.*09:03/);
  });

  for (const context of ['1', '0']) {
    it('proves screening only with a meaningful masked result and reports one gap, context=' + context, async (t) => {
      const { calls, operator, worker, model, inbound, command, tap } = await boot(t, { CONTEXT_LLM_ENABLED: context });
      let now = Date.parse('2026-01-02T01:00:00Z');
      t.mock.method(Date, 'now', () => now);
      assert.match(calls.texts[0], /未有成功檢查/);
      await tap('每次問我先');
      assert.equal(operator.mode(), 'guided');
      assert.match(calls.texts.at(-1), /已記低.*每次問我先/);
      assert.match(calls.texts.at(-1), /未有成功檢查/);
      await inbound('');
      await command('status');
      assert.match(calls.texts.at(-1), /未有成功檢查/);
      assert.equal(calls.prompts.length, 0);

      await inbound();
      await tap('睇檢查狀態', 'poll-2');
      assert.match(calls.texts.at(-1), /上次成功檢查.*09:00/);
      const before = calls.texts.length;
      now += 60000;
      const mask = worker.fetchImpl;
      worker.fetchImpl = async () => new Response('private server error', { status: 503 });
      await inbound();
      assert.equal(calls.texts.length, before + 1);
      assert.match(calls.texts.at(-1), /暫時檢查唔到/);
      assert.match(calls.texts.at(-1), /09:01/);
      assert.match(calls.texts.at(-1), /09:00/);
      worker.fetchImpl = async () => Response.json({ messages: [{ spans: [{ start: 0, end: 9999 }] }] });
      await inbound();
      assert.equal(calls.prompts.length, 1, 'missing head and malformed spans must stop model calls');
      worker.fetchImpl = mask;
      for (const failure of [
        llmChatResponse(benign, 503),
        async () => { throw new Error('timeout private server error'); },
        llmChatResponse({}),
        llmChatResponse({ ...benign, confidence: 0.1 }),
      ]) {
        model.reply = failure;
        await inbound();
      }
      assert.equal(calls.texts.length, before + 1, 'one outage across repeated failed checks');
      await command('狀態');
      assert.match(calls.texts.at(-1), /暫時檢查唔到/);
      assert.match(calls.texts.at(-1), /09:01/);
      now += 120000;
      model.reply = llmChatResponse(benign);
      await inbound();
      await inbound();
      assert.equal(calls.texts.length, before + 3);
      assert.match(calls.texts.at(-1), /又可以檢查/);
      assert.match(calls.texts.at(-1), /睇返嗰陣收到嘅訊息/);
      assert.match(calls.texts.at(-1), /09:01.*09:03/);
      await command('狀態');
      assert.match(calls.texts.at(-1), /上次成功檢查.*09:03/);
      assert.doesNotMatch(calls.texts.at(-1), /暫時檢查唔到/);
      assert.deepEqual(calls.writes, []);
      for (const prompt of calls.prompts) {
        assert.match(prompt, /<PHONE_\d+>/);
        assert.doesNotMatch(prompt, /91234567|malicious-block-test/);
      }
      assert.doesNotMatch(calls.texts.join('\n'), /private server error|91234567|malicious-block-test|model.invalid/);
    });
  }
});
