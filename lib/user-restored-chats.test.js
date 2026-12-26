'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const { createUserRestoredChats, defaultUserRestoredChatsPath } = require('./store/user-restored-chats');
const { handleWaMessage } = require('../whatsapp-bot');
const { WA_TRANSPORT } = require('./clients/whatsmeow/index');
const { createActionPacer } = require('./core/action-pacer');
const { createStubJevlikeClient } = require('../stub-jevlike');
const { llmChatResponse } = require('../test/support/test-llm');
const { createRecentContext } = require('./pipeline/context-llm');
const { createBotContactNames } = require('./store/bot-contact-names');
const { openStateDb, withDb } = require('./store/db');
const { migrateLegacyStateFiles } = require('./store/migrate-legacy');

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

describe('user-restored chats store', () => {
  it('defaults next to the working directory and honours USER_RESTORED_CHATS_PATH', () => {
    assert.equal(defaultUserRestoredChatsPath({}), path.join(process.cwd(), 'user-restored-chats.json'));
    assert.equal(defaultUserRestoredChatsPath({ USER_RESTORED_CHATS_PATH: '/x/r.json' }), '/x/r.json');
  });

  it('keeps a restore in memory when the file cannot be written', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restored-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const parent = path.join(dir, 'not-a-directory');
    fs.writeFileSync(parent, '');
    const store = createUserRestoredChats({ filePath: path.join(parent, 'restored.json') });
    store.record('85261110000@c.us');
    assert.equal(store.has('85261110000@c.us'), true);
    assert.equal(store.has('85261110001@c.us'), false);
  });

  it('backs up corrupt files and refuses to clobber on transient read errors', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restored-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'restored.json');
    fs.writeFileSync(file, '{not json');
    const recovered = createUserRestoredChats({ filePath: file });
    assert.equal(recovered.has('85261110000@c.us'), false);
    assert.equal(recovered.isDegraded(), true);
    assert.equal(recovered.isProtected('85261110000@c.us'), true);
    assert.ok(fs.readdirSync(dir).some((entry) => entry.startsWith('restored.json.corrupt.')));
    recovered.record('85261110000@c.us');
    assert.equal(recovered.has('85261110000@c.us'), false, 'corrupt state fails closed');
    assert.equal(fs.readFileSync(file, 'utf8'), '{not json');
    assert.equal(createUserRestoredChats({ filePath: file }).isProtected('85261110000@c.us'), true);

    const eisdirTarget = path.join(dir, 'as-dir');
    fs.mkdirSync(eisdirTarget);
    const blocked = createUserRestoredChats({ filePath: eisdirTarget });
    assert.doesNotThrow(() => blocked.record('85261119999@c.us'));
    assert.equal(blocked.has('85261119999@c.us'), true);
  });

  it('recovers restored chats after a transient startup read failure without another record', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restored-read-recovery-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'restored.json');
    const c1 = 'c1@c.us';
    const c2 = 'c2@c.us';
    const beforeRestart = createUserRestoredChats({ filePath: file });
    beforeRestart.record(c1);

    const originalOpenSync = fs.openSync;
    let afterRestart;
    try {
      fs.openSync = (target, ...rest) => {
        if (typeof target === 'string' && path.resolve(target) === path.resolve(file)) {
          const err = new Error('EBUSY');
          err.code = 'EBUSY';
          throw err;
        }
        return originalOpenSync.call(fs, target, ...rest);
      };
      afterRestart = createUserRestoredChats({ filePath: file });
      assert.equal(afterRestart.has(c1), false);
    } finally {
      fs.openSync = originalOpenSync;
    }

    assert.equal(afterRestart.has(c1), true);
    afterRestart.record(c2);
    const fresh = createUserRestoredChats({ filePath: file });
    assert.equal(fresh.has(c1), true);
    assert.equal(fresh.has(c2), true);
  });

  it('keeps newer restores ahead of recovered disk entries when disk file is at capacity', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restored-full-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'restored.db');
    const existing = Array.from({ length: 5000 }, (_, i) => `chat-${i}@c.us`);
    withDb(file, (db) => {
      db.transaction(() => {
        const stmt = db.prepare(
          'INSERT INTO user_restored_chats (account_id, chat_id, seq) VALUES (?, ?, ?)',
        );
        existing.forEach((chatId, i) => stmt.run('', chatId, i + 1));
      });
    });
    const originalOpenSync = fs.openSync;
    let store;
    try {
      fs.openSync = (target, ...rest) => {
        if (typeof target === 'string' && path.resolve(target) === path.resolve(file)) {
          throw Object.assign(new Error('EBUSY: injected'), { code: 'EBUSY' });
        }
        return originalOpenSync.call(fs, target, ...rest);
      };
      store = createUserRestoredChats({ filePath: file });
      store.record('new-chat@c.us');
    } finally {
      fs.openSync = originalOpenSync;
    }

    store.record('newest@c.us');

    assert.equal(store.has('new-chat@c.us'), true);
    assert.equal(store.has('newest@c.us'), true);
    assert.equal(store.has('chat-0@c.us'), false);
    assert.equal(store.has('chat-1@c.us'), false);
    assert.equal(store.has('chat-2@c.us'), true);

    const reloaded = createUserRestoredChats({ filePath: file });
    assert.equal(reloaded.has('new-chat@c.us'), true);
    assert.equal(reloaded.has('newest@c.us'), true);
    assert.equal(reloaded.has('chat-0@c.us'), false);
    assert.equal(reloaded.has('chat-1@c.us'), false);
    assert.equal(reloaded.has('chat-4999@c.us'), true);
    const count = withDb(file, (db) =>
      Number(db.prepare('SELECT COUNT(*) AS n FROM user_restored_chats').get().n));
    assert.equal(count, 5000);
  });
});

