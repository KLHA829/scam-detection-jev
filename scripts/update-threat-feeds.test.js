'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  hostsFromPhishTank,
  hostsFromHkmaPayload,
  hostsFromPhishingDatabase,
  fetchPhishTankHosts,
  fetchHkmaHosts,
  fetchPhishingDatabaseHosts,
  hostFromFeedToken,
  isSafeFeedHost,
  isPublicSuffixHost,
  mergeThreatFeeds,
  atomicWriteJson,
  updateThreatFeeds,
  HKMA_FRAUD_SCAMS_URL,
  PHISHING_DATABASE_URL,
} = require('./update-threat-feeds');
const { matchLinkScam } = require('../lib/pipeline/link-rules');
const { resetMaliciousHostsCache } = require('../lib/store/malicious-hosts');
const { loadLegitMessages } = require('../test/support/legit-fpr');

const PHISHTANK_HEADER =
  'phish_id,url,phish_detail_url,submission_time,verified,verification_time,online,target';

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

function textResponse(text, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
  };
}

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('update-threat-feeds host parsing and safety filters', () => {
  it('normalizes defanged and scheme-less feed addresses safely', () => {
    const cases = [
      ['hxxps[:]//evil-bank[.]com/login', 'evil-bank.com'],
      ['hxxp://evil(.)com', 'evil.com'],
      ['evil[dot]com/path', 'evil.com'],
      ['//edge.com/x', 'edge.com'],
      ['evil.com:8080/path', 'evil.com'],
      ['https://hsbc.com@evil.com', 'evil.com'],
      ['"<golden-phish.com>"', 'golden-phish.com'],
      ['hxxp[://]bracket[.]com/x', 'bracket.com'],
      ['hxxps://heurosas[-]eu[.]com/', 'heurosas-eu.com'],
      ['hxxs://typo-bank.com/login', 'typo-bank.com'],
      ['hxxs[:]//typo-bracket[.]com', 'typo-bracket.com'],
      ['javascript:alert(1)', null],
      ['mailto:help@evil.com', null],
      ['', null],
      [null, null],
    ];
    for (const [input, expected] of cases) {
      assert.equal(hostFromFeedToken(input), expected, String(input));
    }
  });

  it('rejects shared, legit-platform, official and public-suffix hosts', () => {
    assert.equal(isSafeFeedHost('fresh-phish.com'), true);
    assert.equal(isSafeFeedHost('victim.github.io'), true);
    for (const host of [
      'github.io',
      'bit.ly',
      'docs.google.com',
      'forms.gle',
      'flowcode.com',
      'www.flowcode.com',
      'scanned.page',
      'www.scanned.page',
      'www.hsbc.com.hk',
      'payme.hsbc',
      'com.hk',
      'co.uk',
      'localhost',
      'bad..com',
      '-bad.com',
    ]) {
      assert.equal(isSafeFeedHost(host), false, host);
    }
    assert.equal(isPublicSuffixHost(''), true);
    assert.equal(isPublicSuffixHost('com.hk'), true);
    assert.equal(isPublicSuffixHost('shop.example'), false);
  });

  it('keeps PhishTank verified-online rows while dropping official hosts', () => {
    const csv = [
      PHISHTANK_HEADER,
      '1,https://evil-phish.com/a,http://x,2026-01-01T00:00:00+00:00,yes,2026-01-01T01:00:00+00:00,yes,Other',
      '2,https://www.hsbc.com.hk/secure,http://x,2026-02-01T00:00:00+00:00,yes,2026-02-01T01:00:00+00:00,yes,Other',
      '3,https://com.hk/x,http://x,2026-03-01T00:00:00+00:00,yes,2026-03-01T01:00:00+00:00,yes,Other',
    ].join('\n');
    assert.deepEqual(hostsFromPhishTank(csv), ['evil-phish.com']);
  });

  it('drops legitimate QR and landing-page platforms from feed rows', () => {
    const hkma = hostsFromHkmaPayload({
      header: { success: true },
      result: {
        records: [
          { fraud_website_address: 'https://flowcode.com/p/abc' },
          { fraud_website_address: 'https://www.flowcode.com/p/def' },
          { fraud_website_address: 'https://scanned.page/xyz' },
          { fraud_website_address: 'https://www.scanned.page/xyz' },
          { fraud_website_address: 'https://still-evil.com/q' },
        ],
      },
    });
    assert.deepEqual(hkma, ['still-evil.com']);
    const pd = hostsFromPhishingDatabase(
      'flowcode.com\nscanned.page\nwww.flowcode.com\nwww.scanned.page\nkept-evil.com\n',
    );
    assert.deepEqual(pd, ['kept-evil.com']);
  });
});

