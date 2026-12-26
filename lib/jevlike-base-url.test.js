'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createMaskClient, JevlikeClient, resolveMaskUrl } = require('./clients/jevlike-client');
const { processIncomingMessage } = require('./pipeline/handle-incoming');

test('createMaskClient always builds a JevlikeClient', () => {
  const client = createMaskClient({}, { fetchImpl: async () => {} });
  assert.equal(client instanceof JevlikeClient, true);
});

test('JevlikeClient trims leading and trailing spaces from JEVLIKE_API_KEY', async () => {
  const seen = [];
  const fetchImpl = async (_url, init) => {
    seen.push(init.headers.authorization ?? null);
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ messages: [{ spans: [] }] }),
    };
  };

  for (const raw of [' secret ', ' secret', 'secret ', '\tsecret\t']) {
    const client = createMaskClient({ JEVLIKE_API_KEY: raw }, { fetchImpl });
    assert.equal(client.apiKey, 'secret');
    await client.maskMessages(['hi']);
  }
  assert.deepEqual(seen, ['Bearer secret', 'Bearer secret', 'Bearer secret', 'Bearer secret']);

  seen.length = 0;
  const blank = new JevlikeClient({ apiKey: '   ', fetchImpl });
  assert.equal(blank.apiKey, '');
  await blank.maskMessages(['hi']);
  assert.deepEqual(seen, [null]);
});

test('full mask endpoint reaches review through the real inbound handler', async (t) => {
  const paths = [];
  let reviews = 0;
  const server = http.createServer(async (req, res) => {
    paths.push(req.url);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/mask') {
      res.end(JSON.stringify({ messages: body.messages.map(() => ({ spans: [] })) }));
    } else if (req.url === '/v1/chat/completions') {
      reviews += 1;
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ action: 'no_action', confidence: 0.99, reason: 'benign' }) } }] }));
    } else {
      res.writeHead(404);
      res.end(JSON.stringify({ error: 'not found' }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const suffix of ['/v1/mask', '/v1/mask/', '/v1/score', '/score', '/predict']) {
    const env = { JEVLIKE_BASE_URL: base + suffix, LLM_REVIEW_ENABLED: 'true', LLM_REVIEW_COOLDOWN_MS: '0' };
    const result = await processIncomingMessage({
      body: '今晚飲茶？', chatId: '85291234567@c.us', type: 'chat', savedContact: true,
    }, {
      env, maskClient: createMaskClient(env),
      llmReview: { enabled: true, apiUrl: base + '/v1/chat/completions' },
    });
    console.log(JSON.stringify({ configuredPath: suffix, paths: paths.map(String), reviews, skipped: result.llmTrigger.skipped || null, action: result.decision.action }));
    assert.equal(result.llmTrigger.skipped, null);
    assert.equal(result.llmReview.ok, true);
  }
  assert.equal(reviews, 5);
});

test('endpoint resolution normalizes mask base URLs', () => {
  const base = 'http://127.0.0.1:8765/prefix';
  for (const suffix of ['', '/', '///', '/v1', '/v1/', '/v1/mask', '/v1/mask/', '/v1/mask///']) {
    assert.equal(resolveMaskUrl(base + suffix), base + '/v1/mask');
  }
  for (const suffix of ['/v1/score', '/score', '/predict']) {
    for (const trailing of ['', '/', '///']) {
      assert.equal(resolveMaskUrl(base + suffix + trailing), base + '/v1/mask');
    }
  }
  for (const empty of ['', undefined, null]) {
    assert.equal(resolveMaskUrl(empty), 'http://127.0.0.1:8766/v1/mask');
  }
  assert.equal(resolveMaskUrl('http://127.0.0.1:8765/v1'), 'http://127.0.0.1:8765/v1/mask');
  assert.equal(resolveMaskUrl('http://127.0.0.1:8765/v1/'), 'http://127.0.0.1:8765/v1/mask');
});

test('health checks GET /health with auth and requires ok and pii_mask', async () => {
  const { resolveHealthUrl } = require('./clients/jevlike-client');
  assert.equal(resolveHealthUrl('http://127.0.0.1:8766'), 'http://127.0.0.1:8766/health');
  assert.equal(resolveHealthUrl('http://127.0.0.1:8766/v1/mask'), 'http://127.0.0.1:8766/health');
  assert.equal(resolveHealthUrl('http://127.0.0.1:8766/v1/'), 'http://127.0.0.1:8766/health');

  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, method: init.method, auth: init.headers.authorization ?? null, body: init.body });
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, pii_mask: true }) };
  };
  const client = createMaskClient({ JEVLIKE_API_KEY: ' secret ' }, { fetchImpl });
  const health = await client.health();
  assert.deepEqual(health, { ok: true, pii_mask: true });
  assert.deepEqual(seen, [
    { url: 'http://127.0.0.1:8766/health', method: 'GET', auth: 'Bearer secret', body: undefined },
  ]);

  for (const [label, res] of [
    ['missing pii_mask', { ok: true }],
    ['pii_mask false', { ok: true, pii_mask: false }],
    ['not ok', { ok: false, pii_mask: true }],
  ]) {
    const badClient = createMaskClient({}, {
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(res) }),
    });
    await assert.rejects(badClient.health(), /jevlike HTTP 200/, label);
  }
  const down = createMaskClient({}, {
    fetchImpl: async () => ({ ok: false, status: 503, text: async () => '{"ok":false}' }),
  });
  await assert.rejects(down.health(), (err) => err.status === 503);
});
