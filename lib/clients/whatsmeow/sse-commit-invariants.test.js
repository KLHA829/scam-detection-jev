'use strict';

// Class-wide invariant: every SSE frame the transport accepts finishes its cursor commit,
// whatever the event type and however its handling ends. One leaked commit stalls the
// cursor forever, so a restart would replay (and re-handle) every later DM.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
require('../../../scripts/block-log-test-setup');

const { createWhatsmeowTransport } = require('./index');
const { withDb } = require('../../store/db');

function readCursorState(filePath) {
  if (!fs.existsSync(filePath)) return { cursorsByStore: {}, checkpoints: {} };
  return withDb(filePath, (db) => {
    const cursorsByStore = Object.fromEntries(
      db.prepare('SELECT store_key, cursor_id FROM bridge_cursors WHERE is_legacy_url = 0').all()
        .map((row) => [String(row.store_key), String(row.cursor_id)]),
    );
    const checkpoints = Object.fromEntries(
      db.prepare('SELECT store_key, data_json FROM bridge_checkpoints').all()
        .map((row) => [String(row.store_key), JSON.parse(String(row.data_json))]),
    );
    return { cursorsByStore, checkpoints };
  });
}

const STORE_ID = 'invariant-store';
const SELF_WID = '85299990000@c.us';
const PEER = '85261112222@c.us';
const PROBE_ID = 'inv:1';
const TRAILING_ID = 'inv:2';
const PROBE_MSG_ID = 'probe-msg';
const TRAILING_MSG_ID = 'trailing-msg';

// JSON can carry objects whose own `toString`/`valueOf` keys are not callable; coercing one throws.
const HOSTILE = { toString: 1, valueOf: 1 };

const message = (overrides = {}) => ({
  id: PROBE_MSG_ID,
  chatId: PEER,
  from: PEER,
  fromMe: false,
  type: 'chat',
  body: 'hello',
  ...overrides,
});

/** Every event type `dispatchBridgeEvent` routes, plus one it does not know. */
const EVENT_DATA = {
  qr: { qr: 'qr-code' },
  authenticated: {},
  auth_failure: { reason: 'logged_out' },
  ready: { selfWid: SELF_WID },
  disconnected: { reason: 'network' },
  message: message(),
  message_create: message({ chatId: SELF_WID, from: SELF_WID, fromMe: true, body: 'help' }),
  message_edit: message({ newBody: 'edited', prevBody: 'hello' }),
  message_revoke: message({ body: '' }),
  vote_update: { parentMessageId: 'poll-1', selectedOptions: ['1'] },
  replay_gap: { reason: 'evicted', recovered: 1, complete: true },
  chat_archived: { chatId: PEER, archived: false, wasArchived: true },
  unknown_event: { anything: true },
};

const HOSTILE_DATA = Object.fromEntries(
  [
    'id', 'chatId', 'from', 'author', 'body', 'type', 'notifyName', 'quotedId', 'newBody', 'prevBody',
    'parentMessageId', 'reason', 'recovered', 'complete', 'archived', 'wasArchived', 'qr', 'selfWid',
    'selfLid', 'isGroup', 'isChannel',
  ].map((key) => [key, HOSTILE]),
);
HOSTILE_DATA.selectedOptions = [HOSTILE];

/**
 * Edge states a frame can meet; `frame` overrides how the probe frame is built.
 * @type {Record<string, { frame?: (type: string) => object, seedHandledSelf?: boolean, degraded?: boolean, throwingListeners?: boolean }>}
 */
const EDGE_STATES = {
  normal: {},
  degraded_state_store: { degraded: true },
  duplicate_self_message_id: { seedHandledSelf: true },
  throwing_listener: { throwingListeners: true },
  malformed_payload: { frame: (type) => ({ id: PROBE_ID, event: type, payload: { type, data: HOSTILE_DATA } }) },
  non_object_payload: { frame: (type) => ({ id: PROBE_ID, event: type, payload: `${type}-not-an-object` }) },
  cursorless_frame: { frame: (type) => ({ event: type, payload: { type, data: EVENT_DATA[type] } }) },
};