describe('feed endpoint defaults', () => {
  it('uses live-verified default feed URLs', () => {
    assert.equal(
      HKMA_FRAUD_SCAMS_URL,
      'https://api.hkma.gov.hk/public/bank-svf-info/fraudulent-bank-scams?lang=en',
    );
    assert.equal(
      PHISHING_DATABASE_URL,
      'https://phish.co.za/latest/phishing-domains-ACTIVE.txt',
    );
  });
});

describe('HKMA Fraudulent Bank Scams API parsing', () => {
  it('parses fraudulent website addresses, arrays and defanged entries with dedupe', () => {
    const payload = {
      header: { success: true, err_code: '0000' },
      result: {
        records: [
          { fraud_website_address: 'hxxps[:]//evil-hkma[.]com/login' },
          {
            fraud_website_address: [
              'hxxp://evil-hkma[.]com/other',
              'second-hkma(.)com',
            ],
          },
          { fraud_website_address: 'www.hsbc.com.hk' },
          { fraud_website_address: 'javascript:alert(1)' },
          { fraud_website_address: 42 },
          null,
          'string-record.com',
        ],
      },
    };
    assert.deepEqual(hostsFromHkmaPayload(payload), [
      'evil-hkma.com',
      'second-hkma.com',
      'string-record.com',
    ]);
    assert.deepEqual(hostsFromHkmaPayload({ records: [{ fraud_website_address: 'alt.com' }] }), [
      'alt.com',
    ]);
    assert.deepEqual(hostsFromHkmaPayload({ result: [{ fraud_website_address: 'array.com' }] }), [
      'array.com',
    ]);
    assert.deepEqual(hostsFromHkmaPayload({ header: { success: true }, result: {} }), []);
  });

  it('throws on malformed payloads or API error headers', () => {
    assert.throws(() => hostsFromHkmaPayload([]), /non-object payload/);
    assert.throws(
      () => hostsFromHkmaPayload({ header: { success: false, err_msg: 'bad request' } }),
      /HKMA API error: bad request/,
    );
    assert.throws(
      () => hostsFromHkmaPayload({ header: { success: false, err_code: 'E01' } }),
      /HKMA API error: E01/,
    );
  });

  it('honors pagination offset/limit, total and page caps', async () => {
    const requests = [];
    const fetchImpl = async (url) => {
      requests.push(String(url));
      const offset = new URL(url).searchParams.get('offset');
      if (offset === '0') {
        return jsonResponse({
          header: { success: true },
          result: {
            records: [
              { fraud_website_address: 'page-one.com' },
              { fraud_website_address: 'www.hsbc.com.hk' },
            ],
          },
        });
      }
      return jsonResponse({
        header: { success: true },
        result: { records: [{ fraud_website_address: 'page-two.com' }] },
      });
    };
    const hosts = await fetchHkmaHosts({
      url: 'https://api.test/hkma',
      fetchImpl,
      pageSize: 2,
      maxPages: 5,
    });
    assert.deepEqual(hosts, ['page-one.com', 'page-two.com']);
    assert.deepEqual(requests, [
      'https://api.test/hkma?offset=0&limit=2',
      'https://api.test/hkma?offset=2&limit=2',
    ]);

    const totalRequests = [];
    const totalHosts = await fetchHkmaHosts({
      url: 'https://api.test/hkma',
      fetchImpl: async (url) => {
        totalRequests.push(String(url));
        return jsonResponse({
          header: { success: true },
          result: {
            total: 2,
            records: [
              { fraud_website_address: 'total-one.com' },
              { fraud_website_address: 'total-two.com' },
            ],
          },
        });
      },
      pageSize: 2,
      maxPages: 5,
    });
    assert.deepEqual(totalHosts, ['total-one.com', 'total-two.com']);
    assert.equal(totalRequests.length, 1);

    let pageCalls = 0;
    const capped = await fetchHkmaHosts({
      url: 'https://api.test/hkma',
      fetchImpl: async () => {
        pageCalls += 1;
        return jsonResponse({
          header: { success: true },
          result: { records: [{ fraud_website_address: 'same-page.com' }] },
        });
      },
      pageSize: 1,
      maxPages: 2,
    });
    assert.deepEqual(capped, ['same-page.com']);
    assert.equal(pageCalls, 2);

    let hostCalls = 0;
    const maxHostsResult = await fetchHkmaHosts({
      url: 'https://api.test/hkma',
      fetchImpl: async () => {
        hostCalls += 1;
        return jsonResponse({
          header: { success: true },
          result: { records: [{ fraud_website_address: `host-${hostCalls}.com` }] },
        });
      },
      pageSize: 1,
      maxPages: 5,
      maxHosts: 1,
    });
    assert.deepEqual(maxHostsResult, ['host-1.com']);
    assert.equal(hostCalls, 1);
  });

  it('clamps page size to 100 and paginates past a clamped first page', async () => {
    const requests = [];
    const firstPage = Array.from({ length: 100 }, (_, index) => ({
      fraud_website_address: `hkma-clamp-${index}.com`,
    }));
    const hosts = await fetchHkmaHosts({
      fetchImpl: async (url) => {
        requests.push(String(url));
        const offset = new URL(url).searchParams.get('offset');
        if (offset === '0') {
          return jsonResponse({
            header: { success: true },
            result: { records: firstPage },
          });
        }
        return jsonResponse({
          header: { success: true },
          result: { records: [{ fraud_website_address: 'hkma-clamp-second.com' }] },
        });
      },
      pageSize: 500,
      maxPages: 5,
    });
    assert.equal(hosts.length, 101);
    assert.equal(hosts[0], 'hkma-clamp-0.com');
    assert.equal(hosts[100], 'hkma-clamp-second.com');
    assert.deepEqual(requests, [
      `${HKMA_FRAUD_SCAMS_URL}&offset=0&limit=100`,
      `${HKMA_FRAUD_SCAMS_URL}&offset=100&limit=100`,
    ]);
  });

  it('rejects non-OK or missing HKMA responses', async () => {
    await assert.rejects(
      fetchHkmaHosts({
        url: 'https://api.test/hkma',
        fetchImpl: async () => textResponse('down', 503),
      }),
      /HKMA API HTTP 503/,
    );
    await assert.rejects(
      fetchHkmaHosts({
        url: 'https://api.test/hkma',
        fetchImpl: async () => null,
      }),
      /HKMA API HTTP no response/,
    );
  });
});

