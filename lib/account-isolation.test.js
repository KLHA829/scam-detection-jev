'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { attachHandlers } = require('../whatsapp-bot');
const { createReviewQueue } = require('./store/review-queue');
const { createBotContactNames } = require('./store/bot-contact-names');
const { createLlmReviewCooldownStore } = require('./store/llm-review-cooldown');
const { createUserRestoredChats } = require('./store/user-restored-chats');
const { createRecentContext } = require('./pipeline/context-llm');
const { createOperatorState } = require('./store/operator-mode');
const { createActionPacer } = require('./core/action-pacer');
const { appendBlockRecord } = require('./store/block-log');
const { loadRecentBlocksForCommands } = require('./operator/commands');
const { createWhatsmeowTransport } = require('./clients/whatsmeow/index');
const { createStubJevlikeClient } = require('../stub-jevlike');
const { withDb } = require('./store/db');

const ACCOUNT_A = '85299990001@c.us';
const ACCOUNT_A_LID = '111111@lid';
const ACCOUNT_B = '85299990002@c.us';

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`condition not met within ${timeoutMs}ms`);
}

function makeFakeTransport(initialSelfWid) {
  const emitter = new EventEmitter();
  let currentSelfWid = initialSelfWid;
  const sentTexts = [];
  const sentPolls = [];
  const archivedChats = [];
  const unblockedContacts = [];
  const contacts = new Map();

  return {
    on: (ev, fn) => emitter.on(ev, fn),
    emit: (ev, ...args) => emitter.emit(ev, ...args),
    setSelfWid(wid) {
      currentSelfWid = wid;
    },
    getSelfWid: () => currentSelfWid,
    isSelfChatId: async (chatId) => Boolean(currentSelfWid && chatId === currentSelfWid),
    sendText: async (to, text) => {
      sentTexts.push({ to, text });
      return { id: `txt-${sentTexts.length}` };
    },
    sendPoll: async (to, poll) => {
      const id = `poll-${sentPolls.length + 1}`;
      sentPolls.push({ id, to, poll });
      return { id };
    },
    getChat: async (id) => ({ id, isGroup: false, isChannel: false }),
    getChatContact: async (chat) =>
      contacts.get(chat.id) || {
        id: chat.id,
        number: String(chat.id || '').replace(/@.*/, ''),
        name: '',
        pushname: 'User',
        isMyContact: false,
        isMe: false,
        contactsSynced: true,
      },
    getContact: async (id) => contacts.get(id) || null,
    archiveChat: async (chat) => {
      archivedChats.push(chat.id);
    },
    unblockContact: async (contact) => {
      unblockedContacts.push(contact && contact.id);
    },
    unmuteChat: async () => {},
    deleteContactName: async () => {},
    setContact(id, contact) {
      contacts.set(id, contact);
    },
    sentTexts,
    sentPolls,
    archivedChats,
    unblockedContacts,
  };
}

function makeIncomingMessage({ id, chatId, body, contact, fromMe = false }) {
  return {
    id,
    from: chatId,
    author: chatId,
    fromMe,
    type: 'chat',
    body,
    notifyName: contact.pushname || contact.name || 'Sender',
    isForwarded: false,
    async getChat() {
      return { id: chatId, isGroup: false, isChannel: false };
    },
    async getContact() {
      return contact;
    },
    async forward() {},
  };
}

