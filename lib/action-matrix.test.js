'use strict';

/**
 * Table-driven lock for the inbound action matrix: sender status × operator mode ×
 * structural evidence × model verdict → WhatsApp writes.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
require('../scripts/block-log-test-setup');

const { processIncomingMessage } = require('./pipeline/handle-incoming');
const { createStubJevlikeClient } = require('../stub-jevlike');
const { llmChatResponse } = require('../test/support/test-llm');

const BODY = {
  plain: '你好，我係你嘅舊同事，有啲嘢想同你講',
  maliciousHost: '登入 https://malicious-block-test.invalid/verify',
  emailHost: '請聯絡 support@hutong.biz',
  lookalike: '登入 https://hsbc.evil.com/login',
};

const CONTEXT = {
  archive: { action: 'archive', strong: true, confidence: 0.9 },
  archiveWeak: { action: 'archive', strong: false, confidence: 0.9 },
  archiveLow: { action: 'archive', strong: true, confidence: 0.5 },
  block: { action: 'block', strong: true, confidence: 0.9 },
  noAction: { action: 'no_action', pitch: false, confidence: 0.9 },
  pitch: { action: 'no_action', pitch: true, confidence: 0.9 },
};

const PRIMARY = {
  scam: { label: 'scam', confidence: 0.9, should_archive: true },
  scamLow: { label: 'scam', confidence: 0.5, should_archive: true },
  archiveOnly: { label: 'not_scam', confidence: 0.9, should_archive: true },
  notScam: { label: 'not_scam', confidence: 0.9, should_archive: false },
};

const NONE = { action: 'ignore', blocked: false, archived: false, labelled: false, deferred: false };
const ARCHIVE_CTX = { ...NONE, action: 'archive', archiveReason: 'context_llm', archived: true };
const ARCHIVE_LLM = { ...NONE, action: 'archive', archiveReason: 'llm_review_scam', archived: true };
const BLOCK = { ...NONE, action: 'block', blockReason: 'malicious_host', blocked: true, archived: true };
const DEFER = { ...NONE, deferred: true };

/**
 * @type {Array<[string, {saved?: boolean|null, mode?: string, restored?: boolean,
 *   body: keyof typeof BODY, context?: Record<string, any>, primary?: Record<string, any>,
 *   maskFails?: boolean, pitchLabel?: boolean}, Record<string, any>]>}
 */
