'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createMaskTypingState } = require('./core/pii-xxx');
const { amountBucket, applySemanticMask, parseChineseNum } = require('./core/semantic-mask');
const { buildLocalEvidenceFacts, canonicalAccountDigits, extractAccountsFromText } = require('./pipeline/local-evidence');
const {
  CONTEXT_SYSTEM_PROMPT,
  SEMANTIC_MASK_LEGEND,
  maskOneForLlm,
  semanticMaskingEnabled,
} = require('./pipeline/context-llm');
const { processIncomingMessage } = require('./pipeline/handle-incoming');
const { createLlmReviewConfig } = require('./pipeline/llm-review');
const { explainSuspicion } = require('./pipeline/review-guide');
const { createStubJevlikeClient } = require('../stub-jevlike');

describe('semantic-mask core', () => {
  it('parses Arabic and Cantonese/Chinese numerals and buckets amounts without raw digits', () => {
    assert.equal(parseChineseNum('38,000'), 38000);
    assert.equal(parseChineseNum('十五'), 15);
    assert.equal(parseChineseNum('三萬'), 30000);
    assert.equal(parseChineseNum('幾千'), 3000);
    assert.equal(amountBucket(50, '港幣'), '<AMOUNT:港幣數十元級>');
    assert.equal(amountBucket(500, '港幣'), '<AMOUNT:港幣數百元級>');
    assert.equal(amountBucket(3500, '港幣'), '<AMOUNT:港幣數千元級>');
    assert.equal(amountBucket(38000, '港幣'), '<AMOUNT:港幣數萬元級>');
    assert.equal(amountBucket(250000, '港幣'), '<AMOUNT:港幣十萬元以上>');
  });

  it('abstracts amounts, durations, clocks, and residual numbers outside existing tags', () => {
    const state = createMaskTypingState();
    const first = applySemanticMask(
      '請於 10分鐘 內轉帳 HKD 38,000 到 <ACCOUNT_1>，單號 A-402，晚上 20:15 前通知 <NAME_1>',
      state,
    );
    assert.ok(first.includes('<DURATION:數十分鐘>'), first);
    assert.ok(first.includes('<AMOUNT:港幣數萬元級>'), first);
    assert.ok(first.includes('<ACCOUNT_1>'), first);
    assert.ok(first.includes('<NAME_1>'), first);
    assert.ok(first.includes('<VALUE_1>'), first);
    assert.ok(first.includes('<CLOCK>'), first);
    assert.equal(first.includes('38,000'), false);
    assert.equal(first.includes('A-402'), false);
    assert.equal(first.includes('20:15'), false);

    // Same residual code reuses the same neutral <VALUE_1> across turns.
    const second = applySemanticMask('再確認單號 A-402 同埋 ４８２９，唔係三萬蚊', state);
    assert.ok(second.includes('<VALUE_1>'), second);
    assert.ok(second.includes('<VALUE_2>'), second);
    assert.ok(second.includes('<AMOUNT:港幣數萬元級>'), second);
    assert.equal(second.includes('４８２９'), false);
  });

  it('preserves protected official host ranges verbatim', () => {
    const text = '請到 https://payme.hsbc:443/b 轉 $500';
    const start = text.indexOf('https://payme.hsbc:443/b');
    const end = start + 'https://payme.hsbc:443/b'.length;
    const masked = applySemanticMask(text, createMaskTypingState(), {
      preserveRanges: [{ start, end }],
    });
    assert.equal(masked, '請到 https://payme.hsbc:443/b 轉 <AMOUNT:港幣數百元級>');
  });

  it('masks underscore, angle-bracket, and fake-tag digit bypasses while preserving real placeholders', () => {
    const state = createMaskTypingState();
    const out = applySemanticMask(
      '查 REF_12345 同 <5000 或 5000> 同 <NOTE:12345678> 同 <5000元，聯絡 <PHONE_1>',
      state,
    );
    assert.ok(out.includes('<PHONE_1>'), out);
    assert.ok(out.includes('<AMOUNT:港幣數千元級>'), out);
    assert.equal(out.includes('12345'), false, out);
    assert.equal(out.includes('5000'), false, out);
    assert.equal(out.includes('12345678'), false, out);
    const stripped = out.replace(/<(?:PHONE|VALUE)_\d+>|<AMOUNT:[^<>]+>/g, '');
    assert.equal(/\d/.test(stripped), false, `residual digit in: ${out}`);
  });
});

