'use strict';

// Class-wide invariant: every SSE frame the transport accepts finishes its cursor commit,
// whatever the event type and however its handling ends. One leaked commit stalls the
// cursor forever, so a restart would replay (and re-handle) every later DM.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
require('../../scripts/block-log-test-setup');

const { createWhatsmeowTransport } = require('./whatsmeow');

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
  /** @type {Array<{ id?: string, text: string }>} */
  const journal = [];
  const lastEventIds = [];
  /** @type {ReadableStreamDefaultController | null} */
  let live = null;

  async function fetchImpl(url, init = {}) {
    const { pathname } = new URL(url);
    if (pathname === '/health') {
      return Response.json({ ok: true, state: 'ready', connected: true, loggedIn: true, selfWid: SELF_WID, storeId: STORE_ID });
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
          } catch {}
        });
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }

  return {
    fetchImpl,
    lastEventIds,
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

async function waitFor(predicate, timeoutMs = 2000) {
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
  fs.writeFileSync(
    cursorPath,
    JSON.stringify({
      cursorsByStore: {},
      cursorsByUrl: {},
      handledSelfIds: state.seedHandledSelf ? [PROBE_MSG_ID] : [],
    }),
  );
  if (state.degraded) {
    const realRead = fs.readFileSync;
    fs.readFileSync = function busyCursorRead(target, ...rest) {
      if (target === cursorPath) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      return realRead.call(this, target, ...rest);
    };
    t.after(() => {
      fs.readFileSync = realRead;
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
  transport.on('message', (msg) => delivered.push(msg.id));

  await transport.initialize();
  const probe = state.frame
    ? state.frame(type)
    : { id: PROBE_ID, event: type, payload: { type, data: EVENT_DATA[type] } };
  bridge.publish(probe);
  bridge.publish({ id: TRAILING_ID, event: 'message', payload: { type: 'message', data: message({ id: TRAILING_MSG_ID }) } });
  await waitFor(() => delivered.includes(TRAILING_MSG_ID));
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
    assert.equal(JSON.parse(fs.readFileSync(cursorPath, 'utf8')).cursorsByStore[STORE_ID], TRAILING_ID);
  }
}

describe('SSE commit invariant: every accepted frame finishes its cursor commit', () => {
  for (const type of Object.keys(EVENT_DATA)) {
    for (const [stateName, state] of Object.entries(EDGE_STATES)) {
      it(`${type} × ${stateName} advances the cursor past the next frame`, (t) => runCase(t, type, state));
    }
  }
});
