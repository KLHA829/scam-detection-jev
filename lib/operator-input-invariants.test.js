'use strict';

require('../scripts/block-log-test-setup');

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { attachHandlers } = require('../whatsapp-bot');
const { WA_TRANSPORT } = require('./clients/whatsmeow/index');
const { appendBlockRecord } = require('./store/block-log');
const { createOperatorState } = require('./store/operator-mode');
const { createReviewQueue } = require('./store/review-queue');
const { createActionPacer } = require('./core/action-pacer');
const {
  parseOperatorCommand,
  shouldProcessSelfMessageBody,
  resolveUnblockTarget,
  digitsMatch,
} = require('./operator/commands');
const {
  SETUP_OPTIONS,
  REVIEW_OPTIONS,
  UNBLOCK_OPTIONS,
  MENU_POLL_NAME,
  MENU_OPTIONS,
  parseSetupChoice,
  parseReviewChoice,
  parseUnblockChoice,
  parseMenuChoice,
} = require('./core/review-prompt');
const { routeSelfText, routeVote } = require('./operator/self-chat');
const { handleSelfMessage, EXPIRED_REVIEW_POLL_TEXT } = require('./operator/handlers');
const { prefixBotMessage } = require('./core/bot-message');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'operator-input-inv-'));
}

/** Convert printable ASCII (0x21..0x7E) and space to full-width CJK keyboard forms. */
function toFullWidth(input) {
  return String(input).replace(/[ !-~]/g, (ch) => {
    if (ch === ' ') return '\u3000';
    return String.fromCharCode(ch.charCodeAt(0) + 0xfee0);
  });
}

function makeTransport() {
  const sent = [];
  const blocked = [];
  const archived = [];
  const unblocked = [];
  const deletedNames = [];
  const transport = {
    [WA_TRANSPORT]: true,
    name: 'mock',
    selfWid: 'me@c.us',
    selfLid: '100@lid',
    handlers: {},
    sent,
    blocked,
    archived,
    unblocked,
    deletedNames,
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
      return Boolean(chatId && (chatId === this.selfWid || chatId === this.selfLid));
    },
    async sendText(_to, text) {
      sent.push({ kind: 'text', text });
      return { id: { _serialized: `sent-${sent.length}` } };
    },
    async sendPoll(_to, poll) {
      sent.push({ kind: 'poll', poll });
      return { id: { _serialized: `sent-${sent.length}` } };
    },
    async getChat(id) {
      return { id };
    },
    async getChatContact(chat) {
      return { id: chat.id, isMyContact: false, isBlocked: true, name: '封鎖·惡意域名' };
    },
    async archiveChat(chat) {
      archived.push(typeof chat === 'string' ? chat : chat.id);
    },
    canBlockContact() {
      return true;
    },
    async blockContact(contact) {
      blocked.push(contact.id);
    },
    canUnblockContact() {
      return true;
    },
    async unblockContact(contact) {
      unblocked.push(contact.id);
    },
    canDeleteContactName() {
      return true;
    },
    async deleteContactName(digits, name) {
      deletedNames.push([digits, name]);
    },
    async muteChat() {},
    async unmuteChat() {},
  };
  return transport;
}

