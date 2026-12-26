'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  DEFAULT_INBOUND_MESSAGE_MAX_CHARS,
  TRUNCATION_MARKER,
  resolveInboundMaxChars,
  truncateInboundText,
} = require('./pipeline/inbound-text');
const { createRecentContext, reviewOpeningMessages, maskOneForLlm } = require('./pipeline/context-llm');
const { processIncomingMessage, recordOutgoingMessage } = require('./pipeline/handle-incoming');
const { createStubJevlikeClient } = require('../stub-jevlike');
const { llmChatResponse } = require('../test/support/test-llm');
const { resetMaliciousHostsCache } = require('./store/malicious-hosts');
const { withDb } = require('./store/db');

function readContextChats(filePath) {
  return withDb(filePath, (db) => db.prepare('SELECT data_json FROM recent_context ORDER BY seq ASC').all()
    .map((row) => JSON.parse(String(row.data_json))));
}

const MALICIOUS_HOST = 'malicious-block-test.invalid';
const MALICIOUS_URL = `https://${MALICIOUS_HOST}/login`;
const PHONE = '91234567';
const NAME = '陳大文';

function paddedScamBody() {
  return `我係${NAME} 電話 ${PHONE} 請即刻登入 ${'甲'.repeat(12500)} ${MALICIOUS_URL} ${'乙'.repeat(12500)} 否則帳戶會被凍結`;
}

function makeWorkerLimitedMaskClient(calls) {
  const stub = createStubJevlikeClient();
  return {
    async maskMessages(bodies) {
      calls.push([...bodies]);
      const payloadBytes = Buffer.byteLength(JSON.stringify({ messages: bodies }), 'utf8');
      if (payloadBytes > 65536) {
        throw Object.assign(new Error('jevlike HTTP 413: {"error":"payload_too_large"}'), {
          status: 413,
          bodyText: '{"error":"payload_too_large"}',
        });
      }
      for (const body of bodies) {
        if (body.length > 4000) {
          throw Object.assign(new Error('jevlike HTTP 422: {"error":"message too long"}'), {
            status: 422,
            bodyText: '{"error":"message too long"}',
          });
        }
      }
      return stub.maskMessages(bodies);
    },
  };
}

function assertNoRawLeak(wire) {
  assert.doesNotMatch(wire, new RegExp(PHONE));
  assert.equal(wire.includes(NAME), false);
  assert.equal(wire.includes(MALICIOUS_HOST), false);
}

