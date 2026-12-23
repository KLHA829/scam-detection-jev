'use strict';

/**
 * Class-wide resilience invariants for every JS disk-backed state and feed store:
 *   1. review-queue.json (lib/review-queue.js)
 *   2. threat-feed-hosts.json (lib/malicious-hosts.js — loadFeedHosts)
 *   3. malicious-hosts.json (lib/malicious-hosts.js — loadMaliciousHosts / reloadMaliciousHosts)
 *   4. bot-contact-names.json (lib/bot-contact-names.js)
 *   5. user-restored-chats.json (lib/user-restored-chats.js)
 *   6. blocks.jsonl (lib/block-log.js)
 *   7. operator-mode.json (lib/operator-mode.js)
 *   8. llm-review-cooldown.json (lib/llm-review-cooldown.js)
 *   9. recent-context.json (lib/context-llm.js)
 *  10. wa-bridge-cursor.json (lib/wa-transport/whatsmeow.js)
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
require('../scripts/block-log-test-setup');

const { createReviewQueue } = require('./review-queue');
const {
  loadFeedHosts,
  resetFeedHostsCache,
  loadMaliciousHosts,
  reloadMaliciousHosts,
  resetMaliciousHostsCache,
} = require('./malicious-hosts');
const { createBotContactNames } = require('./bot-contact-names');
const { createUserRestoredChats } = require('./user-restored-chats');
const { appendBlockRecord, readRecentBlockRecords } = require('./block-log');
const { writeJsonFileAtomic } = require('./json-store');
const { createOperatorState } = require('./operator-mode');
const {
  createLlmReviewCooldownStore,
  recordChatLlmReviewSuccess,
} = require('./llm-review-cooldown');
const { createRecentContext } = require('./context-llm');
const { createWhatsmeowTransport } = require('./wa-transport/whatsmeow');
const { processIncomingMessage } = require('./handle-incoming');
const { createStubJevlikeClient } = require('../stub-jevlike');

const TRANSIENT_READ_CODES = ['EBUSY', 'EACCES'];
const TRANSIENT_WRITE_CODES = ['EACCES', 'ENOSPC'];

function makeIoError(code) {
  const err = new Error(`${code}: injected transient failure`);
  err.code = code;
  return err;
}

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function withPatchedFs(fnName, matcher, code, fn) {
  const original = fs[fnName];
  fs[fnName] = function patchedFs(target, ...rest) {
    if (matcher(target, ...rest)) throw makeIoError(code);
    return original.call(this, target, ...rest);
  };
  const restore = () => {
    fs[fnName] = original;
  };
  try {
    const out = fn(restore);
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

function targetMatches(target, filePath) {
  if (typeof target !== 'string' && !Buffer.isBuffer(target)) return false;
  return path.resolve(String(target)) === path.resolve(filePath);
}

function targetMatchesOrTmp(target, filePath) {
  if (typeof target !== 'string' && !Buffer.isBuffer(target)) return false;
  const resolved = path.resolve(String(target));
  const base = path.resolve(filePath);
  return resolved === base || resolved.startsWith(`${base}.`);
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(predicate(), 'condition timed out');
}

async function startCursorMockBridge(t, { storeId = 'inv-store' } = {}) {
  const seenLastEventIds = [];
  let sseRes = null;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, state: 'ready', storeId, selfWid: '85299990000@c.us' }));
      return;
    }
    if (url.pathname === '/v1/events') {
      seenLastEventIds.push(req.headers['last-event-id'] || '');
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(': ok\n\n');
      sseRes = res;
      req.on('close', () => {
        if (sseRes === res) sseRes = null;
      });
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    if (sseRes) sseRes.end();
    server.close();
  });
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    token: 'inv-token',
    seenLastEventIds,
    pushEvent(id, event, payload) {
      if (!sseRes) throw new Error('SSE stream not connected');
      sseRes.write(`id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    },
  };
}

/**
 * Registry of all JS disk-backed state and feed stores.
 * Each descriptor defines how to seed valid state, mutate while degraded,
 * verify recovery on the very next read AND mutating call, inject transient
 * write failures, and seed malformed entries alongside valid ones.
 */
