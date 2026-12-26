'use strict';

// Class-wide invariant: every path in whatsmeow transport that can observe or change
// selfWid/selfLid or logged-in state routes through one lifecycle that emits the matching
// ready/disconnected/qr/auth_failure events, keeping attachHandlers and all 5 per-account
// stores bound to transport.getSelfWid() (or logged_out) before any subsequent event runs.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
require('../../../scripts/block-log-test-setup');

const { attachHandlers } = require('../../../whatsapp-bot');
const { createWhatsmeowTransport } = require('./index');
const { createRecentContext } = require('../../pipeline/context-llm');
const { createReviewQueue } = require('../../store/review-queue');
const { createLlmReviewCooldownStore } = require('../../store/llm-review-cooldown');
const { createBotContactNames } = require('../../store/bot-contact-names');
const { createUserRestoredChats } = require('../../store/user-restored-chats');
const { createOperatorState } = require('../../store/operator-mode');
const { createActionPacer } = require('../../core/action-pacer');
const { createStubJevlikeClient } = require('../../../stub-jevlike');
const { prefixBotMessage } = require('../../core/bot-message');

const ACCOUNT_A = '85211110000@c.us';
const ACCOUNT_A_LID = '11110000@lid';
const ACCOUNT_B = '85222220000@c.us';
const ACCOUNT_B_LID = '22220000@lid';
const PEER_CHAT = '85266660000@c.us';

