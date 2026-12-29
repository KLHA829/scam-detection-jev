'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { explainSuspicion } = require('./pipeline/review-guide');
const {
  optionLabels,
  SETUP_OPTIONS,
  localFacts,
  parseSetupChoice,
} = require('./core/review-prompt');
const { defaultReviewQueuePath } = require('./store/review-queue');
const { reviewContactName } = require('./operator/deliver-review');
const { defaultOperatorModePath } = require('./store/operator-mode');
const {
  serializedId,
  messageIdOf,
  parentIdFromVote,
  selectedVoteNames,
} = require('./operator/self-chat');
const { JevlikeClient, JevlikeError } = require('./clients/jevlike-client');
const { isLidId } = require('./core/lid');
const { startStubServer } = require('../stub-jevlike');
const { defaultBlockLogPath } = require('./store/block-log');
const { maskMessagesForLlm } = require('./pipeline/context-llm');

describe('review and routing helpers', () => {
  it('keeps the latest guide bodies and names a block contact', () => {
    assert.deepEqual(optionLabels(SETUP_OPTIONS), ['每次問我先', '幫我自動處理']);
    assert.equal(parseSetupChoice('每次問我先'), 'guided');
    assert.equal(parseSetupChoice('幫我自動處理（建議）'), 'auto');
    // Polls sent with the earlier wording must still be answerable.
    assert.equal(parseSetupChoice('逐條問我'), 'guided');
    assert.equal(parseSetupChoice('自動封鎖同封存'), 'auto');
    const facts = localFacts({
      decision: { action: 'archive', archiveReason: 'llm_review_scam' },
      savedContact: true,
      pushName: 'Ada',
      digits: '85260000000',
    });
    assert.match(facts, /Ada/);
    assert.doesNotMatch(facts, /分數/);
    assert.equal(
      reviewContactName({
        savedContact: false,
        decision: { contactName: '封鎖·惡意域名' },
      }),
      '封鎖·惡意域名',
    );
    assert.equal(reviewContactName({ savedContact: true }), null);
  });

  it('extracts serialized/message/parent/vote metadata helpers', () => {
    assert.equal(serializedId({ _serialized: 'abc' }), 'abc');
    assert.equal(messageIdOf({ id: 'm1' }), 'm1');
    assert.equal(parentIdFromVote({ parentMessageId: 'poll-9' }), 'poll-9');
    assert.deepEqual(selectedVoteNames({ selectedOptions: [{ name: '只封存' }, '留低'] }), ['只封存', '留低']);
  });
});

describe('mask and score clients', () => {
  it('rejects a mask payload that would leave the text raw', async () => {
    const client = new JevlikeClient({
      baseURL: 'http://mask.test',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ messages: [{}] });
        },
      }),
    });
    await assert.rejects(() => client.maskMessages(['電話91234567']), JevlikeError);
    assert.throws(() => maskMessagesForLlm(['電話91234567'], { messages: [{}] }), /incomplete mask/);
    const explained = await explainSuspicion({
      messages: ['電話91234567'],
      maskClient: client,
      llmOptions: {
        apiUrl: 'http://llm.test/v1',
        fetchImpl: async () => {
          throw new Error('should not be called');
        },
      },
      env: {},
    });
    assert.equal(explained.skipped, 'mask_failed');
  });

  it('checks health and masks through the stub server', async () => {
    const server = await startStubServer({ port: 0 });
    try {
      const port = server.address().port;
      const health = await fetch(`http://127.0.0.1:${port}/health`);
      const healthJson = await health.json();
      assert.equal(healthJson.ok, true);
      assert.equal(healthJson.pii_mask, true);
      const masked = await fetch(`http://127.0.0.1:${port}/v1/mask`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: ['電話91234567'] }),
      });
      const maskJson = await masked.json();
      assert.ok(Array.isArray(maskJson.messages[0].spans));
    } finally {
      await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
});

describe('small pure helpers', () => {
  it('covers default path env overrides and lid detection', () => {
    assert.match(defaultReviewQueuePath({ REVIEW_QUEUE_PATH: '/tmp/q.json' }), /q\.json$/);
    assert.match(defaultOperatorModePath({ OPERATOR_MODE_PATH: '/tmp/mode.json' }), /mode\.json$/);
    assert.match(defaultBlockLogPath({ BOT_STATE_DB_PATH: '/tmp/blocks.jsonl' }), /blocks\.jsonl$/);
    assert.equal(isLidId('123@lid'), true);
  });
});

describe('stub server rejects a bad mask body', () => {
  it('returns 422 for a non-list', async () => {
    const server = await startStubServer({ port: 0 });
    try {
      const port = server.address().port;
      const res = await fetch(`http://127.0.0.1:${port}/v1/mask`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: 'nope' }),
      });
      assert.equal(res.status, 422);
      const missing = await fetch(`http://127.0.0.1:${port}/nope`);
      assert.equal(missing.status, 404);
    } finally {
      await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
});
