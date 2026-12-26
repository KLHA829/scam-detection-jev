'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
require('../scripts/block-log-test-setup');

const { attachHandlers } = require('../whatsapp-bot');
const { WA_TRANSPORT } = require('./clients/whatsmeow/index');
const { createOperatorState } = require('./store/operator-mode');
const { VOIDED_POLL_TEXT } = require('./operator/handlers');
const { prefixBotMessage } = require('./core/bot-message');
const { createReviewQueue } = require('./store/review-queue');
const { createLlmReviewCooldownStore } = require('./store/llm-review-cooldown');
const { createStubJevlikeClient } = require('../stub-jevlike');
const { llmChatResponse } = require('../test/support/test-llm');

const SENDER = '85261114444@c.us';
const ORIGINAL = '登入 https://whatsapp-secure.com/login';
const EDITED = '請即登入 https://whatsapp-secure.com/login';
const CHOICES = { archive: '收埋先，唔封鎖', block: '封鎖佢' };
const WRITES = new Set(['archiveChat', 'blockContact', 'muteChat', 'saveContactName', 'deleteContactName']);

/**
 * Runs a guided review of a scam message, answers its card, and, when editAt is a
 * step index, edits the message right before that step of the operator's action.
 * @param {'archive'|'block'} choice
 * @param {number|null} editAt
 * @param {{editAfterChoice?: boolean}} [options]
 */
async function run(choice, editAt, { editAfterChoice = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guided-edit-void-'));
  try {
    const queue = createReviewQueue({ filePath: path.join(dir, 'queue.json') });
    const env = { LLM_REVIEW_COOLDOWN_MS: '600000', LLM_REVIEW_MIN_CONFIDENCE: '0.7', CONTEXT_LLM_ENABLED: '0', BOT_STATE_DB_PATH: path.join(dir, 'blocks.jsonl') };
    const steps = [];
    const writesAfterEdit = [];
    let armed = false;
    let edited = false;
    let llmCalls = 0;
    let llmCallsAtEdit = 0;
    const contact = { id: SENDER, number: '85261114444', isMyContact: false, isMe: false, pushname: 'Stranger', name: '' };
    const chat = { id: SENDER, isGroup: false };
    const msg = {
      fromMe: false, type: 'chat', body: ORIGINAL, from: SENDER, id: 'msg-scam',
      getChat: async () => chat,
      getContact: async () => contact,
      forward: async () => {},
    };
    const step = async (name) => {
      if (!armed) return;
      if (!WRITES.has(name) && steps.length === editAt && !edited) {
        edited = true;
        llmCallsAtEdit = llmCalls;
        await client.handlers.message_edit(msg, EDITED, ORIGINAL);
      }
      steps.push(name);
      if (edited && WRITES.has(name)) writesAfterEdit.push(name);
    };
    const sent = [];
    const client = {
      [WA_TRANSPORT]: true,
      name: 'mock',
      handlers: {},
      on(event, fn) { this.handlers[event] = fn; },
      getSelfWid: () => 'me@c.us',
      getSelfLid: () => null,
      isSelfChatId: async (id) => id === 'me@c.us',
      initialize: async () => {},
      destroy: async () => {},
      async sendText(_wid, body) { sent.push(body); return { id: `sent-${sent.length}` }; },
      async sendPoll(_wid, { name }) { sent.push({ pollName: name }); return { id: `sent-${sent.length}` }; },
      async getChat(id) { await step('getChat'); return { id, isGroup: false }; },
      async getContact() { await step('getContact'); return contact; },
      async getChatContact() { await step('getContact'); return contact; },
      canBlockContact: (c) => Boolean(c && c.id),
      canUnblockContact: (c) => Boolean(c && c.id),
      async archiveChat() { await step('archiveChat'); },
      async blockContact() { await step('blockContact'); },
      async unblockContact() {},
      async muteChat() { await step('muteChat'); return true; },
      async unmuteChat() { return true; },
      async saveContactName() { await step('saveContactName'); },
      async deleteContactName() { await step('deleteContactName'); },
    };
    attachHandlers(client, {
      env,
      pacer: { exclusive: (fn) => fn(), pause: () => step('pause') },
      recentContext: null,
      cache: null,
      maskClient: createStubJevlikeClient(0.05),
      llmCooldownStore: createLlmReviewCooldownStore({ env }),
      llmReview: {
        enabled: true,
        apiUrl: 'http://llm.test/v1',
        fetchImpl: async (url, options) => {
          llmCalls += 1;
          return llmChatResponse({ action: 'archive', label: 'scam', confidence: 0.9 })(url, options);
        },
      },
      operator: createOperatorState({ env: { OPERATOR_MODE: 'guided' }, filePath: path.join(dir, 'mode.json') }),
      reviewQueue: queue,
    });

    await client.handlers.message(msg);
    const card = queue.findOpenByMessageId('msg-scam');
    assert.ok(card, 'the scam message gets a review card');
    armed = true;
    await client.handlers.vote_update({ selectedOptions: [CHOICES[choice]], parentMessageId: card.pollId });
    armed = false;
    if (editAfterChoice) {
      llmCallsAtEdit = llmCalls;
      await client.handlers.message_edit(msg, EDITED, ORIGINAL);
    }
    const fresh = queue.findOpenByMessageId('msg-scam');
    return { steps, writesAfterEdit, edited, sent, queue, card, fresh, llmCalls, llmCallsAtEdit };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('an edit that voids a claimed review choice', () => {
  for (const choice of /** @type {const} */ (['archive', 'block'])) {
    it(`keeps the cooldown for an edit after the ${choice} choice finished`, async () => {
      const out = await run(choice, null, { editAfterChoice: true });
      assert.equal(out.llmCalls, out.llmCallsAtEdit, 'the cooldown still skips the edited text');
      assert.equal(out.fresh, null, 'no second card for a message the operator already handled');
      assert.equal(out.queue.get(out.card.pollId).voidReason, undefined);
    });
  }

  for (const choice of /** @type {const} */ (['archive', 'block'])) {
    it(`stops every ${choice} write after the edit and asks again about the edited text, at every step`, async () => {
      const dry = await run(choice, null);
      assert.ok(dry.steps.some((s) => WRITES.has(s)), `the ${choice} choice writes when nothing is edited`);
      const editPoints = dry.steps.map((s, i) => (WRITES.has(s) ? -1 : i)).filter((i) => i >= 0);
      assert.ok(editPoints.length > 0);
      for (const editAt of editPoints) {
        const out = await run(choice, editAt);
        const where = `${choice}, edit before step ${editAt} (${dry.steps[editAt]})`;
        assert.equal(out.edited, true, where);
        assert.deepEqual(out.writesAfterEdit, [], `${where}: no write after the edit`);
        const stored = out.queue.get(out.card.pollId);
        assert.equal(stored.resolved, true, `${where}: the answered card stays closed`);
        const wroteBefore = dry.steps.slice(0, editAt).some((s) => WRITES.has(s));
        if (wroteBefore) {
          assert.equal(out.queue.findOpenUnblock().length, 1, `${where}: the block that stands can be undone`);
        } else {
          assert.equal(stored.voidReason, 'edited', `${where}: the answered card is void`);
          assert.ok(out.sent.includes(prefixBotMessage(VOIDED_POLL_TEXT)), `${where}: the operator hears the card is void`);
        }
        assert.ok(out.llmCalls > out.llmCallsAtEdit, `${where}: the edited text is reviewed despite the cooldown`);
        assert.ok(out.fresh && out.fresh.pollId !== out.card.pollId, `${where}: a new card asks about the edited text`);
      }
    });
  }
});
