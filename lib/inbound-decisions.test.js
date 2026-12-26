'use strict';

const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setImmediate: tick } = require('node:timers/promises');
const { createActionPacer } = require('./core/action-pacer');
const { createBotContactNames } = require('./store/bot-contact-names');
const { createInboundDecisions } = require('./store/inbound-decisions');
const { createOperatorState } = require('./store/operator-mode');
const { createReviewQueue } = require('./store/review-queue');
const { createUserRestoredChats } = require('./store/user-restored-chats');
const { readRecentBlockRecords, appendBlockRecord } = require('./store/block-log');
const { withDb } = require('./store/db');
const { createMockTransport, makeMockMessage } = require('../test/support/mock-transport');
const { createStubJevlikeClient } = require('../stub-jevlike');
const { llmChatResponse } = require('../test/support/test-llm');

const OWNER = '85290000000@c.us';
const CLINIC = '85260001111@c.us';
const LINK = 'https://malicious-block-test.invalid/visit';
const BLOCK = ['blockContact', 'saveContactName', 'muteChat', 'archiveChat'];
const SCAM = { action: 'archive', confidence: 0.95, strong: true };
const PITCH = { action: 'no_action', pitch: true, confidence: 0.9 };
const CLEAN = { action: 'no_action', pitch: false, confidence: 0.95 };

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inbound-replay-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'decisions.json');
  const env = { LLM_REVIEW_COOLDOWN_MS: '0', BOT_STATE_DB_PATH: path.join(dir, 'blocks.jsonl'), PITCH_LABEL_ENABLED: 'true' };
  const writes = [];
  const texts = [];
  const contacts = new Map();
  let pollId = 0;
  let verdict = SCAM;
  const state = {
    file, writes, texts, contacts, env,
    history: () => readRecentBlockRecords(20, env.BOT_STATE_DB_PATH),
    disk: () => withDb(file, (db) => {
      const completed = db.prepare('SELECT key FROM inbound_completed ORDER BY seq ASC').all()
        .map((row) => String(row.key));
      const pending = db.prepare('SELECT data_json FROM inbound_pending ORDER BY rowid ASC').all()
        .map((row) => JSON.parse(String(row.data_json)));
      const offered = db.prepare('SELECT key, poll_id FROM inbound_offered ORDER BY seq ASC').all()
        .map((row) => [String(row.key), String(row.poll_id)]);
      const revisions = db.prepare('SELECT source, key FROM inbound_revisions ORDER BY seq ASC').all()
        .map((row) => [String(row.source), String(row.key)]);
      return { version: 1, completed, pending, offered, revisions };
    }),
  };

  async function boot({ owner = OWNER, mode = 'auto', overrides = {} } = {}) {
    // A stopped process takes its in-memory chat locks with it.
    delete require.cache[require.resolve('./pipeline/handle-incoming')];
    delete require.cache[require.resolve('./operator/bot-message-handler')];
    delete require.cache[require.resolve('./operator/bot-session')];
    delete require.cache[require.resolve('../whatsapp-bot')];
    const { attachHandlers } = require('../whatsapp-bot');
    const pacer = createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } });
    const queue = createReviewQueue({ filePath: path.join(dir, 'queue.json') });
    const restored = createUserRestoredChats({ filePath: path.join(dir, 'restored.json') });
    const transport = createMockTransport({
      selfWid: owner,
      inboundDecisionPath: file,
      async sendText(to, text) {
        assert.equal(to, owner);
        texts.push(text);
        return { id: 'text-' + texts.length };
      },
      async sendPoll() { return { id: 'poll-' + ++pollId }; },
      async blockContact() { writes.push('blockContact'); },
      async muteChat() { writes.push('muteChat'); return true; },
      async archiveChat() { writes.push('archiveChat'); },
      async saveContactName(phone, name) {
        writes.push('saveContactName');
        Object.assign(contacts.get(phone + '@c.us'), { name, isMyContact: true });
      },
      async deleteContactName(phone) {
        writes.push('deleteContactName');
        Object.assign(contacts.get(phone + '@c.us'), { name: '', isMyContact: false });
      },
      ...overrides,
    });
    attachHandlers(transport, {
      env, pacer, reviewQueue: queue, llmCooldownStore: new Map(), userRestoredChats: restored,
      maskClient: createStubJevlikeClient(),
      llmReview: { enabled: true, apiUrl: 'http://llm.test/v1', fetchImpl: () => llmChatResponse(verdict)() },
      operator: createOperatorState({ env: { OPERATOR_MODE: mode }, filePath: path.join(dir, 'mode.json') }),
      botContactNames: createBotContactNames({ filePath: path.join(dir, 'names.json') }),
    });
    await transport.emit('ready');
    await tick();
    function message(id = 'source', body = LINK, from = CLINIC) {
      if (!contacts.has(from)) contacts.set(from, { id: from, isMyContact: false, pushname: 'Clinic' });
      return makeMockMessage({ id, from, body, contact: contacts.get(from), notifyName: 'Clinic' });
    }
    return {
      transport, pacer, queue, restored,
      receive: (...args) => transport.emit('message', message(...args)),
      edit: (id, body, previous, editId) => transport.emit('message_edit', { ...message(id, body), editId }, body, previous),
    };
  }
  return { ...state, boot, setVerdict(value) { verdict = value; } };
}

