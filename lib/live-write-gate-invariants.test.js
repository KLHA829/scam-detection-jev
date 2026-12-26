'use strict';

/**
 * A mode switch or chat restore while a review is in flight gives the same contact writes, from
 * that moment on, as if it had been in place from the start. Driven through handleWaMessage with
 * the change made during the model call and at the start of every transport call.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
require('../scripts/block-log-test-setup');

const { handleWaMessage } = require('../whatsapp-bot');
const { WA_TRANSPORT } = require('./clients/whatsmeow/index');
const { createOperatorState } = require('./store/operator-mode');
const { createActionPacer } = require('./core/action-pacer');
const { createStubJevlikeClient } = require('../stub-jevlike');
const { llmChatResponse } = require('../test/support/test-llm');
const { createRecentContext } = require('./pipeline/context-llm');
const { createBotContactNames } = require('./store/bot-contact-names');
const { createUserRestoredChats } = require('./store/user-restored-chats');

const CHAT = '85260003333@c.us';
const WRITES = new Set(['blockContact', 'saveContactName', 'deleteContactName', 'muteChat', 'archiveChat']);

const SCENARIOS = {
  block: { body: '登入 https://malicious-block-test.invalid/verify', verdict: { action: 'archive', confidence: 0.9 } },
  archive: { body: '你好，請把驗證碼發給我', verdict: { action: 'archive', confidence: 0.9 } },
  label: { body: '你好，我哋有個投資計劃想介紹俾你', verdict: { action: 'no_action', pitch: true, confidence: 0.9 } },
  clear: { body: '唔好意思認錯人', verdict: { action: 'no_action', pitch: false, confidence: 0.9 } },
};

const CHANGES = {
  'switch to guided': ({ operator }) => operator.choose('guided'),
  'restore the chat': ({ restored }) => restored.record(CHAT),
};

/** Which writes the policy allows once the change is in place. */
const ALLOWED_AFTER = {
  block: { 'switch to guided': false, 'restore the chat': true },
  archive: { 'switch to guided': false, 'restore the chat': false },
  label: { 'switch to guided': false, 'restore the chat': false },
  clear: { 'switch to guided': false, 'restore the chat': true },
};

/**
 * @param {import('node:test').TestContext} t
 * @param {keyof typeof SCENARIOS} scenario
 * @param {keyof typeof CHANGES | null} change
 * @param {'before'|'llm'|number|null} at
 */
async function run(t, scenario, change, at) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Chosen, not pinned by OPERATOR_MODE, so the operator can switch mid-review.
  const operator = createOperatorState({ env: {}, filePath: path.join(dir, 'mode.json') });
  operator.choose('auto');
  const restored = createUserRestoredChats({ filePath: path.join(dir, 'restored.json') });
  /** @type {Array<{ name: string, afterChange: boolean }>} */
  const calls = [];
  let changed = false;
  const makeChange = () => {
    if (changed || !change) return;
    changed = true;
    CHANGES[change]({ operator, restored });
  };
  if (at === 'before') makeChange();

  const contact = { id: CHAT, number: '85260003333', isMyContact: false, isMe: false, pushname: 'Ada' };
  const botContactNames = createBotContactNames();
  if (scenario === 'clear') {
    Object.assign(contact, { isMyContact: true, name: '（可疑推銷）' });
    botContactNames.record(contact, contact.number, '（可疑推銷）');
  }
  const chat = { id: CHAT, isGroup: false };
  const raw = {
    getSelfWid: () => 'me@c.us',
    getSelfLid: () => null,
    isSelfChatId: async (id) => id === 'me@c.us',
    getChat: async () => chat,
    getContact: async () => contact,
    getChatContact: async () => contact,
    canBlockContact: () => true,
    blockContact: async () => {},
    saveContactName: async () => {},
    deleteContactName: async () => {},
    muteChat: async () => true,
    archiveChat: async () => {},
    sendText: async () => ({ id: `text-${calls.length}` }),
    sendPoll: async () => ({ id: `poll-${calls.length}` }),
  };
  /** @type {Record<string|symbol, any>} */
  const transport = { [WA_TRANSPORT]: true, name: 'mock', handlers: {}, on() {} };
  for (const [name, fn] of Object.entries(raw)) {
    transport[name] = (...args) => {
      const afterChange = changed;
      if (at === calls.length) makeChange();
      calls.push({ name, afterChange });
      return fn(...args);
    };
  }
  const answer = llmChatResponse(SCENARIOS[scenario].verdict);
  const llm = {
    enabled: true,
    apiUrl: 'http://llm.test/v1',
    fetchImpl: async (...args) => {
      if (at === 'llm') makeChange();
      return answer(...args);
    },
  };
  await handleWaMessage({
    fromMe: false,
    body: SCENARIOS[scenario].body,
    type: 'chat',
    from: CHAT,
    id: 'live-1',
    getChat: async () => chat,
    getContact: async () => contact,
  }, {
    transport,
    pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
    recentContext: createRecentContext(),
    env: {
      BOT_STATE_DB_PATH: process.env.BOT_STATE_DB_PATH,
      CONTEXT_LLM_ENABLED: 'true',
      LLM_REVIEW_MIN_CONFIDENCE: '0.7',
      LLM_REVIEW_COOLDOWN_MS: '0',
      PITCH_LABEL_ENABLED: 'true',
    },
    maskClient: createStubJevlikeClient(),
    llmReview: llm,
    contextLlm: llm,
    operator,
    reviewQueue: null,
    botContactNames,
    userRestoredChats: restored,
  });
  return calls;
}

const writesOf = (calls, filter = () => true) => calls.filter((c) => WRITES.has(c.name) && filter(c)).map((c) => c.name);

describe('state that changes while a review is in flight', () => {
  for (const scenario of Object.keys(SCENARIOS)) {
    for (const change of Object.keys(CHANGES)) {
      it(`${scenario}: "${change}" mid-review gives the writes it would have given from the start`, async (t) => {
        const baseline = await run(t, scenario, null, null);
        assert.ok(writesOf(baseline).length > 0, 'without the change the review writes');
        const preset = await run(t, scenario, change, 'before');
        const allowed = ALLOWED_AFTER[scenario][change];
        assert.equal(writesOf(preset).length > 0, allowed, 'the policy with the change in place from the start');
        if (allowed) assert.deepEqual(writesOf(preset), writesOf(baseline));

        const points = ['llm', ...baseline.map((_, index) => index)];
        for (const at of points) {
          const calls = await run(t, scenario, change, at);
          const after = writesOf(calls, (c) => c.afterChange);
          if (allowed) {
            assert.deepEqual(writesOf(calls), writesOf(baseline), `change at ${at}: allowed writes still run`);
          } else {
            assert.deepEqual(after, [], `change at ${at} (${calls[Number(at)]?.name || at}): no write starts after it`);
          }
        }
      });
    }
  }
});
