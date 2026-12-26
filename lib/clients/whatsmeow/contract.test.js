'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
require('../../../scripts/block-log-test-setup');

const {
  WA_TRANSPORT,
  SUPPORTED_TRANSPORTS,
  isWaTransport,
  resolveTransportName,
  createWhatsAppTransport,
} = require('./index');
const { attachHandlers, handleWaMessage } = require('../../../whatsapp-bot');
const { createOperatorState } = require('../../store/operator-mode');
const { createReviewQueue } = require('../../store/review-queue');
const { createActionPacer } = require('../../core/action-pacer');
const { createRecentContext } = require('../../pipeline/context-llm');
const { createBotContactNames } = require('../../store/bot-contact-names');
const { prefixBotMessage } = require('../../core/bot-message');
const { createStubJevlikeClient } = require('../../../stub-jevlike');
const { llmChatResponse } = require('../../../test/support/test-llm');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wa-transport-'));
}

function listedScamLlm() {
  return {
    enabled: true,
    apiUrl: 'http://llm.test/v1',
    fetchImpl: llmChatResponse({ action: 'block', strong: true, confidence: 0.95, reason: 'listed_host' }),
  };
}

function createPureMockTransport({
  selfWid = '85299990000@c.us',
  selfLid = '99990000@lid',
  contacts = new Map(),
  lidMap = new Map(),
} = {}) {
  const handlers = new Map();
  const calls = [];
  let seq = 0;

  const transport = {
    [WA_TRANSPORT]: true,
    name: 'mock',
    calls,
    contacts,
    lidMap,
    async initialize() {
      calls.push({ op: 'initialize' });
    },
    async destroy() {
      calls.push({ op: 'destroy' });
    },
    getSelfWid() {
      return selfWid;
    },
    getSelfLid() {
      return selfLid;
    },
    on(event, fn) {
      handlers.set(event, fn);
    },
    async emit(event, ...args) {
      const fn = handlers.get(event);
      if (fn) return fn(...args);
      return undefined;
    },
    async sendText(chatId, text) {
      seq += 1;
      const id = `text-${seq}`;
      calls.push({ op: 'sendText', chatId, text, id });
      return { id };
    },
    async sendPoll(chatId, poll) {
      seq += 1;
      const id = `poll-${seq}`;
      calls.push({ op: 'sendPoll', chatId, poll, id });
      return { id };
    },
    async getChat(chatId) {
      return { id: chatId, isGroup: false, isChannel: false };
    },
    async getContact(contactId) {
      return contacts.get(contactId) || null;
    },
    async getChatContact(chat) {
      const id = typeof chat === 'string' ? chat : chat && chat.id;
      return contacts.get(id) || null;
    },
    async archiveChat(chat) {
      const id = typeof chat === 'string' ? chat : chat && chat.id;
      calls.push({ op: 'archiveChat', chatId: id });
    },
    async muteChat(chat) {
      const id = typeof chat === 'string' ? chat : chat && chat.id;
      calls.push({ op: 'muteChat', chatId: id });
      return true;
    },
    async unmuteChat(chat) {
      const id = typeof chat === 'string' ? chat : chat && chat.id;
      calls.push({ op: 'unmuteChat', chatId: id });
      return true;
    },
    async blockContact(contact) {
      calls.push({ op: 'blockContact', contactId: contact && contact.id });
    },
    async unblockContact(contact) {
      calls.push({ op: 'unblockContact', contactId: contact && contact.id });
    },
    async saveContactName(phone, name) {
      calls.push({ op: 'saveContactName', phone, name });
      const jid = `${phone}@c.us`;
      const prev = contacts.get(jid) || { id: jid, number: phone, isMe: false };
      contacts.set(jid, { ...prev, name, isMyContact: true });
    },
    async deleteContactName(phone) {
      calls.push({ op: 'deleteContactName', phone });
      const jid = `${phone}@c.us`;
      const prev = contacts.get(jid) || { id: jid, number: phone, isMe: false };
      contacts.set(jid, { ...prev, name: '', isMyContact: false });
    },
    async resolveLidMappings(ids) {
      const list = Array.isArray(ids) ? ids : [ids];
      return list
        .filter((id) => lidMap.has(id))
        .map((id) => ({ lid: id, pn: lidMap.get(id) }));
    },
    async isSelfChatId(chatId) {
      return Boolean(chatId && (chatId === selfWid || chatId === selfLid));
    },
  };
  return transport;
}