it('does not consume an inbound revision before its first actual write', async (t) => {
  const h = fixture(t);
  const first = await h.boot();
  let stopped = false;
  first.pacer.pause = () => { stopped = true; return new Promise(() => {}); };
  void first.receive();
  await tick();
  assert.equal(stopped, true);
  assert.deepEqual(h.writes, []);
  await (await h.boot()).receive();
  assert.deepEqual(h.writes, BLOCK);
});

for (const [index, method] of BLOCK.entries()) {
  it(`keeps an interrupted ${method} visible without replaying any part of the block`, async (t) => {
    const h = fixture(t);
    const first = await h.boot({
      overrides: { [method]() { h.writes.push(method); return new Promise(() => {}); } },
    });
    void first.receive();
    await tick();
    const before = BLOCK.slice(0, index + 1);
    assert.deepEqual(h.writes, before);
    assert.equal(h.disk().pending[0].attempting, method);
    assert.deepEqual(h.disk().pending[0].confirmed, before.slice(0, -1));
    assert.doesNotMatch(JSON.stringify(h.disk()), /malicious-block-test|visit/);

    // Even a ready event on a shared device must leave the first account's recovery alone.
    await h.boot({ owner: '85291111111@c.us' });
    assert.deepEqual(h.texts, []);
    const second = await h.boot();
    await second.receive();
    assert.equal(h.texts.length, 1);
    assert.match(h.texts[0], /Clinic.*85260001111/);
    assert.match(h.texts[0], /未能確認/);
    assert.equal(second.queue.findOpenUnblock().length, 1);
    assert.equal(h.history().length, index === 0 ? 0 : 1, 'only a confirmed block goes in history');
    await (await h.boot()).receive();
    assert.deepEqual(h.writes, before);
    assert.equal(h.texts.length, 1);
    assert.deepEqual(h.disk().pending, []);
  });
}

for (const changedByOwner of [false, true]) {
  it(`cleans up only the exact attempted block label after a crash (renamed by owner: ${changedByOwner})`, async (t) => {
    const h = fixture(t);
    const first = await h.boot({ overrides: {
      async saveContactName(phone, name) {
        h.writes.push('saveContactName');
        Object.assign(h.contacts.get(phone + '@c.us'), { name, isMyContact: true });
        await new Promise(() => {});
      },
    } });
    void first.receive();
    await tick();
    assert.equal(h.disk().pending[0].attempting, 'saveContactName');
    const restarted = await h.boot({ overrides: {
      async getContact(id) { return h.contacts.get(id); },
      async unblockContact() { h.writes.push('unblockContact'); },
    } });
    const [offer] = restarted.queue.findOpenUnblock();
    if (changedByOwner) h.contacts.get(CLINIC).name = 'Clinic';
    await restarted.transport.emit('vote_update', { parentMessageId: offer.pollId, selectedOptions: ['解除封鎖'] });
    assert.deepEqual(h.writes, ['blockContact', 'saveContactName', 'unblockContact', ...(changedByOwner ? [] : ['deleteContactName'])]);
    assert.equal(h.contacts.get(CLINIC).name, changedByOwner ? 'Clinic' : '');
    assert.match(h.texts[0], /未能確認：改名/);
  });
}

it('recovers a confirmed block across a crash during pacing and retries only a failed recovery offer', async (t) => {
  const h = fixture(t);
  const first = await h.boot();
  let pauses = 0;
  first.pacer.pause = async () => {
    if (++pauses === 2) await new Promise(() => {});
  };
  void first.receive();
  await tick();
  assert.deepEqual(h.writes, ['blockContact']);
  assert.deepEqual(h.history(), []);
  const second = await h.boot({ overrides: { async sendPoll() { throw new Error('offline'); } } });
  assert.deepEqual(second.queue.findOpenUnblock(), []);
  assert.equal(h.disk().pending.length, 1);
  const third = await h.boot({ overrides: {
    async getContact(id) { return h.contacts.get(id); },
    async unblockContact() { h.writes.push('unblockContact'); },
  } });
  const [offer] = third.queue.findOpenUnblock();
  assert.equal(offer.chatId, CLINIC);
  assert.match(h.texts[0], /已完成：封鎖/);
  assert.equal(h.texts.length, 1, 'retry only the failed poll');
  assert.deepEqual(h.history().map((r) => [r.chatId, r.blocked, r.muted, r.archived]), [[CLINIC, true, false, false]]);
  await third.receive();
  assert.deepEqual(h.writes, ['blockContact']);
  await third.transport.emit('vote_update', { parentMessageId: offer.pollId, selectedOptions: ['解除封鎖'] });
  assert.deepEqual(h.writes, ['blockContact', 'unblockContact']);
  await (await h.boot()).receive();
  assert.deepEqual(h.writes, ['blockContact', 'unblockContact']);
});