describe('local-evidence adapter', () => {
  it('normalizes account digits in memory and avoids overmatching order or reference numbers', () => {
    assert.equal(canonicalAccountDigits('012-345678-901'), '012345678901');
    assert.equal(canonicalAccountDigits('12345'), null);
    assert.deepEqual(extractAccountsFromText('新戶口 012-345678-901'), ['012345678901']);
    assert.deepEqual(extractAccountsFromText('請轉帳到 123456789012'), ['123456789012']);
    assert.deepEqual(extractAccountsFromText('訂單號 123456789012'), []);
    assert.deepEqual(extractAccountsFromText('order 987654321098 ref 012-345678-901'), []);

    const facts = buildLocalEvidenceFacts({
      chatId: 'bec@c.us',
      turns: [{ fromMe: false, body: '新戶口 012-345678-901，請今日轉帳' }],
      maskedTranscript: '[1] other: 舊 <ACCOUNT_1>\n[2] other: 新 <ACCOUNT_2>',
      savedContact: true,
      isForwarded: true,
      stores: {
        hasPriorHistory: () => true,
        getVerifiedPayeeAccounts: () => ['999-888777-666'],
        getVerificationStatus: () => 'NOT_COMPLETED',
      },
    });

    const joined = facts.join(' ');
    assert.ok(joined.includes('saved contact'), joined);
    assert.ok(joined.includes('prior chat history'), joined);
    assert.ok(joined.includes('marked as forwarded'), joined);
    assert.ok(joined.includes('differs from the previously verified payee account'), joined);
    assert.ok(joined.includes('independent payee verification has not been completed'), joined);
    assert.ok(joined.includes('more than one distinct payment account token'), joined);
    assert.equal(joined.includes('012345678901'), false);
    assert.equal(joined.includes('999888777666'), false);
  });

  it('omits prior-history facts when no trusted history store is supplied', () => {
    const facts = buildLocalEvidenceFacts({
      chatId: 'saved-first@c.us',
      turns: [{ fromMe: false, body: '你好' }],
      savedContact: true,
    });
    assert.deepEqual(facts, ['Checked on this device: the sender is a saved contact.']);
  });

  it('fails closed when local stores throw or return unknown', () => {
    const facts = buildLocalEvidenceFacts({
      chatId: 'err@c.us',
      turns: [{ fromMe: false, body: '戶口 012-345678-901' }],
      savedContact: null,
      stores: {
        hasPriorHistory: () => { throw new Error('db down'); },
        getVerifiedPayeeAccounts: () => { throw new Error('db down'); },
        getVerificationStatus: () => { throw new Error('db down'); },
      },
    });
    assert.deepEqual(facts, []);
  });
});

