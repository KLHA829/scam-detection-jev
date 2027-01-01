'use strict';

/**
 * Differential fuzz test: the linear URL scan must return exactly what the
 * simple quadratic reference returns. A missed host here is a blocklist bypass.
 *
 * Search longer or replay a failure:
 *   URL_FUZZ_CASES=100000 URL_FUZZ_SEED=7 npm test -- lib/url-scan-fuzz.test.js
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  RUN_INDEX_DEPS,
  URL_STOP,
  extractUrlCandidatesFromNormalized,
} = require('./core/url-extract');
const { matchObviousScam } = require('./pipeline/link-rules');
const { createReferenceScan } = require('../test/support/url-scan-reference');

const CASES = Number(process.env.URL_FUZZ_CASES || 2000);
const SEED = Number(process.env.URL_FUZZ_SEED || 1);

// Link-shaped pieces reach the host and port rules far more often than
// independent random characters do.
const STARTS = ['https://', 'http:/', 'https:\\\\', 'www.', '@', 'help@', 'user@', '', '', ''];
const HOSTS = [
  'a.com', 'b.co', 'www.a.com', 'evil.example', 'hutong.biz', '0.om', 'пример.рф', 'a.한국', '公司.cn',
  'xn--fiqs8s.cn', '[::1]', '65536', 'x', 'com', '中', '文', 'é', 'a.coé',
];
const GLUE = [
  '', ':', ':80', ':80,', ':65536', ':99999', '/', '?', '#', '|', ',', '.', '..', '...', ';', '!',
  '(', ')', '[', ']', '-', '_', '~', '&', '=', '^', '*', '%', '%65', '%2e', '%zz',
  '…', '”', '—', '·', '。', ' ', '\n', '>', '"',
];

// The scan only builds its index for runs over 256 characters, and gives up
// early on some over 512, so each case also runs inside longer text.
const FILLER = 'x'.repeat(260);
const CONTEXTS = {
  alone: (text) => text,
  'before filler': (text) => `${text}|${FILLER}`,
  'after filler': (text) => `${FILLER}|${text}`,
  'inside a long run': (text) => `${FILLER}|${text}|${FILLER}${FILLER}`,
};

const referenceScan = createReferenceScan({ urlStop: URL_STOP, deps: RUN_INDEX_DEPS });

/** xorshift32: a fixed seed replays the same cases on every platform. */
function createRandom(seed) {
  let state = seed | 0 || 1;
  return (limit) => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % limit;
  };
}

function randomTokens(random) {
  const pick = (pieces) => pieces[random(pieces.length)];
  const tokens = [];
  for (let links = 1 + random(5); links > 0; links -= 1) {
    tokens.push(pick(STARTS), pick(HOSTS), pick(GLUE));
    if (random(3) === 0) tokens.push(pick(GLUE));
  }
  return tokens;
}

function scan(extract, body) {
  const unparsedTails = [];
  const candidates = extract(body, unparsedTails)
    .map(({ url, bare, email, start, end, rawEnd }) => ({ href: url.href, bare, email, start, end, rawEnd }));
  return { candidates, unparsedTails };
}

const scanFast = (body) =>
  scan((text, tails) => extractUrlCandidatesFromNormalized(text, false, tails), body);
const scanReference = (body) => scan(referenceScan, body);
const differs = (body) => JSON.stringify(scanFast(body)) !== JSON.stringify(scanReference(body));

/** Drop tokens one at a time while the mismatch remains. */
function shrink(tokens, wrap) {
  let current = tokens;
  for (let i = 0; i < current.length;) {
    const shorter = current.toSpliced(i, 1);
    if (differs(wrap(shorter.join('')))) current = shorter;
    else i += 1;
  }
  return current.join('');
}

describe('linear URL scan matches the reference scan', () => {
  it(`agrees on ${CASES} random messages in every context (seed ${SEED})`, () => {
    const random = createRandom(SEED);
    for (let i = 0; i < CASES; i += 1) {
      const tokens = randomTokens(random);
      for (const [context, wrap] of Object.entries(CONTEXTS)) {
        if (!differs(wrap(tokens.join('')))) continue;
        const text = shrink(tokens, wrap);
        assert.deepEqual(
          scanFast(wrap(text)),
          scanReference(wrap(text)),
          `seed ${SEED}, case ${i}, ${context}: ${JSON.stringify(text)}`,
        );
      }
    }
  });

  for (const text of [
    // Found by this test: the longest host failed and no shorter host was tried.
    'http://hutong.biz..中пример.рф,1',
    'https://evil.coé|b',
    'https://evil.coé,hello',
    'https://evil.coé..x',
    'www.leé]',
    'www.a.com:80,a.coé;',
    'https://公司.cn..%65536*http:/文',
    // #429
    'www.a.com:0.om:65536.hutong.biz',
    'www.a.com:0.om:65536.a.com:99999.hutong.biz',
  ]) {
    it(`agrees on ${text}`, () => {
      for (const wrap of Object.values(CONTEXTS)) {
        assert.deepEqual(scanFast(wrap(text)), scanReference(wrap(text)));
      }
    });
  }

  it('flags a blocklisted host followed by dots and CJK in a long run', () => {
    const text = 'http://hutong.biz..中пример.рф,1';
    for (const wrap of Object.values(CONTEXTS)) {
      assert.equal(matchObviousScam(wrap(text)).id, 'malicious_host');
    }
  });
});