it('retries a missing action receipt after restart without a duplicate unblock poll or write', async (t) => {
  const h = fixture(t);
  const first = await h.boot({ overrides: { async sendText() { throw new Error('offline'); } } });
  await first.receive();
  const poll = first.queue.findOpenUnblock()[0];
  assert.ok(poll);
  assert.equal(h.disk().pending.length, 1);
  const second = await h.boot();
  await second.receive();
  assert.deepEqual(h.writes, BLOCK);
  assert.equal(h.texts.length, 1);
  assert.deepEqual(second.queue.findOpenUnblock(), [poll]);
  assert.equal(h.history().length, 1);
});

it('keeps a lost block reply uncertain and never retries the block or hides the chat', async (t) => {
  const h = fixture(t);
  const first = await h.boot({
    overrides: { async blockContact() { h.writes.push('blockContact'); throw new Error('lost reply'); } },
  });
  await first.receive();
  await (await h.boot()).receive();
  assert.deepEqual(h.writes, ['blockContact']);
  assert.match(h.texts[0], /未能確認：封鎖/);
  assert.equal(first.queue.findOpenUnblock().length, 1);
});

for (const newerDecision of [false, true]) {
  it(`can undo an uncertain reblock only until a newer decision (newer: ${newerDecision})`, async (t) => {
    const h = fixture(t);
    const log = (at) => appendBlockRecord({
      at, accountId: OWNER, chatId: CLINIC, digits: '85260001111', blocked: false, unblocked: true,
    }, h.env.BOT_STATE_DB_PATH);
    log(new Date(Date.now() - 60 * 60 * 1000).toISOString());
    const first = await h.boot({ overrides: {
      async blockContact() { h.writes.push('blockContact'); throw new Error('lost reply'); },
    } });
    await first.receive();
    const restarted = await h.boot({ overrides: {
      async getContact(id) { return h.contacts.get(id); },
      async unblockContact() { h.writes.push('unblockContact'); },
    } });
    const [offer] = restarted.queue.findOpenUnblock();
    assert.ok(offer);
    if (newerDecision) log(new Date().toISOString());
    await restarted.transport.emit('vote_update', { parentMessageId: offer.pollId, selectedOptions: ['解除封鎖'] });
    assert.deepEqual(h.writes, newerDecision ? ['blockContact'] : ['blockContact', 'unblockContact']);
    assert.equal(h.history().some((row) => row.blocked), false);
  });
}

it('reviews an edit back to earlier text, but not a replay of the same edit', async (t) => {
  const h = fixture(t);
  h.setVerdict(CLEAN);
  const first = await h.boot();
  await first.receive('source', 'hello');
  await first.edit('source', LINK, 'hello', 'edit-1');
  await first.edit('source', 'hello', LINK, 'edit-2');
  assert.deepEqual(h.writes, []);
  h.setVerdict(SCAM);
  const second = await h.boot();
  await second.edit('source', LINK, 'hello', 'edit-1');
  assert.deepEqual(h.writes, [], 'a replayed edit keeps its earlier decision');
  await second.edit('source', LINK, 'hello', 'edit-3');
  assert.deepEqual(h.writes, BLOCK, 'a new edit is reviewed even when its text was seen before');
  await (await h.boot()).edit('source', LINK, 'hello', 'edit-3');
  assert.deepEqual(h.writes, BLOCK);
});

it('scopes decisions by verified owner, chat, source and revision, including edit before original', async (t) => {
  const h = fixture(t);
  const first = await h.boot();
  h.setVerdict(CLEAN);
  await first.edit('source', 'Thank you', LINK);
  h.setVerdict(SCAM);
  const second = await h.boot();
  await second.receive();
  assert.deepEqual(h.writes, []);
  await second.edit('source', LINK + '?changed', 'Thank you');
  assert.deepEqual(h.writes, BLOCK);
  const third = await h.boot();
  await third.edit('source', LINK + '?changed', 'A different cached previous body');
  await third.receive();
  assert.deepEqual(h.writes, BLOCK);
  await third.receive('source', LINK, '85260002222@c.us');
  assert.deepEqual(h.writes, [...BLOCK, ...BLOCK]);
  h.contacts.clear();
  await (await h.boot({ owner: '85291111111@c.us' })).receive('source');
  assert.equal(h.writes.length, 12);
  assert.doesNotMatch(JSON.stringify(h.disk()), /changed|Thank you|Clinic|8526000/);
});

