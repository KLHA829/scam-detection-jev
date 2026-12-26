'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { reviewOpeningMessages } = require('./pipeline/context-llm');
const { createRecentContext, maskOneForLlm, CONTEXT_SYSTEM_PROMPT } = require('./pipeline/context-llm');
const { withOfficialHosts } = require('./pipeline/llm-review');
const { officialHosts } = require('./pipeline/link-rules');

function spansFor(body) {
  // mask every digit run as the neural head would
  const spans = [];
  for (const m of body.matchAll(/[0-9+][0-9 ]{5,}/g)) spans.push({ start: m.index, end: m.index + m[0].length });
  return { spans };
}

describe('mask token consistency across reviews of one chat', () => {
  it('keeps one token per value and never shares one token across values', async () => {
    const ctx = createRecentContext({ turns: 10 });
    const chatId = 'consistency@c.us';
    const maskClient = {
      maskMessages: async (bodies) => ({ messages: bodies.map(spansFor) }),
    };
    const seen = [];
    const llmOptions = {
      apiUrl: 'http://llm.test/v1',
      fetchImpl: async (_url, opts) => {
        seen.push(JSON.parse(opts.body));
        return new Response(
          JSON.stringify({ choices: [{ message: { content: '{"action":"no_action","confidence":0.9,"reason":"ok"}' } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    };
    // review 1: phone A arrives; review 2: different phone B arrives.
    ctx.push(chatId, '我個號碼係 6123 4567', { messageId: 'm1' });
    await reviewOpeningMessages({
      turns: [{ fromMe: false, body: '我個號碼係 6123 4567' }],
      maskClient, llmOptions, env: {}, maskCache: ctx.maskCache(chatId),
    });
    ctx.push(chatId, '唔該轉去 9876 5432', { messageId: 'm2' });
    await reviewOpeningMessages({
      turns: [
        { fromMe: false, body: '我個號碼係 6123 4567' },
        { fromMe: false, body: '唔該轉去 9876 5432，舊號係 6123 4567' },
      ],
      maskClient, llmOptions, env: {}, maskCache: ctx.maskCache(chatId),
    });
    const transcript2 = seen[1].messages.find((m) => m.role === 'user').content;
    const tokenA = transcript2.match(/<PHONE_\d+>/g);
    assert.ok(tokenA, transcript2);
    const unique = new Set(tokenA);
    assert.equal(unique.size, 2, `two different numbers must not share one token: ${transcript2}`);
    // The repeated 6123 4567 in the fresh turn must reuse the same token the
    // cached turn carries — same value, same token, across batches.
    const perLine = transcript2.split('\n').filter((line) => line.startsWith('[')).map((line) => line.match(/<PHONE_\d+>/g) || []);
    assert.equal(perLine.length >= 2 ? perLine[1].filter((t) => perLine[0].includes(t)).length : 0, 1,
      `the repeated number must reuse its token across batches: ${transcript2}`);
  });
});

describe('official host vouching', () => {
  it('does not vouch for a host glued to a mask token', () => {
    assert.deepEqual(officialHosts('登入 https://hsbc.com.hk/secure 即刻').map((h) => h.host), ['hsbc.com.hk']);
    assert.deepEqual(officialHosts('https://hsbc.com.hk<PII_1>'), []);
    assert.deepEqual(officialHosts('<PII_1>hsbc.com.hk/x'), []);
  });

  it('masks the whole non-official host instead of leaving an official-looking fragment', () => {
    const text = '登入 https://payme.hsbc.evil.com/login';
    const start = text.indexOf('evil.com');
    const masked = maskOneForLlm(text, [{ start, end: start + 'evil.com'.length }]);
    assert.match(masked, /https:\/\/<URL_1>\/login/);
    assert.equal(masked.includes('payme.hsbc'), false);
    assert.equal(withOfficialHosts(CONTEXT_SYSTEM_PROMPT, masked), CONTEXT_SYSTEM_PROMPT);
  });

  it('masks official-looking hosts embedded in another URL tail instead of vouching them', () => {
    for (const text of [
      '睇 https://evil.com/?next=https://payme.hsbc/login',
      '睇 https://evil.com/?next=payme.hsbc/login',
      'https://example.com:99999/?next=https://payme.hsbc/login',
      'https://example.com:abc/?next=https://payme.hsbc/login',
      'https://example.com:80;a/?next=https://payme.hsbc/login',
      'https://[bad]/?next=https://payme.hsbc/login',
      'https://payme.hsbc(1).evil.com/login',
      '聯絡 "https://payme.hsbc/login"@evil.com 查詢',
      'https://hsbc.com:whatsapp.com@hsbc.com/',
    ]) {
      const masked = maskOneForLlm(text, []);
      assert.equal(masked.includes('payme.hsbc'), false, masked);
      assert.equal(withOfficialHosts(CONTEXT_SYSTEM_PROMPT, masked), CONTEXT_SYSTEM_PROMPT);
    }
    const captioned = maskOneForLlm('查詢?https://payme.hsbc/login', []);
    assert.equal(captioned.includes('payme.hsbc'), true, captioned);
    assert.notEqual(withOfficialHosts(CONTEXT_SYSTEM_PROMPT, captioned), CONTEXT_SYSTEM_PROMPT);
  });

  it('vouches official URLs in angle brackets and compact JSON payloads', () => {
    for (const text of [
      '<https://payme.hsbc>',
      '{"url":"https://payme.hsbc/a","email":"a@b.com"}',
    ]) {
      const masked = maskOneForLlm(text, []);
      assert.equal(masked.includes('payme.hsbc'), true, masked);
      assert.notEqual(withOfficialHosts(CONTEXT_SYSTEM_PROMPT, masked), CONTEXT_SYSTEM_PROMPT);
    }
  });
});

describe('mask typing-state pruning', () => {
  it('prunes evicted PII values while active tokens stay stable and new values never collide', () => {
    const ctx = createRecentContext({ limit: 2, receiptLimit: 2 });
    const chatId = 'prune@c.us';
    const maskAndCache = (body) => {
      const masked = maskOneForLlm(body, spansFor(body).spans, state);
      cache.set(body, masked);
      return masked;
    };

    const bodyA = '我個號碼係 6123 4567';
    const bodyB = '唔該轉去 9876 5432';
    ctx.push(chatId, bodyA, { messageId: 'a' });
    const cache = ctx.maskCache(chatId);
    const state = cache.state();
    maskAndCache(bodyA);
    const tokenA = state.tokenByText.get('6123 4567');
    assert.match(tokenA, /^<PHONE_1>$/);

    ctx.push(chatId, bodyB, { messageId: 'b' });
    const maskedB = maskAndCache(bodyB);
    const tokenB = state.tokenByText.get('9876 5432');
    assert.match(tokenB, /^<PHONE_2>$/);
    assert.ok(maskedB.includes(tokenB));

    ctx.push(chatId, '普通一句', { messageId: 'c' });
    assert.equal(state.tokenByText.has('6123 4567'), false, 'evicted PII mapping must be pruned');
    assert.equal(state.tokenByText.get('9876 5432'), tokenB, 'active PII token must stay stable');
    assert.equal(state.countByType.get('PHONE'), 2, 'token numbering must stay monotonic');

    const bodyC = '新號碼 5555 6666';
    ctx.push(chatId, bodyC, { messageId: 'd' });
    const maskedC = maskAndCache(bodyC);
    const tokenC = state.tokenByText.get('5555 6666');
    assert.match(tokenC, /^<PHONE_3>$/);
    assert.notEqual(tokenC, tokenB);
    assert.ok(maskedC.includes(tokenC));
  });
});