describe('truncateInboundText', () => {
  it('leaves short text unchanged', () => {
    assert.equal(truncateInboundText('  short message  '), '  short message  ');
    assert.equal(truncateInboundText(null), '');
  });

  it('is deterministic and keeps head, URL excerpt, and tail within budget', () => {
    const body = paddedScamBody();
    const first = truncateInboundText(body);
    const second = truncateInboundText(body);
    assert.equal(first, second);
    assert.ok(first.length <= DEFAULT_INBOUND_MESSAGE_MAX_CHARS);
    assert.ok(first.includes(TRUNCATION_MARKER));
    assert.ok(first.startsWith(`我係${NAME}`));
    assert.ok(first.endsWith('否則帳戶會被凍結'));
    assert.ok(first.includes(MALICIOUS_URL));
  });

  it('truncates oversized text with no links and respects a custom budget', () => {
    const out = truncateInboundText(`HEAD${'甲'.repeat(2000)}TAIL`, { maxChars: 120 });
    assert.ok(out.length <= 120);
    assert.ok(out.startsWith('HEAD'));
    assert.ok(out.endsWith('TAIL'));
    assert.ok(out.includes(TRUNCATION_MARKER));
  });

  it('keeps a clipped link when the URL itself exceeds the excerpt budget', () => {
    const longUrl = `https://${MALICIOUS_HOST}/${'p'.repeat(400)}`;
    const out = truncateInboundText(`HEAD ${'甲'.repeat(2000)} ${longUrl} ${'乙'.repeat(2000)} TAIL`, {
      maxChars: 200,
    });
    assert.ok(out.length <= 200);
    assert.ok(out.includes(`https://${MALICIOUS_HOST}/`));
    assert.ok(out.includes(TRUNCATION_MARKER));
  });

  it('anchors a clipped long URL excerpt on its host instead of only userinfo or subdomain', () => {
    const userinfoUrl = `https://${'u'.repeat(300)}@${MALICIOUS_HOST}/login`;
    const userinfoOut = truncateInboundText(`HEAD ${'甲'.repeat(2000)} ${userinfoUrl} ${'乙'.repeat(2000)} TAIL`, {
      maxChars: 200,
    });
    assert.ok(userinfoOut.length <= 200);
    assert.ok(userinfoOut.includes(MALICIOUS_HOST));
    assert.ok(userinfoOut.includes('/login'));

    const subdomainUrl = `https://${'a'.repeat(300)}.${MALICIOUS_HOST}/login`;
    const subdomainOut = truncateInboundText(`HEAD ${'甲'.repeat(2000)} ${subdomainUrl} ${'乙'.repeat(2000)} TAIL`, {
      maxChars: 200,
    });
    assert.ok(subdomainOut.length <= 200);
    assert.ok(subdomainOut.includes(MALICIOUS_HOST));
  });

  it('never leaks a curated malicious host when a long URL or subdomain is clipped', () => {
    const host = 'hutong.biz';
    const minBudgetBody = `HEAD ${'甲'.repeat(2000)} https://${host} ${'乙'.repeat(2000)} TAIL`;
    const minBudgetOut = truncateInboundText(minBudgetBody, { maxChars: 64 });
    assert.ok(minBudgetOut.length <= 64);
    assert.equal(minBudgetOut.includes(`ttps://${host}`), false);
    assert.equal(maskOneForLlm(minBudgetOut, []).includes(host), false);

    const longSubdomainUrl = `https://${'x'.repeat(220)}.${host}/login`;
    const defaultBody = `HEAD ${'甲'.repeat(2000)} ${longSubdomainUrl} ${'乙'.repeat(2000)} TAIL`;
    const defaultOut = truncateInboundText(defaultBody);
    assert.ok(defaultOut.length <= DEFAULT_INBOUND_MESSAGE_MAX_CHARS);
    assert.equal(maskOneForLlm(defaultOut, []).includes(host), false);
    assert.equal(defaultOut.includes('\nps://'), false);
  });

  it('never leaks a malicious host when head or tail cuts across the URL', () => {
    const url = `https://${'a'.repeat(40)}.hutong.biz/login`;
    for (let offset = 0; offset <= 60; offset += 1) {
      const headBody = `${'甲'.repeat(430 + offset)}${url} ${'乙'.repeat(4000)}`;
      const tailBody = `${'甲'.repeat(4000)}${url} ${'乙'.repeat(260 + offset)}`;
      for (const body of [headBody, tailBody]) {
        const out = truncateInboundText(body);
        assert.ok(out.length <= DEFAULT_INBOUND_MESSAGE_MAX_CHARS);
        const masked = maskOneForLlm(out, []);
        assert.equal(masked.includes('hutong.biz'), false, `offset ${offset}: ${masked}`);
      }
    }
  });

  it('keeps caption context around a parenthesized URL in excerpts', () => {
    const body = `${'甲'.repeat(2000)} 請登入 (https://example.com/pay) 並輸入密碼 ${'乙'.repeat(2000)}`;
    const out = truncateInboundText(body);
    assert.ok(out.length <= DEFAULT_INBOUND_MESSAGE_MAX_CHARS);
    assert.ok(out.includes('請登入') || out.includes('並輸入密碼'), out);
    assert.equal(maskOneForLlm(out, []).includes('example.com'), false);
  });

  it('never emits a bare unmasked TLD when clipping at the minimum budget', () => {
    for (const host of ['thechairmangroups.biz', 'malicious-block-test.invalid']) {
      const body = `HEAD ${'甲'.repeat(2000)} https://${host}/login ${'乙'.repeat(2000)} TAIL`;
      const out = truncateInboundText(body, { maxChars: 64 });
      assert.ok(out.length <= 64);
      const masked = maskOneForLlm(out, []);
      assert.equal(masked.includes(host), false, `${host}: ${masked}`);
      assert.equal(masked.includes('biz'), false, `${host}: ${masked}`);
      assert.equal(masked.includes('invalid'), false, `${host}: ${masked}`);
    }
  });

  it('does not split a phone number or token across the head or tail cut', () => {
    const headSplit = `${'甲'.repeat(600)}${PHONE}${'乙'.repeat(2000)}`;
    const headOut = truncateInboundText(headSplit);
    assert.ok(headOut.length <= DEFAULT_INBOUND_MESSAGE_MAX_CHARS);
    assert.equal(/\d{2,}/.test(headOut), false);
    assert.ok(headOut.startsWith('甲'.repeat(600)));
    assert.ok(headOut.endsWith('乙'.repeat(200)));

    const tailSplit = `${'甲'.repeat(1000)}${PHONE}${'乙'.repeat(399)}`;
    const tailOut = truncateInboundText(tailSplit);
    assert.ok(tailOut.length <= DEFAULT_INBOUND_MESSAGE_MAX_CHARS);
    assert.equal(/\d{2,}/.test(tailOut), false);
    assert.ok(tailOut.startsWith('甲'.repeat(100)));
    assert.ok(tailOut.endsWith(`乙`.repeat(399)));
  });

  it('keeps substantial head and tail for a giant solid alphanumeric run', () => {
    const body = `${'A'.repeat(3000)} ${'B'.repeat(3000)}`;
    const out = truncateInboundText(body);
    assert.ok(out.length <= DEFAULT_INBOUND_MESSAGE_MAX_CHARS);
    assert.ok(out.includes(TRUNCATION_MARKER));
    assert.ok(out.startsWith('A'.repeat(200)));
    assert.ok(out.endsWith('B'.repeat(200)));
  });

  it('prioritizes threat-feed links alongside curated malicious hosts in excerpts', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oversize-feed-'));
    const feedFile = path.join(dir, 'feed.json');
    const previous = process.env.MALICIOUS_FEED_HOSTS_PATH;
    const feedHost = 'oversize-feed-scam.example';
    fs.writeFileSync(feedFile, JSON.stringify({ hosts: [feedHost] }));
    process.env.MALICIOUS_FEED_HOSTS_PATH = feedFile;
    resetMaliciousHostsCache();
    t.after(() => {
      if (previous == null) delete process.env.MALICIOUS_FEED_HOSTS_PATH;
      else process.env.MALICIOUS_FEED_HOSTS_PATH = previous;
      resetMaliciousHostsCache();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const earlierLinks = Array.from(
      { length: 8 },
      (_, index) => `https://legit-link-${index}.example/${'p'.repeat(170)}`,
    ).join(' ');
    const feedUrl = `https://${feedHost}/login`;
    const out = truncateInboundText(
      `HEAD ${earlierLinks} ${'甲'.repeat(4000)} ${feedUrl} ${'乙'.repeat(4000)} TAIL`,
    );
    assert.ok(out.length <= DEFAULT_INBOUND_MESSAGE_MAX_CHARS);
    assert.ok(out.includes(feedUrl));
  });

  it('handles several links and overlapping malicious ranges within budget', () => {
    const body = `HEAD ${'https://one.example/a '.repeat(6)}${MALICIOUS_URL} ${MALICIOUS_URL} ${'乙'.repeat(4000)} TAIL`;
    const out = truncateInboundText(body, { maxChars: 300 });
    assert.ok(out.length <= 300);
    assert.ok(out.includes(MALICIOUS_URL));
    assert.ok(out.includes(TRUNCATION_MARKER));
  });

  it('falls back to a bounded slice for a minimum budget and surrogate text', () => {
    const emoji = '😀'.repeat(200);
    const out = truncateInboundText(emoji, { maxChars: 10 });
    assert.ok(out.length <= 64);
    assert.ok(out.includes(TRUNCATION_MARKER));
  });

  it('resolves the env budget and ignores invalid values', () => {
    assert.equal(resolveInboundMaxChars({}), DEFAULT_INBOUND_MESSAGE_MAX_CHARS);
    assert.equal(resolveInboundMaxChars({ INBOUND_MESSAGE_MAX_CHARS: '' }), DEFAULT_INBOUND_MESSAGE_MAX_CHARS);
    assert.equal(resolveInboundMaxChars({ INBOUND_MESSAGE_MAX_CHARS: 'abc' }), DEFAULT_INBOUND_MESSAGE_MAX_CHARS);
    assert.equal(resolveInboundMaxChars({ INBOUND_MESSAGE_MAX_CHARS: '0' }), DEFAULT_INBOUND_MESSAGE_MAX_CHARS);
    assert.equal(resolveInboundMaxChars({ INBOUND_MESSAGE_MAX_CHARS: '1' }), 64);
    assert.equal(resolveInboundMaxChars({ INBOUND_MESSAGE_MAX_CHARS: '2048' }), 2048);
  });
});

describe('oversized inbound message truncation and review', () => {
  for (const contextOn of [true, false]) {
    it(`masks and reviews a 25,000-char padded scam via ${contextOn ? 'context' : 'single-message'} LLM`, async (t) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oversize-inbound-'));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const filePath = path.join(dir, 'recent-context.json');
      const body = paddedScamBody();
      assert.ok(body.length > 25000);
      const maskCalls = [];
      const llmWire = [];
      const recentContext = createRecentContext({ filePath });
      const out = await processIncomingMessage(
        { type: 'chat', body, chatId: '85261234567@c.us', savedContact: false, messageId: 'm-oversize' },
        {
          env: {
            CONTEXT_LLM_ENABLED: contextOn ? '1' : '0',
            LLM_REVIEW_COOLDOWN_MS: '0',
            LLM_REVIEW_MIN_CONFIDENCE: '0.7',
          },
          recentContext,
          maskClient: makeWorkerLimitedMaskClient(maskCalls),
          llmReview: {
            enabled: true,
            apiUrl: 'http://llm.test/v1',
            fetchImpl: async (_url, init) => {
              llmWire.push(JSON.stringify(JSON.parse(init.body)));
              return llmChatResponse({
                action: 'archive',
                label: 'scam',
                should_archive: true,
                strong: true,
                confidence: 0.95,
                reason: 'curated_host_padded_scam',
              })();
            },
          },
          resolveNumber: async () => ({ digits: '85261234567', unresolvedLid: false }),
          archiveChat: async () => {},
          blockContact: async () => ({ renamed: true, blocked: true, muted: true, errors: [] }),
          recordBlock: async () => {},
          operatorMode: 'auto',
        },
      );

      assert.equal(out.heuristic.hit, true);
      assert.equal(out.heuristic.id, 'malicious_host');
      assert.equal(out.llmTrigger.trigger, true);
      assert.equal(out.llmTrigger.skipped, null);
      assert.equal(out.llmReview.ok, true);
      assert.equal(out.llmReview.reason, 'curated_host_padded_scam');
      assert.equal(out.decision.action, 'block');
      assert.equal(out.blocked, true);
      assert.equal(llmWire.length, 1);
      assert.ok(maskCalls.length >= 1);
      for (const batch of maskCalls) {
        for (const text of batch) {
          assert.ok(text.length <= DEFAULT_INBOUND_MESSAGE_MAX_CHARS, `mask input stayed over budget: ${text.length}`);
        }
      }
      const maskedInput = maskCalls.flat().join('\n');
      assert.ok(maskedInput.includes(TRUNCATION_MARKER));
      assert.ok(maskedInput.includes(MALICIOUS_URL));
      for (const wire of llmWire) {
        assertNoRawLeak(wire);
        assert.ok(wire.includes('XXX'));
      }
      const chats = readContextChats(filePath);
      const chat = chats.find((entry) => entry.chatId === '85261234567@c.us');
      assert.ok(chat);
      assert.ok(chat.modelList.every((turn) => turn.body.length <= DEFAULT_INBOUND_MESSAGE_MAX_CHARS));
      assert.ok(chat.receiptList.every((turn) => turn.body.length <= DEFAULT_INBOUND_MESSAGE_MAX_CHARS));
    });
  }

  it('truncates a raw oversized turn inside reviewOpeningMessages before masking', async () => {
    const body = paddedScamBody();
    const maskCalls = [];
    const llmWire = [];
    const reviewed = await reviewOpeningMessages({
      turns: [{ fromMe: false, body }],
      maskClient: makeWorkerLimitedMaskClient(maskCalls),
      env: { LLM_REVIEW_COOLDOWN_MS: '0', LLM_REVIEW_MIN_CONFIDENCE: '0.7' },
      llmOptions: {
        apiUrl: 'http://llm.test/v1',
        fetchImpl: async (_url, init) => {
          llmWire.push(JSON.stringify(JSON.parse(init.body)));
          return llmChatResponse({ action: 'archive', strong: true, confidence: 0.95, reason: 'scam' })();
        },
      },
    });
    assert.equal(reviewed.llmTrigger, undefined);
    assert.equal(reviewed.trigger.trigger, true);
    assert.equal(reviewed.llmReview.ok, true);
    assert.ok(maskCalls[0].every((text) => text.length <= DEFAULT_INBOUND_MESSAGE_MAX_CHARS));
    assert.ok(maskCalls[0][0].includes(MALICIOUS_URL));
    assert.equal(llmWire.length, 1);
    assertNoRawLeak(llmWire[0]);
  });

  it('keeps the PhishTank feed-host note for an oversized current message in context review', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oversize-feed-review-'));
    const feedFile = path.join(dir, 'feed.json');
    const previous = process.env.MALICIOUS_FEED_HOSTS_PATH;
    const feedHost = 'oversize-feed-review.example';
    fs.writeFileSync(feedFile, JSON.stringify({ hosts: [feedHost] }));
    process.env.MALICIOUS_FEED_HOSTS_PATH = feedFile;
    resetMaliciousHostsCache();
    t.after(() => {
      if (previous == null) delete process.env.MALICIOUS_FEED_HOSTS_PATH;
      else process.env.MALICIOUS_FEED_HOSTS_PATH = previous;
      resetMaliciousHostsCache();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const earlierLinks = Array.from(
      { length: 8 },
      (_, index) => `https://legit-link-${index}.example/${'p'.repeat(170)}`,
    ).join(' ');
    const feedUrl = `https://${feedHost}/login`;
    const body = `HEAD ${earlierLinks} ${'甲'.repeat(4000)} ${feedUrl} ${'乙'.repeat(6000)} TAIL`;
    const maskCalls = [];
    const llmWire = [];
    const recentContext = createRecentContext({ filePath: path.join(dir, 'recent-context.json') });
    const out = await processIncomingMessage(
      { type: 'chat', body, chatId: '85261234567@c.us', savedContact: false, messageId: 'm-feed-oversize' },
      {
        env: {
          CONTEXT_LLM_ENABLED: '1',
          LLM_REVIEW_COOLDOWN_MS: '0',
          LLM_REVIEW_MIN_CONFIDENCE: '0.7',
        },
        recentContext,
        maskClient: makeWorkerLimitedMaskClient(maskCalls),
        llmReview: {
          enabled: true,
          apiUrl: 'http://llm.test/v1',
          fetchImpl: async (_url, init) => {
            llmWire.push(JSON.parse(init.body));
            return llmChatResponse({
              action: 'archive',
              label: 'scam',
              should_archive: true,
              strong: true,
              confidence: 0.95,
              reason: 'feed_oversize_scam',
            })();
          },
        },
        resolveNumber: async () => ({ digits: '85261234567', unresolvedLid: false }),
        archiveChat: async () => {},
        recordBlock: async () => {},
        operatorMode: 'auto',
      },
    );
    assert.equal(out.llmReview.ok, true);
    assert.equal(llmWire.length, 1);
    const system = llmWire[0].messages.find((message) => message.role === 'system').content;
    assert.match(system, /message \[1\] leads to a host on the PhishTank verified phishing feed/);
    assert.equal(JSON.stringify(llmWire[0]).includes(feedHost), false);
    assert.ok(maskCalls.flat().some((text) => text.includes(feedUrl)));
  });

  it('passes a raw current-message feed hit into reviewOpeningMessages even when truncation drops the link', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oversize-feed-open-'));
    const feedFile = path.join(dir, 'feed.json');
    const previous = process.env.MALICIOUS_FEED_HOSTS_PATH;
    fs.writeFileSync(feedFile, JSON.stringify({ hosts: ['oversize-feed-open.example'] }));
    process.env.MALICIOUS_FEED_HOSTS_PATH = feedFile;
    resetMaliciousHostsCache();
    t.after(() => {
      if (previous == null) delete process.env.MALICIOUS_FEED_HOSTS_PATH;
      else process.env.MALICIOUS_FEED_HOSTS_PATH = previous;
      resetMaliciousHostsCache();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    let sent = null;
    await reviewOpeningMessages({
      turns: [{ fromMe: false, body: `${'甲'.repeat(5000)} [TRUNCATED] ${'乙'.repeat(5000)}` }],
      maskClient: { maskMessages: async (bodies) => ({ messages: bodies.map(() => ({ spans: [] })) }) },
      llmOptions: {
        apiUrl: 'http://llm.test/v1',
        fetchImpl: async (_url, init) => {
          sent = JSON.parse(init.body);
          return llmChatResponse({
            action: 'no_action',
            confidence: 0.9,
            reason: 'ok',
          })();
        },
      },
      feedHit: true,
      env: {},
    });
    const system = sent.messages.find((message) => message.role === 'system').content;
    assert.match(system, /message \[1\] leads to a host on the PhishTank verified phishing feed/);
  });

  it('caps oversized turn bodies persisted to recent-context.json', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oversize-context-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const filePath = path.join(dir, 'recent-context.json');
    const recent = createRecentContext({ filePath });
    const huge = `HEAD ${'甲'.repeat(25000)} ${MALICIOUS_URL} ${'乙'.repeat(25000)} TAIL`;
    recent.push('capped@c.us', huge, { messageId: 'in-1' });
    recordOutgoingMessage(
      { type: 'chat', chatId: 'capped@c.us', body: huge, messageId: 'out-1' },
      { recentContext: recent },
    );
    const chats = readContextChats(filePath);
    const chat = chats.find((entry) => entry.chatId === 'capped@c.us');
    assert.ok(chat);
    assert.equal(chat.modelList.length, 2);
    assert.equal(chat.receiptList.length, 1);
    for (const turn of [...chat.modelList, ...chat.receiptList]) {
      assert.ok(turn.body.length <= DEFAULT_INBOUND_MESSAGE_MAX_CHARS);
      assert.ok(turn.body.startsWith('HEAD'));
      assert.ok(turn.body.endsWith('TAIL'));
      assert.ok(turn.body.includes(TRUNCATION_MARKER));
      assert.ok(turn.body.includes(MALICIOUS_URL));
    }
    for (const turn of recent.recent('capped@c.us')) {
      assert.ok(turn.body.length <= DEFAULT_INBOUND_MESSAGE_MAX_CHARS);
    }
    const reloaded = createRecentContext({ filePath });
    for (const turn of reloaded.recent('capped@c.us')) {
      assert.ok(turn.body.length <= DEFAULT_INBOUND_MESSAGE_MAX_CHARS);
      assert.ok(turn.body.includes(TRUNCATION_MARKER));
    }
  });

  it('keeps a defanged link from the omitted middle', () => {
    for (const link of ['hxxps://evil-bank[.]example/login', 'evil-bank[.]com/login']) {
      const text = `${'甲'.repeat(3000)} ${link} ${'乙'.repeat(3000)}`;
      assert.ok(truncateInboundText(text).includes(link), link);
    }
  });
});
