'use strict';

const { beforeEach, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
require('../scripts/block-log-test-setup');

const { attachHandlers, handleWaMessage } = require('../whatsapp-bot');
const { WA_TRANSPORT } = require('./clients/whatsmeow/index');
const { createOperatorState } = require('./store/operator-mode');
const { sendSetupReminderIfDue } = require('./operator/handlers');
const { MENU_POLL_NAME, MORE_MENU_OPTION, MORE_MENU_POLL_NAME, SETUP_POLL_NAME } = require('./core/review-prompt');
const { prefixBotMessage } = require('./core/bot-message');
const { createReviewQueue } = require('./store/review-queue');
const { createActionPacer } = require('./core/action-pacer');
const { createStubJevlikeClient } = require('../stub-jevlike');
const { scamLlmFetch, llmChatResponse } = require('../test/support/test-llm');
const { createRecentContext } = require('./pipeline/context-llm');
const { createLlmReviewCooldownStore, isChatLlmCooldownActive } = require('./store/llm-review-cooldown');
const { createBotContactNames } = require('./store/bot-contact-names');
const { createUserRestoredChats } = require('./store/user-restored-chats');
const { contactNameForBlock } = require('./core/block-policy');
const { appendBlockRecord } = require('./store/block-log');
const { withDb } = require('./store/db');

function seedOperatorModeDb(filePath, accountId, data) {
  withDb(filePath, (db) => {
    db.prepare(
      'INSERT INTO operator_mode (account_id, updated_at, data_json) VALUES (?, ?, ?) ' +
      'ON CONFLICT(account_id) DO UPDATE SET updated_at = excluded.updated_at, data_json = excluded.data_json',
    ).run(accountId, Date.now(), JSON.stringify(data));
  });
}

function readOperatorModeDb(filePath, accountId = '') {
  return withDb(filePath, (db) => {
    const row = db.prepare('SELECT data_json FROM operator_mode WHERE account_id = ?').get(accountId);
    return row ? JSON.parse(String(row.data_json)) : null;
  });
}

function queueItems(filePath) {
  return withDb(filePath, (db) => {
    const rows = db.prepare('SELECT poll_id, data_json FROM review_items ORDER BY rowid ASC').all();
    return Object.fromEntries(rows.map((row) => [String(row.poll_id), JSON.parse(String(row.data_json))]));
  });
}

function blockRecords(filePath) {
  return withDb(filePath, (db) => db.prepare('SELECT data_json FROM block_log ORDER BY id ASC').all()
    .map((row) => JSON.parse(String(row.data_json))));
}

function replaceBlockRecords(filePath, records) {
  withDb(filePath, (db) => db.prepare('DELETE FROM block_log').run());
  for (const record of records) {
    appendBlockRecord(record, filePath, {
      env: { BOT_STATE_DB_PATH: filePath, BLOCK_LOG_RETENTION_DAYS: '0' },
    });
  }
}

function llmLookalikeReview() {
  return {
    enabled: true,
    apiUrl: 'http://llm.test/v1',
    fetchImpl: async (url, options) => {
      const { messages } = JSON.parse(options.body);
      const system = messages.find(({ role }) => role === 'system')?.content || '';
      const scam = /imitates a known .+ but is not the official domain/i.test(system) &&
        messages.some(({ role, content }) =>
          role === 'user' && content.includes('登入') && /https:\/\/<(?:URL|PII)_\d+>/.test(content),
        );
      return llmChatResponse({
        action: scam ? 'archive' : 'no_action',
        label: scam ? 'scam' : 'not_scam',
        confidence: 0.9,
      })(url, options);
    },
  };
}

function llmScamReview() {
  return {
    enabled: true,
    apiUrl: 'http://llm.test/v1',
    fetchImpl: scamLlmFetch(),
  };
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wa-handlers-'));
}

function fakeClient() {
  const sent = [];
  const client = {
    [WA_TRANSPORT]: true,
    name: 'mock',
    selfWid: 'me@c.us',
    selfLid: null,
    handlers: {},
    sent,
    on(event, fn) {
      this.handlers[event] = fn;
    },
    getSelfWid() {
      return this.selfWid;
    },
    getSelfLid() {
      return this.selfLid;
    },
    async isSelfChatId(chatId) {
      if (!chatId) return false;
      if (this.selfWid && chatId === this.selfWid) return true;
      if (this.selfLid && chatId === this.selfLid) return true;
      if (!this.selfWid || typeof this.resolveLidMappings !== 'function') return false;
      try {
        const mappings = await this.resolveLidMappings([this.selfWid]);
        return mappings.some(
          ({ lid, pn }) =>
            (pn === this.selfWid && lid === chatId) || (lid === this.selfWid && pn === chatId),
        );
      } catch {
        return false;
      }
    },
    async initialize() {},
    async destroy() {},
    async sendText(_wid, body) {
      sent.push(body);
      return { id: `sent-${sent.length}` };
    },
    async sendPoll(_wid, { name, options, allowMultipleAnswers = false }) {
      sent.push({
        pollName: name,
        pollOptions: options.map((option) => ({ name: option })),
        options: { allowMultipleAnswers },
      });
      return { id: `sent-${sent.length}` };
    },
    async getChat(id) {
      return {
        id,
        isGroup: /@g\.us$/i.test(String(id || '')),
        isChannel: /@newsletter$/i.test(String(id || '')),
      };
    },
    async getContact() {
      return null;
    },
    async getChatContact(chat) {
      const id = typeof chat === 'string' ? chat : (chat && (chat.id?._serialized || chat.id));
      return id ? this.getContact(id) : null;
    },
    async archiveChat() {},
    async muteChat() {
      return true;
    },
    async unmuteChat() {
      return true;
    },
    canBlockContact(contact) {
      return Boolean(contact && contact.id);
    },
    async blockContact() {},
    canUnblockContact(contact) {
      return Boolean(contact && contact.id);
    },
    async unblockContact() {},
    async saveContactName() {},
    async deleteContactName() {},
  };
  return client;
}

describe('operator setup through the client handlers', () => {
  it('replaces an unanswered setup question after starting on the QR screen and relinking its owner', async (t) => {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const filePath = path.join(dir, 'mode.json');
    const old = createOperatorState({ env: {}, filePath });
    old.setAccount('me@c.us');
    old.rememberSetupPoll('before-qr');
    const client = fakeClient();
    client.selfWid = null;
    const operator = createOperatorState({ env: {}, filePath });
    attachHandlers(client, {
      operator,
      reviewQueue: createReviewQueue({ filePath: path.join(dir, 'queue.json') }),
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
    });
    client.handlers.qr('new-link');
    client.selfWid = 'me@c.us';
    client.handlers.ready();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(operator.pendingSetupPollId(), 'sent-2');
    await client.handlers.vote_update({ parentMessageId: 'before-qr', selectedOptions: ['幫我自動處理'] });
    assert.equal(operator.awaitingChoice(), true);
    await client.handlers.vote_update({ parentMessageId: 'sent-2', selectedOptions: ['每次問我先'] });
    assert.equal(operator.awaitingChoice(), false);
  });

  it('requires fresh consent for unowned files and other owners, keeping each verified choice on restart', async (t) => {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const filePath = path.join(dir, 'mode.json');
    seedOperatorModeDb(filePath, '', { mode: 'auto', setupPollId: 'legacy' });
    const operator = createOperatorState({ env: {}, filePath });
    const client = fakeClient();
    const first = client.selfWid;
    const second = 'other@c.us';
    const queue = createReviewQueue({ filePath: path.join(dir, 'queue.json') });
    attachHandlers(client, { operator, reviewQueue: queue, pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }) });
    async function link(id) {
      client.selfWid = id;
      client.handlers.ready();
      await new Promise((resolve) => setImmediate(resolve));
    }
    const vote = (parentMessageId, label) => client.handlers.vote_update({ parentMessageId, selectedOptions: [label] });
    await link(first);
    assert.equal(operator.awaitingChoice(), true);
    assert.equal(operator.mode(), 'guided');
    assert.ok(operator.setupPollId());
    await vote('legacy', '幫我自動處理');
    assert.equal(operator.awaitingChoice(), true);
    await vote(operator.setupPollId(), '幫我自動處理');
    assert.equal(operator.mode(), 'auto');
    operator.rememberReconfigurePoll('old-settings');
    client.handlers.disconnected('logged_out');
    assert.equal(operator.mode(), 'guided');
    await link(second);
    const secondPoll = operator.setupPollId();
    assert.ok(secondPoll);
    await vote('old-settings', '幫我自動處理');
    assert.equal(operator.mode(), 'guided');
    assert.equal(operator.awaitingChoice(), true);
    await vote(secondPoll, '每次問我先');
    await link(first);
    assert.equal(operator.mode(), 'auto');
    assert.equal(operator.isSetupPoll('old-settings'), false);
    const restarted = createOperatorState({ env: {}, filePath });
    for (const [id, expected] of [[first, 'auto'], [second, 'guided']]) {
      restarted.setAccount(id);
      assert.equal(restarted.mode(), expected);
      assert.equal(restarted.awaitingChoice(), false);
    }
  });

  it('never installs a delayed setup or settings poll on a newly linked account', async (t) => {
    for (const reconfigure of [false, true]) {
      const dir = tempDir();
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const client = fakeClient();
      const operator = createOperatorState({ env: {}, filePath: path.join(dir, 'mode.json') });
      const queue = createReviewQueue({ filePath: path.join(dir, 'queue.json') });
      const pacer = createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } });
      attachHandlers(client, { operator, reviewQueue: queue, pacer });
      const first = client.selfWid;
      let release;
      const delayed = new Promise((resolve) => { release = resolve; });
      client.sendPoll = async (id) => id === first ? delayed : { id: 'current' };
      if (reconfigure) {
        operator.choose('auto');
        void client.handlers.message_create({
          fromMe: true,
          type: 'chat',
          body: '設定',
          hasQuotedMsg: false,
          async getChat() { return { id: { _serialized: 'me@c.us' } }; },
        });
      } else {
        client.handlers.ready();
      }
      await new Promise((resolve) => setImmediate(resolve));
      client.selfWid = 'second@c.us';
      client.handlers.ready();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(operator.pendingSetupPollId(), 'current');
      release({ id: 'delayed' });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(operator.pendingSetupPollId(), 'current');
      assert.equal(operator.isSetupPoll('delayed'), false);
    }
  });

  it('cancels each remaining review and undo write on both same-owner and cross-owner relinks', async (t) => {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    let seq = 0;
    async function run(undo, interruptAt = -1, changeOwner = false) {
      const file = (name) => path.join(dir, `${seq}-${name}`);
      seq++;
      const client = fakeClient();
      const operator = createOperatorState({ env: { OPERATOR_MODE: 'guided' }, filePath: file('mode') });
      const queue = createReviewQueue({ filePath: file('queue') });
      const writes = [];
      let session = 'first';
      client.getSessionId = () => session;
      const chatId = '85261112222@c.us';
      const label = '封鎖·惡意域名';
      const contact = { id: chatId, name: undo ? label : '', isMyContact: undo };
      client.getContact = async () => contact;
      const interrupt = () => {
        session = 'second';
        if (changeOwner) client.selfWid = 'other@c.us';
        client.handlers.ready();
      };
      for (const op of ['blockContact', 'saveContactName', 'muteChat', 'archiveChat', 'sendText', 'sendPoll',
        'unblockContact', 'deleteContactName', 'unmuteChat']) {
        client[op] = async () => {
          writes.push(op);
          if (writes.length === interruptAt) interrupt();
          return op === 'sendPoll' ? { id: 'late-undo' } : true;
        };
      }
      const pacer = {
        exclusive: (fn) => fn(),
        async pause() { if (interruptAt === 0 && session === 'first') interrupt(); },
      };
      attachHandlers(client, {
        operator, reviewQueue: queue, pacer, env: { BOT_STATE_DB_PATH: file('log') },
        maskClient: createStubJevlikeClient(), llmReview: llmScamReview(),
      });
      queue.add({
        pollId: 'choice', chatId, digits: '85261112222', contactName: label, savedContact: false,
        ...(undo ? { kind: 'unblock', renamed: true } : {}),
      });
      await client.handlers.vote_update({
        selectedOptions: [undo ? '解除封鎖' : '封鎖同收埋對話'], parentMessageId: 'choice',
      });
      if (interruptAt >= 0) {
        assert.equal(session, 'second');
        assert.equal(queue.get('late-undo'), null, 'a late poll must not be attached to the next session');
      }
      return writes;
    }
    for (const undo of [false, true]) {
      const expected = await run(undo);
      assert.deepEqual(expected, undo
        ? ['unblockContact', 'deleteContactName', 'unmuteChat', 'sendText', 'sendPoll']
        : ['blockContact', 'saveContactName', 'muteChat', 'archiveChat', 'sendText', 'sendPoll']);
      for (const changeOwner of [false, true]) {
        for (let at = 0; at <= expected.length; at++) {
          assert.deepEqual(await run(undo, at, changeOwner), expected.slice(0, at), `undo=${undo} switch=${changeOwner} at=${at}`);
        }
      }
    }
  });

  it('preserves a contact saved during guided vote rename pacing', async (t) => {
    const dir = tempDir();
    const previousLog = process.env.BOT_STATE_DB_PATH;
    process.env.BOT_STATE_DB_PATH = path.join(dir, 'blocks.jsonl');
    t.after(() => {
      if (previousLog === undefined) delete process.env.BOT_STATE_DB_PATH;
      else process.env.BOT_STATE_DB_PATH = previousLog;
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const queue = createReviewQueue({ filePath: path.join(dir, 'queue.json') });
    queue.add({
      pollId: 'review', chatId: '9@c.us', digits: '9',
      contactName: '封鎖·惡意域名', savedContact: false,
    });
    let blocked = false;
    let renameCalled = false;
    let pauses = 0;
    let contact = { id: '9@c.us', isMyContact: false, name: '' };
    const client = fakeClient();
    client.saveContactName = async () => { renameCalled = true; };
    client.blockContact = async () => { blocked = true; };
    client.getChat = async (id) => ({ id });
    client.getContact = async () => contact;
    attachHandlers(client, {
      operator: createOperatorState({ env: {}, filePath: path.join(dir, 'mode.json') }),
      reviewQueue: queue,
      pacer: {
        exclusive: (fn) => fn(),
        async pause() {
          if (++pauses === 2) contact = { ...contact, isMyContact: true, name: 'Alice Chan' };
        },
      },
    });
    await client.handlers.vote_update({
      selectedOptions: ['封鎖並封存'],
      parentMessageId: 'review',
    });
    assert.equal(renameCalled, false);
    assert.equal(blocked, true);
    const [poll] = queue.findOpenUnblock();
    assert.equal(poll.savedContact, true);
    assert.equal(poll.renamed, false);
  });

  it('sends the setup poll, accepts 每次問我先, and reconfigures from 設定', async () => {
    const dir = tempDir();
    const operator = createOperatorState({ env: {}, filePath: path.join(dir, 'mode.json') });
    const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
    const client = fakeClient();
    attachHandlers(client, {
      operator,
      reviewQueue: queue,
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      maskClient: createStubJevlikeClient('benign'),
      llmReview: { enabled: false },
      recentContext: null,
    });

    await client.handlers.ready();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(operator.isSetupPoll('sent-2'), true);
    assert.equal(typeof client.sent[1], 'object');

    await client.handlers.vote_update({
      selectedOptions: [{ name: '每次問我先' }],
      parentMessage: { id: { _serialized: 'sent-2' } },
    });
    assert.equal(operator.mode(), 'guided');
    assert.match(String(client.sent.at(-2)), /已記低.*每次問我先/);
    assert.match(String(client.sent.at(-2)), /檢查訊息嘅功能關咗/);
    assert.match(String(client.sent.at(-2)), /畀幫你裝嘅人睇/);
    assert.equal(client.sent.at(-1).pollName, prefixBotMessage(MENU_POLL_NAME));

    const self = {
      fromMe: true,
      type: 'chat',
      body: '設定',
      hasQuotedMsg: false,
      async getChat() {
        return { id: { _serialized: 'me@c.us' } };
      },
      async getContact() {
        return { isMe: true };
      },
    };
    await client.handlers.message_create(self);
    assert.match(String(client.sent[4]), /再揀一次/);
    assert.equal(operator.isSetupPoll('sent-6'), true);
  });

  describe('first-run setup replies', () => {
    const selfText = (body, quotedId = null) => ({
      fromMe: true,
      type: 'chat',
      body,
      hasQuotedMsg: Boolean(quotedId),
      async getQuotedMessageId() { return quotedId; },
      async getChat() { return { id: { _serialized: 'me@c.us' } }; },
      async getContact() { return { isMe: true }; },
    });
    async function boot(env = {}) {
      const dir = tempDir();
      const filePath = path.join(dir, 'mode.json');
      const operator = createOperatorState({ env, filePath });
      const client = fakeClient();
      const queuePath = path.join(dir, 'q.json');
      const queue = createReviewQueue({ filePath: queuePath });
      attachHandlers(client, {
        operator,
        reviewQueue: queue,
        pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      });
      await client.handlers.ready();
      await new Promise((resolve) => setImmediate(resolve));
      return { operator, client, filePath, queue, queuePath };
    }

    it('keeps two reviews and setup separate even when the owner misses Reply', async () => {
      const { operator, client, queue, filePath } = await boot();
      for (const pollId of ['fallback', 'other']) {
        queue.add({ pollId, chatId: pollId + '@c.us', safeFirstReview: true, resolved: false });
      }
      const first = operator.setupPollId();
      const before = readOperatorModeDb(filePath);
      const sent = client.sent.length;
      assert.deepEqual(client.sent[1].pollOptions.map(o => o.name), ['每次問我先', '幫我自動處理', '開選單求助（唔改設定）']);
      for (const body of ['1', '２', '１', '2', '幫我自動處理']) {
        await client.handlers.message_create(selfText(body));
        await client.handlers.message_create(selfText(body, 'expired'));
      }
      assert.equal(client.sent.length, sent);
      await client.handlers.message_create(selfText('1', first));
      assert.match(String(client.sent.at(-1)), /未改任何設定/);
      await client.handlers.vote_update({ selectedOptions: ['２'], parentMessageId: first });
      assert.equal(operator.awaitingChoice(), true);
      assert.deepEqual(readOperatorModeDb(filePath), before);
      assert.equal(queue.get('fallback').resolved, false);
      assert.equal(queue.get('other').resolved, false);
      await client.handlers.message_create(selfText('１', 'fallback'));
      assert.equal(queue.get('fallback').resolved, true);
      assert.equal(queue.get('other').resolved, false);
      assert.equal(operator.awaitingChoice(), true);
      await client.handlers.vote_update({ selectedOptions: ['每次問我先'], parentMessageId: first });
      await client.handlers.vote_update({ selectedOptions: ['幫我自動處理'], parentMessageId: first });
      assert.equal(operator.mode(), 'guided');
      assert.equal(operator.awaitingChoice(), false);
      assert.equal(client.sent.at(-1).pollName, prefixBotMessage(MENU_POLL_NAME));
    });

    it('limits setup hints to replies quoting the current question and keeps help available', async () => {
      const { operator, client } = await boot();
      const before = client.sent.length;
      await client.handlers.message_create(selfText('自動'));
      assert.equal(operator.awaitingChoice(), true);
      await client.handlers.message_create(selfText('聽日記得去街市買餸同埋攞藥'));
      assert.equal(client.sent.length, before);
      await client.handlers.message_create(selfText('幫助'));
      assert.match(String(client.sent.at(-2)), /打字指令/);
      assert.equal(client.sent.at(-1).pollName, prefixBotMessage(MENU_POLL_NAME));
      await client.handlers.message_create(selfText('唔知', operator.setupPollId()));
      assert.match(String(client.sent.at(-1)), /撳「每次問我先」/);
    });

    it('offers menu access on both setup questions and accepts replies only to the current one', async () => {
      const { operator, client } = await boot();
      const first = operator.setupPollId();
      const shortcut = '開選單求助（唔改設定）';
      assert.match(client.sent[0], /開選單求助.*打「選單」/);
      await client.handlers.message_create(selfText('設定'));
      const current = operator.reconfigurePollId();
      assert.ok(current && current !== first);
      assert.match(client.sent.at(-2), /開選單求助.*打「選單」/);
      assert.ok(client.sent.at(-1).pollOptions.some(({ name }) => name === shortcut));
      for (const label of ['選單', shortcut]) {
        const before = client.sent.length;
        await client.handlers.message_create(selfText(label, first));
        assert.equal(client.sent.length, before);
        await client.handlers.message_create(selfText(label, current));
        assert.equal(client.sent.length, before + 1);
        assert.equal(client.sent.at(-1).pollName, prefixBotMessage(MENU_POLL_NAME));
      }
      const beforeTap = client.sent.length;
      await client.handlers.vote_update({ parentMessageId: current, selectedOptions: [shortcut] });
      assert.equal(client.sent.length, beforeTap + 1);
      assert.equal(client.sent.at(-1).pollName, prefixBotMessage(MENU_POLL_NAME));
      assert.equal(operator.pendingSetupPollId(), current);
      await client.handlers.message_create(selfText('每次問我先', current));
      assert.equal(operator.awaitingChoice(), false);
      assert.equal(operator.mode(), 'guided');
    });

    it('keeps a standalone 1 quiet after mode confirmation', async () => {
      const { operator, client } = await boot();
      await client.handlers.message_create(selfText('每次問我先', operator.setupPollId()));
      const before = client.sent.length;
      assert.equal(client.sent.at(-1).pollName, prefixBotMessage(MENU_POLL_NAME));
      await client.handlers.message_create(selfText('1'));
      assert.equal(operator.mode(), 'guided');
      assert.equal(client.sent.length, before);
    });

    describe('menu poll', () => {
      const vote = (name, pollId) => ({ selectedOptions: [name], parentMessageId: pollId });
      const latestMenuPollId = (client) => {
        const index = client.sent.findLastIndex((item) => item && item.pollName === prefixBotMessage(MENU_POLL_NAME));
        return index < 0 ? null : `sent-${index + 1}`;
      };
      const openMore = async (client, parentId = latestMenuPollId(client)) => {
        await client.handlers.vote_update(vote(MORE_MENU_OPTION.label, parentId));
        assert.equal(client.sent.at(-1).pollName, prefixBotMessage(MORE_MENU_POLL_NAME));
        return `sent-${client.sent.length}`;
      };
      async function chosen(t) {
        const dir = tempDir();
        const previousLog = process.env.BOT_STATE_DB_PATH;
        process.env.BOT_STATE_DB_PATH = path.join(dir, 'blocks.jsonl');
        t.after(() => {
          if (previousLog === undefined) delete process.env.BOT_STATE_DB_PATH;
          else process.env.BOT_STATE_DB_PATH = previousLog;
        });
        const booted = await boot();
        await booted.client.handlers.message_create(selfText('幫我自動處理', booted.operator.setupPollId()));
        return { ...booted, menuId: `sent-${booted.client.sent.length}` };
      }

      it('opens on the standalone menu command only in the owner’s own chat', async (t) => {
        const { client } = await chosen(t);
        const before = client.sent.length;
        await client.handlers.message_create(selfText('聽日記得去街市買餸同埋攞藥'));
        await client.handlers.message_create(selfText('喂'));
        await client.handlers.message_create({ ...selfText('選單'), isForwarded: true });
        await client.handlers.message_create({
          ...selfText('選單'),
          async getChat() { return { id: { _serialized: 'friend@c.us' } }; },
        });
        assert.equal(client.sent.length, before);
        await client.handlers.message_create(selfText('選單'));
        assert.equal(client.sent.length, before + 1);
        assert.deepEqual(
          client.sent.at(-1).pollOptions.map((o) => o.name),
          ['求助（過咗數、畀咗驗證碼或唔肯定）', '睇檢查狀態', '暫停自動處理', '更多功能（改方式、練習、點用）'],
        );
      });

      it('runs help, the block list, and the mode poll from a tap', async (t) => {
        const { operator, client, menuId } = await chosen(t);
        const moreId = await openMore(client, menuId);
        await client.handlers.vote_update(vote('點用', moreId));
        assert.match(String(client.sent.at(-2)), /撳問卷就得/);
        assert.doesNotMatch(String(client.sent.at(-2)), /打字指令|keep|blocks/);
        assert.equal(client.sent.at(-1).pollName, prefixBotMessage(MENU_POLL_NAME));
        const nextMenuId = latestMenuPollId(client);
        const nextMoreId = await openMore(client, nextMenuId);
        await client.handlers.vote_update(vote('睇最近封鎖咗邊個', nextMoreId));
        assert.equal(client.sent.at(-1), prefixBotMessage('最近冇封鎖紀錄。'));
        await client.handlers.vote_update(vote('改處理方式', nextMoreId));
        assert.equal(client.sent.at(-1).pollName, prefixBotMessage(SETUP_POLL_NAME));
        const pollId = `sent-${client.sent.length}`;
        await client.handlers.vote_update(vote('每次問我先', pollId));
        assert.equal(operator.mode(), 'guided');
      });

      it('lists blocked people to unblock and unblocks only the one tapped', async (t) => {
        const { client } = await chosen(t);
        const firstMoreId = await openMore(client, latestMenuPollId(client));
        await client.handlers.vote_update(vote('幫人解除封鎖', firstMoreId));
        assert.equal(client.sent.at(-1), prefixBotMessage('最近冇封鎖紀錄。'));

        const row = (chatId, digits, pushName) =>
          JSON.stringify({ chatId, digits, pushName, blocked: true, contactName: '封鎖·惡意域名', renamed: false, savedContact: false });
        replaceBlockRecords(process.env.BOT_STATE_DB_PATH, [
          JSON.parse(row('85261110001@c.us', '85261110001', '陳生')),
          JSON.parse(row('85261110002@c.us', '85261110002', '李太')),
        ]);
        const unblocked = [];
        client.getContact = async (id) => ({ id, isMyContact: false, isBlocked: true });
        client.unblockContact = async (contact) => { unblocked.push(contact.id); };

        await client.handlers.vote_update(vote('幫人解除封鎖', firstMoreId));
        const pick = client.sent.at(-1);
        assert.equal(pick.pollName, prefixBotMessage('想解除封鎖邊個？'));
        assert.deepEqual(
          pick.pollOptions.map((o) => o.name),
          ['李太 · 85261110002', '陳生 · 85261110001', '唔使喇'],
        );
        const pickId = `sent-${client.sent.length}`;

        // A typed number quoting the picker is never read as a review answer.
        const before = client.sent.length;
        await client.handlers.message_create(selfText('1', pickId));
        assert.equal(client.sent.length, before);
        assert.deepEqual(unblocked, []);

        await client.handlers.vote_update(vote('陳生 · 85261110001', pickId));
        assert.deepEqual(unblocked, []);
        assert.equal(client.sent.at(-1).pollName, prefixBotMessage('要唔要解除封鎖 陳生（85261110001）？'));
        await client.handlers.vote_update(vote('解除封鎖', `sent-${client.sent.length}`));
        assert.match(client.sent.at(-2), /陳生 · 85261110001/);
        assert.deepEqual(unblocked, ['85261110001@c.us']);
        await client.handlers.vote_update(vote('李太 · 85261110002', pickId));
        assert.equal(client.sent.at(-1), prefixBotMessage('已經處理咗。'));
        assert.deepEqual(unblocked, ['85261110001@c.us']);

        // A picker sent before 李太 was unblocked and blocked again must not undo the newer block.
        const staleMoreId = await openMore(client, latestMenuPollId(client));
        await client.handlers.vote_update(vote('幫人解除封鎖', staleMoreId));
        const stalePickId = `sent-${client.sent.length}`;
        appendBlockRecord({
          chatId: '85261110002@c.us', digits: '85261110002', unblocked: true, blocked: false,
          at: new Date(Date.now() - 1000).toISOString(),
        }, process.env.BOT_STATE_DB_PATH, { env: { BOT_STATE_DB_PATH: process.env.BOT_STATE_DB_PATH, BLOCK_LOG_RETENTION_DAYS: '0' } });
        appendBlockRecord({
          ...JSON.parse(row('85261110002@c.us', '85261110002', '李太')), at: new Date().toISOString(),
        }, process.env.BOT_STATE_DB_PATH, { env: { BOT_STATE_DB_PATH: process.env.BOT_STATE_DB_PATH, BLOCK_LOG_RETENTION_DAYS: '0' } });
        await client.handlers.vote_update(vote('李太 · 85261110002', stalePickId));
        assert.match(String(client.sent.at(-2)), /過時，冇改動/);
        assert.equal(client.sent.at(-1).pollName, prefixBotMessage(MENU_POLL_NAME));
        assert.deepEqual(unblocked, ['85261110001@c.us']);

        const cancelMoreId = await openMore(client, latestMenuPollId(client));
        await client.handlers.vote_update(vote('幫人解除封鎖', cancelMoreId));
        await client.handlers.vote_update(vote('唔使喇', `sent-${client.sent.length}`));
        assert.equal(client.sent.at(-1), prefixBotMessage('好，冇改動。'));
        assert.deepEqual(unblocked, ['85261110001@c.us']);
      });

      it('keeps an open unblock poll for the same person closed after a menu unblock and a restart', async (t) => {
        const { client, queue, queuePath } = await chosen(t);
        replaceBlockRecords(process.env.BOT_STATE_DB_PATH, [{
          chatId: '85261110001@c.us', digits: '85261110001', pushName: '陳生', blocked: true,
          contactName: '封鎖·惡意域名', renamed: false, savedContact: false,
        }]);
        queue.add({ kind: 'unblock', pollId: 'ub-open', chatId: '85261110001@c.us', digits: '85261110001' });
        client.getContact = async (id) => ({ id, isMyContact: false, isBlocked: true });
        client.unblockContact = async () => {};
        const moreId = await openMore(client, latestMenuPollId(client));
        await client.handlers.vote_update({ selectedOptions: ['幫人解除封鎖'], parentMessageId: moreId });
        await client.handlers.vote_update({ selectedOptions: ['陳生 · 85261110001'], parentMessageId: `sent-${client.sent.length}` });
        assert.equal(queue.get('ub-open').resolved, undefined);
        await client.handlers.vote_update({ selectedOptions: ['解除封鎖'], parentMessageId: `sent-${client.sent.length}` });
        const reloaded = createReviewQueue({ filePath: queuePath });
        assert.equal(reloaded.get('ub-open').resolved, true);
        assert.deepEqual(reloaded.findOpenUnblock(), []);
      });
    });

    it('reminds after the interval, up to the cap, and stops once answered', async () => {
      const { operator, client, filePath } = await boot({ SETUP_REMINDER_MS: '1000', SETUP_REMINDER_MAX: '2' });
      // Measured from the stored send time, so a slow boot cannot make the first check due.
      const t0 = Date.parse(readOperatorModeDb(filePath, client.selfWid).setupPollAt);
      assert.equal(await sendSetupReminderIfDue(client, operator, t0 + 500), false);
      assert.equal(await sendSetupReminderIfDue(client, operator, t0 + 5000), true);
      assert.match(String(client.sent.at(-1)), /仲未揀/);
      assert.equal(await sendSetupReminderIfDue(client, operator, t0 + 5500), false);
      assert.equal(await sendSetupReminderIfDue(client, operator, t0 + 7000), true);
      assert.equal(await sendSetupReminderIfDue(client, operator, t0 + 90000), false);
      assert.equal(operator.setupPollId(), 'sent-2');

      const answered = await boot({ SETUP_REMINDER_MS: '1000' });
      await answered.client.handlers.message_create(selfText('幫我自動處理', answered.operator.setupPollId()));
      assert.equal(
        await sendSetupReminderIfDue(answered.client, answered.operator, Date.now() + 5000),
        false,
      );
    });

    it('never reminds when SETUP_REMINDER_MS is 0 and starts the clock for a poll stored without a time', async () => {
      const off = await boot({ SETUP_REMINDER_MS: '0' });
      assert.equal(await sendSetupReminderIfDue(off.client, off.operator, Date.now() + 1e9), false);

      const dir = tempDir();
      const filePath = path.join(dir, 'mode.json');
      seedOperatorModeDb(filePath, '', { mode: null, setupPollId: 'old' });
      const operator = createOperatorState({ env: { SETUP_REMINDER_MS: '1000' }, filePath });
      const client = fakeClient();
      const now = Date.now();
      assert.equal(await sendSetupReminderIfDue(client, operator, now), false);
      assert.equal(await sendSetupReminderIfDue(client, operator, now + 2000), true);
    });
  });

  it('ignores superseded setup polls and keeps the current poll valid after restart', async () => {
    const dir = tempDir();
    const filePath = path.join(dir, 'mode.json');
    let operator = createOperatorState({ env: {}, filePath });
    const client = fakeClient();
    const reviewQueue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
    const attach = () => attachHandlers(client, { operator, reviewQueue });
    const vote = (id, name) => client.handlers.vote_update({
      parentMessage: { id: { _serialized: id } },
      selectedOptions: [{ name }],
    });
    const reconfigure = () => client.handlers.message_create({
      fromMe: true,
      type: 'chat',
      body: '設定',
      hasQuotedMsg: false,
      async getChat() { return { id: { _serialized: 'me@c.us' } }; },
      async getContact() { return { isMe: true }; },
    });
    attach();
    await client.handlers.ready();
    await new Promise((resolve) => setImmediate(resolve));
    const initial = operator.setupPollId();
    await vote(initial, '逐條問我');
    assert.equal(operator.mode(), 'guided');
    await reconfigure();
    const superseded = operator.reconfigurePollId();
    await reconfigure();
    const current = operator.reconfigurePollId();
    operator = createOperatorState({ env: {}, filePath });
    attach();
    const sentBefore = client.sent.length;
    await vote(initial, '1');
    await vote(superseded, '1');
    await vote(null, '1');
    await vote(current, 'invalid');
    await client.handlers.vote_update({ parentMessageId: current, selectedOptions: [] });
    assert.equal(operator.mode(), 'guided');
    assert.equal(client.sent.length, sentBefore);
    await vote(current, '1');
    assert.equal(operator.mode(), 'guided');
    await vote(current, '幫我自動處理');
    assert.equal(operator.mode(), 'auto');
    operator = createOperatorState({ env: {}, filePath });
    attach();
    await vote(initial, '逐條問我');
    assert.equal(operator.mode(), 'auto');
    await vote(current, '逐條問我');
    assert.equal(operator.mode(), 'auto');
  });

  it('tells a pinned operator that the mode cannot be changed from chat', async () => {
    const dir = tempDir();
    const operator = createOperatorState({
      env: { OPERATOR_MODE: 'auto' },
      filePath: path.join(dir, 'mode.json'),
    });
    const client = fakeClient();
    attachHandlers(client, {
      operator,
      reviewQueue: createReviewQueue({ filePath: path.join(dir, 'q.json') }),
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
    });
    await client.handlers.message_create({
      fromMe: true,
      type: 'chat',
      body: '設定',
      hasQuotedMsg: false,
      async getChat() {
        return { id: { _serialized: 'me@c.us' } };
      },
      async getContact() {
        return { isMe: true };
      },
    });
    assert.match(String(client.sent.at(-1)), /固定咗/);
  });
});

