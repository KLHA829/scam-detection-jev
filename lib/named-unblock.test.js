'use strict';

const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { appendBlockRecord } = require('./store/block-log');
const { createReviewQueue } = require('./store/review-queue');
const { handleSelfMessage, handleVoteUpdate } = require('./operator/handlers');
const { BOT_PREFIX } = require('./core/bot-message');
const { MORE_MENU_OPTION } = require('./core/review-prompt');

const owner = '85260000000@c.us';
const family = { pushName: '阿女', digits: '85261110002', chatId: '85261110002@c.us' };
const clinic = { pushName: '診所', digits: '85262220001', chatId: '85262220001@c.us' };

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'named-unblock-'));
  const previous = process.env.BOT_STATE_DB_PATH;
  process.env.BOT_STATE_DB_PATH = path.join(dir, 'blocks.jsonl');
  t.after(() => {
    if (previous == null) delete process.env.BOT_STATE_DB_PATH;
    else process.env.BOT_STATE_DB_PATH = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const block = (row) => appendBlockRecord({ ...row, accountId: owner, blocked: true });
  const polls = [];
  const texts = [];
  const writes = [];
  const transport = {
    getSelfWid: () => owner,
    isSelfChatId: (id) => id === owner,
    getChat: async (id) => ({ id }),
    getChatContact: async ({ id }) => ({ id, isMyContact: false }),
    unblockContact: async ({ id }) => writes.push(id),
    sendText: async (_, text) => texts.push(text),
    sendPoll: async (_, poll) => {
      const id = `poll-${polls.length}`;
      polls.push({ ...poll, id });
      return { id };
    },
  };
  const queue = createReviewQueue({ filePath: path.join(dir, 'review.json') });
  queue.setAccount(owner);
  const pacer = { exclusive: (fn) => fn(), pause: async () => {} };
  const deps = { transport, operator: {}, reviewQueue: queue, pacer };
  const type = (body, quotedId) => handleSelfMessage({
    body, type: 'chat', fromMe: true, getChat: async () => ({ id: owner }),
    hasQuotedMsg: quotedId !== undefined, getQuotedMessageId: async () => quotedId,
  }, deps);
  const vote = (answer, id = polls.at(-1).id) => handleVoteUpdate({
    voter: owner, selectedOptions: [answer], parentMessageId: id,
  }, deps);
  return { block, type, vote, polls, texts, writes, pacer, transport, queue };
}

it('解除 １ opens a picker instead of selecting the number ending in 1', async (t) => {
  const { block, type, vote, polls, texts, writes } = setup(t);
  block(family);
  block(clinic);
  await type('最近封鎖');
  assert.doesNotMatch(texts.at(-1), /^\d+\./m);
  await type('解除 １');
  assert.deepEqual(polls[0].options, ['診所 · 85262220001', '阿女 · 85261110002', '唔使喇']);
  await vote('阿女 · 85261110002');
  assert.deepEqual(writes, []);
  assert.equal(polls[1].name, `${BOT_PREFIX}要唔要解除封鎖 阿女（85261110002）？`);
  assert.deepEqual(polls[1].options, ['保持封鎖', '解除封鎖']);
  await vote('解除封鎖');
  assert.deepEqual(writes, [family.chatId]);
  assert.match(texts.at(-1), /阿女 · 85261110002\n已解除封鎖/);
});

it('accepts international 00 prefixes only on the full number and preserves 00 suffix searches', async (t) => {
  const { block, type, polls, writes } = setup(t);
  block(family);
  await type('解除 9985261110002');
  assert.equal(polls.length, 0);
  await type('解除 ００８５２ ６１１１ ０００２');
  assert.match(polls.at(-1).name, /阿女（85261110002）/);
  assert.deepEqual(writes, []);
});

it('searches without acting and never treats a reply to a stale or missing quote as a command', async (t) => {
  const { block, type, vote, polls, texts, writes } = setup(t);
  block(family);
  block({ pushName: '阿女', digits: '85263330002', chatId: '85263330002@c.us' });
  await type('解除 0002');
  assert.match(texts.at(-1), /阿女 · 85263330002\n阿女 · 85261110002/);
  await type('解除 85261110002', 'stale');
  await type('解除', null);
  assert.equal(polls.length, 0);
  await type('解除 85261110002');
  assert.match(polls.at(-1).name, /阿女（85261110002）/);
  await vote('保持封鎖');
  assert.deepEqual(writes, []);
});

for (const when of ['after selection', 'during pacing']) {
  it(`a replacement block ${when} invalidates the old confirmation even without timestamps`, async (t) => {
    const { block, type, vote, texts, writes, pacer } = setup(t);
    block(family);
    await type('解除 85261110002');
    if (when === 'after selection') block(family);
    else pacer.pause = async () => block(family);
    await vote('解除封鎖');
    assert.deepEqual(writes, []);
    assert.match(texts.at(-1), /過時，冇改動/);
  });
}

it('rejects a changed phone mapping or contact after selection', async (t) => {
  const { block, type, vote, transport, writes } = setup(t);
  block(family);
  await type('解除 85261110002');
  transport.getChatContact = async () => ({ id: clinic.chatId });
  await vote('解除封鎖');
  assert.deepEqual(writes, []);
});

it('the undo offered after a guided block uses the name saved since the original review', async (t) => {
  const { vote, queue, transport, texts, polls, writes } = setup(t);
  queue.add({ ...family, listName: '舊名', pollId: 'review', savedContact: false, resolved: false });
  const contact = { id: family.chatId, isMyContact: true, name: '陳太' };
  transport.getChatContact = transport.getContact = async () => contact;
  transport.blockContact = async () => { contact.isBlocked = true; };
  transport.archiveChat = async () => {};
  await vote('封鎖同收埋對話', 'review');
  assert.match(texts.at(-1), /陳太/);
  assert.match(polls.at(-1).name, /陳太（85261110002）/);
  await vote('解除封鎖');
  assert.deepEqual(writes, [family.chatId]);
});

it('uses the saved name at confirmation and refuses a later name change', async (t) => {
  const { block, type, vote, transport, polls, writes } = setup(t);
  block(family);
  const contact = { id: family.chatId, isMyContact: true, name: '陳太' };
  transport.getContact = async () => contact;
  transport.getChatContact = async () => contact;
  await type('解除 85261110002');
  assert.match(polls.at(-1).name, /陳太（85261110002）/);
  contact.name = '李太';
  await vote('解除封鎖');
  assert.deepEqual(writes, []);
});

it('typed 保持 sends a fresh follow-up menu poll that still accepts taps', async (t) => {
  const { block, type, vote, polls, texts, writes } = setup(t);
  block(family);
  await type('解除 85261110002');
  assert.deepEqual(polls.at(-1).options, ['保持封鎖', '解除封鎖']);
  await type('保持');
  assert.deepEqual(writes, []);
  assert.match(texts.at(-1), /保持封鎖/);
  assert.equal(polls.at(-1).name, `${BOT_PREFIX}仲想做啲乜？撳一個就得`);
  const menuPoll = polls.at(-1).id;
  const moreBefore = polls.length;
  await vote(MORE_MENU_OPTION.label, menuPoll);
  assert.equal(polls.length, moreBefore + 1, 'fresh follow-up menu poll opens 更多功能');
  const morePoll = polls.at(-1).id;
  const before = polls.length;
  await vote('點用', morePoll);
  assert.equal(polls.length, before + 1, 'fresh follow-up menu poll must not be reported as expired');
  assert.doesNotMatch(texts.join('\n'), /選單已經過期/);
  assert.match(texts.at(-1), /撳問卷就得/);
});

it('a failed confirmation cannot unblock, and an unresolved linked id never appears as a phone', async (t) => {
  const { block, type, transport, queue, texts, writes } = setup(t);
  block({ chatId: '7777777777@lid', pushName: '未核實' });
  await type('最近封鎖');
  await type('解除');
  assert.doesNotMatch(texts.join('\n'), /7777777777/);
  block(family);
  transport.sendPoll = async () => { throw new Error('offline'); };
  await type('解除 85261110002');
  assert.match(texts.at(-1), /出唔到確認問卷/);
  assert.equal(queue.findOpenUnblock().length, 0);
  assert.deepEqual(writes, []);
});