function withBusyRead(filePath, fn) {
  const original = fs.openSync;
  fs.openSync = (target, ...rest) => {
    if (typeof target === 'string' && path.resolve(target) === path.resolve(filePath)) {
      throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    }
    return original.call(fs, target, ...rest);
  };
  try {
    return fn();
  } finally {
    fs.openSync = original;
  }
}

describe('unreadable registry', () => {
  it('treats every chat as restored while the registry is unreadable', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restored-outage-'));
    try {
      const filePath = path.join(dir, 'restored.json');
      createUserRestoredChats({ filePath }).record('known@c.us');
      const store = withBusyRead(filePath, () => {
        const degraded = createUserRestoredChats({ filePath });
        assert.equal(degraded.isProtected('other@c.us'), true);
        return degraded;
      });
      assert.equal(store.isProtected('other@c.us'), false);
      assert.equal(store.isProtected('known@c.us'), true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('counts only the linked account\'s restores while the registry is readable', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restored-outage-account-'));
    try {
      const filePath = path.join(dir, 'restored.json');
      const first = createUserRestoredChats({ filePath });
      first.setAccount('a@c.us');
      first.record('known@c.us');
      const store = createUserRestoredChats({ filePath });
      store.setAccount('b@c.us');
      assert.equal(store.isProtected('known@c.us'), false);
      store.setAccount('a@c.us');
      assert.equal(store.isProtected('known@c.us'), true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe('corrupt user-restored chats fail closed', () => {
  it('never auto-archives, auto-blocks, or auto-labels from a corrupt file', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restored-corrupt-actions-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const filePath = path.join(dir, 'restored.json');
    fs.writeFileSync(filePath, '{not json');
    const restored = createUserRestoredChats({ filePath });
    assert.equal(restored.isDegraded(), true);
    assert.equal(restored.isProtected('85260003333@c.us'), true);
    assert.ok(fs.readdirSync(dir).some((entry) => entry.startsWith('restored.json.corrupt.')));

    const CHAT = '85260003333@c.us';
    const SCENARIOS = [
      {
        id: 'corrupt-block',
        body: '登入 https://malicious-block-test.invalid/verify',
        verdict: { action: 'archive', strong: true, confidence: 0.9 },
      },
      {
        id: 'corrupt-label',
        body: '你好，我哋有個投資計劃想介紹俾你',
        verdict: { action: 'no_action', pitch: true, confidence: 0.9 },
      },
    ];
    for (const scenario of SCENARIOS) {
      const calls = [];
      const contact = { id: CHAT, number: '85260003333', isMyContact: false, isMe: false, pushname: 'Ada' };
      const chat = { id: CHAT, isGroup: false };
      const raw = {
        getSelfWid: () => 'me@c.us',
        getSelfLid: () => null,
        isSelfChatId: async (id) => id === 'me@c.us',
        getChat: async () => chat,
        getContact: async () => contact,
        getChatContact: async () => contact,
        canBlockContact: () => true,
        blockContact: async () => {},
        saveContactName: async () => {},
        deleteContactName: async () => {},
        muteChat: async () => true,
        archiveChat: async () => {},
        sendText: async () => ({ id: `text-${calls.length}` }),
        sendPoll: async () => ({ id: `poll-${calls.length}` }),
      };
      const transport = { [WA_TRANSPORT]: true, name: 'mock', handlers: {}, on() {} };
      for (const [name, fn] of Object.entries(raw)) {
        transport[name] = (...args) => {
          calls.push(name);
          return fn(...args);
        };
      }
      const llm = {
        enabled: true,
        apiUrl: 'http://llm.test/v1',
        fetchImpl: llmChatResponse(scenario.verdict),
      };
      const result = await handleWaMessage(
        {
          fromMe: false,
          body: scenario.body,
          type: 'chat',
          from: CHAT,
          id: scenario.id,
          getChat: async () => chat,
          getContact: async () => contact,
        },
        {
          transport,
          pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
          recentContext: createRecentContext(),
          env: {
            BOT_STATE_DB_PATH: path.join(dir, 'blocks.jsonl'),
            CONTEXT_LLM_ENABLED: 'true',
            LLM_REVIEW_MIN_CONFIDENCE: '0.7',
            LLM_REVIEW_COOLDOWN_MS: '0',
            PITCH_LABEL_ENABLED: 'true',
          },
          maskClient: createStubJevlikeClient(),
          llmReview: llm,
          contextLlm: llm,
          reviewQueue: null,
          botContactNames: createBotContactNames(),
          userRestoredChats: restored,
        },
      );
      assert.equal(result?.archived, false);
      assert.equal(result?.blocked, false);
      assert.equal(result?.labelled, false);
      const writes = calls.filter((name) =>
        ['blockContact', 'saveContactName', 'deleteContactName', 'muteChat', 'archiveChat'].includes(name),
      );
      assert.deepEqual(writes, [], `${scenario.id} must not write to WhatsApp`);
    }
  });
});

describe('user-restored chats schema validation fails closed', () => {
  const INVALID_SCHEMAS = [
    ['empty object', {}],
    ['string chatIds', { chatIds: '85291234567@c.us' }],
    ['null bucket chatIds', { byAccount: { acct: { chatIds: null } } }],
    ['array root', []],
    ['null root', null],
    ['string root', 'hello'],
    ['array byAccount', { byAccount: [] }],
    ['null byAccount bucket', { byAccount: { acct: null } }],
    ['mixed chatIds and byAccount', {
      chatIds: ['85291110000@c.us'],
      byAccount: { acct: { chatIds: ['85292220000@c.us'] } },
    }],
    ['empty byAccount key', { byAccount: { '': { chatIds: [] } } }],
    ['whitespace byAccount key', { byAccount: { '   ': { chatIds: [] } } }],
    ['legacy wrapper', { legacy: { chatIds: ['85291110000@c.us'] } }],
    ['non-string chatIds elements', { chatIds: [null, 42, '', {}, '85291110000@c.us'] }],
  ];

  for (const [name, payload] of INVALID_SCHEMAS) {
    it(`treats ${name} as corrupt and protects every chat`, (t) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restored-schema-'));
      const file = path.join(dir, 'restored.json');
      fs.writeFileSync(file, JSON.stringify(payload));
      const db = trackDb(t, openStateDb(path.join(dir, 'bot-state.db')));
      t.after(() => {
        closeTrackedDbs(t);
        fs.rmSync(dir, { recursive: true, force: true });
      });
      const reasons = [];
      migrateLegacyStateFiles(db, {
        baseDir: dir,
        env: { USER_RESTORED_CHATS_PATH: file },
        onCorrupt: (reason) => reasons.push(reason),
      });

      const store = createUserRestoredChats({ stateDb: db });
      assert.equal(store.isDegraded(), true);
      assert.equal(store.isProtected('85291234567@c.us'), true);
      assert.equal(store.isProtected('85290003333@c.us'), true);
      assert.equal(reasons.length, 1);
      assert.ok(fs.readdirSync(dir).some((entry) => entry.startsWith('restored.json.corrupt.')));
    });
  }

  it('still loads valid entries alongside malformed chatIds elements', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restored-schema-partial-'));
    const file = path.join(dir, 'restored.json');
    fs.writeFileSync(file, JSON.stringify({ chatIds: [null, 42, '', '85291110000@c.us'] }));
    const db = trackDb(t, openStateDb(path.join(dir, 'bot-state.db')));
    t.after(() => {
      closeTrackedDbs(t);
      fs.rmSync(dir, { recursive: true, force: true });
    });
    migrateLegacyStateFiles(db, { baseDir: dir, env: { USER_RESTORED_CHATS_PATH: file } });

    const store = createUserRestoredChats({ stateDb: db });
    assert.equal(store.isDegraded(), true);
    assert.equal(store.has('85291110000@c.us'), true);
    assert.equal(store.has('42'), false);
  });

  it('fails closed on the first isProtected call after loading an invalid legacy schema', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restored-schema-recovery-'));
    const file = path.join(dir, 'restored.json');
    fs.writeFileSync(file, JSON.stringify({ chatIds: '85291234567@c.us' }));
    const db = trackDb(t, openStateDb(path.join(dir, 'bot-state.db')));
    t.after(() => {
      closeTrackedDbs(t);
      fs.rmSync(dir, { recursive: true, force: true });
    });
    migrateLegacyStateFiles(db, { baseDir: dir, env: { USER_RESTORED_CHATS_PATH: file } });

    const store = createUserRestoredChats({ stateDb: db });
    assert.equal(store.isProtected('85290003333@c.us'), true);
    assert.equal(store.isDegraded(), true);
  });

  it('keeps valid legacy and account-partitioned files working cleanly', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restored-schema-valid-'));
    t.after(() => {
      closeTrackedDbs(t);
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const legacyDir = path.join(dir, 'legacy');
    fs.mkdirSync(legacyDir);
    fs.writeFileSync(
      path.join(legacyDir, 'user-restored-chats.json'),
      JSON.stringify({ chatIds: ['85291110000@c.us'] }),
    );
    const legacyDb = trackDb(t, openStateDb(path.join(legacyDir, 'bot-state.db')));
    migrateLegacyStateFiles(legacyDb, { baseDir: legacyDir, env: {} });
    const legacy = createUserRestoredChats({ stateDb: legacyDb });
    assert.equal(legacy.isDegraded(), false);
    assert.equal(legacy.isProtected('85291110000@c.us'), true);
    assert.equal(legacy.isProtected('85291110001@c.us'), false);

    const partitionedDir = path.join(dir, 'partitioned');
    fs.mkdirSync(partitionedDir);
    fs.writeFileSync(
      path.join(partitionedDir, 'user-restored-chats.json'),
      JSON.stringify({ version: 2, byAccount: { 'acct@c.us': { chatIds: ['85292220000@c.us'] } } }),
    );
    const partitionedDb = trackDb(t, openStateDb(path.join(partitionedDir, 'bot-state.db')));
    migrateLegacyStateFiles(partitionedDb, { baseDir: partitionedDir, env: {} });
    const partitioned = createUserRestoredChats({ stateDb: partitionedDb });
    partitioned.setAccount('acct@c.us');
    assert.equal(partitioned.isDegraded(), false);
    assert.equal(partitioned.isProtected('85292220000@c.us'), true);
    assert.equal(partitioned.isProtected('85292220001@c.us'), false);
  });

  it('notifies state_corrupt for structurally invalid but syntactically valid JSON', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restored-schema-alert-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'restored.json');
    fs.writeFileSync(file, JSON.stringify({ chatIds: '85291234567@c.us' }));

    const events = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        try {
          events.push(JSON.parse(body));
        } catch { /* ignore non-JSON test request body */ }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const { port } = server.address();

    const modulePath = path.join(__dirname, 'store', 'user-restored-chats.js');
    const dbModule = path.join(__dirname, 'store', 'db.js');
    const migrateModule = path.join(__dirname, 'store', 'migrate-legacy.js');
    const alertModule = path.join(__dirname, 'clients', 'caregiver-alert.js');
    const script = `
      const path = require('path');
      const { openStateDb } = require(${JSON.stringify(dbModule)});
      const { migrateLegacyStateFiles } = require(${JSON.stringify(migrateModule)});
      const { createUserRestoredChats } = require(${JSON.stringify(modulePath)});
      const { notifyOperationalEvent } = require(${JSON.stringify(alertModule)});
      const dir = path.dirname(${JSON.stringify(file)});
      const notify = (reason) => notifyOperationalEvent('state_corrupt', reason);
      const db = openStateDb(${JSON.stringify(path.join(dir, 'bot-state.db'))}, { onCorrupt: notify });
      migrateLegacyStateFiles(db, { baseDir: dir, env: { USER_RESTORED_CHATS_PATH: ${JSON.stringify(file)} }, onCorrupt: notify });
      const store = createUserRestoredChats({ stateDb: db });
      if (!store.isProtected('85291234567@c.us') || !store.isDegraded()) process.exit(2);
      setTimeout(() => { db.close(); process.exit(0); }, 300);
    `;
    await new Promise((resolve, reject) => {
      execFile(
        process.execPath,
        ['-e', script],
        {
          env: {
            ...process.env,
            CAREGIVER_ALERT_WEBHOOK_URL: `http://127.0.0.1:${port}/hook`,
          },
        },
        (err) => {
          if (err) reject(err);
          else resolve();
        },
      );
    });

    assert.ok(
      events.some((event) => event.event === 'state_corrupt'),
      'a structurally invalid file must emit a state_corrupt operational event',
    );
  });
});
