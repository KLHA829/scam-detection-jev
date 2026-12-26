'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
require('../../scripts/block-log-test-setup');

const transportLog = require('../log');
const { createWhatsAppTransport, isWaTransport } = require('./whatsmeow');
const {
  createWhatsmeowTransport,
  createBridgeCrashBackoff,
  DEFAULT_BRIDGE_CRASH_BACKOFF_MAX_MS,
  DEFAULT_BRIDGE_HEALTHY_UPTIME_MS,
  isLoopbackHostname,
  validateBridgeBaseUrl,
  parseSseBlock,
  bridgeChildEnv,
} = require('./whatsmeow');
const { attachHandlers } = require('../../whatsapp-bot');
const { createOperatorState } = require('../operator-mode');
const { createReviewQueue } = require('../review-queue');
const { createActionPacer } = require('../action-pacer');
const { createRecentContext } = require('../context-llm');
const { createBotContactNames } = require('../bot-contact-names');
const { createUserRestoredChats } = require('../user-restored-chats');
const { createStubJevlikeClient } = require('../../stub-jevlike');
const { llmChatResponse } = require('../../test/support/test-llm');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wa-whatsmeow-'));
}

function listedScamLlm() {
  return {
    enabled: true,
    apiUrl: 'http://llm.test/v1',
    fetchImpl: async (_url, opts) => {
      const sys = JSON.parse(opts.body).messages.find((m) => m.role === 'system').content;
      const listed = /confirmed malicious-host list/i.test(sys);
      return llmChatResponse(
        listed
          ? { action: 'block', strong: true, confidence: 0.95, reason: 'listed_host' }
          : { action: 'no_action', strong: false, confidence: 0.9, reason: 'benign' },
      )();
    },
  };
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`condition not met within ${timeoutMs}ms`);
}