async function startSwitchMockBridge() {
  const token = 'switch-test-token';
  let healthState = {
    ok: true,
    state: 'ready',
    connected: true,
    loggedIn: true,
    contactsSynced: true,
    storeId: 'store-switch-test',
    selfWid: ACCOUNT_A,
    selfLid: ACCOUNT_A_LID,
  };
  const sseClients = new Set();

  const server = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(healthState));
      return;
    }
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (req.url === '/v1/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.flushHeaders();
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }
    if (req.url === '/v1/lid-mappings') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ mappings: [] }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    token,
    sseClients,
    setHealth(next) {
      healthState = { ...healthState, ...next };
    },
    pushEvent(id, type, data) {
      const frame = `id: ${id}\nevent: ${type}\ndata: ${JSON.stringify({ id, type, data })}\n\n`;
      for (const res of sseClients) res.write(frame);
    },
    async close() {
      for (const res of sseClients) res.end();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

describe('class-wide cross-account state isolation (A -> logout -> B)', () => {
  it('isolates every per-account store across A -> logout (qr) -> B and preserves A on same-account re-link', async (t) => {
    const dir = tempDir('account-iso-');
    const prevBlockLog = process.env.BOT_STATE_DB_PATH;
    const blockLogPath = path.join(dir, 'blocks.jsonl');
    process.env.BOT_STATE_DB_PATH = blockLogPath;
    t.after(() => {
      if (prevBlockLog === undefined) delete process.env.BOT_STATE_DB_PATH;
      else process.env.BOT_STATE_DB_PATH = prevBlockLog;
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const queuePath = path.join(dir, 'review-queue.json');
    const namesPath = path.join(dir, 'bot-contact-names.json');
    const cooldownPath = path.join(dir, 'llm-cooldown.json');
    const restoredPath = path.join(dir, 'user-restored-chats.json');
    const contextPath = path.join(dir, 'recent-context.json');
    const operatorPath = path.join(dir, 'operator-mode.json');

    const env = {
      LLM_REVIEW_ENABLED: 'true',
      CONTEXT_LLM_ENABLED: 'true',
      LLM_REVIEW_MIN_CONFIDENCE: '0.7',
      LLM_REVIEW_COOLDOWN_MS: '600000',
      OPERATOR_MODE: 'auto',
      BOT_STATE_DB_PATH: blockLogPath,
    };

    const reviewQueue = createReviewQueue({ filePath: queuePath });
    const botContactNames = createBotContactNames({ filePath: namesPath });
    const llmCooldownStore = createLlmReviewCooldownStore({ filePath: cooldownPath, env });
    const userRestoredChats = createUserRestoredChats({ filePath: restoredPath });
    const recentContext = createRecentContext({ filePath: contextPath });
    const operator = createOperatorState({ env, filePath: operatorPath });
    const transport = makeFakeTransport(ACCOUNT_A);

    let llmCalls = 0;
    const contextLlm = {
      apiKey: 'test-key',
      apiUrl: 'http://127.0.0.1:9/v1/chat/completions',
      model: 'test-model',
      fetchImpl: async () => {
        llmCalls += 1;
        const payload = JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  action: 'archive',
                  confidence: 0.95,
                  strong: true,
                  reason: 'scam_investment',
                }),
              },
            },
          ],
        });
        return {
          ok: true,
          status: 200,
          async text() {
            return payload;
          },
          async json() {
            return JSON.parse(payload);
          },
        };
      },
    };

    attachHandlers(transport, {
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      recentContext,
      maskClient: createStubJevlikeClient('benign'),
      env,
      contextLlm,
      operator,
      reviewQueue,
      llmCooldownStore,
      botContactNames,
      userRestoredChats,
    });

    // --- Account A ready & populates every per-account store ---
    transport.emit('ready');

    const unblockChatId = '85261230001@c.us';
    const labeledChatId = '85261230002@c.us';
    const cooldownChatId = '85261230003@c.us';
    const restoredChatId = '85261230004@c.us';
    const contextChatId = '85261230005@c.us';

    // 1. Unblock queue item + block log for Account A (plus a legacy untagged block that A unblocked)
    reviewQueue.add({
      kind: 'unblock',
      pollId: 'unblock-a-1',
      chatId: unblockChatId,
      digits: '85261230001',
      contactName: '（可疑詐騙）',
      blockContactName: '（可疑詐騙）',
      renamed: true,
      savedContact: false,
      createdAt: new Date().toISOString(),
      resolved: false,
    });
    appendBlockRecord(
      {
        at: new Date().toISOString(),
        accountId: ACCOUNT_A,
        chatId: unblockChatId,
        digits: '85261230001',
        pushName: 'Scammer A',
        blocked: true,
        archived: true,
      },
      blockLogPath,
    );
    appendBlockRecord(
      {
        at: new Date().toISOString(),
        chatId: '85261230099@c.us',
        digits: '85261230099',
        pushName: 'Legacy Unblocked',
        blocked: true,
        archived: true,
      },
      blockLogPath,
    );
    appendBlockRecord(
      {
        at: new Date().toISOString(),
        accountId: ACCOUNT_A,
        chatId: '85261230099@c.us',
        digits: '85261230099',
        blocked: false,
        unblocked: true,
      },
      blockLogPath,
    );
    // Legacy untagged block followed by foreign account's own tagged block + unblock:
    // the foreign unblock cancelled its own tagged block, not the older legacy block.
    appendBlockRecord(
      {
        at: new Date().toISOString(),
        chatId: '85261230098@c.us',
        digits: '85261230098',
        pushName: 'Legacy Kept',
        blocked: true,
        archived: true,
      },
      blockLogPath,
    );
    appendBlockRecord(
      {
        at: new Date().toISOString(),
        accountId: ACCOUNT_B,
        chatId: '85261230098@c.us',
        digits: '85261230098',
        pushName: 'B Own Block',
        blocked: true,
        archived: true,
      },
      blockLogPath,
    );
    appendBlockRecord(
      {
        at: new Date().toISOString(),
        accountId: ACCOUNT_B,
        chatId: '85261230098@c.us',
        digits: '85261230098',
        blocked: false,
        unblocked: true,
      },
      blockLogPath,
    );

    // 2. botContactNames for Account A
    botContactNames.record({ id: labeledChatId, number: '85261230002' }, '85261230002', '（可疑推銷）');
    assert.equal(botContactNames.wroteForNumber('85261230002', '（可疑推銷）'), true);

    // 3. LLM cooldown for Account A
    llmCooldownStore.set(cooldownChatId, Date.now());
    assert.notEqual(llmCooldownStore.get(cooldownChatId), undefined);

    // 4. userRestoredChats for Account A (via chat_archived false <- true)
    transport.emit('chat_archived', { id: restoredChatId, isGroup: false }, false, true);
    assert.equal(userRestoredChats.has(restoredChatId), true);

    // 5. recentContext for Account A
    recentContext.push(contextChatId, 'Account A secret chat');
    assert.equal(recentContext.hasChats(), true);

    // --- Logout (qr) -> Account B ready ---
    transport.setSelfWid(null);
    transport.emit('qr', 'qr-for-account-b');

    // While logged out, none of Account A's state is visible
    assert.equal(reviewQueue.findOpenUnblock().length, 0);
    assert.equal(botContactNames.wroteForNumber('85261230002', '（可疑推銷）'), false);
    assert.equal(llmCooldownStore.get(cooldownChatId), undefined);
    assert.equal(userRestoredChats.has(restoredChatId), false);
    assert.equal(recentContext.hasChats(), false);

    // Account B links
    transport.setSelfWid(ACCOUNT_B);
    transport.emit('ready');

    // 1. Account B typing 解除 must NOT unblock Account A's contact
    transport.emit(
      'message_create',
      makeIncomingMessage({
        id: 'self-b-unblock',
        chatId: ACCOUNT_B,
        body: '解除',
        fromMe: true,
        contact: { id: ACCOUNT_B, isMe: true },
      }),
    );
    await waitFor(() => transport.sentTexts.some((m) => m.to === ACCOUNT_B));
    assert.equal(transport.unblockedContacts.length, 0, 'Account B must not unblock Account A contact');
    assert.match(transport.sentTexts[transport.sentTexts.length - 1].text, /搵唔到符合嘅封鎖紀錄/);
    assert.equal(reviewQueue.findOpenUnblock().length, 0);
    assert.equal(reviewQueue.get('unblock-a-1').voidReason, 'account_changed');

    // 2. Account B's saved contact with same phone/name as A's bot-labeled contact must NOT be auto-archived
    const savedContactForB = {
      id: labeledChatId,
      number: '85261230002',
      name: '（可疑推銷）',
      pushname: 'Friend B',
      isMyContact: true,
      isMe: false,
      contactsSynced: true,
    };
    transport.setContact(labeledChatId, savedContactForB);
    assert.equal(botContactNames.wrote(savedContactForB), false);
    const llmBeforeSaved = llmCalls;
    transport.emit(
      'message',
      makeIncomingMessage({
        id: 'msg-b-saved',
        chatId: labeledChatId,
        body: '高回報投資，立即轉帳到指定戶口',
        contact: savedContactForB,
      }),
    );
    await waitFor(() => llmCalls > llmBeforeSaved && transport.sentPolls.length >= 1);
    assert.equal(
      transport.archivedChats.includes(labeledChatId),
      false,
      'Account B saved contact must never be auto-archived due to Account A botContactNames',
    );

    // 3. Account A's cooldown must NOT skip Account B's LLM review for the same chatId
    const unsavedCooldownContact = {
      id: cooldownChatId,
      number: '85261230003',
      name: '',
      pushname: 'Stranger',
      isMyContact: false,
      isMe: false,
      contactsSynced: true,
    };
    transport.setContact(cooldownChatId, unsavedCooldownContact);
    assert.equal(llmCooldownStore.get(cooldownChatId), undefined);
    const llmBeforeCooldown = llmCalls;
    transport.emit(
      'message',
      makeIncomingMessage({
        id: 'msg-b-cooldown',
        chatId: cooldownChatId,
        body: '高回報投資，立即轉帳',
        contact: unsavedCooldownContact,
      }),
    );
    await waitFor(() => llmCalls > llmBeforeCooldown && transport.archivedChats.includes(cooldownChatId));
    assert.equal(llmCalls, llmBeforeCooldown + 1, 'Account B must not be skipped by Account A cooldown');

    // 4. Account A's userRestoredChats must NOT defer Account B's verdict for the same chatId
    const unsavedRestoredContact = {
      id: restoredChatId,
      number: '85261230004',
      name: '',
      pushname: 'Stranger 2',
      isMyContact: false,
      isMe: false,
      contactsSynced: true,
    };
    transport.setContact(restoredChatId, unsavedRestoredContact);
    assert.equal(userRestoredChats.has(restoredChatId), false);
    const llmBeforeRestored = llmCalls;
    transport.emit(
      'message',
      makeIncomingMessage({
        id: 'msg-b-restored',
        chatId: restoredChatId,
        body: '保證高息回報，立即入金',
        contact: unsavedRestoredContact,
      }),
    );
    await waitFor(() => llmCalls > llmBeforeRestored && transport.archivedChats.includes(restoredChatId));
    assert.equal(
      transport.archivedChats.includes(restoredChatId),
      true,
      'Account B unsaved scam must not be deferred by Account A userRestoredChats',
    );

    // 5. Same-account re-link (A -> qr -> A) + cross-restart persistence preserves Account A's state
    transport.setSelfWid(null);
    transport.emit('qr', 'qr-relink-a');
    transport.setSelfWid(ACCOUNT_A);
    transport.emit('ready');

    assert.equal(botContactNames.wroteForNumber('85261230002', '（可疑推銷）'), true);
    assert.notEqual(llmCooldownStore.get(cooldownChatId), undefined);
    assert.equal(userRestoredChats.has(restoredChatId), true);
    const aHistory = loadRecentBlocksForCommands(env, 20, { accountId: ACCOUNT_A }).map((r) => r.chatId);
    assert.equal(aHistory.includes('85261230098@c.us'), true);
    assert.equal(aHistory.includes('85261230099@c.us'), false);
    const bHistory = loadRecentBlocksForCommands(env, 20, { accountId: ACCOUNT_B }).map((r) => r.chatId);
    assert.equal(bHistory.includes('85261230099@c.us'), false);

    // Fresh store instances loaded from disk also isolate A vs B
    const reloadedNames = createBotContactNames({ filePath: namesPath });
    const reloadedCooldown = createLlmReviewCooldownStore({ filePath: cooldownPath, env });
    const reloadedRestored = createUserRestoredChats({ filePath: restoredPath });

    reloadedNames.setAccount(ACCOUNT_A);
    reloadedCooldown.setAccount(ACCOUNT_A);
    reloadedRestored.setAccount(ACCOUNT_A);
    assert.equal(reloadedNames.wroteForNumber('85261230002', '（可疑推銷）'), true);
    assert.notEqual(reloadedCooldown.get(cooldownChatId), undefined);
    assert.equal(reloadedRestored.has(restoredChatId), true);

    reloadedNames.setAccount(ACCOUNT_B);
    reloadedCooldown.setAccount(ACCOUNT_B);
    reloadedRestored.setAccount(ACCOUNT_B);
    assert.equal(reloadedNames.wroteForNumber('85261230002', '（可疑推銷）'), false);
    assert.equal(reloadedRestored.has(restoredChatId), false);
  });

  it('clears transport selfWid and selfLid on qr and account switch so Account A LID is never treated as Account B self-chat', async (t) => {
    const dir = tempDir('transport-iso-');
    const bridge = await startSwitchMockBridge();
    const transport = createWhatsmeowTransport({
      baseUrl: bridge.baseUrl,
      token: bridge.token,
      cursorPath: path.join(dir, 'cursor.json'),
      reconnectBaseMs: 25,
      reconnectMaxMs: 50,
    });
    t.after(async () => {
      await transport.destroy();
      await bridge.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const events = [];
    transport.on('qr', () => events.push('qr'));
    transport.on('ready', () => events.push(`ready:${transport.getSelfWid()}:${transport.getSelfLid()}`));

    await transport.initialize();
    await waitFor(() => bridge.sseClients.size === 1);
    assert.equal(transport.getSelfWid(), ACCOUNT_A);
    assert.equal(transport.getSelfLid(), ACCOUNT_A_LID);
    assert.equal(await transport.isSelfChatId(ACCOUNT_A_LID), true);

    // Account A logs out -> qr
    bridge.setHealth({ state: 'qr', connected: false, loggedIn: false, selfWid: '', selfLid: '' });
    bridge.pushEvent('ep1:1', 'qr', { qr: 'qr-switch' });
    await waitFor(() => events.includes('qr'));

    assert.equal(transport.getSelfWid(), null, 'selfWid must clear on qr');
    assert.equal(transport.getSelfLid(), null, 'selfLid must clear on qr');
    assert.equal(await transport.isSelfChatId(ACCOUNT_A_LID), false, 'Account A LID must not be self-chat after qr');

    // Account B links without a selfLid
    bridge.setHealth({ state: 'ready', connected: true, loggedIn: true, selfWid: ACCOUNT_B, selfLid: '' });
    bridge.pushEvent('ep2:1', 'ready', { selfWid: ACCOUNT_B });
    await waitFor(() => events.includes(`ready:${ACCOUNT_B}:null`));

    assert.equal(transport.getSelfWid(), ACCOUNT_B);
    assert.equal(transport.getSelfLid(), null, 'Account A selfLid must not carry over to Account B');
    assert.equal(
      await transport.isSelfChatId(ACCOUNT_A_LID),
      false,
      'Account A LID must not be treated as Account B self-chat',
    );
    assert.equal(await transport.isSelfChatId(ACCOUNT_B), true);
  });
});