const MATRIX = [
  // Unsaved, automatic, context review (default).
  ['unsaved malicious host + archive → block', { body: 'maliciousHost', context: CONTEXT.archive }, BLOCK],
  ['unsaved malicious host + model block → block', { body: 'maliciousHost', context: CONTEXT.block }, BLOCK],
  ['unsaved malicious host satisfies first-message strong gate', { body: 'maliciousHost', context: CONTEXT.archiveWeak }, BLOCK],
  ['unsaved malicious host + no_action → nothing', { body: 'maliciousHost', context: CONTEXT.noAction }, NONE],
  ['unsaved malicious host + low confidence → nothing', { body: 'maliciousHost', context: CONTEXT.archiveLow }, NONE],
  ['unsaved malicious host + mask failure → nothing', { body: 'maliciousHost', context: CONTEXT.archive, maskFails: true }, NONE],
  ['unsaved email host + archive → archive only', { body: 'emailHost', context: CONTEXT.archive }, { ...ARCHIVE_CTX, blockReason: undefined }],
  ['unsaved email host satisfies first-message strong gate', { body: 'emailHost', context: CONTEXT.archiveWeak }, ARCHIVE_CTX],
  ['unsaved lookalike + archive → archive only', { body: 'lookalike', context: CONTEXT.archive }, ARCHIVE_CTX],
  ['unsaved lookalike + no_action → nothing', { body: 'lookalike', context: CONTEXT.noAction }, NONE],
  ['unsaved plain + archive → archive', { body: 'plain', context: CONTEXT.archive }, ARCHIVE_CTX],
  ['unsaved plain + model block → archive only', { body: 'plain', context: CONTEXT.block }, ARCHIVE_CTX],
  ['unsaved plain first message without strong → warn only', { body: 'plain', context: CONTEXT.archiveWeak }, { ...NONE, warnFirstContact: true }],
  ['held first-contact pitch → warn and label', { body: 'plain', context: { ...CONTEXT.archiveWeak, pitch: true }, pitchLabel: true }, { ...NONE, action: 'label', labelled: true, warnFirstContact: true }],
  ['unsaved plain + low confidence → nothing', { body: 'plain', context: CONTEXT.archiveLow }, NONE],
  ['unsaved plain + pitch → label only', { body: 'plain', context: CONTEXT.pitch, pitchLabel: true }, { ...NONE, action: 'label', labelled: true }],
  ['unsaved plain + pitch (default off) → nothing', { body: 'plain', context: CONTEXT.pitch }, NONE],
  ['held first-contact pitch (default off) → warn only', { body: 'plain', context: { ...CONTEXT.archiveWeak, pitch: true } }, { ...NONE, warnFirstContact: true }],

  // Saved and unknown-status senders never get automatic writes.
  ['saved malicious host + archive → defer', { saved: true, body: 'maliciousHost', context: CONTEXT.archive }, { ...DEFER, action: 'archive' }],
  ['saved plain + archive → defer', { saved: true, body: 'plain', context: CONTEXT.archive }, { ...DEFER, action: 'archive' }],
  ['saved plain + pitch → nothing', { saved: true, body: 'plain', context: CONTEXT.pitch }, NONE],
  ['unknown malicious host + archive → defer', { saved: null, body: 'maliciousHost', context: CONTEXT.archive }, { ...DEFER, action: 'archive' }],
  ['unknown plain + pitch → nothing', { saved: null, body: 'plain', context: CONTEXT.pitch }, NONE],

  // Guided mode computes the same verdict but waits for the operator.
  ['guided unsaved malicious host + archive → defer block', { mode: 'guided', body: 'maliciousHost', context: CONTEXT.archive }, { ...DEFER, action: 'block', blockReason: 'malicious_host' }],
  ['guided unsaved plain + archive → defer archive', { mode: 'guided', body: 'plain', context: CONTEXT.archive }, { ...DEFER, action: 'archive' }],
  ['guided restored unsaved malicious host → defer block', { mode: 'guided', restored: true, body: 'maliciousHost', context: CONTEXT.archive }, { ...DEFER, action: 'block', blockReason: 'malicious_host' }],

  // User-restored chats defer ordinary verdicts; a curated host clears that for unsaved senders.
  ['restored unsaved plain + archive → defer', { restored: true, body: 'plain', context: CONTEXT.archive }, { ...DEFER, action: 'archive' }],
  ['restored unsaved malicious host + archive → block', { restored: true, body: 'maliciousHost', context: CONTEXT.archive }, BLOCK],
  ['restored saved malicious host + archive → defer', { saved: true, restored: true, body: 'maliciousHost', context: CONTEXT.archive }, { ...DEFER, action: 'archive' }],

  // Single-message review (CONTEXT_LLM_ENABLED=false).
  ['primary unsaved malicious host + scam → block', { body: 'maliciousHost', primary: PRIMARY.scam }, BLOCK],
  ['primary unsaved plain + scam → archive', { body: 'plain', primary: PRIMARY.scam }, ARCHIVE_LLM],
  ['primary unsaved plain + low confidence → nothing', { body: 'plain', primary: PRIMARY.scamLow }, NONE],
  ['primary should_archive alone → nothing', { body: 'plain', primary: PRIMARY.archiveOnly }, NONE],
  ['primary unsaved lookalike + not_scam → nothing', { body: 'lookalike', primary: PRIMARY.notScam }, NONE],
  ['primary saved malicious host + scam → defer', { saved: true, body: 'maliciousHost', primary: PRIMARY.scam }, { ...DEFER, action: 'archive' }],
];

async function run({ saved = false, mode, restored, body, context, primary, maskFails, pitchLabel }) {
  const writes = { archive: 0, block: 0, label: 0 };
  const reply = context || primary;
  const llm = { enabled: true, apiUrl: 'http://llm.test/v1', fetchImpl: llmChatResponse({ reason: 'matrix', ...reply }) };
  const out = await processIncomingMessage(
    {
      type: 'chat',
      body: BODY[body],
      chatId: '85260001111@c.us',
      savedContact: saved,
      userRestored: restored === true,
      messageId: 'matrix',
    },
    {
      env: {
        BOT_STATE_DB_PATH: process.env.BOT_STATE_DB_PATH,
        CONTEXT_LLM_ENABLED: context ? 'true' : 'false',
        LLM_REVIEW_MIN_CONFIDENCE: '0.7',
        LLM_REVIEW_COOLDOWN_MS: '0',
        ...(pitchLabel ? { PITCH_LABEL_ENABLED: 'true' } : {}),
      },
      maskClient: maskFails
        ? { async maskMessages() { throw new Error('mask 503'); } }
        : createStubJevlikeClient(),
      llmReview: llm,
      contextLlm: context ? llm : undefined,
      operatorMode: mode,
      resolveNumber: async () => ({ digits: '85260001111', unresolvedLid: false }),
      archiveChat: async () => { writes.archive += 1; },
      blockContact: async () => {
        writes.block += 1;
        return { renamed: true, blocked: true, muted: true, errors: [] };
      },
      labelContact: async () => {
        writes.label += 1;
        return { labelled: true };
      },
      recordBlock: async () => {},
    },
  );
  return { out, writes };
}

