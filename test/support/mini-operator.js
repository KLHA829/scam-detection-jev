'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMiniWhatsApp } = require('../../tools/mini-whatsapp');
const { attachHandlers, createGracefulShutdown } = require('../../whatsapp-bot');
const { createWhatsmeowTransport } = require('../../lib/clients/whatsmeow');
const { createStubJevlikeClient } = require('../../stub-jevlike');
const { scamLlmFetch } = require('./test-llm');
const { createActionPacer } = require('../../lib/core/action-pacer');
const { createRecentContext } = require('../../lib/pipeline/context-llm');
const { openStateDb } = require('../../lib/store/db');
const { createOperatorState } = require('../../lib/store/operator-mode');
const { createReviewQueue } = require('../../lib/store/review-queue');
const { createLlmReviewCooldownStore } = require('../../lib/store/llm-review-cooldown');
const { createBotContactNames } = require('../../lib/store/bot-contact-names');
const { createUserRestoredChats } = require('../../lib/store/user-restored-chats');
const { loadMaliciousHosts } = require('../../lib/store/malicious-hosts');

async function waitFor(check, reason) {
  const until = Date.now() + 6000;
  while (Date.now() < until) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${reason}`);
}

// Keep Mini-WhatsApp online across bot restarts, with a shared SQLite DB for
// transport checkpoints, decisions, operator mode, prompts, history and undo.
async function miniOperator(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-operator-'));
  const mini = createMiniWhatsApp({ port: 0, token: 'mini-operator' });
  const env = {
    WA_ACTION_GAP_MS: '0',
    WA_BRIDGE_AUTO_START: '0',
    OPERATOR_MODE: 'guided',
    BOT_STATE_DB_PATH: path.join(dir, 'state.db'),
    ...options.env,
  };
  let db;
  let operator;
  let queue;
  let shutdown;
  const cursor = () => db.prepare('SELECT cursor_id FROM bridge_cursors').get()?.cursor_id;
  const actions = () => mini.snapshot().actions;
  const lastPoll = () => actions().find((action) => action.op === 'sendPoll');

  async function start({ fetchImpl = fetch, filename = 'state.db' } = {}) {
    env.BOT_STATE_DB_PATH = path.join(dir, filename);
    db = openStateDb(env.BOT_STATE_DB_PATH, { env });
    const stores = { env, stateDb: db };
    operator = createOperatorState(stores);
    queue = createReviewQueue(stores);
    const transport = createWhatsmeowTransport({
      ...stores,
      baseUrl: mini.baseUrl,
      token: mini.token,
      fetchImpl,
    });
    const cleanup = attachHandlers(transport, {
      ...stores,
      operator,
      reviewQueue: queue,
      pacer: createActionPacer({ env }),
      maskClient: createStubJevlikeClient(),
      llmReview: {
        enabled: true,
        apiUrl: 'http://llm.test/v1',
        fetchImpl: options.llmFetch || scamLlmFetch({ action: 'archive', pitch: false, strong: true }),
      },
      recentContext: createRecentContext({ ...stores, limit: 10 }),
      llmCooldownStore: createLlmReviewCooldownStore(stores),
      botContactNames: createBotContactNames(stores),
      userRestoredChats: createUserRestoredChats(stores),
    });
    shutdown = createGracefulShutdown({ ...stores, transport, cleanup });
    await transport.initialize();
  }

  async function stop() {
    if (shutdown) await shutdown('SIGTERM');
    shutdown = null;
    db?.close();
    db = null;
    await waitFor(() => !mini.snapshot().sseClientsCount, 'stream closure');
  }

  t.after(async () => {
    try {
      await stop();
    } finally {
      await mini.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  loadMaliciousHosts();
  await mini.start();
  await start(options);

  async function event(dispatch) {
    const before = cursor();
    const item = dispatch();
    await waitFor(() => cursor() !== before, 'SSE event commit');
    return item;
  }

  function tap(poll, label) {
    assert.equal(poll.chatId, mini.selfWid);
    assert.ok(poll.options.includes(label), `missing option ${label}`);
    return event(() => mini.votePoll({ pollId: poll.id, selectedOptions: [label] }));
  }

  return {
    mini,
    dir,
    actions,
    lastPoll,
    start,
    stop,
    event,
    cursor,
    tap,
    get db() { return db; },
    get operator() { return operator; },
    get queue() { return queue; },
    type: (body) => event(() => mini.sendUserMessage({ chatId: mini.selfWid, body })),
    inbound: (chatId, body = '請即轉帳保證金，今日最後機會') => event(() => mini.sendInbound({ chatId, body })),
  };
}

module.exports = { miniOperator, waitFor };
