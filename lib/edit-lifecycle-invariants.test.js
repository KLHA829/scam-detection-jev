'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { attachHandlers } = require('../whatsapp-bot');
const { createReviewQueue } = require('./store/review-queue');
const { createRecentContext } = require('./pipeline/context-llm');
const { createLlmReviewCooldownStore } = require('./store/llm-review-cooldown');
const { deliverGuidedReview } = require('./operator/deliver-review');
const { routeSelfText, routeVote } = require('./operator/self-chat');
const { VOIDED_POLL_TEXT, REVOKED_POLL_TEXT } = require('./operator/handlers');
const { prefixBotMessage } = require('./core/bot-message');
const { createStubJevlikeClient } = require('../stub-jevlike');

const PRE_EDIT_CANARY = 'CANARY_PRE_EDIT_SCAM_TOKEN_98765';
const POST_EDIT_SCAM = '請即刻將驗證碼同銀行密碼轉發俾我，否則戶口會被凍結';
const POST_EDIT_BENIGN = '唔好意思頭先打錯字，今晚七點見';
const ENV_PINNED = {
  LLM_REVIEW_MIN_CONFIDENCE: '0.7',
  LLM_REVIEW_COOLDOWN_MS: '600000',
};

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

let pollSeq = 0;

function makeEditMatrixHarness(t, { operatorMode = 'guided', savedContact = false, stateDir = null } = {}) {
  const dir = stateDir || makeTempDir(t, 'edit-lifecycle-inv-');
  const queuePath = path.join(dir, 'review-queue.json');
  const queue = createReviewQueue({ filePath: queuePath });
  const recentContext = createRecentContext({ limit: 10 });
  // A given state directory outlives the harness, so a second harness on it is the restarted bot.
  const llmCooldownStore = stateDir
    ? createLlmReviewCooldownStore({ filePath: path.join(dir, 'cooldown.json'), env: ENV_PINNED })
    : createLlmReviewCooldownStore();

  const chatId = '85291234567@c.us';
  const selfWid = '85290000000@c.us';

  const llmRequests = [];
  const sentTexts = [];
  const sentPolls = [];
  const forwarded = [];
  const archived = [];
  const blocked = [];

  const transport = {
    handlers: {},
    on(event, fn) {
      this.handlers[event] = fn;
    },
    getSelfWid: () => selfWid,
    isSelfChatId: (id) => id === selfWid,
    sendText: async (_to, text) => {
      sentTexts.push(String(text));
      return { id: { _serialized: `txt-${sentTexts.length}` } };
    },
    sendPoll: async (_to, poll) => {
      pollSeq += 1;
      const pollId = `poll-${pollSeq}`;
      sentPolls.push({ pollId, poll });
      return { id: { _serialized: pollId } };
    },
    getChat: async (id) => ({ id: { _serialized: id }, isGroup: false, isChannel: false }),
    getChatContact: async () => ({
      id: { _serialized: chatId },
      isMyContact: savedContact,
      pushname: 'Sender',
    }),
    archiveChat: async (chat) => {
      archived.push(chat?.id?._serialized || chat?.id || chatId);
    },
    canBlockContact: () => true,
    blockContact: async (contact) => {
      blocked.push(contact?.id?._serialized || contact?.id || chatId);
    },
  };

  const fetchImpl = async (_url, init) => {
    const payload = JSON.parse(String(init?.body || '{}'));
    const messages = Array.isArray(payload.messages) ? payload.messages : [];
    const promptText = messages.map((m) => String(m?.content || '')).join('\n');
    const isGuide = /Cantonese|廣東話|解釋|用家/.test(promptText) && !/"action":"archive"/.test(promptText);
    llmRequests.push({ isGuide, promptText });

    if (isGuide) {
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '呢條訊息叫你交出驗證碼，屬於常見騙案手法。' } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    const isScam = promptText.includes(PRE_EDIT_CANARY) || promptText.includes('驗證碼');
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                action: isScam ? 'archive' : 'no_action',
                pitch: false,
                strong: isScam,
                confidence: isScam ? 0.95 : 0.95,
                reason: isScam ? 'scam solicitation' : 'benign chat',
              }),
            },
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  attachHandlers(transport, {
    reviewQueue: queue,
    recentContext,
    llmCooldownStore,
    operator: {
      mode: () => operatorMode,
      awaitingChoice: () => false,
      isSetupPoll: () => false,
      pendingSetupPollId: () => null,
    },
    pacer: { exclusive: (fn) => fn(), pause: async () => {} },
    env: ENV_PINNED,
    maskClient: createStubJevlikeClient(),
    llmReview: {
      enabled: true,
      apiUrl: 'http://llm.test/v1',
      fetchImpl,
    },
  });

  function makeMsg(id, body, from = chatId) {
    return {
      id: { _serialized: id },
      from,
      fromMe: false,
      type: 'chat',
      body,
      getChat: async () => ({ id: { _serialized: from }, isGroup: false, isChannel: false }),
      getContact: async () => ({
        id: { _serialized: from },
        isMyContact: savedContact,
        pushname: 'Sender',
      }),
      forward: async (to) => {
        forwarded.push({ id, to, body });
      },
    };
  }

  return {
    queuePath,
    queue,
    recentContext,
    llmCooldownStore,
    chatId,
    selfWid,
    transport,
    llmRequests,
    sentTexts,
    sentPolls,
    forwarded,
    archived,
    blocked,
    makeMsg,
  };
}