const DISK_STORES = [
  {
    name: 'review-queue (lib/review-queue.js)',
    fileName: 'review-queue.json',
    readFn: 'readFileSync',
    writeFn: 'openSync',
    seedValid(filePath) {
      fs.writeFileSync(
        filePath,
        JSON.stringify({
          items: {
            'poll-seed': {
              pollId: 'poll-seed',
              messageId: 'msg-seed',
              chatId: '85290001111@c.us',
              resolved: false,
              createdAt: '2026-01-01T00:00:00.000Z',
            },
          },
        }),
      );
    },
    seedMalformed(filePath) {
      fs.writeFileSync(
        filePath,
        JSON.stringify({
          items: {
            'bad-str': 'not-an-object',
            'bad-null': null,
            'bad-arr': [1, 2],
            'poll-seed': {
              pollId: 'poll-seed',
              messageId: 'msg-seed',
              chatId: '85290001111@c.us',
              resolved: false,
              createdAt: '2026-01-01T00:00:00.000Z',
            },
          },
        }),
      );
    },
    create: (filePath) => createReviewQueue({ filePath }),
    assertDiskSeedIntact(filePath) {
      const disk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      assert.equal(disk.items['poll-seed'].messageId, 'msg-seed');
      assert.equal(disk.items['poll-seed'].resolved, false);
    },
    mutateWhileDegraded(store) {
      assert.throws(() =>
        store.add({
          pollId: 'poll-degraded',
          messageId: 'msg-degraded',
          chatId: '85290002222@c.us',
          resolved: false,
          createdAt: '2026-01-02T00:00:00.000Z',
        }),
      );
    },
    readRecoversSeed(store) {
      assert.equal(store.get('poll-seed')?.messageId, 'msg-seed');
      assert.equal(store.findOpenByMessageId('msg-seed')?.pollId, 'poll-seed');
    },
    mutateRecoversSeed(store, filePath) {
      const voided = store.voidByMessageId('msg-seed', 'edited');
      assert.equal(voided.length, 1);
      assert.equal(voided[0].pollId, 'poll-seed');
      const disk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      assert.equal(disk.items['poll-seed'].resolved, true);
      assert.equal(disk.items['poll-seed'].voidReason, 'edited');
    },
    writeUnderFailure(store) {
      assert.throws(() =>
        store.add({
          pollId: 'poll-fail',
          messageId: 'msg-fail',
          chatId: '85290003333@c.us',
          resolved: false,
          createdAt: '2026-01-03T00:00:00.000Z',
        }),
      );
    },
    assertInMemoryIntactAfterWriteFailure(store) {
      assert.equal(store.get('poll-seed')?.messageId, 'msg-seed');
      assert.equal(store.get('poll-fail'), null);
    },
    assertMalformedFiltered(store) {
      assert.equal(store.get('poll-seed')?.messageId, 'msg-seed');
      assert.equal(store.get('bad-str'), null);
      assert.equal(store.get('bad-null'), null);
      assert.equal(store.get('bad-arr'), null);
    },
  },
  {
    name: 'threat-feed-hosts (lib/malicious-hosts.js loadFeedHosts)',
    fileName: 'threat-feed-hosts.json',
    readFn: 'readFileSync',
    writeFn: null,
    seedValid(filePath) {
      fs.writeFileSync(filePath, JSON.stringify({ hosts: ['phish-seed.example'] }));
    },
    seedMalformed(filePath) {
      fs.writeFileSync(
        filePath,
        JSON.stringify({ hosts: [null, 123, {}, '', 'phish-seed.example'] }),
      );
    },
    create(filePath) {
      resetFeedHostsCache();
      loadFeedHosts(filePath);
      return { filePath };
    },
    assertDiskSeedIntact(filePath) {
      const disk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      assert.deepEqual(disk.hosts, ['phish-seed.example']);
    },
    mutateWhileDegraded() {},
    readRecoversSeed({ filePath }) {
      assert.deepEqual(loadFeedHosts(filePath), ['phish-seed.example']);
    },
    mutateRecoversSeed({ filePath }) {
      assert.deepEqual(loadFeedHosts(filePath), ['phish-seed.example']);
    },
    assertMalformedFiltered({ filePath }) {
      assert.deepEqual(loadFeedHosts(filePath), ['phish-seed.example']);
    },
    cleanup() {
      resetFeedHostsCache();
    },
  },
  {
    name: 'malicious-hosts (lib/malicious-hosts.js loadMaliciousHosts)',
    fileName: 'malicious-hosts.json',
    readFn: 'readFileSync',
    writeFn: null,
    seedValid(filePath) {
      fs.writeFileSync(filePath, JSON.stringify({ hosts: ['curated-seed.example'] }));
    },
    seedMalformed(filePath) {
      // Curated blocklist rejects malformed files on reload and keeps previous valid list.
      fs.writeFileSync(filePath, JSON.stringify({ hosts: ['curated-seed.example'] }));
      resetMaliciousHostsCache();
      assert.deepEqual(loadMaliciousHosts(filePath), ['curated-seed.example']);
      fs.writeFileSync(filePath, JSON.stringify({ hosts: ['curated-seed.example', 123] }));
    },
    createForMalformed(filePath) {
      return { filePath };
    },
    create(filePath) {
      resetMaliciousHostsCache();
      try {
        loadMaliciousHosts(filePath);
      } catch {
        // Initial read failure is expected during transient EBUSY/EACCES injection.
      }
      return { filePath };
    },
    assertDiskSeedIntact(filePath) {
      const disk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      assert.deepEqual(disk.hosts, ['curated-seed.example']);
    },
    mutateWhileDegraded() {},
    readRecoversSeed({ filePath }) {
      assert.deepEqual(loadMaliciousHosts(filePath), ['curated-seed.example']);
    },
    mutateRecoversSeed({ filePath }) {
      assert.deepEqual(reloadMaliciousHosts(filePath), ['curated-seed.example']);
    },
    assertMalformedFiltered({ filePath }) {
      assert.throws(() => reloadMaliciousHosts(filePath));
      assert.deepEqual(loadMaliciousHosts(filePath), ['curated-seed.example']);
    },
    cleanup() {
      resetMaliciousHostsCache();
    },
  },
  {
    name: 'bot-contact-names (lib/bot-contact-names.js)',
    fileName: 'bot-contact-names.json',
    readFn: 'readFileSync',
    writeFn: 'openSync',
    seedValid(filePath) {
      fs.writeFileSync(
        filePath,
        JSON.stringify({ namesById: { '85290001111@c.us': '（可疑推銷）' } }),
      );
    },
    seedMalformed(filePath) {
      fs.writeFileSync(
        filePath,
        JSON.stringify({
          namesById: {
            '': 'ignored',
            'bad-num@c.us': 123,
            'bad-obj@c.us': {},
            '85290001111@c.us': '（可疑推銷）',
          },
        }),
      );
    },
    create: (filePath) => createBotContactNames({ filePath }),
    assertDiskSeedIntact(filePath) {
      const disk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      assert.equal(disk.namesById['85290001111@c.us'], '（可疑推銷）');
    },
    mutateWhileDegraded(store) {
      store.record(null, '85290002222', '（可疑推銷）');
    },
    readRecoversSeed(store) {
      assert.equal(
        store.wrote({ id: { _serialized: '85290001111@c.us' }, name: '（可疑推銷）' }),
        true,
      );
    },
    mutateRecoversSeed(store, filePath) {
      store.record(null, '85290003333', '（可疑推銷）');
      const disk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      assert.equal(disk.namesById['85290001111@c.us'], '（可疑推銷）');
      assert.equal(disk.namesById['85290003333@c.us'], '（可疑推銷）');
    },
    writeUnderFailure(store) {
      assert.doesNotThrow(() => store.record(null, '85290004444', '（可疑推銷）'));
    },
    assertInMemoryIntactAfterWriteFailure(store) {
      assert.equal(
        store.wrote({ id: { _serialized: '85290001111@c.us' }, name: '（可疑推銷）' }),
        true,
      );
      assert.equal(
        store.wrote({ id: { _serialized: '85290004444@c.us' }, name: '（可疑推銷）' }),
        true,
      );
    },
    assertMalformedFiltered(store) {
      assert.equal(
        store.wrote({ id: { _serialized: '85290001111@c.us' }, name: '（可疑推銷）' }),
        true,
      );
      assert.equal(store.wrote({ id: { _serialized: 'bad-num@c.us' }, name: '123' }), false);
    },
  },
  {
    name: 'user-restored-chats (lib/user-restored-chats.js)',
    fileName: 'user-restored-chats.json',
    readFn: 'readFileSync',
    writeFn: 'openSync',
    seedValid(filePath) {
      fs.writeFileSync(filePath, JSON.stringify({ chatIds: ['85290001111@c.us'] }));
    },
    seedMalformed(filePath) {
      fs.writeFileSync(
        filePath,
        JSON.stringify({ chatIds: [null, 42, '', {}, '85290001111@c.us'] }),
      );
    },
    create: (filePath) => createUserRestoredChats({ filePath }),
    assertDiskSeedIntact(filePath) {
      const disk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      assert.ok(disk.chatIds.includes('85290001111@c.us'));
    },
    mutateWhileDegraded(store) {
      store.record('85290002222@c.us');
    },
    readRecoversSeed(store) {
      assert.equal(store.has('85290001111@c.us'), true);
    },
    mutateRecoversSeed(store, filePath) {
      // Repeating a chatId queued while degraded must recover disk and flush it to disk.
      store.record('85290002222@c.us');
      const disk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      assert.ok(disk.chatIds.includes('85290001111@c.us'));
      assert.ok(disk.chatIds.includes('85290002222@c.us'));
    },
    writeUnderFailure(store) {
      assert.doesNotThrow(() => store.record('85290004444@c.us'));
    },
    assertInMemoryIntactAfterWriteFailure(store) {
      assert.equal(store.has('85290001111@c.us'), true);
      assert.equal(store.has('85290004444@c.us'), true);
    },
    assertMalformedFiltered(store) {
      assert.equal(store.has('85290001111@c.us'), true);
      assert.equal(store.has('42'), false);
    },
  },
  {
    name: 'block-log (lib/block-log.js)',
    fileName: 'blocks.jsonl',
    readFn: 'openSync',
    writeFn: 'openSync',
    seedValid(filePath) {
      fs.writeFileSync(
        filePath,
        `${JSON.stringify({ chatId: '85290001111@c.us', digits: '85290001111', blocked: true })}\n`,
      );
    },
    seedMalformed(filePath) {
      fs.writeFileSync(
        filePath,
        [
          'not-json',
          '123',
          '"bare-string"',
          '[]',
          'null',
          JSON.stringify({ chatId: '85290001111@c.us', digits: '85290001111', blocked: true }),
          '{"truncated":',
        ].join('\n'),
      );
    },
    create(filePath) {
      try {
        readRecentBlockRecords(20, filePath);
      } catch {
        // Initial read failure is expected during transient EBUSY/EACCES injection.
      }
      return { filePath };
    },
    assertDiskSeedIntact(filePath) {
      const text = fs.readFileSync(filePath, 'utf8');
      assert.ok(text.includes('85290001111@c.us'));
    },
    mutateWhileDegraded() {},
    readRecoversSeed({ filePath }) {
      const rows = readRecentBlockRecords(20, filePath);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].chatId, '85290001111@c.us');
    },
    mutateRecoversSeed({ filePath }) {
      appendBlockRecord({ chatId: '85290003333@c.us', digits: '85290003333', blocked: true }, filePath);
      const rows = readRecentBlockRecords(20, filePath);
      assert.deepEqual(
        rows.map((r) => r.chatId),
        ['85290001111@c.us', '85290003333@c.us'],
      );
    },
    writeUnderFailure({ filePath }) {
      assert.throws(() =>
        appendBlockRecord({ chatId: '85290004444@c.us', digits: '85290004444', blocked: true }, filePath),
      );
    },
    assertInMemoryIntactAfterWriteFailure({ filePath }) {
      const rows = readRecentBlockRecords(20, filePath);
      assert.deepEqual(
        rows.map((r) => r.chatId),
        ['85290001111@c.us'],
      );
    },
    assertMalformedFiltered({ filePath }) {
      const rows = readRecentBlockRecords(20, filePath);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].chatId, '85290001111@c.us');
    },
  },
  {
    name: 'operator-mode (lib/operator-mode.js)',
    fileName: 'operator-mode.json',
    readFn: 'readFileSync',
    writeFn: 'openSync',
    seedValid(filePath) {
      fs.writeFileSync(filePath, JSON.stringify({ mode: 'auto', setupPollId: 'setup-seed' }));
    },
    seedMalformed(filePath) {
      fs.writeFileSync(
        filePath,
        JSON.stringify({ mode: 'auto', setupPollId: 'setup-seed', bad: [1, 2, 3] }),
      );
    },
    create: (filePath) => createOperatorState({ env: {}, filePath }),
    assertDiskSeedIntact(filePath) {
      const disk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      assert.equal(disk.mode, 'auto');
      assert.equal(disk.setupPollId, 'setup-seed');
    },
    mutateWhileDegraded(store) {
      assert.equal(store.mode(), 'guided');
      assert.throws(() => store.choose('guided'));
    },
    readRecoversSeed(store) {
      assert.equal(store.mode(), 'auto');
      assert.equal(store.setupPollId(), 'setup-seed');
    },
    mutateRecoversSeed(store, filePath) {
      store.choose('guided');
      const disk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      assert.equal(disk.mode, 'guided');
      assert.equal(disk.setupPollId, 'setup-seed');
    },
    writeUnderFailure(store) {
      assert.throws(() => store.choose('guided'));
    },
    assertInMemoryIntactAfterWriteFailure(store) {
      assert.equal(store.mode(), 'auto');
      assert.equal(store.setupPollId(), 'setup-seed');
    },
    assertMalformedFiltered(store) {
      assert.equal(store.mode(), 'auto');
      assert.equal(store.setupPollId(), 'setup-seed');
    },
  },
  {
    name: 'llm-review-cooldown (lib/llm-review-cooldown.js)',
    fileName: 'llm-review-cooldown.json',
    readFn: 'readFileSync',
    writeFn: 'openSync',
    seedValid(filePath) {
      fs.writeFileSync(
        filePath,
        JSON.stringify({ lastReviewByChat: { '85290001111@c.us': Date.now() } }),
      );
    },
    seedMalformed(filePath) {
      fs.writeFileSync(
        filePath,
        JSON.stringify({
          lastReviewByChat: {
            '': Date.now(),
            'bad-str@c.us': 'not-a-number',
            'bad-null@c.us': null,
            '85290001111@c.us': Date.now(),
          },
        }),
      );
    },
    create: (filePath) =>
      createLlmReviewCooldownStore({ filePath, env: { LLM_REVIEW_COOLDOWN_MS: '600000' } }),
    assertDiskSeedIntact(filePath) {
      const disk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      assert.ok(Number.isFinite(disk.lastReviewByChat['85290001111@c.us']));
    },
    mutateWhileDegraded(store) {
      assert.throws(() => store.set('85290002222@c.us', Date.now()));
    },
    readRecoversSeed(store) {
      assert.ok(Number.isFinite(store.get('85290001111@c.us')));
    },
    mutateRecoversSeed(store, filePath) {
      store.set('85290003333@c.us', Date.now());
      const disk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      assert.ok(Number.isFinite(disk.lastReviewByChat['85290001111@c.us']));
      assert.ok(Number.isFinite(disk.lastReviewByChat['85290003333@c.us']));
    },
    writeUnderFailure(store) {
      assert.doesNotThrow(() => recordChatLlmReviewSuccess('85290004444@c.us', { store }));
    },
    assertInMemoryIntactAfterWriteFailure(store) {
      assert.ok(Number.isFinite(store.get('85290001111@c.us')));
      assert.ok(Number.isFinite(store.get('85290004444@c.us')));
    },
    assertMalformedFiltered(store) {
      assert.ok(Number.isFinite(store.get('85290001111@c.us')));
      assert.equal(store.get('bad-str@c.us'), undefined);
      assert.equal(store.get('bad-null@c.us'), undefined);
    },
  },
  {
    name: 'recent-context (lib/context-llm.js)',
    fileName: 'recent-context.json',
    readFn: 'readFileSync',
    writeFn: 'openSync',
    seedValid(filePath) {
      fs.writeFileSync(
        filePath,
        JSON.stringify({
          version: 1,
          accountId: 'acct-1',
          chats: [
            {
              chatId: '85290001111@c.us',
              modelList: [{ messageId: 'm-seed', fromMe: false, body: 'seed hello' }],
              receiptList: [{ messageId: 'm-seed', fromMe: false, body: 'seed hello' }],
              inbound: 1,
              firstMessageId: 'm-seed',
              replied: false,
            },
          ],
        }),
      );
    },
    seedMalformed(filePath) {
      fs.writeFileSync(
        filePath,
        JSON.stringify({
          version: 1,
          accountId: 'acct-1',
          chats: [
            null,
            'bad',
            { chatId: 123, modelList: [] },
            {
              chatId: '85290001111@c.us',
              modelList: [null, { body: 999 }, { messageId: 'm-seed', fromMe: false, body: 'seed hello' }],
              receiptList: [null, { messageId: 'm-seed', fromMe: false, body: 'seed hello' }],
              inbound: 1,
              firstMessageId: 'm-seed',
              replied: false,
            },
          ],
        }),
      );
    },
    create: (filePath) => createRecentContext({ filePath }),
    assertDiskSeedIntact(filePath) {
      const disk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      assert.ok(disk.chats.some((c) => c.chatId === '85290001111@c.us'));
    },
    mutateWhileDegraded(store) {
      store.push('85290002222@c.us', 'degraded turn', { messageId: 'm-deg' });
    },
    readRecoversSeed(store) {
      const turns = store.recent('85290001111@c.us');
      assert.equal(turns.length, 1);
      assert.equal(turns[0].body, 'seed hello');
    },
    mutateRecoversSeed(store, filePath) {
      store.push('85290003333@c.us', 'after recovery', { messageId: 'm-new' });
      const disk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const ids = disk.chats.map((c) => c.chatId);
      assert.ok(ids.includes('85290001111@c.us'));
      assert.ok(ids.includes('85290003333@c.us'));
    },
    writeUnderFailure(store) {
      assert.doesNotThrow(() =>
        store.push('85290004444@c.us', 'write fail turn', { messageId: 'm-fail' }),
      );
    },
    assertInMemoryIntactAfterWriteFailure(store) {
      assert.equal(store.recent('85290001111@c.us')[0]?.body, 'seed hello');
      assert.equal(store.recent('85290004444@c.us')[0]?.body, 'write fail turn');
    },
    assertMalformedFiltered(store) {
      const turns = store.recent('85290001111@c.us');
      assert.equal(turns.length, 1);
      assert.equal(turns[0].body, 'seed hello');
    },
  },
];