describe('action matrix', () => {
  for (const [name, row, expected] of MATRIX) {
    it(name, async () => {
      const { out, writes } = await run(row);
      assert.equal(out.decision.action, expected.action, 'action');
      assert.equal(Boolean(out.decision.warnFirstContact), Boolean(expected.warnFirstContact), 'first-contact warning');
      if ('archiveReason' in expected) assert.equal(out.decision.archiveReason, expected.archiveReason, 'archiveReason');
      if ('blockReason' in expected) assert.equal(out.decision.blockReason, expected.blockReason, 'blockReason');
      assert.equal(out.deferred, expected.deferred, 'deferred');
      assert.equal(out.blocked, expected.blocked, 'blocked');
      assert.equal(out.archived, expected.archived, 'archived');
      assert.equal(out.labelled, expected.labelled, 'labelled');
      assert.equal(writes.block, expected.blocked ? 1 : 0, 'blockContact calls');
      assert.equal(writes.archive, expected.archived ? 1 : 0, 'archiveChat calls');
      assert.equal(writes.label, expected.labelled ? 1 : 0, 'labelContact calls');
    });
  }
});

describe('state that changes while a review is in flight', () => {
  const { processIncomingMessage: process } = require('./pipeline/handle-incoming');
  const { createStubJevlikeClient: stubMask } = require('../stub-jevlike');
  const { llmChatResponse: chatResponse } = require('../test/support/test-llm');

  async function inbound({ body, onReview }) {
    const writes = { archive: 0, block: 0 };
    const live = { operatorMode: 'auto', holdBlock: false, userRestored: false };
    const answer = chatResponse({ action: 'archive', strong: true, confidence: 0.9, reason: 'live' });
    const llm = {
      enabled: true,
      apiUrl: 'http://llm.test/v1',
      fetchImpl: async (...args) => {
        onReview(live);
        return answer(...args);
      },
    };
    const out = await process(
      { type: 'chat', body, chatId: '85260002222@c.us', savedContact: false, messageId: 'live' },
      {
        env: {
          BOT_STATE_DB_PATH: globalThis.process.env.BOT_STATE_DB_PATH,
          CONTEXT_LLM_ENABLED: 'true',
          LLM_REVIEW_MIN_CONFIDENCE: '0.7',
          LLM_REVIEW_COOLDOWN_MS: '0',
        },
        maskClient: stubMask(),
        llmReview: llm,
        contextLlm: llm,
        operatorMode: 'auto',
        liveState: () => live,
        resolveNumber: async () => ({ digits: '85260002222', unresolvedLid: false }),
        archiveChat: async () => { writes.archive += 1; },
        blockContact: async () => {
          writes.block += 1;
          return { renamed: true, blocked: true, muted: true, errors: [] };
        },
        recordBlock: async () => {},
      },
    );
    return { out, writes };
  }

  it('asks instead of archiving when the operator switches to guided mid-review', async () => {
    const { out, writes } = await inbound({
      body: '登入 https://hsbc.evil.com/login', onReview: (live) => { live.operatorMode = 'guided'; },
    });
    assert.equal(out.deferred, true);
    assert.deepEqual(writes, { archive: 0, block: 0 });
  });

  it('asks instead of archiving when the user restores the chat mid-review', async () => {
    const { out, writes } = await inbound({
      body: '登入 https://hsbc.evil.com/login', onReview: (live) => { live.userRestored = true; },
    });
    assert.equal(out.deferred, true);
    assert.deepEqual(writes, { archive: 0, block: 0 });
  });

  it('still blocks a confirmed curated host when the chat is restored mid-review', async () => {
    const { out, writes } = await inbound({
      body: '登入 https://malicious-block-test.invalid/verify', onReview: (live) => { live.userRestored = true; },
    });
    assert.equal(out.blocked, true);
    assert.equal(writes.block, 1);
  });
});