describe('warnings while the optional explanation is pending', () => {
  const chatId = '85260001234@c.us';
  const body = '請登入 https://malicious-block-test.invalid/login，交出驗證碼。';

  function warningCase(t, mode, fetchImpl) {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const env = { BOT_STATE_DB_PATH: path.join(dir, 'blocks.jsonl'), LLM_REVIEW_COOLDOWN_MS: '600000' };
    const store = createLlmReviewCooldownStore({ env });
    const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
    const client = fakeClient();
    const forwards = [];
    const msg = {
      id: 'lure', from: chatId, type: 'chat', body,
      getChat: async () => ({ id: chatId }),
      getContact: async () => ({ id: chatId, isMyContact: false, pushname: 'Local Ada' }),
      forward: async () => forwards.push('message'),
    };
    client.forwardMessage = async () => forwards.push('transport');
    const deps = {
      env, reviewQueue: queue, llmCooldownStore: store,
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      operator: createOperatorState({ env: { OPERATOR_MODE: mode }, filePath: path.join(dir, 'mode.json') }),
      maskClient: createStubJevlikeClient(),
      llmReview: { enabled: true, apiUrl: 'http://llm.test/v1', fetchImpl, sleep: async () => {} },
    };
    return { client, msg, deps, queue, store, forwards };
  }

  function guideResponse(guide) {
    const content = JSON.stringify({ guide });
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }));
  }

  it('never forwards a lure when the guided warning, poll and fallback all fail', async (t) => {
    const fetch = t.mock.fn(llmChatResponse({ action: 'block', confidence: 0.99 }));
    const { client, msg, deps, queue, store, forwards } = warningCase(t, 'guided', fetch);
    const attempts = [];
    client.sendText = async (_wid, text) => {
      attempts.push(text);
      throw new Error('text down');
    };
    client.sendPoll = async () => {
      attempts.push('poll');
      throw new Error('poll down');
    };
    await handleWaMessage(msg, { ...deps, transport: client });
    assert.equal(attempts.length, 3);
    assert.match(attempts[0], /^🤖 先停一停/);
    assert.equal(attempts[1], 'poll');
    assert.match(attempts[2], /問卷出唔到/);
    assert.doesNotMatch(attempts.join(''), /https|malicious-block-test|請登入/);
    assert.deepEqual(forwards, []);
    assert.equal(fetch.mock.callCount(), 1);
    assert.deepEqual(queue.findOpenReview(), []);
    assert.ok(!store.get(chatId));
  });

  it('explains a family payment only when the masked guide selects that reason', async (t) => {
    // Hold the initial verdict fixed, including a merchant false positive.
    for (const [message, reason] of [
      ['媽，我換咗電話，快啲轉錢畀我。新號碼係 91234567。', 'family_payment'],
      ['你訂嘅藥到咗，請到藥房付款。電話 91234567。', 'unknown'],
    ]) {
      const requests = [];
      const { client, msg, deps } = warningCase(t, 'guided', async (_url, opts) => {
        const request = JSON.parse(opts.body);
        requests.push(request);
        if (request.messages[0].content.includes('Cantonese')) return guideResponse(reason);
        return llmChatResponse({ action: 'archive', confidence: 0.99, strong: true })();
      });
      const result = await handleWaMessage({ ...msg, body: message }, { ...deps, transport: client });
      await result.explanation;
      assert.equal(requests.length, 2);
      for (const request of requests) {
        assert.doesNotMatch(JSON.stringify(request), /Local Ada|85260001234|91234567/);
        assert.match(request.messages[1].content, /<PHONE_1>/);
      }
      assert.equal(result.deferred, true);
      assert.match(client.sent[0], /先停一停.*驗證碼/);
      assert.match(client.sent[1].pollName, /點處理/);
      if (reason === 'family_payment') assert.match(client.sent[2], /可能扮你屋企人.*過數/);
      else assert.equal(client.sent.length, 2);
    }
  });

  for (const mode of ['guided', 'auto']) {
    it(`${mode} keeps a complete warning and controls on invalid, unsafe or failed explanations`, async (t) => {
      const long = '有可疑。'.repeat(17) + '先用你原本儲低嘅電話打去問。';
      assert.equal(long.length, 82);
      for (const guide of [
        long, '去 https://fake-login.invalid 確認', '請打 9123 4567', '請覆我 123456',
        '唔使問，跟訊息入面嘅指示做。', '', null, 'unknown', 'network failure', 'delivery failure',
      ]) {
        const { client: transport, msg, deps, queue } = warningCase(t, mode, async (_url, opts) => {
          if (!JSON.parse(opts.body).messages[0].content.includes('Cantonese')) {
            return llmChatResponse({ action: 'block', confidence: 0.99 })();
          }
          if (guide === 'network failure') throw new Error('offline');
          return guideResponse(guide === 'delivery failure' ? 'login' : guide);
        });
        const send = transport.sendText;
        transport.sendText = async (wid, text) => {
          if (guide === 'delivery failure' && text.includes('AI 點睇')) throw new Error('send failed');
          return send(wid, text);
        };
        const result = await handleWaMessage(msg, { ...deps, transport });
        const explained = await result.explanation;
        assert.equal(explained.guide, null);
        if (guide === 'delivery failure') assert.equal(explained.skipped, 'delivery_failed');
        if (guide === 'network failure') assert.equal(explained.skipped, 'llm_error');
        assert.equal(transport.sent.length, 2);
        assert.match(transport.sent[0], /先停一停。唔好過數.*驗證碼/);
        assert.match(transport.sent[0], /唔好打訊息入面嘅號碼。用你原本儲低嘅電話號碼打去問：「係咪你傳訊息畀我？」/);
        assert.doesNotMatch(transport.sent[0], /https|malicious-block-test|123456|AI 點睇|回覆/);
        assert.match(transport.sent[1].pollName, mode === 'guided' ? /點處理/ : /解除封鎖/);
        assert.equal(queue.get('sent-2').resolved, false);
      }
    });

    for (const outcome of ['delivered', 'edited', 'answered', 'relinked', 'new warning']) {
      it(`${mode} sends safety advice and saves controls before the guide (${outcome})`, async (t) => {
        let release;
        const gate = new Promise((resolve) => { release = resolve; });
        t.after(release);
        const requests = [];
        const sendsAtGuide = [];
        const { client, msg, deps, queue, store, forwards } = warningCase(t, mode, async (_url, opts) => {
          const request = JSON.parse(opts.body);
          requests.push(request);
          if (!request.messages[0].content.includes('Cantonese')) {
            const action = requests.length > 2 && outcome === 'edited' ? 'no_action' : 'block';
            return llmChatResponse({ action, confidence: 0.99 })();
          }
          sendsAtGuide.push(client.sent.length);
          await gate;
          return guideResponse('verification_code');
        });
        attachHandlers(client, deps);
        let handled = false;
        const incoming = client.handlers.message(msg).then(() => { handled = true; });
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(sendsAtGuide, [2]);
        assert.equal(handled, true, 'the bridge can acknowledge delivery before the guide resolves');
        assert.deepEqual(forwards, []);
        assert.match(client.sent[0], /先停一停。唔好過數.*撳連結.*驗證碼/);
        assert.match(client.sent[0], /唔好打訊息入面嘅號碼。用你原本儲低嘅電話號碼打去問：「係咪你傳訊息畀我？」/);
        assert.match(client.sent[0], /冇舊號碼？搵個你信得過嘅人幫手/);
        assert.doesNotMatch(client.sent[0], /https|malicious-block-test|請登入/);
        assert.match(client.sent[1].pollName, mode === 'guided' ? /點處理/ : /解除封鎖/);
        assert.equal(queue.get('sent-2').resolved, false);
        assert.ok(store.get(chatId));
        assert.equal(requests.length, 2);
        assert.doesNotMatch(JSON.stringify(requests), /Local Ada|85260001234|malicious-block-test/);
        if (outcome === 'edited') {
          await client.handlers.message_edit(msg, '多謝晒', body);
          // A voided guided poll permits re-review. A pending explanation
          // alone never bypasses a successful automatic archive's cooldown.
          assert.equal(requests.length, mode === 'guided' ? 3 : 2);
        }
        if (outcome === 'answered') {
          await client.handlers.vote_update({ parentMessageId: 'sent-2', selectedOptions: [client.sent[1].pollOptions[0]] });
          assert.equal(queue.get('sent-2').resolved, true);
        }
        if (outcome === 'relinked') {
          await client.handlers.disconnected('logout');
          client.selfWid = 'other@c.us';
          await client.handlers.ready();
        }
        if (outcome === 'new warning') {
          const id = '85260005678@c.us';
          await client.handlers.message({
            ...msg, id: 'new-lure', from: id,
            getChat: async () => ({ id }),
            getContact: async () => ({ id, isMyContact: true, name: 'Second' }),
          });
          assert.deepEqual(sendsAtGuide, [2, 4]);
          assert.match(client.sent[2], /打去問/);
        }
        release();
        await incoming;
        await new Promise((resolve) => setImmediate(resolve));
        const guides = client.sent.filter((text) => typeof text === 'string' && text.includes('AI 點睇'));
        if (outcome === 'delivered' || outcome === 'new warning') {
          assert.equal(guides.length, 1);
          assert.match(guides[0], /可能.*驗證碼/);
          assert.match(guides[0], outcome === 'delivered' ? /1234/ : /5678/);
        } else {
          assert.deepEqual(guides, []);
        }
      });
    }
  }
});