describe('Phishing.Database domain list parsing', () => {
  it('parses lines, dedupes, skips comments and unsafe hosts', () => {
    const text = [
      '# Phishing.Database ACTIVE domains',
      '',
      'hxxps://evil-pd[.]com/path',
      'evil-pd.com',
      '  plain-pd.hk  ',
      'secondary-pd.com # trailing note',
      'victim.github.io',
      'github.io',
      'forms.gle',
      'www.hsbc.com.hk',
      'not a url',
      'javascript:alert(1)',
      'com.hk',
    ].join('\n');
    assert.deepEqual(hostsFromPhishingDatabase(text), [
      'evil-pd.com',
      'plain-pd.hk',
      'secondary-pd.com',
      'victim.github.io',
    ]);
    assert.deepEqual(hostsFromPhishingDatabase(text, 1), ['evil-pd.com']);
  });

  it('uniformly stride-samples filtered hosts across the full list when capped', () => {
    const text = Array.from(
      { length: 26 },
      (_, index) => `${String.fromCharCode(97 + index)}-phish.com`,
    ).join('\n');
    const sampled = hostsFromPhishingDatabase(text, 5);
    assert.deepEqual(sampled, [
      'a-phish.com',
      'f-phish.com',
      'k-phish.com',
      'p-phish.com',
      'u-phish.com',
    ]);
    assert.deepEqual(hostsFromPhishingDatabase(text, 5), sampled);
    assert.deepEqual(hostsFromPhishingDatabase(text, 0), []);
  });
});

