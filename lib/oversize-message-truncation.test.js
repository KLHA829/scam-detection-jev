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
} = require('./inbound-text');
const { createRecentContext, reviewOpeningMessages } = require('./context-llm');
const { processIncomingMessage, recordOutgoingMessage } = require('./handle-incoming');
const { createStubJevlikeClient } = require('../stub-jevlike');
const { llmChatResponse } = require('./test-llm');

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
      const disk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const chat = disk.chats.find((entry) => entry.chatId === '85261234567@c.us');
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
    const disk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const chat = disk.chats.find((entry) => entry.chatId === 'capped@c.us');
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
});
