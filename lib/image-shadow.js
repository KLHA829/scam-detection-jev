// @ts-check
'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { setImmediate: yieldToBot } = require('node:timers/promises');
const { IMAGE_VERSION, fingerprint } = require('./image-candidates');
const { llmReviewCooldownMs } = require('./llm-review-cooldown');
const log = require('./log');

const run = promisify(execFile);
const ROW_BYTES = 80;
const WORDS_PER_ROW = ROW_BYTES / 4;
const MAX_ROWS = 250000;
const HEADER_LIMIT = 1024;

// The Go verifier authenticates the signed data, applies withdrawals and
// emits SIHDB001 rows in SHA-256 order. Never load an unsigned file directly.
async function verifiedExport(bin, key, store) {
  const { stdout } = await run(bin, ['export', '-key', key, '-store', store], {
    encoding: 'buffer',
    timeout: 10000,
    maxBuffer: HEADER_LIMIT + MAX_ROWS * ROW_BYTES,
    windowsHide: true,
    env: { GOMEMLIMIT: '192MiB', GOMAXPROCS: '1' },
  });
  return stdout;
}

/** @param {Buffer} raw */
function parseTable(raw) {
  const split = raw.subarray(0, HEADER_LIMIT).indexOf(10);
  if (split < 1) throw new Error('Missing image table header');
  const h = JSON.parse(raw.toString('utf8', 0, split));
  const rows = raw.subarray(split + 1);
  if (h.format !== 'SIHDB001' || h.fingerprint !== IMAGE_VERSION ||
      ![h.snapshot, h.revision, h.valid_until].every(n => Number.isSafeInteger(n) && n > 0) ||
      !Number.isSafeInteger(h.count) || h.count < 0 || h.count > MAX_ROWS ||
      rows.length !== h.count * ROW_BYTES) throw new Error('Invalid image table');
  // The JSON header has variable length. Align once per reload so a scan
  // can use native 32-bit views rather than 16 readUInt32BE calls per row.
  const aligned = rows.byteOffset % 4 === 0 ? rows : Buffer.from(rows);
  return { rows: aligned, snapshot: Number(h.snapshot), revision: Number(h.revision), until: Number(h.valid_until) };
}