function sseText({ id, event, payload }) {
  return `${id ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
}

/** In-process bridge: serves /health, replays its journal after `Last-Event-ID`, records every cursor. */
function createFakeBridge() {
  const encoder = new TextEncoder();
  let health = { ok: true, state: 'ready', connected: true, loggedIn: true, selfWid: SELF_WID, storeId: STORE_ID };
  /** @type {Array<{ id?: string, text: string }>} */
  const journal = [];
  const lastEventIds = [];
  /** @type {ReadableStreamDefaultController | null} */
  let live = null;

  async function fetchImpl(url, init = {}) {
    const { pathname } = new URL(url);
    if (pathname === '/health') {
      return Response.json(health);
    }
    if (pathname !== '/v1/events') return Response.json({});
    const cursor = (init.headers && init.headers['Last-Event-ID']) || '';
    lastEventIds.push(cursor);
    const from = cursor ? journal.findIndex((f) => f.id === cursor) + 1 : 0;
    const stream = new ReadableStream({
      start(controller) {
        live = controller;
        for (const f of journal.slice(from)) controller.enqueue(encoder.encode(f.text));
        init.signal?.addEventListener('abort', () => {
          if (live === controller) live = null;
          try {
            controller.error(new Error('aborted'));
          } catch { /* stream already closed */ }
        });
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }

  return {
    fetchImpl,
    lastEventIds,
    setHealth(next) {
      health = next;
    },
    publish(frame) {
      const text = sseText(frame);
      journal.push({ id: frame.id, text });
      live?.enqueue(encoder.encode(text));
    },
    disconnect() {
      const controller = live;
      live = null;
      controller?.close();
    },
  };
}

async function waitFor(predicate, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`condition not met within ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function runCase(t, type, state) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-sse-commit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cursorPath = path.join(dir, 'cursor.json');
  withDb(cursorPath, (db) => {
    if (state.seedHandledSelf) {
      db.prepare('INSERT OR IGNORE INTO bridge_handled_self_ids (message_id) VALUES (?)').run(PROBE_MSG_ID);
    }
  });
  if (state.degraded) {
    const realOpen = fs.openSync;
    fs.openSync = function busyCursorOpen(target, ...rest) {
      if (typeof target === 'string' && path.resolve(target) === path.resolve(cursorPath)) {
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      }
      return realOpen.call(this, target, ...rest);
    };
    t.after(() => {
      fs.openSync = realOpen;
    });
  }

  const bridge = createFakeBridge();
  const transport = createWhatsmeowTransport({
    baseUrl: 'http://127.0.0.1:1',
    token: 'invariant-token',
    cursorPath,
    fetchImpl: bridge.fetchImpl,
    reconnectBaseMs: 5,
    reconnectMaxMs: 5,
  });
  t.after(() => transport.destroy());

  if (state.throwingListeners) {
    for (const event of Object.keys(EVENT_DATA)) {
      transport.on(event, () => {
        throw new Error(`sync ${event} listener failure`);
      });
      transport.on(event, async () => {
        throw new Error(`async ${event} listener failure`);
      });
    }
  }
  const delivered = [];
  const gaps = [];
  transport.on('message', (msg) => delivered.push(msg.id));
  transport.on('replay_gap', (gap) => gaps.push(gap));

  await transport.initialize();
  const probe = state.frame
    ? state.frame(type)
    : { id: PROBE_ID, event: type, payload: { type, data: EVENT_DATA[type] } };
  bridge.publish(probe);
  // A chat is eligible for dispatch only once the link names its owner again.
  if (['qr', 'disconnected', 'auth_failure', 'ready'].includes(type)) {
    bridge.publish({ event: 'ready', payload: { type: 'ready', data: EVENT_DATA.ready } });
  }
  bridge.publish({ id: TRAILING_ID, event: 'message', payload: { type: 'message', data: message({ id: TRAILING_MSG_ID }) } });
  if (state.degraded) {
    // A durable reservation is impossible. Neither chat may act blindly.
    await waitFor(() => gaps.length > 0);
    assert.deepEqual(delivered, []);
  } else {
    await waitFor(() => delivered.includes(TRAILING_MSG_ID));
  }
  await new Promise((resolve) => setImmediate(resolve));

  const connections = bridge.lastEventIds.length;
  bridge.disconnect();
  await waitFor(() => bridge.lastEventIds.length > connections);
  assert.equal(
    bridge.lastEventIds.at(-1),
    TRAILING_ID,
    `${type} × ${Object.keys(EDGE_STATES).find((k) => EDGE_STATES[k] === state)} left its SSE commit pending`,
  );
  if (!state.degraded) {
    assert.equal(readCursorState(cursorPath).cursorsByStore[STORE_ID], TRAILING_ID);
  }
}

