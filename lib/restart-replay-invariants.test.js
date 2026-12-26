'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { attachHandlers } = require('../whatsapp-bot');
const { createReviewQueue } = require('./store/review-queue');
const { createOperatorState } = require('./store/operator-mode');
const { createActionPacer } = require('./core/action-pacer');
const { appendBlockRecord } = require('./store/block-log');

const OWNER = 'me@c.us';
const CHAT = '85261112222@c.us';
const BLOCKED = {
  blockId: 'initial',
  chatId: CHAT, digits: '85261112222', pushName: '陳生', blocked: true,
  contactName: '封鎖·惡意域名', renamed: false, savedContact: false,
};

/** Every operator-choice path: how its question is asked, and the answer that acts. */
const PATHS = {
  confirmReviewChoice: {
    write: 'archiveChat',
    answer: '只封存',
    ask: async (proc) => {
      proc.queue.add({
        pollId: 'card', chatId: CHAT, messageId: 'msg-1', digits: '85261112222', savedContact: false,
        proposedAction: 'archive', createdAt: new Date().toISOString(), resolved: false,
      });
      return 'card';
    },
  },
  confirmUnblockChoice: {
    write: 'unblockContact',
    answer: '解除封鎖',
    ask: async (proc) => {
      proc.queue.add({
        pollId: 'unblock', kind: 'unblock', blockId: BLOCKED.blockId, chatId: CHAT, digits: '85261112222', savedContact: false,
        renamed: false, createdAt: new Date().toISOString(), resolved: false,
      });
      return 'unblock';
    },
  },
  confirmUnblockPick: {
    write: 'unblockContact',
    answer: '解除封鎖',
    ask: async (proc) => {
      await proc.openMenu();
      await proc.vote(proc.lastPollId(), '更多功能（改方式、練習、點用）');
      await proc.vote(proc.lastPollId(), '幫人解除封鎖');
      await proc.vote(proc.lastPollId(), '陳生 · 85261112222');
      return proc.lastPollId();
    },
  },
};

/** Where the process dies while the choice runs. */
const CRASHES = {
  'before the write': { hang: 'getChat' },
  'during the write': { hang: 'write' },
  'after the write, before settle': { loseSettle: true },
};

/**
 * One bot process over the same disk state.
 * @param {string} dir
 * @param {string[]} writes shared across processes
 * @param {{ hang?: string, loseSettle?: boolean, write?: string, failPoll?: boolean }} [crash]
 */
function boot(dir, writes, crash = {}) {
  const queue = createReviewQueue({ filePath: path.join(dir, 'queue.json') });
  if (crash.loseSettle) queue.settle = () => {};
  const texts = [];
  const polls = [];
  /** Self-chat in send order. */
  const selfChat = [];
  const hangs = (kind) => (crash.hang === kind ? new Promise(() => {}) : null);
  const write = (kind) => {
    writes.push(kind);
    return (crash.hang === 'write' && crash.write === kind) ? new Promise(() => {}) : undefined;
  };
  const transport = {
    handlers: {},
    on(event, fn) { this.handlers[event] = fn; },
    getSelfWid: () => OWNER,
    async isSelfChatId(id) { return id === OWNER; },
    async sendText(_to, body) {
      await new Promise((resolve) => setImmediate(resolve));
      texts.push(body);
      selfChat.push({ text: body });
      return { id: `text-${dir.length}-${texts.length}` };
    },
    async sendPoll(_to, poll) {
      if (crash.failPoll) throw new Error('poll send failed');
      sentPolls += 1;
      const id = `poll-${sentPolls}`;
      polls.push({ id, poll });
      selfChat.push({ poll: id });
      return { id };
    },
    async getChat(id) { return hangs('getChat') || { id, isGroup: false }; },
    async getChatContact(chat) { return { id: chat.id, number: '85261112222', isMyContact: false, isMe: false }; },
    async getContact(id) { return { id, number: '85261112222', isMyContact: false, isBlocked: true }; },
    canUnblockContact: () => true,
    async archiveChat() { return write('archiveChat'); },
    async unblockContact() { return write('unblockContact'); },
    async unmuteChat() { return true; },
    async deleteContactName() {},
  };
  attachHandlers(transport, {
    operator: createOperatorState({ env: { OPERATOR_MODE: 'guided' }, filePath: path.join(dir, 'mode.json') }),
    reviewQueue: queue,
    pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
  });
  return {
    queue,
    texts,
    polls,
    selfChat,
    lastPollId: () => polls.at(-1)?.id,
    openMenu: () => transport.handlers.message_create({
      fromMe: true,
      type: 'chat',
      body: '選單',
      hasQuotedMsg: false,
      getChat: async () => ({ id: OWNER }),
    }),
    vote: (pollId, name) => transport.handlers.vote_update({
      selectedOptions: [{ name }], parentMessage: { id: { _serialized: pollId } },
    }),
  };
}