it('stops follow-up actions when the owner restores an already acted-on chat during pacing', async (t) => {
  const h = fixture(t);
  const first = await h.boot();
  let pauses = 0;
  first.pacer.pause = async () => {
    if (++pauses === 2) await first.transport.emit('chat_archived', { id: CLINIC }, false, true);
  };
  await first.receive();
  await (await h.boot()).receive();
  assert.deepEqual(h.writes, ['blockContact']);
  assert.equal(first.queue.findOpenUnblock().length, 1);
});

it('preserves an earlier durable attempt when saving the effect result fails and the owner later undoes it', async (t) => {
  const h = fixture(t);
  const originalOpen = fs.openSync;
  let failQueueWrites = false;
  fs.openSync = function patchedOpen(target, ...rest) {
    if (failQueueWrites && typeof target === 'string' &&
        path.resolve(target) === path.resolve(h.file)) {
      throw Object.assign(new Error('EBUSY: injected decisions write failure'), { code: 'EBUSY' });
    }
    return originalOpen.call(this, target, ...rest);
  };
  const first = await h.boot({
    overrides: {
      async blockContact() {
        h.writes.push('blockContact');
        failQueueWrites = true;
      },
    },
  });
  try {
    await first.receive();
  } finally {
    failQueueWrites = false;
    fs.openSync = originalOpen;
  }
  assert.deepEqual(h.writes, ['blockContact']);
  assert.equal(h.disk().pending[0].attempting, 'blockContact');
  const unblock = { at: new Date().toISOString(), accountId: OWNER, chatId: CLINIC, unblocked: true };
  appendBlockRecord(unblock, h.env.BOT_STATE_DB_PATH);
  const notices = h.texts.length;
  await (await h.boot()).receive();
  assert.deepEqual(h.writes, ['blockContact']);
  assert.equal(h.texts.length, notices);
  assert.equal(h.history().length, 2, 'no resurrected block log entry');
});

it('does not lose a delivered unblock offer when its queue write fails before restart', async (t) => {
  const h = fixture(t);
  const first = await h.boot();
  const originalOpen = fs.openSync;
  fs.openSync = (target, ...rest) => {
    if (typeof target === 'string' && path.resolve(target) === path.resolve(first.queue.path)) {
      throw Object.assign(new Error('EBUSY: injected queue write failure'), { code: 'EBUSY' });
    }
    return originalOpen.call(fs, target, ...rest);
  };
  try {
    await first.receive();
  } finally {
    fs.openSync = originalOpen;
  }
  assert.equal(first.queue.findOpenUnblock().length, 1);
  assert.equal(h.disk().pending.length, 1);
  const second = await h.boot();
  assert.equal(second.queue.findOpenUnblock().length, 1);
  assert.deepEqual(h.disk().pending, []);
  await second.receive();
  assert.deepEqual(h.writes, BLOCK);
  assert.equal(h.texts.length, 1);
});

it('replaying an edit skipped during cooldown preserves the later actionable warning', async (t) => {
  const h = fixture(t);
  h.env.LLM_REVIEW_COOLDOWN_MS = '600000';
  const first = await h.boot({ mode: 'guided' });
  await first.receive('other', 'another request');
  await first.edit('source', 'old edit', 'original');
  assert.equal(first.queue.findOpenByMessageId('source'), null);
  await first.edit('source', LINK, 'old edit');
  const latest = first.queue.findOpenByMessageId('source');
  assert.ok(latest);
  const second = await h.boot({ mode: 'guided' });
  await second.edit('source', 'old edit', 'original');
  await second.edit('source', LINK, 'old edit');
  assert.equal(second.queue.findOpenByMessageId('source')?.pollId, latest.pollId);
  assert.deepEqual(h.writes, []);
});

