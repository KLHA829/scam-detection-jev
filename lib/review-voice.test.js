'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setImmediate, setTimeout } = require('node:timers/promises');
const { test } = require('node:test');
const { createReviewQueue } = require('./review-queue');
const { deliverGuidedReview, invalidatePendingGuidedReview } = require('./deliver-review');
const { sendReviewVoice } = require('./review-voice');
const { llmChatResponse } = require('./test-llm');

const guideText = '對方催得太急，似係想你交出資料。最好自己搵可信渠道核實。';
const wav = Buffer.from('fake WAV');

function fixture(t, { guide = guideText, synthesize, send, timeoutMs = 1000, spans, poll } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guided-voice-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const queue = createReviewQueue({ filePath: path.join(dir, 'queue.json') });
  const events = [];
  const session = new AbortController();
  const result = {
    deferred: true, messageId: 'source', chatId: 'sender', decision: { action: 'archive' },
    formattedNumber: '85299990000', pushName: '測試聯絡人',
    reviewMessages: ['即刻轉錢先可以解凍個戶口。驗證碼只可以發畀我。'],
  };
  const options = {
    result, queue, env: {},
    maskClient: {
      async maskMessages(messages) {
        if (messages[0] === guide) events.push(['voice mask', messages[0]]);
        return { messages: messages.map((text) => ({ spans: spans ? spans(text) : [] })) };
      },
    },
    llmReview: {
      apiUrl: 'http://llm.test/v1',
      fetchImpl: llmChatResponse({ guide }),
    },
    forward: async () => events.push(['forward']),
    sendText: async (text) => { events.push(['text', text]); return 'text-id'; },
    sendPoll: async () => { events.push(['poll']); return poll ? poll() : 'poll-id'; },
    voice: {
      ttsClient: {
        timeoutMs,
        async synthesize(text, signal) {
          events.push(['synthesize', text]);
          return synthesize ? synthesize(signal) : wav;
        },
      },
      async send(audio, signal) {
        events.push(['voice', audio]);
        if (send) await send(signal);
      },
      sessionSignal: session.signal,
      isSessionCurrent: () => !session.signal.aborted,
    },
  };
  return { options, events, queue, session };
}

test('guided voice receives only the masked AI guide after text and the persisted poll, once per card', async (t) => {
  let finish;
  const held = new Promise((resolve) => { finish = resolve; });
  const { options, events, queue } = fixture(t, { synthesize: () => held });
  const delivered = await deliverGuidedReview(options);
  assert.equal(delivered.pollId, 'poll-id');
  assert.equal(queue.get('poll-id').resolved, false);
  assert.match(events[1][1], /測試聯絡人/);
  assert.deepEqual(events.map(([step]) => step), ['forward', 'text', 'poll', 'voice mask', 'synthesize']);
  assert.deepEqual(events.at(-1), ['synthesize', guideText]);
  assert.deepEqual(await deliverGuidedReview(options), { skipped: 'duplicate' });
  finish(wav);
  await setImmediate();
  assert.deepEqual(events.filter(([step]) => step === 'voice'), [['voice', wav]]);
});

test('unsafe guides never reach TTS; text and poll remain unchanged', async (t) => {
  for (const [guide, spans, displayedGuide = guide] of [
    ['叫你去 https://www.police.gov.hk，手法可疑。'],
    ['對方叫你交出 １２３４５６。'],
    ['對方話要畀一、二、三、四，唔好照做。'],
    ['對方叫你用 BATC 登入，唔好照做。'],
    ['對方叫你聯絡測試聯絡人，唔好照做。'],
    ['內容有 <NAME_1>，唔好照做。', undefined, '內容有 （資料已遮住），唔好照做。'],
    ['即刻轉錢先可以解凍個戶口。', undefined, 'AI 點睇：暫時解釋唔到'],
    ['對方話要聯絡陳小美，最好再核實。', (text) => {
      const start = text.indexOf('陳小美');
      return start < 0 ? [] : [{ start, end: start + 3, label: 'name' }];
    }],
    [guideText, (text) => { if (text === guideText) throw new Error('mask unavailable'); return []; }],
  ]) {
    await t.test(guide, async (sub) => {
      const { options, events } = fixture(sub, { guide, spans });
      const delivered = await deliverGuidedReview(options);
      assert.equal(delivered.pollId, 'poll-id');
      assert.ok(events[1][1].includes(displayedGuide));
      await setImmediate();
      assert.ok(!events.some(([step]) => step === 'synthesize' || step === 'voice'));
    });
  }
});