function sseText({ id, event, payload }) {
  return `${id ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`condition not met within ${timeoutMs}ms`);
}

function createFakeBridge(initialHealth) {
  const encoder = new TextEncoder();
  let health = { ...initialHealth };
  let sseStatus = 200;
  const lastEventIds = [];
  const texts = [];
  /** @type {Array<{ id?: string, event: string, payload: any }>} */
  let pendingOnConnect = [];
  /** @type {ReadableStreamDefaultController | null} */
  let live = null;

  async function fetchImpl(url, init = {}) {
    const { pathname } = new URL(url);
    if (pathname === '/health') {
      return Response.json(health);
    }
    if (pathname === '/v1/events') {
      lastEventIds.push(init.headers['Last-Event-ID'] || '');
      if (sseStatus !== 200) {
        return Response.json({ error: 'unauthorized' }, { status: sseStatus });
      }
      const queued = pendingOnConnect;
      pendingOnConnect = [];
      const stream = new ReadableStream({
        start(controller) {
          live = controller;
          for (const frame of queued) {
            controller.enqueue(encoder.encode(sseText(frame)));
          }
          init.signal?.addEventListener('abort', () => {
            if (live === controller) live = null;
            try {
              controller.error(new Error('aborted'));
            } catch { /* stream already closed */ }
          });
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    if (pathname === '/v1/send/text' || pathname === '/v1/send/poll') {
      if (pathname === '/v1/send/text') texts.push(JSON.parse(init.body));
      return Response.json({ id: `sent-${Date.now()}` });
    }
    return Response.json({});
  }

  return {
    fetchImpl,
    texts,
    lastEventIds,
    get sseConnections() {
      return lastEventIds.length;
    },
    setHealth(next) {
      health = { ...next };
    },
    setSseStatus(status) {
      sseStatus = status;
    },
    queueOnNextConnect(frame) {
      pendingOnConnect.push(frame);
    },
    publish(frame) {
      live?.enqueue(encoder.encode(sseText(frame)));
    },
    write(chunk) {
      live.enqueue(encoder.encode(chunk));
    },
    dropSse() {
      const controller = live;
      live = null;
      controller?.close();
    },
  };
}

function createHarness(t, initialHealth, env = {}, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-id-lifecycle-'))) {
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const bridge = createFakeBridge(initialHealth);
  const transport = createWhatsmeowTransport({
    env,
    baseUrl: 'http://127.0.0.1:1',
    token: 'lifecycle-test-token',
    cursorPath: path.join(dir, 'cursor.json'),
    fetchImpl: bridge.fetchImpl,
    reconnectBaseMs: 10,
    reconnectMaxMs: 20,
  });
  t.after(() => transport.destroy());

  const stores = {
    recentContext: createRecentContext({ filePath: path.join(dir, 'context.json') }),
    reviewQueue: createReviewQueue({ filePath: path.join(dir, 'queue.json') }),
    llmCooldownStore: createLlmReviewCooldownStore({ filePath: path.join(dir, 'cooldown.json'), env: {} }),
    botContactNames: createBotContactNames({ filePath: path.join(dir, 'names.json') }),
    userRestoredChats: createUserRestoredChats({ filePath: path.join(dir, 'restored.json') }),
  };

  const events = {
    ready: 0,
    disconnected: /** @type {string[]} */ ([]),
    qr: /** @type {string[]} */ ([]),
    authFailure: /** @type {string[]} */ ([]),
  };

  attachHandlers(transport, {
    ...stores,
    env,
    operator: createOperatorState({ env: { OPERATOR_MODE: 'automatic', ...env }, filePath: path.join(dir, 'mode.json') }),
    pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
    maskClient: createStubJevlikeClient(),
  });

  transport.on('ready', () => {
    events.ready += 1;
  });
  transport.on('disconnected', (reason) => {
    events.disconnected.push(String(reason));
  });
  transport.on('qr', (code) => {
    events.qr.push(String(code));
  });
  transport.on('auth_failure', (reason) => {
    events.authFailure.push(String(reason));
  });

  function assertAllStoresBoundTo(expectedAccountId, context) {
    assert.equal(transport.getSelfWid(), expectedAccountId, `${context}: transport.getSelfWid()`);
    for (const [name, store] of Object.entries(stores)) {
      assert.equal(
        store.accountId(),
        expectedAccountId,
        `${context}: ${name}.accountId() must match transport.getSelfWid()`,
      );
    }
  }

  function seedAccountAState() {
    stores.userRestoredChats.record(PEER_CHAT);
    stores.botContactNames.record({ id: PEER_CHAT }, '85266660000', '（可疑推銷）');
    stores.llmCooldownStore.set(PEER_CHAT, Date.now());
    stores.recentContext.push(PEER_CHAT, 'account A turn', {
      fromMe: false,
      messageId: 'seed-a-1',
    });
    stores.reviewQueue.add({
      pollId: 'poll-a-1',
      messageId: 'msg-a-1',
      chatId: PEER_CHAT,
      from: PEER_CHAT,
      digits: '85266660000',
      senderName: 'Stranger',
      body: 'scam',
      reason: 'scam',
      createdAt: new Date().toISOString(),
      resolved: false,
    });
  }

  return { dir, bridge, transport, stores, events, assertAllStoresBoundTo, seedAccountAState };
}

describe('journal recovery through the owner handlers', () => {
  const env = { OPERATOR_MODE: 'guided', LLM_REVIEW_API_URL: 'http://model.invalid/v1' };
  const health = { state: 'ready', selfWid: ACCOUNT_A, storeId: 'store-a' };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const askStatus = (bridge, owner) => bridge.publish({
    id: 'ep:10', event: 'message_create',
    payload: { type: 'message_create', data: { id: 'status-' + owner, from: owner, fromMe: true, body: '狀態' } },
  });

  it('saves an undelivered interval, retries on restart, and never shows it to a different owner', async (t) => {
    let now = Date.parse('2026-01-02T01:00:00Z');
    t.mock.method(Date, 'now', () => now);
    const h = createHarness(t, health, env);
    await h.transport.initialize();
    h.bridge.publish({ id: 'ep:8', event: 'authenticated', payload: { type: 'authenticated', at: now } });
    h.bridge.publish({ event: 'replay_gap', payload: { type: 'replay_gap', data: { complete: true } } });
    await settle();
    assert.deepEqual(h.bridge.texts, []);
    now += 120000;
    t.mock.method(h.transport, 'sendText', async () => ({ id: null }));
    h.bridge.publish({
      id: 'ep:9', event: 'replay_gap',
      payload: { type: 'replay_gap', data: { complete: false, reason: 'unknown_cursor' } },
    });
    await settle();
    assert.equal(h.transport.sendText.mock.callCount(), 1);
    await h.transport.destroy();
    const retry = createHarness(t, health, env, h.dir);
    await retry.transport.initialize();
    await settle();
    assert.deepEqual(retry.bridge.lastEventIds, ['ep:9']);
    assert.equal(retry.bridge.texts.length, 1);
    assert.equal(retry.bridge.texts[0].chatId, ACCOUNT_A);
    assert.match(retry.bridge.texts[0].text, /09:00.*09:02.*可能漏咗檢查。\n請睇返嗰陣收到嘅訊息。/);
    await retry.transport.destroy();

    const delivered = createHarness(t, health, env, h.dir);
    await delivered.transport.initialize();
    await settle();
    assert.deepEqual(delivered.bridge.texts, []);
    askStatus(delivered.bridge, ACCOUNT_A);
    await settle();
    assert.match(delivered.bridge.texts.at(-1).text, /09:00.*09:02.*可能漏咗檢查/);
    await delivered.transport.destroy();

    const switched = createHarness(t, { ...health, selfWid: ACCOUNT_B }, env, h.dir);
    await switched.transport.initialize();
    assert.deepEqual(switched.bridge.lastEventIds, ['']);
    askStatus(switched.bridge, ACCOUNT_B);
    await settle();
    assert.equal(switched.bridge.texts.length, 1);
    assert.equal(switched.bridge.texts[0].chatId, ACCOUNT_B);
    assert.doesNotMatch(switched.bridge.texts[0].text, /可能漏咗檢查|09:00|09:02/);
  });

  it('retries journal reads at the committed position and warns once with an unknown start time', async (t) => {
    const h = createHarness(t, health, env);
    await h.transport.initialize();
    h.bridge.publish({ id: 'ep:4', event: 'authenticated', payload: { type: 'authenticated' } });
    await settle();
    for (let attempt = 1; attempt <= 2; attempt++) {
      h.bridge.publish({
        id: 'ep:55', event: 'replay_gap',
        payload: { type: 'replay_gap', data: { reason: 'journal_read', complete: false, retry: true } },
      });
      await waitFor(() => h.bridge.sseConnections === 1 + attempt);
      assert.equal(h.bridge.lastEventIds.at(-1), 'ep:4');
    }
    h.bridge.publish({ event: 'replay_gap', payload: { type: 'replay_gap', data: { complete: true } } });
    await settle();
    assert.equal(h.bridge.texts.length, 1);
    assert.equal(h.bridge.texts[0].text, prefixBotMessage('有啲訊息可能漏咗檢查。\n請睇返最近收到嘅訊息。'));
  });

  it('replaces a cursor beyond the live boundary and reports a later same-owner store rotation', async (t) => {
    const h = createHarness(t, health, env);
    await h.transport.initialize();
    h.bridge.publish({ id: 'ep:99', event: 'authenticated', payload: { type: 'authenticated' } });
    await settle();
    h.bridge.publish({
      id: 'ep:8', event: 'replay_gap',
      payload: { type: 'replay_gap', data: { reason: 'unknown_cursor' } },
    });
    await settle();
    assert.equal(h.bridge.texts.length, 1);
    h.bridge.dropSse();
    await waitFor(() => h.bridge.sseConnections === 2);
    assert.equal(h.bridge.lastEventIds[1], 'ep:8');
    h.bridge.setHealth({ ...health, storeId: 'rotated' });
    h.bridge.publish({
      id: 'new:1', event: 'ready',
      payload: { type: 'ready', data: { selfWid: ACCOUNT_A, storeId: 'rotated' } },
    });
    await settle();
    assert.equal(h.bridge.texts.length, 2);
    assert.match(h.bridge.texts[1].text, /可能漏咗檢查/);
    h.bridge.dropSse();
    await waitFor(() => h.bridge.sseConnections === 3);
    assert.equal(h.bridge.lastEventIds[2], 'new:1');
  });
});

describe('stalled bridge stream through the owner handlers', () => {
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  async function start(t, env = {}) {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-01-02T01:00:00Z') });
    const h = createHarness(t, {
      state: 'ready', selfWid: ACCOUNT_A, storeId: 'store-a',
    }, { OPERATOR_MODE: 'guided', LLM_REVIEW_API_URL: 'http://model.invalid/v1', ...env });
    await h.transport.initialize();
    await settle();
    return {
      ...h,
      async advance(ms) {
        t.mock.timers.tick(ms);
        await settle();
      },
    };
  }

  it('reconnects after three missed pings from the committed cursor and reports one possible gap', async (t) => {
    const h = await start(t);
    for (let i = 0; i < 6; i++) {
      await h.advance(20000);
      h.bridge.write(': pi');
      await settle();
      h.bridge.write('ng\r\n\r\n');
      await settle();
    }
    await h.advance(30000);
    h.bridge.publish({ id: 'ep:1', event: 'authenticated', payload: { type: 'authenticated' } });
    await settle();
    await h.advance(40000);
    h.bridge.write(': other\n\ndata: invalid\n\ndata: {}\n\n: pi');
    await h.advance(19999);
    assert.deepEqual(h.events.disconnected, []);
    assert.equal(h.bridge.sseConnections, 1);
    await h.advance(1);
    assert.deepEqual(h.events.disconnected, ['sse_stalled']);
    h.assertAllStoresBoundTo(ACCOUNT_A, 'stalled stream');
    await h.advance(10);
    assert.deepEqual(h.bridge.lastEventIds, ['', 'ep:1']);
    assert.equal(h.events.ready, 1, 'headers alone cannot resolve a stall');
    await h.advance(60000);
    await h.advance(10);
    assert.deepEqual(h.events.disconnected, ['sse_stalled']);
    assert.deepEqual(h.bridge.texts, []);
    assert.deepEqual(h.bridge.lastEventIds, ['', 'ep:1', 'ep:1']);
    h.bridge.write(': ping\n\n: ping\n\n');
    await settle();
    assert.equal(h.events.ready, 2);
    assert.equal(h.bridge.texts.length, 1);
    assert.equal(h.bridge.texts[0].chatId, ACCOUNT_A);
    assert.match(h.bridge.texts[0].text, /09:02:30.*09:04:30.*可能漏咗檢查/);
    assert.match(h.bridge.texts[0].text, /請睇返嗰陣收到嘅訊息/);
    assert.doesNotMatch(h.bridge.texts[0].text, /SSE|檢查已恢復|成功檢查/);
    h.assertAllStoresBoundTo(ACCOUNT_A, 'resumed stream');
    await h.transport.destroy();
    await h.advance(180000);
    assert.equal(h.bridge.sseConnections, 3);
    assert.equal(h.events.disconnected.length, 1);
  });

  it('records an SSE stall and gap notice after a non-logout disconnect reset readiness', async (t) => {
    const h = await start(t);
    h.bridge.publish({ id: 'ep:1', event: 'disconnected', payload: { type: 'disconnected', data: { reason: 'network' } } });
    await settle();
    assert.deepEqual(h.events.disconnected, ['network']);
    await h.advance(60000);
    assert.deepEqual(h.events.disconnected, ['network', 'sse_stalled']);
    await h.advance(10);
    h.bridge.publish({ id: 'ep:2', event: 'ready', payload: { type: 'ready', data: { selfWid: ACCOUNT_A } } });
    await settle();
    assert.equal(h.bridge.texts.length, 1);
    assert.equal(h.bridge.texts[0].chatId, ACCOUNT_A);
    assert.match(h.bridge.texts[0].text, /可能漏咗檢查/);
  });

  it('retries a missing gap receipt and accepts an event as fresh stream activity', async (t) => {
    const h = await start(t, { WA_BRIDGE_SSE_IDLE_MS: '90000' });
    const send = t.mock.method(h.transport, 'sendText');
    send.mock.mockImplementationOnce(async () => ({ id: null }));
    await h.advance(89999);
    assert.deepEqual(h.events.disconnected, []);
    await h.advance(1);
    await h.advance(10);
    h.bridge.publish({ id: 'ep:2', event: 'ready', payload: { type: 'ready', data: { selfWid: ACCOUNT_A } } });
    await settle();
    assert.equal(send.mock.callCount(), 1);
    assert.deepEqual(h.bridge.texts, []);
    await h.advance(30000);
    assert.equal(h.bridge.texts.length, 1);
    assert.match(h.bridge.texts[0].text, /09:00:00.*09:01:30/);
    await h.advance(30000);
    assert.equal(send.mock.callCount(), 2);
  });

  it('keeps a stalled stream gap away from a different owner on reconnect', async (t) => {
    const h = await start(t);
    await h.advance(60000);
    h.bridge.setHealth({ state: 'ready', selfWid: ACCOUNT_B, storeId: 'store-b' });
    await h.advance(10);
    h.bridge.write(': ping\n\n');
    await settle();
    h.assertAllStoresBoundTo(ACCOUNT_B, 'replacement owner');
    assert.deepEqual(h.bridge.texts, []);
  });

  it('waits for WhatsApp to be ready when the first frame after a stall says disconnected', async (t) => {
    const h = await start(t);
    await h.advance(60000);
    await h.advance(10);
    h.bridge.publish({ event: 'disconnected', payload: { type: 'disconnected', data: { reason: 'network' } } });
    await h.advance(20000);
    assert.equal(h.events.ready, 1);
    assert.deepEqual(h.bridge.texts, []);
    h.bridge.publish({ event: 'ready', payload: { type: 'ready', data: { selfWid: ACCOUNT_A } } });
    await settle();
    assert.equal(h.bridge.texts.length, 1);
    assert.match(h.bridge.texts[0].text, /09:00:00.*09:01:20/);
  });
});

describe('transport self-identity lifecycle invariant: every identity change rebinds all per-account stores', () => {
  it('initialize against ready bridge binds all 5 stores; cold awaiting_qr emits no spurious disconnect', async (t) => {
    const cold = createHarness(t, {
      ok: true,
      state: 'awaiting_qr',
      connected: true,
      loggedIn: false,
      storeId: 'store-cold',
    });
    await cold.transport.initialize();
    assert.equal(cold.transport.getSelfWid(), null);
    assert.equal(cold.events.ready, 0);
    assert.deepEqual(cold.events.disconnected, []);

    const warm = createHarness(t, {
      ok: true,
      state: 'ready',
      connected: true,
      loggedIn: true,
      selfWid: ACCOUNT_A,
      selfLid: ACCOUNT_A_LID,
      storeId: 'store-a',
    });
    await warm.transport.initialize();
    assert.equal(warm.events.ready, 1);
    warm.assertAllStoresBoundTo(ACCOUNT_A, 'warm initialize');
  });

  const RECONNECT_CASES = [
    {
      name: 'SSE reconnect to same ready account emits no duplicate ready and keeps stores on Account A',
      nextHealth: {
        ok: true,
        state: 'ready',
        connected: true,
        loggedIn: true,
        selfWid: ACCOUNT_A,
        selfLid: ACCOUNT_A_LID,
        storeId: 'store-a',
      },
      expectedAccount: ACCOUNT_A,
      expectedReadyDelta: 0,
      expectedDisconnectDelta: 0,
      expectAccountAStateVisible: true,
      expectAccountALidSelf: true,
    },
    {
      name: 'SSE reconnect after account switch (ready, selfLid omitted, with epoch-B ready frame) emits ready once and rebinds all 5 stores to Account B',
      nextHealth: {
        ok: true,
        state: 'ready',
        connected: true,
        loggedIn: true,
        selfWid: ACCOUNT_B,
        storeId: 'store-b',
      },
      onConnectFrame: {
        id: 'epoch-b:1',
        event: 'ready',
        payload: { type: 'ready', data: { selfWid: ACCOUNT_B } },
      },
      expectedAccount: ACCOUNT_B,
      expectedReadyDelta: 1,
      expectedDisconnectDelta: 0,
      expectAccountAStateVisible: false,
      expectAccountALidSelf: false,
      expectReviewClosedAccountChanged: true,
    },
    {
      name: 'SSE reconnect after account switch (ready, no SSE ready frame replayed) still emits ready and rebinds all 5 stores to Account B',
      nextHealth: {
        ok: true,
        state: 'ready',
        connected: true,
        loggedIn: true,
        selfWid: ACCOUNT_B,
        selfLid: ACCOUNT_B_LID,
        storeId: 'store-b',
      },
      expectedAccount: ACCOUNT_B,
      expectedReadyDelta: 1,
      expectedDisconnectDelta: 0,
      expectAccountAStateVisible: false,
      expectAccountALidSelf: false,
      expectReviewClosedAccountChanged: true,
    },
    {
      name: 'SSE reconnect after logout (awaiting_qr with empty selfWid) emits logout disconnect and unscopes all 5 stores',
      nextHealth: {
        ok: true,
        state: 'awaiting_qr',
        connected: true,
        loggedIn: false,
        selfWid: '',
        selfLid: '',
        storeId: 'store-c',
      },
      expectedAccount: null,
      expectedReadyDelta: 0,
      expectedDisconnectDelta: 1,
      expectLogoutDisconnect: true,
      expectAccountAStateVisible: false,
      expectAccountALidSelf: false,
      expectReviewHeldForA: true,
    },
    {
      name: 'SSE reconnect after logout with selfWid/selfLid omitted (Go omitempty) emits logout disconnect and unscopes all 5 stores',
      nextHealth: {
        ok: true,
        state: 'awaiting_qr',
        connected: true,
        loggedIn: false,
        storeId: 'store-c',
      },
      expectedAccount: null,
      expectedReadyDelta: 0,
      expectedDisconnectDelta: 1,
      expectLogoutDisconnect: true,
      expectAccountAStateVisible: false,
      expectAccountALidSelf: false,
      expectReviewHeldForA: true,
    },
    {
      name: 'SSE reconnect while connecting with loggedIn:false and no selfWid emits logout disconnect and unscopes all 5 stores',
      nextHealth: {
        ok: true,
        state: 'connecting',
        connected: false,
        loggedIn: false,
        storeId: 'store-c',
      },
      expectedAccount: null,
      expectedReadyDelta: 0,
      expectedDisconnectDelta: 1,
      expectLogoutDisconnect: true,
      expectAccountAStateVisible: false,
      expectAccountALidSelf: false,
      expectReviewHeldForA: true,
    },
    {
      name: 'SSE reconnect while connecting with same selfWid (transient WA disconnect) emits non-logout disconnect and keeps Account A stores',
      nextHealth: {
        ok: true,
        state: 'connecting',
        connected: false,
        loggedIn: false,
        selfWid: ACCOUNT_A,
        selfLid: ACCOUNT_A_LID,
        storeId: 'store-a',
      },
      expectedAccount: ACCOUNT_A,
      expectedReadyDelta: 0,
      expectedDisconnectDelta: 1,
      expectLogoutDisconnect: false,
      expectAccountAStateVisible: true,
      expectAccountALidSelf: true,
    },
    {
      name: 'SSE reconnect while connecting with different selfWid emits logout disconnect so Account A stores clear before Account B ready',
      nextHealth: {
        ok: true,
        state: 'connecting',
        connected: false,
        loggedIn: false,
        selfWid: ACCOUNT_B,
        storeId: 'store-b',
      },
      expectedAccount: null,
      expectedReadyDelta: 0,
      expectedDisconnectDelta: 1,
      expectLogoutDisconnect: true,
      expectAccountAStateVisible: false,
      expectAccountALidSelf: false,
      expectReviewHeldForA: true,
    },
  ];

  for (const tc of RECONNECT_CASES) {
    it(tc.name, async (t) => {
      const h = createHarness(t, {
        ok: true,
        state: 'ready',
        connected: true,
        loggedIn: true,
        selfWid: ACCOUNT_A,
        selfLid: ACCOUNT_A_LID,
        storeId: 'store-a',
      });
      await h.transport.initialize();
      await waitFor(() => h.bridge.sseConnections === 1);
      h.assertAllStoresBoundTo(ACCOUNT_A, 'initial');
      h.seedAccountAState();

      const readyBefore = h.events.ready;
      const disconnectBefore = h.events.disconnected.length;

      h.bridge.setHealth(tc.nextHealth);
      if (tc.onConnectFrame) h.bridge.queueOnNextConnect(tc.onConnectFrame);
      h.bridge.dropSse();
      await waitFor(() => h.bridge.sseConnections >= 2);
      // Let any queued SSE frames on the reconnected stream settle.
      await new Promise((resolve) => setTimeout(resolve, 30));

      assert.equal(h.events.ready - readyBefore, tc.expectedReadyDelta, 'ready event count delta');
      assert.equal(
        h.events.disconnected.length - disconnectBefore,
        tc.expectedDisconnectDelta,
        'disconnected event count delta',
      );
      if (tc.expectLogoutDisconnect === true) {
        assert.match(h.events.disconnected.at(-1) || '', /logged[_ -]?out|logout/i);
      } else if (tc.expectLogoutDisconnect === false) {
        assert.doesNotMatch(h.events.disconnected.at(-1) || '', /logged[_ -]?out|logout/i);
      }
      h.assertAllStoresBoundTo(tc.expectedAccount, 'after reconnect');
      assert.equal(h.stores.userRestoredChats.has(PEER_CHAT), tc.expectAccountAStateVisible);
      assert.equal(h.stores.botContactNames.wroteForNumber('85266660000', '（可疑推銷）'), tc.expectAccountAStateVisible);
      assert.equal(Boolean(h.stores.llmCooldownStore.get(PEER_CHAT)), tc.expectAccountAStateVisible);
      assert.equal(h.stores.recentContext.hasChats(), tc.expectAccountAStateVisible);
      assert.equal(await h.transport.isSelfChatId(ACCOUNT_A_LID), tc.expectAccountALidSelf);
      if (tc.expectReviewHeldForA) {
        const entry = h.stores.reviewQueue.get('poll-a-1');
        assert.equal(entry && entry.resolved, false, 'Account A open review card must remain unresolved while held');
        assert.equal(entry && entry.heldFor, ACCOUNT_A, 'Account A open review card must be held');
      }
      if (tc.expectReviewClosedAccountChanged) {
        const entry = h.stores.reviewQueue.get('poll-a-1');
        assert.equal(entry && entry.resolved, true, 'Account A open review card must be closed on switch to B');
        assert.equal(entry && entry.voidReason, 'account_changed', 'Account A card voidReason must be account_changed');
      }
    });
  }

  it('live SSE events (ready switch, empty ready, qr, malformed qr, disconnected, auth_failure) keep stores synced with selfWid', async (t) => {
    const h = createHarness(t, {
      ok: true,
      state: 'ready',
      connected: true,
      loggedIn: true,
      selfWid: ACCOUNT_A,
      selfLid: ACCOUNT_A_LID,
      storeId: 'store-a',
    });
    await h.transport.initialize();
    await waitFor(() => h.bridge.sseConnections === 1);
    h.seedAccountAState();

    // Malformed qr (empty string) must not silently clear selfWid without emitting qr/disconnected
    h.bridge.publish({ id: 'live:1', event: 'qr', payload: { type: 'qr', data: { qr: '' } } });
    await new Promise((resolve) => setTimeout(resolve, 25));
    h.assertAllStoresBoundTo(ACCOUNT_A, 'after malformed qr');

    // Non-logout disconnect keeps Account A stores
    h.bridge.publish({ id: 'live:2', event: 'disconnected', payload: { type: 'disconnected', data: { reason: 'network' } } });
    await waitFor(() => h.events.disconnected.includes('network'));
    h.assertAllStoresBoundTo(ACCOUNT_A, 'after non-logout disconnect');

    // Direct SSE ready switches Account A -> Account B
    h.bridge.publish({ id: 'live:3', event: 'ready', payload: { type: 'ready', data: { selfWid: ACCOUNT_B } } });
    await waitFor(() => h.transport.getSelfWid() === ACCOUNT_B);
    h.assertAllStoresBoundTo(ACCOUNT_B, 'after SSE ready switch to B');
    assert.equal(await h.transport.isSelfChatId(ACCOUNT_A_LID), false);

    // SSE ready with empty selfWid while bound to B must clear stores via logout disconnect
    h.bridge.publish({ id: 'live:4', event: 'ready', payload: { type: 'ready', data: { selfWid: '' } } });
    await waitFor(() => h.transport.getSelfWid() === null);
    h.assertAllStoresBoundTo(null, 'after SSE ready with empty selfWid');

    // Re-bind to Account A, then SSE auth_failure must clear stores
    h.bridge.publish({ id: 'live:5', event: 'ready', payload: { type: 'ready', data: { selfWid: ACCOUNT_A, selfLid: ACCOUNT_A_LID } } });
    await waitFor(() => h.transport.getSelfWid() === ACCOUNT_A);
    h.assertAllStoresBoundTo(ACCOUNT_A, 'after relink to A');

    h.bridge.publish({ id: 'live:6', event: 'auth_failure', payload: { type: 'auth_failure', data: { reason: 'expired' } } });
    await waitFor(() => h.events.authFailure.includes('expired'));
    h.assertAllStoresBoundTo(null, 'after SSE auth_failure');

    // Re-bind to Account A, then valid qr clears stores
    h.bridge.publish({ id: 'live:7', event: 'ready', payload: { type: 'ready', data: { selfWid: ACCOUNT_A } } });
    await waitFor(() => h.transport.getSelfWid() === ACCOUNT_A);
    h.bridge.publish({ id: 'live:8', event: 'qr', payload: { type: 'qr', data: { qr: 'qr-payload' } } });
    await waitFor(() => h.events.qr.includes('qr-payload'));
    h.assertAllStoresBoundTo(null, 'after valid qr');
  });

  for (const status of [401, 403]) {
    it(`SSE reconnect bridge token rejection (HTTP ${status}) surfaces auth_failure without clearing identity or stores`, async (t) => {
      const h = createHarness(t, {
        ok: true,
        state: 'ready',
        connected: true,
        loggedIn: true,
        selfWid: ACCOUNT_A,
        selfLid: ACCOUNT_A_LID,
        storeId: 'store-a',
      });
      await h.transport.initialize();
      await waitFor(() => h.bridge.sseConnections === 1);
      h.seedAccountAState();

      const disconnectedBefore = h.events.disconnected.length;
      h.bridge.setSseStatus(status);
      h.bridge.dropSse();
      await waitFor(() => h.events.authFailure.some((r) => r.includes(`HTTP ${status}`)));
      await new Promise((r) => setTimeout(r, 80));

      assert.equal(
        h.events.disconnected.length,
        disconnectedBefore,
        `HTTP ${status} bridge auth rejection must not emit disconnected`,
      );
      assert.equal(h.transport.getSelfLid(), ACCOUNT_A_LID, 'Account A LID must stay intact');
      h.assertAllStoresBoundTo(ACCOUNT_A, `after SSE HTTP ${status}`);
      assert.equal(
        h.stores.recentContext.hasChats(),
        true,
        'recentContext must not be cleared on bridge token rejection',
      );
      assert.equal(h.stores.userRestoredChats.has(PEER_CHAT), true);
      assert.equal(h.stores.botContactNames.wroteForNumber('85266660000', '（可疑推銷）'), true);
      assert.equal(Boolean(h.stores.llmCooldownStore.get(PEER_CHAT)), true);
      assert.equal(h.stores.reviewQueue.get('poll-a-1')?.resolved, false);
    });
  }

  it('SSE reconnect A -> B -> A preserves Account A state without leaking Account B state', async (t) => {
    const h = createHarness(t, {
      ok: true,
      state: 'ready',
      connected: true,
      loggedIn: true,
      selfWid: ACCOUNT_A,
      selfLid: ACCOUNT_A_LID,
      storeId: 'store-a',
    });
    await h.transport.initialize();
    await waitFor(() => h.bridge.sseConnections === 1);
    h.seedAccountAState();

    // Switch to B via SSE reconnect
    h.bridge.setHealth({
      ok: true,
      state: 'ready',
      connected: true,
      loggedIn: true,
      selfWid: ACCOUNT_B,
      storeId: 'store-b',
    });
    h.bridge.dropSse();
    await waitFor(() => h.bridge.sseConnections >= 2);
    await waitFor(() => h.stores.userRestoredChats.accountId() === ACCOUNT_B);
    h.stores.userRestoredChats.record('85277770000@c.us');

    // Switch back to A via SSE reconnect
    h.bridge.setHealth({
      ok: true,
      state: 'ready',
      connected: true,
      loggedIn: true,
      selfWid: ACCOUNT_A,
      selfLid: ACCOUNT_A_LID,
      storeId: 'store-a',
    });
    h.bridge.dropSse();
    await waitFor(() => h.bridge.sseConnections >= 3);
    await waitFor(() => h.stores.userRestoredChats.accountId() === ACCOUNT_A);
    h.assertAllStoresBoundTo(ACCOUNT_A, 'after A -> B -> A');
    assert.equal(h.stores.userRestoredChats.has(PEER_CHAT), true);
    assert.equal(h.stores.userRestoredChats.has('85277770000@c.us'), false);
  });

  it('auto-started bridge respawn after crash rebinds stores on account switch and unscopes on logout', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-respawn-id-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const runFile = path.join(dir, 'run.txt');
    const mockBin = path.join(dir, 'mock-bridge.js');
    fs.writeFileSync(
      mockBin,
      [
        "'use strict';",
        "const fs = require('fs');",
        "const http = require('http');",
        `const runFile = ${JSON.stringify(runFile)};`,
        "const run = fs.existsSync(runFile) ? Number(fs.readFileSync(runFile, 'utf8')) + 1 : 1;",
        "fs.writeFileSync(runFile, String(run));",
        "const host = process.env.WA_BRIDGE_HOST || '127.0.0.1';",
        "const port = Number(process.env.WA_BRIDGE_PORT);",
        "const token = process.env.WA_BRIDGE_TOKEN;",
        "const healthByRun = {",
        `  1: { ok: true, state: 'ready', connected: true, loggedIn: true, selfWid: ${JSON.stringify(ACCOUNT_A)}, selfLid: ${JSON.stringify(ACCOUNT_A_LID)}, storeId: 's1' },`,
        `  2: { ok: true, state: 'ready', connected: true, loggedIn: true, selfWid: ${JSON.stringify(ACCOUNT_B)}, storeId: 's2' },`,
        "  3: { ok: true, state: 'awaiting_qr', connected: true, loggedIn: false, storeId: 's3' },",
        "};",
        "const srv = http.createServer((req, res) => {",
        "  if (req.url === '/health') {",
        "    res.writeHead(200, { 'content-type': 'application/json' });",
        "    res.end(JSON.stringify(healthByRun[run] || healthByRun[3]));",
        "    return;",
        "  }",
        "  if (req.headers.authorization !== 'Bearer ' + token) { res.writeHead(401); res.end(); return; }",
        "  if (req.url === '/v1/events') {",
        "    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });",
        "    res.flushHeaders();",
        "    if (run < 3) setTimeout(() => process.exit(2), 60);",
        "    return;",
        "  }",
        "  res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}');",
        "});",
        "srv.listen(port, host);",
      ].join('\n'),
    );

    const transport = createWhatsmeowTransport({
      autoStart: true,
      binPath: process.execPath,
      binArgs: [mockBin],
      cursorPath: path.join(dir, 'cursor.json'),
      reconnectBaseMs: 25,
      reconnectMaxMs: 50,
      timeoutMs: 4000,
    });
    t.after(() => transport.destroy());

    const stores = {
      recentContext: createRecentContext({ filePath: path.join(dir, 'context.json') }),
      reviewQueue: createReviewQueue({ filePath: path.join(dir, 'queue.json') }),
      llmCooldownStore: createLlmReviewCooldownStore({ filePath: path.join(dir, 'cooldown.json'), env: {} }),
      botContactNames: createBotContactNames({ filePath: path.join(dir, 'names.json') }),
      userRestoredChats: createUserRestoredChats({ filePath: path.join(dir, 'restored.json') }),
    };

    const seenAccounts = [];
    attachHandlers(transport, {
      ...stores,
      operator: createOperatorState({ env: { OPERATOR_MODE: 'automatic' }, filePath: path.join(dir, 'mode.json') }),
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      maskClient: createStubJevlikeClient(),
    });
    transport.on('ready', () => seenAccounts.push(`ready:${stores.userRestoredChats.accountId()}`));
    transport.on('disconnected', (reason) =>
      seenAccounts.push(`disconnected:${reason}:${stores.userRestoredChats.accountId()}`),
    );

    await transport.initialize();
    await waitFor(() => seenAccounts.includes(`ready:${ACCOUNT_B}`), 4000);
    await waitFor(() => seenAccounts.includes('disconnected:logged_out:null'), 4000);
    assert.equal(transport.getSelfWid(), null);
    for (const store of Object.values(stores)) {
      assert.equal(store.accountId(), null);
    }
  });
});