function makeMessage(transport, {
  id = 'msg-1',
  chatId,
  from = chatId,
  author = null,
  fromMe = false,
  type = 'chat',
  body = '',
  notifyName = 'Sender',
  isForwarded = false,
  hasQuotedMsg = false,
  quotedId = null,
  isGroup = false,
  isChannel = false,
} = {}) {
  return {
    id,
    from,
    author,
    fromMe,
    type,
    body,
    notifyName,
    isForwarded,
    hasQuotedMsg,
    async getChat() {
      return { id: chatId, isGroup, isChannel };
    },
    async getContact() {
      return transport.getContact(author || from || chatId);
    },
    async getQuotedMessageId() {
      return quotedId;
    },
    async forward(targetChatId) {
      transport.calls.push({ op: 'forward', id, targetChatId });
    },
  };
}

describe('WaTransport factory and architectural boundary', () => {
  it('defaults WA_TRANSPORT to whatsmeow and rejects wwebjs and unsupported values', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-upgrade-'));
    const originalCwd = process.cwd();
    t.after(() => {
      process.chdir(originalCwd);
      fs.rmSync(dir, { recursive: true, force: true });
    });
    fs.mkdirSync(path.join(dir, '.wwebjs_auth'), { recursive: true });
    process.chdir(dir);

    assert.equal(createWhatsAppTransport({ env: {} }).name, 'whatsmeow');
    assert.equal(resolveTransportName({}), 'whatsmeow');
    assert.equal(resolveTransportName({ WA_TRANSPORT: '  WHATSMEOW ' }), 'whatsmeow');
    assert.equal(resolveTransportName({ WA_TRANSPORT: '  WWEBJS ' }), 'wwebjs');
    assert.deepEqual(SUPPORTED_TRANSPORTS, ['whatsmeow']);
    assert.throws(
      () => createWhatsAppTransport({ env: { WA_TRANSPORT: 'wwebjs' } }),
      /Unsupported WA_TRANSPORT "wwebjs"/,
    );
    assert.throws(
      () => createWhatsAppTransport({ env: { WA_TRANSPORT: 'unknown-driver' } }),
      /Unsupported WA_TRANSPORT "unknown-driver"/,
    );
  });

  it('keeps whatsapp-web.js and Puppeteer removed from runtime modules', () => {
    for (const rel of ['whatsapp-bot.js', 'lib/clients/whatsmeow/index.js', 'lib/clients/whatsmeow/http-client.js', 'lib/clients/whatsmeow/sse-stream.js']) {
      const src = fs.readFileSync(path.join(__dirname, '..', '..', '..', rel), 'utf8');
      assert.doesNotMatch(src, /whatsapp-web\.js/);
      assert.doesNotMatch(src, /\bpuppeteerArgs\b/);
    }
    assert.equal(fs.existsSync(path.join(__dirname, 'wwebjs.js')), false);
  });

  it('preserves driver-specific chat and contact metadata on WaTransport', async (t) => {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const observed = {};
    const senderJid = '85261230009@c.us';
    const transport = createPureMockTransport({
      contacts: new Map([
        [senderJid, { id: senderJid, number: '85261230009', name: '', isMyContact: false, isMe: false, driverTag: 'whatsmeow-contact' }],
      ]),
    });
    assert.equal(isWaTransport(transport), true);
    transport.archiveChat = async (chat) => {
      observed.chatTag = chat.driverTag;
    };
    transport.blockContact = async (contact) => {
      observed.contactTag = contact.driverTag;
    };
    const msg = {
      ...makeMessage(transport, {
        id: 'meta-1',
        chatId: senderJid,
        body: 'https://hutong.biz/login',
      }),
      async getChat() {
        return { id: senderJid, isGroup: false, isChannel: false, driverTag: 'whatsmeow-chat' };
      },
    };
    await handleWaMessage(msg, {
      transport,
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      recentContext: null,
      maskClient: createStubJevlikeClient('benign'),
      env: { LLM_REVIEW_ENABLED: 'true', LLM_REVIEW_COOLDOWN_MS: '0', BOT_STATE_DB_PATH: path.join(dir, 'blocks.jsonl') },
      llmReview: listedScamLlm(),
      operator: createOperatorState({ env: { OPERATOR_MODE: 'auto' }, filePath: path.join(dir, 'mode.json') }),
      reviewQueue: createReviewQueue({ filePath: path.join(dir, 'queue.json') }),
      botContactNames: createBotContactNames({ filePath: path.join(dir, 'names.json') }),
    });
    assert.equal(observed.chatTag, 'whatsmeow-chat');
    assert.equal(observed.contactTag, 'whatsmeow-contact');
  });

  it('does not count an archive as successful when the transport is missing', async (t) => {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const chatId = '85261230010@c.us';
    const transport = createPureMockTransport();
    const msg = makeMessage(transport, {
      id: 'missing-transport-archive',
      chatId,
      body: '請把驗證碼發給我',
    });
    const out = await handleWaMessage(msg, {
      transport: null,
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      recentContext: null,
      maskClient: createStubJevlikeClient('benign'),
      env: { LLM_REVIEW_ENABLED: 'true', LLM_REVIEW_COOLDOWN_MS: '0', BOT_STATE_DB_PATH: path.join(dir, 'blocks.jsonl') },
      llmReview: {
        enabled: true,
        apiUrl: 'http://llm.test/v1',
        fetchImpl: llmChatResponse({ action: 'archive', strong: true, confidence: 0.95 }),
      },
      operator: createOperatorState({ env: { OPERATOR_MODE: 'auto' }, filePath: path.join(dir, 'mode.json') }),
      reviewQueue: null,
    });
    assert.equal(out.decision.action, 'archive');
    assert.equal(out.archived, false);
  });
});

