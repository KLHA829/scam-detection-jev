'use strict';

const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { applyReviewChoice, applyUnblockChoice } = require('./operator/apply-review-choice');
const { blockAndRename, unblockContact } = require('./clients/wa-actions');
const { contactNameForBlock } = require('./core/block-policy');
const { createBotContactNames } = require('./store/bot-contact-names');
const { createReviewQueue } = require('./store/review-queue');
const { withDb } = require('./store/db');

function blockRecords(filePath) {
  return withDb(filePath, (db) => db.prepare('SELECT data_json FROM block_log ORDER BY id ASC').all()
    .map((row) => JSON.parse(String(row.data_json))));
}

function loggedBlock(filePath) {
  return blockRecords(filePath).at(-1);
}

for (const [scenario, latest, expectedSaved, expectedRename, opts = {}] of [
  ['a contact saved', { id: '9@c.us', isMyContact: true, name: 'Alice Chan' }, true, false],
  ['a contact named', { id: '9@c.us', isMyContact: false, name: 'Alice Chan' }, true, false],
  ['an unnamed saved contact', { id: '9@c.us', isMyContact: true, name: '' }, true, false],
  ['an unsaved contact', { id: '9@c.us', isMyContact: false, name: '' }, false, true],
  ['a contact with unknown saved status', { id: '9@c.us', isMyContact: undefined, name: '', isMe: false }, false, false],
  ['a user contact named with the block label', { id: '9@c.us', isMyContact: true, name: contactNameForBlock() }, true, false],
  ['a temporary bot contact', { id: '9@c.us', isMyContact: true, name: contactNameForBlock() }, false, true, { botTracked: true }],
  ['a missing contact', null, false, false],
  ['a failed contact lookup', new Error('lookup failed'), false, false],
]) {
  it(`guided block preserves ${scenario} during rename pacing`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guided-rename-race-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const env = { BOT_STATE_DB_PATH: path.join(dir, 'blocks.jsonl') };
    const botContactNames = createBotContactNames();
    if (opts.botTracked && latest && !(latest instanceof Error)) {
      botContactNames.record(latest, '9', latest.name);
    }
    let renamed = false;
    let blocked = false;
    let pauses = 0;
    let contact = { id: '9@c.us', isMyContact: false, name: '' };
    const result = await applyReviewChoice({
      chatId: '9@c.us', digits: '9', contactName: contactNameForBlock(),
    }, 'block', {
      env,
      botContactNames,
      getChat: async () => ({ id: '9@c.us' }),
      getContact: async () => {
        if (contact instanceof Error) throw contact;
        return contact;
      },
      archiveChat: async () => {},
      blockContact: (info) => blockAndRename({
        ...info,
        digits: info.record.digits,
        botContactNames,
        client: {
          canBlockContact: () => true,
          async blockContact() { blocked = true; },
          async saveContactName() { renamed = true; },
        },
        pause: async () => {
          if (++pauses === 2) contact = latest;
        },
      }),
    });
    assert.equal(renamed, expectedRename);
    assert.equal(blocked, true);
    assert.equal(result.blocked, true);
    assert.equal(result.renamed, expectedRename);
    assert.equal(result.savedContact, expectedSaved);
    const logged = loggedBlock(env.BOT_STATE_DB_PATH);
    assert.equal(logged.savedContact, expectedSaved);
    assert.equal(logged.contactName, expectedSaved ? null : contactNameForBlock());
    assert.equal(logged.renamed, expectedRename);
    if (latest instanceof Error) assert.deepEqual(logged.errors, ['rename:lookup failed']);
  });
}

for (const [scenario, live, preserve] of [
  ['saved named contact', { isMyContact: true, name: 'Alice Chan' }, true],
  ['saved unnamed contact', { isMyContact: true, name: '' }, true],
  ['named contact without saved flag', { isMyContact: false, name: 'Alice Chan' }, true],
  ['unsaved unnamed contact', { isMyContact: false, name: '' }, false],
]) {
  it(`guided block preserves live names: ${scenario}`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guided-block-name-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const env = { ...process.env, BOT_STATE_DB_PATH: path.join(dir, 'blocks.jsonl') };
    const calls = [];
    const contact = {
      id: '85290000000@c.us',
      ...live,
    };
    const client = {
      canBlockContact: () => true,
      async blockContact() { calls.push('block'); },
      canUnblockContact: () => true,
      async unblockContact() { calls.push('unblock'); },
      async saveContactName(_phone, name) {
        calls.push('rename');
        contact.name = name;
      },
      async deleteContactName() { calls.push('delete'); },
      async archiveChat() { calls.push('archive'); },
    };
    const chat = { id: '85290000000@c.us' };
    const record = {
      chatId: '85290000000@c.us', digits: '85290000000', savedContact: false,
      contactName: '封鎖·惡意域名',
    };
    const deps = {
      env,
      getChat: async () => chat,
      getContact: async () => contact,
      archiveChat: (row) => client.archiveChat(row),
      blockContact: ({ contactName }) => blockAndRename({
        client, contact, chat, digits: record.digits, contactName,
      }),
    };
    const result = await applyReviewChoice(record, 'block', deps);
    t.diagnostic(JSON.stringify({ scenario, name: contact.name, blocked: result.blocked, renamed: result.renamed }));
    assert.equal(result.blocked, true);
    assert.equal(contact.name, preserve ? live.name : record.contactName);
    assert.equal(result.renamed, !preserve);
    assert.equal(result.savedContact, preserve);
    assert.equal(calls.includes('archive'), true);
    const logged = loggedBlock(env.BOT_STATE_DB_PATH);
    assert.equal(logged.savedContact, preserve);
    assert.equal(logged.contactName, preserve ? null : record.contactName);
    await applyUnblockChoice({ ...record, ...result, blockContactName: record.contactName }, 'unblock', {
      ...deps,
      unblockContact: (info) => unblockContact({ ...info, client }),
    });
    assert.equal(calls.includes('unblock'), true);
    assert.equal(calls.includes('delete'), !preserve);
  });
}

