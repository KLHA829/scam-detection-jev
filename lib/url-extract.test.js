'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  COMMON_TLDS,
  extractUrlCandidates,
  extractUrlCandidatesFromNormalized,
  extractUrls,
  nfkcWithOffsetMap,
  replaceIdeographicDots,
} = require('./core/url-extract');
const { matchLinkScam, matchObviousScam } = require('./pipeline/link-rules');
const { maskOneForLlm } = require('./pipeline/context-llm');

const SEGMENTER = new Intl.Segmenter('en', { granularity: 'grapheme' });

function referenceNfkcWithOffsetMap(raw) {
  const chunks = [];
  for (const { segment, index } of SEGMENTER.segment(raw)) {
    const segEnd = index + segment.length;
    const segNfkc = segment.normalize('NFKC');
    const prev = chunks[chunks.length - 1];
    if (prev) {
      const combined = (prev.raw + segment).normalize('NFKC');
      if (combined !== prev.nfkc + segNfkc) {
        prev.raw += segment;
        prev.end = segEnd;
        prev.nfkc = combined;
        continue;
      }
    }
    chunks.push({ start: index, end: segEnd, raw: segment, nfkc: segNfkc });
  }
  let nfkc = '';
  const mapStart = [];
  const mapEnd = [];
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.nfkc.length; i += 1) {
      mapStart.push(chunk.start);
      mapEnd.push(chunk.end);
    }
    nfkc += chunk.nfkc;
  }
  return { nfkc, mapStart, mapEnd };
}

const SAMPLES = {
  empty: '',
  ascii: 'Please login at https://example.com/a?b=1 and enter code 123456',
  asciiControls: 'a\x00b\x01c\x08d\te\x0bf\x0cg\x1fh\x7fi',
  crlf: 'line one\r\nline two\rline three\n',
  cjk: '請登入這個網站並輸入密碼驗證碼',
  cjkBoundaries: '\u3400\u4dbf\u9ffe\u9fff',
  compatibilityCjk: '\uf900\uf901\ufa0e\ufaff',
  surrogatePairs: '😀 𠀀 𠮷 😀😀',
  combiningMarks: 'Cafe\u0301 o\u0301 e\u0308 A\u030a',
  hangulJamo: 'ㄱㅏ ㄱㅏㄱ 가각',
  fullwidth: 'ｈｔｔｐｓ：／／ｈｕｔｏｎｇ．ｂｉｚ　１２３４',
  emoji: '👨‍👩‍👧‍👦 👍🏽 🇭🇰 1️⃣',
  mixed: '請登入 https://例子.測試/login?ref=123 😀 Café ｆｕｌｌ 中文。',
};

describe('nfkcWithOffsetMap parity with Intl.Segmenter', () => {
  it('matches the grapheme reference exactly across every category', () => {
    for (const [name, sample] of Object.entries(SAMPLES)) {
      assert.deepEqual(
        nfkcWithOffsetMap(sample),
        referenceNfkcWithOffsetMap(sample),
        `mismatch for ${name}`,
      );
    }
  });

  it('matches the reference across every single code point in the fast-path ranges and boundaries', () => {
    const codes = [
      0x00, 0x01, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1f, 0x20, 0x7e, 0x7f,
      0x80, 0xff, 0x0301, 0x2fff, 0x3400, 0x3401, 0x4dbf, 0x9ffe, 0x9fff,
      0xa000, 0xac00, 0xd7af, 0xf900, 0xfaff, 0xfe30, 0xff01, 0xff61, 0x1f600,
    ];
    for (const code of codes) {
      const sample = `a${String.fromCodePoint(code)}b`;
      assert.deepEqual(
        nfkcWithOffsetMap(sample),
        referenceNfkcWithOffsetMap(sample),
        `mismatch for U+${code.toString(16).toUpperCase()}`,
      );
    }
  });

  it('uses identity offsets only for the ASCII-without-CR-LF and CJK Unified fast path', () => {
    const sample = 'abc\t\u3400\u9fff\x7fXYZ';
    const { nfkc, mapStart, mapEnd } = nfkcWithOffsetMap(sample);
    assert.equal(nfkc, sample);
    assert.deepEqual(mapStart, Array.from(sample, (_, i) => i));
    assert.deepEqual(mapEnd, Array.from(sample, (_, i) => i + 1));
  });

  it('falls back to grapheme segmentation for CR/LF, compatibility ideographs, and non-identity text', () => {
    for (const sample of ['\r\n', 'a\rb', '\uf900', 'ﬁ', 'Cafe\u0301']) {
      assert.deepEqual(nfkcWithOffsetMap(sample), referenceNfkcWithOffsetMap(sample), sample);
    }
  });

  it('matches the reference for non-string inputs by coercing like Intl.Segmenter', () => {
    for (const input of [null, undefined, 0, 123, true, ['a', 'b'], { toString: () => 'Café' }]) {
      assert.deepEqual(
        nfkcWithOffsetMap(input),
        referenceNfkcWithOffsetMap(input),
        `mismatch for ${String(input)}`,
      );
    }
  });

  it('replaceIdeographicDots returns the same string when no ideographic dot is present', () => {
    const plain = 'https://example.com/login';
    assert.equal(replaceIdeographicDots(plain), plain);
    assert.equal(replaceIdeographicDots('https://payme。hsbc/login'), 'https://payme.hsbc/login');
  });

  it('COMMON_TLDS remains an array with the expected members', () => {
    assert.ok(Array.isArray(COMMON_TLDS));
    assert.ok(COMMON_TLDS.includes('com'));
    assert.ok(COMMON_TLDS.includes('quest'));
  });
});