it('keeps a newer card when an edit interrupted by disconnect or failed delivery replays', async (t) => {
  const h = fixture(t);
  // Store-level: interrupted edit E1 (failed review / failed delivery) is durably retired when E2 starts.
  const store = createInboundDecisions({ filePath: h.file });
  const e1 = store.start({ accountId: OWNER, chatId: CLINIC, messageId: 'm1', editedBody: 'first edit' });
  e1.finish({ llmReview: { ok: false }, llmTrigger: { trigger: true } }, false);
  const e2 = store.start({ accountId: OWNER, chatId: CLINIC, messageId: 'm1', editedBody: LINK });
  e2.finish({ deferred: true }, true);
  assert.equal(createInboundDecisions({ filePath: h.file })
    .start({ accountId: OWNER, chatId: CLINIC, messageId: 'm1', editedBody: 'first edit' }).replay, true);

  // End-to-end: non-logout disconnect during E1 -> E2 delivers C2 -> replay E1 leaves C2 open.
  let releaseLlm = () => {};
  let markLlmStarted = () => {};
  const llmStarted = new Promise((resolve) => { markLlmStarted = () => resolve(undefined); });
  let calls = 0;
  delete require.cache[require.resolve('./pipeline/handle-incoming')];
  delete require.cache[require.resolve('./operator/bot-message-handler')];
  delete require.cache[require.resolve('./operator/bot-session')];
  delete require.cache[require.resolve('../whatsapp-bot')];
  const { attachHandlers } = require('../whatsapp-bot');
  const queue = createReviewQueue({ filePath: path.join(path.dirname(h.file), 'queue-disc.json') });
  let pid = 0;
  const transport = createMockTransport({
    selfWid: OWNER,
    inboundDecisionPath: h.file,
    async sendText() { return { id: 'txt-' + ++pid }; },
    async sendPoll() { return { id: 'disc-poll-' + ++pid }; },
  });
  attachHandlers(transport, {
    env: h.env,
    pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
    reviewQueue: queue,
    llmCooldownStore: new Map(),
    maskClient: createStubJevlikeClient(),
    llmReview: {
      enabled: true,
      apiUrl: 'http://llm.test/v1',
      fetchImpl: () => {
        if (++calls === 1) {
          markLlmStarted();
          return new Promise((resolve) => {
            releaseLlm = () => resolve(llmChatResponse(SCAM)());
          });
        }
        return llmChatResponse(SCAM)();
      },
    },
    operator: createOperatorState({ env: { OPERATOR_MODE: 'guided' }, filePath: path.join(path.dirname(h.file), 'mode-disc.json') }),
    botContactNames: createBotContactNames({ filePath: path.join(path.dirname(h.file), 'names-disc.json') }),
  });
  await transport.emit('ready');
  await tick();
  const mk = (body) => makeMockMessage({
    id: 'm-disc', from: CLINIC, body,
    contact: { id: CLINIC, isMyContact: false, pushname: 'Clinic' }, notifyName: 'Clinic',
  });
  const edit = (body, prev) => transport.emit('message_edit', mk(body), body, prev);
  const pendingE1 = edit('old interrupted edit', 'orig');
  await llmStarted;
  await transport.emit('disconnected', 'connection lost');
  await transport.emit('ready');
  const pendingE2 = edit(LINK, 'old interrupted edit');
  releaseLlm();
  await Promise.all([pendingE1, pendingE2]);
  const card = queue.findOpenByMessageId('m-disc');
  assert.ok(card);
  const callsBeforeReplay = calls;
  await edit('old interrupted edit', 'orig');
  assert.equal(queue.findOpenByMessageId('m-disc')?.pollId, card.pollId);
  assert.equal(calls, callsBeforeReplay, 'replayed interrupted edit must not re-run the LLM');
});

it('retires an edit skipped while LLM review is disabled', async (t) => {
  const h = fixture(t);
  const store = createInboundDecisions({ filePath: h.file });
  const edit = store.start({ accountId: OWNER, chatId: CLINIC, messageId: 'm-disabled', editedBody: 'edited' });
  edit.finish({ llmTrigger: { trigger: false, skipped: 'disabled' } }, true);
  assert.equal(store.start({ accountId: OWNER, chatId: CLINIC, messageId: 'm-disabled', editedBody: 'edited' }).replay, true);
  // Also confirm a later store reload preserves the retired edit.
  const reloaded = createInboundDecisions({ filePath: h.file });
  assert.equal(reloaded.start({ accountId: OWNER, chatId: CLINIC, messageId: 'm-disabled', editedBody: 'edited' }).replay, true);
});

it('keeps a newer guided card after a duplicate edit, then voids it once on removal', async (t) => {
  const h = fixture(t);
  const first = await h.boot({ mode: 'guided' });
  await first.receive();
  await first.edit('source', 'second loan', LINK);
  const replacement = first.queue.findOpenByMessageId('source');
  assert.ok(replacement);
  const second = await h.boot({ mode: 'guided' });
  await second.edit('source', 'second loan', null);
  await second.receive();
  assert.equal(second.queue.findOpenByMessageId('source').pollId, replacement.pollId);
  await second.edit('source', '', 'second loan');
  assert.equal(second.queue.get(replacement.pollId).voidReason, 'edited');
  const third = await h.boot();
  await third.edit('source', 'second loan', LINK);
  await third.receive();
  assert.deepEqual(h.writes, []);
});

it('suppresses duplicate archive, pitch and label removal, including concurrent deliveries', async (t) => {
  const h = fixture(t);
  const first = await h.boot();
  await Promise.all([first.receive('archive', 'confirm'), first.receive('archive', 'confirm')]);
  h.setVerdict(PITCH);
  await first.receive('pitch', 'offer');
  h.setVerdict(CLEAN);
  await first.receive('clear', 'thank you');
  const second = await h.boot();
  h.setVerdict(SCAM);
  await second.receive('archive', 'confirm');
  h.setVerdict(PITCH);
  await second.receive('pitch', 'offer');
  await second.receive('new-pitch', 'offer');
  h.setVerdict(CLEAN);
  await second.receive('clear', 'thank you');
  assert.deepEqual(h.writes, ['archiveChat', 'saveContactName', 'deleteContactName', 'saveContactName']);
});

