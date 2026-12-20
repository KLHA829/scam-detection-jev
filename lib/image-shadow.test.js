'use strict';

const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createImageShadow, parseTable, matchTable } = require('./image-shadow');
const { IMAGE_VERSION } = require('./image-candidates');

const q = { version: IMAGE_VERSION, sha256: '11'.repeat(32), pdq: '00'.repeat(32), quality: 60, width: 320, height: 240 };
const now = Date.UTC(2026, 11, 20);
const today = Math.floor(now / 86400000);
const header = { format: 'SIHDB001', fingerprint: IMAGE_VERSION, snapshot: 8, revision: 10, valid_until: 4102444800, count: 1 };

function row(id, distance, { campaign = id, tier = 1, expires = 100000, width = 320 } = {}) {
  const record = Buffer.alloc(80);
  record.fill(id, 0, 32);
  for (let i = 0; i < distance; i += 1) record[32 + (i >>> 3)] |= 1 << (i & 7);
  record.writeUInt32BE(campaign, 64);
  record.writeUInt16BE(width, 68);
  record.writeUInt16BE(240, 70);
  record[72] = tier;
  record[73] = 60;
  record.writeUInt32BE(tier === 3 ? 0 : expires, 76);
  return record;
}

function frame(body = row(1, 15), h = header) {
  return Buffer.concat([Buffer.from(`${JSON.stringify(h)}\n`), body]);
}

it('matches the SIHDB001 decision boundaries, including ties, suppression and exact file priority', async () => {
  const compare = (...rows) => matchTable(Buffer.concat(rows), q, now);
  const exact = row(17, 0);
  const allow = row(18, 28, { tier: 3 });
  assert.deepEqual(await compare(row(1, 15)), { status: 'high', tier: 'curated', distance: 15 });
  assert.deepEqual(await compare(row(1, 16, { tier: 2 })), { status: 'near', tier: 'feed', distance: 16 });
  assert.equal((await compare(row(1, 24))).status, 'near');
  assert.equal((await compare(row(1, 25))).status, 'no_match');
  assert.equal((await compare(row(1, 15), row(2, 22))).status, 'abstain');
  assert.equal((await compare(row(1, 15), row(2, 15))).status, 'abstain');
  assert.equal((await compare(row(1, 15), row(2, 23))).status, 'high');
  assert.equal((await compare(row(1, 22), row(2, 15, { campaign: 1 }))).status, 'high');
  assert.equal((await compare(row(1, 15, { width: 352 }))).status, 'high');
  assert.equal((await compare(row(1, 15, { width: 353 }))).status, 'near');
  assert.equal((await compare(row(17, 0, { expires: today }))).status, 'no_match');
  assert.equal((await compare(row(1, 15), exact, allow)).status, 'abstain');
  assert.equal((await compare(row(1, 15), allow)).status, 'abstain');
  assert.equal((await compare(row(1, 15), row(2, 29, { tier: 3 }))).status, 'high');
  assert.deepEqual(await compare(row(1, 3), exact, row(18, 8)), { status: 'exact_verified', tier: 'curated', distance: 0 });
  assert.equal((await matchTable(row(1, 0), { ...q, quality: 49 }, now)).status, 'low_quality');
  assert.equal((await compare(row(1, 256), row(2, 254))).status, 'no_match');
  assert.equal((await compare(...Array.from({ length: 4097 }, () => row(1, 1)))).status, 'high');
});

it('validates local stream versions, counts, framing and validity metadata', () => {
  assert.deepEqual(parseTable(frame()).rows, row(1, 15));
  assert.throws(() => parseTable(Buffer.alloc(0)));
  for (const change of [{ count: 2 }, { count: '1' }, { snapshot: 0 }, { format: 'other' },
    { fingerprint: 'new' }, { revision: 0 }, { valid_until: null }]) {
    assert.throws(() => parseTable(frame(row(1, 5), { ...header, ...change })));
  }
});

it('keeps optimized popcount and runner-up pruning equivalent across all 257 distances', async () => {
  const arbitrary = Buffer.from('a6bb94c51f7f338464d78d7780c93bbbb9d9264f9c725e356d1dfcc4dbd74dce', 'hex');
  const query = { ...q, pdq: arbitrary.toString('hex') };
  for (let d = 0; d <= 256; d += 1) {
    const record = row(1, 0);
    arbitrary.copy(record, 32);
    for (let bit = 0; bit < d; bit += 1) {
      const position = (bit * 83 + 13) % 256;
      record[32 + (position >>> 3)] ^= 1 << (position & 7);
    }
    const table = parseTable(frame(record, { ...header, revision: d + 1 }));
    const result = await matchTable(table.rows, query, now);
    assert.equal(result.status, d <= 15 ? 'high' : d <= 24 ? 'near' : 'no_match');
    if (d <= 24) assert.equal(result.distance, d);
  }
  assert.equal((await matchTable(Buffer.concat([row(1, 24), row(2, 31)]), q, now)).status, 'abstain');
  assert.equal((await matchTable(Buffer.concat([row(1, 24), row(2, 32)]), q, now)).status, 'near');
});

