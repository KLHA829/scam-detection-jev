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
const { createReviewQueue } = require('./store/review-queue');
const { createBotContactNames } = require('./store/bot-contact-names');
const { createLlmReviewCooldownStore } = require('./store/llm-review-cooldown');
const { createStubJevlikeClient } = require('../stub-jevlike');
const { llmChatResponse } = require('../test/support/test-llm');
const { withDb } = require('./store/db');

const OWNER = '85290000000@c.us';
const SENDER = '85261117777@c.us';
const PITCH = '（可疑推銷）';
const WRITES = new Set([
  'forward', 'sendText', 'sendPoll', 'archiveChat', 'blockContact', 'muteChat', 'saveContactName', 'deleteContactName',
]);

const SCENARIOS = {
  'automatic block': {
    mode: 'auto',
    body: '登入 https://malicious-block-test.invalid/login',
    verdict: { action: 'archive', label: 'scam', confidence: 0.95 },
    expect: ['blockContact', 'archiveChat'],
  },
  'automatic pitch label': {
    mode: 'auto',
    context: true,
    body: '最新優惠，今日買二送一',
    verdict: { action: 'no_action', label: 'not_scam', pitch: true, confidence: 0.9 },
    expect: ['saveContactName'],
  },
  'automatic label clear': {
    mode: 'auto',
    context: true,
    body: '你好，我係你鄰居陳太',
    labelled: true,
    verdict: { action: 'no_action', label: 'not_scam', pitch: false, confidence: 0.9 },
    expect: ['deleteContactName'],
  },
  'guided review': {
    mode: 'guided',
    body: '登入 https://whatsapp-secure.com/login',
    verdict: { action: 'archive', label: 'scam', confidence: 0.9 },
    expect: ['sendText', 'sendPoll'],
  },
  'edit re-review': {
    mode: 'guided',
    body: '登入 https://whatsapp-secure.com/login',
    edit: '請即登入 https://whatsapp-secure.com/login',
    verdict: { action: 'archive', label: 'scam', confidence: 0.9 },
    expect: ['sendText', 'sendPoll'],
  },
};

const TRIGGERS = {
  logout: (client) => client.handlers.qr('qr-after-logout'),
  'account change': (client) => { client.selfWid = '85299999999@c.us'; },
};

/**
 * @param {keyof typeof SCENARIOS} name
 * @param {{ trigger?: keyof typeof TRIGGERS, at?: number, during?: string, editWhileLoggedOut?: boolean }} [options]
 */
