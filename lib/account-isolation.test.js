'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { attachHandlers } = require('../whatsapp-bot');
const { createReviewQueue } = require('./review-queue');
const { createBotContactNames } = require('./bot-contact-names');
const { createLlmReviewCooldownStore } = require('./llm-review-cooldown');
const { createUserRestoredChats } = require('./user-restored-chats');
const { createRecentContext } = require('./context-llm');
const { createOperatorState } = require('./operator-mode');
const { createActionPacer } = require('./action-pacer');
const { appendBlockRecord } = require('./block-log');
const { loadRecentBlocksForCommands } = require('./operator-commands');
const { createWhatsmeowTransport } = require('./wa-transport/whatsmeow');
const { createStubJevlikeClient } = require('../stub-jevlike');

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
    const prevBlockLog = process.env.BLOCK_LOG_PATH;
    const blockLogPath = path.join(dir, 'blocks.jsonl');
    process.env.BLOCK_LOG_PATH = blockLogPath;
    t.after(() => {
      if (prevBlockLog === undefined) delete process.env.BLOCK_LOG_PATH;
      else process.env.BLOCK_LOG_PATH = prevBlockLog;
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
      BLOCK_LOG_PATH: blockLogPath,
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
  const original = fs.readFileSync;
  const resolved = path.resolve(targetPath);
  let active = true;
  fs.readFileSync = function patchedReadFileSync(file, ...rest) {
    if (
      active &&
      (typeof file === 'string' || Buffer.isBuffer(file)) &&
      path.resolve(String(file)) === resolved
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
    fs.readFileSync = original;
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

describe('class-wide invariant: legacy unscoped data survives logged_out recovery without cross-account leaks across every createAccountPartition store', () => {
  const LEGACY_CHAT = '85261239991@c.us';
  const LEGACY_PHONE = '85261239991';
  const LEGACY_LABEL = '（可疑推銷）';
  const EXTRA_CHAT = '85261239992@c.us';
  const EXTRA_PHONE = '85261239992';

  const PARTITION_STORES = [
    {
      file: 'user-restored-chats.js',
      fileName: 'user-restored-chats.json',
      seedLegacy: () => ({ chatIds: [LEGACY_CHAT] }),
      create: (filePath) => createUserRestoredChats({ filePath }),
      readPresent: (store) => store.has(LEGACY_CHAT),
      writeExtra: (store) => store.record(EXTRA_CHAT),
      readExtra: (store) => store.has(EXTRA_CHAT),
      assertMigratedOnDisk: (raw, accountId) => {
        assert.equal(raw.version, 2);
        assert.equal(raw.byAccount[accountId]?.chatIds?.includes(LEGACY_CHAT), true);
      },
    },
    {
      file: 'bot-contact-names.js',
      fileName: 'bot-contact-names.json',
      seedLegacy: () => ({ namesById: { [LEGACY_CHAT]: LEGACY_LABEL } }),
      create: (filePath) => createBotContactNames({ filePath }),
      readPresent: (store) => store.wroteForNumber(LEGACY_PHONE, LEGACY_LABEL),
      writeExtra: (store) =>
        store.record({ id: EXTRA_CHAT, number: EXTRA_PHONE }, EXTRA_PHONE, LEGACY_LABEL),
      readExtra: (store) => store.wroteForNumber(EXTRA_PHONE, LEGACY_LABEL),
      assertMigratedOnDisk: (raw, accountId) => {
        assert.equal(raw.version, 2);
        assert.equal(raw.byAccount[accountId]?.namesById?.[LEGACY_CHAT], LEGACY_LABEL);
      },
    },
    {
      file: 'llm-review-cooldown.js',
      fileName: 'llm-review-cooldown.json',
      seedLegacy: () => ({ lastReviewByChat: { [LEGACY_CHAT]: Date.now() } }),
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
      assertMigratedOnDisk: (raw, accountId) => {
        assert.equal(raw.version, 2);
        assert.equal(typeof raw.byAccount[accountId]?.lastReviewByChat?.[LEGACY_CHAT], 'number');
      },
    },
  ];

  it('covers every lib/*.js module that calls createAccountPartition', () => {
    const libDir = __dirname;
    const callers = fs
      .readdirSync(libDir)
      .filter((name) => name.endsWith('.js') && !name.endsWith('.test.js') && name !== 'account-scope.js')
      .filter((name) => fs.readFileSync(path.join(libDir, name), 'utf8').includes('createAccountPartition('))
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
      fs.writeFileSync(p1, JSON.stringify(spec.seedLegacy()));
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
        spec.assertMigratedOnDisk(JSON.parse(fs.readFileSync(p1, 'utf8')), ACCOUNT_A);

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
      fs.writeFileSync(p2, JSON.stringify(spec.seedLegacy()));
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
        spec.assertMigratedOnDisk(JSON.parse(fs.readFileSync(p2, 'utf8')), ACCOUNT_A);
      });

      // Scenario 3: known-account startup EBUSY -> setAccount(A) -> writeExtra(A) -> setAccount(null) -> disk recovers -> setAccount(B) -> setAccount(A)
      const p3 = path.join(dir, `s3-${spec.fileName}`);
      const s3Seed = JSON.stringify(spec.seedLegacy());
      fs.writeFileSync(p3, s3Seed);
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
        assert.equal(
          fs.readFileSync(p3, 'utf8'),
          s3Seed,
          `${spec.file}: linking B must leave legacy disk file untouched`,
        );
        // When A re-links, A gets both its legacy data and its pre-logout write, and migrates under A only
        store.setAccount(null);
        store.setAccount(ACCOUNT_A);
        assert.equal(spec.readPresent(store), true, `${spec.file}: re-linking A must restore A's legacy data`);
        assert.equal(spec.readExtra(store), true, `${spec.file}: re-linking A must preserve A's pre-logout write`);
        const onDisk = JSON.parse(fs.readFileSync(p3, 'utf8'));
        spec.assertMigratedOnDisk(onDisk, ACCOUNT_A);
        assert.equal(onDisk.byAccount[ACCOUNT_B], undefined, `${spec.file}: B must have no migrated bucket on disk`);
      });

      // Scenario 4: known-account startup EBUSY -> direct switch A -> B (no qr) -> disk recovers
      const p4 = path.join(dir, `s4-${spec.fileName}`);
      const s4Seed = JSON.stringify(spec.seedLegacy());
      fs.writeFileSync(p4, s4Seed);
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
        assert.equal(fs.readFileSync(p4, 'utf8'), s4Seed, `${spec.file}: direct switch must leave disk untouched for B`);
        store.setAccount(ACCOUNT_A);
        assert.equal(spec.readPresent(store), true, `${spec.file}: A must still recover its legacy data`);
        spec.assertMigratedOnDisk(JSON.parse(fs.readFileSync(p4, 'utf8')), ACCOUNT_A);
      });

      // Scenario 5: unknown-owner healthy legacy -> setAccount(null) (QR before any account) -> setAccount(B)
      const p5 = path.join(dir, `s5-${spec.fileName}`);
      const s5Seed = JSON.stringify(spec.seedLegacy());
      fs.writeFileSync(p5, s5Seed);
      const s5 = spec.create(p5);
      s5.setAccount(null);
      assert.equal(spec.readPresent(s5), false, `${spec.file}: must hide legacy data while logged_out`);
      s5.setAccount(ACCOUNT_B);
      assert.equal(
        spec.readPresent(s5),
        false,
        `${spec.file}: healthy legacy -> setAccount(null) -> setAccount(B) must NOT assign unknown legacy data to B`,
      );
      assert.equal(
        fs.readFileSync(p5, 'utf8'),
        s5Seed,
        `${spec.file}: unknown-owner healthy legacy file must stay unmigrated on disk after QR -> B`,
      );

      // Scenario 6: unknown-owner EBUSY legacy -> setAccount(null) (QR before any account) -> disk recovers -> setAccount(B)
      const p6 = path.join(dir, `s6-${spec.fileName}`);
      const s6Seed = JSON.stringify(spec.seedLegacy());
      fs.writeFileSync(p6, s6Seed);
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
        assert.equal(
          fs.readFileSync(p6, 'utf8'),
          s6Seed,
          `${spec.file}: unknown-owner EBUSY legacy file must stay unmigrated on disk after QR -> B`,
        );
      });
    }
  });

  it('prevents false auto-archive of a legacy user-restored chat and prevents bot-contact-names cross-account leak through attachHandlers', async (t) => {
    const dir = tempDir('legacy-restored-e2e-');
    const prevBlockLog = process.env.BLOCK_LOG_PATH;
    process.env.BLOCK_LOG_PATH = path.join(dir, 'blocks.jsonl');
    t.after(() => {
      if (prevBlockLog === undefined) delete process.env.BLOCK_LOG_PATH;
      else process.env.BLOCK_LOG_PATH = prevBlockLog;
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const restoredPath = path.join(dir, 'user-restored-chats.json');
    const namesPath = path.join(dir, 'bot-contact-names.json');
    const contextPath = path.join(dir, 'recent-context.json');
    fs.writeFileSync(restoredPath, JSON.stringify({ chatIds: [LEGACY_CHAT] }));
    const legacyNamesSeed = JSON.stringify({ namesById: { [LEGACY_CHAT]: LEGACY_LABEL } });
    fs.writeFileSync(namesPath, legacyNamesSeed);
    // Account A was previously active in recent-context.json so attachHandlers binds A at startup
    fs.writeFileSync(contextPath, JSON.stringify({ version: 2, accountId: ACCOUNT_A, chats: {} }));

    const env = {
      OPERATOR_MODE: 'auto',
      LLM_REVIEW_ENABLED: 'true',
      CONTEXT_LLM_ENABLED: 'true',
      LLM_REVIEW_MIN_CONFIDENCE: '0.7',
      LLM_REVIEW_COOLDOWN_MS: '600000',
      BLOCK_LOG_PATH: process.env.BLOCK_LOG_PATH,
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
        assert.equal(
          fs.readFileSync(namesPath, 'utf8'),
          legacyNamesSeed,
          'linking Account B must leave Account A legacy bot-contact-names.json untouched on disk',
        );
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