describe('SSE commit invariant: every accepted frame finishes its cursor commit', () => {
  for (const type of Object.keys(EVENT_DATA)) {
    for (const [stateName, state] of Object.entries(EDGE_STATES)) {
      it(`${type} × ${stateName} advances the cursor past the next frame`, (t) => runCase(t, type, state));
    }
  }
});

function recoveryHarness(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-sse-recovery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bridge = createFakeBridge();
  const cursorPath = path.join(dir, 'cursor.json');
  function client(file = cursorPath) {
    const transport = createWhatsmeowTransport({
      cursorPath: file,
      baseUrl: 'http://127.0.0.1:1',
      token: 'invariant-token',
      fetchImpl: bridge.fetchImpl,
      reconnectBaseMs: 5,
      reconnectMaxMs: 5,
    });
    t.after(() => transport.destroy());
    return transport;
  }
  function send(id, type, data = EVENT_DATA[type]) {
    bridge.publish({ id, event: type, payload: { type, data } });
  }
  const saved = () => readCursorState(cursorPath);
  return { bridge, client, cursorPath, send, saved };
}

const chatKinds = ['message', 'message_edit', 'message_revoke', 'message_create', 'vote_update', 'chat_archived'];
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('bounded recovery through the SSE adapter', () => {
  it('refreshes identity and store after a rotation during the initial handshake', async (t) => {
    const bridge = createFakeBridge();
    const other = '85288880000@c.us';
    const stores = [];
    const ready = [];
    const transport = createWhatsmeowTransport({
      baseUrl: 'http://127.0.0.1:1',
      token: 'invariant-token',
      cursorPath: null,
      async fetchImpl(url, init) {
        if (url.endsWith('/v1/events')) {
          stores.push(init.headers['X-WA-Bridge-Store-Id']);
          if (stores.length === 1) {
            bridge.setHealth({ state: 'ready', selfWid: other, storeId: 'new-store' });
            return Response.json({ error: 'bridge session changed' }, { status: 409 });
          }
        }
        return bridge.fetchImpl(url, init);
      },
    });
    t.after(() => transport.destroy());
    transport.on('ready', () => ready.push(transport.getSelfWid()));
    await transport.initialize();
    assert.deepEqual(stores, [STORE_ID, 'new-store']);
    assert.deepEqual(ready, [other]);
  });

  it('surfaces a gap even when readiness changes between health and the first event', async (t) => {
    const { client, send, bridge, saved } = recoveryHarness(t);
    bridge.setHealth({ state: 'connecting', storeId: STORE_ID });
    const transport = client();
    const gaps = [];
    transport.on('replay_gap', () => gaps.push(transport.getSelfWid()));
    await transport.initialize();
    bridge.setHealth({ state: 'ready', selfWid: SELF_WID, storeId: STORE_ID });
    send('ep:99', 'replay_gap', { reason: 'unknown_cursor', complete: false });
    await settle();
    assert.deepEqual(gaps, [SELF_WID]);
    assert.equal(saved().cursorsByStore[STORE_ID], 'ep:99');
  });

  it('does not deliver an anonymous batch belonging to the previous owner', async (t) => {
    const { client, send, bridge } = recoveryHarness(t);
    const transport = client();
    const seen = [];
    for (const kind of [...chatKinds, 'replay_gap']) transport.on(kind, () => seen.push(kind));
    await transport.initialize();
    send('ep:1', 'ready', {});
    for (const [i, kind] of chatKinds.entries()) send('ep:' + (i + 2), kind);
    const other = '85288880000@c.us';
    bridge.setHealth({ state: 'ready', selfWid: other, storeId: STORE_ID });
    send('ep:8', 'ready', { selfWid: other, storeId: STORE_ID });
    await settle();
    assert.equal(transport.getSelfWid(), other);
    assert.deepEqual(seen, []);
  });

  for (const count of [200, 201, 300]) {
    it(`preserves the first of ${count} DMs through missing identity and reconnect`, async (t) => {
      const { bridge, client, cursorPath, send, saved } = recoveryHarness(t);
      bridge.setHealth({ state: 'awaiting_qr', storeId: STORE_ID });
      const transport = client();
      const received = [];
      const gaps = [];
      transport.on('message', (msg) => received.push([transport.getSelfWid(), msg.id]));
      transport.on('replay_gap', (gap) => {
        if (!gap.notified) gaps.push(gap);
        gap.acknowledge();
      });
      await transport.initialize();
      const expected = Array.from({ length: count }, (_, i) => [SELF_WID, 'dm-' + i]);
      for (const [i, [, id]] of expected.entries()) send('ep:' + (i + 1), 'message', message({ id }));
      send('ep:' + (count + 1), 'ready', {});
      send('ep:' + (count + 2), 'authenticated');
      await settle();
      assert.deepEqual(received, []);
      assert.equal(fs.existsSync(cursorPath), false, 'no cursor may overtake a held message');
      assert.equal(transport.getSelfWid(), null);
      bridge.setHealth({ state: 'ready', selfWid: SELF_WID, storeId: STORE_ID });
      const readyId = 'ep:' + (count + 3);
      send(readyId, 'ready');
      await waitFor(() => received.length === count && saved().cursorsByStore[STORE_ID] === readyId);
      assert.deepEqual(received, expected);
      assert.equal(gaps.length, count > 200 ? 1 : 0);
      if (count > 200) {
        assert.equal(bridge.lastEventIds.length, 2);
        assert.match(bridge.lastEventIds[1], /^ep:\d+$/);
        assert.ok(Number(bridge.lastEventIds[1].split(':')[1]) <= 200);
      }
    });
  }

  it('stops accepting work at 200 outstanding events and resumes in order', async (t) => {
    const { client, send, saved } = recoveryHarness(t);
    const transport = client();
    let release;
    const blocked = new Promise((resolve) => { release = resolve; });
    const seen = [];
    transport.on('message', (msg) => {
      seen.push(msg.id);
      if (msg.id === '1') return blocked;
    });
    await transport.initialize();
    for (let i = 1; i <= 300; i++) send('ep:' + i, 'message', message({ id: String(i) }));
    await waitFor(() => seen.length >= 200);
    await settle();
    assert.equal(seen.length, 200);
    assert.equal(saved().cursorsByStore[STORE_ID], undefined);
    release();
    await waitFor(() => saved().cursorsByStore[STORE_ID] === 'ep:300');
    assert.deepEqual(seen, Array.from({ length: 300 }, (_, i) => String(i + 1)));
    assert.deepEqual(saved().checkpoints[STORE_ID].pending, []);
  });

  it('reports a failed reservation once and resumes only after writes recover', async (t) => {
    const { client, send, cursorPath, saved } = recoveryHarness(t);
    const transport = client();
    const open = fs.openSync;
    const gaps = [];
    const actions = [];
    let writable = false;
    t.mock.method(fs, 'openSync', (target, ...args) => {
      if (typeof target === 'string' && path.resolve(target) === path.resolve(cursorPath) && !writable) {
        throw Object.assign(new Error('ENOSPC: full'), { code: 'ENOSPC' });
      }
      return open(target, ...args);
    });
    transport.on('replay_gap', (gap) => gaps.push(gap));
    for (const kind of chatKinds) transport.on(kind, () => actions.push(kind));
    await transport.initialize();
    for (const [i, kind] of chatKinds.entries()) send('ep:' + (i + 1), kind);
    await settle();
    assert.equal(gaps.length, 1);
    assert.deepEqual(actions, []);
    writable = true;
    send('ep:7', 'message');
    await settle();
    assert.deepEqual(actions, ['message']);
    assert.equal(saved().cursorsByStore[STORE_ID], 'ep:7');
    assert.deepEqual(saved().checkpoints[STORE_ID].pending, []);
    assert.equal(saved().checkpoints[STORE_ID].gap.notified, false);
  });

  it('keeps an in-flight reservation when a lost cursor advances to its ID', async (t) => {
    const { client, send, saved } = recoveryHarness(t);
    const transport = client();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    transport.on('vote_update', () => gate);
    await transport.initialize();
    send('ep:1', 'vote_update');
    send('ep:1', 'replay_gap', { reason: 'unknown_cursor', complete: false });
    await settle();
    assert.deepEqual(saved().checkpoints[STORE_ID].pending, ['ep:1']);
    assert.equal(saved().cursorsByStore[STORE_ID], undefined);
    release();
    await settle();
    assert.deepEqual(saved().checkpoints[STORE_ID].pending, []);
    assert.equal(saved().cursorsByStore[STORE_ID], 'ep:1');
  });

  it('does not repeat prior-epoch actions that finish during a reconnect handshake', async (t) => {
    const { bridge, client, send, saved } = recoveryHarness(t);
    let finish;
    const slow = new Promise((resolve) => { finish = resolve; });
    const fetch = bridge.fetchImpl;
    bridge.fetchImpl = async (url, init) => {
      const response = await fetch(url, init);
      if (url.endsWith('/v1/events') && bridge.lastEventIds.length === 2) {
        finish();
        await settle();
      }
      return response;
    };
    const transport = client();
    const actions = [];
    for (const kind of chatKinds) {
      transport.on(kind, () => {
        actions.push(kind);
        return slow;
      });
    }
    await transport.initialize();
    send('old:1', 'authenticated');
    for (const [i, kind] of chatKinds.entries()) send('old:' + (i + 2), kind);
    send('new:1', 'ready', { selfWid: SELF_WID, storeId: STORE_ID });
    await settle();
    assert.deepEqual(actions, chatKinds);
    assert.equal(saved().cursorsByStore[STORE_ID], 'old:1');
    bridge.disconnect();
    await waitFor(() => bridge.lastEventIds.length === 2);
    send('new:2', 'vote_update');
    await waitFor(() => saved().cursorsByStore[STORE_ID] === 'new:2');
    assert.equal(bridge.lastEventIds[1], 'old:1');
    assert.deepEqual(actions, [...chatKinds, 'vote_update']);
  });

  it('retires a full batch from a lost journal tail once the next epoch is committed', async (t) => {
    const { client, send, saved, cursorPath } = recoveryHarness(t);
    const first = client();
    await first.initialize();
    send('old:1', 'authenticated');
    await settle();
    await first.destroy();
    const state = saved();
    state.checkpoints[STORE_ID].pending = Array.from({ length: 200 }, (_, i) => 'old:' + (i + 2));
    withDb(cursorPath, (db) => {
      db.prepare('UPDATE bridge_checkpoints SET data_json = ? WHERE store_key = ?')
        .run(JSON.stringify(state.checkpoints[STORE_ID]), STORE_ID);
    });
    const resumed = client();
    const received = [];
    resumed.on('message', (msg) => received.push(msg.id));
    resumed.on('replay_gap', () => received.push('gap'));
    await resumed.initialize();
    send('', 'replay_gap', { reason: 'restarted', complete: false, recovered: 0 });
    send('new:1', 'ready');
    await settle();
    send('new:2', 'message', message({ id: 'live' }));
    await settle();
    assert.deepEqual(received, ['gap', 'live']);
    assert.equal(saved().cursorsByStore[STORE_ID], 'new:2');
    assert.deepEqual(saved().checkpoints[STORE_ID].pending, []);
  });

  it('does not repeat any actionable frame after a crash between a write and the ordered cursor save', async (t) => {
    const { client, send, saved, cursorPath, bridge } = recoveryHarness(t);
    const first = client();
    let finish;
    const slow = new Promise((resolve) => { finish = resolve; });
    const actions = [];
    for (const kind of chatKinds) {
      first.on(kind, () => {
        actions.push(kind);
        if (kind === 'message') return slow;
      });
    }
    await first.initialize();
    send('ep:1', 'authenticated');
    for (const [i, kind] of chatKinds.entries()) send('ep:' + (i + 2), kind);
    await waitFor(() => actions.length === chatKinds.length);
    await settle();
    assert.equal(saved().cursorsByStore[STORE_ID], 'ep:1');
    assert.equal(saved().checkpoints[STORE_ID].pending.length, chatKinds.length);
    const snapshot = cursorPath + '.restart';
    fs.copyFileSync(cursorPath, snapshot);
    await first.destroy();
    finish();
    const second = client(snapshot);
    for (const kind of chatKinds) second.on(kind, (event) => actions.push([kind, event.id]));
    const gaps = [];
    second.on('replay_gap', (gap) => gaps.push(gap));
    await second.initialize();
    send('ep:8', 'message', message({ id: 'new' }));
    await waitFor(() => readCursorState(snapshot).cursorsByStore[STORE_ID] === 'ep:8');
    assert.equal(bridge.lastEventIds[1], 'ep:1');
    assert.deepEqual(actions, [...chatKinds, ['message', 'new']], 'only the fresh DM may run');
    assert.equal(gaps.length, 1, 'one notice for this interrupted batch');
  });

  for (const explicitStore of [false, true]) {
    it(`rebinds before committing a ready frame, store in frame=${explicitStore}`, async (t) => {
      const { client, send, bridge, saved } = recoveryHarness(t);
      const transport = client();
      const received = [];
      const gaps = [];
      const other = '85288880000@c.us';
      transport.on('message', (msg) => received.push([transport.getSelfWid(), msg.id]));
      transport.on('replay_gap', (gap) => gaps.push(gap));
      await transport.initialize();
      send('old:1', 'message', message({ id: 'a' }));
      send('old:2', 'disconnected', { reason: 'network' });
      for (const [i, kind] of chatKinds.entries()) send('old:' + (i + 3), kind);
      await settle();
      assert.equal(saved().cursorsByStore[STORE_ID], 'old:2');
      bridge.setHealth({ state: 'ready', selfWid: other, storeId: 'new-store' });
      send('new:1', 'ready', { selfWid: other, ...(explicitStore ? { storeId: 'new-store' } : {}) });
      send('new:2', 'message', message({ id: 'b' }));
      await waitFor(() => saved().cursorsByStore['new-store'] === 'new:2');
      assert.equal(saved().cursorsByStore[STORE_ID], 'old:2');
      assert.deepEqual(received, [[SELF_WID, 'a'], [other, 'b']]);
      assert.deepEqual(gaps, [], 'no old-owner interval is sent to a new owner');
      bridge.disconnect();
      await waitFor(() => bridge.lastEventIds.length === 2);
      assert.equal(bridge.lastEventIds[1], 'new:2');
    });
  }
});