async function run(name, { trigger, at = -1, during, editWhileLoggedOut = false } = {}) {
  const scenario = SCENARIOS[name];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-writes-'));
  try {
    const steps = [];
    const writesAfter = [];
    let armed = false;
    let fired = false;
    const env = {
      LLM_REVIEW_COOLDOWN_MS: '600000',
      LLM_REVIEW_MIN_CONFIDENCE: '0.7',
      CONTEXT_LLM_ENABLED: scenario.context ? '1' : '0',
      BOT_STATE_DB_PATH: path.join(dir, 'blocks.jsonl'),
      PITCH_LABEL_ENABLED: 'true',
    };
    const botContactNames = createBotContactNames({ filePath: path.join(dir, 'names.json') });
    const queue = createReviewQueue({ filePath: path.join(dir, 'queue.json') });
    const contact = scenario.labelled
      ? { id: SENDER, number: '85261117777', isMyContact: true, isMe: false, name: PITCH, pushname: 'Chan' }
      : { id: SENDER, number: '85261117777', isMyContact: false, isMe: false, name: '', pushname: 'Chan' };
    const fire = () => {
      fired = true;
      TRIGGERS[/** @type {keyof typeof TRIGGERS} */ (trigger)](client);
    };
    const step = async (kind) => {
      if (!armed) return;
      if (trigger && !fired && !WRITES.has(kind) && steps.length === at) fire();
      steps.push(kind);
      if (fired && WRITES.has(kind)) writesAfter.push(kind);
      if (trigger && !fired && kind === during) fire();
    };
    const msg = {
      fromMe: false, type: 'chat', body: scenario.body, from: SENDER, id: 'msg-1',
      getChat: async () => { await step('getChat'); return { id: SENDER, isGroup: false }; },
      getContact: async () => { await step('getContact'); return contact; },
      forward: async () => { await step('forward'); },
    };
    let sent = 0;
    let lastPollId = null;
    const client = {
      [WA_TRANSPORT]: true,
      name: 'mock',
      selfWid: OWNER,
      handlers: {},
      on(event, fn) { this.handlers[event] = fn; },
      getSelfWid() { return this.selfWid; },
      getSelfLid: () => null,
      async isSelfChatId(id) { return id === this.selfWid; },
      initialize: async () => {},
      destroy: async () => {},
      async sendText() { await step('sendText'); return { id: `sent-${++sent}` }; },
      async sendPoll() {
        lastPollId = `sent-${++sent}`;
        await step('sendPoll');
        return { id: lastPollId };
      },
      async forwardMessage() { await step('forward'); },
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
          await step('llm');
          return llmChatResponse(scenario.verdict)(url, options);
        },
      },
      operator: createOperatorState({ env: { OPERATOR_MODE: scenario.mode }, filePath: path.join(dir, 'mode.json') }),
      reviewQueue: queue,
      botContactNames,
    });
    client.handlers.ready();
    if (scenario.labelled) botContactNames.record(contact, '85261117777', PITCH, { extraIds: [SENDER] });
    const queueFile = path.join(dir, 'queue.json');
    const readSaved = () => {
      if (!fs.existsSync(queueFile)) return null;
      return {
        items: withDb(queueFile, (db) => {
          const rows = db.prepare('SELECT poll_id, data_json FROM review_items ORDER BY rowid ASC').all();
          return Object.fromEntries(rows.map((row) => [String(row.poll_id), JSON.parse(String(row.data_json))]));
        }),
      };
    };
    if (editWhileLoggedOut) {
      await client.handlers.message(msg);
      const pollId = lastPollId;
      client.handlers.qr('qr-before-edit');
      let handled = false;
      const edit = Promise.resolve(client.handlers.message_edit(msg, '你好', scenario.body)).then(() => { handled = true; });
      await new Promise((resolve) => setImmediate(resolve));
      const before = { handled, card: findItem(readSaved(), pollId) };
      client.handlers.ready();
      await edit;
      return { before, after: findItem(readSaved(), pollId) };
    }
    if (scenario.edit) {
      await client.handlers.message(msg);
      armed = true;
      await client.handlers.message_edit(msg, scenario.edit, scenario.body);
    } else {
      armed = true;
      await client.handlers.message(msg);
    }
    armed = false;
    const saved = readSaved();
    return { steps, writesAfter, fired, queue, saved, lastPollId };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Finds a saved queue item by poll ID, whichever account bucket holds it. */
function findItem(value, pollId) {
  if (!value || typeof value !== 'object') return null;
  if (value.pollId === pollId) return value;
  for (const child of Object.values(value)) {
    const found = findItem(child, pollId);
    if (found) return found;
  }
  return null;
}

describe('an in-flight review across logout and account change', () => {
  for (const name of /** @type {(keyof typeof SCENARIOS)[]} */ (Object.keys(SCENARIOS))) {
    it(`${name}: makes no WhatsApp write once the session ends, at every step`, async () => {
      const dry = await run(name);
      assert.equal(dry.steps.includes('forward'), false, 'the original message stays in its chat');
      for (const kind of SCENARIOS[name].expect) {
        assert.ok(dry.steps.includes(kind), `${name} writes ${kind} when the session stays (${dry.steps.join(',')})`);
      }
      const points = dry.steps.map((kind, i) => (WRITES.has(kind) ? -1 : i)).filter((i) => i >= 0);
      for (const trigger of /** @type {(keyof typeof TRIGGERS)[]} */ (Object.keys(TRIGGERS))) {
        for (const at of points) {
          const out = await run(name, { trigger, at });
          const where = `${name}, ${trigger} before step ${at} (${dry.steps[at]})`;
          assert.equal(out.fired, true, where);
          assert.deepEqual(out.writesAfter, [], `${where}: no write after the session ended`);
        }
      }
    });
  }

  it('holds an edit made while logged out until ready, then voids the card', async () => {
    const out = await run('guided review', { editWhileLoggedOut: true });
    assert.equal(out.before.handled, false, 'the edit waits for ready');
    assert.equal(out.before.card.voidReason, undefined, 'nothing is voided while logged out');
    assert.equal(out.after.voidReason, 'edited', 'the edit voids the card once the same account is ready');
  });

  it('holds a review poll sent as the session logs out for the account that sent it', async () => {
    const out = await run('guided review', { trigger: 'logout', during: 'sendPoll' });
    assert.equal(out.fired, true);
    const held = findItem(out.saved, out.lastPollId);
    assert.ok(held, 'the card is saved');
    assert.equal(held.voidReason, undefined, 'a logout does not void the card as edited');
    assert.equal(held.heldFor, OWNER, 'the card waits for the same account to relink');
  });
});