describe('handleWaMessage', () => {
  it('warns the owner about a confident first-contact risk without a poll, write or cooldown', async (t) => {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const chatId = '85260001234@c.us';
    const family = '媽，我換咗電話，快啲轉錢畀我，唔好話畀其他人知。';
    const env = { LLM_REVIEW_MIN_CONFIDENCE: '0.81', LLM_REVIEW_COOLDOWN_MS: '600000' };
    const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
    const client = fakeClient();
    const writes = [];
    for (const key of ['archiveChat', 'blockContact', 'saveContactName', 'muteChat', 'forwardMessage']) {
      client[key] = async () => { writes.push(key); };
    }
    const cases = [
      { body: family, action: 'block', confidence: 0.99, warn: true },
      { body: family, action: 'archive', confidence: 0.81, mode: 'guided', warn: true },
      { body: family, action: 'block', confidence: 0.80 },
      { body: family, action: 'archive', confidence: null },
      { body: family, action: 'unknown', confidence: 1 },
      { body: family, action: 'no_action', confidence: 1 },
      { body: '每個月畀媽媽嘅家用已經過咗數。', action: 'no_action', confidence: 0.99 },
      { body: '已收到你嘅轉數快付款。', action: 'no_action', confidence: 0.99 },
      { body: '你訂嘅藥已經到咗，請到藥房取貨。', action: 'no_action', confidence: 0.99 },
      { body: '提防騙徒扮屋企人叫你過數，唔好畀驗證碼。', action: 'no_action', confidence: 0.99, forwarded: true },
    ];
    for (const [index, { body, action, confidence, mode = 'auto', warn = false, forwarded }] of cases.entries()) {
      client.sent.length = 0;
      const store = createLlmReviewCooldownStore({ env });
      const verdict = { action, confidence, strong: false, pitch: false, reason: 'https://example.invalid' };
      const fetchImpl = t.mock.fn(llmChatResponse(verdict));
      const out = await handleWaMessage({
        id: `first-${index}`, from: chatId, type: 'chat', body, isForwarded: Boolean(forwarded),
        getChat: async () => ({ id: chatId }),
        getContact: async () => ({ id: chatId, isMyContact: false, pushname: 'https://example.invalid' }),
        forward: async () => { writes.push('forward'); },
      }, {
        env, transport: client, reviewQueue: queue, llmCooldownStore: store,
        recentContext: createRecentContext(),
        pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
        operator: createOperatorState({ env: { OPERATOR_MODE: mode }, filePath: path.join(dir, 'mode.json') }),
        maskClient: createStubJevlikeClient(),
        llmReview: { enabled: true, apiUrl: 'http://llm.test/v1', fetchImpl },
      });
      assert.equal(fetchImpl.mock.callCount(), 1);
      assert.equal(out.decision.action, 'ignore');
      assert.equal(out.deferred, false);
      assert.equal(out.cooldownEligible, false);
      assert.ok(!store.get(chatId));
      assert.deepEqual(writes, []);
      assert.deepEqual(queue.findOpenReview(), []);
      assert.equal(client.sent.length, warn ? 1 : 0, body);
      if (warn) {
        assert.match(client.sent[0], /唔好過數.*驗證碼/);
        assert.match(client.sent[0], /唔好打訊息入面嘅號碼。用你原本儲低嘅電話號碼打去問：「係咪你傳訊息畀我？」/);
        assert.match(client.sent[0], /冇舊號碼？搵個你信得過嘅人幫手/);
        assert.match(client.sent[0], /1234/);
        assert.doesNotMatch(client.sent[0], /https|換咗電話|已封/);
      }
    }
  });

  it('alerts on suspicious saved contacts without acting until the operator votes', async (t) => {
    const cases = [
      { name: 'listed lure in automatic mode', body: '登入 https://wsd-gov.com 交費', rule: 'context_llm', heuristicId: 'malicious_host' },
      { name: 'listed lure before setup', body: '登入 https://wsd-gov.com 交費', rule: 'context_llm', setup: true, heuristicId: 'malicious_host' },
      { name: 'single-message model false positive', body: '今晚返屋企食飯', rule: 'llm_review_scam', primary: true },
      { name: 'context model verdict', body: '請把驗證碼發給我', rule: 'context_llm' },
      { name: 'context confirms a lookalike', body: '登入 https://hsbc.evil.com/login', rule: 'context_llm', heuristicId: 'lookalike_domain' },
      { name: 'primary confirms a short link lure', body: '請把驗證碼發給我 https://bit.ly/otp', rule: 'llm_review_scam', primary: true },
      { name: 'context rejects a lookalike', body: '登入 https://hsbc.evil.com/login', benign: true, heuristicId: 'lookalike_domain' },
      { name: 'benign model verdict', body: '今晚返屋企食飯', benign: true },
    ];
    for (const { name, body, rule, setup, primary, benign, heuristicId } of cases) {
      await t.test(name, async (st) => {
        const dir = tempDir();
        st.after(() => fs.rmSync(dir, { recursive: true, force: true }));
        const client = fakeClient();
        const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
        const events = [];
        const id = '85260001111@c.us';
        const chat = { id };
        const contact = { id, isMyContact: true, name: 'Ada' };
        client.getChat = async () => chat;
        client.getContact = async () => contact;
        client.archiveChat = async () => { events.push('archive'); };
        client.blockContact = async () => { events.push('block'); };
        const deps = {
          transport: client,
          reviewQueue: queue,
          pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
          operator: createOperatorState({
            env: setup ? {} : { OPERATOR_MODE: 'auto' },
            filePath: path.join(dir, 'mode.json'),
          }),
          env: { CONTEXT_LLM_ENABLED: primary ? '0' : '1', LLM_REVIEW_MIN_CONFIDENCE: '0.7', LLM_REVIEW_COOLDOWN_MS: '0' },
          maskClient: createStubJevlikeClient(),
          llmReview: {
            ...llmScamReview(),
            fetchImpl: benign
              ? llmChatResponse({ action: 'no_action', confidence: 0.9 })
              : scamLlmFetch({ action: 'archive' }),
          },
        };
        attachHandlers(client, deps);
        const message = {
          type: 'chat', body, id: 'saved-dm',
          getChat: async () => chat, getContact: async () => contact,
          forward: async (to) => { events.push(`forward:${to}`); },
        };
        const out = await handleWaMessage(message, deps);
        st.diagnostic(`before vote: deferred=${out.deferred}, archived=${out.archived}, blocked=${out.blocked}, self-chat sends=${client.sent.length}`);
        assert.equal(out.archived, false);
        assert.equal(out.blocked, false);
        if (heuristicId) {
          assert.equal(out.heuristic.id, heuristicId);
          assert.equal(out.llmTrigger.trigger, true);
          assert.ok(out.redacted);
        }
        if (benign) {
          assert.equal(out.deferred, false);
          assert.deepEqual(events, []);
          assert.deepEqual(client.sent, []);
          return;
        }
        assert.equal(out.deferred, true);
        assert.equal(out.decision.archiveReason, rule);
        assert.deepEqual(events, []);
        assert.equal(client.sent.length, 2);
        assert.match(client.sent[0], /^🤖 先停一停。[^\n]+\n[^\n]*打去問[^\n]*\n冇舊號碼[^\n]+\n邊個：[^\n]+\n電話簿：[^\n]+\n點解：[^\n]+$/);
        assert.doesNotMatch(client.sent[0], /https|bit\.ly|hsbc\.evil|wsd-gov/);
        assert.deepEqual(client.sent[1].pollOptions.map(({ name: option }) => option), ['唔處理', '收埋對話（唔封鎖）', '封鎖同收埋對話']);
        assert.equal(queue.get('sent-2').savedContact, true);
        await client.handlers.vote_update({
          selectedOptions: [{ name: '只封存' }],
          parentMessageId: 'sent-2',
        });
        assert.deepEqual(events, ['archive']);
      });
    }
  });

  it('routes both warnings and lures with a blocklisted URL through masked LLM review', async (t) => {
    const url = 'https://wsd-gov.com';
    const warning = `屋苑防騙提示：以下係假水務署網站 ${url} ，千萬唔好登入或付款，請提醒屋企長者。`;
    const cases = [
      { name: 'forwarded warning, default context review', action: 'ignore' },
      { name: 'scam site framing reaches masked review', body: 'This is a scam site wsd-gov.com, do not visit.', action: 'ignore' },
      { name: 'forwarded warning, single-message review', primary: true, action: 'ignore' },
      { name: 'quoted URL, guided mode', body: `防騙提醒：假網站「${url}」，切勿點擊。`, guided: true, action: 'ignore' },
      { name: 'indented quote on its own line', body: `防騙提醒：假網站：\n          「${url}」\n          ，切勿點擊。`, action: 'ignore' },
      { name: 'model block verdict on non-listed URL only archives', body: '請登入 https://example.com/login', verdict: 'block', action: 'archive' },
      { name: 'mask failure does not block or archive', maskFails: true, action: 'ignore' },
      { name: 'forwarded lure confirmed by context LLM blocks unsaved sender', body: `水費逾期，請立即登入 ${url} 付款。`, verdict: 'block', action: 'block' },
      { name: 'forwarded lure confirmed by primary LLM blocks unsaved sender', body: `水費逾期，請立即登入 ${url} 付款。`, primary: true, verdict: 'scam', action: 'block' },
      { name: 'warning without forward metadata', isForwarded: false, action: 'ignore' },
      { name: 'saved contact confirmed lure defers without blocking', body: `水費逾期，請立即登入 ${url} 付款。`, saved: true, verdict: 'block', action: 'archive', deferred: true },
      { name: 'saved contact benign warning stays ignored', saved: true, action: 'ignore' },
    ];
    for (const scenario of cases) {
      await t.test(scenario.name, async (st) => {
        const {
          body = warning,
          isForwarded = true,
          primary,
          saved = false,
          verdict = 'no_action',
          maskFails,
          deferred = false,
        } = scenario;
        const calls = [];
        const client = fakeClient();
        client.selfWid = null;
        client.saveContactName = async () => {};
        client.archiveChat = async () => { calls.push('archive'); };
        client.muteChat = async () => { calls.push('mute'); return true; };
        client.blockContact = async () => { calls.push('block'); };
        const digits = '85261112222';
        const jid = `${digits}@c.us`;
        const chat = { id: jid };
        const contact = {
          id: jid,
          isMyContact: saved,
          number: digits,
        };
        let sentToModel;
        const out = await handleWaMessage({
          type: 'chat', body, isForwarded, from: jid,
          async getChat() { return chat; },
          async getContact() { return contact; },
        }, {
          transport: client,
          pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
          operator: scenario.guided ? { mode: () => 'guided', awaitingChoice: () => false } : undefined,
          env: {
            ...(primary && { CONTEXT_LLM_ENABLED: '0' }),
            LLM_REVIEW_COOLDOWN_MS: '0',
            LLM_REVIEW_MIN_CONFIDENCE: '0.7',
            BOT_STATE_DB_PATH: process.env.BOT_STATE_DB_PATH,
          },
          maskClient: {
            async maskMessages() {
              calls.push('mask');
              if (maskFails) throw new Error('test mask failure');
              return { messages: [{ spans: [{ start: 0, end: 2 }] }] };
            },
          },
          llmReview: {
            enabled: true,
            apiUrl: 'http://llm.test/v1',
            async fetchImpl(_url, options) {
              calls.push('AI');
              sentToModel = JSON.parse(options.body).messages.at(-1).content;
              const isScam = verdict === 'block' || verdict === 'scam';
              return llmChatResponse({
                action: verdict === 'scam' ? 'archive' : verdict,
                strong: isScam,
                label: isScam ? 'scam' : 'not_scam',
                confidence: 0.9,
                should_archive: isScam,
                reason: 'test',
              })();
            },
          },
        });
        st.diagnostic(`${out.decision.action}; ${out.llmTrigger.skipped || 'reviewed'}; calls: ${calls.join(' → ')}`);
        assert.equal(out.decision.action, scenario.action);
        assert.equal(Boolean(out.deferred), deferred);
        if (maskFails) {
          assert.equal(out.llmTrigger.skipped, 'mask_failed');
          assert.deepEqual(calls, ['mask']);
        } else {
          assert.equal(out.llmReview.ok, true);
          const expectedCalls = scenario.action === 'block'
            ? ['mask', 'AI', 'block', 'mute', 'archive']
            : scenario.action === 'archive' && !deferred
              ? ['mask', 'AI', 'archive']
              : ['mask', 'AI'];
          assert.deepEqual(calls, expectedCalls);
          const shown = primary ? body.slice(2) : body.slice(2).replace(/\s*\n\s*/g, ' ');
          if (body.includes('wsd-gov.com')) {
            assert.equal(sentToModel.includes('wsd-gov.com'), false, 'listed hostname must be masked');
            assert.ok(sentToModel.includes('XXX'));
          } else {
            assert.match(sentToModel, /<[A-Z]+_\d+>/);
            if (body.includes('example.com')) {
              assert.equal(sentToModel.includes('example.com'), false, 'unknown hostname must be masked');
              assert.ok(sentToModel.includes('/login'), 'hostname masking must not erase the login path');
            } else {
              assert.ok(sentToModel.includes(shown));
            }
          }
        }
      });
    }
  });

  it('archives when the LLM flags scam and ignores a group', async () => {
    const archived = [];
    const client = fakeClient();
    const failedChatId = '85260001112@c.us';
    client.archiveChat = async (row) => {
      if ((row && (row.id?._serialized || row.id)) === failedChatId) {
        throw new Error('archive down');
      }
      archived.push('archive');
    };
    const chat = {
      isGroup: false,
      id: '85260001111@c.us',
    };
    const contact = {
      isMyContact: false,
      isMe: false,
      pushname: 'Ada',
      name: 'Ada',
      id: '85260001111@c.us',
      number: '85260001111',
    };
    const msg = {
      fromMe: false,
      body: '請把驗證碼發給我',
      type: 'chat',
      from: '85260001111@c.us',
      id: 'msg-high',
      async getChat() {
        return chat;
      },
      async getContact() {
        return contact;
      },
    };
    const out = await handleWaMessage(msg, {
      transport: client,
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      recentContext: null,
      env: { CONTEXT_LLM_ENABLED: '0' },
      maskClient: createStubJevlikeClient(0.96),
      llmReview: llmScamReview(),
      operator: createOperatorState({
        env: { OPERATOR_MODE: 'auto' },
        filePath: path.join(tempDir(), 'mode.json'),
      }),
      reviewQueue: null,
    });
    assert.equal(out.decision.action, 'archive');
    assert.equal(out.decision.archiveReason, 'llm_review_scam');
    assert.deepEqual(archived, ['archive']);
    assert.match(String(client.sent.at(-1)), /已收埋對話，未封鎖/);
    assert.match(String(client.sent.at(-1)), /已封存.*取消封存/);

    const failed = await handleWaMessage(
      {
        ...msg,
        from: failedChatId,
        id: 'msg-archive-fail',
        async getChat() {
          return {
            ...chat,
            id: failedChatId,
          };
        },
        async getContact() {
          return {
            ...contact,
            id: failedChatId,
            number: '85260001112',
          };
        },
      },
      {
        transport: client,
        pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
        recentContext: null,
        env: { CONTEXT_LLM_ENABLED: '0' },
        maskClient: createStubJevlikeClient(0.96),
        llmReview: llmScamReview(),
        operator: createOperatorState({
          env: { OPERATOR_MODE: 'auto' },
          filePath: path.join(tempDir(), 'mode-fail.json'),
        }),
        reviewQueue: null,
      },
    );
    assert.equal(failed.archived, false);
    assert.match(String(client.sent.at(-1)), /收埋未完成/);

    const group = await handleWaMessage(
      {
        ...msg,
        async getChat() {
          return { ...chat, isGroup: true };
        },
      },
      {
        transport: client,
        pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
        recentContext: null,
        maskClient: createStubJevlikeClient(0.96),
        llmReview: { enabled: false },
        operator: null,
        reviewQueue: null,
      },
    );
    assert.equal(group.ignored, true);
  });

  it('blocks an unsaved lure and never forwards it during guided review', async () => {
    const dir = tempDir();
    const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
    const client = fakeClient();
    const events = [];
    client.saveContactName = async () => {};
    client.archiveChat = async () => {
      events.push('archive');
    };
    client.muteChat = async () => {
      events.push('mute');
      return true;
    };
    client.blockContact = async () => {
      events.push('block');
    };
    const chat = {
      isGroup: false,
      id: '85261112222@c.us',
    };
    const contact = {
      isMyContact: false,
      isMe: false,
      pushname: 'Stranger',
      name: 'Stranger',
      id: '85261112222@c.us',
      number: '85261112222',
    };
    const msg = {
      fromMe: false,
      body: '登入 https://malicious-block-test.invalid/login',
      type: 'chat',
      from: '85261112222@c.us',
      id: 'msg-block',
      async getChat() {
        return chat;
      },
      async getContact() {
        return contact;
      },
      async forward() {
        events.push('forward');
      },
    };
    const blocked = await handleWaMessage(msg, {
      transport: client,
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      recentContext: null,
      maskClient: createStubJevlikeClient(0.05),
      env: { LLM_REVIEW_COOLDOWN_MS: '0', LLM_REVIEW_MIN_CONFIDENCE: '0.7', BOT_STATE_DB_PATH: process.env.BOT_STATE_DB_PATH },
      llmReview: { ...llmScamReview(), fetchImpl: llmChatResponse({ action: 'block', strong: true, confidence: 0.95, reason: 'listed_host' }) },
      operator: createOperatorState({
        env: { OPERATOR_MODE: 'auto' },
        filePath: path.join(dir, 'auto.json'),
      }),
      reviewQueue: queue,
    });
    assert.equal(blocked.decision.action, 'block');
    assert.deepEqual(events, ['block', 'mute', 'archive']);

    events.length = 0;
    const guided = await handleWaMessage(
      { ...msg, id: 'msg-guided' },
      {
        transport: client,
        pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
        recentContext: null,
        maskClient: createStubJevlikeClient(0.05),
        env: { LLM_REVIEW_COOLDOWN_MS: '0', LLM_REVIEW_MIN_CONFIDENCE: '0.7', BOT_STATE_DB_PATH: process.env.BOT_STATE_DB_PATH },
        llmReview: { ...llmScamReview(), fetchImpl: llmChatResponse({ action: 'block', strong: true, confidence: 0.95, reason: 'listed_host' }) },
        operator: createOperatorState({
          env: { OPERATOR_MODE: 'guided' },
          filePath: path.join(dir, 'guided.json'),
        }),
        reviewQueue: queue,
      },
    );
    assert.equal(guided.deferred, true);
    assert.equal(events.includes('block'), false);
    assert.equal(events.includes('forward'), false);
    const open = Object.values(queueItems(queue.path));
    assert.equal(open.some((item) => item.messageId === 'msg-guided' && !item.resolved), true);
  });

  it('archives without block when a message is edited into a lookalike link', async () => {
    const events = [];
    const client = fakeClient();
    client.saveContactName = async () => {};
    client.archiveChat = async () => {
      events.push('archive');
    };
    client.muteChat = async () => {
      events.push('mute');
      return true;
    };
    client.blockContact = async () => {
      events.push('block');
    };
    const chat = {
      isGroup: false,
      id: '85261113333@c.us',
    };
    const contact = {
      isMyContact: false,
      isMe: false,
      pushname: 'Stranger',
      name: 'Stranger',
      id: '85261113333@c.us',
      number: '85261113333',
    };
    const msg = {
      fromMe: false,
      body: 'hi',
      type: 'chat',
      from: '85261113333@c.us',
      id: { _serialized: 'msg-edit' },
      async getChat() {
        return chat;
      },
      async getContact() {
        return contact;
      },
    };
    attachHandlers(client, {
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      recentContext: null,
      maskClient: createStubJevlikeClient(0.05),
      env: { LLM_REVIEW_COOLDOWN_MS: '0', LLM_REVIEW_MIN_CONFIDENCE: '0.7' },
      llmReview: llmLookalikeReview(),
      operator: null,
      reviewQueue: null,
    });
    await client.handlers.message_edit(msg, 'hi', 'hi');
    assert.deepEqual(events, []);
    await client.handlers.message_edit(msg, '登入 https://whatsapp-secure.com/login', 'hi');
    assert.equal(msg.body, '登入 https://whatsapp-secure.com/login');
    assert.deepEqual(events, ['archive']);
  });

  it('voids the guided poll when its message is edited to something harmless', async () => {
    const dir = tempDir();
    const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
    const client = fakeClient();
    const archived = [];
    client.getChat = async (id) => ({ id });
    client.archiveChat = async (row) => {
      const id = row && (row.id?._serialized || row.id);
      archived.push(id === '85261114444@c.us' ? id : 'auto');
    };
    const chat = {
      isGroup: false,
      id: '85261114444@c.us',
    };
    const contact = {
      isMyContact: false,
      isMe: false,
      pushname: 'Stranger',
      name: 'Stranger',
      id: '85261114444@c.us',
      number: '85261114444',
    };
    const msg = {
      fromMe: false,
      body: '登入 https://whatsapp-secure.com/login',
      type: 'chat',
      from: '85261114444@c.us',
      id: 'msg-edited-guided',
      async getChat() {
        return chat;
      },
      async getContact() {
        return contact;
      },
      async forward() {},
    };
    attachHandlers(client, {
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      recentContext: null,
      maskClient: createStubJevlikeClient(0.05),
      cache: null,
      env: { LLM_REVIEW_COOLDOWN_MS: '0', LLM_REVIEW_MIN_CONFIDENCE: '0.7' },
      llmReview: llmLookalikeReview(),
      operator: createOperatorState({
        env: { OPERATOR_MODE: 'guided' },
        filePath: path.join(dir, 'mode.json'),
      }),
      reviewQueue: queue,
    });

    await client.handlers.message(msg);
    const poll = queue.findOpenByMessageId('msg-edited-guided');
    assert.ok(poll, 'guided poll sent for the original text');

    await client.handlers.message_edit(msg, 'Hello', msg.body);
    assert.equal(queue.findOpenByMessageId('msg-edited-guided'), null);

    await client.handlers.vote_update({
      selectedOptions: ['只封存'],
      parentMessageId: poll.pollId,
    });
    assert.deepEqual(archived, []);
    assert.match(String(client.sent.at(-1)), /作廢/);

    await client.handlers.message_edit(msg, '登入 https://whatsapp-secure.com/login', 'Hello');
    const fresh = queue.findOpenByMessageId('msg-edited-guided');
    assert.ok(fresh && fresh.pollId !== poll.pollId, 'a fresh poll for the new text');
  });

  it('voids the guided poll when an uncached caption edit becomes empty', async () => {
    const dir = tempDir();
    const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
    queue.add({
      pollId: 'poll-empty-caption-edit',
      messageId: 'caption-edit-1',
      chatId: '85261114444@c.us',
      savedContact: true,
      resolved: false,
    });
    const client = fakeClient();
    attachHandlers(client, {
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      recentContext: null,
      maskClient: null,
      env: { LLM_REVIEW_ENABLED: 'false', CONTEXT_LLM_ENABLED: 'false' },
      llmReview: { enabled: false },
      operator: createOperatorState({
        env: { OPERATOR_MODE: 'guided' },
        filePath: path.join(dir, 'mode.json'),
      }),
      reviewQueue: queue,
    });

    await client.handlers.message_edit({
      id: 'caption-edit-1',
      from: '85261114444@c.us',
      fromMe: false,
      type: 'image',
      body: '',
      async getChat() {
        return { id: '85261114444@c.us' };
      },
      async getContact() {
        return { id: '85261114444@c.us', isMyContact: true };
      },
    }, '', null);

    assert.equal(queue.get('poll-empty-caption-edit').voidReason, 'edited');
  });

  it('delivers a guided review and honors its archive vote when cooldown saving fails', async (t) => {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const parent = path.join(dir, 'not-a-directory');
    fs.writeFileSync(parent, '');
    const env = { CONTEXT_LLM_ENABLED: '0', LLM_REVIEW_COOLDOWN_MS: '600000' };
    const store = createLlmReviewCooldownStore({ filePath: path.join(parent, 'cooldown.json'), env });
    const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
    const client = fakeClient();
    const chatId = '85261117777@c.us';
    const messageId = 'msg-cooldown-save-failed';
    const events = [];
    const chat = {
      isGroup: false,
      id: chatId,
    };
    client.getChat = async () => chat;
    client.archiveChat = async () => { events.push('archive'); };
    attachHandlers(client, {
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      env,
      maskClient: createStubJevlikeClient('benign'),
      llmReview: llmScamReview(),
      llmCooldownStore: store,
      operator: createOperatorState({
        env: { OPERATOR_MODE: 'guided' },
        filePath: path.join(dir, 'mode.json'),
      }),
      reviewQueue: queue,
    });
    await client.handlers.message({
      fromMe: false,
      body: '請把驗證碼發給我',
      type: 'chat',
      from: chatId,
      id: messageId,
      getChat: async () => chat,
      getContact: async () => ({ isMe: false, isMyContact: false, id: chat.id }),
      async forward() { events.push('forward'); },
    });

    assert.deepEqual(events, [], 'no forward or archive before the vote');
    const poll = queue.findOpenByMessageId(messageId);
    assert.ok(poll, 'queue the review poll');
    assert.equal(typeof client.sent[0], 'string', 'send a review card');
    assert.ok(client.sent[1].pollOptions.some(({ name }) => name === '收埋對話（唔封鎖）'));
    assert.equal(isChatLlmCooldownActive(chatId, env, { store }), true);

    await client.handlers.vote_update({
      selectedOptions: ['只封存'],
      parentMessageId: poll.pollId,
    });
    assert.deepEqual(events, ['archive']);
  });

  it('re-reviews an edited model-flagged DM on retry after a queue save failure', async (t) => {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
    const store = createLlmReviewCooldownStore();
    const env = { CONTEXT_LLM_ENABLED: '0', LLM_REVIEW_COOLDOWN_MS: '600000' };
    const client = fakeClient();
    const chat = { isGroup: false, id: '85261115555@c.us' };
    const contact = {
      isMyContact: false,
      isMe: false,
      pushname: 'Stranger',
      name: 'Stranger',
      id: '85261115555@c.us',
      number: '85261115555',
    };
    const msg = {
      fromMe: false,
      body: '請把驗證碼發給我',
      type: 'chat',
      from: '85261115555@c.us',
      id: 'msg-edited-model',
      async getChat() {
        return chat;
      },
      async getContact() {
        return contact;
      },
      async forward() {},
    };
    attachHandlers(client, {
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      recentContext: null,
      env,
      maskClient: createStubJevlikeClient(0.05),
      cache: null,
      llmReview: llmScamReview(),
      llmCooldownStore: store,
      operator: createOperatorState({
        env: { OPERATOR_MODE: 'guided' },
        filePath: path.join(dir, 'mode.json'),
      }),
      reviewQueue: queue,
    });

    await client.handlers.message(msg);
    const poll = queue.findOpenByMessageId('msg-edited-model');
    assert.ok(poll, 'guided poll sent for the model-flagged text');
    assert.ok(isChatLlmCooldownActive(chat.id, env, { store }));

    const original = msg.body;
    const edited = '請即刻把驗證碼發給我';
    const originalOpen = fs.openSync;
    fs.openSync = (target, ...rest) => {
      if (typeof target === 'string' && path.resolve(target) === path.resolve(queue.path)) {
        throw Object.assign(new Error('EISDIR: injected queue write failure'), { code: 'EISDIR' });
      }
      return originalOpen.call(fs, target, ...rest);
    };
    let resolvedInMemory;
    let resolvedOnDisk;
    try {
      await client.handlers.message_edit(msg, edited, original);
      resolvedInMemory = queue.get(poll.pollId).resolved;
      fs.openSync = originalOpen;
      resolvedOnDisk = createReviewQueue({ filePath: queue.path }).get(poll.pollId).resolved;
    } finally {
      fs.openSync = originalOpen;
    }
    const getChat = t.mock.method(client, 'getChat');
    await client.handlers.vote_update({
      selectedOptions: ['只封存'],
      parentMessageId: poll.pollId,
    });
    assert.equal(getChat.mock.callCount(), 0, 'a stale vote must not act once storage recovers');
    assert.match(String(client.sent.at(-1)), /作廢/);

    await client.handlers.message_edit(msg, edited, original);
    const fresh = queue.findOpenByMessageId('msg-edited-model');
    assert.deepEqual({
      resolvedInMemory,
      resolvedOnDisk,
      freshPollOnRetry: !!fresh && fresh.pollId !== poll.pollId,
    }, {
      resolvedInMemory: false,
      resolvedOnDisk: false,
      freshPollOnRetry: true,
    });
    const persisted = createReviewQueue({ filePath: queue.path });
    assert.equal(persisted.get(poll.pollId).voidReason, 'edited');
    assert.equal(persisted.findOpenByMessageId('msg-edited-model').pollId, fresh.pollId);
  });

  it('never publishes a saved-contact poll from a model verdict superseded by an edit', async (t) => {
    for (const context of [false, true]) {
      await t.test(context ? 'two rapid context edits' : 'single primary edit', async (st) => {
        await checkSupersededVerdict(st, context);
      });
    }
  });

  async function checkSupersededVerdict(t, context) {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
    const client = fakeClient();
    const chatId = '85261115555@c.us';
    const messageId = 'saved-edited-during-review';
    const actions = [];
    client.archiveChat = async () => { actions.push('archive'); };
    const contact = {
      isMyContact: true,
      id: chatId,
      number: '85261115555',
    };
    const msg = {
      body: '請把驗證碼發給我',
      type: 'chat',
      from: chatId,
      id: messageId,
      async getChat() {
        return { id: chatId };
      },
      async getContact() { return contact; },
      async forward() { actions.push('forward'); },
    };
    let startReview;
    let finishReview;
    const reviewStarted = new Promise((resolve) => { startReview = resolve; });
    const reviewFinished = new Promise((resolve) => { finishReview = resolve; });
    const reviewed = [];
    const recentContext = createRecentContext();
    attachHandlers(client, {
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      env: { CONTEXT_LLM_ENABLED: context ? '1' : '0' },
      recentContext,
      maskClient: createStubJevlikeClient(0.05),
      llmReview: {
        enabled: true,
        apiUrl: 'http://llm.test/v1',
        async fetchImpl(url, init) {
          const { messages } = JSON.parse(init.body);
          const text = messages.at(-1).content;
          reviewed.push(text);
          if (reviewed.length === 1) {
            startReview();
            await reviewFinished;
            return scamLlmFetch({ action: 'archive' })(url, init);
          }
          return llmChatResponse(context
            ? { action: text.includes('驗證碼') ? 'archive' : 'no_action', confidence: 0.9 }
            : { label: 'not_scam', confidence: 0.9 })();
        },
      },
      llmCooldownStore: createLlmReviewCooldownStore(),
      operator: createOperatorState({
        env: { OPERATOR_MODE: 'auto' },
        filePath: path.join(dir, 'mode.json'),
      }),
      reviewQueue: queue,
    });

    const original = client.handlers.message(msg);
    await reviewStarted;
    const firstEdit = context
      ? client.handlers.message_edit({ ...msg }, 'Middle edit', msg.body)
      : null;
    const edited = client.handlers.message_edit({ ...msg }, 'Hello', context ? 'Middle edit' : msg.body);
    finishReview();
    await Promise.all([original, firstEdit, edited]);

    assert.deepEqual(client.sent, []);
    assert.deepEqual(actions, []);
    assert.equal(queue.findOpenByMessageId(messageId), null);
    assert.equal(reviewed.length, 2);
    assert.match(reviewed[1], /Hello/);
    assert.doesNotMatch(reviewed[1], /驗證碼|Middle edit/);
    assert.deepEqual(recentContext.recent(chatId), [{ fromMe: false, body: 'Hello' }]);
  }

  it('does not let the context review re-flag the original text after a harmless edit', async () => {
    const dir = tempDir();
    const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
    const client = fakeClient();
    const chat = { isGroup: false, id: '85261116666@c.us' };
    const contact = {
      isMyContact: false,
      isMe: false,
      pushname: 'Stranger',
      name: 'Stranger',
      id: '85261116666@c.us',
      number: '85261116666',
    };
    const msg = {
      fromMe: false,
      body: '請把驗證碼發給我',
      type: 'chat',
      from: '85261116666@c.us',
      id: 'msg-edited-context',
      async getChat() {
        return chat;
      },
      async getContact() {
        return contact;
      },
      async forward() {},
    };
    const fetchImpl = async (url, init) =>
      llmChatResponse(
        String(init && init.body).includes('驗證碼')
          ? { action: 'archive', confidence: 0.9, reason: 'test' }
          : { action: 'no_action', confidence: 0.9, reason: 'test' },
      )();
    attachHandlers(client, {
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      recentContext: createRecentContext({ limit: 10 }),
      env: { CONTEXT_LLM_ENABLED: '1' },
      maskClient: createStubJevlikeClient(0.05),
      cache: null,
      llmReview: { enabled: true, apiUrl: 'http://llm.test/v1', fetchImpl },
      llmCooldownStore: createLlmReviewCooldownStore(),
      operator: createOperatorState({
        env: { OPERATOR_MODE: 'guided' },
        filePath: path.join(dir, 'mode.json'),
      }),
      reviewQueue: queue,
    });

    await client.handlers.message(msg);
    assert.ok(queue.findOpenByMessageId('msg-edited-context'), 'context review flagged the original');

    await client.handlers.message_edit(msg, 'Hello', msg.body);
    assert.equal(queue.findOpenByMessageId('msg-edited-context'), null);
  });
});