let sentPolls = 0;

async function until(condition) {
  for (let i = 0; i < 200 && !condition(); i += 1) await new Promise((resolve) => setImmediate(resolve));
}

describe('an operator choice cut off by a restart', () => {
  for (const [name, spec] of Object.entries(PATHS)) {
    for (const [crashName, crash] of Object.entries(CRASHES)) {
      it(`${name}, crash ${crashName}: only an undispatched choice may be asked again`, async (t) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-replay-'));
        const previousLog = process.env.BOT_STATE_DB_PATH;
        process.env.BOT_STATE_DB_PATH = path.join(dir, 'blocks.jsonl');
        appendBlockRecord(BLOCKED, process.env.BOT_STATE_DB_PATH);
        t.after(() => {
          if (previousLog === undefined) delete process.env.BOT_STATE_DB_PATH;
          else process.env.BOT_STATE_DB_PATH = previousLog;
          fs.rmSync(dir, { recursive: true, force: true });
        });
        const writes = [];
        const first = boot(dir, writes, { ...crash, write: spec.write });
        const pollId = await spec.ask(first);
        assert.ok(pollId, 'the question is asked');
        const running = first.vote(pollId, spec.answer);
        if (crash.loseSettle) await running;
        else await until(() => crash.hang === 'getChat' || writes.length > 0);
        await until(() => false);
        const before = writes.length;
        assert.equal(before, crash.hang === 'getChat' ? 0 : 1, 'the write ran at most once before the crash');

        const second = boot(dir, writes);
        await second.vote(pollId, spec.answer);
        assert.equal(writes.length, before, 'the replayed vote does not act');
        const attempted = before > 0;
        if (!attempted) {
          assert.ok(second.texts.some((text) => /重新啟動/.test(text)), 'the operator is told why it asks again');
        } else {
          assert.equal(second.polls.length, 0);
          assert.equal(second.queue.get(pollId).resolved, true);
          assert.equal(second.queue.get(pollId).claimed, undefined);
          if (crash.loseSettle) {
            assert.equal(second.texts.length, 0, 'a delivered receipt is not sent twice');
          } else {
            assert.match(second.texts.at(-1), /未能確認/);
            assert.match(second.texts.at(-1), /85261112222/);
          }
        }
        const asked = second.lastPollId();
        if (!attempted) assert.ok(asked && asked !== pollId, 'the choice is asked again on a new poll');

        const third = boot(dir, writes);
        await third.vote(pollId, spec.answer);
        assert.equal(writes.length, before, 'a replay after another restart still does not act');
        const after = 1;
        if (asked) {
          await third.vote(asked, spec.answer);
          assert.equal(writes.length, after, 'the new answer acts once');
          await third.vote(asked, spec.answer);
          assert.equal(writes.length, after, 'a repeated answer does not act again');
        }

        const fourth = boot(dir, writes);
        if (asked) await fourth.vote(asked, spec.answer);
        await fourth.vote(pollId, spec.answer);
        assert.equal(writes.length, after, 'a settled choice never acts again after a restart');
      });
    }
  }
});

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-reask-'));
  const previousLog = process.env.BOT_STATE_DB_PATH;
  process.env.BOT_STATE_DB_PATH = path.join(dir, 'blocks.jsonl');
  appendBlockRecord(BLOCKED, process.env.BOT_STATE_DB_PATH);
  t.after(() => {
    if (previousLog === undefined) delete process.env.BOT_STATE_DB_PATH;
    else process.env.BOT_STATE_DB_PATH = previousLog;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

describe('asking again after a restart', () => {
  for (const name of ['confirmUnblockChoice', 'confirmUnblockPick']) {
    it(`${name}: a failed replacement poll keeps the old poll asking again`, async (t) => {
      const dir = tempDir(t);
      const spec = PATHS[name];
      const writes = [];
      const first = boot(dir, writes, { hang: 'getChat' });
      const pollId = await spec.ask(first);
      first.vote(pollId, spec.answer);
      await until(() => false);

      const second = boot(dir, writes, { failPoll: true });
      await second.vote(pollId, spec.answer).catch(() => {});
      assert.equal(writes.length, 0, 'the replayed vote does not act');
      assert.equal(second.queue.get(pollId)?.reopened, true, 'the old poll stays reopened while no replacement exists');

      const third = boot(dir, writes);
      await third.vote(pollId, spec.answer);
      const asked = third.lastPollId();
      assert.ok(asked && asked !== pollId, 'the next restart asks again on a new poll');
      await third.vote(asked, spec.answer);
      assert.equal(writes.length, 1, 'the new answer acts once');
    });
  }

  it('names the contact after an uncertain unblock and never reports a block that may already be lifted', async (t) => {
    const dir = tempDir(t);
    const spec = PATHS.confirmUnblockChoice;
    const writes = [];
    const first = boot(dir, writes, { hang: 'write', write: spec.write });
    const pollId = await spec.ask(first);
    first.vote(pollId, spec.answer);
    await until(() => writes.length > 0);
    assert.equal(writes.length, 1, 'the unblock ran before the crash');

    const second = boot(dir, writes);
    await second.vote(pollId, spec.answer);
    assert.match(second.texts[0], /85261112222/);
    assert.match(second.texts[0], /未能確認：解除封鎖/);
    assert.equal(second.polls.length, 0);
    await second.vote(pollId, '保持封鎖');
    assert.equal(writes.length, 1, 'keep changes nothing');
    assert.notEqual(second.texts.at(-1), '保持封鎖。', 'keep does not report a block that may already be lifted');
    assert.match(second.texts.at(-1), /冇再改動/);
  });
});

describe('several choices asked again at once after a restart', () => {
  it('puts each unblock explanation directly above its own poll', async (t) => {
    const dir = tempDir(t);
    const people = [
      { pollId: 'unblock-alice', chatId: '85261110001@c.us', digits: '85261110001', listName: 'Alice' },
      { pollId: 'unblock-bob', chatId: '85261110002@c.us', digits: '85261110002', listName: 'Bob' },
    ];
    const writes = [];
    const first = boot(dir, writes, { hang: 'getChat' });
    for (const person of people) {
      first.queue.add({
        ...person, kind: 'unblock', savedContact: false, renamed: false,
        createdAt: new Date().toISOString(), resolved: false,
      });
      first.vote(person.pollId, '解除封鎖');
    }
    await until(() => false);

    const second = boot(dir, writes);
    await Promise.all(people.map((person) => second.vote(person.pollId, '解除封鎖')));
    assert.equal(writes.length, 0, 'no replayed vote acts');
    const reasks = second.selfChat
      .map((entry, index) => ({ entry, index }))
      .filter(({ entry }) => entry.text && /重新啟動/.test(entry.text));
    assert.equal(reasks.length, people.length, 'each choice is asked again');
    for (const { entry, index } of reasks) {
      const next = second.selfChat[index + 1];
      assert.ok(next && next.poll, 'the new poll follows its explanation directly');
      const asked = second.queue.get(next.poll);
      assert.ok(entry.text.includes(asked.digits), `the explanation above poll ${next.poll} names ${asked.digits}`);
    }
  });
});