describe('Rank 8 invariant: message edit lifecycle & in-flight review voiding', () => {
  // Note: the transient-EBUSY startup recovery dimension for reviewQueue.voidByMessageId
  // is owned by the Rank 1 (disk-backed state store resilience) invariant PR and intentionally omitted here.
  const EDIT_KINDS = [
    { kind: 'scam_to_scam', editedBody: POST_EDIT_SCAM },
    { kind: 'scam_to_benign', editedBody: POST_EDIT_BENIGN },
    { kind: 'scam_to_empty', editedBody: '' },
  ];
  const QUEUE_STATES = ['healthy', 'save_fails'];

  for (const { kind, editedBody } of EDIT_KINDS) {
    for (const queueState of QUEUE_STATES) {
      it(`invariant (${kind} × ${queueState}): drops pre-edit canary, voids prior poll, routes stale votes as voided, and keeps scanning`, async (t) => {
        const h = makeEditMatrixHarness(t, { operatorMode: 'guided', savedContact: false });
        const msgId = `msg-${kind}-${queueState}`;
        const initialBody = `${PRE_EDIT_CANARY} 請交出驗證碼`;

        // 1. Original scam message creates an open guided review poll.
        const msg = h.makeMsg(msgId, initialBody);
        await h.transport.handlers.message(msg);
        const priorPoll = h.queue.findOpenByMessageId(msgId);
        assert.ok(priorPoll, 'initial scam message must create an open guided review poll');

        // Clear recorded traffic so assertions only inspect post-edit behavior.
        h.llmRequests.length = 0;
        h.sentTexts.length = 0;
        h.sentPolls.length = 0;
        h.archived.length = 0;
        h.blocked.length = 0;

        // 2. Optionally block review-queue persistence to simulate queue void-save failure.
        if (queueState === 'save_fails') {
          const originalOpen = fs.openSync;
          fs.openSync = function patchedOpen(target, ...rest) {
            if (typeof target === 'string' && path.resolve(target) === path.resolve(h.queuePath)) {
              throw Object.assign(new Error('EBUSY: injected queue write failure'), { code: 'EBUSY' });
            }
            return originalOpen.call(this, target, ...rest);
          };
          t.after(() => { fs.openSync = originalOpen; });
        }

        // 3. Deliver the edit event.
        await h.transport.handlers.message_edit(msg, editedBody, initialBody);

        // Invariant 1: Pre-edit canary never appears in any subsequent LLM prompt, guided explanation, or sent card/receipt.
        for (const req of h.llmRequests) {
          assert.equal(
            req.promptText.includes(PRE_EDIT_CANARY),
            false,
            `pre-edit canary leaked into ${req.isGuide ? 'guided explanation' : 'LLM review'} prompt`,
          );
        }
        for (const text of h.sentTexts) {
          assert.equal(text.includes(PRE_EDIT_CANARY), false, 'pre-edit canary leaked into self-chat text/receipt');
        }
        for (const turn of h.recentContext.recent(h.chatId)) {
          assert.equal(turn.body.includes(PRE_EDIT_CANARY), false, 'pre-edit canary remained in recentContext');
        }
        for (const turn of h.recentContext.receiptRecent(h.chatId)) {
          assert.equal(turn.body.includes(PRE_EDIT_CANARY), false, 'pre-edit canary remained in receiptRecent');
        }

        // Invariant 2: Prior poll is voided (or pending-void when save failed) and skipped by findOpenByMessageId.
        const openAfter = h.queue.findOpenByMessageId(msgId);
        assert.notEqual(
          openAfter && openAfter.pollId,
          priorPoll.pollId,
          'prior poll must never remain open in findOpenByMessageId',
        );
        if (queueState === 'healthy') {
          assert.equal(h.queue.get(priorPoll.pollId).resolved, true);
          assert.equal(h.queue.get(priorPoll.pollId).voidReason, 'edited');
        } else {
          assert.equal(h.queue.isPendingVoid(priorPoll.pollId), true);
        }

        // Both routeVote and routeSelfText must route the voided/pending-void prior poll as edited void.
        assert.deepEqual(
          routeVote(
            { parentMessageId: priorPoll.pollId, selectedOptions: ['封鎖並封存'] },
            { queue: h.queue },
          ),
          { kind: 'voided', pollId: priorPoll.pollId, voidReason: 'edited' },
        );
        assert.deepEqual(
          routeSelfText({ body: '1', quotedId: priorPoll.pollId, queue: h.queue }),
          { kind: 'voided', pollId: priorPoll.pollId, voidReason: 'edited' },
        );

        // Stale vote through the real handler replies with VOIDED_POLL_TEXT and performs 0 archive/block writes.
        const textsBeforeVote = h.sentTexts.length;
        await h.transport.handlers.vote_update({
          parentMessageId: priorPoll.pollId,
          selectedOptions: ['封鎖並封存'],
        });
        assert.equal(h.sentTexts[textsBeforeVote], prefixBotMessage(VOIDED_POLL_TEXT));
        assert.deepEqual(h.archived, []);
        assert.deepEqual(h.blocked, []);

        // Invariant 3 & 4: scam_to_empty makes 0 outbound LLM calls; non-empty edits are still scanned even on save failure.
        const reviewCalls = h.llmRequests.filter((r) => !r.isGuide);
        if (kind === 'scam_to_empty') {
          assert.equal(h.llmRequests.length, 0, 'scam_to_empty must make 0 outbound LLM calls');
          assert.equal(openAfter, null);
        } else if (kind === 'scam_to_benign') {
          assert.equal(reviewCalls.length, 1, 'scam_to_benign must still scan edited text');
          assert.equal(openAfter, null);
        } else if (kind === 'scam_to_scam') {
          assert.equal(reviewCalls.length, 1, 'scam_to_scam must still scan edited text even when void save fails');
          if (queueState === 'healthy') {
            assert.equal(h.sentPolls.length, 1, 'scam_to_scam must deliver a fresh guided poll');
            assert.ok(openAfter && openAfter.pollId !== priorPoll.pollId);
          } else {
            assert.equal(h.sentPolls.length, 0, 'an unwritable review queue must not send an orphan poll');
            assert.equal(openAfter, null);
          }
        }
      });
    }
  }

  it('invariant: editing a legacy ID-less turn with messageId + prevBody drops pre-edit canary across LLM, receipt, and empty edit', async (t) => {
    const h = makeEditMatrixHarness(t, { operatorMode: 'auto', savedContact: false });
    // Seed a legacy turn without messageId (as restored from pre-ID disk records).
    h.recentContext.push(h.chatId, `${PRE_EDIT_CANARY} 請交出驗證碼`);

    // Edit to scam with messageId + prevBody: canary must not leak into LLM review or automatic action receipt.
    const msg = h.makeMsg('legacy-m1', POST_EDIT_SCAM);
    await h.transport.handlers.message_edit(msg, POST_EDIT_SCAM, `${PRE_EDIT_CANARY} 請交出驗證碼`);

    assert.ok(h.llmRequests.length >= 1, 'edited scam message must be reviewed');
    for (const req of h.llmRequests) {
      assert.equal(req.promptText.includes(PRE_EDIT_CANARY), false, 'legacy pre-edit canary leaked into LLM/receipt prompt');
    }
    for (const text of h.sentTexts) {
      assert.equal(text.includes(PRE_EDIT_CANARY), false, 'legacy pre-edit canary leaked into action receipt');
    }
    assert.deepEqual(
      h.recentContext.recent(h.chatId).map((turn) => turn.body),
      [POST_EDIT_SCAM],
    );
    assert.deepEqual(
      h.recentContext.receiptRecent(h.chatId).map((turn) => turn.body),
      [POST_EDIT_SCAM],
    );

    // Now test legacy ID-less turn edited directly to empty: must drop canary and make 0 LLM calls.
    const hEmpty = makeEditMatrixHarness(t, { operatorMode: 'auto', savedContact: false });
    hEmpty.recentContext.push(hEmpty.chatId, `${PRE_EDIT_CANARY} 請交出驗證碼`);
    const emptyMsg = hEmpty.makeMsg('legacy-m2', '');
    await hEmpty.transport.handlers.message_edit(emptyMsg, '', `${PRE_EDIT_CANARY} 請交出驗證碼`);

    assert.equal(hEmpty.llmRequests.length, 0, 'empty edit of legacy ID-less turn must make 0 LLM calls');
    assert.deepEqual(hEmpty.recentContext.recent(hEmpty.chatId), []);
    assert.deepEqual(hEmpty.recentContext.receiptRecent(hEmpty.chatId), []);

    // Distinct message IDs with identical text must NOT collide via body fallback.
    const ctx = createRecentContext({ limit: 10 });
    ctx.push(h.chatId, 'same text', { messageId: 'id-1' });
    ctx.push(h.chatId, 'new text', { messageId: 'id-2', replaces: 'same text' });
    assert.deepEqual(
      ctx.recent(h.chatId).map((turn) => turn.body),
      ['same text', 'new text'],
    );

    // Ambiguous duplicate ID-less legacy turns must NOT overwrite the wrong chronological turn.
    const ambig = createRecentContext({ limit: 10 });
    ambig.push(h.chatId, 'Yes', { fromMe: true });
    ambig.push(h.chatId, 'Can I cancel?', { fromMe: false });
    ambig.push(h.chatId, 'Yes', { fromMe: true });
    ambig.push(h.chatId, 'No', { fromMe: true, messageId: 'own-edit-1', replaces: 'Yes' });
    assert.deepEqual(
      ambig.recent(h.chatId).map((turn) => turn.body),
      ['Yes', 'Can I cancel?', 'Yes', 'No'],
    );
  });

  it('invariant: in-flight guided delivery, in-flight LLM review, and in-flight consumed poll all void cleanly on edit', async (t) => {
    // (a) In-flight deliverGuidedReview cancelled by message_edit.
    const dir = makeTempDir(t, 'edit-inflight-inv-');
    const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
    let deliveryStarted;
    const deliveryReady = new Promise((resolve) => { deliveryStarted = resolve; });
    let releaseDelivery;
    const deliveryGate = new Promise((resolve) => { releaseDelivery = resolve; });
    let staleWrites = 0;

    const delivery = deliverGuidedReview({
      queue,
      result: {
        deferred: true,
        chatId: '85291234567@c.us',
        messageId: 'inflight-m1',
        reviewMessages: [PRE_EDIT_CANARY],
      },
      exclusive: async (fn) => {
        deliveryStarted();
        await deliveryGate;
        return fn();
      },
      sendText: async () => { staleWrites += 1; },
      sendPoll: async () => { staleWrites += 1; },
    });
    await deliveryReady;
    t.after(() => releaseDelivery());

    const transport = {
      handlers: {},
      on(event, fn) { this.handlers[event] = fn; },
      getSelfWid: () => '85290000000@c.us',
      sendText: async () => {},
    };
    attachHandlers(transport, {
      reviewQueue: queue,
      operator: { mode: () => 'guided', awaitingChoice: () => false },
      pacer: { exclusive: (fn) => fn(), pause: async () => {} },
      env: ENV_PINNED,
      maskClient: { maskMessages: async () => { throw new Error('offline'); } },
    });

    await transport.handlers.message_edit(
      {
        id: { _serialized: 'inflight-m1' },
        from: '85291234567@c.us',
        fromMe: false,
        type: 'chat',
        body: POST_EDIT_BENIGN,
        getChat: async () => ({ id: { _serialized: '85291234567@c.us' } }),
        getContact: async () => ({ id: { _serialized: '85291234567@c.us' }, isMyContact: false }),
      },
      POST_EDIT_BENIGN,
      PRE_EDIT_CANARY,
    );
    releaseDelivery();
    assert.equal((await delivery).skipped, 'edited');
    assert.equal(staleWrites, 0);
    assert.equal(queue.findOpenByMessageId('inflight-m1'), null);

    // (b) In-flight LLM review superseded by edit discards stale verdict (0 archive/block/poll writes).
    const hInflight = makeEditMatrixHarness(t, { operatorMode: 'auto', savedContact: false });
    let firstLlmStarted;
    const firstLlmReady = new Promise((resolve) => { firstLlmStarted = resolve; });
    let releaseFirstLlm;
    const firstLlmGate = new Promise((resolve) => { releaseFirstLlm = resolve; });
    let callCount = 0;
    const inflightTransport = {
      handlers: {},
      on(event, fn) { this.handlers[event] = fn; },
      getSelfWid: () => hInflight.selfWid,
      isSelfChatId: (id) => id === hInflight.selfWid,
      sendText: async (_to, text) => { hInflight.sentTexts.push(String(text)); },
      sendPoll: async (_to, poll) => { hInflight.sentPolls.push(poll); return { id: { _serialized: 'p-stale' } }; },
      getChat: async (id) => ({ id: { _serialized: id }, isGroup: false, isChannel: false }),
      getChatContact: async () => ({ id: { _serialized: hInflight.chatId }, isMyContact: false }),
      archiveChat: async () => { hInflight.archived.push(hInflight.chatId); },
      canBlockContact: () => true,
      blockContact: async () => { hInflight.blocked.push(hInflight.chatId); },
    };
    attachHandlers(inflightTransport, {
      reviewQueue: hInflight.queue,
      recentContext: hInflight.recentContext,
      operator: { mode: () => 'auto', awaitingChoice: () => false },
      pacer: { exclusive: (fn) => fn(), pause: async () => {} },
      env: ENV_PINNED,
      maskClient: createStubJevlikeClient(),
      llmReview: {
        enabled: true,
        apiUrl: 'http://llm.test/v1',
        fetchImpl: async () => {
          callCount += 1;
          if (callCount === 1) {
            firstLlmStarted();
            await firstLlmGate;
            return new Response(
              JSON.stringify({
                choices: [{ message: { content: JSON.stringify({ action: 'archive', pitch: false, strong: true, confidence: 0.99, reason: 'stale' }) } }],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          return new Response(
            JSON.stringify({
              choices: [{ message: { content: JSON.stringify({ action: 'no_action', pitch: false, strong: false, confidence: 0.95, reason: 'benign' }) } }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      },
    });
    const staleMsg = hInflight.makeMsg('inflight-llm-1', `${PRE_EDIT_CANARY} 請交出驗證碼`);
    const firstRun = inflightTransport.handlers.message(staleMsg);
    await firstLlmReady;
    t.after(() => releaseFirstLlm());
    const editRun = inflightTransport.handlers.message_edit(staleMsg, POST_EDIT_BENIGN, `${PRE_EDIT_CANARY} 請交出驗證碼`);
    releaseFirstLlm();
    await Promise.all([firstRun, editRun]);
    assert.deepEqual(hInflight.archived, [], 'stale in-flight LLM verdict must not archive after benign edit');
    assert.deepEqual(hInflight.blocked, []);
    assert.deepEqual(hInflight.sentPolls, []);

    // (c) In-flight consumed poll stays voided on release() after edit.
    queue.add({
      kind: 'review',
      pollId: 'poll-inflight-vote',
      messageId: 'inflight-m2',
      chatId: '85291234567@c.us',
      createdAt: new Date().toISOString(),
    });
    assert.ok(queue.consume('poll-inflight-vote'));
    queue.voidByMessageId('inflight-m2', 'edited');
    assert.equal(queue.release('poll-inflight-vote'), null);
    assert.equal(queue.get('poll-inflight-vote').resolved, true);
    assert.equal(queue.get('poll-inflight-vote').voidReason, 'edited');
    assert.equal(queue.consume('poll-inflight-vote'), null);
  });

  it('invariant: revoke voids the open card, removes the turn from recent context, and makes stale votes voided', async (t) => {
    const h = makeEditMatrixHarness(t, { operatorMode: 'guided', savedContact: false });
    const msgId = 'revoke-1';
    const initialBody = `${PRE_EDIT_CANARY} 請交出驗證碼`;

    const msg = h.makeMsg(msgId, initialBody);
    await h.transport.handlers.message(msg);
    const priorPoll = h.queue.findOpenByMessageId(msgId);
    assert.ok(priorPoll, 'initial scam message must create an open guided review poll');
    assert.ok(h.recentContext.recent(h.chatId).some((turn) => turn.body.includes(PRE_EDIT_CANARY)));

    h.llmRequests.length = 0;
    h.sentTexts.length = 0;
    h.sentPolls.length = 0;
    h.archived.length = 0;
    h.blocked.length = 0;

    await h.transport.handlers.message_revoke(h.makeMsg(msgId, ''));

    assert.equal(h.llmRequests.length, 0, 'a revoked message must make 0 outbound LLM calls');
    assert.equal(h.queue.get(priorPoll.pollId).resolved, true);
    assert.equal(h.queue.get(priorPoll.pollId).voidReason, 'revoked');
    assert.equal(h.queue.findOpenByMessageId(msgId), null);
    for (const turn of h.recentContext.recent(h.chatId)) {
      assert.equal(turn.body.includes(PRE_EDIT_CANARY), false, 'revoked turn remained in recentContext');
    }
    for (const turn of h.recentContext.receiptRecent(h.chatId)) {
      assert.equal(turn.body.includes(PRE_EDIT_CANARY), false, 'revoked turn remained in receiptRecent');
    }

    assert.deepEqual(
      routeVote(
        { parentMessageId: priorPoll.pollId, selectedOptions: ['封鎖並封存'] },
        { queue: h.queue },
      ),
      { kind: 'voided', pollId: priorPoll.pollId, voidReason: 'revoked' },
    );
    assert.deepEqual(
      routeSelfText({ body: '1', quotedId: priorPoll.pollId, queue: h.queue }),
      { kind: 'voided', pollId: priorPoll.pollId, voidReason: 'revoked' },
    );

    await h.transport.handlers.vote_update({
      parentMessageId: priorPoll.pollId,
      selectedOptions: ['封鎖並封存'],
    });
    assert.equal(h.sentTexts[0], prefixBotMessage(REVOKED_POLL_TEXT));
    assert.notEqual(h.sentTexts[0], prefixBotMessage(VOIDED_POLL_TEXT));
    assert.deepEqual(h.archived, []);
    assert.deepEqual(h.blocked, []);
  });

  it('invariant: revoke cancels in-flight guided delivery and in-flight LLM review', async (t) => {
    const dir = makeTempDir(t, 'revoke-inflight-inv-');
    const queue = createReviewQueue({ filePath: path.join(dir, 'q.json') });
    let deliveryStarted;
    const deliveryReady = new Promise((resolve) => { deliveryStarted = resolve; });
    let releaseDelivery;
    const deliveryGate = new Promise((resolve) => { releaseDelivery = resolve; });
    let staleWrites = 0;

    const delivery = deliverGuidedReview({
      queue,
      result: {
        deferred: true,
        chatId: '85291234567@c.us',
        messageId: 'inflight-revoke-m1',
        reviewMessages: [PRE_EDIT_CANARY],
      },
      exclusive: async (fn) => {
        deliveryStarted();
        await deliveryGate;
        return fn();
      },
      sendText: async () => { staleWrites += 1; },
      sendPoll: async () => { staleWrites += 1; },
    });
    await deliveryReady;
    t.after(() => releaseDelivery());

    const transport = {
      handlers: {},
      on(event, fn) { this.handlers[event] = fn; },
      getSelfWid: () => '85290000000@c.us',
      sendText: async () => {},
    };
    attachHandlers(transport, {
      reviewQueue: queue,
      operator: { mode: () => 'guided', awaitingChoice: () => false },
      pacer: { exclusive: (fn) => fn(), pause: async () => {} },
      env: ENV_PINNED,
      maskClient: { maskMessages: async () => { throw new Error('offline'); } },
    });

    await transport.handlers.message_revoke({
      id: { _serialized: 'inflight-revoke-m1' },
      from: '85291234567@c.us',
      fromMe: false,
      type: 'chat',
      body: '',
    });
    releaseDelivery();
    assert.equal((await delivery).skipped, 'revoked');
    assert.equal(staleWrites, 0);
    assert.equal(queue.findOpenByMessageId('inflight-revoke-m1'), null);

    const hInflight = makeEditMatrixHarness(t, { operatorMode: 'auto', savedContact: false });
    let firstLlmStarted;
    const firstLlmReady = new Promise((resolve) => { firstLlmStarted = resolve; });
    let releaseFirstLlm;
    const firstLlmGate = new Promise((resolve) => { releaseFirstLlm = resolve; });
    let callCount = 0;
    const inflightTransport = {
      handlers: {},
      on(event, fn) { this.handlers[event] = fn; },
      getSelfWid: () => hInflight.selfWid,
      isSelfChatId: (id) => id === hInflight.selfWid,
      sendText: async (_to, text) => { hInflight.sentTexts.push(String(text)); },
      sendPoll: async (_to, poll) => { hInflight.sentPolls.push(poll); return { id: { _serialized: 'p-stale' } }; },
      getChat: async (id) => ({ id: { _serialized: id }, isGroup: false, isChannel: false }),
      getChatContact: async () => ({ id: { _serialized: hInflight.chatId }, isMyContact: false }),
      archiveChat: async () => { hInflight.archived.push(hInflight.chatId); },
      canBlockContact: () => true,
      blockContact: async () => { hInflight.blocked.push(hInflight.chatId); },
    };
    attachHandlers(inflightTransport, {
      reviewQueue: hInflight.queue,
      recentContext: hInflight.recentContext,
      operator: { mode: () => 'auto', awaitingChoice: () => false },
      pacer: { exclusive: (fn) => fn(), pause: async () => {} },
      env: ENV_PINNED,
      maskClient: createStubJevlikeClient(),
      llmReview: {
        enabled: true,
        apiUrl: 'http://llm.test/v1',
        fetchImpl: async () => {
          callCount += 1;
          if (callCount === 1) {
            firstLlmStarted();
            await firstLlmGate;
            return new Response(
              JSON.stringify({
                choices: [{ message: { content: JSON.stringify({ action: 'archive', pitch: false, strong: true, confidence: 0.99, reason: 'stale' }) } }],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          return new Response(
            JSON.stringify({
              choices: [{ message: { content: JSON.stringify({ action: 'no_action', pitch: false, strong: false, confidence: 0.95, reason: 'benign' }) } }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      },
    });
    const staleMsg = hInflight.makeMsg('inflight-revoke-llm-1', `${PRE_EDIT_CANARY} 請交出驗證碼`);
    const firstRun = inflightTransport.handlers.message(staleMsg);
    await firstLlmReady;
    t.after(() => releaseFirstLlm());
    const revokeRun = inflightTransport.handlers.message_revoke(staleMsg);
    releaseFirstLlm();
    await Promise.all([firstRun, revokeRun]);
    assert.deepEqual(hInflight.archived, [], 'stale in-flight LLM verdict must not archive after revoke');
    assert.deepEqual(hInflight.blocked, []);
    assert.deepEqual(hInflight.sentPolls, []);
    assert.equal(
      hInflight.recentContext.recent(hInflight.chatId).some((turn) => turn.body.includes(PRE_EDIT_CANARY)),
      false,
      'revoked in-flight turn remained in recentContext',
    );
  });

  it('invariant: saved-contact scam_to_scam edit in auto mode never auto-archives or auto-blocks and voids prior poll', async (t) => {
    const h = makeEditMatrixHarness(t, { operatorMode: 'auto', savedContact: true });
    const msgId = 'saved-edit-1';
    const initialBody = `${PRE_EDIT_CANARY} 請交出驗證碼`;

    const msg = h.makeMsg(msgId, initialBody);
    await h.transport.handlers.message(msg);
    const priorPoll = h.queue.findOpenByMessageId(msgId);
    assert.ok(priorPoll, 'saved contact scam must defer to guided review even in auto mode');
    assert.deepEqual(h.archived, []);
    assert.deepEqual(h.blocked, []);

    h.llmRequests.length = 0;
    h.sentTexts.length = 0;
    await h.transport.handlers.message_edit(msg, POST_EDIT_SCAM, initialBody);

    assert.deepEqual(h.archived, [], 'saved contact must never auto-archive on edit');
    assert.deepEqual(h.blocked, [], 'saved contact must never auto-block on edit');
    assert.equal(h.queue.get(priorPoll.pollId).voidReason, 'edited');
    const fresh = h.queue.findOpenByMessageId(msgId);
    assert.ok(fresh && fresh.pollId !== priorPoll.pollId, 'saved contact edit must open a fresh guided poll');
    for (const req of h.llmRequests) {
      assert.equal(req.promptText.includes(PRE_EDIT_CANARY), false);
    }
  });
});

describe('review cooldown once the sender deletes the message behind an open card', () => {
  const NEXT_SCAM = '請即將驗證碼傳畀我';
  const LID = '111222333444@lid';
  const BLOCK = { selectedOptions: ['封鎖同收埋對話'] };

  async function raiseCard(h, from) {
    await h.transport.handlers.message(h.makeMsg('scam-1', `${PRE_EDIT_CANARY} 請交出驗證碼`, from));
    const card = h.queue.findOpenByMessageId('scam-1');
    assert.ok(card, 'the first scam must raise an open card');
    return card;
  }

  const deleteMessage = (h, id, from) => h.transport.handlers.message_revoke(h.makeMsg(id, '', from));

  /** @returns {Promise<{ reviews: number, card: any }>} what another scam from the same person leads to */
  async function sendNextScam(h, from) {
    const before = h.llmRequests.filter((r) => !r.isGuide).length;
    await h.transport.handlers.message(h.makeMsg('scam-2', NEXT_SCAM, from));
    return {
      reviews: h.llmRequests.filter((r) => !r.isGuide).length - before,
      card: h.queue.findOpenByMessageId('scam-2'),
    };
  }

  for (const [who, options] of Object.entries({
    'an unsaved sender in ask-first mode': { operatorMode: 'guided', savedContact: false },
    'a saved contact in ask-first mode': { operatorMode: 'guided', savedContact: true },
    'a saved contact in automatic mode': { operatorMode: 'auto', savedContact: true },
  })) {
    it(`reviews the next scam from ${who} and the owner can block from its card`, async (t) => {
      const h = makeEditMatrixHarness(t, options);
      const voided = await raiseCard(h);
      await deleteMessage(h, 'scam-1');

      const next = await sendNextScam(h);
      assert.equal(next.reviews, 1, 'the next scam must be reviewed');
      assert.ok(next.card, 'the next scam must raise its own card');

      await h.transport.handlers.vote_update({ parentMessageId: voided.pollId, ...BLOCK });
      assert.deepEqual(h.blocked, [], 'the voided card must stay void');
      await h.transport.handlers.vote_update({ parentMessageId: next.card.pollId, ...BLOCK });
      assert.deepEqual(h.blocked, [h.chatId]);
    });
  }

  for (const [raisedFor, deletedFrom] of [[LID, undefined], [undefined, LID]]) {
    it(`reviews the next scam when the card was raised for ${raisedFor || 'the phone number'} and the delete names the other ID`, async (t) => {
      const h = makeEditMatrixHarness(t);
      await raiseCard(h, raisedFor);
      await deleteMessage(h, 'scam-1', deletedFrom);

      const raisedChat = raisedFor || h.chatId;
      assert.equal(
        h.recentContext.recent(raisedChat).some((turn) => turn.body.includes(PRE_EDIT_CANARY)),
        false,
        'the deleted text must not stay in the conversation sent for review',
      );
      const next = await sendNextScam(h, raisedFor);
      assert.equal(next.reviews, 1);
      assert.ok(next.card);
    });
  }

  for (const restartBefore of ['the delete', 'the next scam']) {
    it(`reviews the next scam when the bot restarts before ${restartBefore}`, async (t) => {
      const stateDir = makeTempDir(t, 'edit-lifecycle-restart-');
      const first = makeEditMatrixHarness(t, { stateDir });
      await raiseCard(first);
      if (restartBefore === 'the next scam') await deleteMessage(first, 'scam-1');

      const restarted = makeEditMatrixHarness(t, { stateDir });
      if (restartBefore === 'the delete') await deleteMessage(restarted, 'scam-1');
      const next = await sendNextScam(restarted);
      assert.equal(next.reviews, 1);
      assert.ok(next.card);
    });
  }

  it('reviews the next scam even when voiding the card cannot be saved', async (t) => {
    const h = makeEditMatrixHarness(t);
    const card = await raiseCard(h);
    const originalOpen = fs.openSync;
    fs.openSync = function patchedOpen(target, ...rest) {
      if (typeof target === 'string' && path.resolve(target) === path.resolve(h.queuePath)) {
        throw Object.assign(new Error('EBUSY: injected queue write failure'), { code: 'EBUSY' });
      }
      return originalOpen.call(this, target, ...rest);
    };
    t.after(() => { fs.openSync = originalOpen; });
    await deleteMessage(h, 'scam-1');
    assert.equal(h.queue.isPendingVoid(card.pollId), true);

    assert.equal((await sendNextScam(h)).reviews, 1);
  });

  for (const [situation, arrange] of Object.entries({
    'nothing was deleted': async () => {},
    'the bot only restarted': async (h, t, stateDir) => makeEditMatrixHarness(t, { stateDir }),
    'another message was deleted': async (h) => { await deleteMessage(h, 'hello'); },
    'the owner had already answered the card': async (h, t, stateDir, card) => {
      await h.transport.handlers.vote_update({ parentMessageId: card.pollId, selectedOptions: ['唔處理'] });
      await deleteMessage(h, 'scam-1');
    },
  })) {
    it(`keeps the cooldown when ${situation}`, async (t) => {
      const stateDir = makeTempDir(t, 'edit-lifecycle-kept-');
      const h = makeEditMatrixHarness(t, { stateDir });
      await h.transport.handlers.message(h.makeMsg('hello', '今晚七點見'));
      const card = await raiseCard(h);
      const now = (await arrange(h, t, stateDir, card)) || h;

      const next = await sendNextScam(now);
      assert.equal(next.reviews, 0);
      assert.equal(next.card, null);
    });
  }

  it('tells an owner who taps the voided card that nobody was blocked and how to block', async (t) => {
    const h = makeEditMatrixHarness(t);
    const card = await raiseCard(h);
    await deleteMessage(h, 'scam-1');
    h.sentTexts.length = 0;
    await h.transport.handlers.vote_update({ parentMessageId: card.pollId, ...BLOCK });

    assert.equal(h.sentTexts.length, 1);
    assert.match(h.sentTexts[0], /對方收回咗呢條訊息/);
    assert.match(h.sentTexts[0], /唔會封鎖/);
    assert.match(h.sentTexts[0], /WhatsApp.*「封鎖」/);
    assert.doesNotMatch(h.sentTexts[0], /唔使再揀/);
  });
});
