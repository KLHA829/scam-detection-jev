'use strict';

const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setImmediate: tick } = require('node:timers/promises');

const { attachHandlers } = require('../whatsapp-bot');
const { createStubJevlikeClient } = require('../stub-jevlike');
const { llmChatResponse } = require('../test/support/test-llm');
const { createMockTransport } = require('../test/support/mock-transport');
const { createReviewQueue } = require('./store/review-queue');
const { createOperatorState } = require('./store/operator-mode');
const { createActionPacer } = require('./core/action-pacer');
const { appendBlockRecord, readRecentBlockRecords } = require('./store/block-log');
const { loadRecentBlocksForCommands } = require('./operator/commands');
const { openStateDb, withDb } = require('./store/db');

const OWNER = '85299990000@c.us';
const OTHER = '85290009999@c.us';
const CHAT = '85261112222@c.us';
const NAME = '陳醫生診所';
const LABEL = '封鎖·可疑';
const BLOCK = ['blockContact', 'saveContactName', 'muteChat', 'archiveChat'];
const UNBLOCK = ['unblockContact', 'deleteContactName', 'unmuteChat'];
const person = { chatId: CHAT, digits: '85261112222', listName: NAME, contactName: LABEL, savedContact: false };
const hang = () => new Promise(() => {});

