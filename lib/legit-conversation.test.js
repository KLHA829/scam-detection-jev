'use strict';

const { it, after } = require('node:test');
const assert = require('node:assert/strict');
const { createLegitDeps, loadLegitMessages } = require('../test/support/legit-fpr');
const { processIncomingMessage, recordOutgoingMessage } = require('./handle-incoming');
const { llmChatResponse } = require('./test-llm');

const previousPath = process.env.MALICIOUS_HOSTS_PATH;
process.env.MALICIOUS_HOSTS_PATH = require('./malicious-hosts').DEFAULT_DATA_PATH;
after(() => {
  if (previousPath === undefined) delete process.env.MALICIOUS_HOSTS_PATH;
  else process.env.MALICIOUS_HOSTS_PATH = previousPath;
});

const messages = loadLegitMessages();
const fixture = (id) => messages.find((m) => m.id === id);
const archive = { action: 'archive', confidence: 0.9, strong: false };

// Prior inbound turns get the benign stub. Inject a verdict or failure only on the final turn.
async function replay(message, {
  savedContact = false, verdict = archive, status = 200, review, maskClient,
} = {}) {
  const deps = createLegitDeps();
  const chat = { type: 'chat', chatId: `${message.id}@c.us`, savedContact };
  for (const { fromMe, body } of message.context || []) {
    if (fromMe) {
      assert.ok(recordOutgoingMessage({ ...chat, body }, deps));
    } else {
      const prior = await processIncomingMessage({ ...chat, body }, deps);
      assert.equal(prior.llmReview.action, 'no_action');
    }
  }

  const sent = [];
  const reply = llmChatResponse(verdict, status);
  if (maskClient !== undefined) deps.maskClient = maskClient;
  deps.llmReview = {
    ...deps.llmReview,
    ...review,
    fetchImpl: async (_url, init) => {
      sent.push(JSON.parse(init.body).messages.at(-1).content);
      return reply();
    },
  };
  const out = await processIncomingMessage(
    { ...chat, body: message.body, isForwarded: message.forwarded === true }, deps,
  );
  return { ...out, sent };
}

it('sends the merchant conversation in speaker order with the current phone masked', async () => {
  const out = await replay(fixture('merchant-010'), { verdict: { action: 'no_action', confidence: 0.9 } });
  assert.equal(out.sent.length, 1);
  assert.deepEqual(out.sent[0].match(/(?:user|other):/g), ['user:', 'other:', 'user:', 'other:', 'other:']);
  assert.match(out.sent[0], /iPad.*<PHONE_1>/s);
  assert.doesNotMatch(out.sent[0], /61234567/);
  assert.equal(out.decision.action, 'ignore');
});

it('an incorrect archive with strong=false archives the 12 merchant replies but holds first contacts', async () => {
  const merchants = messages.filter((m) => m.category === 'merchant');
  const hasOwner = (m) => m.context?.some((turn) => turn.fromMe) === true;
  assert.equal(merchants.filter(hasOwner).length, 12);
  assert.equal(merchants.filter((m) => !hasOwner(m)).length, 3);
  for (const message of merchants) {
    const out = await replay(message);
    assert.equal(out.llmReview.action, 'archive', message.id);
    assert.equal(out.llmReview.strong, false, message.id);
    assert.equal(out.archived, hasOwner(message), message.id);
    assert.equal(out.blocked || out.deferred, false, message.id);
    if (hasOwner(message)) {
      const isolated = await replay({ ...message, context: [] });
      assert.equal(isolated.llmReview.action, 'archive', message.id);
      assert.equal(isolated.decision.action, 'ignore', message.id);
    }
  }
});

it('a mistaken verdict can block an unsaved sender quoting a listed URL, while protected contacts defer', async () => {
  const warning = fixture('warning-001');
  const unsaved = await replay(warning);
  assert.equal(unsaved.heuristic.id, 'malicious_host');
  assert.equal(unsaved.blocked, true);
  for (const message of [warning, fixture('merchant-010')]) {
    for (const savedContact of [true, null]) {
      const out = await replay(message, { savedContact });
      assert.equal(out.deferred, true);
      assert.equal(out.archived || out.blocked || out.labelled, false);
    }
  }
  const lookalike = await replay(fixture('warning-010'), { verdict: { ...archive, action: 'block', strong: true } });
  assert.equal(lookalike.heuristic.id, 'lookalike_domain');
  assert.equal(lookalike.archived, true);
  assert.equal(lookalike.blocked, false);
});

it('distinguishes skipped and unavailable reviews from completed reviews without taking action', async () => {
  const brokenMask = { maskMessages: async () => { throw new Error('mask failed'); } };
  for (const [reason, triggered, calls, options] of [
    ['disabled', false, 0, { review: { enabled: false } }],
    ['mask_unavailable', false, 0, { maskClient: null }],
    ['mask_failed', false, 0, { maskClient: brokenMask }],
    ['missing_api_url', true, 0, { review: { apiUrl: '' } }],
    ['llm_http_error', true, 1, { status: 503 }],
    ['invalid_llm_action', true, 1, { verdict: { action: 'unknown' } }],
  ]) {
    for (const message of [fixture('merchant-010'), fixture('warning-001')]) {
      const out = await replay(message, options);
      assert.equal(out.llmTrigger.trigger, triggered, reason);
      assert.equal(triggered ? out.llmReview.reason : out.llmTrigger.skipped, reason);
      assert.equal(out.sent.length, calls, reason);
      assert.notEqual(out.llmReview?.ok, true, reason);
      assert.equal(out.decision.action, 'ignore', reason);
      assert.equal(out.archived || out.blocked || out.deferred || out.labelled, false, reason);
    }
  }
  const low = await replay(fixture('merchant-010'), { verdict: { ...archive, confidence: 0.69 } });
  assert.equal(low.llmReview.ok, true);
  assert.equal(low.decision.action, 'ignore');
});