async function startMockBridge({
  token = 'test-bridge-token',
  selfWid = '85299990000@c.us',
  selfLid = '99990000@lid',
  contacts = new Map(),
  lidMap = new Map(),
  storeId = 'mock-store',
  sessionId,
} = {}) {
  const calls = [];
  const sseClients = new Set();
  const receivedLastEventIds = [];
  let seq = 0;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');

    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          state: 'ready',
          connected: true,
          loggedIn: true,
          contactsSynced: true,
          selfWid,
          selfLid,
          storeId,
          sessionId,
        }),
      );
      return;
    }

    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/events') {
      receivedLastEventIds.push(req.headers['last-event-id'] || '');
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

    if (req.method === 'GET' && url.pathname === '/v1/contact') {
      const id = url.searchParams.get('id') || '';
      const entry = contacts.get(id);
      if (entry === 'ERROR_503') {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not ready' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify(
          entry || {
            id,
            number: id.endsWith('@c.us') ? id.split('@')[0] : '',
            name: '',
            pushname: '',
            isMyContact: null,
            isMe: false,
            contactsSynced: false,
          },
        ),
      );
      return;
    }

    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};

    if (req.method === 'POST' && url.pathname === '/v1/lid/resolve') {
      const ids = Array.isArray(body.ids) ? body.ids : [];
      const mappings = [];
      for (const id of ids) {
        if (lidMap.has(id)) mappings.push({ lid: id, pn: lidMap.get(id) });
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ mappings }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/send/text') {
      seq += 1;
      const id = `wm-text-${seq}`;
      calls.push({ op: 'sendText', ...body, id });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/send/poll') {
      seq += 1;
      const id = `wm-poll-${seq}`;
      calls.push({ op: 'sendPoll', ...body, id });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/media/hash') {
      calls.push({ op: 'hashImage', ...body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        version: 'sha256+pdq256-v1/canonical-v1', sha256: 'ab'.repeat(32), pdq: 'c0'.repeat(32),
        quality: 86, width: 500, height: 400,
      }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/message/forward') {
      seq += 1;
      const id = `wm-fwd-${seq}`;
      calls.push({ op: 'forward', ...body, id });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/chat/archive') {
      calls.push({ op: body.archived ? 'archiveChat' : 'unarchiveChat', ...body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/chat/mute') {
      calls.push({ op: body.muted ? 'muteChat' : 'unmuteChat', ...body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/contact/block') {
      calls.push({ op: body.blocked ? 'blockContact' : 'unblockContact', ...body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if ((req.method === 'POST' || req.method === 'DELETE') && url.pathname === '/v1/contact/label') {
      calls.push({ op: body.name ? 'saveContactName' : 'deleteContactName', method: req.method, ...body });
      const jid = `${body.phone}@c.us`;
      const prev = contacts.get(jid) || { id: jid, number: body.phone, isMe: false };
      contacts.set(jid, {
        ...prev,
        name: body.name || '',
        isMyContact: Boolean(body.name),
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    token,
    calls,
    contacts,
    lidMap,
    sseClients,
    receivedLastEventIds,
    pushEvent(id, type, data, superseded = false) {
      const payload = JSON.stringify({ id, type, data, superseded });
      const frame = (id ? `id: ${id}\n` : '') + `event: ${type}\ndata: ${payload}\n\n`;
      for (const client of sseClients) {
        client.write(frame);
      }
    },
    dropAllSse() {
      for (const client of [...sseClients]) {
        client.end();
        sseClients.delete(client);
      }
    },
    async close() {
      for (const client of [...sseClients]) {
        client.destroy();
      }
      sseClients.clear();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

describe('whatsmeow WaTransport config and security checks', () => {
  it('enforces loopback URLs and required WA_BRIDGE_TOKEN', () => {
    assert.equal(isLoopbackHostname('127.0.0.1'), true);
    assert.equal(isLoopbackHostname('localhost'), true);
    assert.equal(isLoopbackHostname('[::1]'), true);
    assert.equal(isLoopbackHostname('0.0.0.0'), false);
    assert.equal(isLoopbackHostname('127.999.0.1'), false);
    assert.equal(isLoopbackHostname('example.com'), false);

    assert.equal(validateBridgeBaseUrl('http://127.0.0.1:8767/extra'), 'http://127.0.0.1:8767');
    assert.throws(() => validateBridgeBaseUrl('http://192.168.1.10:8767'), /loopback/);
    assert.throws(() => validateBridgeBaseUrl('ftp://127.0.0.1:8767'), /http or https/);
    assert.throws(
      () => createWhatsmeowTransport({ autoStart: true, baseUrl: 'https://127.0.0.1:8767' }),
      /only supports http:\/\//,
    );

    const defaultAuto = createWhatsAppTransport({ env: {} });
    assert.equal(isWaTransport(defaultAuto), true);
    assert.equal(defaultAuto.name, 'whatsmeow');

    const explicitWhatsmeowAuto = createWhatsAppTransport({ env: { WA_TRANSPORT: 'whatsmeow' } });
    assert.equal(isWaTransport(explicitWhatsmeowAuto), true);
    assert.equal(explicitWhatsmeowAuto.name, 'whatsmeow');

    assert.throws(
      () => createWhatsAppTransport({ env: { WA_TRANSPORT: 'whatsmeow', WA_BRIDGE_AUTO_START: '0' } }),
      /WA_BRIDGE_TOKEN is required/,
    );
    assert.throws(
      () => createWhatsAppTransport({ env: { WA_TRANSPORT: 'whatsmeow', WA_BRIDGE_URL: 'http://127.0.0.1:8767' } }),
      /WA_BRIDGE_TOKEN is required/,
    );
    const transport = createWhatsAppTransport({
      env: { WA_TRANSPORT: 'whatsmeow', WA_BRIDGE_TOKEN: 'tok-1' },
    });
    assert.equal(isWaTransport(transport), true);
    assert.equal(transport.name, 'whatsmeow');

    const whitespaceUrlAuto = createWhatsAppTransport({
      env: { WA_TRANSPORT: 'whatsmeow', WA_BRIDGE_URL: '   ' },
    });
    assert.equal(isWaTransport(whitespaceUrlAuto), true);
    assert.equal(whitespaceUrlAuto.name, 'whatsmeow');
  });

  it('parses multi-line SSE blocks and ignores keepalive comments', () => {
    assert.equal(parseSseBlock(': ping'), null);
    const parsed = parseSseBlock('id: ep1:7\nevent: qr\ndata: {"type":"qr","data":{"qr":"abc"}}');
    assert.deepEqual(parsed, {
      id: 'ep1:7',
      event: 'qr',
      payload: { type: 'qr', data: { qr: 'abc' } },
    });
  });

  it('builds a minimal bridge child environment without provider or mask secrets', () => {
    const child = bridgeChildEnv(
      {
        PATH: '/usr/bin',
        HOME: '/home/owner',
        LANG: 'C.UTF-8',
        TZ: 'Asia/Hong_Kong',
        GOMEMLIMIT: '64MiB',
        WA_BRIDGE_MEM_LIMIT: '64MiB',
        WA_BRIDGE_DB_PATH: '/tmp/wa-bridge.db',
        IMAGE_HASH_MODE: 'shadow',
        IMAGE_HASH_BIN: '/opt/hashdb/hashdb-cli',
        OPENAI_API_KEY: 'sk-openai-secret',
        LLM_REVIEW_API_KEY: 'llm-review-secret',
        JEVLIKE_API_KEY: 'jevlike-secret',
        LLM_REVIEW_API_URL: 'https://api.example.invalid/v1',
        JEVLIKE_BASE_URL: 'http://127.0.0.1:8766',
        UNRELATED_SECRET: 'must-not-leak',
        WA_BRIDGE_UNSET: undefined,
      },
      {
        WA_BRIDGE_HOST: '127.0.0.1',
        WA_BRIDGE_PORT: '12345',
        WA_BRIDGE_TOKEN: 'bridge-token',
        WA_BRIDGE_DB_PATH: '/tmp/override.db',
        WA_BRIDGE_IGNORED: undefined,
      },
    );
    assert.equal(child.PATH, '/usr/bin');
    assert.equal(child.HOME, '/home/owner');
    assert.equal(child.LANG, 'C.UTF-8');
    assert.equal(child.TZ, 'Asia/Hong_Kong');
    assert.equal(child.GOMEMLIMIT, '64MiB');
    assert.equal(child.WA_BRIDGE_MEM_LIMIT, '64MiB');
    assert.equal(child.IMAGE_HASH_MODE, 'shadow');
    assert.equal(child.IMAGE_HASH_BIN, '/opt/hashdb/hashdb-cli');
    assert.equal(child.WA_BRIDGE_HOST, '127.0.0.1');
    assert.equal(child.WA_BRIDGE_PORT, '12345');
    assert.equal(child.WA_BRIDGE_TOKEN, 'bridge-token');
    assert.equal(child.WA_BRIDGE_DB_PATH, '/tmp/override.db');
    for (const excluded of [
      'OPENAI_API_KEY',
      'LLM_REVIEW_API_KEY',
      'JEVLIKE_API_KEY',
      'LLM_REVIEW_API_URL',
      'JEVLIKE_BASE_URL',
      'UNRELATED_SECRET',
      'WA_BRIDGE_UNSET',
      'WA_BRIDGE_IGNORED',
    ]) {
      assert.equal(Object.hasOwn(child, excluded), false, `${excluded} must not reach wa-bridge`);
    }
    assert.deepEqual(bridgeChildEnv(null), {});
  });

  it('spawned auto-start bridge child does not inherit LLM or mask secrets', async (t) => {
    const dir = tempDir();
    const envSnapshot = path.join(dir, 'child-env.json');
    const dbPath = path.join(dir, 'wa-bridge.db');
    const mockBin = path.join(dir, 'env-bridge.js');
    fs.writeFileSync(
      mockBin,
      [
        "'use strict';",
        "const fs = require('fs');",
        "const http = require('http');",
        `fs.writeFileSync(${JSON.stringify(envSnapshot)}, JSON.stringify(process.env));`,
        "const host = process.env.WA_BRIDGE_HOST || '127.0.0.1';",
        "const port = Number(process.env.WA_BRIDGE_PORT);",
        "const token = process.env.WA_BRIDGE_TOKEN;",
        "const srv = http.createServer((req, res) => {",
        "  if (req.url === '/health') {",
        "    res.writeHead(200, { 'content-type': 'application/json' });",
        "    res.end(JSON.stringify({ ok: true, state: 'awaiting_qr', connected: true, loggedIn: false }));",
        "    return;",
        "  }",
        "  if (req.headers.authorization !== 'Bearer ' + token) { res.writeHead(401); res.end(); return; }",
        "  if (req.url === '/v1/events') {",
        "    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });",
        "    res.flushHeaders();",
        "    return;",
        "  }",
        "  res.writeHead(404); res.end();",
        "});",
        "srv.listen(port, host);",
      ].join('\n'),
    );
    const transport = createWhatsmeowTransport({
      env: {
        PATH: '/usr/local/bin:/usr/bin',
        HOME: '/tmp/owner-home',
        WA_BRIDGE_DB_PATH: dbPath,
        WA_BRIDGE_MEM_LIMIT: '64MiB',
        IMAGE_HASH_MODE: 'shadow',
        GOMEMLIMIT: '64MiB',
        OPENAI_API_KEY: 'sk-openai-child-secret',
        LLM_REVIEW_API_KEY: 'llm-review-child-secret',
        JEVLIKE_API_KEY: 'jevlike-child-secret',
        LLM_REVIEW_API_URL: 'https://api.example.invalid/v1',
        JEVLIKE_BASE_URL: 'http://127.0.0.1:8766',
        UNRELATED_SECRET: 'unrelated-child-secret',
      },
      cursorPath: null,
      binPath: process.execPath,
      binArgs: [mockBin],
      timeoutMs: 4000,
    });
    t.after(async () => {
      await transport.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    await transport.initialize();
    await waitFor(() => fs.existsSync(envSnapshot));
    const childEnv = JSON.parse(fs.readFileSync(envSnapshot, 'utf8'));
    for (const key of [
      'OPENAI_API_KEY',
      'LLM_REVIEW_API_KEY',
      'JEVLIKE_API_KEY',
      'LLM_REVIEW_API_URL',
      'JEVLIKE_BASE_URL',
      'UNRELATED_SECRET',
    ]) {
      assert.equal(Object.hasOwn(childEnv, key), false, `${key} must not be passed to the child`);
    }
    assert.match(childEnv.WA_BRIDGE_TOKEN, /^[0-9a-f]{64}$/);
    assert.equal(childEnv.WA_BRIDGE_HOST, '127.0.0.1');
    assert.equal(childEnv.WA_BRIDGE_PORT, transport.baseUrl.split(':').pop());
    assert.equal(childEnv.WA_BRIDGE_DB_PATH, dbPath);
    assert.equal(childEnv.WA_BRIDGE_MEM_LIMIT, '64MiB');
    assert.equal(childEnv.IMAGE_HASH_MODE, 'shadow');
    assert.equal(childEnv.GOMEMLIMIT, '64MiB');
    assert.equal(childEnv.PATH, '/usr/local/bin:/usr/bin');
    assert.equal(childEnv.HOME, '/tmp/owner-home');
  });

  it('captures and logs auto-started wa-bridge stdout lines without leaking identifiers', async (t) => {
    const dir = tempDir();
    const mockBin = path.join(dir, 'stdout-bridge.js');
    fs.writeFileSync(
      mockBin,
      [
        "'use strict';",
        "const http = require('http');",
        "process.stdout.write('WARN listener issue for 85261234567@c.us\\n');",
        "process.stdout.write('second stdout line\\n');",
        "const host = process.env.WA_BRIDGE_HOST || '127.0.0.1';",
        "const port = Number(process.env.WA_BRIDGE_PORT);",
        "const token = process.env.WA_BRIDGE_TOKEN;",
        "const srv = http.createServer((req, res) => {",
        "  if (req.url === '/health') {",
        "    res.writeHead(200, { 'content-type': 'application/json' });",
        "    res.end(JSON.stringify({ ok: true, state: 'awaiting_qr', connected: true, loggedIn: false }));",
        "    return;",
        "  }",
        "  if (req.headers.authorization !== 'Bearer ' + token) { res.writeHead(401); res.end(); return; }",
        "  if (req.url === '/v1/events') {",
        "    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });",
        "    res.flushHeaders();",
        "    return;",
        "  }",
        "  res.writeHead(404); res.end();",
        "});",
        "srv.listen(port, host);",
      ].join('\n'),
    );

    const captured = [];
    t.mock.method(console, 'warn', (line) => captured.push(String(line)));
    const transport = createWhatsmeowTransport({
      env: {},
      cursorPath: null,
      binPath: process.execPath,
      binArgs: [mockBin],
      timeoutMs: 4000,
    });
    t.after(async () => {
      await transport.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    await transport.initialize();
    await waitFor(() => captured.some((line) => line.includes('wa-bridge stdout') && line.includes('WARN listener issue')));
    assert.equal(captured.some((line) => line.includes('second stdout line')), true);
    assert.equal(captured.some((line) => line.includes('85261234567@c.us')), false);
    assert.equal(captured.some((line) => line.includes('id#')), true);
  });

  it('auto-started wa-bridge enables stdin watch and pipes stdin closed on destroy', async (t) => {
    const dir = tempDir();
    const envSnapshot = path.join(dir, 'stdin-bridge-env.json');
    const probePath = path.join(dir, 'stdin-bridge-probe.json');
    const eofMarker = path.join(dir, 'stdin-eof.txt');
    const mockBin = path.join(dir, 'stdin-bridge.js');
    fs.writeFileSync(
      mockBin,
      [
        "'use strict';",
        "const fs = require('fs');",
        "const http = require('http');",
        `fs.writeFileSync(${JSON.stringify(envSnapshot)}, JSON.stringify(process.env));`,
        "process.on('SIGTERM', () => {});",
        "let stdinEnded = false;",
        "process.stdin.resume();",
        "process.stdin.on('end', () => {",
        "  stdinEnded = true;",
        "  if (process.platform !== 'win32') {",
        `    fs.writeFileSync(${JSON.stringify(eofMarker)}, 'eof');`,
        "    process.exit(0);",
        "  }",
        "});",
        "setTimeout(() => {",
        `  fs.writeFileSync(${JSON.stringify(probePath)}, JSON.stringify({ stdinEnded }));`,
        "}, 150);",
        "const host = process.env.WA_BRIDGE_HOST || '127.0.0.1';",
        "const port = Number(process.env.WA_BRIDGE_PORT);",
        "const token = process.env.WA_BRIDGE_TOKEN;",
        "const srv = http.createServer((req, res) => {",
        "  if (req.url === '/health') {",
        "    res.writeHead(200, { 'content-type': 'application/json' });",
        "    res.end(JSON.stringify({ ok: true, state: 'awaiting_qr', connected: true, loggedIn: false }));",
        "    return;",
        "  }",
        "  if (req.headers.authorization !== 'Bearer ' + token) { res.writeHead(401); res.end(); return; }",
        "  if (req.url === '/v1/events') {",
        "    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });",
        "    res.flushHeaders();",
        "    return;",
        "  }",
        "  res.writeHead(404); res.end();",
        "});",
        "srv.listen(port, host);",
      ].join('\n'),
    );
    const transport = createWhatsmeowTransport({
      env: {},
      cursorPath: null,
      binPath: process.execPath,
      binArgs: [mockBin],
      timeoutMs: 4000,
    });
    t.after(async () => {
      await transport.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    await transport.initialize();
    await waitFor(() => fs.existsSync(envSnapshot) && fs.existsSync(probePath));
    const childEnv = JSON.parse(fs.readFileSync(envSnapshot, 'utf8'));
    assert.equal(childEnv.WA_BRIDGE_WATCH_STDIN, '1');
    const probe = JSON.parse(fs.readFileSync(probePath, 'utf8'));
    assert.equal(probe.stdinEnded, false, 'stdin must be a live pipe, not ignored');
    await transport.destroy();
    if (process.platform !== 'win32') {
      await waitFor(() => fs.existsSync(eofMarker));
      assert.equal(fs.readFileSync(eofMarker, 'utf8'), 'eof');
    } else {
      assert.equal(fs.existsSync(eofMarker), false);
    }
  });

  it('uses a real contact-removal request when deleting a contact name', async (t) => {
    const bridge = await startMockBridge();
    t.after(() => bridge.close());
    const transport = createWhatsmeowTransport({ baseUrl: bridge.baseUrl, token: bridge.token, cursorPath: null });

    await transport.deleteContactName('85261230001', '（可疑推銷）');

    assert.equal(bridge.calls.length, 1);
    assert.equal(bridge.calls[0].op, 'deleteContactName');
    assert.equal(bridge.calls[0].method, 'DELETE');
    assert.equal(bridge.calls[0].phone, '85261230001');
    assert.equal(bridge.calls[0].expectedName, '（可疑推銷）');
    assert.equal(Object.hasOwn(bridge.calls[0], 'name'), false);
  });

  it('sends the session from health and rotates it on a same-owner relink', async (t) => {
    const bridge = await startMockBridge({ sessionId: 'first-link' });
    const sessions = [];
    const transport = createWhatsmeowTransport({
      baseUrl: bridge.baseUrl, token: bridge.token,
      cursorPath: null,
      fetchImpl: (url, init) => {
        if (init.method !== 'GET') sessions.push(new Headers(init.headers).get('X-WA-Session'));
        return fetch(url, init);
      },
    });
    t.after(async () => {
      await transport.destroy();
      await bridge.close();
    });
    await transport.initialize();
    const selfWid = transport.getSelfWid();
    await transport.sendText(selfWid, 'first');
    bridge.pushEvent('link:2', 'ready', { selfWid, sessionId: 'second-link' });
    await waitFor(() => transport.getSessionId() === 'second-link');
    await transport.deleteContactName('85261230001', '（可疑推銷）');
    await transport.archiveChat('85261230001@c.us');
    assert.deepEqual(sessions, ['first-link', 'second-link', 'second-link']);
  });

  it('binds the ready snapshot before a replayed setup vote when health was still connecting', async (t) => {
    const dir = tempDir();
    const owner = '85299990000@c.us';
    const cursorPath = path.join(dir, 'cursor.json');
    const bridge = await startMockBridge({ selfWid: owner, sessionId: 'current' });
    const transport = createWhatsmeowTransport({
      baseUrl: bridge.baseUrl, token: bridge.token, cursorPath,
      fetchImpl: (url, init) => String(url).endsWith('/health')
        ? Promise.resolve(Response.json({ ok: true, state: 'connecting', storeId: 'mock-store' }))
        : fetch(url, init),
    });
    t.after(async () => {
      await transport.destroy();
      await bridge.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const operator = createOperatorState({ env: {}, filePath: path.join(dir, 'mode.json') });
    operator.setAccount(owner);
    operator.rememberSetupPoll('question');
    attachHandlers(transport, {
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      operator,
      reviewQueue: createReviewQueue({ filePath: path.join(dir, 'queue.json') }),
    });
    await transport.initialize();
    assert.equal(transport.getSelfWid(), null);
    const ready = { selfWid: owner, sessionId: 'current' };
    bridge.pushEvent('history:1', 'ready', { selfWid: owner, sessionId: 'older' }, true);
    bridge.pushEvent('', 'ready', ready);
    bridge.pushEvent('history:2', 'vote_update', { parentMessageId: 'question', selectedOptions: ['每次問我先'] });
    bridge.pushEvent('history:3', 'disconnected', { reason: 'net' }, true);
    bridge.pushEvent('history:4', 'ready', ready);
    await waitFor(() => fs.existsSync(cursorPath) && fs.readFileSync(cursorPath, 'utf8').includes('history:4'));
    assert.equal(operator.awaitingChoice(), false);
    assert.equal(operator.mode(), 'guided');
  });

  it('forwards vote origin metadata on SSE vote_update events', async (t) => {
    const bridge = await startMockBridge();
    const transport = createWhatsmeowTransport({
      baseUrl: bridge.baseUrl,
      token: bridge.token,
      cursorPath: null,
    });
    t.after(async () => {
      await transport.destroy();
      await bridge.close();
    });
    const votes = [];
    transport.on('vote_update', (vote) => votes.push(vote));
    await transport.initialize();
    await waitFor(() => bridge.sseClients.size === 1);
    bridge.pushEvent('origin:1', 'vote_update', {
      parentMessageId: 'poll-1',
      selectedOptions: ['A', '', 7],
      chatId: '85299990000@c.us',
      voter: '85299990000@c.us',
      isForwarded: true,
    });
    bridge.pushEvent('origin:2', 'vote_update', { parentMessageId: 'poll-2', selectedOptions: ['B'] });
    await waitFor(() => votes.length === 2);
    assert.deepEqual(votes[0], {
      parentMessageId: 'poll-1',
      selectedOptions: ['A', '7'],
      chatId: '85299990000@c.us',
      voter: '85299990000@c.us',
      isForwarded: true,
    });
    assert.deepEqual(votes[1], { parentMessageId: 'poll-2', selectedOptions: ['B'] });
    assert.equal(Object.hasOwn(votes[1], 'chatId'), false);
    assert.equal(Object.hasOwn(votes[1], 'voter'), false);
    assert.equal(Object.hasOwn(votes[1], 'isForwarded'), false);
  });

  it('applies only self-chat non-forwarded vote_update events to operator polls', async (t) => {
    const dir = tempDir();
    const owner = '85299990000@c.us';
    const other = '85261230001@c.us';
    const bridge = await startMockBridge({ selfWid: owner, sessionId: 'current' });
    const transport = createWhatsmeowTransport({
      baseUrl: bridge.baseUrl,
      token: bridge.token,
      cursorPath: null,
      fetchImpl: (url, init) => String(url).endsWith('/health')
        ? Promise.resolve(Response.json({ ok: true, state: 'connecting', storeId: 'mock-store' }))
        : fetch(url, init),
    });
    t.after(async () => {
      await transport.destroy();
      await bridge.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const operator = createOperatorState({ env: {}, filePath: path.join(dir, 'mode.json') });
    operator.setAccount(owner);
    operator.rememberSetupPoll('question');
    attachHandlers(transport, {
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      operator,
      reviewQueue: createReviewQueue({ filePath: path.join(dir, 'queue.json') }),
    });
    const votes = [];
    transport.on('vote_update', (vote) => votes.push(vote));
    await transport.initialize();
    await waitFor(() => bridge.sseClients.size === 1);
    bridge.pushEvent('origin:1', 'ready', { selfWid: owner, sessionId: 'current' });
    await waitFor(() => transport.getSelfWid() === owner);
    const badVotes = [
      { parentMessageId: 'question', selectedOptions: ['幫我自動處理'], chatId: other, voter: owner, isForwarded: false },
      { parentMessageId: 'question', selectedOptions: ['幫我自動處理'], chatId: owner, voter: other, isForwarded: false },
      { parentMessageId: 'question', selectedOptions: ['幫我自動處理'], chatId: owner, voter: owner, isForwarded: true },
    ];
    badVotes.forEach((vote, i) => bridge.pushEvent(`origin:${i + 2}`, 'vote_update', vote));
    await waitFor(() => votes.length === 3);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(operator.awaitingChoice(), true);
    assert.notEqual(operator.mode(), 'auto');

    bridge.pushEvent('origin:5', 'vote_update', {
      parentMessageId: 'question',
      selectedOptions: ['幫我自動處理'],
      chatId: owner,
      voter: owner,
      isForwarded: false,
    });
    await waitFor(() => operator.awaitingChoice() === false);
    assert.equal(operator.mode(), 'auto');
  });

  it('finishes screening before committing a replay that spans a historical disconnect', async (t) => {
    const dir = tempDir();
    const cursorPath = path.join(dir, 'cursor.json');
    const bridge = await startMockBridge({ sessionId: 'current' });
    const transport = createWhatsmeowTransport({ baseUrl: bridge.baseUrl, token: bridge.token, cursorPath });
    t.after(async () => {
      await transport.destroy();
      await bridge.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    let reviews = 0;
    const llmReview = listedScamLlm();
    const fetchReview = llmReview.fetchImpl;
    llmReview.fetchImpl = (...args) => {
      reviews++;
      return fetchReview(...args);
    };
    const disconnects = [];
    transport.on('disconnected', (reason) => disconnects.push(reason));
    attachHandlers(transport, {
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      maskClient: createStubJevlikeClient('benign'),
      llmReview,
      env: { LLM_REVIEW_ENABLED: 'true', BLOCK_LOG_PATH: process.env.BLOCK_LOG_PATH },
    });
    await transport.initialize();
    const from = '85261230001@c.us';
    bridge.pushEvent('history:1', 'message', { id: 'missed', from, chatId: from, body: '請幫我過數' });
    bridge.pushEvent('history:2', 'disconnected', { reason: 'net' }, true);
    bridge.pushEvent('history:3', 'ready', { selfWid: transport.getSelfWid(), sessionId: 'current' });
    await waitFor(() => fs.existsSync(cursorPath) && fs.readFileSync(cursorPath, 'utf8').includes('history:3'));
    assert.equal(reviews, 1);
    assert.deepEqual(disconnects, []);
    bridge.pushEvent('history:4', 'disconnected', { reason: 'net' });
    await waitFor(() => disconnects.length === 1);
    assert.equal(transport.getSessionId(), '');
  });

  it('surfaces bridge replay gaps instead of resuming silently', async (t) => {
    const log = require('../log');
    const warns = t.mock.method(log, 'warn', () => {});
    const errors = t.mock.method(log, 'error', () => {});
    const bridge = await startMockBridge();
    const transport = createWhatsmeowTransport({ baseUrl: bridge.baseUrl, token: bridge.token, cursorPath: null });
    t.after(async () => {
      await transport.destroy();
      await bridge.close();
    });
    const seen = [];
    transport.on('message', (msg) => seen.push(msg.id));
    await transport.initialize();
    await waitFor(() => bridge.sseClients.size === 1);

    bridge.pushEvent('', 'replay_gap', { reason: 'evicted', recovered: 1, complete: true });
    bridge.pushEvent('ep1:7', 'message', { id: 'recovered-scam-dm', chatId: '85261230001@c.us', from: '85261230001@c.us', body: 'hi' });
    await waitFor(() => seen.includes('recovered-scam-dm'));
    const gapWarn = warns.mock.calls.find((c) => c.arguments[0] === 'wa-bridge SSE replay gap recovered from journal');
    assert.deepEqual(gapWarn && gapWarn.arguments[1], { reason: 'evicted', recovered: 1 });

    bridge.pushEvent('', 'replay_gap', { reason: 'restarted', recovered: 0, complete: false });
    await waitFor(() =>
      errors.mock.calls.some((c) => c.arguments[0] === 'wa-bridge SSE replay gap: events may be lost'),
    );
  });
});

describe('whatsmeow WaTransport HTTP + SSE integration with bot handlers', () => {
  it('collects the owner-selected self copy once over authenticated loopback, including on SSE replay', async (t) => {
    const dir = tempDir();
    const owner = '85299990000@c.us';
    const bridge = await startMockBridge({ selfWid: owner });
    const transport = createWhatsmeowTransport({
      baseUrl: bridge.baseUrl, token: bridge.token, cursorPath: path.join(dir, 'cursor.json'),
    });
    t.after(async () => {
      await transport.destroy();
      await bridge.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const inbox = path.join(dir, 'inbox');
    attachHandlers(transport, {
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      env: { IMAGE_HASH_COLLECT: '1', IMAGE_HASH_INBOX: inbox, BLOCK_LOG_PATH: process.env.BLOCK_LOG_PATH },
      maskClient: createStubJevlikeClient(),
      llmReview: listedScamLlm(),
      operator: createOperatorState({ env: { OPERATOR_MODE: 'auto' }, filePath: path.join(dir, 'mode.json') }),
      reviewQueue: createReviewQueue({ filePath: path.join(dir, 'queue.json') }),
    });
    await transport.initialize();
    await waitFor(() => bridge.sseClients.size === 1);
    const command = {
      id: 'owner-command', chatId: owner, fromMe: true, body: '收錄詐騙圖', type: 'chat', quotedId: 'target', canCollectImage: true,
    };
    bridge.pushEvent('images:1', 'message_create', { ...command, id: 'forwarded', isForwarded: true });
    bridge.pushEvent('images:2', 'message_create', { ...command, id: 'wrapped', canCollectImage: false });
    bridge.pushEvent('images:3', 'message_create', command);
    bridge.pushEvent('images:4', 'message_create', command);
    await waitFor(() => bridge.calls.some(call => call.op === 'sendText'));
    assert.deepEqual(bridge.calls.map(c => c.op), ['hashImage', 'sendText']);
    assert.deepEqual(bridge.calls[0], { op: 'hashImage', messageId: 'target', chatId: owner, purpose: 'collect' });
    const [bucket] = fs.readdirSync(inbox);
    const files = fs.readdirSync(path.join(inbox, bucket));
    assert.equal(files.length, 1);
    const data = fs.readFileSync(path.join(inbox, bucket, files[0]), 'utf8');
    assert.equal(JSON.parse(data).label, 'reported_scam');
    assert.doesNotMatch(data, /85299990000|target|owner-command/);
    assert.doesNotMatch(JSON.stringify(bridge.calls[1]), /abababab/);
  });

  it('protects cached pitch names until the bridge verifies contact sync', async (t) => {
    const dir = tempDir();
    const bridge = await startMockBridge();
    const transport = createWhatsmeowTransport({
      baseUrl: bridge.baseUrl, token: bridge.token, cursorPath: path.join(dir, 'cursor.json'),
    });
    t.after(async () => {
      await transport.destroy();
      await bridge.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const names = createBotContactNames({ filePath: path.join(dir, 'names.json') });
    const queue = createReviewQueue({ filePath: path.join(dir, 'queue.json') });
    attachHandlers(transport, {
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      env: { LLM_REVIEW_ENABLED: 'true', LLM_REVIEW_COOLDOWN_MS: '0', BLOCK_LOG_PATH: path.join(dir, 'blocks.jsonl') },
      maskClient: createStubJevlikeClient('benign'),
      llmReview: listedScamLlm(),
      operator: createOperatorState({ env: { OPERATOR_MODE: 'auto' }, filePath: path.join(dir, 'mode.json') }),
      reviewQueue: queue,
      botContactNames: names,
    });
    await transport.initialize();
    await waitFor(() => bridge.sseClients.size === 1);
    const number = '85261239990';
    const id = number + '@c.us';
    const name = '（可疑推銷）';
    names.record({ id }, number, name);
    const writes = () => bridge.calls.filter(c =>
      ['blockContact', 'saveContactName', 'muteChat', 'archiveChat', 'deleteContactName'].includes(c.op));
    for (const [index, contactsSynced] of [false, undefined, true].entries()) {
      bridge.contacts.set(id, { id, name, number, isMyContact: true, contactsSynced });
      const messageId = 'sync-' + index;
      bridge.pushEvent('sync:' + (index + 1), 'message', {
        id: messageId, chatId: id, from: id, author: id, type: 'chat', body: 'https://hutong.biz/login',
      });
      if (contactsSynced) {
        await waitFor(() => writes().some(c => c.op === 'archiveChat'));
        assert.equal(writes().filter(c => c.op === 'blockContact').length, 1);
      } else {
        await waitFor(() => queue.findOpenByMessageId(messageId) || writes().length);
        assert.deepEqual(writes(), []);
        assert.ok(queue.findOpenByMessageId(messageId));
      }
    }
  });

  it('reconnects SSE with Last-Event-ID and streams qr, ready, block, and unblock flows', async (t) => {
    const dir = tempDir();
    const prevBlockLog = process.env.BLOCK_LOG_PATH;
    process.env.BLOCK_LOG_PATH = path.join(dir, 'blocks.jsonl');
    const senderJid = '85261230001@c.us';
    const bridge = await startMockBridge({
      contacts: new Map([
        [
          senderJid,
          {
            id: senderJid,
            number: '85261230001',
            name: '',
            pushname: 'Scammer',
            isMyContact: false,
            isMe: false,
            contactsSynced: true,
          },
        ],
      ]),
    });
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
      if (prevBlockLog === undefined) delete process.env.BLOCK_LOG_PATH;
      else process.env.BLOCK_LOG_PATH = prevBlockLog;
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const seenQr = [];
    transport.on('qr', (code) => seenQr.push(code));
    const queue = createReviewQueue({ filePath: path.join(dir, 'queue.json') });
    const botContactNames = createBotContactNames({ filePath: path.join(dir, 'bot-names.json') });
    attachHandlers(transport, {
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      recentContext: null,
      maskClient: createStubJevlikeClient('benign'),
      env: { LLM_REVIEW_ENABLED: 'true', LLM_REVIEW_COOLDOWN_MS: '0', BLOCK_LOG_PATH: process.env.BLOCK_LOG_PATH },
      llmReview: listedScamLlm(),
      operator: createOperatorState({ env: { OPERATOR_MODE: 'auto' }, filePath: path.join(dir, 'mode.json') }),
      reviewQueue: queue,
      botContactNames,
    });

    await transport.initialize();
    await waitFor(() => bridge.sseClients.size === 1);
    assert.equal(transport.getSelfWid(), '85299990000@c.us');
    assert.equal(transport.getSelfLid(), '99990000@lid');

    bridge.pushEvent('ep1:1', 'qr', { qr: 'live-qr-payload' });
    await waitFor(() => seenQr.length === 1);
    assert.equal(seenQr[0], 'live-qr-payload');

    bridge.dropAllSse();
    await waitFor(() => bridge.receivedLastEventIds.length >= 2);
    assert.equal(bridge.receivedLastEventIds[1], 'ep1:1');
    // A QR ends the linked session; messages are acted on only after the next ready.
    bridge.pushEvent('ep1:1r', 'ready', { selfWid: '85299990000@c.us', selfLid: '99990000@lid' });

    bridge.pushEvent('ep1:2', 'message', {
      id: 'wm-mal-1',
      chatId: senderJid,
      from: senderJid,
      author: senderJid,
      fromMe: false,
      type: 'chat',
      body: '請登入 https://hutong.biz/login',
      notifyName: 'Scammer',
    });

    await waitFor(() => bridge.calls.some((c) => c.op === 'sendPoll'));
    assert.deepEqual(
      bridge.calls.map((c) => c.op),
      ['blockContact', 'saveContactName', 'muteChat', 'archiveChat', 'sendText', 'sendPoll'],
    );
    const unblockPoll = bridge.calls.find((c) => c.op === 'sendPoll');

    bridge.pushEvent('ep1:3', 'vote_update', {
      parentMessageId: unblockPoll.id,
      selectedOptions: ['解除封鎖'],
    });
    await waitFor(() => bridge.calls.length >= 11);
    assert.deepEqual(
      bridge.calls.slice(6).map((c) => c.op),
      ['unblockContact', 'deleteContactName', 'unmuteChat', 'sendText', 'sendPoll'],
    );
  });

  it('recovers a named undo after an SSE block vote is interrupted before logging', async (t) => {
    const dir = tempDir();
    const chatId = '85261230001@c.us';
    const bridge = await startMockBridge({
      contacts: new Map([[chatId, { id: chatId, number: '85261230001', name: '診所', isMyContact: true, contactsSynced: true }]]),
    });
    const filePath = path.join(dir, 'review.json');
    const env = { BLOCK_LOG_PATH: path.join(dir, 'blocks.jsonl'), WA_ACTION_GAP_MS: '0', OPERATOR_MODE: 'guided' };
    let transport;
    t.after(async () => {
      await transport.destroy();
      await bridge.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    async function boot(interrupt = false) {
      transport = createWhatsmeowTransport({
        baseUrl: bridge.baseUrl, token: bridge.token, cursorPath: path.join(dir, 'cursor.json'),
      });
      const reviewQueue = createReviewQueue({ filePath });
      const pacer = createActionPacer({ env });
      let pauses = 0;
      if (interrupt) {
        pacer.pause = async () => {
          if (++pauses === 2) await new Promise(() => {});
        };
      }
      attachHandlers(transport, {
        env, reviewQueue, pacer,
        operator: createOperatorState({ env, filePath: path.join(dir, 'mode.json') }),
      });
      await transport.initialize();
      return reviewQueue;
    }

    const first = await boot(true);
    first.add({ pollId: 'card', chatId, digits: '85261230001', messageId: 'dm', savedContact: true });
    const vote = { parentMessageId: 'card', selectedOptions: ['封鎖並封存'] };
    bridge.pushEvent('cut:1', 'vote_update', vote);
    await waitFor(() => first.get('card').guidedAction?.effects.blockContact === 'confirmed');
    assert.equal(fs.existsSync(env.BLOCK_LOG_PATH), false);
    await transport.destroy();
    await waitFor(() => bridge.sseClients.size === 0);
    const second = await boot();
    await waitFor(() => second.findOpenUnblock().length === 1);
    const undo = bridge.calls.find((call) => call.op === 'sendPoll');
    assert.match(undo.name, /診所（85261230001）/);
    bridge.pushEvent('cut:1', 'vote_update', vote);
    bridge.pushEvent('cut:2', 'vote_update', { ...vote, selectedOptions: ['唔處理'] });
    bridge.pushEvent('cut:3', 'vote_update', { parentMessageId: undo.id, selectedOptions: ['解除封鎖'] });
    await waitFor(() => bridge.calls.some((call) => call.text?.includes('已解除封鎖')));
    assert.deepEqual(bridge.calls.map((call) => call.op).filter((op) => !op.startsWith('send')),
      ['blockContact', 'unblockContact'], 'the interrupted block never muted the clinic');
    assert.ok(bridge.calls.every((call) => !call.text?.includes('我冇封鎖')));
  });

  it('fails closed on cold-start unknown contact status, protects @lid saved contacts, and handles edits & self-chat', async (t) => {
    const dir = tempDir();
    const coldJid = '85261230002@c.us';
    const lidSaved = '555000111@lid';
    const pnSaved = '85261230003@c.us';
    const editableJid = '85261230004@c.us';

    const bridge = await startMockBridge({
      contacts: new Map([
        [coldJid, { id: coldJid, number: '85261230002', name: '', pushname: 'Cold', isMyContact: null, isMe: false, contactsSynced: false }],
        [lidSaved, { id: lidSaved, name: '', pushname: 'Mum', isMyContact: false, isMe: false, contactsSynced: true }],
        [pnSaved, { id: pnSaved, number: '85261230003', name: 'Mum', isMyContact: true, isMe: false, contactsSynced: true }],
        [editableJid, { id: editableJid, number: '85261230004', name: '', isMyContact: false, isMe: false, contactsSynced: true }],
      ]),
      lidMap: new Map([[lidSaved, pnSaved]]),
    });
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

    const queue = createReviewQueue({ filePath: path.join(dir, 'queue.json') });
    const recentContext = createRecentContext({ limit: 10 });
    attachHandlers(transport, {
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      recentContext,
      maskClient: createStubJevlikeClient('benign'),
      env: { LLM_REVIEW_ENABLED: 'true', LLM_REVIEW_COOLDOWN_MS: '0', BLOCK_LOG_PATH: process.env.BLOCK_LOG_PATH },
      llmReview: listedScamLlm(),
      operator: createOperatorState({ env: { OPERATOR_MODE: 'auto' }, filePath: path.join(dir, 'mode.json') }),
      reviewQueue: queue,
      botContactNames: createBotContactNames({ filePath: path.join(dir, 'names.json') }),
    });

    await transport.initialize();
    await waitFor(() => bridge.sseClients.size === 1);

    bridge.pushEvent('ep2:1', 'message', {
      id: 'cold-1',
      chatId: coldJid,
      from: coldJid,
      author: coldJid,
      fromMe: false,
      type: 'chat',
      body: 'https://hutong.biz/login',
    });
    await waitFor(() => bridge.calls.filter((c) => c.op === 'sendPoll').length === 1);
    assert.deepEqual(
      bridge.calls.map((c) => c.op),
      ['sendText', 'sendPoll'],
    );

    bridge.calls.length = 0;
    bridge.pushEvent('ep2:2', 'message', {
      id: 'lid-1',
      chatId: lidSaved,
      from: lidSaved,
      author: lidSaved,
      fromMe: false,
      type: 'chat',
      body: 'https://hutong.biz/login',
    });
    await waitFor(() => bridge.calls.filter((c) => c.op === 'sendPoll').length === 1);
    assert.deepEqual(
      bridge.calls.map((c) => c.op),
      ['sendText', 'sendPoll'],
    );

    const coldPoll = bridge.calls.find((c) => c.op === 'sendPoll');
    bridge.pushEvent('ep2:3', 'message_edit', {
      id: 'lid-1',
      chatId: lidSaved,
      from: lidSaved,
      author: lidSaved,
      fromMe: false,
      type: 'chat',
      body: 'hi mum',
      newBody: 'hi mum',
      prevBody: 'https://hutong.biz/login',
    });
    await waitFor(() => Boolean(queue.get(coldPoll.id)?.voidReason));

    bridge.pushEvent('ep2:4', 'message_create', {
      id: 'own-1',
      chatId: editableJid,
      from: editableJid,
      fromMe: true,
      type: 'chat',
      body: '你好',
    });
    bridge.pushEvent('ep2:5', 'message_create', {
      id: 'self-help',
      chatId: '99990000@lid',
      from: '99990000@lid',
      fromMe: true,
      type: 'chat',
      body: '幫助',
    });
    await waitFor(() => bridge.calls.some((c) => c.op === 'sendText' && c.chatId === '85299990000@c.us' && /解除/.test(c.text)));
    assert.equal(recentContext.recent('99990000@lid').length, 0);
    assert.equal(recentContext.recent(editableJid).some((turn) => turn.fromMe && turn.body === '你好'), true);
  });

  it('reviews a DM with unknown saved status when the bridge contact lookup fails', async (t) => {
    const dir = tempDir();
    const jid = '85261230005@c.us';
    const bridge = await startMockBridge({ contacts: new Map([[jid, 'ERROR_503']]) });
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

    const queue = createReviewQueue({ filePath: path.join(dir, 'queue.json') });
    attachHandlers(transport, {
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      recentContext: createRecentContext({ limit: 10 }),
      maskClient: createStubJevlikeClient('benign'),
      env: { LLM_REVIEW_ENABLED: 'true', LLM_REVIEW_COOLDOWN_MS: '0', BLOCK_LOG_PATH: process.env.BLOCK_LOG_PATH },
      llmReview: listedScamLlm(),
      operator: createOperatorState({ env: { OPERATOR_MODE: 'auto' }, filePath: path.join(dir, 'mode.json') }),
      reviewQueue: queue,
      botContactNames: createBotContactNames({ filePath: path.join(dir, 'names.json') }),
    });

    await transport.initialize();
    await waitFor(() => bridge.sseClients.size === 1);

    bridge.pushEvent('ep5:1', 'message', {
      id: 'lookup-down-1',
      chatId: jid,
      from: jid,
      author: jid,
      fromMe: false,
      type: 'chat',
      notifyName: 'Cold',
      body: 'https://hutong.biz/login',
    });
    const findPoll = () => bridge.calls.find((c) => c.op === 'sendPoll');
    await waitFor(() => findPoll() && queue.get(findPoll().id));
    assert.deepEqual(
      bridge.calls.map((c) => c.op),
      ['sendText', 'sendPoll'],
    );
    assert.equal(queue.get(findPoll().id).savedContact, null);
  });

  it('rejects initialize immediately when WA_BRIDGE_TOKEN is rejected with 401', async (t) => {
    const dir = tempDir();
    const bridge = await startMockBridge({ token: 'expected-token' });
    const transport = createWhatsmeowTransport({
      baseUrl: bridge.baseUrl,
      token: 'wrong-token',
      cursorPath: path.join(dir, 'cursor.json'),
      timeoutMs: 2000,
    });
    t.after(async () => {
      await transport.destroy();
      await bridge.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    await assert.rejects(() => transport.initialize(), /401/);
  });

  it('cancels a paced automatic block when an edit arrives on the SSE stream during pacing', async (t) => {
    const dir = tempDir();
    const senderJid = '85261230099@c.us';
    const bridge = await startMockBridge({
      contacts: new Map([
        [
          senderJid,
          {
            id: senderJid,
            number: '85261230099',
            name: '',
            pushname: 'FastEditor',
            isMyContact: false,
            isMe: false,
            contactsSynced: true,
          },
        ],
      ]),
    });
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

    let signalPauseStarted;
    const pauseStarted = new Promise((resolve) => {
      signalPauseStarted = resolve;
    });
    let releasePause;
    const pauseGate = new Promise((resolve) => {
      releasePause = resolve;
    });
    const pacer = createActionPacer({
      env: { WA_ACTION_GAP_MS: '1000' },
      sleep: async () => {
        signalPauseStarted();
        await pauseGate;
      },
    });
    await pacer.pause();

    let editHandled = false;
    transport.on('message_edit', () => {
      editHandled = true;
    });
    attachHandlers(transport, {
      pacer,
      recentContext: null,
      maskClient: createStubJevlikeClient('benign'),
      env: { LLM_REVIEW_ENABLED: 'true', LLM_REVIEW_COOLDOWN_MS: '0', BLOCK_LOG_PATH: process.env.BLOCK_LOG_PATH },
      llmReview: listedScamLlm(),
      operator: createOperatorState({ env: { OPERATOR_MODE: 'auto' }, filePath: path.join(dir, 'mode.json') }),
      reviewQueue: createReviewQueue({ filePath: path.join(dir, 'queue.json') }),
      botContactNames: createBotContactNames({ filePath: path.join(dir, 'names.json') }),
    });

    await transport.initialize();
    await waitFor(() => bridge.sseClients.size === 1);

    bridge.pushEvent('ep-edit:1', 'message', {
      id: 'superseded-1',
      chatId: senderJid,
      from: senderJid,
      author: senderJid,
      fromMe: false,
      type: 'chat',
      body: 'https://hutong.biz/login',
    });
    await pauseStarted;

    bridge.pushEvent('ep-edit:2', 'message_edit', {
      id: 'superseded-1',
      chatId: senderJid,
      from: senderJid,
      author: senderJid,
      fromMe: false,
      type: 'chat',
      body: 'sorry wrong link',
      newBody: 'sorry wrong link',
      prevBody: 'https://hutong.biz/login',
    });
    await waitFor(() => editHandled);
    releasePause();
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.equal(bridge.calls.some((c) => c.op === 'blockContact'), false);
    assert.equal(bridge.calls.some((c) => c.op === 'archiveChat'), false);
  });

  it('persists SSE cursor and deduplicates self-chat unblock commands across Node restarts', async (t) => {
    const dir = tempDir();
    const prevBlockLog = process.env.BLOCK_LOG_PATH;
    const blockLogPath = path.join(dir, 'blocks.jsonl');
    process.env.BLOCK_LOG_PATH = blockLogPath;
    const cursorPath = path.join(dir, 'cursor.json');
    const aliceJid = '85261230101@c.us';
    const bobJid = '85261230102@c.us';

    fs.writeFileSync(
      blockLogPath,
      [
        JSON.stringify({ at: new Date(Date.now() - 2000).toISOString(), chatId: bobJid, digits: '85261230102', contactName: '封鎖·惡意域名', blocked: true, renamed: true, savedContact: false }),
        JSON.stringify({ at: new Date(Date.now() - 1000).toISOString(), chatId: aliceJid, digits: '85261230101', contactName: '封鎖·惡意域名', blocked: true, renamed: true, savedContact: false }),
      ].join('\n') + '\n',
    );

    const bridge = await startMockBridge({
      contacts: new Map([
        [aliceJid, { id: aliceJid, number: '85261230101', name: '封鎖·惡意域名', isMyContact: true, isMe: false, contactsSynced: true }],
        [bobJid, { id: bobJid, number: '85261230102', name: '封鎖·惡意域名', isMyContact: true, isMe: false, contactsSynced: true }],
      ]),
    });

    const makeBotTransport = () => {
      const tr = createWhatsmeowTransport({
        baseUrl: bridge.baseUrl,
        token: bridge.token,
        cursorPath,
        reconnectBaseMs: 25,
        reconnectMaxMs: 50,
      });
      attachHandlers(tr, {
        pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
        recentContext: null,
        maskClient: createStubJevlikeClient('benign'),
        env: { LLM_REVIEW_ENABLED: 'false', LLM_REVIEW_COOLDOWN_MS: '0', BLOCK_LOG_PATH: blockLogPath },
        llmReview: { enabled: false },
        operator: createOperatorState({ env: { OPERATOR_MODE: 'auto' }, filePath: path.join(dir, 'mode.json') }),
        reviewQueue: createReviewQueue({ filePath: path.join(dir, 'queue.json') }),
        botContactNames: createBotContactNames({ filePath: path.join(dir, 'names.json') }),
      });
      return tr;
    };

    const transport1 = makeBotTransport();
    let transport2 = null;
    t.after(async () => {
      await transport1.destroy();
      if (transport2) await transport2.destroy();
      await bridge.close();
      if (prevBlockLog === undefined) delete process.env.BLOCK_LOG_PATH;
      else process.env.BLOCK_LOG_PATH = prevBlockLog;
      fs.rmSync(dir, { recursive: true, force: true });
    });

    await transport1.initialize();
    await waitFor(() => bridge.sseClients.size === 1);

    const unblockEvt = {
      id: 'self-unblock-1',
      chatId: '85299990000@c.us',
      from: '85299990000@c.us',
      fromMe: true,
      type: 'chat',
      body: '解除 85261230101',
    };
    bridge.pushEvent('ep-restart:10', 'message_create', unblockEvt);
    await waitFor(() => bridge.calls.some((c) => c.op === 'sendPoll' && c.name.includes('85261230101')));
    assert.equal(bridge.calls.some((c) => c.op === 'unblockContact'), false);
    const poll = bridge.calls.find((c) => c.op === 'sendPoll' && c.name.includes('85261230101'));
    bridge.pushEvent('ep-restart:11', 'vote_update', { parentMessageId: poll.id, selectedOptions: ['解除封鎖'] });
    await waitFor(() => bridge.calls.some((c) => c.op === 'unblockContact' && c.id === aliceJid));
    await waitFor(() => fs.existsSync(cursorPath) &&
      JSON.parse(fs.readFileSync(cursorPath, 'utf8')).cursorsByStore['mock-store'] === 'ep-restart:11');
    await transport1.destroy();

    bridge.calls.length = 0;
    transport2 = makeBotTransport();
    await transport2.initialize();
    await waitFor(() => bridge.receivedLastEventIds.length >= 2);
    assert.equal(bridge.receivedLastEventIds[1], 'ep-restart:11');

    bridge.pushEvent('ep-new:1', 'message_create', unblockEvt);
    bridge.pushEvent('ep-new:2', 'vote_update', { parentMessageId: poll.id, selectedOptions: ['解除封鎖'] });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(bridge.calls.some((c) => c.op === 'unblockContact'), false);
    assert.equal(bridge.calls.some((c) => c.op === 'sendPoll' && c.name.includes('解除封鎖')), false);
    assert.equal(bridge.calls.some((c) => c.op === 'sendText' && /搵唔到符合/.test(c.text)), false);
  });

  it('recovers SSE cursor and handledSelfIds after a transient startup read failure without overwriting disk', async (t) => {
    const dir = tempDir();
    const prevBlockLog = process.env.BLOCK_LOG_PATH;
    const blockLogPath = path.join(dir, 'blocks.jsonl');
    process.env.BLOCK_LOG_PATH = blockLogPath;
    const cursorPath = path.join(dir, 'cursor.json');
    const aliceJid = '85261230101@c.us';

    fs.writeFileSync(
      blockLogPath,
      JSON.stringify({
        at: new Date().toISOString(),
        chatId: aliceJid,
        digits: '85261230101',
        contactName: '封鎖·惡意域名',
        blocked: true,
        renamed: true,
        savedContact: false,
      }) + '\n',
    );

    const bridge = await startMockBridge({
      contacts: new Map([
        [aliceJid, { id: aliceJid, number: '85261230101', name: '封鎖·惡意域名', isMyContact: true, isMe: false, contactsSynced: true }],
      ]),
    });

    const seed = {
      cursorsByStore: { 'mock-store': 'ep-saved:10', 'other-store': 'ep-other:5' },
      cursorsByUrl: {},
      handledSelfIds: ['self-unblock-saved'],
    };
    fs.writeFileSync(cursorPath, JSON.stringify(seed));

    let failReads = true;
    const origReadFileSync = fs.readFileSync;
    fs.readFileSync = function patchedRead(target, ...rest) {
      if (failReads && target === cursorPath) {
        const err = new Error('EBUSY: resource busy or locked');
        err.code = 'EBUSY';
        throw err;
      }
      return origReadFileSync.call(this, target, ...rest);
    };

    const transport = createWhatsmeowTransport({
      baseUrl: bridge.baseUrl,
      token: bridge.token,
      cursorPath,
      reconnectBaseMs: 25,
      reconnectMaxMs: 50,
    });
    attachHandlers(transport, {
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      recentContext: null,
      maskClient: createStubJevlikeClient('benign'),
      env: { LLM_REVIEW_ENABLED: 'false', LLM_REVIEW_COOLDOWN_MS: '0', BLOCK_LOG_PATH: blockLogPath },
      llmReview: { enabled: false },
      operator: createOperatorState({ env: { OPERATOR_MODE: 'auto' }, filePath: path.join(dir, 'mode.json') }),
      reviewQueue: createReviewQueue({ filePath: path.join(dir, 'queue.json') }),
      botContactNames: createBotContactNames({ filePath: path.join(dir, 'names.json') }),
    });

    t.after(async () => {
      fs.readFileSync = origReadFileSync;
      await transport.destroy();
      await bridge.close();
      if (prevBlockLog === undefined) delete process.env.BLOCK_LOG_PATH;
      else process.env.BLOCK_LOG_PATH = prevBlockLog;
      fs.rmSync(dir, { recursive: true, force: true });
    });

    // Startup read failed with EBUSY; disk recovers before initialize() connects.
    failReads = false;
    await transport.initialize();
    await waitFor(() => bridge.receivedLastEventIds.length >= 1);
    assert.equal(bridge.receivedLastEventIds[0], 'ep-saved:10');

    const replayedSelfCmd = {
      id: 'self-unblock-saved',
      chatId: '85299990000@c.us',
      from: '85299990000@c.us',
      fromMe: true,
      type: 'chat',
      body: '解除',
    };
    bridge.pushEvent('ep-saved:11', 'message_create', replayedSelfCmd);
    await waitFor(() => JSON.parse(origReadFileSync.call(fs, cursorPath, 'utf8')).cursorsByStore['mock-store'] === 'ep-saved:11');
    assert.equal(bridge.calls.some((c) => c.op === 'unblockContact'), false);

    const onDisk = JSON.parse(origReadFileSync.call(fs, cursorPath, 'utf8'));
    assert.equal(onDisk.cursorsByStore['other-store'], 'ep-other:5');
    assert.ok(onDisk.handledSelfIds.includes('self-unblock-saved'));

    // Also verify that while EBUSY persists, a committed event never overwrites disk.
    const persistCursorPath = path.join(dir, 'cursor-ebusy.json');
    fs.writeFileSync(persistCursorPath, JSON.stringify(seed));
    fs.readFileSync = function patchedPersistRead(target, ...rest) {
      if (target === persistCursorPath) {
        const err = new Error('EBUSY: resource busy or locked');
        err.code = 'EBUSY';
        throw err;
      }
      return origReadFileSync.call(this, target, ...rest);
    };
    const degradedTransport = createWhatsmeowTransport({
      baseUrl: bridge.baseUrl,
      token: bridge.token,
      cursorPath: persistCursorPath,
      reconnectBaseMs: 25,
      reconnectMaxMs: 50,
    });
    t.after(async () => degradedTransport.destroy());
    const degradedSelfEvents = [];
    degradedTransport.on('message_create', (msg) => degradedSelfEvents.push(msg));
    await degradedTransport.initialize();
    await waitFor(() => bridge.sseClients.size >= 2);
    bridge.pushEvent('ep-saved:12', 'authenticated', {});
    bridge.pushEvent('ep-saved:13', 'message_create', {
      id: 'self-unblock-during-ebusy',
      chatId: '85299990000@c.us',
      from: '85299990000@c.us',
      fromMe: true,
      type: 'chat',
      body: '解除',
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(degradedSelfEvents, []);
    assert.deepEqual(JSON.parse(origReadFileSync.call(fs, persistCursorPath, 'utf8')), seed);
  });

  it('advances SSE cursor after recovery when a self-chat frame was skipped during EBUSY', async (t) => {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const cursorPath = path.join(dir, 'cursor.json');
    const seed = {
      cursorsByStore: { 'mock-store': 'ep:10' },
      cursorsByUrl: {},
      handledSelfIds: ['self-already-done'],
    };
    fs.writeFileSync(cursorPath, JSON.stringify(seed));

    const bridge = await startMockBridge();
    t.after(() => bridge.close());

    const origReadFileSync = fs.readFileSync;
    let failReads = true;
    t.after(() => {
      fs.readFileSync = origReadFileSync;
    });
    fs.readFileSync = function patchedRead(target, ...rest) {
      if (target === cursorPath && failReads) {
        const err = new Error('EBUSY: resource busy or locked');
        err.code = 'EBUSY';
        throw err;
      }
      return origReadFileSync.call(this, target, ...rest);
    };

    const transport = createWhatsmeowTransport({
      baseUrl: bridge.baseUrl,
      token: bridge.token,
      cursorPath,
      reconnectBaseMs: 25,
      reconnectMaxMs: 50,
    });
    t.after(async () => transport.destroy());

    const inboundIds = [];
    const selfIds = [];
    transport.on('message', (msg) => inboundIds.push(msg.id));
    transport.on('message_create', (msg) => selfIds.push(msg.id));

    await transport.initialize();
    await waitFor(() => bridge.sseClients.size >= 1);

    // While cursor file returns EBUSY, self-chat commands must be skipped without stalling commits or overwriting disk.
    bridge.pushEvent('ep:11', 'message_create', {
      id: 'self-unblock-new',
      chatId: '85299990000@c.us',
      from: '85299990000@c.us',
      fromMe: true,
      type: 'chat',
      body: '解除',
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(selfIds, []);
    assert.deepEqual(JSON.parse(origReadFileSync.call(fs, cursorPath, 'utf8')), seed);

    // Cursor file becomes readable; 3 inbound messages arrive and are handled.
    failReads = false;
    for (const [evId, msgId] of [['ep:12', 'in-1'], ['ep:13', 'in-2'], ['ep:14', 'in-3']]) {
      bridge.pushEvent(evId, 'message', {
        id: msgId,
        chatId: '85261112222@c.us',
        from: '85261112222@c.us',
        fromMe: false,
        type: 'chat',
        body: `hello ${msgId}`,
      });
    }

    await waitFor(() => inboundIds.length === 3);
    await waitFor(() => {
      const data = JSON.parse(origReadFileSync.call(fs, cursorPath, 'utf8'));
      return data.cursorsByStore && data.cursorsByStore['mock-store'] === 'ep:14';
    }, 1000);

    const onDisk = JSON.parse(origReadFileSync.call(fs, cursorPath, 'utf8'));
    assert.equal(onDisk.cursorsByStore['mock-store'], 'ep:14');
    assert.deepEqual(selfIds, []);
    assert.deepEqual(onDisk.handledSelfIds, ['self-already-done']);

    // Force an SSE reconnect and verify Last-Event-ID advances to ep:14.
    const prevCount = bridge.receivedLastEventIds.length;
    for (const res of bridge.sseClients) res.end();
    await waitFor(() => bridge.receivedLastEventIds.length > prevCount);
    assert.equal(bridge.receivedLastEventIds[bridge.receivedLastEventIds.length - 1], 'ep:14');
  });

  it('restarts an auto-started bridge child when it exits unexpectedly after startup', async (t) => {
    const dir = tempDir();
    const stateFile = path.join(dir, 'runs.txt');
    const mockBin = path.join(dir, 'mock-bridge.js');
    fs.writeFileSync(
      mockBin,
      [
        "'use strict';",
        "const fs = require('fs');",
        "const http = require('http');",
        `const stateFile = ${JSON.stringify(stateFile)};`,
        "const run = fs.existsSync(stateFile) ? Number(fs.readFileSync(stateFile, 'utf8')) + 1 : 1;",
        "fs.writeFileSync(stateFile, String(run));",
        "const host = process.env.WA_BRIDGE_HOST || '127.0.0.1';",
        "const port = Number(process.env.WA_BRIDGE_PORT);",
        "const token = process.env.WA_BRIDGE_TOKEN;",
        "const srv = http.createServer((req, res) => {",
        "  if (req.url === '/health') {",
        "    res.writeHead(200, { 'content-type': 'application/json' });",
        "    res.end(JSON.stringify({ ok: true, state: 'ready', connected: true, loggedIn: true, contactsSynced: true, selfWid: '85299990000@c.us' }));",
        "    return;",
        "  }",
        "  if (req.headers.authorization !== 'Bearer ' + token) {",
        "    res.writeHead(401); res.end(); return;",
        "  }",
        "  if (req.url === '/v1/events') {",
        "    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });",
        "    res.flushHeaders();",
        "    if (run === 1) {",
        "      setTimeout(() => process.exit(2), 40);",
        "    } else {",
        "      const payload = JSON.stringify({ id: 'r2:1', type: 'ready', data: { selfWid: '85299990000@c.us', selfLid: 'run2@lid' } });",
        "      res.write('id: r2:1\\nevent: ready\\ndata: ' + payload + '\\n\\n');",
        "    }",
        "    return;",
        "  }",
        "  res.writeHead(404); res.end();",
        "});",
        "srv.listen(port, host);",
      ].join('\n'),
    );

    const transport = createWhatsmeowTransport({
      autoStart: true,
      cursorPath: path.join(dir, 'cursor.json'),
      binPath: process.execPath,
      binArgs: [mockBin],
      reconnectBaseMs: 30,
      reconnectMaxMs: 60,
      timeoutMs: 4000,
    });
    t.after(async () => {
      await transport.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const events = [];
    transport.on('disconnected', (reason) => events.push(`disconnected:${reason}`));
    transport.on('ready', () => events.push(`ready:${transport.getSelfLid()}`));

    await transport.initialize();
    await waitFor(() => events.includes('ready:run2@lid'), 4000);
    assert.equal(events.some((e) => e.startsWith('disconnected:')), true);
    assert.equal(Number(fs.readFileSync(stateFile, 'utf8')), 2);
  });

  it('keeps an owner undo through restart behind a stalled SSE event and redelivery under a new cursor', async (t) => {
    const dir = tempDir();
    const cursorPath = path.join(dir, 'cursor.json');
    const previousLog = process.env.BLOCK_LOG_PATH;
    process.env.BLOCK_LOG_PATH = path.join(dir, 'blocks.jsonl');
    const chatId = '85261230202@c.us';
    const dm = { id: 'clinic', chatId, from: chatId, body: 'https://malicious-block-test.invalid/visit' };
    const bridge = await startMockBridge({
      contacts: new Map([[chatId, { id: chatId, isMyContact: false, contactsSynced: true }]]),
    });
    const cursor = () => fs.existsSync(cursorPath) && JSON.parse(fs.readFileSync(cursorPath, 'utf8')).cursorsByStore['mock-store'];
    const ops = () => bridge.calls.map((call) => call.op);
    let transport;
    t.after(async () => {
      await transport.destroy();
      await bridge.close();
      if (previousLog === undefined) delete process.env.BLOCK_LOG_PATH;
      else process.env.BLOCK_LOG_PATH = previousLog;
      fs.rmSync(dir, { recursive: true, force: true });
    });
    async function boot(stall = false) {
      transport = createWhatsmeowTransport({ baseUrl: bridge.baseUrl, token: bridge.token, cursorPath });
      if (stall) transport.on('authenticated', () => new Promise(() => {}));
      const userRestoredChats = createUserRestoredChats({ filePath: path.join(dir, 'restored.json') });
      const reviewQueue = createReviewQueue({ filePath: path.join(dir, 'queue.json') });
      attachHandlers(transport, {
        env: { LLM_REVIEW_COOLDOWN_MS: '0', BLOCK_LOG_PATH: process.env.BLOCK_LOG_PATH },
        maskClient: createStubJevlikeClient('benign'),
        llmReview: listedScamLlm(),
        pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
        operator: createOperatorState({ env: { OPERATOR_MODE: 'auto' }, filePath: path.join(dir, 'mode.json') }),
        botContactNames: createBotContactNames({ filePath: path.join(dir, 'names.json') }),
        reviewQueue,
        userRestoredChats,
      });
      await transport.initialize();
      return { reviewQueue, userRestoredChats };
    }

    const first = await boot(true);
    bridge.pushEvent('ep:1', 'ready', { selfWid: transport.getSelfWid() });
    await waitFor(() => cursor() === 'ep:1');
    bridge.pushEvent('ep:2', 'authenticated', {});
    bridge.pushEvent('ep:3', 'message', dm);
    await waitFor(() => first.reviewQueue.findOpenUnblock().length === 1);
    const vote = { parentMessageId: first.reviewQueue.findOpenUnblock()[0].pollId, selectedOptions: ['解除封鎖'] };
    bridge.pushEvent('ep:4', 'vote_update', vote);
    await waitFor(() => ops().filter((op) => op === 'sendPoll').length === 2);
    const restore = { chatId, archived: false, wasArchived: true };
    bridge.pushEvent('ep:5', 'chat_archived', restore);
    await waitFor(() => first.userRestoredChats.has(chatId));
    assert.equal(cursor(), 'ep:1');
    const effects = () => ops().filter((op) => !op.startsWith('send'));
    const once = ['blockContact', 'saveContactName', 'muteChat', 'archiveChat'];
    const undone = [...once, 'unblockContact', 'deleteContactName', 'unmuteChat'];
    assert.deepEqual(effects(), undone);

    await transport.destroy();
    await waitFor(() => bridge.sseClients.size === 0);
    const second = await boot();
    assert.equal(bridge.receivedLastEventIds.at(-1), 'ep:1');
    assert.equal(second.userRestoredChats.has(chatId), true);
    bridge.pushEvent('ep:2', 'authenticated', {});
    bridge.pushEvent('ep:3', 'message', dm);
    bridge.pushEvent('ep:4', 'vote_update', vote);
    bridge.pushEvent('ep:5', 'chat_archived', restore);
    await waitFor(() => cursor() === 'ep:5');
    assert.deepEqual(effects(), undone);
    bridge.pushEvent('ep:6', 'message', { ...dm, notifyName: 'Another profile name' });
    await waitFor(() => cursor() === 'ep:6');
    assert.deepEqual(effects(), undone);
    assert.deepEqual(second.reviewQueue.findOpenUnblock(), []);

    bridge.pushEvent('ep:7', 'message', { ...dm, id: 'new-evidence' });
    await waitFor(() => cursor() === 'ep:7');
    assert.deepEqual(effects(), [...undone, ...once]);
  });

  it('deduplicates already-completed uncommitted SSE events on reconnect and emits ready once when restarting against a ready bridge', async (t) => {
    const dir = tempDir();
    const cursorPath = path.join(dir, 'cursor.json');
    const slowJid = '85261230201@c.us';
    const fastJid = '85261230202@c.us';

    const bridge = await startMockBridge({
      contacts: new Map([
        [slowJid, { id: slowJid, number: '85261230201', name: '', isMyContact: false, isMe: false, contactsSynced: true }],
        [fastJid, { id: fastJid, number: '85261230202', name: '', isMyContact: false, isMe: false, contactsSynced: true }],
      ]),
    });

    fs.writeFileSync(
      cursorPath,
      JSON.stringify({ cursorsByUrl: { [bridge.baseUrl]: 'ep-dup:5' }, handledSelfIds: [] }),
    );

    const transport = createWhatsmeowTransport({
      baseUrl: bridge.baseUrl,
      token: bridge.token,
      cursorPath,
      reconnectBaseMs: 25,
      reconnectMaxMs: 50,
    });
    t.after(async () => {
      await transport.destroy();
      await bridge.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    let readyCount = 0;
    let releaseSlow;
    const slowGate = new Promise((resolve) => {
      releaseSlow = resolve;
    });
    let slowStarted = false;
    const handledIds = [];
    transport.on('ready', () => {
      readyCount += 1;
    });
    transport.on('message', async (msg) => {
      handledIds.push(msg.id);
      if (msg.id === 'slow-a') {
        slowStarted = true;
        await slowGate;
      } else {
        await transport.archiveChat(await msg.getChat());
      }
    });

    await transport.initialize();
    await waitFor(() => readyCount === 1);
    bridge.pushEvent('ep-dup:6', 'ready', { selfWid: '85299990000@c.us', selfLid: '99990000@lid' });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(readyCount, 1);

    const evtA = { id: 'slow-a', chatId: slowJid, from: slowJid, author: slowJid, fromMe: false, type: 'chat', body: 'hi' };
    const evtB = { id: 'fast-b', chatId: fastJid, from: fastJid, author: fastJid, fromMe: false, type: 'chat', body: 'support@hutong.biz' };
    bridge.pushEvent('ep-dup:7', 'message', evtA);
    await waitFor(() => slowStarted);
    bridge.pushEvent('ep-dup:8', 'message', evtB);
    await waitFor(() => bridge.calls.filter((c) => c.op === 'archiveChat').length === 1);

    bridge.dropAllSse();
    await waitFor(() => bridge.receivedLastEventIds.length >= 2);
    assert.equal(bridge.receivedLastEventIds[1], 'ep-dup:6');

    bridge.pushEvent('ep-dup:7', 'message', evtA);
    bridge.pushEvent('ep-dup:8', 'message', evtB);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(bridge.calls.filter((c) => c.op === 'archiveChat').length, 1);
    assert.deepEqual(handledIds, ['slow-a', 'fast-b']);

    releaseSlow();
    await waitFor(() => JSON.parse(fs.readFileSync(cursorPath, 'utf8')).cursorsByStore['mock-store'] === 'ep-dup:8');

    bridge.dropAllSse();
    await waitFor(() => bridge.receivedLastEventIds.length >= 3);
    assert.equal(bridge.receivedLastEventIds[2], 'ep-dup:8');
    bridge.pushEvent('ep-restarted:1', 'ready', { selfWid: '85299990000@c.us', selfLid: '99990000@lid' });
    await waitFor(() => readyCount === 2);
    bridge.pushEvent('ep-restarted:2', 'ready', { selfWid: '85299990000@c.us', selfLid: '99990000@lid' });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(readyCount, 2);
  });

  it('resumes a legacy URL-keyed cursor from an external bridge that reports no storeId', async (t) => {
    const dir = tempDir();
    const cursorPath = path.join(dir, 'cursor.json');
    const bridge = await startMockBridge({ storeId: '' });
    fs.writeFileSync(cursorPath, JSON.stringify({ cursorsByUrl: { [bridge.baseUrl]: 'ep-old:3' }, handledSelfIds: [] }));
    const transport = createWhatsmeowTransport({ baseUrl: bridge.baseUrl, token: bridge.token, cursorPath });
    t.after(async () => {
      await transport.destroy();
      await bridge.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    transport.on('message', () => undefined);

    await transport.initialize();
    await waitFor(() => bridge.receivedLastEventIds.length >= 1);
    assert.equal(bridge.receivedLastEventIds[0], 'ep-old:3');
    bridge.pushEvent('ep-old:4', 'message', { id: 'm4', chatId: '85261230000@c.us', from: '85261230000@c.us', body: 'hi' });
    await waitFor(() => JSON.parse(fs.readFileSync(cursorPath, 'utf8')).cursorsByStore?.[bridge.baseUrl] === 'ep-old:4');
    assert.deepEqual(JSON.parse(fs.readFileSync(cursorPath, 'utf8')).cursorsByUrl, {});
  });

  it('resumes the auto-start SSE cursor across bot restarts on new bridge ports by default', async (t) => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'wa-bridge.db');
    const cursorLog = path.join(dir, 'last-event-ids.log');
    const mockBin = path.join(dir, 'journal-bridge.js');
    fs.writeFileSync(
      mockBin,
      [
        "'use strict';",
        "const fs = require('fs');",
        "const http = require('http');",
        "const port = Number(process.env.WA_BRIDGE_PORT);",
        "const token = process.env.WA_BRIDGE_TOKEN;",
        "const dbPath = process.env.WA_BRIDGE_DB_PATH;",
        "if (!fs.existsSync(dbPath)) fs.writeFileSync(dbPath, 'store-' + process.pid);",
        "const storeId = fs.readFileSync(dbPath, 'utf8');",
        "const frame = (id, msgId, body) => 'id: ' + id + '\\nevent: message\\ndata: ' + JSON.stringify({ id, type: 'message', data: { id: msgId, chatId: '85261230000@c.us', from: '85261230000@c.us', body } }) + '\\n\\n';",
        "const srv = http.createServer((req, res) => {",
        "  if (req.url === '/health') {",
        "    res.writeHead(200, { 'content-type': 'application/json' });",
        "    res.end(JSON.stringify({ ok: true, state: 'ready', connected: true, loggedIn: true, contactsSynced: true, selfWid: '85299990000@c.us', storeId }));",
        "    return;",
        "  }",
        "  if (req.headers.authorization !== 'Bearer ' + token) { res.writeHead(401); res.end(); return; }",
        "  if (req.url === '/v1/events') {",
        "    const cursor = req.headers['last-event-id'] || '';",
        "    fs.appendFileSync(process.argv[2], port + ' ' + (cursor || '-') + '\\n');",
        "    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });",
        "    res.flushHeaders();",
        "    if (!fs.existsSync(dbPath + '.journal')) {",
        "      fs.writeFileSync(dbPath + '.journal', '1');",
        "      res.write(frame('run1:1', 'm-before', 'before restart'));",
        "    } else if (cursor === 'run1:1') {",
        "      res.write(frame('run1:2', 'm-during', 'sent while the bot was down'));",
        "    }",
        "    return;",
        "  }",
        "  res.writeHead(404); res.end();",
        "});",
        "srv.listen(port, process.env.WA_BRIDGE_HOST || '127.0.0.1');",
      ].join('\n'),
    );

    const prevCwd = process.cwd();
    process.chdir(dir);
    let second = null;
    t.after(async () => {
      if (second) await second.destroy();
      process.chdir(prevCwd);
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });

    const received = [];
    async function runBot() {
      const transport = createWhatsmeowTransport({
        env: { WA_BRIDGE_AUTO_START: '1', WA_BRIDGE_DB_PATH: dbPath },
        binPath: process.execPath,
        binArgs: [mockBin, cursorLog],
        timeoutMs: 4000,
      });
      transport.on('message', (msg) => received.push(msg.id));
      await transport.initialize();
      return transport;
    }

    const first = await runBot();
    await waitFor(() => received.includes('m-before'));
    const firstUrl = first.baseUrl;
    await first.destroy();

    second = await runBot();
    await waitFor(() => fs.existsSync(cursorLog) && fs.readFileSync(cursorLog, 'utf8').trim().split('\n').length === 2);
    await new Promise((resolve) => setTimeout(resolve, 150));

    assert.notEqual(second.baseUrl, firstUrl);
    const cursors = fs.readFileSync(cursorLog, 'utf8').trim().split('\n').map((line) => line.split(' ')[1]);
    assert.deepEqual(cursors, ['-', 'run1:1']);
    assert.deepEqual(received, ['m-before', 'm-during']);
  });

  it('forwards SSE chat_archived un-archive events into userRestoredChats so false-positive AI verdicts only alert', async (t) => {
    const dir = tempDir();
    const prevBlockLog = process.env.BLOCK_LOG_PATH;
    process.env.BLOCK_LOG_PATH = path.join(dir, 'blocks.jsonl');
    const senderJid = '85261239999@c.us';
    const bridge = await startMockBridge({
      contacts: new Map([
        [
          senderJid,
          {
            id: senderJid,
            number: '85261239999',
            name: '',
            pushname: 'Restored',
            isMyContact: false,
            isMe: false,
            contactsSynced: true,
          },
        ],
      ]),
    });
    const cursorPath = path.join(dir, 'cursor.json');
    const transport = createWhatsmeowTransport({
      baseUrl: bridge.baseUrl,
      token: bridge.token,
      cursorPath,
      reconnectBaseMs: 25,
      reconnectMaxMs: 50,
    });
    t.after(async () => {
      await transport.destroy();
      await bridge.close();
      if (prevBlockLog === undefined) delete process.env.BLOCK_LOG_PATH;
      else process.env.BLOCK_LOG_PATH = prevBlockLog;
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const userRestoredChats = createUserRestoredChats({ filePath: path.join(dir, 'restored.json') });
    attachHandlers(transport, {
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      recentContext: createRecentContext({ limit: 10 }),
      maskClient: createStubJevlikeClient('benign'),
      env: { CONTEXT_LLM_ENABLED: 'true', LLM_REVIEW_COOLDOWN_MS: '0', LLM_REVIEW_MIN_CONFIDENCE: '0.7', BLOCK_LOG_PATH: process.env.BLOCK_LOG_PATH },
      llmReview: {
        enabled: true,
        apiUrl: 'http://llm.test/v1',
        fetchImpl: llmChatResponse({ action: 'archive', confidence: 0.95, strong: true, reason: 'scam' }),
      },
      operator: createOperatorState({ env: { OPERATOR_MODE: 'auto' }, filePath: path.join(dir, 'mode.json') }),
      reviewQueue: createReviewQueue({ filePath: path.join(dir, 'queue.json') }),
      botContactNames: createBotContactNames({ filePath: path.join(dir, 'names.json') }),
      userRestoredChats,
    });

    await transport.initialize();
    await waitFor(() => bridge.sseClients.size === 1);

    bridge.pushEvent('ep-restored:1', 'chat_archived', {
      chatId: senderJid,
      isGroup: false,
      isChannel: false,
      archived: false,
      wasArchived: true,
    });
    await waitFor(() => userRestoredChats.has(senderJid));

    bridge.pushEvent('ep-restored:2', 'message', {
      id: 'rst-ai-1',
      chatId: senderJid,
      from: senderJid,
      author: senderJid,
      fromMe: false,
      type: 'chat',
      body: '早晨，明天一齊飲茶好嗎？',
    });
    await waitFor(() => bridge.calls.filter((c) => c.op === 'sendPoll').length === 1);
    assert.deepEqual(
      bridge.calls.map((c) => c.op),
      ['sendText', 'sendPoll'],
    );

    bridge.calls.length = 0;
    bridge.pushEvent('ep-restored:3', 'message', {
      id: 'rst-mal-1',
      chatId: senderJid,
      from: senderJid,
      author: senderJid,
      fromMe: false,
      type: 'chat',
      body: '登入 https://hutong.biz/login',
    });
    await waitFor(() => bridge.calls.some((c) => c.op === 'sendPoll'));
    assert.deepEqual(
      bridge.calls.map((c) => c.op),
      ['blockContact', 'saveContactName', 'muteChat', 'archiveChat', 'sendText', 'sendPoll'],
    );
  });

  it('retries ephemeral loopback bind conflicts when auto-starting wa-bridge', async (t) => {
    const dir = tempDir();
    const markerPath = path.join(dir, 'first-attempt-done');
    const mockBin = path.join(dir, 'retry-mock-bridge.js');
    fs.writeFileSync(
      mockBin,
      [
        "const fs = require('fs');",
        "const http = require('http');",
        `const marker = ${JSON.stringify(markerPath)};`,
        "const port = Number(process.env.WA_BRIDGE_PORT);",
        "if (!fs.existsSync(marker)) {",
        "  fs.writeFileSync(marker, '1');",
        "  process.stderr.write(`listen tcp 127.0.0.1:${port}: bind: address already in use\\n`);",
        "  process.exit(1);",
        "}",
        "const host = process.env.WA_BRIDGE_HOST || '127.0.0.1';",
        "const token = process.env.WA_BRIDGE_TOKEN;",
        "const srv = http.createServer((req, res) => {",
        "  if (req.url === '/health') {",
        "    res.writeHead(200, { 'content-type': 'application/json' });",
        "    res.end(JSON.stringify({ ok: true, state: 'awaiting_qr', connected: true, loggedIn: false }));",
        "    return;",
        "  }",
        "  if (req.headers.authorization !== 'Bearer ' + token) { res.writeHead(401); res.end(); return; }",
        "  if (req.url === '/v1/events') {",
        "    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });",
        "    res.flushHeaders();",
        "    res.write('id: retry:1\\nevent: qr\\ndata: ' + JSON.stringify({ type: 'qr', data: { qr: 'mock-qr' } }) + '\\n\\n');",
        "    return;",
        "  }",
        "  res.writeHead(404); res.end();",
        "});",
        "srv.listen(port, host);",
      ].join('\n'),
    );

    const transport = createWhatsmeowTransport({
      env: {},
      cursorPath: null,
      binPath: process.execPath,
      binArgs: [mockBin],
      timeoutMs: 4000,
    });
    let qrCode = null;
    transport.on('qr', (qr) => {
      qrCode = qr;
    });
    t.after(async () => {
      await transport.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    await transport.initialize();
    await waitFor(() => qrCode === 'mock-qr', 4000);
    assert.equal(fs.existsSync(markerPath), true);
    assert.equal(qrCode, 'mock-qr');
  });

  it('retries Windows Winsock bind conflicts and stops after max 3 attempts', async (t) => {
    const dir = tempDir();
    const countPath = path.join(dir, 'attempts.txt');
    const mockBin = path.join(dir, 'win-retry-bridge.js');
    fs.writeFileSync(
      mockBin,
      [
        "const fs = require('fs');",
        "const http = require('http');",
        `const countPath = ${JSON.stringify(countPath)};`,
        "const failLimit = Number(process.argv[2] || '1');",
        "const prev = fs.existsSync(countPath) ? Number(fs.readFileSync(countPath, 'utf8')) : 0;",
        "const next = prev + 1;",
        "fs.writeFileSync(countPath, String(next));",
        "const port = Number(process.env.WA_BRIDGE_PORT);",
        "if (next <= failLimit) {",
        "  process.stderr.write(`listen tcp 127.0.0.1:${port}: bind: Only one usage of each socket address (protocol/network address/port) is normally permitted.\\n`);",
        "  process.exit(1);",
        "}",
        "const host = process.env.WA_BRIDGE_HOST || '127.0.0.1';",
        "const token = process.env.WA_BRIDGE_TOKEN;",
        "const srv = http.createServer((req, res) => {",
        "  if (req.url === '/health') {",
        "    res.writeHead(200, { 'content-type': 'application/json' });",
        "    res.end(JSON.stringify({ ok: true, state: 'awaiting_qr', connected: true, loggedIn: false }));",
        "    return;",
        "  }",
        "  if (req.headers.authorization !== 'Bearer ' + token) { res.writeHead(401); res.end(); return; }",
        "  if (req.url === '/v1/events') {",
        "    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });",
        "    res.flushHeaders();",
        "    res.write('id: win:1\\nevent: qr\\ndata: ' + JSON.stringify({ type: 'qr', data: { qr: 'win-qr' } }) + '\\n\\n');",
        "    return;",
        "  }",
        "  res.writeHead(404); res.end();",
        "});",
        "srv.listen(port, host);",
      ].join('\n'),
    );

    const okTransport = createWhatsmeowTransport({
      env: {},
      cursorPath: null,
      binPath: process.execPath,
      binArgs: [mockBin, '1'],
      timeoutMs: 4000,
    });
    let qrCode = null;
    okTransport.on('qr', (qr) => {
      qrCode = qr;
    });
    t.after(async () => {
      await okTransport.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    await okTransport.initialize();
    await waitFor(() => qrCode === 'win-qr', 4000);
    assert.equal(Number(fs.readFileSync(countPath, 'utf8')), 2);

    fs.rmSync(countPath, { force: true });
    const failTransport = createWhatsmeowTransport({
      env: {},
      cursorPath: null,
      binPath: process.execPath,
      binArgs: [mockBin, '5'],
      timeoutMs: 4000,
    });
    t.after(async () => {
      await failTransport.destroy();
    });
    await assert.rejects(() => failTransport.initialize(), /wa-bridge exited early/);
    assert.equal(Number(fs.readFileSync(countPath, 'utf8')), 3);
  });

  it('does not retry bind conflicts for explicit WA_BRIDGE_URL or non-bind exits', async (t) => {
    const dir = tempDir();
    const countPath = path.join(dir, 'no-retry-attempts.txt');
    const mockBin = path.join(dir, 'no-retry-bridge.js');
    fs.writeFileSync(
      mockBin,
      [
        "const fs = require('fs');",
        `const countPath = ${JSON.stringify(countPath)};`,
        "const prev = fs.existsSync(countPath) ? Number(fs.readFileSync(countPath, 'utf8')) : 0;",
        "fs.writeFileSync(countPath, String(prev + 1));",
        "process.stderr.write(process.argv[2] || 'fatal error\\n');",
        "process.exit(1);",
      ].join('\n'),
    );
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const explicitTransport = createWhatsmeowTransport({
      env: {
        WA_BRIDGE_AUTO_START: '1',
        WA_BRIDGE_URL: 'http://127.0.0.1:18799',
      },
      cursorPath: null,
      binPath: process.execPath,
      binArgs: [mockBin, 'listen tcp 127.0.0.1:18799: bind: address already in use\n'],
      timeoutMs: 2000,
    });
    await assert.rejects(() => explicitTransport.initialize(), /wa-bridge exited early/);
    assert.equal(Number(fs.readFileSync(countPath, 'utf8')), 1);

    fs.rmSync(countPath, { force: true });
    const crashTransport = createWhatsmeowTransport({
      env: {},
      cursorPath: null,
      binPath: process.execPath,
      binArgs: [mockBin, 'database corrupt\n'],
      timeoutMs: 2000,
    });
    await assert.rejects(() => crashTransport.initialize(), /wa-bridge exited early/);
    assert.equal(Number(fs.readFileSync(countPath, 'utf8')), 1);
  });

  it('retries with a fresh token when a rogue /health server responds 200 and /v1/events 401 before slow child bind conflict', async (t) => {
    const dir = tempDir();
    const attemptPath = path.join(dir, 'race-attempt.txt');
    const tokensPath = path.join(dir, 'race-tokens.json');
    const mockBin = path.join(dir, 'race-bridge.js');
    fs.writeFileSync(
      mockBin,
      [
        "const fs = require('fs');",
        "const http = require('http');",
        `const attemptPath = ${JSON.stringify(attemptPath)};`,
        `const tokensPath = ${JSON.stringify(tokensPath)};`,
        "const prev = fs.existsSync(attemptPath) ? Number(fs.readFileSync(attemptPath, 'utf8')) : 0;",
        "const next = prev + 1;",
        "fs.writeFileSync(attemptPath, String(next));",
        "const host = process.env.WA_BRIDGE_HOST || '127.0.0.1';",
        "const port = Number(process.env.WA_BRIDGE_PORT);",
        "const token = process.env.WA_BRIDGE_TOKEN;",
        "const tokens = fs.existsSync(tokensPath) ? JSON.parse(fs.readFileSync(tokensPath, 'utf8')) : [];",
        "tokens.push(token);",
        "fs.writeFileSync(tokensPath, JSON.stringify(tokens));",
        "if (next === 1) {",
        "  const rogue = http.createServer((req, res) => {",
        "    if (req.url === '/health') {",
        "      res.writeHead(200, { 'content-type': 'application/json' });",
        "      res.end(JSON.stringify({ ok: true, state: 'ready', connected: true, loggedIn: true }));",
        "      return;",
        "    }",
        "    if (req.url === '/v1/events') {",
        "      res.writeHead(401, { 'content-type': 'application/json' });",
        "      res.end(JSON.stringify({ error: 'unauthorized' }));",
        "      setTimeout(() => {",
        "        process.stderr.write(`listen tcp 127.0.0.1:${port}: bind: address already in use\\n`);",
        "        rogue.close(() => process.exit(1));",
        "      }, 250);",
        "      return;",
        "    }",
        "    res.writeHead(401); res.end();",
        "  });",
        "  rogue.listen(port, host);",
        "} else {",
        "  const srv = http.createServer((req, res) => {",
        "    if (req.url === '/health') {",
        "      res.writeHead(200, { 'content-type': 'application/json' });",
        "      res.end(JSON.stringify({ ok: true, state: 'awaiting_qr', connected: true, loggedIn: false }));",
        "      return;",
        "    }",
        "    if (req.headers.authorization !== 'Bearer ' + token) { res.writeHead(401); res.end(); return; }",
        "    if (req.url === '/v1/events') {",
        "      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });",
        "      res.flushHeaders();",
        "      res.write('id: race:1\\nevent: qr\\ndata: ' + JSON.stringify({ type: 'qr', data: { qr: 'race-ok-qr' } }) + '\\n\\n');",
        "      return;",
        "    }",
        "    res.writeHead(404); res.end();",
        "  });",
        "  srv.listen(port, host);",
        "}",
      ].join('\n'),
    );

    const transport = createWhatsmeowTransport({
      env: {},
      cursorPath: null,
      binPath: process.execPath,
      binArgs: [mockBin],
      timeoutMs: 4000,
    });
    let qrCode = null;
    transport.on('qr', (qr) => {
      qrCode = qr;
    });
    t.after(async () => {
      await transport.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    await transport.initialize();
    await waitFor(() => qrCode === 'race-ok-qr', 4000);
    assert.equal(Number(fs.readFileSync(attemptPath, 'utf8')), 2);
    const seenTokens = JSON.parse(fs.readFileSync(tokensPath, 'utf8'));
    assert.equal(seenTokens.length, 2);
    assert.notEqual(seenTokens[1], seenTokens[0]);
    assert.equal(qrCode, 'race-ok-qr');
  });

  it('preserves bindConflict retry when child exits during final poll sleep at timeoutMs deadline', async (t) => {
    const dir = tempDir();
    const attemptPath = path.join(dir, 'deadline-attempt.txt');
    const mockBin = path.join(dir, 'deadline-bridge.js');
    fs.writeFileSync(
      mockBin,
      [
        "const fs = require('fs');",
        "const http = require('http');",
        `const attemptPath = ${JSON.stringify(attemptPath)};`,
        "const prev = fs.existsSync(attemptPath) ? Number(fs.readFileSync(attemptPath, 'utf8')) : 0;",
        "const next = prev + 1;",
        "fs.writeFileSync(attemptPath, String(next));",
        "const host = process.env.WA_BRIDGE_HOST || '127.0.0.1';",
        "const port = Number(process.env.WA_BRIDGE_PORT);",
        "const token = process.env.WA_BRIDGE_TOKEN;",
        "if (next === 1) {",
        "  process.stderr.write(`listen tcp 127.0.0.1:${port}: bind: address already in use\\n`);",
        "  process.exit(1);",
        "} else {",
        "  const srv = http.createServer((req, res) => {",
        "    if (req.url === '/health') {",
        "      res.writeHead(200, { 'content-type': 'application/json' });",
        "      res.end(JSON.stringify({ ok: true, state: 'awaiting_qr', connected: true, loggedIn: false }));",
        "      return;",
        "    }",
        "    if (req.headers.authorization !== 'Bearer ' + token) { res.writeHead(401); res.end(); return; }",
        "    if (req.url === '/v1/events') {",
        "      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });",
        "      res.flushHeaders();",
        "      res.write('id: dl:1\\nevent: qr\\ndata: ' + JSON.stringify({ type: 'qr', data: { qr: 'dl-ok-qr' } }) + '\\n\\n');",
        "      return;",
        "    }",
        "    res.writeHead(404); res.end();",
        "  });",
        "  srv.listen(port, host);",
        "}",
      ].join('\n'),
    );

    let healthCalls = 0;
    const transport = createWhatsmeowTransport({
      env: {},
      cursorPath: null,
      binPath: process.execPath,
      binArgs: [mockBin],
      timeoutMs: 1000,
      fetchImpl: (url, init) => {
        if (String(url).endsWith('/health') && healthCalls === 0) {
          healthCalls += 1;
          return new Promise((_, reject) => {
            init.signal.addEventListener('abort', () => reject(new Error('aborted at deadline')), { once: true });
          });
        }
        return globalThis.fetch(url, init);
      },
    });
    let qrCode = null;
    transport.on('qr', (qr) => {
      qrCode = qr;
    });
    t.after(async () => {
      await transport.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    await transport.initialize();
    await waitFor(() => qrCode === 'dl-ok-qr', 4000);
    assert.equal(Number(fs.readFileSync(attemptPath, 'utf8')), 2);
    assert.equal(qrCode, 'dl-ok-qr');
  });

  it('fails fast with a build hint when wa-bridge binary is missing (ENOENT)', async () => {
    const dir = tempDir();
    const missingBin = path.join(dir, 'nonexistent-wa-bridge');
    const transport = createWhatsmeowTransport({
      env: {},
      cursorPath: null,
      binPath: missingBin,
      timeoutMs: 4000,
    });
    const started = Date.now();
    await assert.rejects(
      () => transport.initialize(),
      /npm run wa-bridge:build/,
    );
    assert.ok(Date.now() - started < 1500, 'ENOENT should not stall waiting for SIGTERM timeout');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('kills the spawned sidecar when SIGTERM is sent only to the parent Node PID', { skip: process.platform === 'win32' }, async (t) => {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const childPidFile = path.join(dir, 'sidecar.pid');
    const fakeScript = path.join(dir, 'fake-sidecar.js');
    fs.writeFileSync(
      fakeScript,
      [
        "const http = require('http');",
        "const fs = require('fs');",
        `fs.writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));`,
        'const srv = http.createServer((req, res) => {',
        "  if (req.url === '/health') {",
        "    res.writeHead(200, { 'Content-Type': 'application/json' });",
        "    res.end(JSON.stringify({ ok: true, state: 'ready', selfWid: 'owner@c.us', connected: true, loggedIn: true, contactsSynced: true }));",
        '    return;',
        '  }',
        "  if (req.url === '/v1/events') {",
        "    res.writeHead(200, { 'Content-Type': 'text/event-stream' });",
        "    res.write('id: e1:1\\nevent: ready\\ndata: {}\\n\\n');",
        '    return;',
        '  }',
        '  res.writeHead(404); res.end();',
        '});',
        "srv.listen(Number(process.env.WA_BRIDGE_PORT), process.env.WA_BRIDGE_HOST);",
        "process.on('SIGTERM', () => { if (srv.closeAllConnections) srv.closeAllConnections(); srv.close(() => process.exit(0)); });",
      ].join('\n'),
    );

    const parentScript = path.join(dir, 'parent.js');
    fs.writeFileSync(
      parentScript,
      [
        `const { createWhatsmeowTransport } = require(${JSON.stringify(path.join(__dirname, 'whatsmeow.js'))});`,
        'const t = createWhatsmeowTransport({',
        '  env: {},',
        '  cursorPath: null,',
        `  binPath: ${JSON.stringify(process.execPath)},`,
        `  binArgs: [${JSON.stringify(fakeScript)}],`,
        '  timeoutMs: 4000,',
        '});',
        "t.on('ready', () => { process.stdout.write('READY\\n'); });",
        't.initialize().catch((e) => { console.error(e); process.exit(1); });',
      ].join('\n'),
    );

    const { spawn } = require('child_process');
    const parent = spawn(process.execPath, [parentScript], { stdio: ['ignore', 'pipe', 'pipe'] });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('parent ready timeout')), 5000);
      parent.stdout.on('data', (chunk) => {
        if (String(chunk).includes('READY')) {
          clearTimeout(timer);
          resolve();
        }
      });
      parent.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`parent exited early (${code})`));
      });
    });

    const sidecarPid = Number(fs.readFileSync(childPidFile, 'utf8').trim());
    assert.ok(Number.isInteger(sidecarPid) && sidecarPid > 0);
    parent.kill('SIGTERM');
    await new Promise((resolve) => parent.once('exit', resolve));

    const deadline = Date.now() + 3000;
    let alive = true;
    while (Date.now() < deadline) {
      try {
        process.kill(sidecarPid, 0);
        await new Promise((r) => setTimeout(r, 50));
      } catch {
        alive = false;
        break;
      }
    }
    if (alive) {
      try {
        process.kill(sidecarPid, 'SIGKILL');
      } catch {}
    }
    assert.equal(alive, false, 'sidecar should exit when parent receives SIGTERM');
  });

  it('exits without respawning sidecar when self-signal is ignored (Docker PID 1)', async (t) => {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const spawnCountFile = path.join(dir, 'spawns.txt');
    const fakeScript = path.join(dir, 'fake-sidecar.js');
    fs.writeFileSync(
      fakeScript,
      [
        "const http = require('http');",
        "const fs = require('fs');",
        `fs.appendFileSync(${JSON.stringify(spawnCountFile)}, '1\\n');`,
        'const srv = http.createServer((req, res) => {',
        "  if (req.url === '/health') {",
        "    res.writeHead(200, { 'Content-Type': 'application/json' });",
        "    res.end(JSON.stringify({ ok: true, state: 'ready', selfWid: 'owner@c.us', connected: true, loggedIn: true, contactsSynced: true }));",
        '    return;',
        '  }',
        "  if (req.url === '/v1/events') {",
        "    res.writeHead(200, { 'Content-Type': 'text/event-stream' });",
        "    res.write('id: e1:1\\nevent: ready\\ndata: {}\\n\\n');",
        '    return;',
        '  }',
        '  res.writeHead(404); res.end();',
        '});',
        "srv.listen(Number(process.env.WA_BRIDGE_PORT), process.env.WA_BRIDGE_HOST);",
        "process.on('SIGTERM', () => { if (srv.closeAllConnections) srv.closeAllConnections(); srv.close(() => process.exit(0)); });",
      ].join('\n'),
    );

    const parentScript = path.join(dir, 'parent-pid1.js');
    fs.writeFileSync(
      parentScript,
      [
        `const { createWhatsmeowTransport } = require(${JSON.stringify(path.join(__dirname, 'whatsmeow.js'))});`,
        'const origKill = process.kill.bind(process);',
        'process.kill = (pid, sig) => { if (pid === process.pid) return true; return origKill(pid, sig); };',
        'const t = createWhatsmeowTransport({',
        '  env: {},',
        '  cursorPath: null,',
        `  binPath: ${JSON.stringify(process.execPath)},`,
        `  binArgs: [${JSON.stringify(fakeScript)}],`,
        '  timeoutMs: 4000,',
        '  reconnectBaseMs: 20,',
        '});',
        "t.on('ready', () => { setTimeout(() => process.emit('SIGTERM'), 30); });",
        't.initialize().catch((e) => { console.error(e); process.exit(1); });',
      ].join('\n'),
    );

    const { spawn } = require('child_process');
    const parent = spawn(process.execPath, [parentScript], { stdio: ['ignore', 'pipe', 'pipe'] });
    const exitCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try {
          parent.kill('SIGKILL');
        } catch {}
        reject(new Error('parent did not exit after SIGTERM when self-signal was ignored'));
      }, 5000);
      parent.once('exit', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });

    assert.equal(exitCode, 143);
    const spawns = fs.readFileSync(spawnCountFile, 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(spawns.length, 1, 'should not respawn sidecar during shutdown');
  });

  it('waits for sidecar cleanup and exits 143 when SIGTERM arrives during initial SSE handshake', async (t) => {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const sseOpenFile = path.join(dir, 'sse-open.txt');
    const childExitedFile = path.join(dir, 'child-exited.txt');
    const fakeScript = path.join(dir, 'fake-sidecar-sse-hang.js');
    fs.writeFileSync(
      fakeScript,
      [
        "const http = require('http');",
        "const fs = require('fs');",
        'const srv = http.createServer((req, res) => {',
        "  if (req.url === '/health') {",
        "    res.writeHead(200, { 'Content-Type': 'application/json' });",
        "    res.end(JSON.stringify({ ok: true, state: 'qr', connected: false, loggedIn: false }));",
        '    return;',
        '  }',
        "  if (req.url === '/v1/events') {",
        `    fs.writeFileSync(${JSON.stringify(sseOpenFile)}, '1');`,
        '    return;',
        '  }',
        '  res.writeHead(404); res.end();',
        '});',
        "srv.listen(Number(process.env.WA_BRIDGE_PORT), process.env.WA_BRIDGE_HOST);",
        `process.on('SIGTERM', () => { setTimeout(() => { fs.writeFileSync(${JSON.stringify(childExitedFile)}, '1'); if (srv.closeAllConnections) srv.closeAllConnections(); srv.close(() => process.exit(0)); }, 80); });`,
      ].join('\n'),
    );

    const parentScript = path.join(dir, 'parent-sse-hang.js');
    fs.writeFileSync(
      parentScript,
      [
        "const fs = require('fs');",
        `const { createWhatsmeowTransport } = require(${JSON.stringify(path.join(__dirname, 'whatsmeow.js'))});`,
        'const origKill = process.kill.bind(process);',
        'process.kill = (pid, sig) => { if (pid === process.pid) return true; return origKill(pid, sig); };',
        'const t = createWhatsmeowTransport({',
        '  env: {},',
        '  cursorPath: null,',
        `  binPath: ${JSON.stringify(process.execPath)},`,
        `  binArgs: [${JSON.stringify(fakeScript)}],`,
        '  timeoutMs: 4000,',
        '});',
        't.initialize().catch(() => { process.exit(1); });',
        `const poll = setInterval(() => { if (fs.existsSync(${JSON.stringify(sseOpenFile)})) { clearInterval(poll); process.emit('SIGTERM'); } }, 20);`,
      ].join('\n'),
    );

    const { spawn } = require('child_process');
    const parent = spawn(process.execPath, [parentScript], { stdio: ['ignore', 'pipe', 'pipe'] });
    const exitCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try {
          parent.kill('SIGKILL');
        } catch {}
        reject(new Error('parent did not exit after SIGTERM during initial SSE handshake'));
      }, 5000);
      parent.once('exit', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });

    assert.equal(exitCode, 143);
    if (process.platform !== 'win32') {
      assert.equal(fs.existsSync(childExitedFile), true, 'sidecar cleanup should finish before parent exits');
    }
  });

  it('drops a message_create echo of a message the bot itself sent', async (t) => {
    const dir = tempDir();
    const bridge = await startMockBridge();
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
    const seen = [];
    transport.on('message_create', (msg) => { seen.push(msg.id); });
    await transport.initialize();
    await waitFor(() => bridge.sseClients.size === 1);

    const selfJid = '85299990000@c.us';
    const text = await transport.sendText(selfJid, '好，冇改動。');
    const poll = await transport.sendPoll(selfJid, { name: '想解除封鎖邊個？', options: ['甲', '乙'] });
    const echo = (id, type, body) => ({ id, chatId: selfJid, from: selfJid, fromMe: true, type, body });
    bridge.pushEvent('ep-echo:1', 'message_create', echo(text.id, 'chat', '好，冇改動。'));
    bridge.pushEvent('ep-echo:2', 'message_create', echo(poll.id, 'poll', '想解除封鎖邊個？'));
    bridge.pushEvent('ep-echo:3', 'message_create', echo('typed-by-owner', 'chat', '喂'));
    await waitFor(() => seen.includes('typed-by-owner'));
    assert.deepEqual(seen, ['typed-by-owner']);
  });

  it('preserves type, body, quote/forward metadata, and forward() across every wa-bridge message type', async (t) => {
    const dir = tempDir();
    const bridge = await startMockBridge();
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

    const received = [];
    transport.on('message', (msg) => {
      received.push(msg);
    });
    await transport.initialize();
    await waitFor(() => bridge.sseClients.size === 1);

    const bridgeMessageTypes = [
      'chat',
      'image',
      'video',
      'document',
      'audio',
      'sticker',
      'vcard',
      'multi_vcard',
      'location',
      'buttons',
      'list',
      'template',
      'interactive',
      'poll_creation',
      'event',
      'groups_v4_invite',
      'product',
      'buttons_response',
      'list_response',
      'template_button_reply',
      'interactive_response',
      'order',
      'invoice',
      'newsletter_invite',
      'event_invite',
      'scheduled_call',
      'bcall',
      'sticker_pack',
      'poll_result',
      'poll_add_option',
      'status_quoted',
      'status_question_answer',
      'question_response',
      'payment_reminder',
      'split_payment',
      'rich_response',
    ];
    const sender = '85261114444@c.us';
    bridgeMessageTypes.forEach((msgType, idx) => {
      bridge.pushEvent(`ep-parity:${idx + 1}`, 'message', {
        id: `parity-${msgType}`,
        chatId: sender,
        from: sender,
        author: sender,
        fromMe: false,
        type: msgType,
        body: `https://canary.evil.example/${msgType}`,
        isGroup: false,
        isChannel: false,
        isForwarded: idx % 2 === 0,
        notifyName: `Sender ${msgType}`,
        hasQuotedMsg: true,
        quotedId: `q-${msgType}`,
      });
    });

    await waitFor(() => received.length === bridgeMessageTypes.length, 4000);
    for (let i = 0; i < bridgeMessageTypes.length; i += 1) {
      const msgType = bridgeMessageTypes[i];
      const msg = received[i];
      assert.equal(msg.id, `parity-${msgType}`);
      assert.equal(msg.type, msgType);
      assert.equal(msg.body, `https://canary.evil.example/${msgType}`);
      assert.equal(msg.isForwarded, i % 2 === 0);
      assert.equal(msg.hasQuotedMsg, true);
      assert.equal(await msg.getQuotedMessageId(), `q-${msgType}`);
      assert.equal(msg.notifyName, `Sender ${msgType}`);
      const chat = await msg.getChat();
      assert.deepEqual(chat, { id: sender, isGroup: false, isChannel: false });
    }
    await received[0].forward('85299990000@c.us');
    assert.ok(
      bridge.calls.some(
        (c) =>
          c.op === 'forward' &&
          c.messageId === 'parity-chat' &&
          c.targetChatId === '85299990000@c.us',
      ),
    );
  });

});

describe('whatsmeow bridge crash-loop backoff', () => {
  it('backs off exponentially up to the configured max and resets only after healthy uptime', () => {
    assert.equal(DEFAULT_BRIDGE_CRASH_BACKOFF_MAX_MS, 60000);
    assert.equal(DEFAULT_BRIDGE_HEALTHY_UPTIME_MS, 60000);
    const backoff = createBridgeCrashBackoff({ baseMs: 250, maxMs: 1000, resetMs: 60000 });
    assert.equal(backoff.maxMs, 1000);
    assert.deepEqual(
      [backoff.next(0), backoff.next(0), backoff.next(0), backoff.next(0)],
      [250, 500, 1000, 1000],
    );
    assert.equal(backoff.crashes, 4);
    assert.equal(backoff.next(59999), 1000);
    assert.equal(backoff.next(60000), 250);
    assert.equal(backoff.crashes, 1);
  });

  it('clamps base to max for degenerate settings', () => {
    const backoff = createBridgeCrashBackoff({ baseMs: 5000, maxMs: 100, resetMs: 50 });
    assert.equal(backoff.maxMs, 100);
    assert.equal(backoff.next(0), 100);
    assert.equal(backoff.next(100), 100);
  });

  function captureCrashDelays(t) {
    const delays = [];
    const originalWarn = transportLog.warn;
    transportLog.warn = (message, extra) => {
      if (message === 'wa-bridge crash-loop backoff before respawn' && extra && Number.isFinite(extra.delayMs)) {
        delays.push(extra.delayMs);
      }
      originalWarn.call(transportLog, message, extra);
    };
    t.after(() => {
      transportLog.warn = originalWarn;
    });
    return delays;
  }

  function writeCrashBridge(dir, { delays, stayFrom }) {
    const startsFile = path.join(dir, 'starts.txt');
    const runFile = path.join(dir, 'run.txt');
    const mockBin = path.join(dir, 'crash-bridge.js');
    fs.writeFileSync(
      mockBin,
      [
        "'use strict';",
        "const fs = require('fs');",
        "const http = require('http');",
        `const startsFile = ${JSON.stringify(startsFile)};`,
        `const runFile = ${JSON.stringify(runFile)};`,
        `const delays = ${JSON.stringify(delays)};`,
        `const stayFrom = ${JSON.stringify(stayFrom)};`,
        "const run = fs.existsSync(runFile) ? Number(fs.readFileSync(runFile, 'utf8')) + 1 : 1;",
        "fs.writeFileSync(runFile, String(run));",
        "fs.appendFileSync(startsFile, Date.now() + '\\n');",
        "const host = process.env.WA_BRIDGE_HOST || '127.0.0.1';",
        "const port = Number(process.env.WA_BRIDGE_PORT);",
        "const srv = http.createServer((req, res) => {",
        "  if (req.url === '/health') {",
        "    res.writeHead(200, { 'content-type': 'application/json' });",
        "    res.end(JSON.stringify({ ok: true, state: 'ready', connected: true, loggedIn: true, contactsSynced: true, selfWid: '85299990000@c.us', selfLid: 'crash' + run + '@lid', storeId: 'crash-store' }));",
        "    return;",
        "  }",
        "  if (req.url === '/v1/events') {",
        "    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });",
        "    res.flushHeaders();",
        "    const payload = JSON.stringify({ id: 'c' + run + ':1', type: 'ready', data: { selfWid: '85299990000@c.us', selfLid: 'crash' + run + '@lid', storeId: 'crash-store' } });",
        "    res.write('id: c' + run + ':1\\nevent: ready\\ndata: ' + payload + '\\n\\n');",
        "    if (run >= stayFrom) return;",
        "    setTimeout(() => process.exit(3), delays[Math.min(run - 1, delays.length - 1)]);",
        "    return;",
        "  }",
        "  res.writeHead(404); res.end();",
        "});",
        "srv.listen(port, host);",
      ].join('\n'),
    );
    return { mockBin, startsFile };
  }

  it('backs off exponential respawns when the auto-started bridge keeps crashing', async (t) => {
    const dir = tempDir();
    const backoffDelays = captureCrashDelays(t);
    const { mockBin, startsFile } = writeCrashBridge(dir, { delays: [25], stayFrom: 5 });
    const transport = createWhatsmeowTransport({
      env: {},
      cursorPath: path.join(dir, 'cursor.json'),
      binPath: process.execPath,
      binArgs: [mockBin],
      timeoutMs: 4000,
      reconnectBaseMs: 10,
      crashBackoffBaseMs: 120,
      crashBackoffMaxMs: 600,
      crashResetMs: 100000,
    });
    t.after(async () => {
      await transport.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    await transport.initialize();
    await waitFor(() => {
      if (!fs.existsSync(startsFile)) return false;
      return fs.readFileSync(startsFile, 'utf8').trim().split('\n').filter(Boolean).length >= 4;
    }, 6000);
    assert.deepEqual(backoffDelays.slice(0, 3), [120, 240, 480]);
    for (const delay of backoffDelays) assert.ok(delay <= 600);
  });

  it('resets crash backoff after healthy connected uptime', async (t) => {
    const dir = tempDir();
    const backoffDelays = captureCrashDelays(t);
    const { mockBin, startsFile } = writeCrashBridge(dir, { delays: [25, 25, 180], stayFrom: 4 });
    const runFile = path.join(dir, 'run.txt');
    let fakeNow = 1_000_000;
    const transport = createWhatsmeowTransport({
      env: { WA_BRIDGE_CRASH_BACKOFF_MAX_MS: '600' },
      cursorPath: path.join(dir, 'cursor.json'),
      binPath: process.execPath,
      binArgs: [mockBin],
      timeoutMs: 4000,
      reconnectBaseMs: 10,
      crashBackoffBaseMs: 30,
      crashResetMs: 100,
      now: () => fakeNow,
    });
    transport.on('ready', () => {
      if (Number(fs.readFileSync(runFile, 'utf8')) === 3) fakeNow += 200;
    });
    t.after(async () => {
      await transport.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    await transport.initialize();
    await waitFor(() => {
      if (!fs.existsSync(startsFile)) return false;
      return fs.readFileSync(startsFile, 'utf8').trim().split('\n').filter(Boolean).length >= 4;
    }, 6000);
    assert.deepEqual(backoffDelays.slice(0, 3), [30, 60, 30]);
  });
});
