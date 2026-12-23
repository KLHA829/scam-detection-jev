'use strict';

const { createServer } = require('node:http');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createCantoTtsClient } = require('./canto-tts-client');

test('the Cantonese TTS client is disabled by default and rejects non-port URLs', () => {
  assert.equal(createCantoTtsClient({}), null);
  assert.equal(createCantoTtsClient({ OPERATOR_TTS_ENABLED: '0' }), null);
  assert.throws(() => createCantoTtsClient({
    OPERATOR_TTS_ENABLED: '1',
    OPERATOR_TTS_PORT: '1@192.0.2.1',
  }), /invalid OPERATOR_TTS_PORT/);
});

test('the client defaults to port 8768 and a 60-second timeout and accepts an override', async (t) => {
  const timeout = t.mock.method(AbortSignal, 'timeout', () => new AbortController().signal);
  const urls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    urls.push(String(url));
    return new Response(null, { status: 503 });
  });
  const env = { OPERATOR_TTS_ENABLED: '1' };
  for (const config of [env, { ...env, OPERATOR_TTS_TIMEOUT_MS: '1234' }]) {
    await assert.rejects(createCantoTtsClient(config).synthesize('你好'), /HTTP 503/);
  }
  assert.deepEqual(urls, [
    'http://127.0.0.1:8768/v1/synthesize',
    'http://127.0.0.1:8768/v1/synthesize',
  ]);
  assert.deepEqual(timeout.mock.calls.map(({ arguments: args }) => args[0]), [60000, 1234]);
});

test('the client posts to a loopback stub and requires a successful WAV response', async (t) => {
  const wav = Buffer.alloc(46);
  wav.write('RIFF', 0);
  wav.write('WAVE', 8);
  const received = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { text } = JSON.parse(Buffer.concat(chunks));
    received.push([req.method, req.url, text]);
    if (text === 'busy') return res.writeHead(503).end('private worker detail');
    if (text === 'redirect') return res.writeHead(302, { location: '/other' }).end();
    res.writeHead(200, { 'content-type': 'audio/wav' });
    return res.end(text === 'invalid' ? 'not a wave' : wav);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const client = createCantoTtsClient({
    OPERATOR_TTS_ENABLED: '1',
    OPERATOR_TTS_PORT: String(server.address().port),
  });
  assert.deepEqual(await client.synthesize('你好'), wav);
  await assert.rejects(client.synthesize('busy'), /^Error: Cantonese TTS HTTP 503: expected WAV audio$/);
  await assert.rejects(client.synthesize('invalid'), /invalid WAV audio/);
  await assert.rejects(client.synthesize('redirect'), /fetch failed/);
  assert.deepEqual(received[0], ['POST', '/v1/synthesize', '你好']);
  assert.equal(received.length, 4);
});