describe('Rank 1 invariants — disk-backed state and feed store resilience', () => {
  for (const spec of DISK_STORES) {
    describe(spec.name, () => {
      for (const code of TRANSIENT_READ_CODES) {
        it(`survives transient ${code} on startup read without clobbering disk and recovers on next read`, (t) => {
          const dir = makeTempDir(t, 'inv-read-');
          const filePath = path.join(dir, spec.fileName);
          if (spec.cleanup) t.after(spec.cleanup);
          spec.seedValid(filePath);

          const store = withPatchedFs(
            spec.readFn,
            (target) => targetMatches(target, filePath),
            code,
            () => {
              const created = spec.create(filePath);
              spec.mutateWhileDegraded(created, filePath);
              return created;
            },
          );

          spec.assertDiskSeedIntact(filePath);
          spec.readRecoversSeed(store, filePath);
        });

        it(`recovers immediately on the very next mutating call after transient ${code} clears`, (t) => {
          const dir = makeTempDir(t, 'inv-mutate-');
          const filePath = path.join(dir, spec.fileName);
          if (spec.cleanup) t.after(spec.cleanup);
          spec.seedValid(filePath);

          const store = withPatchedFs(
            spec.readFn,
            (target) => targetMatches(target, filePath),
            code,
            () => {
              const created = spec.create(filePath);
              spec.mutateWhileDegraded(created, filePath);
              return created;
            },
          );

          spec.assertDiskSeedIntact(filePath);
          spec.mutateRecoversSeed(store, filePath);
        });
      }

      if (spec.writeFn) {
        for (const code of TRANSIENT_WRITE_CODES) {
          it(`does not corrupt in-memory or on-disk state on transient write ${code}`, (t) => {
            const dir = makeTempDir(t, 'inv-write-');
            const filePath = path.join(dir, spec.fileName);
            if (spec.cleanup) t.after(spec.cleanup);
            spec.seedValid(filePath);
            const store = spec.create(filePath);

            withPatchedFs(
              spec.writeFn,
              (target) => targetMatchesOrTmp(target, filePath),
              code,
              () => {
                spec.writeUnderFailure(store, filePath);
              },
            );

            spec.assertDiskSeedIntact(filePath);
            spec.assertInMemoryIntactAfterWriteFailure(store, filePath);
          });
        }
      }

      it('preserves valid entries when malformed or non-string entries are seeded on disk', (t) => {
        const dir = makeTempDir(t, 'inv-malformed-');
        const filePath = path.join(dir, spec.fileName);
        if (spec.cleanup) t.after(spec.cleanup);
        spec.seedMalformed(filePath);
        const store = spec.createForMalformed ? spec.createForMalformed(filePath) : spec.create(filePath);
        spec.assertMalformedFiltered(store, filePath);
      });
    });
  }

  describe('threat-feed-hosts warm-cache refresh resilience', () => {
    it('keeps previous cached feed hosts on transient EBUSY during refresh and loads new hosts once cleared', (t) => {
      const dir = makeTempDir(t, 'inv-feed-warm-');
      const filePath = path.join(dir, 'threat-feed-hosts.json');
      t.after(() => resetFeedHostsCache());
      fs.writeFileSync(filePath, JSON.stringify({ hosts: ['first-feed.example'] }));
      resetFeedHostsCache();
      assert.deepEqual(loadFeedHosts(filePath), ['first-feed.example']);

      fs.writeFileSync(filePath, JSON.stringify({ hosts: ['second-feed.example'] }));
      const future = new Date(Date.now() + 5000);
      fs.utimesSync(filePath, future, future);

      const duringOutage = withPatchedFs(
        'readFileSync',
        (target) => targetMatches(target, filePath),
        'EBUSY',
        () => loadFeedHosts(filePath),
      );
      assert.deepEqual(duringOutage, ['first-feed.example']);
      assert.deepEqual(loadFeedHosts(filePath), ['second-feed.example']);
    });
  });

  describe('wa-bridge-cursor (lib/wa-transport/whatsmeow.js)', () => {
    for (const code of TRANSIENT_READ_CODES) {
      it(`survives transient ${code} on startup read without clobbering disk and recovers cursor on connect`, async (t) => {
        const dir = makeTempDir(t, 'inv-cursor-');
        const cursorPath = path.join(dir, 'wa-bridge-cursor.json');
        const seed = {
          cursorsByStore: { 'inv-store': 'ep-seed:10', 'other-store': 'ep-other:5' },
          cursorsByUrl: {},
          handledSelfIds: ['self-seed'],
        };
        fs.writeFileSync(cursorPath, JSON.stringify(seed));

        const bridge = await startCursorMockBridge(t, { storeId: 'inv-store' });
        const transport = withPatchedFs(
          'readFileSync',
          (target) => targetMatches(target, cursorPath),
          code,
          () =>
            createWhatsmeowTransport({
              baseUrl: bridge.baseUrl,
              token: bridge.token,
              cursorPath,
              reconnectBaseMs: 25,
              reconnectMaxMs: 50,
            }),
        );
        t.after(() => transport.destroy());

        await transport.initialize();
        await waitFor(() => bridge.seenLastEventIds.length > 0);
        assert.equal(bridge.seenLastEventIds[0], 'ep-seed:10');

        bridge.pushEvent('ep-seed:11', 'message', {
          id: 'm-11',
          chatId: '85290001111@c.us',
          fromMe: false,
          body: 'hello',
        });
        await waitFor(() => fs.readFileSync(cursorPath, 'utf8').includes('ep-seed:11'));
        const onDisk = JSON.parse(fs.readFileSync(cursorPath, 'utf8'));
        assert.equal(onDisk.cursorsByStore['inv-store'], 'ep-seed:11');
        assert.equal(onDisk.cursorsByStore['other-store'], 'ep-other:5');
        assert.ok(onDisk.handledSelfIds.includes('self-seed'));
      });
    }

    it('preserves valid entries when malformed cursor entries are seeded on disk', async (t) => {
      const dir = makeTempDir(t, 'inv-cursor-malformed-');
      const cursorPath = path.join(dir, 'wa-bridge-cursor.json');
      fs.writeFileSync(
        cursorPath,
        JSON.stringify({
          cursorsByStore: { 'inv-store': 'ep-seed:20', bad: 123, empty: '' },
          cursorsByUrl: { bad: null },
          handledSelfIds: [null, 99, '', 'self-seed'],
        }),
      );

      const bridge = await startCursorMockBridge(t, { storeId: 'inv-store' });
      const transport = createWhatsmeowTransport({
        baseUrl: bridge.baseUrl,
        token: bridge.token,
        cursorPath,
      });
      t.after(() => transport.destroy());

      await transport.initialize();
      await waitFor(() => bridge.seenLastEventIds.length > 0);
      assert.equal(bridge.seenLastEventIds[0], 'ep-seed:20');
    });

    it('treats a corrupt cursor file as degraded and does not overwrite it', async (t) => {
      const dir = makeTempDir(t, 'inv-cursor-corrupt-');
      const cursorPath = path.join(dir, 'wa-bridge-cursor.json');
      const corruptContent = '{not json';
      fs.writeFileSync(cursorPath, corruptContent);

      const bridge = await startCursorMockBridge(t, { storeId: 'inv-store' });
      const transport = createWhatsmeowTransport({
        baseUrl: bridge.baseUrl,
        token: bridge.token,
        cursorPath,
        reconnectBaseMs: 25,
        reconnectMaxMs: 50,
      });
      t.after(() => transport.destroy());
      const selfEvents = [];
      transport.on('message_create', (msg) => selfEvents.push(msg.id));

      await transport.initialize();
      await waitFor(() => bridge.seenLastEventIds.length > 0);
      assert.ok(
        fs.readdirSync(dir).some((name) => name.startsWith('wa-bridge-cursor.json.corrupt.')),
      );

      bridge.pushEvent('ep-corrupt:1', 'ready', { selfWid: '85299990000@c.us' });
      bridge.pushEvent('ep-corrupt:2', 'message_create', {
        id: 'self-corrupt',
        chatId: '85299990000@c.us',
        from: '85299990000@c.us',
        fromMe: true,
        type: 'chat',
        body: '解除',
      });
      await new Promise((resolve) => setTimeout(resolve, 60));

      assert.deepEqual(selfEvents, []);
      assert.equal(fs.readFileSync(cursorPath, 'utf8'), corruptContent);
    });

    it('writes wa-bridge-cursor.json with 0600 permissions and tightens an existing loose file', async (t) => {
      if (process.platform === 'win32') return;
      const dir = makeTempDir(t, 'inv-cursor-perms-');
      const cursorPath = path.join(dir, 'wa-bridge-cursor.json');
      fs.writeFileSync(
        cursorPath,
        JSON.stringify({
          cursorsByStore: { 'inv-store': 'ep-perm:10' },
          cursorsByUrl: {},
          handledSelfIds: [],
        }),
        { mode: 0o644 },
      );
      fs.chmodSync(cursorPath, 0o644);

      const bridge = await startCursorMockBridge(t, { storeId: 'inv-store' });
      const transport = createWhatsmeowTransport({
        baseUrl: bridge.baseUrl,
        token: bridge.token,
        cursorPath,
      });
      t.after(() => transport.destroy());
      await transport.initialize();
      await waitFor(() => bridge.seenLastEventIds.length > 0);
      assert.equal(fs.statSync(cursorPath).mode & 0o777, 0o600);

      bridge.pushEvent('ep-perm:11', 'message', {
        id: 'm-perm',
        chatId: '85290001111@c.us',
        fromMe: false,
        body: 'hello',
      });
      await waitFor(() => fs.readFileSync(cursorPath, 'utf8').includes('ep-perm:11'));
      assert.equal(fs.statSync(cursorPath).mode & 0o777, 0o600);
    });
  });

  describe('caller resilience under transient store write failures (handle-incoming.js)', () => {
    it('keeps processIncomingMessage operational on ENOSPC while preserving anti-false-block policy', async (t) => {
      const dir = makeTempDir(t, 'inv-caller-');
      const blockLogPath = path.join(dir, 'blocks.jsonl');
      const cooldownPath = path.join(dir, 'cooldown.json');
      const contextPath = path.join(dir, 'recent-context.json');
      fs.writeFileSync(blockLogPath, '');
      const cooldownStore = createLlmReviewCooldownStore({
        filePath: cooldownPath,
        env: { LLM_REVIEW_COOLDOWN_MS: '600000' },
      });
      const recentContext = createRecentContext({ filePath: contextPath });

      const archived = [];
      const blocked = [];
      const env = {
        LLM_REVIEW_ENABLED: 'true',
        LLM_REVIEW_API_URL: 'http://127.0.0.1:9/v1',
        LLM_REVIEW_API_KEY: 'inv-key',
        LLM_REVIEW_MIN_CONFIDENCE: '0.7',
        LLM_REVIEW_COOLDOWN_MS: '600000',
        CONTEXT_LLM_ENABLED: 'true',
        BLOCK_ENABLED: 'true',
        BLOCK_LOG_PATH: blockLogPath,
        OPERATOR_MODE: 'auto',
      };
      const scamFetch = async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    action: 'archive',
                    strong: true,
                    confidence: 0.95,
                    reason: 'scam',
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );

      await withPatchedFs(
        'openSync',
        (target) =>
          targetMatchesOrTmp(target, cooldownPath) || targetMatchesOrTmp(target, contextPath),
        'ENOSPC',
        async () => {
          await withPatchedFs(
            'openSync',
            (target, flags) =>
              targetMatches(target, blockLogPath) &&
              typeof flags === 'string' &&
              flags.includes('a'),
            'ENOSPC',
            async () => {
              // Unsaved contact with curated malicious-host URL: still blocks even if block log / cooldown / context writes fail.
              const unsavedResult = await processIncomingMessage(
                {
                  type: 'chat',
                  messageId: 'm-unsaved',
                  chatId: '85290001111@c.us',
                  body: '請登入 https://malicious-block-test.invalid/login',
                  fromMe: false,
                  isGroup: false,
                  savedContact: false,
                },
                {
                  maskClient: createStubJevlikeClient('benign'),
                  resolveNumber: async () => ({ digits: '85290001111', unresolvedLid: false }),
                  recentContext,
                  llmCooldownStore: cooldownStore,
                  env,
                  llmReview: { enabled: true, apiUrl: 'http://llm.test/v1', fetchImpl: scamFetch },
                  archiveChat: async (chatId) => archived.push(chatId),
                  blockContact: async () => {
                    blocked.push('85290001111@c.us');
                    return { blocked: true, renamed: true, muted: true, errors: [] };
                  },
                },
              );
              assert.equal(unsavedResult.archived, true);
              assert.deepEqual(blocked, ['85290001111@c.us']);

              // Saved contact: anti-false-block policy still holds under write failures (never auto-archived/blocked).
              const savedResult = await processIncomingMessage(
                {
                  type: 'chat',
                  messageId: 'm-saved',
                  chatId: '85290009999@c.us',
                  body: '請登入 https://malicious-block-test.invalid/login',
                  fromMe: false,
                  isGroup: false,
                  savedContact: true,
                },
                {
                  maskClient: createStubJevlikeClient('benign'),
                  resolveNumber: async () => ({ digits: '85290009999', unresolvedLid: false }),
                  recentContext,
                  llmCooldownStore: cooldownStore,
                  env,
                  llmReview: { enabled: true, apiUrl: 'http://llm.test/v1', fetchImpl: scamFetch },
                  archiveChat: async (chatId) => archived.push(chatId),
                  blockContact: async () => {
                    blocked.push('85290009999@c.us');
                    return { blocked: true, renamed: true, muted: true, errors: [] };
                  },
                },
              );
              assert.equal(savedResult.archived, false);
              assert.equal(savedResult.deferred, true);
              assert.deepEqual(blocked, ['85290001111@c.us']);
            },
          );
        },
      );
    });
  });
  describe('mid-write and fsync cleanup paths', () => {
    it('writeJsonFileAtomic closes its fd and unlinks the temp file after a partial writeSync failure', (t) => {
      const dir = makeTempDir(t, 'inv-partial-write-');
      const filePath = path.join(dir, 'state.json');
      const tmp = `${filePath}.${process.pid}.tmp`;
      fs.writeFileSync(filePath, '{"seed":true}\n');
      let activeFd;
      let closedFd;
      let writeCalls = 0;
      const open = fs.openSync;
      const close = fs.closeSync;
      const write = fs.writeSync;
      t.mock.method(fs, 'openSync', (target, ...args) => {
        const fd = open(target, ...args);
        if (targetMatches(target, tmp)) activeFd = fd;
        return fd;
      });
      t.mock.method(fs, 'closeSync', (fd) => {
        if (fd === activeFd) {
          closedFd = fd;
          activeFd = undefined;
        }
        return close(fd);
      });
      t.mock.method(fs, 'writeSync', (fd, buffer, offset, length, ...args) => {
        if (fd !== activeFd) return write(fd, buffer, offset, length, ...args);
        writeCalls += 1;
        if (writeCalls === 1) {
          return write(fd, buffer, offset, Math.max(1, Math.floor(length / 2)), ...args);
        }
        throw makeIoError('ENOSPC');
      });

      assert.throws(() => writeJsonFileAtomic(filePath, { next: true }), /ENOSPC/);
      assert.ok(closedFd !== undefined, 'fd must be closed on write failure');
      assert.equal(writeCalls, 2);
      assert.equal(fs.existsSync(tmp), false, 'temp file must be unlinked on write failure');
      assert.equal(fs.readFileSync(filePath, 'utf8'), '{"seed":true}\n');
    });

    it('writeJsonFileAtomic closes its fd and unlinks the temp file after a durable fsyncSync failure', (t) => {
      const dir = makeTempDir(t, 'inv-fsync-write-');
      const filePath = path.join(dir, 'state.json');
      const tmp = `${filePath}.${process.pid}.tmp`;
      fs.writeFileSync(filePath, '{"seed":true}\n');
      let activeFd;
      let closedFd;
      const open = fs.openSync;
      const close = fs.closeSync;
      const sync = fs.fsyncSync;
      t.mock.method(fs, 'openSync', (target, ...args) => {
        const fd = open(target, ...args);
        if (targetMatches(target, tmp)) activeFd = fd;
        return fd;
      });
      t.mock.method(fs, 'closeSync', (fd) => {
        if (fd === activeFd) {
          closedFd = fd;
          activeFd = undefined;
        }
        return close(fd);
      });
      t.mock.method(fs, 'fsyncSync', (fd) => {
        if (fd === activeFd) throw makeIoError('EIO');
        return sync(fd);
      });

      assert.throws(() => writeJsonFileAtomic(filePath, { next: true }, { durable: true }), /EIO/);
      assert.ok(closedFd !== undefined, 'fd must be closed on fsync failure');
      assert.equal(fs.existsSync(tmp), false, 'temp file must be unlinked on fsync failure');
      assert.equal(fs.readFileSync(filePath, 'utf8'), '{"seed":true}\n');
    });

    it('appendBlockRecord closes its fd and keeps prior history readable when writeSync fails mid-append', (t) => {
      const dir = makeTempDir(t, 'inv-block-write-');
      const filePath = path.join(dir, 'blocks.jsonl');
      fs.writeFileSync(
        filePath,
        `${JSON.stringify({ chatId: '85290001111@c.us', digits: '85290001111', blocked: true })}\n`,
      );
      let activeFd;
      let closedFd;
      let writeCalls = 0;
      const open = fs.openSync;
      const close = fs.closeSync;
      const write = fs.writeSync;
      t.mock.method(fs, 'openSync', (target, flags, ...args) => {
        const fd = open(target, flags, ...args);
        if (targetMatches(target, filePath) && typeof flags === 'string' && flags.includes('a')) activeFd = fd;
        return fd;
      });
      t.mock.method(fs, 'closeSync', (fd) => {
        if (fd === activeFd) {
          closedFd = fd;
          activeFd = undefined;
        }
        return close(fd);
      });
      t.mock.method(fs, 'writeSync', (fd, buffer, offset, length, ...args) => {
        if (fd !== activeFd) return write(fd, buffer, offset, length, ...args);
        writeCalls += 1;
        if (writeCalls === 1) {
          return write(fd, buffer, offset, Math.max(1, Math.floor(length / 2)), ...args);
        }
        throw makeIoError('ENOSPC');
      });

      assert.throws(
        () => appendBlockRecord({ chatId: '85290004444@c.us', digits: '85290004444', blocked: true }, filePath),
        /ENOSPC/,
      );
      assert.ok(closedFd !== undefined, 'fd must be closed on write failure');
      assert.equal(writeCalls, 2);
      const rows = readRecentBlockRecords(20, filePath);
      assert.deepEqual(rows.map((r) => r.chatId), ['85290001111@c.us']);
    });

    it('appendBlockRecord closes its fd on fsyncSync failure and allows later appends', (t) => {
      const dir = makeTempDir(t, 'inv-block-fsync-');
      const filePath = path.join(dir, 'blocks.jsonl');
      fs.writeFileSync(
        filePath,
        `${JSON.stringify({ chatId: '85290001111@c.us', digits: '85290001111', blocked: true })}\n`,
      );
      let activeFd;
      let closedFd;
      let failNextSync = true;
      const open = fs.openSync;
      const close = fs.closeSync;
      const sync = fs.fsyncSync;
      t.mock.method(fs, 'openSync', (target, flags, ...args) => {
        const fd = open(target, flags, ...args);
        if (targetMatches(target, filePath) && typeof flags === 'string' && flags.includes('a')) activeFd = fd;
        return fd;
      });
      t.mock.method(fs, 'closeSync', (fd) => {
        if (fd === activeFd) {
          closedFd = fd;
          activeFd = undefined;
        }
        return close(fd);
      });
      t.mock.method(fs, 'fsyncSync', (fd) => {
        if (failNextSync && fd === activeFd) {
          failNextSync = false;
          throw makeIoError('EIO');
        }
        return sync(fd);
      });

      assert.throws(
        () => appendBlockRecord({ chatId: '85290004444@c.us', digits: '85290004444', blocked: true }, filePath),
        /EIO/,
      );
      assert.ok(closedFd !== undefined, 'fd must be closed on fsync failure');
      appendBlockRecord({ chatId: '85290005555@c.us', digits: '85290005555', blocked: true }, filePath);
      const rows = readRecentBlockRecords(20, filePath);
      assert.deepEqual(
        rows.map((r) => r.chatId),
        ['85290001111@c.us', '85290004444@c.us', '85290005555@c.us'],
      );
    });
  });
});