describe('threat feed merging and atomic writes', () => {
  it('round-robin merges, dedupes and caps with per-source counts', () => {
    const merged = mergeThreatFeeds(
      [
        { id: 'a', hosts: ['a1.com', 'shared.com', 'a2.com'] },
        { id: 'b', hosts: ['b1.com', 'shared.com', 'b2.com'] },
      ],
      { maxHosts: 5 },
    );
    assert.deepEqual(merged.hosts, [
      'a1.com',
      'b1.com',
      'shared.com',
      'b2.com',
      'a2.com',
    ]);
    assert.equal(merged.includedById.get('a'), 3);
    assert.equal(merged.includedById.get('b'), 2);
  });

  it('writes with a pid temp file, fsync and rename, and cleans up on failure', () => {
    const dir = tempDir('threat-feed-atomic-');
    const outPath = path.join(dir, 'nested', 'feed.json');
    const calls = [];
    let openedPath = null;
    const spyFs = {
      mkdirSync: (...args) => fs.mkdirSync(...args),
      openSync: (p, mode) => {
        openedPath = p;
        calls.push('open');
        return fs.openSync(p, mode);
      },
      writeFileSync: (...args) => fs.writeFileSync(...args),
      fsyncSync: (fd) => {
        calls.push('fsync');
        return fs.fsyncSync(fd);
      },
      closeSync: (fd) => fs.closeSync(fd),
      renameSync: (...args) => {
        calls.push('rename');
        return fs.renameSync(...args);
      },
      unlinkSync: (...args) => fs.unlinkSync(...args),
    };
    try {
      atomicWriteJson(outPath, { hosts: ['atomic-evil.com'] }, spyFs);
      assert.equal(openedPath, `${outPath}.${process.pid}.tmp`);
      assert.deepEqual(calls, ['open', 'fsync', 'rename']);
      assert.equal(fs.existsSync(`${outPath}.${process.pid}.tmp`), false);
      assert.deepEqual(JSON.parse(fs.readFileSync(outPath, 'utf8')), {
        hosts: ['atomic-evil.com'],
      });

      const failOut = path.join(dir, 'fail.json');
      const circular = {};
      circular.self = circular;
      assert.throws(() => atomicWriteJson(failOut, circular));
      assert.equal(fs.existsSync(`${failOut}.${process.pid}.tmp`), false);
      assert.equal(fs.existsSync(failOut), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('updateThreatFeeds orchestration', () => {
  it('fetches, merges and records per-source attribution and license metadata', async () => {
    const dir = tempDir('threat-feed-run-');
    const outPath = path.join(dir, 'feed.json');
    const requests = [];
    const env = {
      PHISHTANK_CSV_URL: 'https://feeds.test/phishtank.csv',
      HKMA_FRAUD_SCAMS_URL: 'https://feeds.test/hkma',
      PHISHING_DATABASE_URL: 'https://feeds.test/pd.txt',
      THREAT_FEED_MAX_HOSTS: '20',
      HKMA_FRAUD_PAGE_SIZE: '2',
      HKMA_FRAUD_MAX_PAGES: '3',
    };
    const fetchImpl = async (url) => {
      requests.push(String(url));
      if (String(url).startsWith('https://feeds.test/phishtank.csv')) {
        return textResponse(
          [
            PHISHTANK_HEADER,
            '1,https://phish-one.com/a,http://x,2026-01-01T00:00:00+00:00,yes,2026-01-01T01:00:00+00:00,yes,Other',
            '2,https://hkma-evil.com/dupe,http://x,2026-02-01T00:00:00+00:00,yes,2026-02-01T01:00:00+00:00,yes,Other',
          ].join('\n'),
        );
      }
      if (String(url).startsWith('https://feeds.test/hkma')) {
        const offset = new URL(url).searchParams.get('offset');
        if (offset === '0') {
          return jsonResponse({
            header: { success: true },
            result: {
              records: [
                { fraud_website_address: 'https://hkma-evil.com/a' },
                { fraud_website_address: 'https://www.hsbc.com.hk/login' },
              ],
            },
          });
        }
        return jsonResponse({
          header: { success: true },
          result: { records: [{ fraud_website_address: 'hxxp://hkma-two[.]com' }] },
        });
      }
      if (String(url).startsWith('https://feeds.test/pd.txt')) {
        return textResponse('pd-evil.com\nhkma-evil.com\n');
      }
      throw new Error(`unexpected url ${url}`);
    };
    try {
      const payload = await updateThreatFeeds({
        env,
        outPath,
        fetchImpl,
        log: () => {},
        warn: () => {},
      });
      assert.deepEqual(new Set(payload.hosts), new Set([
        'phish-one.com',
        'hkma-evil.com',
        'pd-evil.com',
        'hkma-two.com',
      ]));
      assert.equal(payload.count, 4);
      assert.match(payload.source, /PhishTank/);
      assert.match(payload.source, /HKMA/);
      assert.match(payload.source, /Phishing\.Database/);
      assert.equal(payload.sources.length, 3);
      const byId = new Map(payload.sources.map((source) => [source.id, source]));
      assert.match(byId.get('hkma').attribution, /HKMA/);
      assert.match(byId.get('hkma').attribution, /DATA\.GOV\.HK/);
      assert.equal(byId.get('hkma').license, 'DATA.GOV.HK Terms of Use');
      assert.equal(byId.get('phishing-database').license, 'MIT License');
      assert.equal(byId.get('hkma').fetched, 2);
      assert.equal(byId.get('phishing-database').fetched, 2);
      assert.equal(
        payload.sources.reduce((sum, source) => sum + source.included, 0),
        4,
      );
      const hkmaRequests = requests.filter((url) => url.startsWith('https://feeds.test/hkma'));
      assert.deepEqual(hkmaRequests, [
        'https://feeds.test/hkma?offset=0&limit=2',
        'https://feeds.test/hkma?offset=2&limit=2',
      ]);
      assert.deepEqual(JSON.parse(fs.readFileSync(outPath, 'utf8')), payload);
      assert.equal(fs.existsSync(`${outPath}.${process.pid}.tmp`), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('continues when one source fails and records the source error with allowPartial', async () => {
    const dir = tempDir('threat-feed-partial-');
    const outPath = path.join(dir, 'feed.json');
    const env = {
      THREAT_FEED_SOURCES: 'hkma,phishing-database',
      HKMA_FRAUD_SCAMS_URL: 'https://feeds.test/hkma',
      PHISHING_DATABASE_URL: 'https://feeds.test/pd.txt',
      THREAT_FEED_MAX_HOSTS: '10',
    };
    const warnings = [];
    const requests = [];
    const fetchImpl = async (url) => {
      requests.push(String(url));
      if (String(url).startsWith('https://feeds.test/hkma')) {
        return textResponse('unavailable', 503);
      }
      return textResponse('only-pd.com\n');
    };
    try {
      const payload = await updateThreatFeeds({
        env,
        outPath,
        fetchImpl,
        allowPartial: true,
        log: () => {},
        warn: (message) => warnings.push(message),
      });
      assert.deepEqual(payload.hosts, ['only-pd.com']);
      assert.deepEqual(payload.failed_sources, ['hkma']);
      const hkma = payload.sources.find((source) => source.id === 'hkma');
      assert.match(hkma.error, /HKMA API HTTP 503/);
      assert.equal(hkma.included, 0);
      const pd = payload.sources.find((source) => source.id === 'phishing-database');
      assert.equal(pd.included, 1);
      assert.equal(requests.some((url) => url.includes('phishtank')), false);
      assert.ok(warnings.some((line) => /hkma failed/.test(line)));
      assert.deepEqual(JSON.parse(fs.readFileSync(outPath, 'utf8')), payload);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed by default when HKMA fails while PhishTank succeeds', async () => {
    const dir = tempDir('threat-feed-fail-closed-');
    const outPath = path.join(dir, 'feed.json');
    fs.writeFileSync(outPath, '{"sentinel":true}\n');
    const env = {
      THREAT_FEED_SOURCES: 'hkma,phishtank',
      PHISHTANK_CSV_URL: 'https://feeds.test/phishtank.csv',
      HKMA_FRAUD_SCAMS_URL: 'https://feeds.test/hkma',
      THREAT_FEED_MAX_HOSTS: '10',
    };
    const fetchImpl = async (url) => {
      if (String(url).startsWith('https://feeds.test/phishtank.csv')) {
        return textResponse(
          [
            PHISHTANK_HEADER,
            '1,https://phish-one.com/a,http://x,2026-01-01T00:00:00+00:00,yes,2026-01-01T01:00:00+00:00,yes,Other',
          ].join('\n'),
        );
      }
      return textResponse('unavailable', 503);
    };
    try {
      await assert.rejects(
        updateThreatFeeds({
          env,
          outPath,
          fetchImpl,
          log: () => {},
          warn: () => {},
        }),
        (err) => {
          assert.match(err.message, /threat-feed source\(s\) failed/);
          assert.match(err.message, /hkma: HKMA API HTTP 503/);
          assert.match(err.message, /--allow-partial/);
          return true;
        },
      );
      assert.equal(fs.readFileSync(outPath, 'utf8'), '{"sentinel":true}\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('allows partial snapshots via --allow-partial and records failed_sources', async () => {
    const dir = tempDir('threat-feed-cli-partial-');
    const outPath = path.join(dir, 'feed.json');
    const env = {
      THREAT_FEED_SOURCES: 'hkma,phishing-database',
      HKMA_FRAUD_SCAMS_URL: 'https://feeds.test/hkma',
      PHISHING_DATABASE_URL: 'https://feeds.test/pd.txt',
      THREAT_FEED_MAX_HOSTS: '10',
    };
    const fetchImpl = async (url) => {
      if (String(url).startsWith('https://feeds.test/hkma')) {
        return textResponse('unavailable', 503);
      }
      return textResponse('only-pd.com\n');
    };
    try {
      const payload = await updateThreatFeeds({
        env,
        argv: ['--allow-partial', outPath],
        fetchImpl,
        log: () => {},
        warn: () => {},
      });
      assert.deepEqual(payload.hosts, ['only-pd.com']);
      assert.deepEqual(payload.failed_sources, ['hkma']);
      assert.deepEqual(JSON.parse(fs.readFileSync(outPath, 'utf8')), payload);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed when an enabled source returns zero usable hosts', async () => {
    const dir = tempDir('threat-feed-zero-source-');
    const outPath = path.join(dir, 'feed.json');
    const env = {
      THREAT_FEED_SOURCES: 'hkma,phishing-database',
      HKMA_FRAUD_SCAMS_URL: 'https://feeds.test/hkma',
      PHISHING_DATABASE_URL: 'https://feeds.test/pd.txt',
    };
    const fetchImpl = async (url) => {
      if (String(url).startsWith('https://feeds.test/hkma')) {
        return jsonResponse({ header: { success: true }, result: { records: [] } });
      }
      return textResponse('only-pd.com\n');
    };
    try {
      await assert.rejects(
        updateThreatFeeds({
          env,
          outPath,
          fetchImpl,
          log: () => {},
          warn: () => {},
        }),
        /hkma: returned zero usable hosts/,
      );
      assert.equal(fs.existsSync(outPath), false);

      const partial = await updateThreatFeeds({
        env,
        outPath,
        fetchImpl,
        allowPartial: true,
        log: () => {},
        warn: () => {},
      });
      assert.deepEqual(partial.hosts, ['only-pd.com']);
      assert.deepEqual(partial.failed_sources, ['hkma']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects unknown THREAT_FEED_SOURCES names instead of falling back to all', async () => {
    const dir = tempDir('threat-feed-unknown-source-');
    const outPath = path.join(dir, 'feed.json');
    let fetches = 0;
    try {
      await assert.rejects(
        updateThreatFeeds({
          env: { THREAT_FEED_SOURCES: 'typohkma' },
          outPath,
          fetchImpl: async () => {
            fetches += 1;
            return textResponse('');
          },
          log: () => {},
          warn: () => {},
        }),
        (err) => {
          assert.match(err.message, /unknown THREAT_FEED_SOURCES value\(s\): typohkma/);
          assert.match(err.message, /phishtank, hkma, phishing-database/);
          return true;
        },
      );
      assert.equal(fetches, 0);
      assert.equal(fs.existsSync(outPath), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('defaults empty THREAT_FEED_SOURCES to all sources', async () => {
    assert.deepEqual(
      [...require('./update-threat-feeds').parseEnabledSources(' , ')],
      ['phishtank', 'hkma', 'phishing-database'],
    );
    assert.deepEqual(
      [...require('./update-threat-feeds').parseEnabledSources(undefined)],
      ['phishtank', 'hkma', 'phishing-database'],
    );
  });

  it('refuses to write when all sources fail or produce zero hosts', async () => {
    const dir = tempDir('threat-feed-empty-');
    const outPath = path.join(dir, 'feed.json');
    try {
      await assert.rejects(
        updateThreatFeeds({
          env: {
            THREAT_FEED_SOURCES: 'phishtank,hkma,phishing-database',
            PHISHTANK_CSV_URL: 'https://feeds.test/phishtank.csv',
            HKMA_FRAUD_SCAMS_URL: 'https://feeds.test/hkma',
            PHISHING_DATABASE_URL: 'https://feeds.test/pd.txt',
          },
          outPath,
          fetchImpl: async () => {
            throw new Error('offline');
          },
          log: () => {},
          warn: () => {},
        }),
        /all enabled threat-feed sources failed/,
      );
      assert.equal(fs.existsSync(outPath), false);

      await assert.rejects(
        updateThreatFeeds({
          env: {
            THREAT_FEED_SOURCES: 'phishing-database',
            PHISHING_DATABASE_URL: 'https://feeds.test/pd.txt',
          },
          outPath,
          fetchImpl: async () => textResponse('# comments only\nwww.hsbc.com.hk\n'),
          log: () => {},
          warn: () => {},
        }),
        /zero hosts; refusing to write/,
      );
      assert.equal(fs.existsSync(outPath), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects non-OK responses from PhishTank and Phishing.Database', async () => {
    await assert.rejects(
      fetchPhishTankHosts({
        url: 'https://feeds.test/phishtank.csv',
        fetchImpl: async () => textResponse('down', 500),
      }),
      /PhishTank HTTP 500/,
    );
    await assert.rejects(
      fetchPhishTankHosts({
        url: 'https://feeds.test/phishtank.csv',
        fetchImpl: async () => null,
      }),
      /PhishTank HTTP no response/,
    );
    await assert.rejects(
      fetchPhishingDatabaseHosts({
        url: 'https://feeds.test/pd.txt',
        fetchImpl: async () => textResponse('down', 502),
      }),
      /Phishing\.Database HTTP 502/,
    );
    await assert.rejects(
      fetchPhishingDatabaseHosts({
        url: 'https://feeds.test/pd.txt',
        fetchImpl: async () => null,
      }),
      /Phishing\.Database HTTP no response/,
    );
  });
});

describe('zero false positives on fixtures/legit-messages.json', () => {
  it('filters known legitimate fixture hosts and never marks a legit message as threat_feed_host', () => {
    const payload = {
      header: { success: true },
      result: {
        records: [
          { fraud_website_address: 'https://www.hsbc.com.hk/login' },
          { fraud_website_address: 'https://payme.hsbc/x' },
          { fraud_website_address: 'https://www.hangseng.com/login' },
          { fraud_website_address: 'https://www.sf-express.com/track' },
          { fraud_website_address: 'https://forms.gle/abc' },
          { fraud_website_address: 'https://www.dropbox.com/s/abc' },
          { fraud_website_address: 'https://www.youtube.com/watch?v=abc' },
          { fraud_website_address: 'https://www.facebook.com/page' },
          { fraud_website_address: 'https://www.instagram.com/page' },
          { fraud_website_address: 'https://github.io/evil' },
          { fraud_website_address: 'https://fixture-zero-fpr-evil.com/login' },
        ],
      },
    };
    const hkmaHosts = hostsFromHkmaPayload(payload);
    const pdHosts = hostsFromPhishingDatabase(
      'https://www.hsbc.com.hk/login\nhttps://bit.ly/x\nfixture-zero-fpr-pd.com\n',
    );
    const merged = mergeThreatFeeds(
      [
        { id: 'hkma', hosts: hkmaHosts },
        { id: 'phishing-database', hosts: pdHosts },
      ],
      { maxHosts: 100 },
    );
    assert.deepEqual(new Set(merged.hosts), new Set([
      'fixture-zero-fpr-evil.com',
      'fixture-zero-fpr-pd.com',
    ]));

    const dir = tempDir('threat-feed-zero-fpr-');
    const feedPath = path.join(dir, 'feed.json');
    const previous = process.env.MALICIOUS_FEED_HOSTS_PATH;
    try {
      atomicWriteJson(feedPath, { hosts: merged.hosts });
      process.env.MALICIOUS_FEED_HOSTS_PATH = feedPath;
      resetMaliciousHostsCache();
      const messages = loadLegitMessages();
      const hits = [];
      for (const message of messages) {
        const result = matchLinkScam(message.body);
        if (result.id === 'threat_feed_host') hits.push(message.id);
      }
      assert.deepEqual(hits, []);
    } finally {
      if (previous == null) delete process.env.MALICIOUS_FEED_HOSTS_PATH;
      else process.env.MALICIOUS_FEED_HOSTS_PATH = previous;
      resetMaliciousHostsCache();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