function settings(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-shadow-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const key = path.join(dir, 'release.pub');
  const state = path.join(dir, 'state.json');
  fs.writeFileSync(key, 'fixture');
  fs.writeFileSync(state, 'fixture');
  return { state, env: {
    IMAGE_HASH_MODE: 'shadow', IMAGE_HASH_STORE: dir, IMAGE_HASH_PUBKEY: key,
    IMAGE_HASH_BIN: process.execPath, LLM_REVIEW_COOLDOWN_MS: '600000',
  } };
}

it('invalidates the local table on control changes and drops results crossing a refresh or account switch', async t => {
  const { state, env } = settings(t);
  const metrics = [];
  let loads = 0;
  let calls = 0;
  const observe = createImageShadow(env, {
    load: async () => { loads += 1; return frame(); },
    report: m => metrics.push(m),
  });
  const hash = async () => { calls += 1; return { ...q, caption: 'PRIVATE' }; };
  const current = () => true;
  await observe(hash, current, () => Date.now());
  assert.equal(loads, 0);
  await observe(hash, current, () => null);
  assert.deepEqual(metrics, [{ snapshot: 8, revision: 10, status: 'high', tier: 'curated', distance: 15 }]);
  await observe(hash, () => false, () => null);
  assert.equal(calls, 1);
  await observe(async () => {
    fs.appendFileSync(state, 'changed');
    await observe(hash, current, () => null);
    return q;
  }, current, () => null);
  assert.equal(metrics.length, 1);
  assert.equal(loads, 1);
  await observe(hash, current, () => null);
  assert.equal(loads, 2);
  assert.equal(calls, 2);
  fs.unlinkSync(state);
  await observe(hash, current, () => null);
  assert.equal(calls, 2);
  assert.deepEqual(metrics.at(-1), { status: 'unavailable' });
  assert.doesNotMatch(JSON.stringify(metrics), /PRIVATE|[a-f0-9]{64}/);
});

it('does not request media without a valid snapshot or when matching is off', async t => {
  const { env } = settings(t);
  assert.equal(createImageShadow({}), null);
  assert.equal(createImageShadow({ IMAGE_HASH_MODE: 'shadow' }), null);
  let calls = 0;
  for (const value of [Buffer.alloc(0), frame(row(1, 0), { ...header, valid_until: 1 }), frame(Buffer.alloc(0), { ...header, count: 0 })]) {
    const observe = createImageShadow(env, { load: async () => value });
    await observe(async () => { calls += 1; return q; }, () => true, () => null);
  }
  assert.equal(calls, 0);
});

it('honors cooldown that starts during verification or media retrieval, even on failure', async t => {
  const { env } = settings(t);
  for (const start of ['verify', 'hash', 'error']) {
    const metrics = [];
    let last;
    let calls = 0;
    const observe = createImageShadow(env, {
      load: async () => {
        if (start === 'verify') last = Date.now();
        return frame();
      },
      report: m => metrics.push(m),
    });
    await observe(async () => {
      calls++;
      last = Date.now();
      if (start === 'error') throw new Error('unavailable');
      return q;
    }, () => true, () => last);
    assert.equal(calls, start === 'verify' ? 0 : 1);
    assert.deepEqual(metrics, []);
  }
});

it('coalesces identical deliveries without losing the image hint or ignoring an edit', async t => {
  const { createMockTransport, makeMockMessage } = require('../test/support/mock-transport');
  const calls = [];
  const current = [];
  t.mock.method(require('./image-shadow'), 'createImageShadow', () => async (hash, valid) => {
    current.push(valid);
    await hash();
  });
  const { attachHandlers } = require('../whatsapp-bot');
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  const transport = createMockTransport({
    hashImage: async (...args) => { calls.push(args); await hold; return q; },
  });
  attachHandlers(transport, { env: { LLM_REVIEW_ENABLED: 'false' } });
  const msg = makeMockMessage({ type: 'image', hasImage: true });
  const deliver = m => transport.emit('message', m);
  await Promise.all([deliver(msg), deliver({ ...msg, hasImage: false })]);
  assert.deepEqual(calls, [[msg.id, msg.from, 'shadow']]);
  assert.equal(current[0](), true);
  await transport.emit('message_edit', { ...msg }, 'updated', '');
  assert.equal(current[0](), false);
  release();
  const next = { ...msg, id: 'edited-before-download' };
  await Promise.all([deliver(next), transport.emit('message_edit', { ...next }, 'changed', '')]);
  assert.equal(calls.length, 1);
});