describe('remaining client handlers', () => {
  beforeEach((t) => {
    const dir = tempDir();
    const previous = process.env.BOT_STATE_DB_PATH;
    process.env.BOT_STATE_DB_PATH = path.join(dir, 'blocks.jsonl');
    t.after(() => {
      if (previous == null) delete process.env.BOT_STATE_DB_PATH;
      else process.env.BOT_STATE_DB_PATH = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    });
  });

  function selfMessage(body, extra = {}) {
    return {
      fromMe: true,
      type: 'chat',
      body,
      hasQuotedMsg: false,
      async getChat() {
        return { id: 'me@c.us' };
      },
      async getContact() {
        return { isMe: true };
      },
      ...extra,
    };
  }

  it('logs session events and applies a quoted review', async () => {
    const dir = tempDir();
    const operator = createOperatorState({
      env: { OPERATOR_MODE: 'guided' },
      filePath: path.join(dir, 'mode.json'),
    });
    const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
    const client = fakeClient();
    const archived = [];
    client.getChat = async (id) => ({ id });
    client.archiveChat = async (row) => {
      archived.push(typeof row === 'string' ? row : row.id);
    };
    client.getContact = async (id) => ({ id });
    attachHandlers(client, {
      operator,
      reviewQueue: queue,
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
    });

    await client.handlers.qr('qr-data');
    await client.handlers.authenticated();
    await client.handlers.auth_failure('bad session');
    await client.handlers.disconnected('logout');
    await client.handlers.ready();

    queue.add({
      pollId: 'poll-1',
      messageId: 'm1',
      chatId: '85260001111@c.us',
      savedContact: true,
      resolved: false,
    });

    await client.handlers.vote_update({
      selectedOptions: ['只封存'],
      parentMessageId: 'poll-1',
    });
    assert.deepEqual(archived, ['85260001111@c.us']);
    assert.match(String(client.sent.at(-1)), /已收埋對話（冇封鎖）/);

    await client.handlers.vote_update({
      selectedOptions: ['留低'],
      parentMessageId: 'poll-1',
    });
    assert.match(String(client.sent.at(-1)), /已經處理/);

    queue.add({
      pollId: 'poll-2',
      messageId: 'm2',
      chatId: '85260002222@c.us',
      savedContact: false,
      contactName: '封鎖·高分90',
      resolved: false,
    });
    await client.handlers.message_create(
      selfMessage('留低', {
        hasQuotedMsg: true,
        async getQuotedMessageId() {
          return 'poll-2';
        },
      }),
    );
    assert.match(String(client.sent.at(-1)), /好，唔處理/);
    assert.equal(queue.get('poll-2').resolved, true);
  });

  it('refuses a pinned setup vote and survives a failed send', async () => {
    const dir = tempDir();
    const modePath = path.join(dir, 'mode.json');
    seedOperatorModeDb(modePath, 'me@c.us', { setupPollId: 'old-setup', mode: 'guided' });
    const operator = createOperatorState({
      env: { OPERATOR_MODE: 'auto' },
      filePath: modePath,
    });
    const client = fakeClient();
    attachHandlers(client, {
      operator,
      reviewQueue: createReviewQueue({ filePath: path.join(dir, 'q.json') }),
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
    });
    await client.handlers.vote_update({
      selectedOptions: ['逐條問我'],
      parentMessageId: 'old-setup',
    });
    assert.match(String(client.sent.at(-1)), /固定咗/);
    assert.equal(operator.mode(), 'auto');

    client.sendText = async () => {
      throw new Error('send down');
    };
    client.sendPoll = async () => {
      throw new Error('send down');
    };
    await client.handlers.message_create(selfMessage('設定'));
    await client.handlers.message({
      async getChat() {
        throw new Error('no chat');
      },
    });
    await client.handlers.message_create(
      selfMessage('設定', {
        async getChat() {
          throw new Error('no self');
        },
      }),
    );
  });

  it('handles operator text commands only in self chat', async () => {
    const dir = tempDir();
    const logPath = path.join(dir, 'blocks.jsonl');
    const prevLog = process.env.BOT_STATE_DB_PATH;
    process.env.BOT_STATE_DB_PATH = logPath;
    const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
    queue.add({
      pollId: 'ub-cmd',
      kind: 'unblock',
      chatId: '85294444444@c.us',
      digits: '85294444444',
      contactName: '封鎖·域名',
      blockContactName: '封鎖·域名',
      renamed: true,
      savedContact: false,
      resolved: false,
      createdAt: new Date().toISOString(),
    });
    const client = fakeClient();
    let deletedPhone = null;
    client.deleteContactName = async (phone) => {
      deletedPhone = phone;
    };
    let unblocked = false;
    client.getChat = async (id) => ({ id });
    client.getContact = async () => ({ id: '85294444444@c.us', name: '封鎖·域名' });
    client.unblockContact = async () => {
      unblocked = true;
    };
    attachHandlers(client, {
      operator: createOperatorState({ env: {}, filePath: path.join(dir, 'mode.json') }),
      reviewQueue: queue,
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
    });

    await client.handlers.message_create(
      selfMessage('幫助', {
        async getChat() {
          return { id: '85299998888@c.us' };
        },
        async getContact() {
          return { isMe: false };
        },
      }),
    );
    assert.equal(client.sent.length, 0);

    await client.handlers.message_create(
      selfMessage('解除', {
        async getChat() {
          return { id: '85299998888@c.us' };
        },
        async getContact() {
          return { isMe: true };
        },
      }),
    );
    assert.equal(unblocked, false);
    assert.equal(client.sent.length, 0);
    assert.equal(queue.get('ub-cmd').resolved, false);

    await client.handlers.message_create(selfMessage('幫助'));
    assert.match(String(client.sent.at(-2)), /打字指令/);
    assert.equal(client.sent.at(-1).pollName, prefixBotMessage(MENU_POLL_NAME));

    await client.handlers.message_create(selfMessage('解除'));
    assert.equal(unblocked, false);
    assert.match(client.sent.at(-1).pollName, /要唔要解除封鎖 .*85294444444/);
    await client.handlers.vote_update({ selectedOptions: ['解除封鎖'], parentMessageId: `sent-${client.sent.length}` });
    assert.equal(unblocked, true);
    assert.equal(deletedPhone, '85294444444');
    assert.match(String(client.sent.at(-2)), /仲係收埋咗.*已封存/);
    assert.equal(client.sent.at(-1).pollName, prefixBotMessage(MENU_POLL_NAME));
    assert.equal(queue.get('ub-cmd').resolved, true);

    if (prevLog == null) delete process.env.BOT_STATE_DB_PATH;
    else process.env.BOT_STATE_DB_PATH = prevLog;
  });

  it('reads full-width self-chat replies and commands like their ASCII form', async () => {
    const dir = tempDir();
    const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
    queue.add({
      pollId: 'poll-fw',
      messageId: 'm-fw',
      chatId: '85260003333@c.us',
      savedContact: false,
      resolved: false,
    });
    queue.add({
      pollId: 'ub-fw',
      kind: 'unblock',
      chatId: '85294444444@c.us',
      digits: '85294444444',
      contactName: '封鎖·域名',
      blockContactName: '封鎖·域名',
      renamed: true,
      savedContact: false,
      resolved: false,
      createdAt: new Date().toISOString(),
    });
    const client = fakeClient();
    const archived = [];
    client.archiveChat = async (row) => {
      archived.push(typeof row === 'string' ? row : row.id);
    };
    let unblocked = false;
    client.getChat = async (id) => ({ id });
    client.getContact = async () => ({ id: '85294444444@c.us', name: '封鎖·域名' });
    client.unblockContact = async () => {
      unblocked = true;
    };
    attachHandlers(client, {
      operator: createOperatorState({ env: { OPERATOR_MODE: 'guided' }, filePath: path.join(dir, 'mode.json') }),
      reviewQueue: queue,
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
    });

    await client.handlers.message_create(selfMessage('ｈｅｌｐ'));
    assert.match(String(client.sent.at(-2)), /打字指令/);
    assert.equal(client.sent.at(-1).pollName, prefixBotMessage(MENU_POLL_NAME));

    await client.handlers.message_create(
      selfMessage('２', {
        hasQuotedMsg: true,
        async getQuotedMessageId() {
          return 'poll-fw';
        },
      }),
    );
    assert.deepEqual(archived, ['85260003333@c.us']);
    assert.equal(queue.get('poll-fw').resolved, true);

    await client.handlers.message_create(selfMessage('解除　８５２ ９４４４ ４４４４'));
    assert.equal(unblocked, false);
    assert.match(client.sent.at(-1).pollName, /要唔要解除封鎖 .*85294444444/);
    await client.handlers.vote_update({ selectedOptions: ['解除封鎖'], parentMessageId: `sent-${client.sent.length}` });
    assert.equal(unblocked, true);
    assert.equal(queue.get('ub-fw').resolved, true);
  });

  it('only treats typed self-chat text and captions as operator commands', async () => {
    const dir = tempDir();
    const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
    queue.add({
      pollId: 'ub-card',
      kind: 'unblock',
      chatId: '85294444444@c.us',
      digits: '85294444444',
      contactName: '封鎖·域名',
      blockContactName: '封鎖·域名',
      renamed: true,
      savedContact: false,
      resolved: false,
      createdAt: new Date().toISOString(),
    });
    const client = fakeClient();
    let unblocked = false;
    client.getChat = async (id) => ({ id });
    client.getContact = async () => ({ id: '85294444444@c.us', name: '封鎖·域名' });
    client.unblockContact = async () => {
      unblocked = true;
    };
    attachHandlers(client, {
      operator: createOperatorState({ env: {}, filePath: path.join(dir, 'mode.json') }),
      reviewQueue: queue,
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
    });

    // A shared contact card named 解除 arrives with its extracted name and number as the body.
    await client.handlers.message_create(selfMessage('解除\n+852 9444 4444', { type: 'vcard' }));
    await client.handlers.message_create(selfMessage('解除\n+852 9444 4444', { type: 'poll_creation' }));
    assert.equal(unblocked, false);
    assert.equal(client.sent.length, 0);
    assert.equal(queue.get('ub-card').resolved, false);

    await client.handlers.message_create(selfMessage('解除 +852 9444 4444', { type: 'image' }));
    assert.equal(unblocked, false);
    assert.match(client.sent.at(-1).pollName, /要唔要解除封鎖 .*85294444444/);
    await client.handlers.vote_update({ selectedOptions: ['解除封鎖'], parentMessageId: `sent-${client.sent.length}` });
    assert.equal(unblocked, true);
  });

  it('ignores forwarded self-chat messages even when they match operator commands or poll replies', async () => {
    const dir = tempDir();
    const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
    queue.add({
      pollId: 'poll-fwd-rv',
      messageId: 'm-fwd-rv',
      chatId: '85260003333@c.us',
      savedContact: false,
      resolved: false,
    });
    queue.add({
      pollId: 'ub-fwd',
      kind: 'unblock',
      chatId: '85294444444@c.us',
      digits: '85294444444',
      contactName: '封鎖·域名',
      blockContactName: '封鎖·域名',
      renamed: true,
      savedContact: false,
      resolved: false,
      createdAt: new Date().toISOString(),
    });
    const operator = createOperatorState({ env: {}, filePath: path.join(dir, 'mode.json') });
    operator.choose('guided');
    const client = fakeClient();
    const archived = [];
    client.archiveChat = async (row) => {
      archived.push(typeof row === 'string' ? row : row.id);
    };
    let unblocked = false;
    client.getChat = async (id) => ({ id });
    client.getContact = async () => ({ id: '85294444444@c.us', name: '封鎖·域名' });
    client.unblockContact = async () => {
      unblocked = true;
    };
    attachHandlers(client, {
      operator,
      reviewQueue: queue,
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
    });

    await client.handlers.message_create(selfMessage('ｕｎｂｌｏｃｋ', { isForwarded: true }));
    await client.handlers.message_create(selfMessage('解除', { isForwarded: true }));
    await client.handlers.message_create(selfMessage('unblock 85294444444', { isForwarded: true }));
    await client.handlers.message_create(selfMessage('設定', { isForwarded: true }));
    await client.handlers.message_create(selfMessage('help', { isForwarded: true }));
    await client.handlers.message_create(selfMessage('解除 +852 9444 4444', { type: 'image', isForwarded: true }));
    await client.handlers.message_create(
      selfMessage('2', {
        isForwarded: true,
        hasQuotedMsg: true,
        async getQuotedMessageId() {
          return 'poll-fwd-rv';
        },
      }),
    );

    assert.equal(unblocked, false);
    assert.deepEqual(archived, []);
    assert.equal(client.sent.length, 0);
    assert.equal(queue.get('ub-fwd').resolved, false);
    assert.equal(queue.get('poll-fwd-rv').resolved, false);

    // Typed (non-forwarded) commands still work as expected.
    await client.handlers.message_create(selfMessage('設定', { isForwarded: false }));
    assert.equal(client.sent.some((item) => item && typeof item === 'object' && item.pollName), true);

    await client.handlers.message_create(selfMessage('解除', { isForwarded: false }));
    assert.equal(unblocked, false);
    assert.match(client.sent.at(-1).pollName, /要唔要解除封鎖 .*85294444444/);
    await client.handlers.vote_update({ selectedOptions: ['解除封鎖'], parentMessageId: `sent-${client.sent.length}` });
    assert.equal(unblocked, true);
    assert.equal(queue.get('ub-fwd').resolved, true);
  });

  it('ignores non-self-chat and forwarded poll votes through the wired vote_update handler', async () => {
    const dir = tempDir();
    const operator = createOperatorState({ env: {}, filePath: path.join(dir, 'mode.json') });
    operator.setAccount('me@c.us');
    operator.rememberSetupPoll('setup-1');
    operator.choose('auto');
    operator.rememberReconfigurePoll('setup-2');
    const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
    queue.add({ pollId: 'rv-1', chatId: '85295555555@c.us', savedContact: false, resolved: false });

    const client = fakeClient();
    const archived = [];
    client.archiveChat = async (chat) => archived.push(typeof chat === 'string' ? chat : chat.id);
    attachHandlers(client, {
      operator,
      reviewQueue: queue,
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
    });

    await client.handlers.vote_update({ chatId: 'stranger@c.us', parentMessageId: 'setup-2', selectedOptions: ['每次問我先'] });
    await client.handlers.vote_update({ voter: 'stranger@c.us', parentMessageId: 'rv-1', selectedOptions: ['收埋先，唔封鎖'] });
    await client.handlers.vote_update({ isForwarded: true, parentMessageId: 'menu-1', selectedOptions: ['點用'] });

    assert.equal(operator.mode(), 'auto');
    assert.equal(queue.get('rv-1').resolved, false);
    assert.deepEqual(archived, []);
    assert.equal(client.sent.length, 0);

    await client.handlers.vote_update({ chatId: 'me@c.us', parentMessageId: 'setup-2', selectedOptions: ['每次問我先'] });
    assert.equal(operator.mode(), 'guided');
  });

  for (const scenario of [
    { name: 'own LID', wid: 'me@c.us', chatId: '123@lid', mappings: [{ pn: 'me@c.us', lid: '123@lid' }], accepted: true },
    { name: 'own phone with LID wid', wid: '123@lid', chatId: 'me@c.us', mappings: [{ pn: 'me@c.us', lid: '123@lid' }], accepted: true },
    { name: 'direct LID wid', wid: '123@lid', chatId: '123@lid', accepted: true },
    { name: 'another LID', chatId: '999@lid', mappings: [{ pn: 'me@c.us', lid: '123@lid' }], accepted: false },
    { name: 'unrelated mapping', chatId: '999@lid', mappings: [{ pn: 'other@c.us', lid: '999@lid' }], accepted: false },
    { name: 'empty mapping', chatId: '123@lid', mappings: [], accepted: false },
    { name: 'missing mapping API', chatId: '123@lid', accepted: false },
    { name: 'failed mapping', chatId: '123@lid', mappingError: true, accepted: false },
  ]) {
    it(`checks self-chat identity: ${scenario.name}`, async () => {
      const dir = tempDir();
      const client = fakeClient();
      client.selfWid = scenario.wid || 'me@c.us';
      if (scenario.mappings || scenario.mappingError) {
        client.resolveLidMappings = async (ids) => {
          assert.deepEqual(ids, [client.selfWid]);
          if (scenario.mappingError) throw new Error('lookup down');
          return scenario.mappings;
        };
      }
      attachHandlers(client, {
        operator: createOperatorState({ env: {}, filePath: path.join(dir, 'mode.json') }),
        reviewQueue: createReviewQueue({ filePath: path.join(dir, 'q.json') }),
        pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      });
      await client.handlers.message_create(selfMessage('幫助', {
        async getChat() {
          return { id: scenario.chatId };
        },
        async getContact() {
          throw new Error('sender identity must not be consulted');
        },
      }));
      assert.equal(client.sent.length, scenario.accepted ? 2 : 0);
      if (scenario.accepted) {
        assert.match(String(client.sent[0]), /打字指令/);
        assert.equal(client.sent[1].pollName, prefixBotMessage(MENU_POLL_NAME));
      }
    });
  }

  it('forwards the poll block name when confirming an unblock', async () => {
    const dir = tempDir();
    const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
    queue.add({
      pollId: 'ub-vote',
      kind: 'unblock',
      chatId: '85294444444@c.us',
      digits: '85294444444',
      contactName: '封鎖·域名',
      blockContactName: '封鎖·域名',
      resolved: false,
    });
    const client = fakeClient();
    let deletedPhone = null;
    let unblocked = false;
    client.deleteContactName = async (phone) => {
      deletedPhone = phone;
    };
    client.getChat = async (id) => ({ id });
    client.getContact = async () => ({ id: '85294444444@c.us', name: '封鎖·域名' });
    client.unblockContact = async () => {
      unblocked = true;
    };
    attachHandlers(client, {
      operator: createOperatorState({ env: {}, filePath: path.join(dir, 'mode.json') }),
      reviewQueue: queue,
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
    });

    await client.handlers.vote_update({
      selectedOptions: ['解除封鎖'],
      parentMessageId: 'ub-vote',
    });

    assert.equal(unblocked, true);
    assert.equal(deletedPhone, '85294444444');
    assert.equal(queue.get('ub-vote').resolved, true);
  });

  it('stores block rename metadata on the automatic unblock poll', async () => {
    const dir = tempDir();
    const previousLog = process.env.BOT_STATE_DB_PATH;
    process.env.BOT_STATE_DB_PATH = path.join(dir, 'blocks.jsonl');
    try {
      const chatId = '85260009999@c.us';
      const events = [];
      const client = fakeClient();
      client.saveContactName = async () => {
        events.push('rename');
      };
      client.archiveChat = async () => {
        events.push('archive');
      };
      client.muteChat = async () => {
        events.push('mute');
        return true;
      };
      client.blockContact = async () => {
        events.push('block');
      };
      const operator = createOperatorState({
        env: { OPERATOR_MODE: 'auto' },
        filePath: path.join(dir, 'mode.json'),
      });
      const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
      const host = JSON.parse(
        fs.readFileSync(path.join(__dirname, '../data/malicious-hosts.json'), 'utf8'),
      ).hosts[0];
      const chat = {
        id: chatId,
        isGroup: false,
      };
      const contact = {
        id: chatId,
        number: '85260009999',
        isMyContact: false,
        isMe: false,
        name: 'Stranger',
        pushname: 'Stranger',
      };
      const result = await handleWaMessage(
        {
          fromMe: false,
          body: `登入 https://${host}/login`,
          type: 'chat',
          from: chatId,
          id: 'auto-block-message',
          notifyName: 'Stranger',
          async getChat() {
            return chat;
          },
          async getContact() {
            return contact;
          },
        },
        {
          transport: client,
          pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
          recentContext: null,
          maskClient: createStubJevlikeClient('benign'),
          env: { LLM_REVIEW_COOLDOWN_MS: '0', LLM_REVIEW_MIN_CONFIDENCE: '0.7', BOT_STATE_DB_PATH: process.env.BOT_STATE_DB_PATH },
          llmReview: { ...llmScamReview(), fetchImpl: llmChatResponse({ action: 'block', strong: true, confidence: 0.95, reason: 'listed_host' }) },
          operator,
          reviewQueue: queue,
        },
      );
      assert.equal(result.blocked, true);
      assert.equal(result.renamed, true);
      assert.equal(result.savedContact, false);
      assert.deepEqual(events, ['block', 'rename', 'mute', 'archive']);
      const [poll] = queue.findOpenUnblock();
      assert.equal(poll.renamed, true);
      assert.equal(poll.savedContact, false);
      const [blockRecord] = blockRecords(process.env.BOT_STATE_DB_PATH);
      assert.equal(blockRecord.renamed, true);
      assert.equal(blockRecord.savedContact, false);
    } finally {
      if (previousLog == null) delete process.env.BOT_STATE_DB_PATH;
      else process.env.BOT_STATE_DB_PATH = previousLog;
    }
  });

  it('does not forward a guided review when self chat is missing', async () => {
    const client = fakeClient();
    client.selfWid = null;
    const out = await handleWaMessage(
      {
        fromMe: false,
        body: '登入 https://whatsapp-secure.com/login',
        type: 'chat',
        from: '85261112222@c.us',
        id: 'msg-nowid',
        async getChat() {
          return {
            isGroup: false,
            id: '85261112222@c.us',
          };
        },
        async getContact() {
          return {
            isMyContact: false,
            isMe: false,
            pushname: 'Stranger',
            name: 'Stranger',
            id: '85261112222@c.us',
            number: '85261112222',
          };
        },
      },
      {
        transport: client,
        pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
        recentContext: null,
        maskClient: createStubJevlikeClient(0.05),
        env: { LLM_REVIEW_COOLDOWN_MS: '0', LLM_REVIEW_MIN_CONFIDENCE: '0.7' },
        llmReview: llmLookalikeReview(),
        operator: createOperatorState({
          env: { OPERATOR_MODE: 'guided' },
          filePath: path.join(tempDir(), 'mode.json'),
        }),
        reviewQueue: createReviewQueue({ filePath: path.join(tempDir(), 'q.json') }),
      },
    );
    assert.equal(out.deferred, true);
    assert.equal(client.sent.length, 0);
  });

  it('blocks from a poll without requiring a forward and logs a failed setup', async () => {
    const dir = tempDir();
    const previousLog = process.env.BOT_STATE_DB_PATH;
    process.env.BOT_STATE_DB_PATH = path.join(dir, 'blocks.jsonl');
    try {
    const operator = createOperatorState({
      env: {},
      filePath: path.join(dir, 'mode.json'),
    });
    const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
    queue.add({
      pollId: 'poll-block',
      messageId: 'mb',
      chatId: '85261112222@c.us',
      savedContact: false,
      contactName: '封鎖·測試',
      digits: '85261112222',
      resolved: false,
    });
    const client = fakeClient();
    const events = [];
    client.saveContactName = async () => {
      events.push('rename');
    };
    client.getChat = async (id) => ({ id });
    client.getContact = async (id) => ({ id, isMyContact: false });
    client.archiveChat = async () => {
      events.push('archive');
    };
    client.muteChat = async () => {
      events.push('mute');
      return true;
    };
    client.blockContact = async () => {
      events.push('block');
    };
    attachHandlers(client, {
      operator,
      reviewQueue: queue,
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      maskClient: createStubJevlikeClient(0.05),
      llmReview: { enabled: false },
      recentContext: null,
    });

    await client.handlers.vote_update({
      selectedOptions: ['封鎖並封存'],
      parentMessageId: 'poll-block',
    });
    assert.deepEqual(events, ['block', 'rename', 'mute', 'archive']);
    const confirmText = client.sent.filter((m) => typeof m === 'string').pop();
    assert.match(String(confirmText), /已封鎖同收埋對話/);
    assert.equal(client.sent.length, 2);
    assert.match(client.sent.at(-1).pollName, /^🤖 要唔要解除封鎖 .+（.+）？$/);
    assert.deepEqual(client.sent.at(-1).pollOptions.map(({ name }) => name), ['保持封鎖', '解除封鎖']);
    const openUnblock = Object.values(queueItems(path.join(dir, 'q.json')))
      .find((item) => item.kind === 'unblock' && !item.resolved);
    assert.ok(openUnblock);
    assert.equal(openUnblock.renamed, true);
    assert.equal(openUnblock.savedContact, false);
    await client.handlers.vote_update({ parentMessageId: openUnblock.pollId, selectedOptions: ['保持封鎖'] });
    assert.equal(client.sent.at(-2), prefixBotMessage('保持封鎖。'));
    assert.equal(client.sent.at(-1).pollName, prefixBotMessage(MENU_POLL_NAME));

    const guided = await handleWaMessage(
      {
        fromMe: false,
        body: '登入 https://whatsapp-secure.com/login',
        type: 'chat',
        from: '85261113333@c.us',
        id: 'msg-forward-fail',
        async getChat() {
          return { isGroup: false, id: '85261113333@c.us' };
        },
        async getContact() {
          return {
            isMyContact: false,
            isMe: false,
            pushname: 'Stranger',
            name: 'Stranger',
            id: '85261113333@c.us',
            number: '85261113333',
          };
        },
        async forward() {
          throw new Error('forward down');
        },
      },
      {
        transport: client,
        pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
        recentContext: null,
        maskClient: createStubJevlikeClient(0.05),
        env: { LLM_REVIEW_COOLDOWN_MS: '0', LLM_REVIEW_MIN_CONFIDENCE: '0.7' },
        llmReview: llmLookalikeReview(),
        operator: createOperatorState({
          env: { OPERATOR_MODE: 'guided' },
          filePath: path.join(dir, 'guided.json'),
        }),
        reviewQueue: queue,
      },
    );
    assert.equal(guided.deferred, true);

    client.sendText = async () => {
      throw new Error('setup down');
    };
    await client.handlers.ready();
    await new Promise((resolve) => setImmediate(resolve));
    } finally {
      if (previousLog == null) delete process.env.BOT_STATE_DB_PATH;
      else process.env.BOT_STATE_DB_PATH = previousLog;
    }
  });
});

