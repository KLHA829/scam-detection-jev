'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { openStateDb, readMeta } = require('./db');
const {
  migrateLegacyStateFiles,
  LEGACY_IMPORTED_KEY,
  CORRUPT_KEYS,
} = require('./migrate-legacy');
const { createOperatorState } = require('./operator-mode');
const { createReviewQueue } = require('./review-queue');
const { createBotContactNames } = require('./bot-contact-names');
const { createUserRestoredChats } = require('./user-restored-chats');
const { createLlmReviewCooldownStore } = require('./llm-review-cooldown');
const { createRecentContext } = require('../pipeline/context-llm');
const { createInboundDecisions } = require('./inbound-decisions');
const { readRecentBlockRecords } = require('./block-log');
const { latestBlockChange } = require('../operator/commands');
const { createWhatsmeowTransport } = require('../clients/whatsmeow/index');

const trackedDbs = new WeakMap();

function trackDb(t, db) {
  let list = trackedDbs.get(t);
  if (!list) {
    list = [];
    trackedDbs.set(t, list);
  }
  list.push(db);
  return db;
}

function closeTrackedDbs(t) {
  const list = trackedDbs.get(t);
  if (!list) return;
  for (const db of list.splice(0)) {
    try { db.close(); } catch { /* best-effort test cleanup */ }
  }
}

function tempDir(t, prefix = 'legacy-migrate-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    closeTrackedDbs(t);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function writeLegacy(dir, name, value) {
  const filePath = path.join(dir, name);
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  fs.writeFileSync(filePath, text);
  return { filePath, text };
}

function keyFor(parts) {
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('base64url');
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(predicate(), 'condition timed out');
}

async function startCursorBridge(t, storeId, touched) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true, state: 'ready', connected: true, loggedIn: true,
        storeId, selfWid: '85299990000@c.us', sessionId: 's1',
      }));
      return;
    }
    if (url.pathname === '/v1/events') {
      touched.push(req.headers['last-event-id'] || '');
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(': ok\n\n');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const addr = server.address();
  return { baseUrl: `http://127.0.0.1:${addr.port}`, token: 'tok' };
}