test('guided voice blocks copied scam text even when called directly', async (t) => {
  for (const [guide, reviewMessages] of [
    ['即刻轉錢先可以解凍個戶口。', ['即刻轉錢先可以解凍個戶口。驗證碼只可以發畀我。']],
    ['佢叫你『轉帳畀我』，係騙案。', ['轉帳畀我先可以解凍戶口。']],
  ]) {
    await t.test(guide, async () => {
      const calls = [];
      await sendReviewVoice({
        guide,
        result: { pushName: '測試聯絡人', reviewMessages },
        maskClient: { async maskMessages(messages) { return { messages: messages.map(() => ({ spans: [] })) }; } },
        ttsClient: { async synthesize() { calls.push('synthesize'); return wav; } },
        sendVoiceNote: async () => { calls.push('voice'); },
        current: () => true,
        signal: new AbortController().signal,
      });
      assert.deepEqual(calls, []);
    });
  }
});

test('guided voice works without AbortSignal.any', async (t) => {
  const descriptor = Object.getOwnPropertyDescriptor(AbortSignal, 'any');
  Reflect.deleteProperty(AbortSignal, 'any');
  t.after(() => { if (descriptor) Object.defineProperty(AbortSignal, 'any', descriptor); });
  const { options, events } = fixture(t);
  assert.equal((await deliverGuidedReview(options)).pollId, 'poll-id');
  await setImmediate();
  assert.deepEqual(events.at(-1), ['voice', wav]);
});

test('short source replies do not suppress an otherwise safe AI explanation', async (t) => {
  const { options, events } = fixture(t);
  options.result.reviewMessages.push('好。', '可信', '搵 可信');
  assert.equal((await deliverGuidedReview(options)).pollId, 'poll-id');
  await setImmediate();
  assert.deepEqual(events.filter(([step]) => step === 'synthesize' || step === 'voice'), [
    ['synthesize', guideText],
    ['voice', wav],
  ]);
});

test('a copied scam instruction before a comma is not spoken', async (t) => {
  for (const guide of ['轉帳畀我，唔係正常要求。', '轉帳畀我, 唔係正常要求。']) {
    await t.test(guide, async (sub) => {
      const { options, events } = fixture(sub, { guide });
      options.result.reviewMessages = ['轉帳畀我先可以解凍戶口。'];
      assert.equal((await deliverGuidedReview(options)).pollId, 'poll-id');
      assert.ok(events[1][1].includes(guide));
      await setImmediate();
      assert.ok(!events.some(([step]) => step === 'synthesize' || step === 'voice'));
    });
  }
  await t.test('佢叫你『轉帳畀我』，係騙案。', async (sub) => {
    const guide = '佢叫你『轉帳畀我』，係騙案。';
    const { options, events } = fixture(sub, { guide });
    options.result.reviewMessages = ['轉帳畀我先可以解凍戶口。'];
    assert.equal((await deliverGuidedReview(options)).pollId, 'poll-id');
    assert.ok(events[1][1].includes('佢叫你 ，係騙案。'));
    await setImmediate();
    assert.ok(!events.some(([step, text]) => step === 'synthesize' && text.includes('轉帳畀我')));
  });
});

