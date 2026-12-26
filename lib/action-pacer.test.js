'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createActionPacer } = require('./core/action-pacer');
const { blockAndRename } = require('./clients/wa-actions');
const { processIncomingMessage } = require('./pipeline/handle-incoming');
const { createStubJevlikeClient } = require('../stub-jevlike');

function fakeClock() {
  let t = 1_000_000;
  return {
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
  };
}

describe('action pacer', () => {
  it('waits WA_ACTION_GAP_MS between calls and runs one chat at a time', async () => {
    const clock = fakeClock();
    const pacer = createActionPacer({
      env: { WA_ACTION_GAP_MS: '3000' },
      now: clock.now,
      sleep: clock.sleep,
    });
    const order = [];
    const a = pacer.exclusive(async () => {
      order.push('a-start');
      await pacer.pause();
      order.push('a-1');
      await pacer.pause();
      order.push('a-2');
    });
    const b = pacer.exclusive(async () => {
      order.push('b-start');
      await pacer.pause();
      order.push('b-1');
    });
    await Promise.all([a, b]);
    assert.deepEqual(order, ['a-start', 'a-1', 'a-2', 'b-start', 'b-1']);
    assert.equal(clock.now(), 1_006_000);
  });
});

describe('action pacer hardening', () => {
  it('serializes concurrent pause() calls so spacing cannot be bypassed', async () => {
    const clock = fakeClock();
    const sleeps = [];
    const pacer = createActionPacer({
      env: { WA_ACTION_GAP_MS: '3000' },
      now: clock.now,
      sleep: async (ms) => {
        sleeps.push(ms);
        await clock.sleep(ms);
      },
    });
    await Promise.all([pacer.pause(), pacer.pause(), pacer.pause()]);
    assert.deepEqual(sleeps, [3000, 3000]);
    assert.equal(clock.now(), 1_006_000);
  });

  it('adds seeded random jitter to each positive wait only when configured', async () => {
    const clock = fakeClock();
    const sleeps = [];
    const pacer = createActionPacer({
      env: { WA_ACTION_GAP_MS: '1000', WA_ACTION_PACER_JITTER_MS: '500' },
      now: clock.now,
      random: () => 0.5,
      sleep: async (ms) => {
        sleeps.push(ms);
        await clock.sleep(ms);
      },
    });
    assert.equal(pacer.gapMs, 1000);
    assert.equal(pacer.jitterMs, 500);
    await Promise.all([pacer.pause(), pacer.pause(), pacer.pause()]);
    assert.deepEqual(sleeps, [1250, 1250]);
    assert.equal(clock.now(), 1_002_500);

    const noJitterClock = fakeClock();
    const noJitter = [];
    const exact = createActionPacer({
      env: { WA_ACTION_GAP_MS: '1000' },
      now: noJitterClock.now,
      sleep: async (ms) => {
        noJitter.push(ms);
        await noJitterClock.sleep(ms);
      },
    });
    await Promise.all([exact.pause(), exact.pause()]);
    assert.deepEqual(noJitter, [1000]);
  });

  it('rejects pause() cleanly once the daily write cap is reached and resets on a new UTC day', async () => {
    let nowMs = Date.parse('2026-01-02T23:59:00Z');
    const pacer = createActionPacer({
      env: { WA_ACTION_GAP_MS: '0', ACTION_PACER_DAILY_MAX: '2' },
      now: () => nowMs,
      sleep: async () => {},
    });
    assert.equal(pacer.dailyMax, 2);
    await pacer.pause();
    await pacer.pause();
    await assert.rejects(() => pacer.pause(), (err) => {
      assert.match(err.message, /daily write cap/i);
      assert.equal(err.code, 'ACTION_PACER_DAILY_MAX');
      return true;
    });
    nowMs += 60 * 1000;
    await pacer.pause();
  });

  it('strictly rejects invalid jitter and daily cap env values instead of treating them as unlimited', () => {
    assert.equal(createActionPacer({ env: { WA_ACTION_PACER_JITTER_MS: '250', ACTION_PACER_DAILY_MAX: '5' } }).jitterMs, 250);
    assert.equal(createActionPacer({ env: { WA_ACTION_PACER_JITTER_MS: '250', ACTION_PACER_DAILY_MAX: '5' } }).dailyMax, 5);
    for (const raw of ['-1', '10/day', '1.5', '1e3', 'abc', 'NaN', 'Infinity']) {
      assert.throws(
        () => createActionPacer({ env: { ACTION_PACER_DAILY_MAX: raw } }),
        (err) => {
          assert.ok(err instanceof RangeError);
          assert.match(err.message, /ACTION_PACER_DAILY_MAX/);
          return true;
        },
        raw,
      );
      assert.throws(
        () => createActionPacer({ env: { WA_ACTION_PACER_JITTER_MS: raw } }),
        (err) => {
          assert.ok(err instanceof RangeError);
          assert.match(err.message, /WA_ACTION_PACER_JITTER_MS/);
          return true;
        },
        raw,
      );
    }
  });

  it('keeps blocked:true when the daily cap rejects pacing after the block already succeeded', async () => {
    const pacer = createActionPacer({
      env: { WA_ACTION_GAP_MS: '0', ACTION_PACER_DAILY_MAX: '1' },
      sleep: async () => {},
    });
    let renamed = 0;
    const result = await blockAndRename({
      client: {
        canBlockContact: () => true,
        async blockContact() {},
        async saveContactName() {
          renamed += 1;
        },
      },
      contact: { id: '85211112222@c.us' },
      chat: { id: '85211112222@c.us' },
      digits: '85211112222',
      contactName: '封鎖·每日上限',
      pause: () => pacer.pause(),
    });
    assert.equal(result.blocked, true);
    assert.equal(result.renamed, false);
    assert.equal(result.muted, false);
    assert.equal(renamed, 0);
    assert.ok(result.errors.some((e) => /daily write cap/i.test(e)));
  });

  it('never misreports blocked:false when the daily cap hits mid-sequence in the inbound pipeline', async () => {
    const pacer = createActionPacer({
      env: { WA_ACTION_GAP_MS: '0', ACTION_PACER_DAILY_MAX: '1' },
      sleep: async () => {},
    });
    const { scamLlmFetch } = require('../test/support/test-llm');
    let renamed = 0;
    const result = await processIncomingMessage(
      {
        type: 'chat',
        body: '登入 https://malicious-block-test.invalid/mid-cap',
        chatId: '9@c.us',
        savedContact: false,
        messageId: 'mid-cap-1',
      },
      {
        env: {
          CONTEXT_LLM_ENABLED: '0',
          LLM_REVIEW_ENABLED: 'true',
          LLM_REVIEW_COOLDOWN_MS: '0',
          LLM_REVIEW_MIN_CONFIDENCE: '0.7',
        },
        maskClient: createStubJevlikeClient(),
        llmReview: {
          enabled: true,
          apiUrl: 'http://llm.test/v1',
          fetchImpl: scamLlmFetch({ reason: 'listed_host' }),
        },
        exclusive: (fn) => pacer.exclusive(fn),
        pauseAction: () => pacer.pause(),
        resolveNumber: async () => ({ digits: '85211112222', unresolvedLid: false }),
        blockContact: (info) => blockAndRename({
          client: {
            canBlockContact: () => true,
            async blockContact() {},
            async saveContactName() {
              renamed += 1;
            },
          },
          contact: { id: '85211112222@c.us' },
          digits: info.digits,
          contactName: info.contactName,
          pause: () => pacer.pause(),
        }),
        recordBlock: async () => {},
      },
    );
    assert.equal(result.decision.action, 'block');
    assert.equal(result.blocked, true);
    assert.equal(result.renamed, false);
    assert.equal(renamed, 0);
  });

  it('fails closed before the first write when the daily cap rejects pause()', async () => {
    const pacer = createActionPacer({
      env: { WA_ACTION_GAP_MS: '0', ACTION_PACER_DAILY_MAX: '1' },
      sleep: async () => {},
    });
    await pacer.pause();
    const calls = [];
    await assert.rejects(
      () => blockAndRename({
        client: {
          canBlockContact: () => true,
          async blockContact() {
            calls.push('block');
          },
          async saveContactName() {
            calls.push('rename');
          },
        },
        contact: { id: '85211112222@c.us' },
        chat: { id: '85211112222@c.us' },
        digits: '85211112222',
        contactName: 'blocked',
        pause: () => pacer.pause(),
      }),
      /daily write cap/i,
    );
    assert.deepEqual(calls, []);
  });
});

