'use strict';

const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { handleSelfMessage } = require('./operator-handlers');
const { IMAGE_VERSION, fingerprint } = require('./image-candidates');

const image = {
  version: IMAGE_VERSION, sha256: '37'.repeat(32), pdq: 'a3'.repeat(32),
  quality: 70, width: 400, height: 300,
};

function harness(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-inbox-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sent = [];
  const requests = [];
  const owner = 'OWNER_PRIVATE@c.us';
  const msg = {
    fromMe: true, type: 'chat', body: '收錄詐騙圖', hasQuotedMsg: true, canCollectImage: true,
    getChat: async () => ({ id: owner }),
    getQuotedMessageId: async () => 'PRIVATE_QUOTED_ID',
  };
  const deps = {
    operator: {}, pacer: { exclusive: async fn => fn() },
    env: { IMAGE_HASH_COLLECT: '1', IMAGE_HASH_INBOX: dir },
    transport: {
      getSelfWid: () => owner,
      isSelfChatId: async id => id === owner,
      hashImage: async (...args) => {
        requests.push(args);
        return { ...image, chatId: owner, caption: 'PRIVATE', mediaKey: 'PRIVATE', filename: 'PRIVATE' };
      },
      sendText: async (id, text) => sent.push({ id, text }),
    },
  };
  return { dir, msg, deps, requests, sent, owner, run: overrides => handleSelfMessage({ ...msg, ...overrides }, deps) };
}

it('collects only an explicitly selected self-chat image, without raw data, identifiers or automatic publication', async t => {
  const h = harness(t);
  await h.run();
  assert.deepEqual(h.requests, [['PRIVATE_QUOTED_ID', h.owner, 'collect']]);
  const [partition] = fs.readdirSync(h.dir);
  const folder = path.join(h.dir, partition);
  const [file] = fs.readdirSync(folder);
  assert.match(file, /\.candidate\.json$/);
  const full = path.join(folder, file);
  const body = fs.readFileSync(full, 'utf8');
  assert.equal(body, `${JSON.stringify({ label: 'reported_scam', image })}\n`);
  assert.doesNotMatch(body + full, /PRIVATE/);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(folder).mode & 0o077, 0);
    assert.equal(fs.statSync(full).mode & 0o077, 0);
  }
  assert.equal(h.sent[0].id, h.owner);
  assert.match(h.sent[0].text, /未上傳/);
  assert.doesNotMatch(h.sent[0].text, /PRIVATE|[0-9a-f]{20}/);
  await h.run({ body: '收錄正常圖' });
  assert.match(h.sent[1].text, /已有/);
  assert.equal(fs.readFileSync(full, 'utf8'), body);
});

it('supports separately labelled benign samples', async t => {
  const h = harness(t);
  await h.run({ body: '收錄正常圖' });
  const [partition] = fs.readdirSync(h.dir);
  const file = path.join(h.dir, partition, `${image.sha256}.candidate.json`);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), { label: 'benign', image });
});

it('never interprets a forwarded message, caption, other chat or non-owner message as permission', async t => {
  const h = harness(t);
  for (const override of [
    { isForwarded: true }, { fromMe: false }, { fromMe: undefined },
    { canCollectImage: false }, { canCollectImage: undefined },
    { type: 'image' }, { type: 'document' }, { type: 'buttons' },
    { body: '收錄詐騙圖 abc' }, { getChat: async () => ({ id: 'other@c.us' }) },
  ]) await h.run(override);
  assert.deepEqual(h.sent, []);
  await h.run({ hasQuotedMsg: false });
  assert.match(h.sent[0].text, /引用/);
  h.deps.env.IMAGE_HASH_COLLECT = '0';
  await h.run();
  assert.deepEqual(h.requests, []);
  assert.deepEqual(fs.readdirSync(h.dir), []);
});

it('drops late results when the session changes and sends no late acknowledgement', async t => {
  const h = harness(t);
  let current = true;
  h.deps.isCurrent = () => current;
  h.deps.transport.hashImage = async () => { current = false; return image; };
  await h.run();
  assert.deepEqual(fs.readdirSync(h.dir), []);
  assert.deepEqual(h.sent, []);
  current = true;
  h.deps.transport.hashImage = async () => ({ ...image, quality: 49 });
  h.deps.pacer.exclusive = async (fn) => { current = false; return fn(); };
  await h.run();
  assert.deepEqual(h.sent, []);
});

it('refuses unsupported, missing or low-quality responses without leaking errors to a chat', async t => {
  const h = harness(t);
  h.deps.transport.hashImage = async () => { throw new Error('PRIVATE'); };
  await h.run();
  assert.match(h.sent[0].text, /未能/);
  assert.doesNotMatch(h.sent[0].text, /PRIVATE/);
  h.deps.transport.hashImage = async () => ({ ...image, quality: 49 });
  await h.run();
  assert.match(h.sent[1].text, /特徵/);
  h.deps.env.IMAGE_HASH_INBOX = 'relative';
  await h.run();
  assert.match(h.sent[2].text, /未設定/);
  assert.deepEqual(fs.readdirSync(h.dir), []);
  for (const bad of [{ version: 'other' }, { sha256: '0'.repeat(64) }, { pdq: 'bad' },
    { quality: 101 }, { quality: 0.5 }, { height: 159 }, { width: 4097 }]) {
    assert.throws(() => fingerprint({ ...image, ...bad }));
  }
});