describe('process entry', () => {
  it('logs a fatal error when initialize fails', async () => {
    const dir = tempDir();
    const preload = path.join(dir, 'preload.js');
    fs.writeFileSync(
      preload,
      [
        "const Module = require('module');",
        'const orig = Module.prototype.require;',
        'Module.prototype.require = function (id) {',
        '  const exp = orig.apply(this, arguments);',
        "  if (id === './lib/clients/whatsmeow') {",
        '    return {',
        '      ...exp,',
        '      createWhatsAppTransport: () => ({',
        "        [exp.WA_TRANSPORT]: true, name: 'mock', on() {}, async initialize() { throw new Error('no bridge'); },",
        '      }),',
        '    };',
        '  }',
        "  if (id === './lib/clients/jevlike-client') {",
        '    return {',
        '      ...exp,',
        "      createMaskClient: () => ({",
        "        baseURL: 'http://mask.test',",
        "        async health() { return { ok: true, pii_mask: true }; },",
        "        async maskMessages(messages) { return { messages: messages.map(() => ({ spans: [] })) }; },",
        '      }),',
        '    };',
        '  }',
        '  return exp;',
        '};',
        '',
      ].join('\n'),
    );
    const { spawn } = require('child_process');
    const child = spawn(process.execPath, ['-r', preload, 'whatsapp-bot.js'], {
      cwd: path.join(__dirname, '..'),
      env: {
        ...process.env,
        OPERATOR_MODE: 'auto',
        BOT_STATE_DB_PATH: path.join(dir, 'bot-state.db'),
        LLM_REVIEW_API_URL: 'http://llm.test/v1',
      },
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`bot entry hung: ${stderr}`));
      }, 5000);
      child.on('exit', (status) => {
        clearTimeout(timer);
        resolve(status);
      });
    });
    assert.equal(code, 1);
    assert.match(stderr, /no bridge/);
  });
});