function withTransientReadError(targetPath, code, fn) {
  const original = fs.openSync;
  const resolved = path.resolve(targetPath);
  let active = true;
  fs.openSync = function patchedOpen(file, ...rest) {
    if (
      active &&
      typeof file === 'string' &&
      path.resolve(file) === resolved
    ) {
      const err = new Error(`${code}: injected transient read failure`);
      err.code = code;
      throw err;
    }
    return original.call(this, file, ...rest);
  };
  const clear = () => {
    active = false;
  };
  const restore = () => {
    fs.openSync = original;
  };
  try {
    const out = fn(clear);
    if (out && typeof out.then === 'function') {
      return out.finally(restore);
    }
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

describe('class-wide invariant: legacy unscoped data survives logged_out recovery without cross-account leaks across every account-partitioned store', () => {
  const LEGACY_CHAT = '85261239991@c.us';
  const LEGACY_PHONE = '85261239991';
  const LEGACY_LABEL = '（可疑推銷）';
  const EXTRA_CHAT = '85261239992@c.us';
  const EXTRA_PHONE = '85261239992';

  const PARTITION_STORES = [
    {
      file: 'user-restored-chats.js',
      fileName: 'user-restored-chats.db',
      seedLegacy: (filePath) => {
        withDb(filePath, (db) => {
          db.prepare('INSERT INTO user_restored_chats (account_id, chat_id, seq) VALUES (?, ?, ?)')
            .run('', LEGACY_CHAT, 1);
        });
      },
      create: (filePath) => createUserRestoredChats({ filePath }),
      readPresent: (store) => store.has(LEGACY_CHAT),
      writeExtra: (store) => store.record(EXTRA_CHAT),
      readExtra: (store) => store.has(EXTRA_CHAT),
      assertMigratedOnDisk: (filePath, accountId) => {
        const rows = withDb(filePath, (db) => db.prepare(
          'SELECT chat_id FROM user_restored_chats WHERE account_id = ?',
        ).all(accountId).map((row) => String(row.chat_id)));
        assert.ok(rows.includes(LEGACY_CHAT));
      },
      assertUnscopedKept: (filePath, { allowMigrated = false } = {}) => {
        if (!allowMigrated) {
          const unscoped = withDb(filePath, (db) => db.prepare(
            "SELECT chat_id FROM user_restored_chats WHERE account_id = ''",
          ).all().map((row) => String(row.chat_id)));
          assert.ok(unscoped.includes(LEGACY_CHAT));
        }
        const foreign = withDb(filePath, (db) => db.prepare(
          'SELECT chat_id FROM user_restored_chats WHERE account_id = ?',
        ).all(ACCOUNT_B).map((row) => String(row.chat_id)));
        assert.equal(foreign.includes(LEGACY_CHAT), false);
      },
    },
    {
      file: 'bot-contact-names.js',
      fileName: 'bot-contact-names.db',
      seedLegacy: (filePath) => {
        withDb(filePath, (db) => {
          db.prepare('INSERT INTO bot_contact_names (account_id, contact_key, name, seq) VALUES (?, ?, ?, ?)')
            .run('', LEGACY_CHAT, LEGACY_LABEL, 1);
        });
      },
      create: (filePath) => createBotContactNames({ filePath }),
      readPresent: (store) => store.wroteForNumber(LEGACY_PHONE, LEGACY_LABEL),
      writeExtra: (store) =>
        store.record({ id: EXTRA_CHAT, number: EXTRA_PHONE }, EXTRA_PHONE, LEGACY_LABEL),
      readExtra: (store) => store.wroteForNumber(EXTRA_PHONE, LEGACY_LABEL),
      assertMigratedOnDisk: (filePath, accountId) => {
        const rows = withDb(filePath, (db) => db.prepare(
          'SELECT contact_key, name FROM bot_contact_names WHERE account_id = ?',
        ).all(accountId));
        assert.ok(rows.some((row) => row.contact_key === LEGACY_CHAT && row.name === LEGACY_LABEL));
      },
      assertUnscopedKept: (filePath, { allowMigrated = false } = {}) => {
        if (!allowMigrated) {
          const unscoped = withDb(filePath, (db) => db.prepare(
            "SELECT contact_key FROM bot_contact_names WHERE account_id = ''",
          ).all().map((row) => String(row.contact_key)));
          assert.ok(unscoped.includes(LEGACY_CHAT));
        }
        const foreign = withDb(filePath, (db) => db.prepare(
          'SELECT contact_key FROM bot_contact_names WHERE account_id = ?',
        ).all(ACCOUNT_B).map((row) => String(row.contact_key)));
        assert.equal(foreign.includes(LEGACY_CHAT), false);
      },
    },
    {
      file: 'llm-review-cooldown.js',
      fileName: 'llm-review-cooldown.db',
      seedLegacy: (filePath) => {
        withDb(filePath, (db) => {
          db.prepare('INSERT INTO llm_cooldowns (account_id, chat_id, last_review_ms) VALUES (?, ?, ?)')
            .run('', LEGACY_CHAT, Date.now());
        });
      },
      create: (filePath) =>
        createLlmReviewCooldownStore({ filePath, env: { LLM_REVIEW_COOLDOWN_MS: '600000' } }),
      readPresent: (store) => store.get(LEGACY_CHAT) !== undefined,
      writeExtra: (store) => {
        try {
          store.set(EXTRA_CHAT, Date.now());
        } catch {
          // Expected while degraded; entry is still recorded in memory for ACCOUNT_A.
        }
      },
      readExtra: (store) => store.get(EXTRA_CHAT) !== undefined,
      assertMigratedOnDisk: (filePath, accountId) => {
        const rows = withDb(filePath, (db) => db.prepare(
          'SELECT chat_id, last_review_ms FROM llm_cooldowns WHERE account_id = ?',
        ).all(accountId));
        assert.ok(rows.some((row) => row.chat_id === LEGACY_CHAT && Number.isFinite(Number(row.last_review_ms))));
      },
      assertUnscopedKept: (filePath, { allowMigrated = false } = {}) => {
        if (!allowMigrated) {
          const unscoped = withDb(filePath, (db) => db.prepare(
            "SELECT chat_id FROM llm_cooldowns WHERE account_id = ''",
          ).all().map((row) => String(row.chat_id)));
          assert.ok(unscoped.includes(LEGACY_CHAT));
        }
        const foreign = withDb(filePath, (db) => db.prepare(
          'SELECT chat_id FROM llm_cooldowns WHERE account_id = ?',
        ).all(ACCOUNT_B).map((row) => String(row.chat_id)));
        assert.equal(foreign.includes(LEGACY_CHAT), false);
      },
    },
  ];

  it('covers every lib/**/*.js module that calls createAccountPartition', () => {
    const libDir = __dirname;
    const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return walk(full);
      return entry.name.endsWith('.js') && !entry.name.endsWith('.test.js') ? [full] : [];
    });
    const callers = walk(libDir)
      .filter((file) => {
        const source = fs.readFileSync(file, 'utf8');
        return source.includes('createAccountPartition(') && (source.includes("require('./account')") || source.includes("require('../store/account')"));
      })
      .map((file) => path.basename(file))
      .sort();
    const covered = PARTITION_STORES.map((entry) => entry.file).sort();
    assert.deepEqual(
      callers,
      covered,
      'every createAccountPartition-backed store must be covered by the logged_out legacy recovery invariant',
    );
  });

  it('preserves known-owner legacy data across logged_out recovery and never leaks it to another account across every createAccountPartition store', (t) => {
    const dir = tempDir('legacy-logged-out-inv-');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    for (const spec of PARTITION_STORES) {
      // Scenario 1: known-account startup EBUSY -> setAccount(A) -> setAccount(null) -> disk recovers -> setAccount(A)
      const p1 = path.join(dir, `s1-${spec.fileName}`);
      spec.seedLegacy(p1);
      withTransientReadError(p1, 'EBUSY', (clearError) => {
        const store = spec.create(p1);
        store.setAccount(ACCOUNT_A);
        store.setAccount(null);
        clearError();
        store.setAccount(ACCOUNT_A);
        assert.equal(
          spec.readPresent(store),
          true,
          `${spec.file}: legacy data must survive EBUSY -> setAccount(A) -> setAccount(null) -> recover -> setAccount(A)`,
        );
        spec.assertMigratedOnDisk(p1, ACCOUNT_A);

        // Must stay isolated from Account B and reload cleanly for Account A
        store.setAccount(null);
        assert.equal(spec.readPresent(store), false, `${spec.file}: must hide data while logged_out`);
        store.setAccount(ACCOUNT_B);
        assert.equal(spec.readPresent(store), false, `${spec.file}: must not leak A legacy data to B`);
        const reloaded = spec.create(p1);
        reloaded.setAccount(ACCOUNT_A);
        assert.equal(spec.readPresent(reloaded), true, `${spec.file}: migrated legacy data must persist on reload`);
      });

      // Scenario 2: known-account startup EBUSY -> setAccount(A) -> setAccount(null) -> disk recovers -> read while logged_out -> repeated setAccount(null) -> setAccount(A)
      const p2 = path.join(dir, `s2-${spec.fileName}`);
      spec.seedLegacy(p2);
      withTransientReadError(p2, 'EBUSY', (clearError) => {
        const store = spec.create(p2);
        store.setAccount(ACCOUNT_A);
        store.setAccount(null);
        clearError();
        assert.equal(
          spec.readPresent(store),
          false,
          `${spec.file}: recovering during logged_out read must not expose data while logged_out`,
        );
        // Repeated QR refresh while logged out must not discard recovered data
        store.setAccount(null);
        store.setAccount(ACCOUNT_A);
        assert.equal(
          spec.readPresent(store),
          true,
          `${spec.file}: recovered legacy data must survive logged_out read + repeated setAccount(null)`,
        );
        spec.assertMigratedOnDisk(p2, ACCOUNT_A);
      });

      // Scenario 3: known-account startup EBUSY -> setAccount(A) -> writeExtra(A) -> setAccount(null) -> disk recovers -> setAccount(B) -> setAccount(A)
      const p3 = path.join(dir, `s3-${spec.fileName}`);
      spec.seedLegacy(p3);
      withTransientReadError(p3, 'EBUSY', (clearError) => {
        const store = spec.create(p3);
        store.setAccount(ACCOUNT_A);
        spec.writeExtra(store);
        store.setAccount(null);
        clearError();
        store.setAccount(ACCOUNT_B);
        assert.equal(
          spec.readPresent(store),
          false,
          `${spec.file}: EBUSY -> A -> null -> recover -> B must NOT leak A's legacy data to B`,
        );
        assert.equal(
          spec.readExtra(store),
          false,
          `${spec.file}: EBUSY -> A -> write -> null -> recover -> B must NOT leak A's in-memory write to B`,
        );
        spec.assertUnscopedKept(p3);
        // When A re-links, A gets both its legacy data and its pre-logout write, and migrates under A only
        store.setAccount(null);
        store.setAccount(ACCOUNT_A);
        assert.equal(spec.readPresent(store), true, `${spec.file}: re-linking A must restore A's legacy data`);
        assert.equal(spec.readExtra(store), true, `${spec.file}: re-linking A must preserve A's pre-logout write`);
        spec.assertMigratedOnDisk(p3, ACCOUNT_A);
        spec.assertUnscopedKept(p3, { allowMigrated: true });
      });

      // Scenario 4: known-account startup EBUSY -> direct switch A -> B (no qr) -> disk recovers
      const p4 = path.join(dir, `s4-${spec.fileName}`);
      spec.seedLegacy(p4);
      withTransientReadError(p4, 'EBUSY', (clearError) => {
        const store = spec.create(p4);
        store.setAccount(ACCOUNT_A);
        store.setAccount(ACCOUNT_B);
        clearError();
        assert.equal(
          spec.readPresent(store),
          false,
          `${spec.file}: direct switch A -> B while EBUSY must NOT merge A's legacy data into B`,
        );
        spec.assertUnscopedKept(p4);
        store.setAccount(ACCOUNT_A);
        assert.equal(spec.readPresent(store), true, `${spec.file}: A must still recover its legacy data`);
        spec.assertMigratedOnDisk(p4, ACCOUNT_A);
      });

      // Scenario 5: unknown-owner healthy legacy -> setAccount(null) (QR before any account) -> setAccount(B)
      const p5 = path.join(dir, `s5-${spec.fileName}`);
      spec.seedLegacy(p5);
      const s5 = spec.create(p5);
      s5.setAccount(null);
      assert.equal(spec.readPresent(s5), false, `${spec.file}: must hide legacy data while logged_out`);
      s5.setAccount(ACCOUNT_B);
      assert.equal(
        spec.readPresent(s5),
        false,
        `${spec.file}: healthy legacy -> setAccount(null) -> setAccount(B) must NOT assign unknown legacy data to B`,
      );
      spec.assertUnscopedKept(p5);

      // Scenario 6: unknown-owner EBUSY legacy -> setAccount(null) (QR before any account) -> disk recovers -> setAccount(B)
      const p6 = path.join(dir, `s6-${spec.fileName}`);
      spec.seedLegacy(p6);
      withTransientReadError(p6, 'EBUSY', (clearError) => {
        const s6 = spec.create(p6);
        s6.setAccount(null);
        clearError();
        s6.setAccount(ACCOUNT_B);
        assert.equal(
          spec.readPresent(s6),
          false,
          `${spec.file}: EBUSY legacy -> setAccount(null) -> recover -> setAccount(B) must NOT assign unknown legacy data to B`,
        );
        spec.assertUnscopedKept(p6);
      });
    }
  });

  it('prevents false auto-archive of a legacy user-restored chat and prevents bot-contact-names cross-account leak through attachHandlers', async (t) => {
    const dir = tempDir('legacy-restored-e2e-');
    const prevBlockLog = process.env.BOT_STATE_DB_PATH;
    process.env.BOT_STATE_DB_PATH = path.join(dir, 'blocks.jsonl');
    t.after(() => {
      if (prevBlockLog === undefined) delete process.env.BOT_STATE_DB_PATH;
      else process.env.BOT_STATE_DB_PATH = prevBlockLog;
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const restoredPath = path.join(dir, 'user-restored-chats.db');
    const namesPath = path.join(dir, 'bot-contact-names.db');
    const contextPath = path.join(dir, 'recent-context.db');
    withDb(restoredPath, (db) => {
      db.prepare('INSERT INTO user_restored_chats (account_id, chat_id, seq) VALUES (?, ?, ?)')
        .run('', LEGACY_CHAT, 1);
    });
    withDb(namesPath, (db) => {
      db.prepare('INSERT INTO bot_contact_names (account_id, contact_key, name, seq) VALUES (?, ?, ?, ?)')
        .run('', LEGACY_CHAT, LEGACY_LABEL, 1);
    });
    // Account A was previously active so attachHandlers binds A at startup
    withDb(contextPath, (db) => {
      db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)')
        .run('recent_context.account_id', ACCOUNT_A);
    });

    const env = {
      OPERATOR_MODE: 'auto',
      LLM_REVIEW_ENABLED: 'true',
      CONTEXT_LLM_ENABLED: 'true',
      LLM_REVIEW_MIN_CONFIDENCE: '0.7',
      LLM_REVIEW_COOLDOWN_MS: '600000',
      BOT_STATE_DB_PATH: process.env.BOT_STATE_DB_PATH,
    };

    const transport = makeFakeTransport(null);
    let llmCalls = 0;
    const contextLlm = {
      apiKey: 'test-key',
      apiUrl: 'http://127.0.0.1:9/v1/chat/completions',
      model: 'test-model',
      fetchImpl: async () => {
        llmCalls += 1;
        const payload = JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  action: 'archive',
                  confidence: 0.95,
                  strong: true,
                  pitch: false,
                  reason: 'scam_investment',
                }),
              },
            },
          ],
        });
        return {
          ok: true,
          status: 200,
          async text() {
            return payload;
          },
          async json() {
            return JSON.parse(payload);
          },
        };
      },
    };

    const operator = createOperatorState({ filePath: path.join(dir, 'operator-mode.json'), env });
    const reviewQueue = createReviewQueue({ filePath: path.join(dir, 'review-queue.json') });
    const llmCooldownStore = createLlmReviewCooldownStore({ filePath: path.join(dir, 'llm-cooldown.json'), env });
    const recentContext = createRecentContext({ filePath: contextPath });
    const pacer = createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } });
    const maskClient = createStubJevlikeClient('benign');

    // Part 1: known-account A startup EBUSY on legacy bot-contact-names -> qr -> recover -> Account B links.
    // B's saved contact with the same phone & label name must stay savedContact: true (never falsely auto-archived).
    await withTransientReadError(namesPath, 'EBUSY', async (clearNamesErr) => {
      await withTransientReadError(restoredPath, 'EBUSY', async (clearRestoredErr) => {
        const botContactNames = createBotContactNames({ filePath: namesPath });
        const userRestoredChats = createUserRestoredChats({ filePath: restoredPath });
        attachHandlers(transport, {
          env,
          operator,
          reviewQueue,
          botContactNames,
          llmCooldownStore,
          userRestoredChats,
          recentContext,
          pacer,
          maskClient,
          contextLlm,
        });

        // QR fires while startup EBUSY is still active -> moves partitions to logged_out
        transport.emit('qr', 'qr-before-ready');
        // Disk recovers before ready
        clearNamesErr();
        clearRestoredErr();

        // Account B links first
        transport.setSelfWid(ACCOUNT_B);
        transport.emit('ready');

        assert.equal(
          botContactNames.wroteForNumber(LEGACY_PHONE, LEGACY_LABEL),
          false,
          'Account A legacy bot-contact-names must NOT leak to Account B',
        );
        const unscopedNames = withDb(namesPath, (db) => db.prepare(
          "SELECT contact_key FROM bot_contact_names WHERE account_id = ''",
        ).all().map((row) => String(row.contact_key)));
        const bNames = withDb(namesPath, (db) => db.prepare(
          'SELECT contact_key FROM bot_contact_names WHERE account_id = ?',
        ).all(ACCOUNT_B).map((row) => String(row.contact_key)));
        assert.ok(unscopedNames.includes(LEGACY_CHAT));
        assert.equal(bNames.includes(LEGACY_CHAT), false);
        const savedContactForB = {
          id: LEGACY_CHAT,
          number: LEGACY_PHONE,
          name: LEGACY_LABEL,
          pushname: 'Saved Friend B',
          isMyContact: true,
          isMe: false,
          contactsSynced: true,
        };
        transport.setContact(LEGACY_CHAT, savedContactForB);
        transport.emit(
          'message',
          makeIncomingMessage({
            id: 'msg-b-saved-after-ebusy-qr',
            chatId: LEGACY_CHAT,
            body: '保證高息回報，立即入金',
            contact: savedContactForB,
          }),
        );
        await waitFor(() => llmCalls >= 1 && transport.sentPolls.length >= 1);
        assert.equal(
          transport.archivedChats.includes(LEGACY_CHAT),
          false,
          'Account B saved contact must NOT be falsely auto-archived by Account A legacy bot-contact-names',
        );
        assert.equal(transport.sentPolls[0].to, ACCOUNT_B);

        // Part 2: Account A re-links -> A recovers both its legacy bot-contact-names AND user-restored-chats
        transport.setSelfWid(null);
        transport.emit('qr', 'qr-relink-a');
        transport.setSelfWid(ACCOUNT_A);
        transport.emit('ready');

        assert.equal(
          botContactNames.wroteForNumber(LEGACY_PHONE, LEGACY_LABEL),
          true,
          'Account A must still recover its legacy bot-contact-names after B linked first',
        );
        assert.equal(
          userRestoredChats.has(LEGACY_CHAT),
          true,
          'Account A legacy restored chat must be active after EBUSY -> qr -> recover -> ready',
        );

        const unsavedSenderForA = {
          id: LEGACY_CHAT,
          number: LEGACY_PHONE,
          name: '',
          pushname: 'Restored Contact',
          isMyContact: false,
          isMe: false,
          contactsSynced: true,
        };
        transport.setContact(LEGACY_CHAT, unsavedSenderForA);
        const pollsBeforeA = transport.sentPolls.length;
        const llmBeforeA = llmCalls;
        transport.emit(
          'message',
          makeIncomingMessage({
            id: 'msg-legacy-restored-a',
            chatId: LEGACY_CHAT,
            body: '保證高息回報，立即入金',
            contact: unsavedSenderForA,
          }),
        );

        await waitFor(() => llmCalls > llmBeforeA && transport.sentPolls.length > pollsBeforeA);
        assert.equal(
          transport.archivedChats.includes(LEGACY_CHAT),
          false,
          'Account A legacy user-restored chat must defer to operator review instead of false auto-archive',
        );
        assert.equal(transport.sentPolls[transport.sentPolls.length - 1].to, ACCOUNT_A);
      });
    });
  });
});