describe('review queue write recovery', () => {
  it('merges rows recovered inside store.write before persisting a degraded add()', (t) => {
    const dir = makeTempDir(t, 'inv-rq-write-recover-');
    const filePath = path.join(dir, 'review-queue.json');
    writeJsonFileAtomic(filePath, {
      items: {
        'poll-seed': {
          pollId: 'poll-seed',
          messageId: 'msg-seed',
          chatId: '85290001111@c.us',
          resolved: false,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      },
    });

    const originalReadFileSync = fs.readFileSync;
    let failedReads = 0;
    fs.readFileSync = function patchedReadFileSync(target, ...rest) {
      if (targetMatches(target, filePath) && failedReads < 2) {
        failedReads += 1;
        throw makeIoError('EBUSY');
      }
      return originalReadFileSync.call(this, target, ...rest);
    };
    let queue;
    try {
      queue = createReviewQueue({ filePath });
      assert.equal(failedReads, 1, 'startup load failed once');
      queue.add({
        pollId: 'poll-new',
        messageId: 'msg-new',
        chatId: '85290002222@c.us',
        resolved: false,
        createdAt: '2026-01-02T00:00:00.000Z',
      });
    } finally {
      fs.readFileSync = originalReadFileSync;
    }

    assert.equal(failedReads, 2, 'add() recovery retry was still degraded when store.write recovered');
    assert.equal(queue.get('poll-seed')?.messageId, 'msg-seed');
    assert.equal(queue.get('poll-new')?.messageId, 'msg-new');
    const disk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    assert.equal(disk.items['poll-seed']?.messageId, 'msg-seed');
    assert.equal(disk.items['poll-new']?.messageId, 'msg-new');
    const reloaded = createReviewQueue({ filePath });
    assert.equal(reloaded.get('poll-seed')?.messageId, 'msg-seed');
    assert.equal(reloaded.get('poll-new')?.messageId, 'msg-new');
  });
});

/**
 * Every disk store read that gates a WhatsApp write, and the answer it must give while
 * the store cannot be read. A store with no such read says why instead.
 */
const SAFETY_READS = {
  'review-queue (lib/review-queue.js)'(filePath) {
    assert.equal(createReviewQueue({ filePath }).consume('poll-seed'), null, 'no vote claims a card that cannot be read');
  },
  'malicious-hosts (lib/malicious-hosts.js loadMaliciousHosts)'(filePath) {
    resetMaliciousHostsCache();
    let hosts = [];
    try {
      hosts = loadMaliciousHosts(filePath);
    } catch {
      // An unreadable list may throw; either way no host is curated, so nothing auto-blocks.
    }
    assert.equal(hosts.includes('curated-seed.example'), false);
  },
  'bot-contact-names (lib/bot-contact-names.js)'(filePath) {
    const names = createBotContactNames({ filePath });
    assert.equal(
      names.wrote({ id: { _serialized: '85290001111@c.us' }, name: '（可疑推銷）' }),
      false,
      'an unreadable label record makes the name count as user-saved',
    );
  },
  'user-restored-chats (lib/user-restored-chats.js)'(filePath) {
    assert.equal(createUserRestoredChats({ filePath }).isProtected('85290009999@c.us'), true);
  },
  'block-log (lib/block-log.js)'(filePath) {
    let rows = [];
    try {
      rows = readRecentBlockRecords(20, filePath);
    } catch {
      // An unreadable log offers nothing to unblock.
    }
    assert.deepEqual(rows, []);
  },
  'operator-mode (lib/operator-mode.js)'(filePath) {
    assert.equal(createOperatorState({ env: {}, filePath }).mode(), 'guided');
  },
  'recent-context (lib/context-llm.js)'(filePath) {
    const context = createRecentContext({ filePath });
    context.push('85290001111@c.us', 'hello again', { messageId: 'm-new' });
    assert.equal(context.firstContact('85290001111@c.us'), true, 'unknown history holds a weak first verdict');
  },
};

const NO_SAFETY_READ = {
  'threat-feed-hosts (lib/malicious-hosts.js loadFeedHosts)': 'adds a prompt note only and never archives or blocks',
  'llm-review-cooldown (lib/llm-review-cooldown.js)': 'only decides whether a review runs; every write still needs a verdict and the action policy',
};

describe('safety-critical store reads fail closed while the store is unreadable', () => {
  it('lists every disk store as either gating a write or not', () => {
    for (const spec of DISK_STORES) {
      assert.ok(
        Object.hasOwn(SAFETY_READS, spec.name) !== Object.hasOwn(NO_SAFETY_READ, spec.name),
        `${spec.name} must be in exactly one of SAFETY_READS and NO_SAFETY_READ`,
      );
    }
  });

  for (const spec of DISK_STORES.filter((entry) => Object.hasOwn(SAFETY_READS, entry.name))) {
    for (const code of TRANSIENT_READ_CODES) {
      it(`${spec.name} fails closed on ${code}`, (t) => {
        const dir = makeTempDir(t, 'inv-safety-');
        const filePath = path.join(dir, spec.fileName);
        if (spec.cleanup) t.after(spec.cleanup);
        spec.seedValid(filePath);
        withPatchedFs(spec.readFn, (target) => targetMatches(target, filePath), code, () => {
          SAFETY_READS[spec.name](filePath);
        });
      });
    }
  }
});