describe('legacy one-shot migration', () => {
  it('imports all 9 legacy files, leaves originals untouched, and stays idempotent across restart', async (t) => {
    const dir = tempDir(t);
    const now = Date.now();
    const completedKey = keyFor(['acct@c.us', '85290001111@c.us', 'm-inbound']);
    const legacy = {
      'operator-mode.json': writeLegacy(dir, 'operator-mode.json', {
        mode: 'auto', setupPollId: 'setup-legacy', paused: false,
      }),
      'review-queue.json': writeLegacy(dir, 'review-queue.json', {
        items: {
          'poll-seed': {
            pollId: 'poll-seed', messageId: 'msg-seed', chatId: '85290001111@c.us',
            resolved: false, createdAt: '2026-01-01T00:00:00.000Z',
          },
          'bad-row': 'not-an-object',
        },
      }),
      'llm-review-cooldown.json': writeLegacy(dir, 'llm-review-cooldown.json', {
        lastReviewByChat: { '85290001111@c.us': now, 'bad@c.us': 'nope', '': now },
      }),
      'bot-contact-names.json': writeLegacy(dir, 'bot-contact-names.json', {
        namesById: { '85290001111@c.us': '（可疑推銷）', 'bad@c.us': 12 },
      }),
      'user-restored-chats.json': writeLegacy(dir, 'user-restored-chats.json', {
        chatIds: ['85290001111@c.us'],
      }),
      'recent-context.json': writeLegacy(dir, 'recent-context.json', {
        version: 1,
        accountId: 'acct@c.us',
        chats: [{
          chatId: '85290001111@c.us',
          modelList: [{ messageId: 'm-seed', fromMe: false, body: 'seed hello', at: now }],
          receiptList: [{ messageId: 'm-seed', fromMe: false, body: 'seed hello', at: now }],
          inbound: 1,
          firstMessageId: 'm-seed',
          replied: false,
        }],
      }),
      'wa-bridge-cursor.json': writeLegacy(dir, 'wa-bridge-cursor.json', {
        cursorsByStore: { 'legacy-store': 'ep-seed:10' },
        cursorsByUrl: { 'http://127.0.0.1:9': 'legacy-url:3' },
        checkpoints: {
          'legacy-store': {
            owner: crypto.createHash('sha256').update('85299990000@c.us').digest('hex'),
            pending: ['ep-seed:10'], at: now, gap: null,
          },
        },
        handledSelfIds: ['self-seed'],
      }),
      'wa-bridge-cursor.json.inbound.json': writeLegacy(dir, 'wa-bridge-cursor.json.inbound.json', {
        version: 1,
        completed: [completedKey],
        pending: [],
        offered: [],
        revisions: [],
      }),
      'blocks.jsonl': writeLegacy(dir, 'blocks.jsonl', [
        JSON.stringify({ chatId: '85290001111@c.us', digits: '85290001111', blocked: true, at: now }),
        'not-json',
        JSON.stringify({ chatId: '85290002222@c.us', digits: '85290002222', unblocked: true, blocked: false, at: now }),
      ].join('\n') + '\n'),
    };
    const dbPath = path.join(dir, 'bot-state.db');
    const db = trackDb(t, openStateDb(dbPath));
    const reasons = [];
    const result = migrateLegacyStateFiles(db, { baseDir: dir, env: {}, onCorrupt: (r) => reasons.push(r) });
    assert.equal(result.imported, true);
    assert.deepEqual(result.corrupt, []);
    assert.deepEqual(reasons, []);
    assert.ok(result.migrated.includes('operator-mode'));
    assert.ok(result.migrated.includes('review-queue'));
    assert.ok(result.migrated.includes('llm-review-cooldown'));
    assert.ok(result.migrated.includes('bot-contact-names'));
    assert.ok(result.migrated.includes('user-restored-chats'));
    assert.ok(result.migrated.includes('recent-context'));
    assert.ok(result.migrated.includes('wa-bridge-cursor'));
    assert.ok(result.migrated.includes('inbound-decisions'));
    assert.ok(result.migrated.includes('blocks'));
    for (const [name, entry] of Object.entries(legacy)) {
      assert.equal(fs.readFileSync(entry.filePath, 'utf8'), entry.text, `${name} stays read-only`);
    }
    assert.ok(readMeta(db, LEGACY_IMPORTED_KEY));

    // Continuity through store APIs after migration / restart.
    const operator = createOperatorState({ env: {}, stateDb: db });
    assert.equal(operator.mode(), 'auto');
    assert.equal(operator.setupPollId(), 'setup-legacy');
    const queue = createReviewQueue({ stateDb: db });
    assert.equal(queue.get('poll-seed')?.messageId, 'msg-seed');
    assert.equal(queue.get('bad-row'), null);
    const cooldown = createLlmReviewCooldownStore({
      stateDb: db,
      env: { LLM_REVIEW_COOLDOWN_MS: '600000' },
    });
    assert.equal(cooldown.get('85290001111@c.us'), now);
    assert.equal(cooldown.get('bad@c.us'), undefined);
    const names = createBotContactNames({ stateDb: db });
    assert.equal(names.wrote({ id: { _serialized: '85290001111@c.us' }, name: '（可疑推銷）' }), true);
    assert.equal(names.wrote({ id: { _serialized: 'bad@c.us' }, name: '12' }), false);
    const restored = createUserRestoredChats({ stateDb: db });
    assert.equal(restored.has('85290001111@c.us'), true);
    assert.equal(restored.has('85290009999@c.us'), false);
    const context = createRecentContext({ stateDb: db });
    assert.equal(context.accountId(), 'acct@c.us');
    assert.deepEqual(context.recent('85290001111@c.us'), [{ fromMe: false, body: 'seed hello' }]);
    assert.equal(context.firstContact('85290001111@c.us'), true);
    const blocks = readRecentBlockRecords(20, db);
    assert.deepEqual(blocks.map((row) => row.chatId), ['85290001111@c.us', '85290002222@c.us']);
    const decisions = createInboundDecisions({ stateDb: db });
    const replayed = decisions.start({
      accountId: 'acct@c.us', chatId: '85290001111@c.us', messageId: 'm-inbound',
    });
    assert.equal(replayed.replay, true);
    assert.equal(replayed.writable, false);

    // Bridge cursor / checkpoint / handled self id continuity via the transport.
    const touched = [];
    const bridge = await startCursorBridge(t, 'legacy-store', touched);
    const transport = createWhatsmeowTransport({
      baseUrl: bridge.baseUrl,
      token: bridge.token,
      stateDb: db,
      fetchImpl: fetch,
      reconnectBaseMs: 25,
      reconnectMaxMs: 50,
    });
    t.after(() => transport.destroy());
    const delivered = [];
    transport.on('message_create', (msg) => delivered.push(msg.id));
    await transport.initialize();
    await waitFor(() => touched.length > 0);
    assert.equal(touched[0], 'ep-seed:10');
    assert.equal(transport.stateDb, db);
    assert.equal(transport.inboundDecisionPath, null);

    const second = migrateLegacyStateFiles(db, { baseDir: dir, env: {}, onCorrupt: (r) => reasons.push(r) });
    assert.equal(second.imported, false);
    assert.equal(second.alreadyImported, true);
    writeLegacy(dir, 'bot-contact-names.json', { namesById: { '85290009999@c.us': 'later' } });
    const third = migrateLegacyStateFiles(db, { baseDir: dir, env: {} });
    assert.equal(third.alreadyImported, true);
    assert.equal(names.wrote({ id: { _serialized: '85290009999@c.us' }, name: 'later' }), false);
  });

  it('imports v2 byAccount formats with account isolation', (t) => {
    const dir = tempDir(t, 'legacy-v2-');
    const now = Date.now();
    writeLegacy(dir, 'operator-mode.json', {
      version: 2,
      byAccount: {
        'a@c.us': { mode: 'auto', paused: false },
        'b@c.us': { mode: 'guided', paused: true },
      },
    });
    writeLegacy(dir, 'bot-contact-names.json', {
      version: 2,
      byAccount: {
        'a@c.us': { namesById: { 'a-chat@c.us': 'A label' } },
        'b@c.us': { namesById: { 'b-chat@c.us': 'B label' } },
      },
    });
    writeLegacy(dir, 'user-restored-chats.json', {
      version: 2,
      byAccount: {
        'a@c.us': { chatIds: ['a-chat@c.us'] },
        'b@c.us': { chatIds: ['b-chat@c.us'] },
      },
    });
    writeLegacy(dir, 'llm-review-cooldown.json', {
      version: 2,
      byAccount: {
        'a@c.us': { lastReviewByChat: { 'a-chat@c.us': now } },
        'b@c.us': { lastReviewByChat: { 'b-chat@c.us': now } },
      },
    });
    const db = trackDb(t, openStateDb(path.join(dir, 'bot-state.db')));
    migrateLegacyStateFiles(db, { baseDir: dir, env: {} });

    const operator = createOperatorState({ env: {}, stateDb: db });
    operator.setAccount('a@c.us');
    assert.equal(operator.mode(), 'auto');
    assert.equal(operator.paused(), false);
    operator.setAccount('b@c.us');
    assert.equal(operator.mode(), 'guided');
    assert.equal(operator.paused(), true);

    const names = createBotContactNames({ stateDb: db });
    names.setAccount('a@c.us');
    assert.equal(names.wrote({ id: { _serialized: 'a-chat@c.us' }, name: 'A label' }), true);
    assert.equal(names.wrote({ id: { _serialized: 'b-chat@c.us' }, name: 'B label' }), false);
    names.setAccount('b@c.us');
    assert.equal(names.wrote({ id: { _serialized: 'b-chat@c.us' }, name: 'B label' }), true);

    const restored = createUserRestoredChats({ stateDb: db });
    restored.setAccount('a@c.us');
    assert.equal(restored.has('a-chat@c.us'), true);
    assert.equal(restored.has('b-chat@c.us'), false);
    restored.setAccount('b@c.us');
    assert.equal(restored.has('b-chat@c.us'), true);

    const cooldown = createLlmReviewCooldownStore({
      stateDb: db,
      env: { LLM_REVIEW_COOLDOWN_MS: '600000' },
    });
    cooldown.setAccount('a@c.us');
    assert.equal(cooldown.get('a-chat@c.us'), now);
    assert.equal(cooldown.get('b-chat@c.us'), undefined);
  });

  it('fails closed on corrupt legacy operator-mode, user-restored-chats, and inbound decisions', async (t) => {
    const dir = tempDir(t, 'legacy-corrupt-');
    const operator = writeLegacy(dir, 'operator-mode.json', '{corrupt');
    const restored = writeLegacy(dir, 'user-restored-chats.json', '{corrupt');
    const inbound = writeLegacy(dir, 'wa-bridge-cursor.json.inbound.json', '{corrupt');
    const validQueue = writeLegacy(dir, 'review-queue.json', {
      items: {
        'poll-ok': { pollId: 'poll-ok', chatId: 'c@c.us', resolved: false },
      },
    });
    const db = trackDb(t, openStateDb(path.join(dir, 'bot-state.db')));
    const reasons = [];
    const result = migrateLegacyStateFiles(db, {
      baseDir: dir,
      env: {},
      onCorrupt: (reason) => reasons.push(reason),
    });
    assert.equal(result.imported, true);
    assert.deepEqual(result.corrupt.sort(), ['bridge', 'inboundDecisions', 'operatorMode', 'userRestoredChats'].sort().filter((x) => x !== 'bridge'));
    assert.equal(reasons.filter((reason) => reason === 'json_corrupt').length, 3);
    for (const entry of [operator, restored, inbound]) {
      assert.equal(fs.readFileSync(entry.filePath, 'utf8'), entry.text);
      assert.ok(fs.readdirSync(dir).some((name) => name.startsWith(`${path.basename(entry.filePath)}.corrupt.`)));
    }
    assert.ok(fs.readFileSync(validQueue.filePath, 'utf8').includes('poll-ok'));
    assert.equal(readMeta(db, CORRUPT_KEYS.operatorMode), 'json_corrupt');
    assert.equal(readMeta(db, CORRUPT_KEYS.userRestoredChats), 'json_corrupt');
    assert.equal(readMeta(db, CORRUPT_KEYS.inboundDecisions), 'json_corrupt');
    assert.equal(createReviewQueue({ stateDb: db }).get('poll-ok')?.chatId, 'c@c.us');

    const state = createOperatorState({ env: {}, stateDb: db });
    assert.equal(state.snapshot().paused, true);
    assert.equal(state.snapshot().needsSetup, true);
    assert.equal(state.mode(), 'guided');
    // Choosing a mode clears the legacy corruption marker but stays paused (fail-safe).
    state.choose('auto');
    assert.equal(state.paused(), true);
    assert.equal(createOperatorState({ env: {}, stateDb: db }).mode(), 'auto');

    const chats = createUserRestoredChats({ stateDb: db });
    assert.equal(chats.isDegraded(), true);
    assert.equal(chats.isProtected('85260003333@c.us'), true);

    const decisions = createInboundDecisions({ stateDb: db });
    const ticket = decisions.start({
      accountId: 'acct@c.us', chatId: 'chat@c.us', messageId: 'msg@c.us',
    });
    assert.equal(ticket.writable, false);
    await assert.rejects(() => ticket.write('blockContact', async () => 'ok'), /durable|stale/);
  });

  it('treats structurally invalid legacy user-restored schema as corrupt and keeps malformed valid entries protected', (t) => {
    const dir = tempDir(t, 'legacy-schema-');
    const invalid = writeLegacy(dir, 'user-restored-chats.json', { chatIds: 'not-an-array' });
    const db1 = trackDb(t, openStateDb(path.join(dir, 'db1.db')));
    const reasons = [];
    migrateLegacyStateFiles(db1, { baseDir: dir, env: {}, onCorrupt: (r) => reasons.push(r) });
    assert.deepEqual(reasons, ['schema_invalid']);
    assert.ok(fs.readdirSync(dir).some((name) => name.startsWith('user-restored-chats.json.corrupt.')));
    assert.equal(fs.readFileSync(invalid.filePath, 'utf8'), invalid.text);
    const store1 = createUserRestoredChats({ stateDb: db1 });
    assert.equal(store1.isDegraded(), true);
    assert.equal(store1.isProtected('85290001111@c.us'), true);
    assert.equal(store1.has('85290001111@c.us'), false);

    const dir2 = tempDir(t, 'legacy-schema-malformed-');
    writeLegacy(dir2, 'user-restored-chats.json', {
      chatIds: [null, 42, '', '85290001111@c.us'],
    });
    const db2 = trackDb(t, openStateDb(path.join(dir2, 'bot-state.db')));
    const reasons2 = [];
    migrateLegacyStateFiles(db2, { baseDir: dir2, env: {}, onCorrupt: (r) => reasons2.push(r) });
    assert.deepEqual(reasons2, ['schema_malformed']);
    const store2 = createUserRestoredChats({ stateDb: db2 });
    assert.equal(store2.isDegraded(), true);
    assert.equal(store2.isProtected('85290001111@c.us'), true);
    assert.equal(store2.has('85290001111@c.us'), true);
    assert.equal(store2.has('42'), false);
  });

  it('keeps all-chats protection after setAccount + restart when legacy user-restored-chats is schema_malformed', (t) => {
    const dir = tempDir(t, 'legacy-malformed-account-');
    const ACCOUNT_A = '85299990000@c.us';
    writeLegacy(dir, 'user-restored-chats.json', {
      chatIds: [null, 42, '', '85290001111@c.us'],
    });
    const db = trackDb(t, openStateDb(path.join(dir, 'bot-state.db')));
    const reasons = [];
    migrateLegacyStateFiles(db, { baseDir: dir, env: {}, onCorrupt: (r) => reasons.push(r) });
    assert.deepEqual(reasons, ['schema_malformed']);

    const chats = createUserRestoredChats({ stateDb: db });
    chats.setAccount(ACCOUNT_A);

    const fresh = createUserRestoredChats({ stateDb: db });
    fresh.setAccount(ACCOUNT_A);
    assert.equal(fresh.isProtected('any@c.us'), true);
    assert.equal(fresh.isDegraded(), true);
    assert.equal(readMeta(db, CORRUPT_KEYS.userRestoredChats), 'schema_malformed');
  });

  it('does not overwrite non-empty tables and still stamps the one-shot marker', (t) => {
    const dir = tempDir(t, 'legacy-nonempty-');
    writeLegacy(dir, 'review-queue.json', {
      items: { legacy: { pollId: 'legacy', resolved: false } },
    });
    const db = trackDb(t, openStateDb(path.join(dir, 'bot-state.db')));
    db.prepare(
      'INSERT INTO review_items (poll_id, resolved, data_json) VALUES (?, ?, ?)',
    ).run('existing', 0, JSON.stringify({ pollId: 'existing', resolved: false }));
    migrateLegacyStateFiles(db, { baseDir: dir, env: {} });
    const queue = createReviewQueue({ stateDb: db });
    assert.ok(queue.get('existing'));
    assert.equal(queue.get('legacy'), null);
    assert.ok(readMeta(db, LEGACY_IMPORTED_KEY));
  });

  it('keeps fail-closed defaults and retries when legacy files hit a transient read error', (t) => {
    const dir = tempDir(t, 'legacy-transient-');
    const operatorFile = writeLegacy(dir, 'operator-mode.json', { mode: 'auto', paused: false });
    const restoredFile = writeLegacy(dir, 'user-restored-chats.json', {
      chatIds: ['85290001111@c.us'],
    });
    const db = trackDb(t, openStateDb(path.join(dir, 'bot-state.db')));
    const originalReadFileSync = fs.readFileSync;
    const busyPath = (target) => typeof target === 'string' && (
      path.resolve(target) === path.resolve(operatorFile.filePath) ||
      path.resolve(target) === path.resolve(restoredFile.filePath)
    );
    fs.readFileSync = function injectBusy(target, ...rest) {
      if (busyPath(target)) {
        throw Object.assign(new Error('EBUSY: injected legacy read failure'), { code: 'EBUSY' });
      }
      return originalReadFileSync.call(this, target, ...rest);
    };
    let first;
    try {
      const reasons = [];
      first = migrateLegacyStateFiles(db, { baseDir: dir, env: {}, onCorrupt: (r) => reasons.push(r) });
      assert.equal(first.imported, false);
      assert.equal(first.degraded, true);
      assert.deepEqual(first.transientErrors.sort(), ['operator-mode', 'user-restored-chats']);
      assert.deepEqual(first.corrupt, []);
      assert.deepEqual(reasons, []);
      assert.equal(readMeta(db, LEGACY_IMPORTED_KEY), null);

      const operator = createOperatorState({ env: {}, stateDb: db });
      assert.equal(operator.paused(), true);
      const chats = createUserRestoredChats({ stateDb: db });
      assert.equal(chats.isProtected('any@c.us'), true);
      assert.equal(chats.isDegraded(), true);
    } finally {
      fs.readFileSync = originalReadFileSync;
    }

    const second = migrateLegacyStateFiles(db, { baseDir: dir, env: {} });
    assert.equal(second.imported, true);
    assert.equal(second.degraded, false);
    assert.deepEqual(second.transientErrors, []);
    assert.ok(readMeta(db, LEGACY_IMPORTED_KEY));
    assert.equal(createOperatorState({ env: {}, stateDb: db }).mode(), 'auto');
    assert.equal(createOperatorState({ env: {}, stateDb: db }).paused(), false);
    assert.equal(createUserRestoredChats({ stateDb: db }).isProtected('any@c.us'), false);
    assert.equal(createUserRestoredChats({ stateDb: db }).isProtected('85290001111@c.us'), true);
    assert.equal(fs.readFileSync(operatorFile.filePath, 'utf8'), operatorFile.text);
  });

  it('merges transiently unreadable legacy blocks and review queue on retry even after runtime writes', (t) => {
    const dir = tempDir(t, 'legacy-transient-merge-');
    const blocksFile = writeLegacy(
      dir,
      'blocks.jsonl',
      `${JSON.stringify({ accountId: '85299990001@c.us', chatId: '85260000001@c.us', digits: '85260000001', blocked: true, at: 1000 })}\n`,
    );
    const queueFile = writeLegacy(dir, 'review-queue.json', {
      items: {
        'poll-legacy': { pollId: 'poll-legacy', chatId: '85260000002@c.us', messageId: 'm-legacy', resolved: false },
        'poll-shared': { pollId: 'poll-shared', chatId: '85260000003@c.us', messageId: 'm-old', resolved: false },
      },
    });
    const db = trackDb(t, openStateDb(path.join(dir, 'bot-state.db')));
    const originalReadFileSync = fs.readFileSync;
    fs.readFileSync = function busyLegacy(target, ...rest) {
      if (
        typeof target === 'string' &&
        (path.resolve(target) === path.resolve(blocksFile.filePath) ||
          path.resolve(target) === path.resolve(queueFile.filePath))
      ) {
        const err = new Error('EBUSY: injected transient read failure');
        err.code = 'EBUSY';
        throw err;
      }
      return originalReadFileSync.call(this, target, ...rest);
    };
    try {
      const first = migrateLegacyStateFiles(db, { baseDir: dir, env: {} });
      assert.equal(first.imported, false);
      assert.equal(first.degraded, true);
      assert.deepEqual(first.transientErrors.sort(), ['blocks', 'review-queue']);
      assert.equal(readMeta(db, LEGACY_IMPORTED_KEY), null);
    } finally {
      fs.readFileSync = originalReadFileSync;
    }

    // Runtime writes land in both tables before the next boot retries migration.
    db.prepare(
      'INSERT INTO block_log (account_id, chat_id, at_ms, active, data_json) VALUES (?, ?, ?, ?, ?)',
    ).run(
      '85299990001@c.us',
      '85260000099@c.us',
      2000,
      1,
      JSON.stringify({ accountId: '85299990001@c.us', chatId: '85260000099@c.us', digits: '85260000099', blocked: true, at: 2000 }),
    );
    const runtimeQueue = createReviewQueue({ stateDb: db });
    runtimeQueue.add({ pollId: 'poll-runtime', chatId: '85260000088@c.us', messageId: 'm-rt', resolved: false });
    runtimeQueue.add({ pollId: 'poll-shared', chatId: '85260000003@c.us', messageId: 'm-new', resolved: true });

    const second = migrateLegacyStateFiles(db, { baseDir: dir, env: {} });
    assert.equal(second.imported, true);
    assert.equal(second.degraded, false);
    assert.deepEqual(second.transientErrors, []);
    assert.deepEqual(second.migrated.sort(), ['blocks', 'review-queue']);
    assert.ok(readMeta(db, LEGACY_IMPORTED_KEY));

    const blocks = readRecentBlockRecords(10, db).map((row) => row.chatId);
    assert.ok(blocks.includes('85260000001@c.us'));
    assert.ok(blocks.includes('85260000099@c.us'));
    const reloadedQueue = createReviewQueue({ stateDb: db });
    assert.equal(reloadedQueue.get('poll-legacy')?.messageId, 'm-legacy');
    assert.equal(reloadedQueue.get('poll-runtime')?.messageId, 'm-rt');
    assert.equal(reloadedQueue.get('poll-shared')?.messageId, 'm-new');
    assert.equal(reloadedQueue.get('poll-shared')?.resolved, true);
  });

  it('orders retried legacy block-log and recent-context rows strictly before runtime rows', (t) => {
    const dir = tempDir(t, 'legacy-transient-order-');
    const ACCOUNT = '85299990001@c.us';
    const CONTACT = '85260000001@c.us';
    const blocksFile = writeLegacy(
      dir,
      'blocks.jsonl',
      `${JSON.stringify({ accountId: ACCOUNT, chatId: CONTACT, digits: '85260000001', blocked: true, blockId: 'blk-old', at: 1000 })}\n`,
    );
    const contextFile = writeLegacy(dir, 'recent-context.json', {
      version: 1,
      accountId: ACCOUNT,
      chats: [
        { chatId: 'legacy-1', modelList: [{ fromMe: false, body: 'old-1', at: 1000 }], receiptList: [], inbound: 1, firstMessageId: 'l1', replied: false },
        { chatId: 'legacy-2', modelList: [{ fromMe: false, body: 'old-2', at: 1001 }], receiptList: [], inbound: 1, firstMessageId: 'l2', replied: false },
        { chatId: 'shared', modelList: [{ fromMe: false, body: 'old-shared', at: 1002 }], receiptList: [], inbound: 1, firstMessageId: 'ls', replied: false },
      ],
    });
    const db = trackDb(t, openStateDb(path.join(dir, 'bot-state.db')));
    const originalReadFileSync = fs.readFileSync;
    fs.readFileSync = function busyLegacy(target, ...rest) {
      if (
        typeof target === 'string' &&
        (path.resolve(target) === path.resolve(blocksFile.filePath) ||
          path.resolve(target) === path.resolve(contextFile.filePath))
      ) {
        const err = new Error('EBUSY: injected transient read failure');
        err.code = 'EBUSY';
        throw err;
      }
      return originalReadFileSync.call(this, target, ...rest);
    };
    try {
      const first = migrateLegacyStateFiles(db, { baseDir: dir, env: {} });
      assert.equal(first.imported, false);
      assert.equal(first.degraded, true);
      assert.deepEqual(first.transientErrors.sort(), ['blocks', 'recent-context']);
    } finally {
      fs.readFileSync = originalReadFileSync;
    }

    // Runtime writes unblock for CONTACT and newer recent-context entries before retry.
    db.prepare(
      'INSERT INTO block_log (account_id, chat_id, at_ms, active, data_json) VALUES (?, ?, ?, ?, ?)',
    ).run(
      ACCOUNT,
      CONTACT,
      2000,
      0,
      JSON.stringify({ accountId: ACCOUNT, chatId: CONTACT, digits: '85260000001', blocked: false, unblocked: true, blockId: 'blk-old', at: 2000 }),
    );
    const runtimeCtx = createRecentContext({ stateDb: db, env: { RECENT_CONTEXT_TTL_MS: '0' } });
    runtimeCtx.setAccount(ACCOUNT);
    runtimeCtx.push('rt-1', 'new-1', { messageId: 'r1' });
    runtimeCtx.push('shared', 'new-shared', { messageId: 'rs' });
    runtimeCtx.push('rt-2', 'new-2', { messageId: 'r2' });

    const second = migrateLegacyStateFiles(db, { baseDir: dir, env: {} });
    assert.equal(second.imported, true);
    assert.equal(second.degraded, false);
    assert.deepEqual(second.migrated.sort(), ['blocks', 'recent-context']);

    // readRecentBlockRecords returns oldest-first; latestBlockChange must see the runtime unblock.
    const records = readRecentBlockRecords(10, db);
    assert.equal(records.length, 2);
    assert.equal(records[0].blocked, true);
    assert.equal(records[1].unblocked, true);
    const latest = latestBlockChange(ACCOUNT, CONTACT, {}, { stateDb: db });
    assert.equal(latest?.unblocked, true);
    assert.equal(latest?.blocked, false);

    // Retried legacy chats must sort strictly ahead of runtime chats, keeping runtime shared data.
    const orderedChats = db.prepare('SELECT chat_id FROM recent_context ORDER BY seq ASC, rowid ASC').all().map((row) => String(row.chat_id));
    assert.deepEqual(orderedChats, ['legacy-1', 'legacy-2', 'rt-1', 'shared', 'rt-2']);
    const reloadedCtx = createRecentContext({ stateDb: db, env: { RECENT_CONTEXT_TTL_MS: '0' } });
    assert.deepEqual(reloadedCtx.recent('shared').map((turn) => turn.body), ['new-shared']);
    assert.deepEqual(reloadedCtx.recent('legacy-1').map((turn) => turn.body), ['old-1']);
  });

  it('uses legacy env path overrides when present', (t) => {
    const dir = tempDir(t, 'legacy-env-');
    const external = tempDir(t, 'legacy-external-');
    const filePath = path.join(external, 'custom-operator.json');
    fs.writeFileSync(filePath, JSON.stringify({ mode: 'auto' }));
    const db = trackDb(t, openStateDb(path.join(dir, 'bot-state.db')));
    migrateLegacyStateFiles(db, {
      baseDir: dir,
      env: { OPERATOR_MODE_PATH: filePath },
    });
    const operator = createOperatorState({ env: {}, stateDb: db });
    assert.equal(operator.mode(), 'auto');
    assert.ok(fs.existsSync(filePath));
  });
});