describe('SEMANTIC_MASKING_ENABLED toggle & pipeline integration', () => {
  it('defaults on and respects explicit env toggle', () => {
    assert.equal(semanticMaskingEnabled({}), true);
    assert.equal(semanticMaskingEnabled({ SEMANTIC_MASKING_ENABLED: '0' }), false);
    assert.equal(semanticMaskingEnabled({ SEMANTIC_MASKING_ENABLED: 'false' }), false);
    assert.equal(semanticMaskingEnabled({ SEMANTIC_MASKING_ENABLED: 'true' }), true);
    assert.equal(semanticMaskingEnabled({ SEMANTIC_MASKING_ENABLED: '1' }), true);
  });

  it('maskOneForLlm toggles cleanly between pure v5 and V12.1 semantic masking', () => {
    const text = '請喺 10分鐘 內經 https://payme.hsbc 轉帳 HKD 38,000，單號 A-402';
    const v5 = maskOneForLlm(text, [], null, { env: { SEMANTIC_MASKING_ENABLED: 'false' } });
    assert.equal(v5, text);

    const v12 = maskOneForLlm(text, [], null, { env: { SEMANTIC_MASKING_ENABLED: 'true' } });
    assert.ok(v12.includes('https://payme.hsbc'), v12);
    assert.ok(v12.includes('<DURATION:數十分鐘>'), v12);
    assert.ok(v12.includes('<AMOUNT:港幣數萬元級>'), v12);
    assert.ok(v12.includes('<VALUE_1>'), v12);
    assert.equal(v12.includes('38,000'), false);
    assert.equal(v12.includes('A-402'), false);
  });

  it('wires semantic masking + local evidence through processIncomingMessage when enabled and reverts cleanly when disabled', async () => {
    const calls = [];
    const fetchImpl = async (_url, init) => {
      calls.push(JSON.parse(init.body));
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  action: 'no_action',
                  pitch: false,
                  strong: false,
                  confidence: 0.9,
                  reason: 'ok',
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const baseEnv = {
      LLM_REVIEW_API_URL: 'http://llm.test/v1',
      LLM_REVIEW_API_KEY: 'test-key',
      LLM_REVIEW_MIN_CONFIDENCE: '0.7',
      LLM_REVIEW_COOLDOWN_MS: '0',
      CONTEXT_LLM_ENABLED: '1',
      BOT_STATE_DB_PATH: process.env.BOT_STATE_DB_PATH,
    };

    const input = {
      type: 'chat',
      body: '請於 15分鐘 內轉 HKD 38,000 到 012-345678-901，參考號 B-99',
      chatId: 'sem-on@c.us',
      savedContact: false,
      isForwarded: true,
    };

    // Enabled: V12.1 semantic masking + local evidence notes
    const envOn = { ...baseEnv, SEMANTIC_MASKING_ENABLED: 'true' };
    await processIncomingMessage(input, {
      env: envOn,
      maskClient: createStubJevlikeClient(),
      llmReview: { ...createLlmReviewConfig(envOn), fetchImpl },
      localEvidenceStores: {
        hasPriorHistory: () => false,
        getVerifiedPayeeAccounts: () => ['999-888777-666'],
      },
      resolveNumber: async () => ({ digits: '85261234567', unresolvedLid: false }),
    });

    assert.equal(calls.length, 1);
    const sysOn = calls[0].messages[0].content;
    const usrOn = calls[0].messages[1].content;
    assert.ok(sysOn.includes(SEMANTIC_MASK_LEGEND), sysOn);
    assert.ok(sysOn.includes('<device_verified_facts>'), sysOn);
    assert.ok(sysOn.includes('unsaved contact'), sysOn);
    assert.ok(sysOn.includes('marked as forwarded'), sysOn);
    assert.ok(sysOn.includes('differs from the previously verified payee account'), sysOn);
    assert.equal(sysOn.includes('012345678901'), false);
    assert.equal(sysOn.includes('999888777666'), false);
    assert.ok(usrOn.includes('<AMOUNT:港幣數萬元級>'), usrOn);
    assert.ok(usrOn.includes('<DURATION:數十分鐘>'), usrOn);
    assert.ok(usrOn.includes('<VALUE_1>'), usrOn);
    assert.equal(usrOn.includes('38,000'), false);
    assert.equal(usrOn.includes('B-99'), false);

    // Disabled: reverts cleanly to pure v5
    const envOff = { ...baseEnv, SEMANTIC_MASKING_ENABLED: 'false' };
    await processIncomingMessage(
      { ...input, chatId: 'sem-off@c.us' },
      {
        env: envOff,
        maskClient: createStubJevlikeClient(),
        llmReview: { ...createLlmReviewConfig(envOff), fetchImpl },
        resolveNumber: async () => ({ digits: '85261234567', unresolvedLid: false }),
      },
    );

    assert.equal(calls.length, 2);
    const sysOff = calls[1].messages[0].content;
    const usrOff = calls[1].messages[1].content;
    assert.equal(sysOff, CONTEXT_SYSTEM_PROMPT);
    assert.ok(usrOff.includes('38,000'), usrOff);
    assert.ok(usrOff.includes('B-99'), usrOff);
  });

  it('appends SEMANTIC_MASK_LEGEND on single-message review and guided explanations when enabled', async () => {
    const singleCalls = [];
    const singleFetch = async (_url, init) => {
      singleCalls.push(JSON.parse(init.body));
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  label: 'not_scam',
                  confidence: 0.9,
                  signals: [],
                  should_archive: false,
                  reason: 'ok',
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const singleEnv = {
      LLM_REVIEW_API_URL: 'http://llm.test/v1',
      LLM_REVIEW_API_KEY: 'test-key',
      LLM_REVIEW_MIN_CONFIDENCE: '0.7',
      LLM_REVIEW_COOLDOWN_MS: '0',
      CONTEXT_LLM_ENABLED: '0',
      SEMANTIC_MASKING_ENABLED: 'true',
      BOT_STATE_DB_PATH: process.env.BOT_STATE_DB_PATH,
    };
    await processIncomingMessage(
      { type: 'chat', body: '請於 10分鐘 內轉 $500，單號 A-402', chatId: 'single-sem@c.us', savedContact: false },
      {
        env: singleEnv,
        maskClient: createStubJevlikeClient(),
        llmReview: { ...createLlmReviewConfig(singleEnv), fetchImpl: singleFetch },
        resolveNumber: async () => ({ digits: '85261234567', unresolvedLid: false }),
      },
    );
    assert.equal(singleCalls.length, 1);
    assert.ok(singleCalls[0].messages[0].content.includes(SEMANTIC_MASK_LEGEND));
    assert.ok(singleCalls[0].messages[1].content.includes('<VALUE_1>'));

    const guideCalls = [];
    const guideFetch = async (_url, init) => {
      guideCalls.push(JSON.parse(init.body));
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ guide: 'impersonation' }) } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };
    await explainSuspicion({
      messages: ['請於 10分鐘 內轉 $500，單號 A-402'],
      maskClient: createStubJevlikeClient(),
      llmOptions: { fetchImpl: guideFetch },
      env: singleEnv,
    });
    assert.equal(guideCalls.length, 1);
    assert.ok(guideCalls[0].messages[0].content.includes(SEMANTIC_MASK_LEGEND));
    assert.ok(guideCalls[0].messages[1].content.includes('<VALUE_1>'));
  });

  it('ignores sender-typed literal <ACCOUNT_n> strings when detecting multiple payment accounts', () => {
    const forged = buildLocalEvidenceFacts({
      chatId: 'forge@c.us',
      turns: [{ fromMe: false, body: 'Please transfer to <ACCOUNT_1> or <ACCOUNT_2>' }],
      maskedTranscript: '[1] other: Please transfer to <ACCOUNT_1> or <ACCOUNT_2>',
      savedContact: false,
    });
    assert.equal(
      forged.some((f) => f.includes('more than one distinct payment account token')),
      false,
    );

    const real = buildLocalEvidenceFacts({
      chatId: 'real@c.us',
      turns: [
        { fromMe: false, body: '轉去 123-456789-012' },
        { fromMe: false, body: '或者轉去 987-654321-098' },
      ],
      maskedTranscript: '[1] other: 轉去 <ACCOUNT_1>\n[2] other: 或者轉去 <ACCOUNT_2>',
      savedContact: false,
    });
    assert.equal(
      real.some((f) => f.includes('more than one distinct payment account token')),
      true,
    );
  });
});