it('guided block does not rename when live contact lookup fails', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guided-block-name-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, BOT_STATE_DB_PATH: path.join(dir, 'blocks.jsonl') };
  let archived = false;
  const result = await applyReviewChoice({ chatId: '1@c.us', savedContact: false }, 'block', {
    env,
    getChat: async () => ({}),
    getContact: async () => { throw new Error('contact unavailable'); },
    blockContact: async () => assert.fail('must not block or rename without contact'),
    archiveChat: async () => { archived = true; },
  });
  assert.equal(result.blocked, false);
  assert.equal(result.renamed, false);
  assert.equal(archived, true);
  const logged = loggedBlock(env.BOT_STATE_DB_PATH);
  assert.deepEqual(logged.errors, ['block:contact unavailable']);
});

it('guided reblocks from two pending polls retain temporary contact cleanup', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guided-reblock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, BOT_STATE_DB_PATH: path.join(dir, 'blocks.jsonl') };
  const queue = createReviewQueue({ filePath: path.join(dir, 'queue.json') });
  const record = {
    chatId: '85290000000@c.us', digits: '85290000000', savedContact: false,
    contactName: contactNameForBlock(),
  };
  for (const pollId of ['first', 'second']) queue.add({ ...record, pollId });
  let blocks = 0;
  let deleted = false;
  const contact = {
    id: '85290000000@c.us',
    isMyContact: false, name: '',
  };
  const client = {
    canBlockContact: () => true,
    async blockContact() { blocks += 1; },
    canUnblockContact: () => true,
    async unblockContact() {},
    async saveContactName(_phone, name) {
      contact.name = name;
      contact.isMyContact = true;
    },
    async deleteContactName() { deleted = true; },
    async archiveChat() {},
  };
  const chat = { id: '85290000000@c.us' };
  const botContactNames = createBotContactNames();
  const deps = {
    env,
    botContactNames,
    getChat: async () => chat,
    getContact: async () => contact,
    archiveChat: (row) => client.archiveChat(row),
    blockContact: (info) => blockAndRename({
      ...info,
      client,
      contact,
      chat,
      digits: record.digits,
      botContactNames,
    }),
    unblockContact: (info) => unblockContact({ ...info, client, botContactNames }),
  };
  const first = await applyReviewChoice(queue.consume('first'), 'block', deps);
  assert.equal(first.renamed, true);
  const second = await applyReviewChoice(queue.consume('second'), 'block', deps);
  const unblocked = await applyUnblockChoice({
    ...record, ...second, blockContactName: record.contactName,
  }, 'unblock', deps);
  t.diagnostic(JSON.stringify({ blocks, savedContact: second.savedContact, renamed: second.renamed, deleted }));
  assert.equal(blocks, 2);
  assert.equal(unblocked.unblocked, true);
  assert.equal(deleted, true);
  assert.equal(second.savedContact, false);
  assert.equal(second.renamed, true);
  const logged = blockRecords(env.BOT_STATE_DB_PATH);
  assert.equal(logged[1].savedContact, false);
  assert.equal(logged[1].contactName, record.contactName);
});

for (const [scenario, rawContact, verifiedContact, expectedSaved] of [
  [
    'unknown saved status (contactsSynced false)',
    { id: '85291234567@c.us', isMyContact: undefined, name: '', isMe: false },
    { id: '85291234567@c.us', isMyContact: undefined, name: '', isMe: false },
    false,
  ],
  [
    'unverified @lid contact',
    { id: '1234567890@lid', isMyContact: false, name: '', isMe: false },
    null,
    false,
  ],
  [
    'user-saved contact literally named with the block label',
    { id: '85291234567@c.us', isMyContact: true, name: contactNameForBlock(), isMe: false },
    { id: '85291234567@c.us', isMyContact: true, name: contactNameForBlock(), isMe: false },
    true,
  ],
]) {
  it(`guided block fails closed on rename for ${scenario}`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guided-unknown-rename-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const env = { BOT_STATE_DB_PATH: path.join(dir, 'blocks.jsonl') };
    const botContactNames = createBotContactNames();
    let blocked = false;
    let renamedTo = null;
    let receivedContactName;
    let canRenameResult;
    const result = await applyReviewChoice({
      chatId: rawContact.id,
      digits: '85291234567',
      contactName: contactNameForBlock(),
    }, 'block', {
      env,
      botContactNames,
      getChat: async () => ({ id: rawContact.id }),
      getContact: async () => rawContact,
      refreshContact: async () => verifiedContact,
      archiveChat: async () => {},
      blockContact: async (info) => {
        receivedContactName = info.contactName;
        canRenameResult = await info.canRenameContact();
        return blockAndRename({
          ...info,
          digits: info.record.digits,
          botContactNames,
          client: {
            canBlockContact: () => true,
            async blockContact() { blocked = true; },
            async saveContactName(_phone, name) { renamedTo = name; },
          },
        });
      },
    });
    assert.equal(blocked, true);
    assert.equal(result.blocked, true);
    assert.equal(result.renamed, false);
    assert.equal(renamedTo, null);
    assert.equal(receivedContactName, null);
    assert.equal(canRenameResult, false);
    assert.equal(result.savedContact, expectedSaved);
    const logged = loggedBlock(env.BOT_STATE_DB_PATH);
    assert.equal(logged.savedContact, expectedSaved);
    assert.equal(logged.contactName, null);
    assert.equal(logged.renamed, false);
  });
}