describe('bare Unicode and IDN host extraction', () => {
  it('extracts a bare Cyrillic homoglyph host even when glued to CJK prose', () => {
    for (const text of ['hsbс.com', '睇hsbс.com登入']) {
      const candidates = extractUrlCandidates(text);
      assert.equal(candidates.length, 1, text);
      assert.equal(candidates[0].url.hostname, 'xn--hsb-6ed.com', text);
      assert.equal(matchObviousScam(text).id, 'lookalike_domain', text);
      const masked = maskOneForLlm(text, []);
      assert.equal(masked.includes('hsbс.com'), false, `${text} -> ${masked}`);
    }
  });

  it('extracts non-CJK Unicode TLD bare hosts when glued to CJK prose', () => {
    for (const text of ['пример.рф', '睇пример.рф呀']) {
      const candidates = extractUrlCandidates(text);
      assert.equal(candidates.length, 1, text);
      assert.equal(candidates[0].url.hostname, 'xn--e1afmkfd.xn--p1ai', text);
      const masked = maskOneForLlm(text, []);
      assert.equal(masked.includes('пример.рф'), false, `${text} -> ${masked}`);
    }
    for (const text of ['pаypal.com/login', 'café.fr']) {
      const candidates = extractUrlCandidates(text);
      assert.equal(candidates.length, 1, text);
      assert.equal(maskOneForLlm(text, []).includes('.'), false, text);
    }
  });

  it('extracts bare hosts after CJK labels without absorbing preceding prose', () => {
    const prose = '請登入香港.公司.hutong.biz';
    const hutong = extractUrlCandidates(prose);
    assert.equal(hutong.length, 1);
    assert.equal(hutong[0].url.hostname, 'hutong.biz');
    assert.equal(matchObviousScam(prose).id, 'malicious_host');
    const hutongMasked = maskOneForLlm(prose, []);
    assert.equal(hutongMasked.includes('hutong.biz'), false, hutongMasked);
    assert.equal(hutongMasked.includes('請登入'), true, hutongMasked);

    const glued = '請登入sub.evil.com';
    const gluedCands = extractUrlCandidates(glued);
    assert.equal(gluedCands.length, 1);
    assert.equal(gluedCands[0].url.hostname, 'sub.evil.com');
    const gluedMasked = maskOneForLlm(glued, []);
    assert.equal(gluedMasked.includes('sub.evil.com'), false, gluedMasked);
    assert.equal(gluedMasked.includes('請登入'), true, gluedMasked);

    const evilProse = '睇香港.公司.evil.example';
    const evil = extractUrlCandidates(evilProse);
    assert.equal(evil.length, 1);
    assert.equal(evil[0].url.hostname, 'evil.example');
    const evilMasked = maskOneForLlm(evilProse, []);
    assert.equal(evilMasked.includes('evil.example'), false, evilMasked);
    assert.equal(evilMasked.includes('睇'), true, evilMasked);

    const schemed = extractUrlCandidates('https://香港.公司.hutong.biz');
    assert.equal(schemed.length, 1);
    assert.equal(schemed[0].url.hostname, 'xn--j6w193g.xn--55qx5d.hutong.biz');
    assert.equal(matchObviousScam('https://香港.公司.hutong.biz').id, 'malicious_host');
  });

  it('extracts schemed and www CJK IDNs and strips invalid ports', () => {
    for (const [text, expectedHostname] of [
      ['https://香港滙豐.公司', 'xn--j6w2n434evzl.xn--55qx5d'],
      ['www.香港滙豐.公司', 'www.xn--j6w2n434evzl.xn--55qx5d'],
      ['https://香港.公司:99999', 'xn--j6w193g.xn--55qx5d'],
    ]) {
      const candidates = extractUrlCandidates(text);
      assert.equal(candidates.length, 1, text);
      assert.equal(candidates[0].url.hostname, expectedHostname, text);
      const masked = maskOneForLlm(text, []);
      assert.equal(masked.includes('香港滙豐.公司'), false, `${text} -> ${masked}`);
      assert.equal(masked.includes('香港.公司'), false, `${text} -> ${masked}`);
    }
  });

  it('does not false-match unspaced CJK prose and ordinary dotted text', () => {
    for (const prose of [
      '今日.天氣',
      '1.公司 2.世界 3.中國',
      '我哋.公司',
      '今日.測試',
      '我去.YouTube睇',
      '今日.US報告',
    ]) {
      assert.deepEqual(extractUrlCandidates(prose), [], prose);
      assert.equal(matchObviousScam(prose).hit, false, prose);
    }
  });

  it('normalizes long ideographic-dot runs in linear time', () => {
    const body = 'a。'.repeat(20000);
    const started = process.hrtime.bigint();
    replaceIdeographicDots(body);
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(elapsedMs < 200, `took ${elapsedMs} ms`);
  });

  it('finds the last link in a long glued run without stalling', () => {
    const link = 'https://last-link.example/x';
    for (const unit of [
      'https://a.com|',
      'https://a.com|b.com|',
      'www.a.com|www.b.com|',
      'https://a.com|www.b.com|',
      'https://a.com,中',
      'https://a.com…中',
      'https://a.com:80,中https://b.com,中',
    ]) {
      const body = unit.repeat(Math.floor(64000 / unit.length)) + link;
      const started = process.hrtime.bigint();
      const hosts = extractUrls(body).map((url) => url.hostname);
      const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
      assert.ok(hosts.includes('last-link.example'), unit);
      assert.ok(elapsedMs < 3000, `${unit} took ${elapsedMs} ms`);
    }
  });

  it('reads each host in a long glued run the same as in a short one', () => {
    for (const [body, host] of [
      [`${'www.a.co|'.repeat(30)}http:/a.io,中.cohttp://j.com`, 'a.io'],
      [`${'https://a.com|'.repeat(220)}https://user@www.evil.example/x`, 'www.evil.example'],
      [`${'https://a.com|'.repeat(220)}https://${'|www.a'.repeat(50)}@www.evil.example/x`, 'www.evil.example'],
      [`${'https://a.com|'.repeat(220)}www.x|help@evil.example中文`, 'evil.example'],
    ]) {
      const hosts = extractUrls(body).map((url) => url.hostname);
      assert.ok(hosts.includes(host), hosts.slice(-3).join(' '));
      assert.equal(hosts.some((name) => name.startsWith('a.xn--')), false);
    }
  });

  it('trims a long run of closing brackets without stalling', () => {
    const started = process.hrtime.bigint();
    const urls = extractUrls(`https://a.com/x${']'.repeat(60000)}`);
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    assert.deepEqual(urls.map((url) => url.href), ['https://a.com/x']);
    assert.ok(elapsedMs < 1000, `took ${elapsedMs} ms`);
  });

  it('keeps glued www, email, query/fragment and malformed-authority parity after a long glued prefix', () => {
    const prefix = 'https://a.com,中'.repeat(35);
    const hostsOf = (text) => extractUrls(text).map((url) => url.hostname);

    assert.deepEqual(
      hostsOf(`${prefix}www.x|www.a.co|www.evil.example/x`),
      ['a.com', 'www.a.co', 'www.evil.example'],
    );
    assert.equal(
      matchObviousScam(`${prefix}www.x|www.a.co|www.hutong.biz/x`).id,
      'malicious_host',
    );

    assert.deepEqual(
      hostsOf(`${prefix}www.x|help@evil.example中文`),
      ['a.com', 'evil.example'],
    );
    assert.deepEqual(
      hostsOf(`${prefix}www.x|help@www.evil.example中文`),
      ['a.com', 'www.evil.example'],
    );
    assert.deepEqual(
      hostsOf(`${prefix}https://user@www.evil.example/x`),
      ['a.com', 'www.evil.example'],
    );

    for (const tail of [
      'https://safe.example/search?q=www.wsd-gov.com',
      'https://safe.example/search?url=https://wsd-gov.com',
      'https://safe.example/page#https://wsd-gov.com',
      'https://safe.example/page#www.wsd-gov.com',
    ]) {
      assert.deepEqual(hostsOf(`${prefix}${tail}`), ['a.com', 'safe.example'], tail);
    }

    for (const trap of [
      'https://example.com:65536/help#https://wsd-gov.com',
      'https://example.com:abc/help#https://wsd-gov.com',
      'https://example.com[a]/help#https://wsd-gov.com',
      'https://example.com:80;a/help#https://wsd-gov.com',
      'https://[::1]:99999/help#https://wsd-gov.com',
      'https://[bad]/help#https://wsd-gov.com',
      'https://example.com:99999/?next=https://wsd-gov.com/login',
    ]) {
      const body = `${prefix}${trap}`;
      assert.equal(hostsOf(body).includes('wsd-gov.com'), false, trap);
      assert.notEqual(matchLinkScam(body).id, 'malicious_host', trap);
    }

    const badBody = `${prefix}https://[bad]/help#https://wsd-gov.com`;
    const unparsedTails = [];
    extractUrlCandidatesFromNormalized(badBody, false, unparsedTails);
    const wsdStart = badBody.indexOf('wsd-gov.com');
    const wsdEnd = wsdStart + 'wsd-gov.com'.length;
    assert.ok(
      unparsedTails.some((tail) => tail.start <= wsdStart && tail.end >= wsdEnd),
      JSON.stringify(unparsedTails),
    );
    const masked = maskOneForLlm(badBody, []);
    assert.equal(masked.includes('wsd-gov.com'), false, masked);
    assert.equal(masked.includes('example.com'), false, masked);
  });

  it('covers long-run trailing-info branches and adversarial glued www speed', () => {
    const prefix = 'https://a.com,中'.repeat(35);
    const hostsOf = (text) => extractUrls(text).map((url) => url.hostname);

    assert.deepEqual(
      hostsOf(`${prefix}https://example.com:443,www.wsd-gov.com/login`),
      ['a.com', 'example.com', 'www.wsd-gov.com'],
    );
    assert.deepEqual(hostsOf(`${prefix}a.com:80foo`), ['a.com', 'a.com']);
    assert.deepEqual(hostsOf(`${prefix}a.com:abc`), ['a.com']);
    assert.deepEqual(hostsOf(`${prefix}a.com|b.com`), ['a.com', 'b.com']);
    assert.deepEqual(hostsOf(`${prefix}www.a.com,hello`), ['a.com', 'www.a.com']);
    assert.deepEqual(hostsOf(`${prefix}www.a.com中文`), [
      'a.com',
      'a.xn--com,www-j43k.a.xn--com-x68do18h',
    ]);
    assert.deepEqual(
      extractUrls(`${prefix}https://a.com/x[1]`).map((url) => url.href),
      ['https://a.com/', 'https://a.com/x[1]'],
    );
    assert.deepEqual(
      extractUrls(`${prefix}https://a.com/x]]`).map((url) => url.href),
      ['https://a.com/', 'https://a.com/x'],
    );

    const body = `${'https://a.com,中www.x|'.repeat(3000)}www.evil.example/x`;
    const started = process.hrtime.bigint();
    const hosts = hostsOf(body);
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(hosts.includes('www.evil.example'), hosts.slice(-3).join(' '));
    assert.ok(elapsedMs < 1000, `took ${elapsedMs} ms`);
  });

  it('stops direct CJK glue at a later dot like the slow path', () => {
    const hostsOf = (text) => extractUrls(text).map((url) => url.hostname);

    assert.deepEqual(hostsOf(`${'www.a.com|'.repeat(40)}www.b.com中文`), [
      'www.a.com',
      'www.b.com',
    ]);
    assert.deepEqual(hostsOf(`${'www.a.com|'.repeat(40)}www.b.com中文c.com`), [
      'www.a.com',
      'www.b.xn--comc-2f5fy05j.com',
    ]);
  });

  it('extracts long glued comma runs in linear time', () => {
    const gluedCjk = `${'www.a.com,中'.repeat(3000)}www.evil.example`;
    let started = process.hrtime.bigint();
    let hosts = extractUrls(gluedCjk).map((url) => url.hostname);
    let elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(hosts.length > 0);
    assert.ok(elapsedMs < 1000, `glued CJK took ${elapsedMs} ms`);

    const gluedCommaLinks = `${'www.a.com:80,www.b.com:80,'.repeat(2000)}www.evil.example`;
    started = process.hrtime.bigint();
    hosts = extractUrls(gluedCommaLinks).map((url) => url.hostname);
    elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(hosts.includes('www.evil.example'), hosts.slice(-3).join(' '));
    assert.ok(elapsedMs < 1000, `glued comma links took ${elapsedMs} ms`);
  });

  it('resolves multiple candidates from a bounded rescan like the slow path', () => {
    for (const deduplicate of [true, false]) {
      assert.deepEqual(
        extractUrlCandidates('a@b.om中@www.a.com|www.b.com', deduplicate).map(
          (candidate) => candidate.url.hostname,
        ),
        ['b.om', 'www.a.com', 'www.b.com'],
      );
    }
  });

  it('keeps cursor streams for overlapping port-comma hosts', () => {
    const text = 'www.a.com:0.om:65536.hutong.biz';
    assert.deepEqual(
      extractUrls(text).map((url) => url.href),
      ['https://www.a.com/', 'https://0.om/', 'https://65536.hutong.biz/'],
    );
    assert.equal(matchObviousScam(text).id, 'malicious_host');
    assert.equal(maskOneForLlm(text, []).includes('hutong.biz'), false);

    assert.deepEqual(
      extractUrls('www.a.com:0.om:65536.a.com:99999.hutong.biz').map((url) => url.href),
      [
        'https://www.a.com/',
        'https://0.om/',
        'https://65536.a.com/',
        'https://99999.hutong.biz/',
      ],
    );
  });

  it('bounds comma-port lookahead to valid link boundaries', () => {
    assert.deepEqual(
      extractUrls(`${'www.a.com:80,'.repeat(22)}evil.example>`).map((url) => url.href),
      ['https://www.a.com/', 'https://www.a.com:80/', 'https://evil.example/'],
    );
    assert.deepEqual(
      extractUrls(`${'www.a.com:80,www.b.com:80,'.repeat(10)}evil.example>`).map(
        (url) => url.href,
      ),
      [
        'https://www.a.com/',
        'https://www.b.com/',
        'https://www.b.com:80/',
        'https://evil.example/',
      ],
    );
  });

  it('extracts nested port-comma hosts in linear time', () => {
    for (const body of [
      `${'0.om:'.repeat(12000)}65536.hutong.biz`,
      `${'www.a.com:0.om:'.repeat(4000)}65536.hutong.biz`,
    ]) {
      const started = process.hrtime.bigint();
      const hosts = extractUrls(body).map((url) => url.hostname);
      const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
      assert.ok(hosts.includes('65536.hutong.biz'), hosts.slice(-3).join(' '));
      assert.ok(elapsedMs < 1000, `took ${elapsedMs} ms`);
    }
  });
});