describe('paced block flow', () => {
  it('pauses between block, rename, and mute', async () => {
    let pauses = 0;
    const calls = [];
    await blockAndRename({
      client: {
        canBlockContact: () => true,
        async blockContact() {
          calls.push('block');
        },
        async saveContactName() {
          calls.push('rename');
        },
        async muteChat() {
          calls.push('mute');
          return true;
        },
      },
      contact: { id: '85211112222@c.us' },
      chat: { id: '85211112222@c.us' },
      digits: '85211112222',
      contactName: '封鎖·高分90',
      pause: async () => {
        pauses += 1;
        calls.push('pause');
      },
    });
    assert.equal(pauses, 3);
    assert.deepEqual(calls, ['pause', 'block', 'pause', 'rename', 'pause', 'mute']);
  });

  it('still blocks a later message from the same chat, one chat at a time', async () => {
    const clock = fakeClock();
    const pacer = createActionPacer({
      env: { WA_ACTION_GAP_MS: '3000' },
      now: clock.now,
      sleep: clock.sleep,
    });
    const { llmChatResponse } = require('../test/support/test-llm');
    const blocked = [];
    function deps(digits, chatId) {
      return {
        env: { LLM_REVIEW_COOLDOWN_MS: '0', LLM_REVIEW_MIN_CONFIDENCE: '0.7', BOT_STATE_DB_PATH: process.env.BOT_STATE_DB_PATH },
        maskClient: createStubJevlikeClient(),
        llmReview: {
          enabled: true,
          apiUrl: 'http://llm.test/v1',
          fetchImpl: llmChatResponse({ action: 'block', strong: true, confidence: 0.95, reason: 'listed_host' }),
        },
        exclusive: (fn) => pacer.exclusive(fn),
        pauseAction: () => pacer.pause(),
        resolveNumber: async () => ({ digits, unresolvedLid: false }),
        archiveChat: async () => {},
        blockContact: async () => {
          blocked.push(chatId);
          await pacer.pause();
          return { renamed: true, blocked: true, muted: true, errors: [] };
        },
        recordBlock: async () => {},
      };
    }
    const first = processIncomingMessage(
      {
        type: 'chat',
        body: '登入 https://malicious-block-test.invalid/one',
        chatId: '1@c.us',
        savedContact: false,
        messageId: 'pace-1',
      },
      deps('1', '1@c.us'),
    );
    const second = processIncomingMessage(
      {
        type: 'chat',
        body: '登入 https://malicious-block-test.invalid/two',
        chatId: '1@c.us',
        savedContact: false,
        messageId: 'pace-2',
      },
      deps('1', '1@c.us'),
    );
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.decision.action, 'block');
    assert.equal(b.decision.action, 'block');
    assert.deepEqual(blocked, ['1@c.us', '1@c.us']);
    assert.ok(clock.now() >= 1_006_000);
  });

  it('does not queue an ignored message behind another chat\'s paced writes', async () => {
    const pacer = createActionPacer({ env: { WA_ACTION_GAP_MS: '3000' } });
    let release;
    const busy = pacer.exclusive(() => new Promise((resolve) => { release = resolve; }));
    let queued = 0;
    const deps = {
      env: { LLM_REVIEW_ENABLED: 'false' },
      maskClient: createStubJevlikeClient(),
      exclusive: (fn) => {
        queued += 1;
        return pacer.exclusive(fn);
      },
      pauseAction: () => pacer.pause(),
      resolveNumber: async () => ({ digits: '85290001111', unresolvedLid: false }),
      archiveChat: async () => {},
    };
    const send = (messageId) =>
      processIncomingMessage(
        { type: 'chat', body: '今晚食咩？', chatId: 'a@c.us', savedContact: true, messageId },
        deps,
      );
    const stalled = Symbol('stalled');
    const raced = await Promise.race([
      Promise.all([send('ignore-1'), send('ignore-2')]),
      new Promise((resolve) => setTimeout(() => resolve(stalled), 200)),
    ]);
    release();
    await busy;
    assert.notEqual(raced, stalled, 'ignored messages waited for the write queue');
    assert.deepEqual(raced.map((r) => r.decision.action), ['ignore', 'ignore']);
    assert.equal(queued, 0);
  });
});