describe('bot orchestration through a pure WaTransport (no whatsapp-web.js objects)', () => {
  it('blocks, renames, mutes, archives, and later unblocks an unsaved malicious-host sender', async (t) => {
    const dir = tempDir();
    const prevBlockLog = process.env.BOT_STATE_DB_PATH;
    process.env.BOT_STATE_DB_PATH = path.join(dir, 'blocks.jsonl');
    t.after(() => {
      if (prevBlockLog === undefined) delete process.env.BOT_STATE_DB_PATH;
      else process.env.BOT_STATE_DB_PATH = prevBlockLog;
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const senderJid = '85261230001@c.us';
    const transport = createPureMockTransport({
      contacts: new Map([
        [senderJid, { id: senderJid, number: '85261230001', name: '', pushname: 'Scammer', isMyContact: false, isMe: false }],
      ]),
    });
    const queue = createReviewQueue({ filePath: path.join(dir, 'queue.json') });
    const botContactNames = createBotContactNames({ filePath: path.join(dir, 'bot-names.json') });
    attachHandlers(transport, {
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      recentContext: null,
      maskClient: createStubJevlikeClient('benign'),
      env: { LLM_REVIEW_ENABLED: 'true', LLM_REVIEW_COOLDOWN_MS: '0', BOT_STATE_DB_PATH: process.env.BOT_STATE_DB_PATH },
      llmReview: listedScamLlm(),
      operator: createOperatorState({ env: { OPERATOR_MODE: 'auto' }, filePath: path.join(dir, 'mode.json') }),
      reviewQueue: queue,
      botContactNames,
    });

    await transport.emit(
      'message',
      makeMessage(transport, {
        id: 'mal-1',
        chatId: senderJid,
        body: '請登入 https://hutong.biz/login',
      }),
    );

    const ops = transport.calls.map((c) => c.op);
    assert.deepEqual(ops, [
      'blockContact',
      'saveContactName',
      'muteChat',
      'archiveChat',
      'sendText',
      'sendPoll',
    ]);
    const unblockPollCall = transport.calls.find((c) => c.op === 'sendPoll');
    assert.ok(unblockPollCall);
    assert.deepEqual(unblockPollCall.poll.options, ['保持封鎖', '解除封鎖']);
    assert.equal(unblockPollCall.poll.name, prefixBotMessage('要唔要解除封鎖 Sender（85261230001）？'));
    assert.equal(transport.contacts.get(senderJid).name, '封鎖·惡意域名');

    await transport.emit('vote_update', {
      parentMessageId: unblockPollCall.id,
      selectedOptions: ['解除封鎖'],
    });

    const afterUnblockOps = transport.calls.slice(6).map((c) => c.op);
    assert.deepEqual(afterUnblockOps, [
      'unblockContact',
      'deleteContactName',
      'unmuteChat',
      'sendText',
      'sendPoll',
    ]);
    assert.equal(transport.contacts.get(senderJid).name, '');
  });

  it('fails closed on saved contacts and unknown saved status (cold-start before App State sync)', async (t) => {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    for (const [label, isMyContact] of [
      ['saved', true],
      ['unknown_cold_start', undefined],
    ]) {
      const senderJid = `8526123000${isMyContact ? '2' : '3'}@c.us`;
      const transport = createPureMockTransport({
        contacts: new Map([
          [senderJid, { id: senderJid, number: senderJid.split('@')[0], name: isMyContact ? 'Auntie' : '', pushname: 'Sender', isMyContact, isMe: false }],
        ]),
      });
      const queue = createReviewQueue({ filePath: path.join(dir, `queue-${label}.json`) });
      attachHandlers(transport, {
        pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
        recentContext: null,
        maskClient: createStubJevlikeClient('benign'),
        env: { LLM_REVIEW_ENABLED: 'true', LLM_REVIEW_COOLDOWN_MS: '0' },
        llmReview: listedScamLlm(),
        operator: createOperatorState({ env: { OPERATOR_MODE: 'auto' }, filePath: path.join(dir, `mode-${label}.json`) }),
        reviewQueue: queue,
        botContactNames: createBotContactNames({ filePath: path.join(dir, `names-${label}.json`) }),
      });

      await transport.emit(
        'message',
        makeMessage(transport, {
          id: `mal-${label}`,
          chatId: senderJid,
          body: '請登入 https://hutong.biz/login',
        }),
      );

      const ops = transport.calls.map((c) => c.op);
      assert.equal(ops.includes('blockContact'), false, label);
      assert.equal(ops.includes('archiveChat'), false, label);
      assert.equal(ops.includes('saveContactName'), false, label);
      assert.deepEqual(ops, ['sendText', 'sendPoll'], label);
    }
  });

  it('reads @lid saved status from the phone contact and fails closed when @lid cannot resolve', async (t) => {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const lidJid = '222333444@lid';
    const pnJid = '85261230004@c.us';
    const transport = createPureMockTransport({
      contacts: new Map([
        [lidJid, { id: lidJid, name: '', pushname: 'Uncle', isMyContact: false, isMe: false }],
        [pnJid, { id: pnJid, number: '85261230004', name: 'Uncle', isMyContact: true, isMe: false }],
      ]),
      lidMap: new Map([[lidJid, pnJid]]),
    });
    const queue = createReviewQueue({ filePath: path.join(dir, 'queue-lid.json') });
    attachHandlers(transport, {
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      recentContext: null,
      maskClient: createStubJevlikeClient('benign'),
      env: { LLM_REVIEW_ENABLED: 'true', LLM_REVIEW_COOLDOWN_MS: '0' },
      llmReview: listedScamLlm(),
      operator: createOperatorState({ env: { OPERATOR_MODE: 'auto' }, filePath: path.join(dir, 'mode-lid.json') }),
      reviewQueue: queue,
      botContactNames: createBotContactNames({ filePath: path.join(dir, 'names-lid.json') }),
    });

    await transport.emit(
      'message',
      makeMessage(transport, {
        id: 'lid-saved-1',
        chatId: lidJid,
        body: 'https://hutong.biz/login',
      }),
    );
    assert.deepEqual(
      transport.calls.map((c) => c.op),
      ['sendText', 'sendPoll'],
    );

    const unresolvedLid = '999888777@lid';
    transport.contacts.set(unresolvedLid, {
      id: unresolvedLid,
      name: '',
      isMyContact: false,
      isMe: false,
    });
    transport.calls.length = 0;
    await transport.emit(
      'message',
      makeMessage(transport, {
        id: 'lid-unresolved-1',
        chatId: unresolvedLid,
        body: 'https://hutong.biz/login',
      }),
    );
    assert.deepEqual(
      transport.calls.map((c) => c.op),
      ['sendText', 'sendPoll'],
    );
  });

  it('voids a guided review poll on message_edit, skips @lid self-chat in recentContext, and routes self commands', async (t) => {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const senderJid = '85261230005@c.us';
    const transport = createPureMockTransport({
      contacts: new Map([
        [senderJid, { id: senderJid, number: '85261230005', name: '', isMyContact: false, isMe: false }],
      ]),
    });
    const queue = createReviewQueue({ filePath: path.join(dir, 'queue-edit.json') });
    const recentContext = createRecentContext({ limit: 10 });
    attachHandlers(transport, {
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      recentContext,
      maskClient: createStubJevlikeClient('benign'),
      env: { LLM_REVIEW_ENABLED: 'true', LLM_REVIEW_COOLDOWN_MS: '0' },
      llmReview: listedScamLlm(),
      operator: createOperatorState({ env: { OPERATOR_MODE: 'guided' }, filePath: path.join(dir, 'mode-edit.json') }),
      reviewQueue: queue,
      botContactNames: createBotContactNames({ filePath: path.join(dir, 'names-edit.json') }),
    });

    const msg = makeMessage(transport, {
      id: 'editable-1',
      chatId: senderJid,
      body: 'https://hutong.biz/login',
    });
    await transport.emit('message', msg);
    const pollCall = transport.calls.find((c) => c.op === 'sendPoll');
    assert.ok(pollCall);

    await transport.emit('message_edit', msg, 'sorry wrong link', 'https://hutong.biz/login');
    await transport.emit('vote_update', {
      parentMessageId: pollCall.id,
      selectedOptions: ['封鎖並封存'],
    });
    assert.equal(transport.calls.some((c) => c.op === 'blockContact'), false);
    assert.match(transport.calls.at(-1).text, /已經作廢/);

    await transport.emit(
      'message_create',
      makeMessage(transport, {
        id: 'own-1',
        chatId: senderJid,
        fromMe: true,
        body: '請問係邊位？',
      }),
    );
    await transport.emit(
      'message_create',
      makeMessage(transport, {
        id: 'self-help-1',
        chatId: transport.getSelfLid(),
        fromMe: true,
        body: '幫助',
      }),
    );
    assert.equal(recentContext.recent(transport.getSelfLid()).length, 0);
    assert.equal(recentContext.recent(senderJid).some((turn) => turn.fromMe === true && turn.body === '請問係邊位？'), true);
    assert.equal(transport.calls.at(-2).op, 'sendText');
    assert.equal(transport.calls.at(-2).chatId, transport.getSelfWid());
    assert.equal(transport.calls.at(-1).op, 'sendPoll');
    assert.equal(transport.calls.at(-1).chatId, transport.getSelfWid());
  });

  it('voids a guided review poll and removes the turn on message_revoke', async (t) => {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const senderJid = '85261230007@c.us';
    const transport = createPureMockTransport({
      contacts: new Map([
        [senderJid, { id: senderJid, number: '85261230007', name: '', isMyContact: false, isMe: false }],
      ]),
    });
    const queue = createReviewQueue({ filePath: path.join(dir, 'queue-revoke.json') });
    const recentContext = createRecentContext({ limit: 10 });
    attachHandlers(transport, {
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      recentContext,
      maskClient: createStubJevlikeClient('benign'),
      env: { LLM_REVIEW_ENABLED: 'true', LLM_REVIEW_COOLDOWN_MS: '0' },
      llmReview: listedScamLlm(),
      operator: createOperatorState({ env: { OPERATOR_MODE: 'guided' }, filePath: path.join(dir, 'mode-revoke.json') }),
      reviewQueue: queue,
      botContactNames: createBotContactNames({ filePath: path.join(dir, 'names-revoke.json') }),
    });

    const msg = makeMessage(transport, {
      id: 'revocable-1',
      chatId: senderJid,
      body: 'https://hutong.biz/login',
    });
    await transport.emit('message', msg);
    const pollCall = transport.calls.find((c) => c.op === 'sendPoll');
    assert.ok(pollCall);
    const card = queue.findOpenByMessageId('revocable-1');
    assert.ok(card);
    assert.equal(
      recentContext.recent(senderJid).some((turn) => turn.body.includes('hutong.biz')),
      true,
    );

    await transport.emit('message_revoke', makeMessage(transport, {
      id: 'revocable-1',
      chatId: senderJid,
      body: '',
    }));

    assert.equal(queue.get(card.pollId).resolved, true);
    assert.equal(queue.get(card.pollId).voidReason, 'revoked');
    assert.equal(queue.findOpenByMessageId('revocable-1'), null);
    assert.equal(
      recentContext.recent(senderJid).some((turn) => turn.body.includes('hutong.biz')),
      false,
      'revoked turn must not remain in recentContext',
    );
    assert.equal(recentContext.receiptRecent(senderJid).length, 0);

    await transport.emit('vote_update', {
      parentMessageId: pollCall.id,
      selectedOptions: ['封鎖並封存'],
    });
    assert.equal(transport.calls.some((c) => c.op === 'blockContact'), false);
    assert.match(transport.calls.at(-1).text, /對方收回咗呢條訊息/);
    assert.match(transport.calls.at(-1).text, /已作廢/);
  });

  it('writes and lifts a pitch label through WaTransport without archiving or blocking', async (t) => {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const senderJid = '85261230006@c.us';
    const transport = createPureMockTransport({
      contacts: new Map([
        [senderJid, { id: senderJid, number: '85261230006', name: '', isMyContact: false, isMe: false }],
      ]),
    });
    let reply = { action: 'no_action', confidence: 0.9, pitch: true, reason: 'stock pitch' };
    const botContactNames = createBotContactNames({ filePath: path.join(dir, 'names-pitch.json') });
    attachHandlers(transport, {
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      recentContext: createRecentContext({ limit: 10 }),
      maskClient: createStubJevlikeClient('benign'),
      env: { CONTEXT_LLM_ENABLED: 'true', LLM_REVIEW_COOLDOWN_MS: '0', LLM_REVIEW_MIN_CONFIDENCE: '0.7', PITCH_LABEL_ENABLED: 'true' },
      llmReview: {
        enabled: true,
        apiUrl: 'http://llm.test/v1',
        fetchImpl: (...args) => llmChatResponse(reply)(...args),
      },
      operator: createOperatorState({ env: { OPERATOR_MODE: 'auto' }, filePath: path.join(dir, 'mode-pitch.json') }),
      reviewQueue: createReviewQueue({ filePath: path.join(dir, 'queue-pitch.json') }),
      botContactNames,
    });

    await transport.emit(
      'message',
      makeMessage(transport, {
        id: 'pitch-1',
        chatId: senderJid,
        body: '高回報內部貼士股票群，免費帶你賺錢',
      }),
    );
    assert.deepEqual(transport.calls.map((c) => c.op), ['saveContactName']);
    assert.equal(transport.contacts.get(senderJid).name, '（可疑推銷）');

    reply = { action: 'no_action', confidence: 0.9, pitch: false, reason: 'normal chat' };
    await transport.emit(
      'message',
      makeMessage(transport, {
        id: 'pitch-2',
        chatId: senderJid,
        body: '唔好意思發錯群，請問陳生明天幾點覆診？',
      }),
    );
    assert.deepEqual(transport.calls.map((c) => c.op), ['saveContactName', 'deleteContactName']);
    assert.equal(transport.contacts.get(senderJid).name, '');
  });
});