describe('main wires the bot through WaTransport', () => {
  async function withStubbedMain(env, run) {
    const botPath = require.resolve('../whatsapp-bot');
    const waTransport = require('./clients/whatsmeow/index');
    const dir = tempDir();
    const previous = {
      OPERATOR_MODE: process.env.OPERATOR_MODE,
      BOT_STATE_DB_PATH: process.env.BOT_STATE_DB_PATH,
      CONTEXT_TURNS: process.env.CONTEXT_TURNS,
      CONTEXT_LLM_MESSAGES: process.env.CONTEXT_LLM_MESSAGES,
    };
    const origCreate = waTransport.createWhatsAppTransport;
    const origCache = require.cache[botPath];
    waTransport.createWhatsAppTransport = () => fakeClient();
    delete require.cache[botPath];
    process.env.OPERATOR_MODE = 'auto';
    process.env.BOT_STATE_DB_PATH = path.join(dir, 'bot-state.db');
    for (const [key, value] of Object.entries(env || {})) {
      if (value == null) delete process.env[key];
      else process.env[key] = value;
    }
    try {
      const { main: freshMain } = require('../whatsapp-bot');
      await run((options = {}) => freshMain({ preflight: async () => ({}), ...options }));
    } finally {
      waTransport.createWhatsAppTransport = origCreate;
      if (origCache) require.cache[botPath] = origCache;
      else delete require.cache[botPath];
      for (const [key, value] of Object.entries(previous)) {
        if (value == null) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }

  it('returns after a stubbed initialize', async () => {
    await withStubbedMain({}, async (freshMain) => {
      assert.equal(await freshMain(), undefined);
    });
  });

  it('wires an above-default CONTEXT_TURNS receipt limit at startup', async () => {
    const contextLlm = require('./pipeline/context-llm');
    const origCreateRecent = contextLlm.createRecentContext;
    let seenOptions = null;
    let store = null;
    contextLlm.createRecentContext = (options = {}) => {
      seenOptions = { ...options };
      store = origCreateRecent(options);
      return store;
    };
    try {
      await withStubbedMain({ CONTEXT_TURNS: '6', CONTEXT_LLM_MESSAGES: '2' }, async (freshMain) => {
        assert.equal(await freshMain(), undefined);
      });
      assert.equal(seenOptions.receiptLimit, 6);
      assert.equal(store.receiptLimit, 6);
      assert.equal(store.limit, 2);
      assert.ok(seenOptions.stateDb);
      assert.equal(store.path, seenOptions.stateDb.path);
      assert.ok(store.path.endsWith('bot-state.db'));
    } finally {
      contextLlm.createRecentContext = origCreateRecent;
      seenOptions?.stateDb?.close?.();
    }
  });
});

describe('suspicious pitch label through the client handler', () => {
  it('labels an unsaved pitch sender, and the label does not shield a later scam', async () => {
    const calls = [];
    const client = fakeClient();
    client.selfWid = null;
    const digits = '85261113333';
    const jid = `${digits}@c.us`;
    const chat = { id: jid };
    const contact = {
      id: jid,
      isMyContact: false,
      number: digits,
    };
    client.archiveChat = async () => { calls.push('archive'); };
    client.muteChat = async () => { calls.push('mute'); return true; };
    client.blockContact = async () => { calls.push('block'); };
    client.saveContactName = async (phone, name) => {
      calls.push(`label:${phone}:${name}`);
      contact.isMyContact = true;
      contact.name = name;
    };
    const deps = {
      transport: client,
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      botContactNames: createBotContactNames(),
      env: { LLM_REVIEW_COOLDOWN_MS: '0', LLM_REVIEW_MIN_CONFIDENCE: '0.7', PITCH_LABEL_ENABLED: 'true' },
      maskClient: createStubJevlikeClient(),
      llmReview: {
        enabled: true,
        apiUrl: 'http://llm.test/v1',
        fetchImpl: async (url, options) => {
          const user = JSON.parse(options.body).messages.find(({ role }) => role === 'user').content;
          const verdict = user.includes('驗證碼')
            ? { action: 'archive', pitch: true, confidence: 0.9 }
            : { action: 'no_action', pitch: true, confidence: 0.9 };
          return llmChatResponse(verdict)(url, options);
        },
      },
    };
    const send = (body, id) => handleWaMessage({
      type: 'chat', body, from: jid, id,
      async getChat() { return chat; },
      async getContact() { return contact; },
    }, deps);

    const pitch = await send('王老師帶你炒股，每日穩賺5%，免費入群', 'pitch-1');
    assert.equal(pitch.decision.action, 'label');
    assert.equal(pitch.labelled, true);
    assert.equal(pitch.archived, false);
    assert.deepEqual(calls, [`label:${digits}:（可疑推銷）`]);

    const again = await send('今日又賺咗3%，快啲入群', 'pitch-2');
    assert.equal(again.savedContact, false);
    assert.equal(again.labelled, false);
    assert.deepEqual(calls, [`label:${digits}:（可疑推銷）`]);

    const scam = await send('入群前請把驗證碼發給我', 'pitch-3');
    assert.equal(scam.savedContact, false);
    assert.equal(scam.deferred, false);
    assert.equal(scam.archived, true);
    assert.equal(scam.blocked, false);
    assert.deepEqual(calls, [`label:${digits}:（可疑推銷）`, 'archive']);
  });

  it('lifts the label once a later review finds the chat ordinary', async () => {
    const calls = [];
    const client = fakeClient();
    client.selfWid = null;
    const digits = '85261116666';
    const jid = `${digits}@c.us`;
    const chat = { id: jid };
    const contact = { id: jid, isMyContact: false, number: digits };
    client.archiveChat = async () => { calls.push('archive'); };
    client.saveContactName = async (phone, name) => {
      calls.push(`label:${phone}:${name}`);
      Object.assign(contact, { isMyContact: true, name });
    };
    client.deleteContactName = async (phone) => {
      calls.push(`delete:${phone}`);
      Object.assign(contact, { isMyContact: false, name: undefined });
    };
    let verdict = { action: 'no_action', pitch: true, confidence: 0.9 };
    const deps = {
      transport: client,
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      botContactNames: createBotContactNames(),
      env: { LLM_REVIEW_COOLDOWN_MS: '0', LLM_REVIEW_MIN_CONFIDENCE: '0.7', PITCH_LABEL_ENABLED: 'true' },
      maskClient: createStubJevlikeClient(),
      llmReview: { enabled: true, apiUrl: 'http://llm.test/v1', fetchImpl: (...args) => llmChatResponse(verdict)(...args) },
    };
    const send = (body, id) => handleWaMessage({
      type: 'chat', body, from: jid, id,
      async getChat() { return chat; },
      async getContact() { return contact; },
    }, deps);

    assert.equal((await send('你好，我哋診所有保健療程介紹', 'clinic-1')).labelled, true);
    verdict = { action: 'no_action', pitch: false, confidence: 0.9 };
    const ordinary = await send('你上星期喺診所登記嘅洗牙已經約咗星期三', 'clinic-2');
    assert.equal(ordinary.labelCleared, true);
    assert.equal(ordinary.archived, false);
    assert.equal(contact.name, undefined);
    assert.deepEqual(calls, [`label:${digits}:（可疑推銷）`, `delete:${digits}`]);

    assert.equal((await send('星期三見', 'clinic-3')).labelCleared, false);
    assert.deepEqual(calls, [`label:${digits}:（可疑推銷）`, `delete:${digits}`]);
  });

  it('does not queue a label lift for a sender the bot never labelled', async () => {
    const blockNamed = createBotContactNames();
    blockNamed.record(null, '85261117777', '封鎖·惡意域名');
    const client = fakeClient();
    client.selfWid = null;
    client.deleteContactName = async () => assert.fail('must not delete');
    const digits = '85261117777';
    const jid = `${digits}@c.us`;
    const base = createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } });
    const pacer = Object.create(base);
    let queued = 0;
    pacer.exclusive = (fn) => { queued += 1; return base.exclusive(fn); };
    const out = await handleWaMessage({
      type: 'chat', body: '你上星期喺診所登記嘅洗牙已經約咗星期三', from: jid, id: 'fresh-1',
      async getChat() { return { id: jid }; },
      async getContact() { return { id: jid, isMyContact: false, number: digits }; },
    }, {
      transport: client,
      pacer,
      botContactNames: blockNamed,
      env: { LLM_REVIEW_COOLDOWN_MS: '0', LLM_REVIEW_MIN_CONFIDENCE: '0.7', PITCH_LABEL_ENABLED: 'true' },
      maskClient: createStubJevlikeClient(),
      llmReview: {
        enabled: true,
        apiUrl: 'http://llm.test/v1',
        fetchImpl: llmChatResponse({ action: 'no_action', pitch: false, confidence: 0.9 }),
      },
    });
    assert.equal(out.decision.action, 'ignore');
    assert.equal(out.labelCleared, false);
    assert.equal(queued, 0);
  });

  const pitchLlm = () => ({
    enabled: true,
    apiUrl: 'http://llm.test/v1',
    fetchImpl: llmChatResponse({ action: 'no_action', pitch: true, confidence: 0.9 }),
  });
  const directMessage = (body, { chat, contact, id = 'pitch-msg' }) => ({
    type: 'chat', body, from: typeof chat.id === 'string' ? chat.id : chat.id._serialized, id,
    async getChat() { return chat; },
    async getContact() { return contact; },
  });

  it('keeps a contact the user saved under the label name protected from a listed-URL block', async () => {
    const calls = [];
    const client = fakeClient();
    client.selfWid = null;
    client.saveContactName = async () => { calls.push('rename'); };
    client.archiveChat = async () => { calls.push('archive'); };
    client.blockContact = async () => { calls.push('block'); };
    const digits = '85261114444';
    const chat = { id: `${digits}@c.us` };
    const contact = {
      id: `${digits}@c.us`,
      number: digits,
      isMyContact: true,
      name: '（可疑推銷）',
    };
    const out = await handleWaMessage(directMessage('交水費 https://wsd-gov.com', { chat, contact }), {
      transport: client,
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      botContactNames: createBotContactNames(),
      env: { LLM_REVIEW_COOLDOWN_MS: '0', LLM_REVIEW_MIN_CONFIDENCE: '0.7', BOT_STATE_DB_PATH: process.env.BOT_STATE_DB_PATH },
      maskClient: createStubJevlikeClient(),
      llmReview: { ...llmScamReview(), fetchImpl: llmChatResponse({ action: 'block', strong: true, confidence: 0.95, reason: 'listed_host' }) },
    });
    assert.equal(out.heuristic.id, 'malicious_host');
    assert.equal(out.savedContact, true);
    assert.equal(out.deferred, true);
    assert.equal(out.blocked, false);
    assert.equal(out.archived, false);
    assert.deepEqual(calls, []);
  });

  it('does not write the label when the pitch is edited during rename pacing', async () => {
    const calls = [];
    const client = fakeClient();
    client.selfWid = null;
    client.saveContactName = async (phone, name) => { calls.push(`label:${phone}:${name}`); };
    client.archiveChat = async () => { calls.push('archive'); };
    const digits = '85261115555';
    const chat = { id: `${digits}@c.us` };
    const contact = { id: `${digits}@c.us`, number: digits, isMyContact: false };
    let current = true;
    const botContactNames = createBotContactNames();
    const out = await handleWaMessage(directMessage('王老師帶你炒股，每日穩賺5%，免費入群', { chat, contact }), {
      transport: client,
      pacer: { exclusive: (fn) => fn(), pause: async () => { current = false; } },
      botContactNames,
      env: { LLM_REVIEW_COOLDOWN_MS: '0', LLM_REVIEW_MIN_CONFIDENCE: '0.7', PITCH_LABEL_ENABLED: 'true' },
      maskClient: createStubJevlikeClient(),
      llmReview: pitchLlm(),
      isCurrent: () => current,
    });
    assert.equal(out.decision.action, 'label');
    assert.equal(out.labelled, false);
    assert.deepEqual(calls, []);
    assert.equal(botContactNames.wrote({ ...contact, name: '（可疑推銷）' }), false);
  });

  it('renames a bot-labelled sender to the block name on a guided block, so unblock can clean it up', async (t) => {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const calls = [];
    const client = fakeClient();
    const digits = '85261116666';
    const id = `${digits}@c.us`;
    const contact = {
      id,
      number: digits,
      isMyContact: true,
      name: '（可疑推銷）',
    };
    const chat = { id };
    client.getChat = async () => chat;
    client.getContact = async () => contact;
    client.archiveChat = async () => { calls.push('archive'); };
    client.muteChat = async () => true;
    client.blockContact = async () => { calls.push('block'); };
    client.saveContactName = async (_phone, name) => {
      calls.push(`rename:${name}`);
      contact.name = name;
    };
    const botContactNames = createBotContactNames();
    botContactNames.record(contact, digits, '（可疑推銷）');
    const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
    const deps = {
      transport: client,
      reviewQueue: queue,
      botContactNames,
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      operator: createOperatorState({ env: { OPERATOR_MODE: 'guided' }, filePath: path.join(dir, 'mode.json') }),
      env: { LLM_REVIEW_COOLDOWN_MS: '0', LLM_REVIEW_MIN_CONFIDENCE: '0.7', BOT_STATE_DB_PATH: process.env.BOT_STATE_DB_PATH },
      maskClient: createStubJevlikeClient(),
      llmReview: { ...llmScamReview(), fetchImpl: llmChatResponse({ action: 'block', strong: true, confidence: 0.95, reason: 'listed_host' }) },
    };
    attachHandlers(client, deps);
    const out = await handleWaMessage({
      ...directMessage('交水費 https://wsd-gov.com', { chat, contact, id: 'guided-pitch' }),
      forward: async () => {},
    }, deps);
    assert.equal(out.savedContact, false);
    assert.equal(out.deferred, true);
    const pollId = `sent-${client.sent.length}`;
    assert.equal(queue.get(pollId).savedContact, false);
    await client.handlers.vote_update({
      selectedOptions: ['封鎖並封存'],
      parentMessageId: pollId,
    });
    assert.deepEqual(calls.slice(0, 2), ['block', `rename:${contactNameForBlock()}`]);
    const logged = blockRecords(deps.env.BOT_STATE_DB_PATH).at(-1);
    assert.equal(logged.savedContact, false);
    assert.equal(logged.renamed, true);
  });
});

describe('own messages in the context review through the client handlers', () => {
  it('shows the user\'s question, edited in place, before the reply it asked for', async () => {
    const client = fakeClient();
    const chatId = '85261117777@c.us';
    const chat = { isGroup: false, id: chatId };
    client.archiveChat = async () => { throw new Error('must not archive'); };
    const contact = {
      isMyContact: false,
      isMe: false,
      pushname: 'Seller',
      id: chatId,
      number: '85261117777',
    };
    const reviewed = [];
    const recentContext = createRecentContext();
    attachHandlers(client, {
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      env: { CONTEXT_LLM_ENABLED: '1' },
      recentContext,
      maskClient: createStubJevlikeClient(0.05),
      llmReview: {
        enabled: true,
        apiUrl: 'http://llm.test/v1',
        async fetchImpl(url, init) {
          reviewed.push(JSON.parse(init.body).messages.at(-1).content);
          return llmChatResponse({ action: 'no_action', confidence: 0.9 })(url, init);
        },
      },
      llmCooldownStore: createLlmReviewCooldownStore(),
    });
    const own = (body) => ({
      fromMe: true,
      body,
      type: 'chat',
      to: chatId,
      id: 'own-1',
      async getChat() { return chat; },
    });
    await client.handlers.message_create(own('仲有冇貨？'));
    await client.handlers.message_edit(own('仲有冇貨？點俾錢？'), '仲有冇貨？點俾錢？', '仲有冇貨？');
    await client.handlers.message_create({
      ...own('self note'),
      id: 'own-self',
      async getChat() { return { isGroup: false, id: 'me@c.us' }; },
    });
    await client.handlers.message({
      fromMe: false,
      body: '有，$800，轉數快到 91234567',
      type: 'chat',
      from: chatId,
      id: 'in-1',
      async getChat() { return chat; },
      async getContact() { return contact; },
    });

    assert.equal(reviewed.length, 1);
    assert.equal(reviewed[0], '<untrusted_transcript>\n[1] user: 仲有冇貨？點俾錢？\n[2] other: 有，<AMOUNT:港幣數百元級>，轉數快到 <PHONE_1>\n</untrusted_transcript>');
    assert.deepEqual(recentContext.recent('me@c.us'), []);
  });
});