function popcount(n) {
  n -= (n >>> 1) & 0x55555555;
  n = (n & 0x33333333) + ((n >>> 2) & 0x33333333);
  return Math.imul((n + (n >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

/** @param {Buffer} rows @param {Buffer} sha */
function exactOffset(rows, sha) {
  let lo = 0;
  let hi = rows.length / ROW_BYTES;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const offset = mid * ROW_BYTES;
    const cmp = sha.compare(rows, offset, offset + 32);
    if (cmp === 0) return offset;
    if (cmp < 0) hi = mid;
    else lo = mid + 1;
  }
  return -1;
}

/** @param {Buffer} rows @param {unknown} input @param {number} now */
async function matchTable(rows, input, now) {
  const q = fingerprint(input);
  const exact = exactOffset(rows, Buffer.from(q.sha256, 'hex'));
  const words = new Uint32Array(rows.buffer, rows.byteOffset, rows.length / 4);
  const pdq = new Uint32Array(8);
  new Uint8Array(pdq.buffer).set(Buffer.from(q.pdq, 'hex'));
  const today = Math.floor(now / 86400000);
  let best = 257;
  let second = 257;
  let closest = -1;
  let campaign = 0;
  let exactTier = 0;
  for (let offset = 0; offset < rows.length; offset += ROW_BYTES) {
    if (offset && offset % (4096 * ROW_BYTES) === 0) await yieldToBot();
    const tier = rows[offset + 72];
    if (tier !== 3 && today >= rows.readUInt32BE(offset + 76)) continue;
    if (exact === offset && tier !== 3) exactTier = tier;
    let distance = 0;
    const base = offset / ROW_BYTES * WORDS_PER_ROW + 8;
    // After 31 differing bits even a runner-up cannot change the result
    // (near <= 24, ambiguity gap < 8, suppression <= 28).
    for (let i = 0; i < 8 && distance <= 31; i += 1) {
      distance += popcount(pdq[i] ^ words[base + i]);
    }
    if (tier === 3) {
      if (exact === offset || distance <= 28) return { status: 'abstain' };
      continue;
    }
    if (distance > 31) continue;
    const group = rows.readUInt32BE(offset + 64);
    if (distance < best) {
      if (group !== campaign) second = best;
      best = distance;
      closest = offset;
      campaign = group;
    } else if (group !== campaign) {
      second = Math.min(second, distance);
    }
  }
  if (exactTier) return { status: 'exact_verified', tier: exactTier === 1 ? 'curated' : 'feed', distance: 0 };
  if (q.quality < 50) return { status: 'low_quality' };
  if (best > 24) return { status: 'no_match' };
  if (second - best < 8) return { status: 'abstain' };
  const a = q.width * rows.readUInt16BE(closest + 70);
  const b = q.height * rows.readUInt16BE(closest + 68);
  const high = best <= 15 && Math.max(a, b) * 10 <= Math.min(a, b) * 11;
  return { status: high ? 'high' : 'near', tier: rows[closest + 72] === 1 ? 'curated' : 'feed', distance: best };
}

async function stamp(filename) {
  const { dev, ino, size, ctimeNs, mtimeNs } = await fs.stat(filename, { bigint: true });
  return [dev, ino, size, ctimeNs, mtimeNs].join(':');
}

/**
 * This observer can request a hash and emit fixed local metrics, but has
 * no policy, LLM, review-queue or WhatsApp-write capability. A slow image
 * never holds a chat lock or the SSE cursor; overlapping work is dropped.
 * @param {NodeJS.ProcessEnv} env
 * @param {{load?: typeof verifiedExport, report?: (metric:object)=>void}} [deps]
 */
function createImageShadow(env, { load = verifiedExport, report = m => log.scan('image shadow', m) } = {}) {
  if (env.IMAGE_HASH_MODE !== 'shadow') return null;
  const bin = env.IMAGE_HASH_BIN || '';
  const key = env.IMAGE_HASH_PUBKEY || '';
  const store = env.IMAGE_HASH_STORE || '';
  if (![bin, key, store].every(p => path.isAbsolute(p))) {
    log.warn('image shadow disabled: absolute CLI, public key and store paths required');
    return null;
  }
  const state = path.join(store, 'state.json');
  const identity = async () => `${await stamp(state)}:${await stamp(key)}:${await stamp(bin)}`;
  /** @type {ReturnType<typeof parseTable>|null} */
  let cached = null;
  let generation = '';
  let busy = false;

  /** @param {() => Promise<unknown>} hash @param {() => boolean} current @param {() => number|null|undefined} lastReview */
  return async function observe(hash, current, lastReview) {
    if (busy) return;
    const eligible = () => {
      try {
        if (!current()) return false;
        const last = lastReview();
        return last == null || Date.now() - last >= llmReviewCooldownMs(env);
      } catch {
        return false;
      }
    };
    busy = true;
    try {
      if (!eligible()) return;
      const start = await identity();
      if (!cached || start !== generation) {
        cached = parseTable(await load(bin, key, store));
        generation = start;
      }
      if (start !== await identity() || cached.until <= Date.now() / 1000 || !cached.rows.length || !eligible()) return;
      const image = await hash();
      if (!eligible()) return;
      const started = Date.now();
      const result = await matchTable(cached.rows, image, started);
      if (start === await identity() && eligible() && cached.until > Date.now() / 1000 &&
          Math.floor(started / 86400000) === Math.floor(Date.now() / 86400000)) {
        report({ snapshot: cached.snapshot, revision: cached.revision, ...result });
      }
    } catch {
      cached = null;
      if (eligible()) report({ status: 'unavailable' });
    } finally {
      busy = false;
    }
  };
}

module.exports = { createImageShadow, matchTable, parseTable };