test('copied instructions remain detectable across source punctuation that splits short fragments', async (t) => {
  for (const punctuation of ['‼', '⁇', '！']) {
    await t.test(punctuation, async (sub) => {
      const guide = '對方叫你轉帳畀我，唔好照做。';
      const { options, events } = fixture(sub, { guide });
      options.result.reviewMessages = [`轉帳${punctuation}畀我`];
      assert.equal((await deliverGuidedReview(options)).pollId, 'poll-id');
      assert.ok(events[1][1].includes(guide));
      await setImmediate();
      assert.ok(!events.some(([step]) => step === 'synthesize' || step === 'voice'));
    });
  }
});

test('a synchronous voice setup failure still returns the saved review', async (t) => {
  const { options, events, queue } = fixture(t);
  Object.defineProperty(options.voice.ttsClient, 'timeoutMs', {
    get() { throw new Error('voice setup failed'); },
  });
  const delivered = await deliverGuidedReview(options);
  await setImmediate();
  assert.equal(delivered.skipped, null);
  assert.equal(delivered.pollId, 'poll-id');
  assert.equal(queue.get('poll-id').resolved, false);
  assert.deepEqual(events.map(([step]) => step), ['forward', 'text', 'poll']);
});

test('no voice when disabled, when AI is unavailable, or when the poll falls back to text', async (t) => {
  for (const variant of ['disabled', 'no guide', 'poll failure']) {
    await t.test(variant, async (sub) => {
      const { options, events } = fixture(sub, {
        guide: variant === 'no guide' ? '' : guideText,
        poll: variant === 'poll failure' ? () => { throw Error('poll unavailable'); } : undefined,
      });
      if (variant === 'disabled') delete options.voice;
      assert.ok((await deliverGuidedReview(options)).pollId);
      await setImmediate();
      assert.ok(!events.some(([step]) => step === 'voice mask' || step === 'synthesize' || step === 'voice'));
    });
  }
});

test('a void, edit or account switch while synthesizing prevents the voice note', async (t) => {
  for (const reason of ['void', 'edit', 'switch']) {
    await t.test(reason, async (sub) => {
      let finish;
      let requestSignal;
      const { options, events, session, queue } = fixture(sub, {
        synthesize: (signal) => {
          requestSignal = signal;
          return new Promise((resolve) => { finish = resolve; });
        },
      });
      assert.equal((await deliverGuidedReview(options)).pollId, 'poll-id');
      assert.equal(events.at(-1)[0], 'synthesize');
      if (reason === 'void') queue.voidByMessageId('source', 'edited');
      if (reason === 'edit') invalidatePendingGuidedReview(queue, 'source');
      if (reason === 'switch') session.abort();
      if (reason !== 'void') assert.equal(requestSignal.aborted, true);
      finish(wav);
      await setImmediate();
      assert.ok(!events.some(([step]) => step === 'voice'));
    });
  }
});

test('a synthesis timeout or an upload failure leaves the poll actionable', async (t) => {
  for (const stage of ['synthesis', 'upload']) {
    await t.test(stage, async (sub) => {
      let cancelled = false;
      const { options, events, queue } = fixture(sub, stage === 'synthesis' ? {
        timeoutMs: 10,
        synthesize: (signal) => new Promise((_, reject) => signal.addEventListener('abort', () => {
          cancelled = true;
          reject(new Error('timed out'));
        }, { once: true })),
      } : { send: async () => { throw new Error('upload unavailable'); } });
      assert.equal((await deliverGuidedReview(options)).pollId, 'poll-id');
      if (stage === 'synthesis') {
        await setTimeout(30);
        assert.equal(cancelled, true);
        assert.ok(!events.some(([step]) => step === 'voice'));
      } else {
        await setImmediate();
        assert.deepEqual(events.at(-1), ['voice', wav]);
      }
      assert.equal(queue.get('poll-id').resolved, false);
    });
  }
});