it('retries a failed guided delivery but preserves a delivered decision across mode changes', async (t) => {
  const h = fixture(t);
  const first = await h.boot({ mode: 'guided' });
  first.queue.reserveReview = () => { throw new Error('queue full'); };
  await first.receive();
  assert.equal(first.queue.findOpenByMessageId('source'), null);
  assert.deepEqual(h.texts, [], 'no card or warning is delivered when the reservation fails');
  const second = await h.boot({ mode: 'guided' });
  await second.receive();
  const poll = second.queue.findOpenByMessageId('source');
  assert.ok(poll);
  await second.transport.emit('vote_update', { parentMessageId: poll.pollId, selectedOptions: ['唔處理'] });
  const third = await h.boot();
  await third.receive();
  assert.deepEqual(h.writes, []);
  assert.deepEqual(third.queue.findOpenReview(), []);
});

for (const fallback of [false, true]) {
  it(`keeps the owner's registered review when completion fails after delivery (text fallback: ${fallback})`, async (t) => {
    const h = fixture(t);
    const first = await h.boot({
      mode: 'guided',
      overrides: fallback ? { async sendPoll() { throw new Error('poll unavailable'); } } : {},
    });
    const originalOpen = fs.openSync;
    let failDecisions = false;
    const finalize = first.queue.finalizeReviewReservation;
    first.queue.finalizeReviewReservation = (...args) => {
      const result = finalize.apply(first.queue, args);
      failDecisions = true;
      return result;
    };
    fs.openSync = (target, ...rest) => {
      if (failDecisions && typeof target === 'string' &&
          path.resolve(target) === path.resolve(h.file)) {
        throw Object.assign(new Error('EBUSY: injected decisions write failure'), { code: 'EBUSY' });
      }
      return originalOpen.call(fs, target, ...rest);
    };
    try {
      await first.receive();
    } finally {
      failDecisions = false;
      fs.openSync = originalOpen;
    }
    const poll = first.queue.findOpenByMessageId('source');
    assert.ok(poll);
    assert.equal(h.disk().offered[0][1], poll.pollId);
    const second = await h.boot();
    await second.receive();
    assert.deepEqual(h.writes, []);
    assert.equal(second.queue.findOpenByMessageId('source').pollId, poll.pollId);
    assert.deepEqual(h.disk().offered, []);
  });
}