function scenario(t, choice = 'block') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guided-interrupt-'));
  const filePath = path.join(dir, 'review.json');
  const env = { WA_ACTION_GAP_MS: '0', OPERATOR_MODE: 'guided', BOT_STATE_DB_PATH: path.join(dir, 'history.jsonl') };
  const db = openStateDb(filePath);
  t.after(() => {
    try { db.close(); } catch { /* best-effort close */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let queueWriteFailure = false;
  const realTransaction = db.transaction.bind(db);
  db.transaction = (fn) => {
    if (queueWriteFailure) {
      throw Object.assign(new Error('EBUSY: injected queue write failure'), { code: 'EBUSY' });
    }
    return realTransaction(fn);
  };
  const setStorageFailing = (value) => { queueWriteFailure = Boolean(value); };
  const writes = [];
  const sent = [];
  const attempts = [];
  const undoing = choice === 'unblock';
  const state = { blocked: undoing, label: undoing ? LABEL : '', muted: undoing, archived: undoing };
  if (undoing) {
    appendBlockRecord({ ...person, accountId: OWNER, blockId: 'old', blocked: true, renamed: true }, env.BOT_STATE_DB_PATH);
  }
  const initial = createReviewQueue({ stateDb: db });
  for (const pollId of ['card', 'sibling']) {
    initial.add({
      ...person, pollId, resolved: false,
      ...(undoing
        ? { kind: 'unblock', blockId: 'old', renamed: true }
        : { messageId: 'source', ...(pollId === 'sibling' ? { reminderOf: 'card' } : {}) }),
    });
  }
  const disk = () => {
    const rows = db.prepare('SELECT poll_id, data_json FROM review_items ORDER BY rowid ASC').all();
    return Object.fromEntries(rows.map((row) => [String(row.poll_id), JSON.parse(String(row.data_json))]));
  };
  const voteLabel = { archive: '只封存', block: '封鎖並封存', unblock: '解除封鎖' }[choice];
  const history = () => readRecentBlockRecords(20, env.BOT_STATE_DB_PATH);
  let sequence = 0;

  async function boot(options = {}) {
    const queue = createReviewQueue({ stateDb: db });
    const pacer = createActionPacer({ env });
    const writesAtBoot = writes.length;
    const messages = [];
    function delivered(to, content) {
      const id = 'delivery-' + ++sequence;
      const delivery = { to, content, id };
      sent.push(delivery);
      messages.push(delivery);
      return { id };
    }
    async function change(method) {
      writes.push(method);
      const persisted = Object.values(disk()).find((row) => row.guidedAction?.effects[method] === 'attempted');
      attempts.push({ owner: persisted?.accountId, intent: persisted?.guidedAction?.choice, method });
      if (method === 'blockContact') state.blocked = true;
      if (method === 'unblockContact') state.blocked = false;
      if (method === 'saveContactName') state.label = LABEL;
      if (method === 'deleteContactName') state.label = '';
      if (method === 'muteChat') state.muted = true;
      if (method === 'unmuteChat') state.muted = false;
      if (method === 'archiveChat') state.archived = true;
      if (options.during === method) return hang();
      if (options.drop === method) throw new Error('response lost');
      if (options.loseSave === method) setStorageFailing(true);
      if (options.switchAt === method) {
        client.setSelfWid(OTHER);
        await client.emit('ready');
      }
      return true;
    }
    pacer.pause = async () => {
      const count = writes.length - writesAtBoot;
      if (options.before === count) return hang();
      if (options.stopStorage === count) setStorageFailing(true);
    };
    const client = createMockTransport({
      selfWid: options.owner || OWNER,
      getChatContact: async () => ({ id: CHAT, number: person.digits, isMyContact: Boolean(state.label), name: state.label }),
      ...Object.fromEntries([...BLOCK, ...UNBLOCK].map((method) => [method, () => change(method)])),
      async sendText(to, text) {
        if (options.hangReceipt) return hang();
        if (options.failReceipt) throw new Error('receipt unavailable');
        return delivered(to, text);
      },
      async sendPoll(to, poll) {
        if (options.failPoll) throw new Error('send unavailable');
        if (options.hangPoll) return hang();
        if (options.losePollSave) setStorageFailing(true);
        return delivered(to, poll);
      },
    });
    attachHandlers(client, {
      env, pacer, reviewQueue: queue,
      maskClient: createStubJevlikeClient(),
      llmReview: { enabled: true, apiUrl: 'http://model.invalid/v1', fetchImpl: llmChatResponse({ action: 'no_action' }) },
      operator: createOperatorState({ env, filePath: path.join(dir, 'operator.json') }),
    });
    await client.emit('ready');
    await tick();
    const vote = (id = 'card', answer = voteLabel) => client.emit('vote_update', {
      parentMessageId: id, selectedOptions: [answer], voter: client.getSelfWid(),
    });
    return {
      client, queue, messages, vote,
      texts: () => messages.filter((m) => typeof m.content === 'string').map((m) => m.content),
      undo: () => messages.find((m) => m.content.name?.includes('解除封鎖')),
    };
  }

  return { state, writes, attempts, sent, boot, history, disk, filePath, env, setStorageFailing };
}

for (const [choice, methods] of [['block', BLOCK], ['unblock', UNBLOCK], ['archive', ['archiveChat']]]) {
  for (const [index, method] of methods.entries()) {
    for (const boundary of ['during', 'confirmed', 'drop']) {
      it(`${choice} · ${boundary} ${method} across two restarts only recovers delivery`, async (t) => {
        const h = scenario(t, choice);
        const first = await h.boot(boundary === 'confirmed'
          ? (index + 1 === methods.length ? { hangReceipt: true } : { before: index + 1 })
          : { [boundary]: method });
        const running = first.vote();
        if (boundary === 'drop') await running;
        else await tick();
        const expected = methods.slice(0, index + 1);
        assert.deepEqual(h.writes, expected);
        assert.deepEqual(h.attempts, expected.map((name) => ({ owner: OWNER, intent: choice, method: name })));
        const action = h.disk().card.guidedAction;
        assert.equal(action.accountId, OWNER);
        assert.equal(action.effects[method], { during: 'attempted', drop: 'uncertain', confirmed: 'confirmed' }[boundary]);
        for (const done of methods.slice(0, index)) assert.equal(action.effects[done], 'confirmed');
        if (choice === 'block' && method === 'blockContact' && boundary === 'confirmed') {
          assert.deepEqual(h.history(), [], 'killed during pacing before the block log');
        }

        const second = await h.boot();
        const delivered = boundary === 'drop' ? first : second;
        assert.ok(delivered.texts().some((text) => text.includes(NAME) && text.includes(person.digits)), 'named receipt');
        if (boundary !== 'confirmed') assert.match(delivered.texts()[0], /未能確認/);
        assert.equal(second.queue.get('card').resolved, true);
        assert.equal(second.queue.get('sibling').resolved, true);
        assert.equal(second.queue.get('sibling').claimed, undefined);
        assert.deepEqual(second.queue.findOpenReview(), []);
        assert.equal(second.queue.pendingActions(OWNER).length, 0);
        assert.equal(second.queue.findOpenUnblock().length, choice === 'block' ? 1 : 0);
        if (choice === 'block') {
          assert.match(delivered.undo().content.name, /陳醫生診所（85261112222）/);
          assert.equal(delivered.undo().content.options[0], '保持封鎖');
          assert.equal(h.history().length, 1);
          assert.equal(h.history()[0].blockId, action.id);
          assert.equal(h.history()[0].blocked, action.effects.blockContact === 'confirmed');
        }
        if (choice === 'unblock') {
          assert.deepEqual(loadRecentBlocksForCommands(h.env, 20, { accountId: OWNER }), []);
          assert.equal(h.history().at(-1).unblocked, action.effects.unblockContact === 'confirmed');
        }

        const third = await h.boot();
        assert.deepEqual(third.messages, [], 'no duplicate receipt or poll');
        await third.vote();
        await third.vote('sibling', choice === 'unblock' ? '保持封鎖' : '唔處理');
        assert.deepEqual(h.writes, expected);
        assert.doesNotMatch(third.texts().join(' '), /我冇封鎖|保持封鎖。|做唔到，冇改動/);
        if (choice === 'block') {
          await third.vote(delivered.undo().id, '解除封鎖');
          assert.equal(h.state.blocked, false);
          assert.equal(h.writes.filter((name) => name === 'unblockContact').length, 1);
        }
      });
    }
  }
}

it('reports partial progress on both duplicate votes and quoted replies before an archive completes', async (t) => {
  const h = scenario(t);
  const first = await h.boot({ during: 'archiveChat' });
  void first.vote();
  await tick();
  await first.vote('sibling');
  await first.client.emit('message_create', {
    fromMe: true, type: 'chat', body: '唔處理', hasQuotedMsg: true,
    getChat: async () => ({ id: OWNER }), getQuotedMessageId: async () => 'card',
  });
  assert.equal(first.texts().length, 2);
  for (const text of first.texts()) {
    assert.match(text, /處理緊/);
    assert.match(text, /已完成：封鎖/);
    assert.doesNotMatch(text, /已經處理咗|收埋對話/);
  }
  assert.deepEqual(h.writes, BLOCK);
});

for (const method of BLOCK) {
  it(`holds the receipt for the verified owner after a switch during ${method}`, async (t) => {
    const h = scenario(t);
    const first = await h.boot({ switchAt: method });
    await first.vote();
    assert.deepEqual(h.writes, BLOCK.slice(0, BLOCK.indexOf(method) + 1));
    await first.vote('sibling');
    const foreign = await h.boot({ owner: OTHER });
    await foreign.vote();
    assert.deepEqual(h.sent, []);
    const returned = await h.boot();
    assert.match(returned.undo().content.name, /陳醫生診所/);
    assert.ok(h.sent.every(({ to }) => to === OWNER));
  });
}

it('retries a lost receipt and a failed undo offer independently', async (t) => {
  for (const failure of ['failReceipt', 'failPoll', 'hangPoll']) {
    const h = scenario(t);
    const first = await h.boot({ [failure]: true });
    const running = first.vote();
    if (failure === 'hangPoll') await tick();
    else await running;
    assert.equal(first.queue.pendingActions(OWNER).length, 1);
    const second = await h.boot();
    assert.equal(second.queue.pendingActions(OWNER).length, 0);
    assert.equal(second.queue.findOpenUnblock().length, 1);
    assert.equal(h.sent.length, 2, 'one receipt and one named undo');
    assert.deepEqual(h.writes, BLOCK);
    assert.equal(h.history().length, 1);
  }
});

it('never dispatches without the attempt checkpoint and can retry a pre-dispatch failure', async (t) => {
  const h = scenario(t);
  const first = await h.boot({ stopStorage: 0 });
  await first.vote();
  assert.deepEqual(h.writes, []);
  assert.equal(first.queue.get('card').resolved, false);
  h.setStorageFailing(false);
  assert.equal(first.queue.get('card').resolved, false);
  const second = await h.boot();
  await second.vote('sibling');
  assert.deepEqual(h.writes, BLOCK);
});

for (const [choice, methods] of [['block', BLOCK], ['unblock', UNBLOCK], ['archive', ['archiveChat']]]) {
  for (const [index, method] of methods.entries()) {
    it(`a failed confirmation save after ${choice} step ${method} preserves the durable attempt`, async (t) => {
      const h = scenario(t, choice);
      const first = await h.boot({ loseSave: method });
      await first.vote();
      const expected = methods.slice(0, index + 1);
      assert.deepEqual(h.writes, expected);
      assert.equal(h.disk().card.guidedAction.effects[method], 'attempted');
      h.setStorageFailing(false);
      const second = await h.boot();
      assert.equal(Boolean(second.undo()), choice === 'block');
      assert.equal(h.history().length, { block: 1, unblock: 2, archive: 0 }[choice]);
      await second.vote();
      assert.deepEqual(h.writes, expected);
    });
  }
}

it('replaces an undo whose registration was interrupted without acting on the dead poll', async (t) => {
  const h = scenario(t);
  const first = await h.boot({ losePollSave: true });
  await first.vote();
  assert.ok(first.undo());
  assert.equal(h.disk().card.claimed, true);
  h.setStorageFailing(false);
  const second = await h.boot();
  assert.notEqual(second.undo().id, first.undo().id);
  await second.vote(first.undo().id, '解除封鎖');
  assert.deepEqual(h.writes, BLOCK);
  await second.vote(second.undo().id, '解除封鎖');
  assert.deepEqual(h.writes, [...BLOCK, ...UNBLOCK]);
});

it('does not disclose a legacy unowned claim to the account now linked', async (t) => {
  const h = scenario(t);
  const queue = createReviewQueue({ filePath: h.filePath });
  queue.consume('card');
  const current = await h.boot({ owner: OTHER });
  await current.vote();
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.writes, []);
});

it('an undispatched question can be declined after restart without claiming the contact was untouched', async (t) => {
  const h = scenario(t);
  const first = await h.boot({ before: 0 });
  void first.vote();
  await tick();
  const second = await h.boot();
  const replacement = second.messages.find(({ content }) => content.options?.includes('唔處理'));
  assert.ok(replacement);
  await second.vote(replacement.id, '唔處理');
  assert.match(second.texts().at(-1), /冇再改動/);
  assert.doesNotMatch(second.texts().at(-1), /我冇封鎖/);
  assert.deepEqual(h.writes, []);
});

it('leaves the owner’s mute alone if a guided block never confirmed a mute', async (t) => {
  for (const boundary of [{ before: 1 }]) {
    for (const viaHistory of [false, true]) {
      const h = scenario(t);
      h.state.muted = true;
      const first = await h.boot(boundary);
      void first.vote();
      await tick();
      const second = await h.boot();
      let undo = second.undo();
      if (viaHistory) {
        await second.vote(undo.id, '保持封鎖');
        await second.client.emit('message_create', {
          fromMe: true, type: 'chat', body: '解除 ' + person.digits,
          getChat: async () => ({ id: OWNER }),
        });
        undo = second.messages.at(-1);
        assert.match(undo.content.name, /解除封鎖.*陳醫生診所/);
      }
      await second.vote(undo.id, '解除封鎖');
      assert.equal(h.state.blocked, false);
      assert.equal(h.state.muted, true);
      assert.equal(h.writes.includes('unmuteChat'), false);
    }
  }
});

it('unmutes on undo when WhatsApp may have applied the guided mute', async (t) => {
  for (const failure of ['during', 'drop']) {
    const h = scenario(t);
    const first = await h.boot({ [failure]: 'muteChat' });
    const action = first.vote();
    if (failure === 'drop') await action;
    else await tick();
    assert.equal(h.state.muted, true);
    const second = await h.boot();
    const undo = first.undo() || second.undo();
    await second.vote(undo.id, '解除封鎖');
    assert.equal(h.state.blocked, false);
    assert.equal(h.state.muted, false);
    assert.ok(h.writes.includes('unmuteChat'));
  }
});

it('checks the live label on undo after losing the rename reply', async (t) => {
  for (const failure of ['during', 'drop']) {
    for (const name of [LABEL, '家人診所']) {
      const h = scenario(t);
      const first = await h.boot({ [failure]: 'saveContactName' });
      const action = first.vote();
      if (failure === 'drop') await action;
      else await tick();
      assert.equal(h.state.label, LABEL);
      h.state.label = name;
      const second = await h.boot();
      const undo = first.undo() || second.undo();
      assert.equal(h.history()[0].contactName, LABEL);
      assert.equal(h.history()[0].renamed, undefined);
      await second.vote(undo.id, '解除封鎖');
      assert.equal(h.state.label, name === LABEL ? '' : name);
      assert.equal(h.writes.includes('deleteContactName'), name === LABEL);
      if (name === LABEL) assert.equal(h.state.blocked, false);
    }
  }
});

it('keeps a recovered undo usable after a torn history line', async (t) => {
  const h = scenario(t);
  const first = await h.boot({ before: 1 });
  void first.vote();
  await tick();
  const prior = { accountId: OWNER, chatId: 'other@c.us', blocked: true };
  appendBlockRecord(prior, h.env.BOT_STATE_DB_PATH);
  withDb(h.env.BOT_STATE_DB_PATH, (db) => {
    db.prepare('INSERT INTO block_log (account_id, chat_id, at_ms, active, data_json) VALUES (?, ?, ?, ?, ?)')
      .run(null, null, null, 0, '{"blocked":tr');
  });
  const second = await h.boot();
  assert.equal(h.history().length, 2);
  assert.deepEqual(h.history()[0], prior);
  assert.equal(h.history()[1].blockId, second.queue.get(second.undo().id).blockId);
  await second.vote(second.undo().id, '解除封鎖');
  assert.equal(h.state.blocked, false);
  assert.equal(h.history().at(-1).unblocked, true);
});

it('a named undo still works during a history append outage and an older block never revives afterwards', async (t) => {
  const h = scenario(t);
  const open = fs.openSync;
  const outage = t.mock.method(fs, 'openSync', (file, ...args) => {
    if (typeof file === 'string' && path.resolve(file) === path.resolve(h.env.BOT_STATE_DB_PATH)) {
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    }
    return open(file, ...args);
  });
  const first = await h.boot();
  await first.vote();
  assert.match(first.undo().content.name, /陳醫生診所/);
  assert.equal(first.queue.pendingActions(OWNER).length, 1);
  const second = await h.boot();
  assert.deepEqual(second.messages, []);
  await second.vote(first.undo().id, '解除封鎖');
  assert.deepEqual(h.writes, [...BLOCK, ...UNBLOCK]);
  assert.deepEqual(h.history(), []);
  outage.mock.restore();
  const third = await h.boot();
  assert.deepEqual(third.queue.pendingActions(OWNER), []);
  assert.deepEqual(third.queue.findOpenUnblock(), []);
  assert.equal(h.history().at(-1).unblocked, true);
  assert.deepEqual(loadRecentBlocksForCommands(h.env, 20, { accountId: OWNER }), []);
  await third.vote(first.undo().id, '解除封鎖');
  assert.deepEqual(h.writes, [...BLOCK, ...UNBLOCK]);
});

for (const failure of ['write', 'fsync']) {
  it(`a named undo still works during a history append ${failure} outage and an older block never revives afterwards`, async (t) => {
    const h = scenario(t);
    const code = failure === 'write' ? 'ENOSPC' : 'EIO';
    const open = fs.openSync;
    const openMock = t.mock.method(fs, 'openSync', (file, ...args) => {
      if (typeof file === 'string' && path.resolve(file) === path.resolve(h.env.BOT_STATE_DB_PATH)) {
        throw Object.assign(new Error('disk full'), { code });
      }
      return open(file, ...args);
    });
    const first = await h.boot();
    await first.vote();
    assert.match(first.undo().content.name, /陳醫生診所/);
    assert.equal(first.queue.pendingActions(OWNER).length, 1);
    const second = await h.boot();
    assert.deepEqual(second.messages, []);
    await second.vote(first.undo().id, '解除封鎖');
    assert.deepEqual(h.writes, [...BLOCK, ...UNBLOCK]);
    openMock.mock.restore();
    const third = await h.boot();
    assert.deepEqual(third.queue.pendingActions(OWNER), []);
    assert.deepEqual(third.queue.findOpenUnblock(), []);
    assert.equal(h.history().at(-1).unblocked, true);
    assert.deepEqual(loadRecentBlocksForCommands(h.env, 20, { accountId: OWNER }), []);
    await third.vote(first.undo().id, '解除封鎖');
    assert.deepEqual(h.writes, [...BLOCK, ...UNBLOCK]);
  });
}

it('an undo before a delayed receipt supersedes the stale block confirmation', async (t) => {
  const h = scenario(t);
  const first = await h.boot({ failReceipt: true });
  await first.vote();
  await first.vote(first.undo().id, '解除封鎖');
  const second = await h.boot();
  assert.match(second.texts()[0], /新嘅處理紀錄/);
  assert.doesNotMatch(second.texts().join(' '), /已封鎖同收埋/);
  assert.equal(second.undo(), undefined);
  assert.deepEqual(h.writes, [...BLOCK, ...UNBLOCK]);
});

it('preserves a saved name observed during the block when the app stops before the block log', async (t) => {
  const h = scenario(t);
  const saved = '家人診所';
  h.state.label = saved;
  const first = await h.boot({ before: 1 });
  void first.vote();
  await tick();
  const second = await h.boot();
  assert.match(second.undo().content.name, /家人診所/);
  await second.vote(second.undo().id, '解除封鎖');
  assert.equal(h.state.label, saved);
  assert.equal(h.state.blocked, false);
  assert.ok(!h.writes.includes('deleteContactName'));
});