describe('chats the user restored from the archive', () => {
  const chatId = '85261118888@c.us';

  function restoredChatFixture(t, {
    cooldownMs = '600000',
    review = { action: 'archive', label: 'scam', confidence: 0.95, reason: 'test' },
  } = {}) {
    const dir = tempDir();
    const previousLog = process.env.BOT_STATE_DB_PATH;
    process.env.BOT_STATE_DB_PATH = path.join(dir, 'blocks.jsonl');
    t.after(() => {
      if (previousLog === undefined) delete process.env.BOT_STATE_DB_PATH;
      else process.env.BOT_STATE_DB_PATH = previousLog;
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const env = { LLM_REVIEW_COOLDOWN_MS: cooldownMs, BOT_STATE_DB_PATH: process.env.BOT_STATE_DB_PATH };
    const store = createLlmReviewCooldownStore({ filePath: path.join(dir, 'cooldown.json'), env });
    const userRestoredChats = createUserRestoredChats({ filePath: path.join(dir, 'restored.json') });
    const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
    const events = [];
    const client = fakeClient();
    client.saveContactName = async () => { events.push('rename'); };
    client.archiveChat = async () => { events.push('archive'); };
    client.blockContact = async () => { events.push('block'); };
    const chat = {
      isGroup: false,
      id: chatId,
    };
    const contact = {
      isMe: false,
      isMyContact: false,
      id: chatId,
      number: '85261118888',
    };
    client.getChat = async () => chat;
    client.getContact = async () => contact;
    let n = 0;
    const send = (body) => client.handlers.message({
      fromMe: false,
      body,
      type: 'chat',
      from: chatId,
      id: `restored-${++n}`,
      getChat: async () => chat,
      getContact: async () => contact,
      async forward() { events.push('forward'); },
    });
    attachHandlers(client, {
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      env,
      maskClient: createStubJevlikeClient('benign'),
      llmReview: {
        enabled: true,
        apiUrl: 'http://llm.test/v1',
        fetchImpl: llmChatResponse(review),
      },
      llmCooldownStore: store,
      operator: createOperatorState({ env: { OPERATOR_MODE: 'auto' }, filePath: path.join(dir, 'mode.json') }),
      reviewQueue: queue,
      botContactNames: createBotContactNames(),
      userRestoredChats,
    });
    const expireCooldown = () => store.set(chatId, store.get(chatId) - Number(cooldownMs) - 1);
    return { chat, client, events, send, store, userRestoredChats, expireCooldown, queue };
  }

  it('does not archive again after the user un-archives a chat the bot archived', async (t) => {
    const { chat, client, events, send, userRestoredChats, expireCooldown, queue } = restoredChatFixture(t);

    await send('你好，請把驗證碼發給我');
    assert.deepEqual(events, ['archive'], 'the first confident verdict archives automatically');

    client.handlers.chat_archived(chat, false, true);
    assert.equal(userRestoredChats.has(chatId), true, 'the un-archive is recorded');

    expireCooldown();
    await send('快啲回覆，驗證碼呢？');
    assert.deepEqual(events.filter((e) => e === 'archive'), ['archive'], 'the chat stays where the user put it');
    assert.ok(queue.findOpenByMessageId('restored-2'), 'the verdict goes to the operator as a review card');
  });

  it('remembers the un-archive after a restart', (t) => {
    const { chat, client, userRestoredChats } = restoredChatFixture(t);
    client.handlers.chat_archived(chat, false, true);
    const reloaded = createUserRestoredChats({ filePath: userRestoredChats.path });
    reloaded.setAccount(client.getSelfWid());
    assert.equal(reloaded.has(chatId), true);
  });

  it('ignores archiving, groups, and state reloads that are not an un-archive', (t) => {
    const { chat, client, userRestoredChats } = restoredChatFixture(t);
    client.handlers.chat_archived(chat, true, false);
    client.handlers.chat_archived(chat, false, false);
    client.handlers.chat_archived({ ...chat, isGroup: true, id: 'g@g.us' }, false, true);
    assert.equal(userRestoredChats.has(chatId), false);
    assert.equal(userRestoredChats.has('g@g.us'), false);
  });

  /** Makes the restored-chat registry unreadable for the rest of the test. */
  function busyRestoredRegistry(t) {
    const originalExists = fs.existsSync;
    const originalStat = fs.statSync;
    fs.existsSync = function busyExists(target) {
      if (typeof target === 'string' && path.basename(target) === 'restored.json') return true;
      return originalExists.call(this, target);
    };
    fs.statSync = function busyStat(target, ...rest) {
      if (typeof target === 'string' && path.basename(target) === 'restored.json') {
        throw Object.assign(new Error('EBUSY: injected'), { code: 'EBUSY' });
      }
      return originalStat.call(this, target, ...rest);
    };
    t.after(() => {
      fs.existsSync = originalExists;
      fs.statSync = originalStat;
    });
  }

  it('holds a weak first message from an unsaved sender while the registry is unreadable', async (t) => {
    busyRestoredRegistry(t);
    const { events, send, store, userRestoredChats, queue } = restoredChatFixture(t, {
      review: { action: 'archive', label: 'scam', confidence: 0.9, strong: false, reason: 'test' },
    });
    assert.equal(userRestoredChats.isProtected(chatId), true, 'every chat counts as restored');
    await send('你好，請把驗證碼發給我');
    assert.deepEqual(events, [], 'nothing is written');
    assert.equal(queue.findOpenByMessageId('restored-1'), null, 'the weak first message is held, not carded');
    assert.ok(!store.get(chatId), 'no cooldown starts, so the next message is reviewed');
  });

  it('sends a confident verdict to review instead of archiving while the registry is unreadable', async (t) => {
    busyRestoredRegistry(t);
    const { events, send, queue } = restoredChatFixture(t);
    await send('你好，請把驗證碼發給我');
    assert.deepEqual(events.filter((e) => e === 'archive' || e === 'block'), [], 'the chat is not archived');
    assert.ok(queue.findOpenByMessageId('restored-1'), 'the verdict goes to the operator as a review card');
  });

  it('still blocks a curated malicious host in a restored chat', async (t) => {
    const { chat, client, events, send } = restoredChatFixture(t);
    client.handlers.chat_archived(chat, false, true);
    await send('登入 https://malicious-block-test.invalid/login');
    assert.ok(events.includes('block'), 'the maintained malicious-host list still blocks');
    assert.ok(events.includes('archive'));
  });
});

describe('saved status from the phone-number identity through the client handler', () => {
  const lid = '201234567890123@lid';
  const phone = '85291234567@c.us';

  async function listedUrlFromLid({
    lidContact = {}, mappings = [{ lid, pn: phone }], phoneContact, lookupError, contactError, reviewQueue = null, editOnRefresh = false,
  } = {}) {
    const events = [];
    let lookups = 0;
    const client = fakeClient();
    client.saveContactName = async () => {};
    client.archiveChat = async () => { events.push('archive'); };
    client.muteChat = async () => { events.push('mute'); return true; };
    client.blockContact = async () => { events.push('block'); };
    client.resolveLidMappings = async (ids) => {
      assert.deepEqual(ids, [lid]);
      return mappings;
    };
    client.getContact = async (id) => {
      assert.equal(id, phone);
      if (lookupError) throw new Error('lookup down');
      lookups += 1;
      return {
        isMe: false,
        name: '',
        id: phone,
        ...phoneContact,
      };
    };
    const chat = {
      isGroup: false,
      id: lid,
    };
    const msg = {
      fromMe: false,
      body: '登入 https://malicious-block-test.invalid/login',
      type: 'chat',
      from: lid,
      id: `msg-${events.length}-${Math.random()}`,
      async getChat() { return chat; },
      async forward() { events.push('forward'); },
      async getContact() {
        if (contactError) throw new Error('contact read failed');
        return {
          isMe: false,
          isMyContact: false,
          pushname: 'Ada',
          id: phone,
          ...lidContact,
        };
      },
    };
    const out = await handleWaMessage(msg, {
      transport: client,
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      recentContext: null,
      maskClient: createStubJevlikeClient(0.05),
      env: { LLM_REVIEW_COOLDOWN_MS: '0', LLM_REVIEW_MIN_CONFIDENCE: '0.7', BOT_STATE_DB_PATH: process.env.BOT_STATE_DB_PATH },
      llmReview: { ...llmScamReview(), fetchImpl: llmChatResponse({ action: 'block', strong: true, confidence: 0.95, reason: 'listed_host' }) },
      operator: createOperatorState({
        env: { OPERATOR_MODE: 'auto' },
        filePath: path.join(tempDir(), 'mode.json'),
      }),
      reviewQueue,
      isCurrent: () => !(editOnRefresh && lookups > 1),
    });
    return { out, events };
  }

  it('does not block a contact saved by phone number whose LID record says unsaved', async () => {
    const { out, events } = await listedUrlFromLid({ phoneContact: { isMyContact: true, name: 'Ada Chan' } });
    assert.equal(out.savedContact, true);
    assert.equal(out.deferred, true);
    assert.deepEqual(events, []);
  });

  it('resolves an unread LID sender to its phone-number contact for explicit actions', async () => {
    const { loadSenderContact } = require('./operator/sender-contact');
    const client = fakeClient();
    client.resolveLidMappings = async () => [{ lid, pn: phone }];
    client.getContact = async (id) => ({ isMyContact: false, id });
    const loaded = await loadSenderContact(client, { senderId: lid, contact: null });
    assert.equal(loaded && loaded.id, phone);
  });

  it('keeps a contact saved on its LID record protected', async () => {
    const { out, events } = await listedUrlFromLid({
      lidContact: { isMyContact: true, name: 'Ada Chan' },
      phoneContact: { isMyContact: false },
    });
    assert.equal(out.savedContact, true);
    assert.deepEqual(events, []);
  });

  for (const scenario of [
    { name: 'no phone number for the LID', mappings: [] },
    { name: 'the phone-number contact lookup fails', lookupError: true },
    { name: 'WhatsApp gives no saved flag', phoneContact: { isMyContact: undefined } },
    { name: 'the sender contact cannot be read', contactError: true, phoneContact: { isMyContact: false } },
  ]) {
    it(`only alerts when saved status is unknown: ${scenario.name}`, async () => {
      const { out, events } = await listedUrlFromLid(scenario);
      assert.equal(out.savedContact, null);
      assert.equal(out.decision.action, 'archive');
      assert.equal(out.deferred, true);
      assert.deepEqual(events, []);
    });
  }

  it('still blocks and archives a LID sender unsaved by phone number', async () => {
    const { out, events } = await listedUrlFromLid({ phoneContact: { isMyContact: false } });
    assert.equal(out.savedContact, false);
    assert.equal(out.decision.action, 'block');
    assert.deepEqual(events, ['block', 'mute', 'archive']);
  });

  it('does not block or archive when the message is edited while the phone contact is reread', async () => {
    const { out, events } = await listedUrlFromLid({ phoneContact: { isMyContact: false }, editOnRefresh: true });
    assert.equal(out.decision.action, 'block');
    assert.deepEqual(events, []);
  });

  it('queues an unknown-status review without a block name', async () => {
    const queue = createReviewQueue({ filePath: path.join(tempDir(), 'q.json') });
    const { out, events } = await listedUrlFromLid({ mappings: [], reviewQueue: queue });
    assert.equal(out.deferred, true);
    assert.deepEqual(events, []);
    const [item] = Object.values(queueItems(queue.path));
    assert.equal(item.savedContact, null);
    assert.equal(item.contactName, null);
  });

  it('does not rename a contact saved by phone number on a block vote from its LID chat', async () => {
    const dir = tempDir();
    const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
    queue.add({
      pollId: 'review', chatId: lid, digits: '85291234567',
      contactName: '封鎖·惡意域名', savedContact: false,
    });
    const events = [];
    const client = fakeClient();
    client.saveContactName = async () => { events.push('rename'); };
    client.resolveLidMappings = async () => [{ lid, pn: phone }];
    client.blockContact = async () => { events.push('block'); };
    client.archiveChat = async () => { events.push('archive'); };
    client.muteChat = async () => { events.push('mute'); return true; };
    client.getContact = async (id) => (
      id === phone
        ? { isMyContact: true, name: 'Ada Chan', id: phone }
        : { isMyContact: false, name: '', id: lid }
    );
    client.getChat = async (id) => ({ id });
    const previousLog = process.env.BOT_STATE_DB_PATH;
    process.env.BOT_STATE_DB_PATH = path.join(dir, 'blocks.jsonl');
    try {
      attachHandlers(client, {
        operator: createOperatorState({ env: {}, filePath: path.join(dir, 'mode.json') }),
        reviewQueue: queue,
        pacer: { exclusive: (fn) => fn(), async pause() {} },
      });
      await client.handlers.vote_update({
        selectedOptions: ['封鎖並封存'],
        parentMessageId: 'review',
      });
    } finally {
      if (previousLog === undefined) delete process.env.BOT_STATE_DB_PATH;
      else process.env.BOT_STATE_DB_PATH = previousLog;
    }
    assert.equal(events.includes('rename'), false);
    assert.equal(events.includes('block'), true);
    const [poll] = queue.findOpenUnblock();
    assert.equal(poll.savedContact, true);
  });

  it('prefers validated phone JID over leaked LID digits in contact.number', async () => {
    const { resolveRealNumber } = require('./core/lid');
    const out = await resolveRealNumber(null, '85291234567@c.us', {
      id: { _serialized: '85291234567@c.us' },
      number: '999999999999999',
    });
    assert.equal(out.digits, '85291234567');
    assert.equal(out.unresolvedLid, false);
  });

  it('recognizes bot-written pitch labels on @lid senders and clears them on later benign review', async (t) => {
    const nodeOs = require('node:os');
    const { loadSenderContact } = require('./operator/sender-contact');
    const { clearsPitchLabel } = require('./pipeline/context-llm');

    const dir = fs.mkdtempSync(path.join(nodeOs.tmpdir(), 'lid-pitch-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const lidId = '555444333@lid';
    const pnId = '85261239999@c.us';
    const botNames = createBotContactNames({ filePath: path.join(dir, 'bot-names.json') });
    const phoneContact = { isMyContact: true, name: '（可疑推銷）', id: pnId, number: '85261239999' };
    botNames.record(phoneContact, '85261239999', '（可疑推銷）', { extraIds: [lidId] });

    const client = fakeClient();
    const deleted = [];
    client.resolveLidMappings = async () => [{ lid: lidId, pn: pnId }];
    client.getContact = async (id) => (id === pnId ? phoneContact : null);
    client.deleteContactName = async (digits) => deleted.push(digits);

    const lidContact = { isMyContact: true, name: '（可疑推銷）', id: lidId };
    const loaded = await loadSenderContact(client, {
      senderId: lidId,
      contact: lidContact,
      botContactNames: botNames,
    });
    assert.equal(loaded.id, pnId);
    assert.equal(clearsPitchLabel({ ok: true, action: 'no_action', pitch: false, confidence: 0.9 }, { savedContact: false, env: { PITCH_LABEL_ENABLED: 'true' } }), true);

    const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
    await handleWaMessage(
      {
        fromMe: false,
        type: 'chat',
        body: '原來係你呀，唔好意思認錯人',
        from: lidId,
        id: 'm-pitch-clear',
        async getChat() { return { id: lidId, isGroup: false }; },
        async getContact() { return lidContact; },
      },
      {
        transport: client,
        env: { CONTEXT_LLM_ENABLED: 'true', LLM_REVIEW_ENABLED: 'true', LLM_REVIEW_COOLDOWN_MS: '0', PITCH_LABEL_ENABLED: 'true' },
        operator: createOperatorState({ env: { OPERATOR_MODE: 'auto' }, filePath: path.join(dir, 'mode.json') }),
        reviewQueue: queue,
        botContactNames: botNames,
        pacer: { exclusive: (fn) => fn(), async pause() {} },
        recentContext: createRecentContext(),
        maskClient: createStubJevlikeClient('benign'),
        llmReview: {
          enabled: true,
          apiUrl: 'http://llm.test/v1',
          fetchImpl: llmChatResponse({ action: 'no_action', pitch: false, confidence: 0.92, reason: 'mistake' }),
        },
        llmCooldownStore: createLlmReviewCooldownStore(),
      },
    );
    assert.deepEqual(deleted, ['85261239999']);
    assert.equal(botNames.wrote({ id: lidId, name: '（可疑推銷）' }), false);
  });

  it('retires an unidentified legacy poll before an old vote can hide a chat', async (t) => {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
    queue.add({ pollId: 'no-name', chatId: '999888777@lid', digits: null });
    const client = fakeClient();
    let accesses = 0;
    client.getChat = async () => { accesses++; };
    attachHandlers(client, {
      operator: createOperatorState({ env: {}, filePath: path.join(dir, 'mode.json') }),
      reviewQueue: queue,
      pacer: { exclusive: (fn) => fn(), async pause() {} },
    });
    await client.handlers.vote_update({ selectedOptions: ['只封存'], parentMessageId: 'no-name' });
    assert.equal(accesses, 0);
    assert.equal(queue.get('no-name').voidReason, 'unidentified');
    assert.match(client.sent[0], /認唔到.*冇改/);
  });

  it('allows explicit guided block without renaming when @lid contact refresh returns null', async (t) => {
    const nodeOs = require('node:os');
    const dir = fs.mkdtempSync(path.join(nodeOs.tmpdir(), 'null-refresh-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
    const lidChat = '999888777@lid';
    queue.add({
      kind: 'review',
      pollId: 'review-null',
      chatId: lidChat,
      listName: '旅遊代理',
      digits: null,
      savedContact: false,
      senderName: 'Unknown',
      reason: 'model',
    });
    const events = [];
    const client = fakeClient();
    client.saveContactName = async () => { events.push('rename'); };
    client.resolveLidMappings = async () => [{ lid: lidChat, pn: null }];
    client.blockContact = async () => { events.push('block'); };
    client.archiveChat = async () => { events.push('archive'); };
    client.muteChat = async () => { events.push('mute'); return true; };
    client.getChat = async (id) => ({ id });
    client.getContact = async () => ({ isMyContact: false, name: '', id: lidChat });
    attachHandlers(client, {
      operator: createOperatorState({ env: {}, filePath: path.join(dir, 'mode.json') }),
      reviewQueue: queue,
      pacer: { exclusive: (fn) => fn(), async pause() {} },
    });
    await client.handlers.vote_update({
      selectedOptions: ['封鎖並封存'],
      parentMessageId: 'review-null',
    });
    assert.equal(events.includes('rename'), false);
    assert.equal(events.includes('block'), true);
    assert.equal(events.includes('archive'), true);
  });

  it('allows explicit guided block without renaming when contact saved status is unknown', async (t) => {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const chatId = '85291234567@c.us';
    const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
    queue.add({
      pollId: 'review-unknown',
      chatId,
      digits: '85291234567',
      contactName: contactNameForBlock(),
      savedContact: false,
      senderName: 'Unknown',
      reason: 'model',
    });
    const events = [];
    const client = fakeClient();
    client.saveContactName = async () => { events.push('rename'); };
    client.blockContact = async () => { events.push('block'); };
    client.archiveChat = async () => { events.push('archive'); };
    client.muteChat = async () => { events.push('mute'); return true; };
    client.getChat = async (id) => ({ id });
    client.getContact = async (id) => ({ id, isMyContact: undefined, name: '', isMe: false });
    attachHandlers(client, {
      operator: createOperatorState({ env: {}, filePath: path.join(dir, 'mode.json') }),
      reviewQueue: queue,
      pacer: { exclusive: (fn) => fn(), async pause() {} },
    });
    await client.handlers.vote_update({
      selectedOptions: ['封鎖並封存'],
      parentMessageId: 'review-unknown',
    });
    assert.deepEqual(events, ['block', 'mute', 'archive']);
  });

  it('skips recording @lid self-chat messages in recentContext', async (t) => {
    const nodeOs = require('node:os');
    const dir = fs.mkdtempSync(path.join(nodeOs.tmpdir(), 'self-lid-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const client = fakeClient();
    client.resolveLidMappings = async () => [{ lid: 'my@lid', pn: 'me@c.us' }];
    const recentContext = createRecentContext();
    attachHandlers(client, {
      operator: createOperatorState({ env: { OPERATOR_MODE: 'guided' }, filePath: path.join(dir, 'mode.json') }),
      reviewQueue: createReviewQueue({ filePath: path.join(dir, 'q.json') }),
      recentContext,
    });
    await client.handlers.message_create({
      fromMe: true,
      type: 'chat',
      body: 'self note on @lid',
      id: 'self-lid-1',
      async getChat() { return { id: 'my@lid', isGroup: false }; },
      async getContact() { return { isMe: true }; },
    });
    assert.deepEqual(recentContext.recent('my@lid'), []);

    await client.handlers.message_create({
      fromMe: true,
      type: 'chat',
      body: 'hi friend',
      id: 'peer-1',
      async getChat() { return { id: '85261112222@c.us', isGroup: false }; },
      async getContact() { return { isMe: false }; },
    });
    assert.equal(recentContext.recent('85261112222@c.us').length, 1);
  });

  it('suppresses action receipt notice when an edit makes blockAndRename stale during pacing', async (t) => {
    const nodeOs = require('node:os');
    const dir = fs.mkdtempSync(path.join(nodeOs.tmpdir(), 'stale-notice-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
    const client = fakeClient();
    const chatId = '85265554444@c.us';
    const messageId = 'msg-stale-block';
    const contact = {
      isMyContact: false,
      id: chatId,
      number: '85265554444',
    };
    const msg = {
      type: 'chat',
      body: '登入 https://malicious-block-test.invalid/login',
      from: chatId,
      id: messageId,
      async getChat() { return { id: chatId }; },
      async getContact() { return contact; },
    };
    client.getContact = async () => contact;

    let editPromise = null;
    attachHandlers(client, {
      env: { OPERATOR_MODE: 'auto', CONTEXT_LLM_ENABLED: 'true', LLM_REVIEW_ENABLED: 'true', LLM_REVIEW_COOLDOWN_MS: '0', BOT_STATE_DB_PATH: process.env.BOT_STATE_DB_PATH },
      maskClient: createStubJevlikeClient(),
      llmReview: { ...llmScamReview(), fetchImpl: llmChatResponse({ action: 'block', strong: true, confidence: 0.95, reason: 'listed_host' }) },
      operator: createOperatorState({ env: { OPERATOR_MODE: 'auto' }, filePath: path.join(dir, 'mode.json') }),
      reviewQueue: queue,
      pacer: {
        exclusive: (fn) => fn(),
        async pause() {
          if (!editPromise) {
            editPromise = client.handlers.message_edit(
              { ...msg, body: '睇錯咗，無事' },
              '睇錯咗，無事',
              msg.body,
            );
          }
        },
      },
      recentContext: null,
    });

    await client.handlers.message(msg);
    if (editPromise) await editPromise;
    const receipts = client.sent.filter((item) => typeof item === 'string' && /已自動/.test(item));
    assert.deepEqual(receipts, []);
  });

  it('starts cooldown only after successful safety-only delivery to an unidentified sender’s owner', async (t) => {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const transport = fakeClient();
    transport.resolveLidMappings = async () => [];
    const chatId = '999888777@lid';
    const env = { OPERATOR_MODE: 'guided', LLM_REVIEW_COOLDOWN_MS: '60000' };
    const store = createLlmReviewCooldownStore({ env });
    const deps = {
      transport, env, llmCooldownStore: store,
      operator: createOperatorState({ env, filePath: path.join(dir, 'mode.json') }),
      reviewQueue: createReviewQueue({ filePath: path.join(dir, 'q.json') }),
      pacer: { exclusive: (fn) => fn(), async pause() {} },
      recentContext: createRecentContext(),
      maskClient: createStubJevlikeClient('benign'),
      llmReview: {
        enabled: true, apiUrl: 'http://llm.test/v1',
        fetchImpl: llmChatResponse({ action: 'archive', strong: true, confidence: 0.95 }),
      },
    };
    const msg = {
      type: 'chat', body: '請提供驗證碼', from: chatId,
      getChat: async () => ({ id: chatId }), getContact: async () => ({ id: chatId }),
    };
    const attempts = [];
    transport.sendText = async (_wid, text) => {
      attempts.push(text);
      if (attempts.length === 1) throw new Error('delivery failed');
      return 'delivered';
    };
    for (const id of ['failed', 'delivered']) {
      const result = await handleWaMessage({ ...msg, id }, deps);
      assert.equal(result.deferred && result.cooldownEligible, true);
      assert.match(attempts.at(-1), /認唔到/);
      assert.equal(isChatLlmCooldownActive(chatId, env, { store }), id === 'delivered');
    }
    await handleWaMessage({ ...msg, id: 'ordinary' }, deps);
    assert.equal(attempts.length, 2);
    assert.deepEqual(transport.sent, []);
  });

  it('does not record LLM cooldown when guided delivery fails without a pollId', async (t) => {
    const nodeOs = require('node:os');
    const dir = fs.mkdtempSync(path.join(nodeOs.tmpdir(), 'no-wid-cd-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const client = fakeClient();
    client.selfWid = null;
    const store = createLlmReviewCooldownStore({ filePath: path.join(dir, 'cd.json') });
    const chatId = '85267778888@c.us';
    await handleWaMessage(
      {
        type: 'chat',
        body: '高回報投資保證賺錢，請提供驗證碼',
        from: chatId,
        id: 'msg-no-wid',
        async getChat() { return { id: chatId }; },
        async getContact() { return { isMyContact: false, id: chatId, number: '85267778888' }; },
      },
      {
        transport: client,
        env: { CONTEXT_LLM_ENABLED: 'true', LLM_REVIEW_ENABLED: 'true', LLM_REVIEW_COOLDOWN_MS: '60000' },
        operator: createOperatorState({ env: { OPERATOR_MODE: 'guided' }, filePath: path.join(dir, 'mode.json') }),
        reviewQueue: createReviewQueue({ filePath: path.join(dir, 'q.json') }),
        pacer: { exclusive: (fn) => fn(), async pause() {} },
        recentContext: createRecentContext(),
        maskClient: createStubJevlikeClient('benign'),
        llmReview: {
          enabled: true,
          apiUrl: 'http://llm.test/v1',
          fetchImpl: llmChatResponse({ action: 'archive', strong: true, confidence: 0.95, reason: 'scam' }),
        },
        llmCooldownStore: store,
      },
    );
    assert.equal(isChatLlmCooldownActive(chatId, { LLM_REVIEW_COOLDOWN_MS: '60000' }, { store }), false);
  });

  it('replies with ambiguous keep-blocked list instead of guessing between multiple open polls', async (t) => {
    const nodeOs = require('node:os');
    const dir = fs.mkdtempSync(path.join(nodeOs.tmpdir(), 'ambig-keep-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
    queue.add({ kind: 'unblock', pollId: 'ub-1', chatId: '85291111111@c.us', digits: '85291111111', contactName: '封鎖·A' });
    queue.add({ kind: 'unblock', pollId: 'ub-2', chatId: '85292222222@c.us', digits: '85292222222', contactName: '封鎖·B' });
    const client = fakeClient();
    attachHandlers(client, {
      operator: createOperatorState({ env: { OPERATOR_MODE: 'guided' }, filePath: path.join(dir, 'mode.json') }),
      reviewQueue: queue,
      pacer: { exclusive: (fn) => fn(), async pause() {} },
    });
    await client.handlers.message_create({
      fromMe: true,
      type: 'chat',
      body: '保持',
      hasQuotedMsg: false,
      async getChat() { return { id: 'me@c.us' }; },
      async getContact() { return { isMe: true }; },
    });
    assert.equal(queue.findOpenUnblock().length, 2);
    assert.match(String(client.sent.at(-1)), /有多個待決定/);
  });

  it('notifies operator even if queue.release throws while recovering from failed unblock', async (t) => {
    const nodeOs = require('node:os');
    const dir = fs.mkdtempSync(path.join(nodeOs.tmpdir(), 'release-err-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
    queue.add({
      kind: 'unblock',
      pollId: 'ub-release-err',
      chatId: '85294445555@c.us',
      digits: '85294445555',
      contactName: '封鎖·Err',
      blockContactName: '封鎖·Err',
    });
    queue.release = () => {
      throw new Error('release disk error');
    };
    const client = fakeClient();
    client.getChat = async () => {
      throw new Error('wa lookup down');
    };
    attachHandlers(client, {
      operator: createOperatorState({ env: { OPERATOR_MODE: 'guided' }, filePath: path.join(dir, 'mode.json') }),
      reviewQueue: queue,
      pacer: { exclusive: (fn) => fn(), async pause() {} },
    });
    await client.handlers.vote_update({
      selectedOptions: ['解除封鎖'],
      parentMessageId: 'ub-release-err',
    });
    assert.ok(client.sent.some((m) => typeof m === 'string' && /做唔到，冇改動。請遲啲再撳一次。/.test(m)));
    assert.ok(client.sent.every((m) => typeof m !== 'string' || !m.includes('wa lookup down')));
  });

  it('keeps a user-saved LID contact protected when phone contact still holds a bot label under another name', async (t) => {
    const nodeOs = require('node:os');
    const { loadSenderContact } = require('./operator/sender-contact');

    const dir = fs.mkdtempSync(path.join(nodeOs.tmpdir(), 'lid-saved-diff-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const lidId = '11223344@lid';
    const pnId = '85269990000@c.us';
    const botNames = createBotContactNames({ filePath: path.join(dir, 'bot-names.json') });
    const phoneContact = { isMyContact: true, name: '（可疑推銷）', id: pnId, number: '85269990000' };
    botNames.record(phoneContact, '85269990000', '（可疑推銷）');

    const lidContact = { isMyContact: true, name: 'Ada Chan', id: lidId };
    const client = fakeClient();
    client.resolveLidMappings = async () => [{ lid: lidId, pn: pnId }];
    client.getContact = async (id) => (id === pnId ? phoneContact : null);

    const loaded = await loadSenderContact(client, {
      senderId: lidId,
      contact: lidContact,
      botContactNames: botNames,
    });
    assert.equal(loaded, lidContact);

    let blocked = false;
    client.blockContact = async () => { blocked = true; };
    const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
    const out = await handleWaMessage(
      {
        fromMe: false,
        type: 'chat',
        body: '登入 https://malicious-block-test.invalid/login',
        from: lidId,
        id: 'm-ada-malicious',
        async getChat() { return { id: lidId, isGroup: false }; },
        async getContact() { return lidContact; },
        async forward() {},
      },
      {
        transport: client,
        env: { CONTEXT_LLM_ENABLED: 'true', LLM_REVIEW_ENABLED: 'true', LLM_REVIEW_COOLDOWN_MS: '0', PITCH_LABEL_ENABLED: 'true' },
        maskClient: createStubJevlikeClient(),
        llmReview: { ...llmScamReview(), fetchImpl: llmChatResponse({ action: 'block', strong: true, confidence: 0.95, reason: 'listed_host' }) },
        operator: createOperatorState({ env: { OPERATOR_MODE: 'auto' }, filePath: path.join(dir, 'mode.json') }),
        reviewQueue: queue,
        botContactNames: botNames,
        pacer: { exclusive: (fn) => fn(), async pause() {} },
        recentContext: null,
      },
    );
    assert.equal(blocked, false);
    assert.equal(out.deferred, true);
  });
});

describe('reviews across a re-link', () => {
  it('drops a review started before logout instead of sending it to the next account', async (t) => {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const client = fakeClient();
    const id = '85261115555@c.us';
    const contact = { id, isMyContact: true, name: 'pitch' };
    const calls = [];
    attachHandlers(client, {
      operator: createOperatorState({ env: { OPERATOR_MODE: 'guided' }, filePath: path.join(dir, 'mode') }),
      reviewQueue: createReviewQueue({ filePath: path.join(dir, 'queue.json') }),
      recentContext: createRecentContext(),
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      maskClient: createStubJevlikeClient(),
      llmReview: { ...llmScamReview(), fetchImpl: async () => {
        calls.push('review');
        await client.handlers.disconnected('logout');
        client.selfWid = 'second@c.us';
        await client.handlers.ready();
        return llmChatResponse({ action: 'archive', strong: true, confidence: 1 })();
      } },
    });
    await client.handlers.ready();
    await client.handlers.message({
      type: 'chat', id: 'm', from: id, body: 'test',
      getChat: async () => ({ id }), getContact: async () => contact,
      forward: async () => calls.push('forward'),
    });
    assert.deepEqual(calls, ['review']);
    assert.deepEqual(client.sent, []);
  });

  /** @param {any} client @param {string[]} calls @param {string} dir */
  function relinkDeps(client, calls, dir) {
    return {
      operator: createOperatorState({ env: { OPERATOR_MODE: 'guided' }, filePath: path.join(dir, 'mode') }),
      reviewQueue: createReviewQueue({ filePath: path.join(dir, 'queue.json') }),
      recentContext: createRecentContext(),
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      maskClient: createStubJevlikeClient(),
      llmReview: { ...llmScamReview(), fetchImpl: async () => {
        calls.push('review');
        return llmChatResponse({ action: 'archive', strong: true, confidence: 1 })();
      } },
    };
  }

  /** @param {string} id */
  function savedSenderMessage(id) {
    const contact = { id, isMyContact: true, name: 'pitch' };
    return {
      type: 'chat', id: 'm', from: id, body: 'test',
      getChat: async () => ({ id }), getContact: async () => contact,
      forward: async () => {},
    };
  }

  const settleAll = async () => {
    for (let i = 0; i < 50; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const reviewPolls = (client) => client.sent.filter((body) => body && body.pollName && body.pollOptions.length === 3);

  it('holds a message that arrives before ready and reviews it for the account ready names', async (t) => {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const client = fakeClient();
    const calls = [];
    const deps = relinkDeps(client, calls, dir);
    attachHandlers(client, deps);
    await client.handlers.ready();
    client.handlers.disconnected('logout');
    client.selfWid = 'second@c.us';
    let finished = false;
    const handled = client.handlers.message(savedSenderMessage('85261115556@c.us')).then(() => { finished = true; });
    await settleAll();
    assert.deepEqual(calls, []);
    // Unsettled until reviewed, so the bridge cursor stays on it across a restart.
    assert.equal(finished, false);
    await client.handlers.ready();
    await handled;
    assert.ok(calls.length > 0);
    const cards = deps.reviewQueue.findOpenReview();
    assert.equal(cards.length, 1);
    assert.equal(cards[0].accountId, 'second@c.us');
  });

  it('keeps the first suspicious DM when direct callbacks exceed the pre-ready limit', async (t) => {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const client = fakeClient();
    const deps = relinkDeps(client, [], dir);
    attachHandlers(client, deps);
    await client.handlers.ready();
    client.handlers.disconnected('logout');
    client.selfWid = 'second@c.us';
    let finished = false;
    const first = client.handlers.message(savedSenderMessage('85261115556@c.us')).then(() => { finished = true; });
    const rest = Array.from({ length: 200 }, (_, i) =>
      client.handlers.message({ id: 'self-' + i, type: 'chat', fromMe: true, from: client.selfWid }));
    await settleAll();
    assert.equal(finished, false);
    client.selfWid = null;
    await client.handlers.ready();
    await settleAll();
    assert.equal(finished, false);
    client.selfWid = 'second@c.us';
    await client.handlers.ready();
    await Promise.all([first, ...rest]);
    const cards = deps.reviewQueue.findOpenReview();
    assert.equal(cards.length, 1);
    assert.equal(cards[0].accountId, 'second@c.us');
    assert.equal(cards[0].chatId, '85261115556@c.us');
    assert.equal(client.sent.filter((text) => typeof text === 'string' && text.includes('可能漏咗檢查')).length, 1);
  });

  it('keeps an unassigned callback pending through empty ready and reports a gap without forwarding it', async (t) => {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const client = fakeClient();
    const calls = [];
    attachHandlers(client, relinkDeps(client, calls, dir));
    await client.handlers.ready();
    client.handlers.disconnected('logout');
    client.selfWid = null;
    let finished = false;
    const handled = client.handlers.message(savedSenderMessage('85261115557@c.us')).then(() => { finished = true; });
    await client.handlers.ready();
    await settleAll();
    assert.equal(finished, false);
    assert.deepEqual(calls, []);
    client.selfWid = 'second@c.us';
    await client.handlers.ready();
    await handled;
    await settleAll();
    assert.deepEqual(calls, []);
    const notices = client.sent.filter((text) => typeof text === 'string' && text.includes('可能漏咗檢查'));
    assert.equal(notices.length, 1);
    assert.doesNotMatch(notices[0], /85261115557/);
  });

  it('voids a card whose message is edited while its poll is being sent', async (t) => {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const client = fakeClient();
    const calls = [];
    const deps = relinkDeps(client, calls, dir);
    const msg = savedSenderMessage('85261115559@c.us');
    const sendPoll = client.sendPoll.bind(client);
    let firstPollId = null;
    client.sendPoll = async (wid, poll) => {
      const sent = await sendPoll(wid, poll);
      if (!firstPollId) {
        firstPollId = sent.id;
        void client.handlers.message_edit(msg, 'hello', 'test');
      }
      return sent;
    };
    attachHandlers(client, deps);
    await client.handlers.ready();
    await client.handlers.message(msg);
    await settleAll();
    assert.equal(deps.reviewQueue.get(firstPollId).resolved, true);
    assert.equal(deps.reviewQueue.get(firstPollId).voidReason, 'edited');
  });

  for (const relinked of ['me@c.us', 'second@c.us']) {
    it(`${relinked === 'me@c.us' ? 're-asks' : 'closes'} a review poll sent as the session logged out when ${relinked} relinks`, async (t) => {
      const dir = tempDir();
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const client = fakeClient();
      const calls = [];
      const deps = relinkDeps(client, calls, dir);
      const sendPoll = client.sendPoll.bind(client);
      let first = true;
      client.sendPoll = async (wid, poll) => {
        const sent = await sendPoll(wid, poll);
        if (first) {
          first = false;
          client.handlers.disconnected('logout');
        }
        return sent;
      };
      attachHandlers(client, deps);
      await client.handlers.ready();
      await client.handlers.message(savedSenderMessage('85261115558@c.us'));
      const pollId = `sent-${client.sent.length}`;
      assert.equal(deps.reviewQueue.get(pollId).heldFor, 'me@c.us');
      assert.ok(!deps.reviewQueue.get(pollId).resolved);
      assert.equal(reviewPolls(client).length, 1);
      client.selfWid = relinked;
      await client.handlers.ready();
      await settleAll();
      const card = deps.reviewQueue.get(pollId);
      if (relinked === 'me@c.us') {
        assert.ok(!card.resolved);
        assert.equal(card.heldFor, undefined);
        assert.equal(reviewPolls(client).length, 2);
      } else {
        assert.equal(card.resolved, true);
        assert.equal(card.voidReason, 'account_changed');
        assert.equal(reviewPolls(client).length, 1);
      }
    });
  }
});

describe('inbound order', () => {
  it('reviews a sender\'s messages in arrival order even when the first contact lookup is slow', async (t) => {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const client = fakeClient();
    const seen = [];
    const chat = { isGroup: false, id: '85261117777@c.us' };
    const contact = { isMyContact: false, isMe: false, pushname: 'S', name: 'S', id: chat.id, number: '85261117777' };
    const message = (id, body, delayMs) => ({
      fromMe: false, body, type: 'chat', from: chat.id, id,
      async getChat() { return chat; },
      async getContact() {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        return contact;
      },
      async forward() {},
    });
    attachHandlers(client, {
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      recentContext: null,
      env: { CONTEXT_LLM_ENABLED: '0', LLM_REVIEW_COOLDOWN_MS: '0' },
      maskClient: createStubJevlikeClient(0.05),
      cache: null,
      llmReview: {
        enabled: true,
        apiUrl: 'http://llm.test/v1',
        fetchImpl: async (_url, init) => {
          seen.push(JSON.parse(init.body).messages.at(-1).content);
          return llmChatResponse({ label: 'not_scam', confidence: 0.9, should_archive: false, reason: 'ok' })();
        },
      },
      operator: createOperatorState({ env: { OPERATOR_MODE: 'auto' }, filePath: path.join(dir, 'mode.json') }),
      reviewQueue: createReviewQueue({ filePath: path.join(dir, 'q.json') }),
    });
    await Promise.all([
      client.handlers.message(message('order-1', '第一句 FIRST', 60)),
      client.handlers.message(message('order-2', '第二句 SECOND', 0)),
    ]);
    assert.equal(seen.length, 2);
    assert.match(seen[0], /FIRST/);
    assert.match(seen[1], /SECOND/);
  });
});

describe('an edit of a message whose review card is already closed', () => {
  const chatId = '85261117777@c.us';

  function closedCardFixture(t, cardAccount) {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const env = { LLM_REVIEW_COOLDOWN_MS: '600000' };
    const store = createLlmReviewCooldownStore({ filePath: path.join(dir, 'cooldown.json'), env });
    const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
    queue.setAccount('me@c.us');
    queue.add({
      pollId: 'closed', messageId: 'edited-msg', chatId, accountId: cardAccount,
      resolved: true, resolvedAt: new Date().toISOString(), voidReason: 'edited',
    });
    store.set(chatId, Date.now());
    let llmCalls = 0;
    const llm = llmChatResponse({ action: 'no_action', label: 'benign', confidence: 0.9, reason: 'test' });
    const client = fakeClient();
    const chat = { isGroup: false, id: chatId };
    const contact = { isMe: false, isMyContact: false, id: chatId, number: '85261117777' };
    client.getChat = async () => chat;
    client.getContact = async () => contact;
    attachHandlers(client, {
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      env,
      maskClient: createStubJevlikeClient('benign'),
      llmReview: {
        enabled: true,
        apiUrl: 'http://llm.test/v1',
        fetchImpl: async (...args) => {
          llmCalls += 1;
          return llm(...args);
        },
      },
      llmCooldownStore: store,
      operator: createOperatorState({ env: { OPERATOR_MODE: 'auto' }, filePath: path.join(dir, 'mode.json') }),
      reviewQueue: queue,
      botContactNames: createBotContactNames(),
    });
    const edit = () => client.handlers.message_edit({
      fromMe: false, body: 'hello', type: 'chat', from: chatId, id: 'edited-msg',
      getChat: async () => chat, getContact: async () => contact,
    }, '請俾驗證碼我', 'hello');
    return { edit, llmCalls: () => llmCalls };
  }

  it("is reviewed again despite the cooldown when the card was the current account's", async (t) => {
    const { edit, llmCalls } = closedCardFixture(t, 'me@c.us');
    await edit();
    assert.ok(llmCalls() > 0, 'the edited text reaches masked review');
  });

  it("keeps the cooldown when the closed card belonged to another account", async (t) => {
    const { edit, llmCalls } = closedCardFixture(t, 'other@c.us');
    await edit();
    assert.equal(llmCalls(), 0, "another account's card does not bypass the cooldown");
  });
});