it('stops automatic changes on unreadable or unwritable decision state and recovers without dropping history', async (t) => {
  const h = fixture(t);
  const first = await h.boot();
  await first.receive('ordinary', 'appointment');
  const read = fs.openSync;
  const unavailable = t.mock.method(fs, 'openSync', (file, ...args) => {
    if (typeof file === 'string' && path.resolve(file) === path.resolve(h.file)) {
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    return read(file, ...args);
  });
  const second = await h.boot();
  await second.receive('cold');
  assert.ok(second.queue.findOpenByMessageId('cold'));
  unavailable.mock.restore();
  await second.receive('ordinary', 'appointment');
  const originalOpen = fs.openSync;
  fs.openSync = (target, ...rest) => {
    if (typeof target === 'string' && path.resolve(target) === path.resolve(h.file)) {
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    return originalOpen.call(fs, target, ...rest);
  };
  try {
    await second.receive('no-disk');
  } finally {
    fs.openSync = originalOpen;
  }
  assert.ok(second.queue.findOpenByMessageId('no-disk'));
  assert.deepEqual(h.writes, ['archiveChat']);
  await second.receive('fresh');
  assert.deepEqual(h.writes, ['archiveChat', ...BLOCK]);
});

it('flushes the attempt before sending and stops when the durable checkpoint write fails', async (t) => {
  const h = fixture(t);
  const store = createInboundDecisions({ filePath: h.file });
  const begin = (messageId) => store.start({ accountId: OWNER, chatId: CLINIC, messageId });
  const order = [];
  const send = async () => { order.push('send'); };
  await begin('good').write('archiveChat', async () => {
    const pending = h.disk().pending;
    assert.equal(pending.length, 1);
    assert.equal(pending[0].attempting, 'archiveChat');
    order.push('send');
  });
  const after = h.disk().pending;
  assert.equal(after.length, 1);
  assert.deepEqual(after[0].confirmed, ['archiveChat']);
  assert.equal(after[0].attempting, null);
  assert.deepEqual(order, ['send']);

  const originalOpen = fs.openSync;
  const fail = () => {
    fs.openSync = (target, ...rest) => {
      if (typeof target === 'string' && path.resolve(target) === path.resolve(h.file)) {
        throw Object.assign(new Error('flush failed'), { code: 'EIO' });
      }
      return originalOpen.call(fs, target, ...rest);
    };
  };
  order.length = 0;
  fail();
  try {
    await assert.rejects(begin('failed').write('archiveChat', send), /durable decision/);
    assert.ok(!order.includes('send'));
  } finally {
    fs.openSync = originalOpen;
  }
  assert.equal(fs.readdirSync(path.dirname(h.file)).some((name) => name.endsWith('.tmp')), false);
});

it('keeps incomplete attempts at capacity and refuses to replace damaged history with an empty store', async (t) => {
  const h = fixture(t);
  const opts = { filePath: h.file, limit: 2 };
  const store = createInboundDecisions(opts);
  const start = (messageId) => store.start({ accountId: OWNER, chatId: CLINIC, messageId });
  const pending = start('first');
  await pending.write('blockContact', async () => {});
  for (const id of ['a', 'b', 'c']) store.complete(start(id).key);
  assert.equal(h.disk().completed.length, 2);
  assert.equal(start('c').replay, true);
  assert.equal(start('first').replay, true);
  assert.equal(start('a').replay, false);
  for (const broken of ['{', '{"version":1,"completed":[""],"pending":[]}']) {
    fs.writeFileSync(h.file, broken);
    const bot = await h.boot();
    await bot.receive();
    assert.ok(bot.queue.findOpenByMessageId('source'));
    assert.deepEqual(h.writes, []);
    assert.equal(fs.readFileSync(h.file, 'utf8'), broken);
  }
});

const LID = '85260001111@lid'; // Deliberate digit collision with an unrelated phone chat.
const MAPPED = '85262223333@c.us';

for (const from of [CLINIC, LID]) {
  it(`stops an old vote before a fresh edit waits for alias lookup from ${from}`, async (t) => {
    const h = fixture(t);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let slow = false;
    const bot = await h.boot({ mode: 'guided', overrides: {
      async resolveLidMappings() {
        if (slow) await gate;
        return [{ lid: LID, pn: CLINIC }];
      },
      async getChat(id) { return { id }; },
      async getContact(id) { return { id, isMyContact: false }; },
    } });
    await bot.receive();
    const card = bot.queue.findOpenByMessageId('source');
    assert.ok(card);
    slow = true;
    const edit = bot.transport.emit('message_edit', makeMockMessage({
      id: 'source', from, body: 'changed', contact: { id: from, isMyContact: false },
    }), 'changed', LINK);
    await tick();
    const voided = bot.queue.isVoided(card.pollId);
    const vote = bot.transport.emit('vote_update', { parentMessageId: card.pollId, selectedOptions: ['只封存'] });
    await tick();
    release();
    await Promise.all([vote, edit]);
    assert.equal(voided, true);
    assert.deepEqual(h.writes, []);
    assert.equal(bot.queue.get(card.pollId).voidReason, 'edited');
  });
}

it('keeps the current warning when an old edit returns through a newly verified alias', async (t) => {
  const h = fixture(t);
  const first = await h.boot({ mode: 'guided' });
  await first.edit('edited', 'first request', 'original');
  await first.edit('edited', 'second request', 'first request');
  const current = first.queue.findOpenByMessageId('edited');
  assert.ok(current);
  const second = await h.boot({ mode: 'guided', overrides: {
    async resolveLidMappings() { return [{ lid: LID, pn: CLINIC }]; },
    async getContact(phone) { return { id: phone, isMyContact: false }; },
  } });
  const edit = (body) => second.transport.emit('message_edit', makeMockMessage({
    id: 'edited', from: LID, body, contact: { id: LID, isMyContact: false }, notifyName: 'Clinic',
  }), body, 'original');
  for (const body of ['first request', 'second request']) {
    await edit(body);
    assert.equal(second.queue.findOpenByMessageId('edited')?.pollId, current.pollId);
  }
  await edit('third request');
  assert.equal(second.queue.get(current.pollId).voidReason, 'edited');
  assert.equal(second.queue.findOpenByMessageId('edited')?.chatId, LID);
  assert.deepEqual(h.writes, []);
});

it('stops follow-up writes immediately when a restore names the known alternate ID', async (t) => {
  const h = fixture(t);
  const bot = await h.boot({ overrides: {
    async resolveLidMappings([id]) {
      if (id === LID) throw new Error('mapping unavailable during restore');
      return [{ lid: LID, pn: CLINIC }];
    },
  } });
  let pauses = 0;
  bot.pacer.pause = async () => {
    if (++pauses === 2) await bot.transport.emit('chat_archived', { id: LID }, false, true);
  };
  await bot.receive();
  assert.deepEqual(h.writes, ['blockContact']);
  assert.ok(bot.restored.has(CLINIC));
  assert.equal(bot.queue.findOpenUnblock().length, 1);
});

it('learns a delayed verified pair, never from LID digits, and keeps it isolated by account', async (t) => {
  const h = fixture(t);
  const first = await h.boot();
  await first.transport.emit('chat_archived', { id: LID }, false, true);
  await first.receive('other', 'appointment', CLINIC);
  assert.deepEqual(h.writes, ['archiveChat']);
  assert.equal(first.restored.has(CLINIC), false);

  const second = await h.boot({
    overrides: { async resolveLidMappings() { return [{ lid: LID, pn: MAPPED }]; } },
  });
  await second.receive('mapped', 'appointment', MAPPED);
  assert.equal(second.queue.findOpenByMessageId('mapped').savedContact, false);
  assert.ok(second.restored.has(MAPPED));
  const third = await h.boot({
    overrides: { async resolveLidMappings() { throw new Error('temporarily unavailable'); } },
  });
  await third.receive('offline', 'appointment', MAPPED);
  assert.ok(third.queue.findOpenByMessageId('offline'));
  assert.deepEqual(h.writes, ['archiveChat']);
  const other = await h.boot({ owner: '85292223333@c.us' });
  assert.equal(other.restored.has(MAPPED), false);
  await other.receive('mapped', 'appointment', MAPPED);
  assert.deepEqual(h.writes, ['archiveChat', 'archiveChat']);
});

it('rejects mismatched and conflicting LID responses without granting automatic permission', async (t) => {
  const h = fixture(t);
  for (const [id, replies] of [
    ['conflict', [{ lid: LID, pn: CLINIC }, { lid: LID, pn: MAPPED }]],
    ['mismatch', [{ lid: '555555@lid', pn: MAPPED }]],
  ]) {
    const bot = await h.boot({
      overrides: {
        async resolveLidMappings() { return replies; },
        async getContact(phone) { return { id: phone, isMyContact: false }; },
      },
    });
    await bot.transport.emit('chat_archived', { id: LID }, false, true);
    await bot.receive(id, LINK, LID);
    const card = bot.queue.findOpenByMessageId(id);
    assert.equal(card.savedContact, null);
    assert.equal(card.digits, null);
    assert.equal(bot.restored.has(CLINIC), false);
    assert.equal(bot.restored.has(MAPPED), false);
  }
  assert.deepEqual(h.writes, []);
});

it('discards an old account’s pending alias lookup when the next account is ready', async (t) => {
  const h = fixture(t);
  let resolve;
  const reply = new Promise((done) => { resolve = done; });
  const bot = await h.boot({ overrides: { resolveLidMappings: () => reply } });
  const restoring = bot.transport.emit('chat_archived', { id: LID }, false, true);
  assert.ok(bot.restored.has(LID));
  bot.transport.setSelfWid('85292223333@c.us');
  await bot.transport.emit('ready');
  resolve([{ lid: LID, pn: MAPPED }]);
  await restoring;
  assert.equal(bot.restored.has(LID), false);
  assert.equal(bot.restored.has(MAPPED), false);
});

it('does not treat a replay through a verified alias as fresh curated evidence', async (t) => {
  const h = fixture(t);
  const overrides = {
    async resolveLidMappings() { return [{ lid: LID, pn: MAPPED }]; },
    async getContact(phone) { return { id: phone, isMyContact: false }; },
  };
  const first = await h.boot({ overrides });
  await first.receive('visit', LINK, MAPPED);
  assert.deepEqual(h.writes, BLOCK);
  await first.transport.emit('chat_archived', { id: MAPPED }, false, true);
  const second = await h.boot({ overrides });
  await second.receive('visit', LINK, LID);
  assert.deepEqual(h.writes, BLOCK);
  await second.receive('new', LINK, LID);
  assert.deepEqual(h.writes, [...BLOCK, ...BLOCK]);
});

it('binds a simultaneous delivery and an edit to the same verified pair', async (t) => {
  const h = fixture(t);
  const overrides = {
    async resolveLidMappings() { return [{ lid: LID, pn: CLINIC }]; },
    async getContact(phone) { return { id: phone, isMyContact: false }; },
  };
  const first = await h.boot({ overrides });
  await Promise.all([first.receive('visit', LINK, CLINIC), first.receive('visit', LINK, LID)]);
  assert.deepEqual(h.writes, BLOCK);
  await first.edit('edited', 'appointment', LINK);
  assert.deepEqual(h.writes, [...BLOCK, 'archiveChat']);
  const second = await h.boot({ overrides });
  await second.receive('edited', LINK, LID);
  assert.deepEqual(h.writes, [...BLOCK, 'archiveChat']);
});

it('does not use a new phone mapping to label a different contact during review', async (t) => {
  const h = fixture(t);
  let reads = 0;
  const bot = await h.boot({
    overrides: {
      async resolveLidMappings() { return [{ lid: LID, pn: ++reads === 1 ? MAPPED : CLINIC }]; },
      async getContact(phone) { return { id: phone, isMyContact: false }; },
    },
  });
  await bot.receive('changed', LINK, LID);
  assert.equal(bot.queue.findOpenByMessageId('changed').savedContact, null);
  assert.deepEqual(h.writes, []);
});