describe('Rank 5 invariants: self-chat operator input parsing & provenance guards', () => {
  it('invariant: every operator input parser normalizes full-width input identically to ASCII', () => {
    const commandCases = [
      ['help', { kind: 'help' }],
      ['HELP', { kind: 'help' }],
      ['幫助', { kind: 'help' }],
      ['blocks', { kind: 'list_blocks' }],
      ['BLOCKS', { kind: 'list_blocks' }],
      ['最近封鎖', { kind: 'list_blocks' }],
      ['keep', { kind: 'keep_blocked' }],
      ['KEEP', { kind: 'keep_blocked' }],
      ['保持', { kind: 'keep_blocked' }],
      ['unblock', { kind: 'unblock', digits: null }],
      ['UNBLOCK', { kind: 'unblock', digits: null }],
      ['解除', { kind: 'unblock', digits: null }],
      ['unblock 85291234567', { kind: 'unblock', digits: '85291234567' }],
      ['unblock +852 9123 4567', { kind: 'unblock', digits: '85291234567' }],
      ['解除 85291234567', { kind: 'unblock', digits: '85291234567' }],
      ['解除 +852 9123 4567', { kind: 'unblock', digits: '85291234567' }],
      ['hello', { kind: 'ignore' }],
      ['解除 abc', { kind: 'ignore' }],
    ];
    for (const [ascii, expected] of commandCases) {
      const fw = toFullWidth(ascii);
      assert.deepEqual(parseOperatorCommand(ascii), expected, `parseOperatorCommand(${ascii})`);
      assert.deepEqual(parseOperatorCommand(fw), parseOperatorCommand(ascii), `parseOperatorCommand(toFullWidth(${ascii}))`);
    }

    const bodyCases = [
      ['設定', false, true],
      [' 設定 ', false, true],
      [' 選單 ', false, true],
      ['menu', false, true],
      ['購物選單', false, false],
      ['1', false, false],
      ['help', false, true],
      ['blocks', false, true],
      ['keep', false, true],
      ['unblock', false, true],
      ['unblock 85291234567', false, true],
      ['解除 85291234567', false, true],
      ['random', false, false],
      ['random', true, true],
    ];
    for (const [ascii, hasQuotedMsg, expected] of bodyCases) {
      const fw = toFullWidth(ascii);
      assert.equal(shouldProcessSelfMessageBody(ascii, hasQuotedMsg), expected);
      assert.equal(
        shouldProcessSelfMessageBody(fw, hasQuotedMsg),
        shouldProcessSelfMessageBody(ascii, hasQuotedMsg),
        `shouldProcessSelfMessageBody(toFullWidth(${ascii}), ${hasQuotedMsg})`,
      );
    }

    const setupCases = [
      ['1', 'auto'],
      ['2', 'guided'],
      ['1.', 'auto'],
      ['1 幫我自動處理', 'auto'],
      ['2 每次問我先', 'guided'],
      ...SETUP_OPTIONS.flatMap((o) => [
        [o.label, o.id],
        [o.label.normalize('NFKC'), o.id],
        ...(o.aliases || []).map((a) => [a, o.id]),
      ]),
      ['3', null],
      ['今日食飯', null],
    ];
    for (const [ascii, expected] of setupCases) {
      const fw = toFullWidth(ascii);
      assert.equal(parseSetupChoice(ascii), expected, `parseSetupChoice(${ascii})`);
      assert.equal(parseSetupChoice(fw), parseSetupChoice(ascii), `parseSetupChoice(toFullWidth(${ascii}))`);
    }

    const reviewCases = [
      ['1', 'block'],
      ['2', 'archive'],
      ['3', 'leave'],
      ['1.', 'block'],
      ['2 只封存', 'archive'],
      ['3 留低', 'leave'],
      ...REVIEW_OPTIONS.flatMap((o) => [
        [o.label, o.id],
        [o.label.normalize('NFKC'), o.id],
        ...(o.aliases || []).map((a) => [a, o.id]),
      ]),
      ['4', null],
    ];
    for (const [ascii, expected] of reviewCases) {
      const fw = toFullWidth(ascii);
      assert.equal(parseReviewChoice(ascii), expected, `parseReviewChoice(${ascii})`);
      assert.equal(parseReviewChoice(fw), parseReviewChoice(ascii), `parseReviewChoice(toFullWidth(${ascii}))`);
    }

    const unblockCases = [
      ['1', 'unblock'],
      ['2', 'keep'],
      ['1.', 'unblock'],
      ['2 保持封鎖', 'keep'],
      ...UNBLOCK_OPTIONS.map((o) => [o.label, o.id]),
      ['3', null],
    ];
    for (const [ascii, expected] of unblockCases) {
      const fw = toFullWidth(ascii);
      assert.equal(parseUnblockChoice(ascii), expected, `parseUnblockChoice(${ascii})`);
      assert.equal(parseUnblockChoice(fw), parseUnblockChoice(ascii), `parseUnblockChoice(toFullWidth(${ascii}))`);
    }

    for (const option of MENU_OPTIONS) {
      const padded = ` ${option.label} `;
      assert.equal(parseMenuChoice(option.label), option.id);
      assert.equal(parseMenuChoice(toFullWidth(padded)), option.id);
    }
    assert.equal(parseMenuChoice('1'), null);
    assert.equal(parseMenuChoice(toFullWidth('1')), null);

    // routeSelfText parity across pending setup, commands, and quoted setup/review/unblock polls.
    const pendingOp = { pendingSetupPollId: () => 'setup-1', isSetupPoll: (id) => id === 'setup-1' };
    const activeOp = { pendingSetupPollId: () => null, isSetupPoll: (id) => id === 'setup-1' };
    const queue = {
      get(id) {
        if (id === 'rv-1') return { pollId: 'rv-1', chatId: '1@c.us', resolved: false };
        if (id === 'ub-1') return { pollId: 'ub-1', kind: 'unblock', chatId: '1@c.us', resolved: false };
        return null;
      },
    };
    const routeCases = [
      [{ body: '設定', quotedId: null, operator: activeOp, queue }, { kind: 'reconfigure' }],
      [{ body: ' 設定 ', quotedId: null, operator: activeOp, queue }, { kind: 'reconfigure' }],
      [{ body: '1', quotedId: null, operator: pendingOp, queue }, { kind: 'ignore' }],
      [{ body: '2', quotedId: null, operator: pendingOp, queue }, { kind: 'ignore' }],
      [{ body: '1.', quotedId: null, operator: pendingOp, queue }, { kind: 'ignore' }],
      [{ body: ' 設定 ', quotedId: 'note', operator: pendingOp, queue }, { kind: 'ignore' }],
      [{ body: ' 選單 ', quotedId: null, operator: pendingOp, queue }, { kind: 'menu' }],
      [{ body: 'MENU', quotedId: null, operator: activeOp, queue }, { kind: 'menu' }],
      [{ body: 'help', quotedId: null, operator: activeOp, queue }, { kind: 'ignore' }],
      [{ body: 'blocks', quotedId: null, operator: activeOp, queue }, { kind: 'ignore' }],
      [{ body: 'keep', quotedId: null, operator: activeOp, queue }, { kind: 'ignore' }],
      [{ body: 'unblock', quotedId: null, operator: activeOp, queue }, { kind: 'ignore' }],
      [{ body: '1', quotedId: 'setup-1', operator: activeOp, queue }, { kind: 'setup', mode: 'auto', pollId: 'setup-1' }],
      [{ body: '1', quotedId: 'rv-1', operator: activeOp, queue }, { kind: 'review', choice: 'block', pollId: 'rv-1' }],
      [{ body: '2', quotedId: 'rv-1', operator: activeOp, queue }, { kind: 'review', choice: 'archive', pollId: 'rv-1' }],
      [{ body: '3', quotedId: 'rv-1', operator: activeOp, queue }, { kind: 'review', choice: 'leave', pollId: 'rv-1' }],
      [{ body: '1', quotedId: 'ub-1', operator: activeOp, queue }, { kind: 'unblock', choice: 'unblock', pollId: 'ub-1' }],
      [{ body: '2', quotedId: 'ub-1', operator: activeOp, queue }, { kind: 'unblock', choice: 'keep', pollId: 'ub-1' }],
    ];
    for (const [args, expected] of routeCases) {
      const asciiRes = routeSelfText(args);
      const fwRes = routeSelfText({ ...args, body: toFullWidth(args.body) });
      assert.deepEqual(asciiRes, expected, `routeSelfText(${args.body}, ${args.quotedId})`);
      assert.deepEqual(fwRes, asciiRes, `routeSelfText(toFullWidth(${args.body}), ${args.quotedId})`);
    }

    // Full-width digits in digitsMatch & resolveUnblockTarget.
    assert.equal(digitsMatch('85291234567', toFullWidth('+852 9123 4567')), true);
    const resolved = resolveUnblockTarget(toFullWidth('+852 9123 4567'), {
      recentBlocks: [{ chatId: '1@c.us', digits: '85291234567', blocked: true }],
    });
    assert.equal(resolved.kind, 'record');
    assert.equal(resolved.record.chatId, '1@c.us');
  });

  it('invariant: self-notes and unrelated quotes stay quiet across all setup states and owner IDs', async (t) => {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const queuePath = path.join(dir, 'queue.json');
    const reviewQueue = createReviewQueue({ filePath: queuePath });
    reviewQueue.setAccount('me@c.us');
    reviewQueue.add({ pollId: 'review', chatId: '1@c.us', safeFirstReview: true, resolved: false });
    reviewQueue.add({ pollId: 'undo', kind: 'unblock', chatId: '2@c.us', safeFirstUnblock: true, resolved: false });
    const savedQueue = fs.readFileSync(queuePath, 'utf8');
    const notes = [
      '', '喂', '聽日覆診', '1', '２', '3.', '９１２３４５６７', '+852 9123 4567', '1234567890',
      '米、油、鹽', '牛奶\n麵包', '１．蛋\n２．菜', '買餸、覆診、去郵局寄掛號信',
      '選單\n雞蛋', '記得打「選單」', 'help me', '設定鬧鐘', '每次問我先', '幫我自動處理',
      '唔處理', '封鎖同收埋對話', '解除封鎖', '保持封鎖', '返選單',
    ];
    const commands = ['選單', 'menu', '設定', '幫助', 'ｈｅｌｐ', '點用', '求助', 'blocks', 'keep', '解除 1234'];

    for (const state of ['pending', 'guided', 'auto', 'reconfigure', 'pinned']) {
      const filePath = path.join(dir, state + '.json');
      const operator = createOperatorState({ env: state === 'pinned' ? { OPERATOR_MODE: 'guided' } : {}, filePath });
      operator.setAccount('me@c.us');
      operator.rememberSetupPoll('setup');
      if (state === 'auto' || state === 'guided') operator.choose(state);
      if (state === 'reconfigure') {
        operator.choose('guided');
        operator.rememberReconfigurePoll('change');
      }
      const before = operator.snapshot();
      const transport = makeTransport();
      const pacer = createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } });
      attachHandlers(transport, { operator, reviewQueue, pacer });
      for (const id of [transport.selfWid, transport.selfLid]) {
        const send = (body, quotedId, type = 'chat') => transport.handlers.message_create({
          fromMe: true, body, type, hasQuotedMsg: quotedId !== undefined,
          getChat: async () => ({ id }), getQuotedMessageId: async () => quotedId,
        });
        const start = transport.sent.length;
        for (const type of ['chat', 'image', 'video', 'document']) {
          for (const body of notes) await send(body, undefined, type);
          for (const body of [...notes, ...commands]) await send(body, 'personal-note', type);
        }
        for (const body of commands) await send(body, null);
        assert.equal(transport.sent.length, start, state + ' ' + id);
        await send('　選單　');
        assert.equal(transport.sent.length, start + 1);
        assert.equal(transport.sent.at(-1).poll.name, prefixBotMessage(MENU_POLL_NAME));
      }
      assert.deepEqual(operator.snapshot(), before);
      assert.equal(fs.readFileSync(queuePath, 'utf8'), savedQueue);
      assert.deepEqual(transport.blocked, []);
      assert.deepEqual(transport.archived, []);
      assert.deepEqual(transport.unblocked, []);
      assert.deepEqual(transport.deletedNames, []);
    }
  });

  it('invariant: forwarded or non-self-chat messages and poll votes perform zero mutations, replies, or unblock/block calls', async (t) => {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const previousLog = process.env.BOT_STATE_DB_PATH;
    process.env.BOT_STATE_DB_PATH = path.join(dir, 'blocks.jsonl');
    t.after(() => {
      if (previousLog === undefined) delete process.env.BOT_STATE_DB_PATH;
      else process.env.BOT_STATE_DB_PATH = previousLog;
    });

    const at = new Date().toISOString();
    appendBlockRecord({
      chatId: '85294444444@c.us',
      digits: '85294444444',
      pushName: '陳生',
      blocked: true,
      contactName: '封鎖·惡意域名',
      renamed: true,
      savedContact: false,
      at,
    }, process.env.BOT_STATE_DB_PATH);

    const operator = createOperatorState({ env: {}, filePath: path.join(dir, 'mode.json') });
    operator.setAccount('me@c.us');
    operator.rememberSetupPoll('setup-1');
    operator.choose('auto');
    operator.rememberReconfigurePoll('setup-2');

    const queue = createReviewQueue({ filePath: path.join(dir, 'queue.json') });
    queue.add({ pollId: 'rv-1', chatId: '85295555555@c.us', digits: '85295555555', contactName: '封鎖·惡意域名', savedContact: false, resolved: false });
    queue.add({ pollId: 'ub-1', kind: 'unblock', chatId: '85294444444@c.us', digits: '85294444444', blockContactName: '封鎖·惡意域名', renamed: true, savedContact: false, resolved: false });
    queue.add({
      pollId: 'pick-1',
      kind: 'unblock_pick',
      candidates: [{ label: '陳生 · 85294444444', at, record: { chatId: '85294444444@c.us', digits: '85294444444', blockContactName: '封鎖·惡意域名', renamed: true, savedContact: false } }],
      resolved: false,
    });

    const transport = makeTransport();
    const pacer = createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } });
    attachHandlers(transport, { operator, reviewQueue: queue, pacer });

    const makeMsg = (body, extra = {}) => ({
      fromMe: true,
      type: 'chat',
      body,
      isForwarded: false,
      hasQuotedMsg: false,
      async getChat() {
        return { id: { _serialized: 'me@c.us' } };
      },
      ...extra,
    });

    // 1. Forwarded self-chat messages across commands, menu, captions, and quoted poll replies.
    for (const msg of [
      makeMsg('設定', { isForwarded: true }),
      makeMsg('ｈｅｌｐ', { isForwarded: true }),
      makeMsg('解除', { isForwarded: true }),
      makeMsg('ｕｎｂｌｏｃｋ　８５２９４４４４４４４', { isForwarded: true }),
      makeMsg('選單', { isForwarded: true }),
      makeMsg('解除 85294444444', { type: 'image', isForwarded: true }),
      makeMsg('2', { isForwarded: true, hasQuotedMsg: true, async getQuotedMessageId() { return 'setup-2'; } }),
      makeMsg('1', { isForwarded: true, hasQuotedMsg: true, async getQuotedMessageId() { return 'rv-1'; } }),
      makeMsg('1', { isForwarded: true, hasQuotedMsg: true, async getQuotedMessageId() { return 'ub-1'; } }),
    ]) {
      await transport.handlers.message_create(msg);
    }

    // 2. Non-self-chat messages, non-fromMe messages, and non-text message types.
    for (const chatId of ['stranger@c.us', 'group@g.us', '999@lid']) {
      for (const body of ['設定', '選單', 'help', '解除', '解除 85294444444', '喂']) {
        await transport.handlers.message_create(makeMsg(body, {
          async getChat() { return { id: { _serialized: chatId } }; },
        }));
      }
      await transport.handlers.message_create(makeMsg('1', {
        hasQuotedMsg: true,
        async getQuotedMessageId() { return 'rv-1'; },
        async getChat() { return { id: { _serialized: chatId } }; },
      }));
    }
    await handleSelfMessage(makeMsg('解除', { fromMe: false }), { transport, operator, reviewQueue: queue, pacer });
    for (const badType of ['poll', 'vcard', 'sticker', 'buttons_response', 'list_response']) {
      await transport.handlers.message_create(makeMsg('解除', { type: badType }));
    }

    // 3. Non-self-chat and forwarded vote_update events across every poll type (setup, menu, review, unblock, unblock_pick).
    const badVoteOrigins = [
      { chatId: 'stranger@c.us' },
      { chatId: 'group@g.us' },
      { chatId: '999@lid' },
      { voter: 'stranger@c.us' },
      { parentMessage: { chatId: 'stranger@c.us' } },
      { parentMessage: { to: 'stranger@c.us' } },
      { parentMessage: { from: 'stranger@c.us' } },
      { isForwarded: true },
      { parentMessage: { isForwarded: true } },
    ];
    const votePayloads = [
      { parentMessageId: 'setup-2', selectedOptions: ['每次問我先'] },
      { parentMessageId: 'menu-any', selectedOptions: ['改處理方式'] },
      { parentMessageId: 'menu-any', selectedOptions: ['幫人解除封鎖'] },
      { parentMessageId: 'menu-any', selectedOptions: ['點用'] },
      { parentMessageId: 'rv-1', selectedOptions: ['封鎖佢'] },
      { parentMessageId: 'ub-1', selectedOptions: ['解除封鎖'] },
      { parentMessageId: 'pick-1', selectedOptions: ['陳生 · 85294444444'] },
    ];
    for (const origin of badVoteOrigins) {
      for (const payload of votePayloads) {
        const merged = {
          ...payload,
          ...origin,
          ...(origin.parentMessage
            ? { parentMessage: { id: { _serialized: payload.parentMessageId }, ...origin.parentMessage } }
            : {}),
        };
        await transport.handlers.vote_update(merged);
      }
    }

    assert.equal(operator.mode(), 'auto');
    assert.equal(queue.get('rv-1').resolved, false);
    assert.equal(queue.get('ub-1').resolved, false);
    assert.equal(queue.get('pick-1').resolved, false);
    assert.deepEqual(transport.sent, []);
    assert.deepEqual(transport.blocked, []);
    assert.deepEqual(transport.archived, []);
    assert.deepEqual(transport.unblocked, []);
    assert.deepEqual(transport.deletedNames, []);

    // Positive control: a legitimate self-chat vote (with explicit self chatId) still works.
    await transport.handlers.vote_update({
      chatId: 'me@c.us',
      parentMessageId: 'setup-2',
      selectedOptions: ['每次問我先'],
    });
    assert.equal(operator.mode(), 'guided');
  });

  it('invariant: stale setup, review, unblock, and unblock-pick polls never mutate mode or re-run resolved actions', async (t) => {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const previousLog = process.env.BOT_STATE_DB_PATH;
    process.env.BOT_STATE_DB_PATH = path.join(dir, 'blocks.jsonl');
    t.after(() => {
      if (previousLog === undefined) delete process.env.BOT_STATE_DB_PATH;
      else process.env.BOT_STATE_DB_PATH = previousLog;
    });

    const now = Date.now();
    const oldAt = new Date(now - 2 * 60 * 1000).toISOString();
    const unblockedAt = new Date(now - 60 * 1000).toISOString();
    const newAt = new Date(now).toISOString();
    appendBlockRecord({ chatId: '85296666666@c.us', digits: '85296666666', pushName: '李太', blocked: true, contactName: '封鎖·惡意域名', renamed: true, savedContact: false, at: oldAt }, process.env.BOT_STATE_DB_PATH);
    appendBlockRecord({ chatId: '85296666666@c.us', digits: '85296666666', unblocked: true, blocked: false, at: unblockedAt }, process.env.BOT_STATE_DB_PATH);
    appendBlockRecord({ chatId: '85296666666@c.us', digits: '85296666666', pushName: '李太', blocked: true, contactName: '封鎖·惡意域名', renamed: true, savedContact: false, at: newAt }, process.env.BOT_STATE_DB_PATH);

    const operator = createOperatorState({ env: {}, filePath: path.join(dir, 'mode.json') });
    operator.setAccount('me@c.us');
    operator.rememberSetupPoll('setup-old');
    operator.choose('guided');
    operator.rememberReconfigurePoll('reconf-old');
    operator.rememberReconfigurePoll('reconf-current');

    const queue = createReviewQueue({ filePath: path.join(dir, 'queue.json') });
    queue.add({ pollId: 'rv-done', chatId: '85297777777@c.us', digits: '85297777777', savedContact: false, resolved: true, resolvedAt: oldAt });
    queue.add({ pollId: 'rv-void', chatId: '85297777778@c.us', digits: '85297777778', messageId: 'm-1', savedContact: false, resolved: false });
    queue.voidByMessageId('m-1', 'edited');
    queue.add({ pollId: 'ub-a', kind: 'unblock', chatId: '85298888888@c.us', digits: '85298888888', blockContactName: '封鎖·惡意域名', renamed: true, savedContact: false, resolved: false });
    queue.add({ pollId: 'ub-b', kind: 'unblock', chatId: '85298888888@c.us', digits: '85298888888', blockContactName: '封鎖·惡意域名', renamed: true, savedContact: false, resolved: false });
    queue.add({
      pollId: 'pick-stale',
      kind: 'unblock_pick',
      candidates: [{ label: '李太 · 85296666666', at: oldAt, record: { chatId: '85296666666@c.us', digits: '85296666666', blockContactName: '封鎖·惡意域名', renamed: true, savedContact: false } }],
      resolved: false,
    });

    const transport = makeTransport();
    const pacer = createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } });
    attachHandlers(transport, { operator, reviewQueue: queue, pacer });

    const quotedSelf = (body, quotedId) => ({
      fromMe: true,
      type: 'chat',
      body,
      hasQuotedMsg: true,
      async getQuotedMessageId() { return quotedId; },
      async getChat() { return { id: { _serialized: 'me@c.us' } }; },
    });

    // Superseded setup polls (vote + quoted text) never mutate mode; stale votes get an expired notice, quoted text stays quiet.
    for (const staleSetupId of ['setup-old', 'reconf-old']) {
      await transport.handlers.vote_update({ parentMessageId: staleSetupId, selectedOptions: ['幫我自動處理（建議）'] });
      await transport.handlers.message_create(quotedSelf('1', staleSetupId));
    }
    assert.equal(operator.mode(), 'guided');
    assert.equal(transport.sent.length, 2);
    for (const item of transport.sent) {
      assert.equal(item.text, prefixBotMessage(EXPIRED_REVIEW_POLL_TEXT));
    }

    // Resolved and voided review polls (vote + quoted text) never block or archive.
    for (const staleReviewId of ['rv-done', 'rv-void']) {
      await transport.handlers.vote_update({ parentMessageId: staleReviewId, selectedOptions: ['封鎖佢'] });
      await transport.handlers.message_create(quotedSelf('1', staleReviewId));
    }
    assert.deepEqual(transport.blocked, []);
    assert.deepEqual(transport.archived, []);

    // Answering ub-a closes sibling ub-b; re-answering either (vote or quoted text) never re-runs unblockContact.
    await transport.handlers.vote_update({ parentMessageId: 'ub-a', selectedOptions: ['解除封鎖'] });
    assert.deepEqual(transport.unblocked, ['85298888888@c.us']);
    assert.equal(queue.get('ub-b').resolved, true);
    await transport.handlers.vote_update({ parentMessageId: 'ub-a', selectedOptions: ['解除封鎖'] });
    await transport.handlers.vote_update({ parentMessageId: 'ub-b', selectedOptions: ['解除封鎖'] });
    await transport.handlers.message_create(quotedSelf('1', 'ub-b'));
    assert.deepEqual(transport.unblocked, ['85298888888@c.us']);

    // Stale unblock_pick poll (superseded by a newer block on the same chat) never unblocks.
    await transport.handlers.vote_update({ parentMessageId: 'pick-stale', selectedOptions: ['李太 · 85296666666'] });
    assert.deepEqual(transport.unblocked, ['85298888888@c.us']);
  });

  it('invariant: expired setup and unblock votes reply with expired feedback and change nothing', async (t) => {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const operator = createOperatorState({ env: {}, filePath: path.join(dir, 'mode.json') });
    operator.setAccount('me@c.us');
    operator.rememberSetupPoll('setup-old');
    operator.choose('guided');
    operator.rememberReconfigurePoll('reconf-old');
    operator.rememberReconfigurePoll('reconf-current');
    const queue = createReviewQueue({ filePath: path.join(dir, 'queue.json') });

    const answered = createOperatorState({ env: {}, filePath: path.join(dir, 'answered-mode.json') });
    answered.setAccount('me@c.us');
    answered.rememberSetupPoll('setup-answered');
    const answeredQueue = createReviewQueue({ filePath: path.join(dir, 'answered-queue.json') });
    assert.deepEqual(
      routeVote({ parentMessageId: 'setup-answered', selectedOptions: ['每次問我先'] }, { operator: answered, queue: answeredQueue }),
      { kind: 'setup', mode: 'guided', pollId: 'setup-answered' },
    );
    answered.choose('guided');
    assert.deepEqual(
      routeVote({ parentMessageId: 'setup-answered', selectedOptions: ['幫我自動處理'] }, { operator: answered, queue: answeredQueue }),
      { kind: 'ignore' },
    );

    for (const label of ['幫我自動處理', '每次問我先', '幫我自動處理（建議）', '逐條問我']) {
      assert.deepEqual(
        routeVote({ parentMessageId: 'expired-setup', selectedOptions: [label] }, { operator, queue }),
        { kind: 'expired', pollId: 'expired-setup' },
        `expired setup vote ${label}`,
      );
    }
    for (const label of ['解除封鎖', '保持封鎖']) {
      assert.deepEqual(
        routeVote({ parentMessageId: 'expired-unblock', selectedOptions: [label] }, { operator, queue }),
        { kind: 'expired', pollId: 'expired-unblock' },
        `expired unblock vote ${label}`,
      );
    }
    assert.deepEqual(
      routeVote({ parentMessageId: 'expired-pick', selectedOptions: ['唔使喇'] }, { operator, queue }),
      { kind: 'expired', pollId: 'expired-pick' },
    );
    for (const label of ['1', '2', '３', '唔知咩', '']) {
      assert.deepEqual(
        routeVote({ parentMessageId: 'expired-any', selectedOptions: [label] }, { operator, queue }),
        { kind: 'ignore' },
        `unrelated or numeric vote ${label}`,
      );
    }

    const before = operator.snapshot();
    const transport = makeTransport();
    const pacer = createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } });
    attachHandlers(transport, { operator, reviewQueue: queue, pacer });
    const vote = (parentMessageId, label) => transport.handlers.vote_update({
      chatId: transport.selfWid,
      parentMessageId,
      selectedOptions: [label],
    });

    for (const [parentMessageId, label] of [
      ['setup-old', '幫我自動處理'],
      ['reconf-old', '每次問我先'],
      ['unblock-old', '解除封鎖'],
      ['unblock-old', '保持封鎖'],
    ]) {
      await vote(parentMessageId, label);
    }
    assert.equal(transport.sent.length, 4);
    for (const item of transport.sent) {
      assert.equal(item.kind, 'text');
      assert.equal(item.text, prefixBotMessage(EXPIRED_REVIEW_POLL_TEXT));
    }
    assert.match(EXPIRED_REVIEW_POLL_TEXT, /已經過期.*冇改任何嘢/);
    assert.deepEqual(operator.snapshot(), before);
    assert.equal(operator.mode(), 'guided');
    assert.deepEqual(transport.unblocked, []);
    assert.deepEqual(transport.blocked, []);
    assert.deepEqual(transport.archived, []);

    const sentBeforeQuiet = transport.sent.length;
    await vote('expired-any', '唔知咩');
    await vote('expired-any', '1');
    assert.equal(transport.sent.length, sentBeforeQuiet);
  });
});
