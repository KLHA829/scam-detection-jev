'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const log = require('./log');
const { processIncomingMessage } = require('./handle-incoming');
const { createStubJevlikeClient } = require('../stub-jevlike');
const { llmChatResponse, scamLlmFetch } = require('./test-llm');

async function captureConsole(fn) {
  const lines = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  console.log = (...args) => lines.push(args.join(' '));
  console.warn = (...args) => lines.push(args.join(' '));
  console.error = (...args) => lines.push(args.join(' '));
  try {
    await fn();
  } finally {
    console.log = orig.log;
    console.warn = orig.warn;
    console.error = orig.error;
  }
  return lines;
}

describe('log PII redaction', () => {
  it('adds ISO timestamps and redacts identifiers, names, and transcript fields', async () => {
    const rawJid = '85261234567@c.us';
    const rawDigits = '85261234567';
    const redactedId = log.redactId(rawJid);
    assert.match(redactedId, /^id#[0-9a-f]{8}$/);
    assert.equal(redactedId, log.redactId(rawDigits));
    assert.equal(redactedId, log.redactId('+852 6123 4567'));
    assert.notEqual(redactedId, log.redactId('85261234568'));
    assert.equal(log.redactId(redactedId), redactedId);
    assert.equal(log.redactId(null), null);
    assert.equal(log.redactId(''), '');
    assert.equal(log.redactId({}), '[redacted]');
    assert.equal(log.redactId(85261234567), redactedId);

    const lines = await captureConsole(() => {
      log.info('message inbound', {
        chatId: rawJid,
        digits: rawDigits,
        contactName: '陳大文',
        body: 'SECRET_TRANSCRIPT_BODY',
        redacted: '[1] other: 我係<NAME_1> 電話 <PHONE_1>',
        message: `contact ${rawJid} or +852 6123 4567`,
      });
      log.warn(`failed for ${rawDigits}`);
      log.ok('plain 2026-12-23');
      log.error('extra text', 'chat 85261234567@c.us phone 6123 4567');
    });
    const all = lines.join('\n');
    assert.equal(lines.length, 4);
    for (const line of lines) {
      assert.match(line, /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] \[(?:SCAN|WARN|INFO|OK|ERROR)\]/);
    }
    assert.match(lines[0], /\[INFO\] message inbound/);
    assert.doesNotMatch(all, /85261234567/);
    assert.doesNotMatch(all, /6123 4567/);
    assert.doesNotMatch(all, /陳大文/);
    assert.doesNotMatch(all, /SECRET_TRANSCRIPT_BODY/);
    assert.doesNotMatch(all, /<PHONE_1>/);
    assert.match(lines[0], new RegExp(redactedId));
    assert.match(lines[2], /plain 2026-12-23/);
  });

  it('redacts nested extras, arrays, and circular values safely', async () => {
    const circular = { chatId: '85261234567@c.us', contactName: '陳大文', items: ['91234567'] };
    circular.self = circular;
    assert.equal(log.redactText(''), '');
    assert.equal(log.redactText(null), null);
    assert.equal(log.redactText('plain'), 'plain');
    assert.equal(log.redactText('date 2026-12-23'), 'date 2026-12-23');
    assert.doesNotMatch(log.redactText('call 9123 4567 or 85261234567@c.us'), /9123 4567|85261234567/);
    assert.equal(log.redactExtra({ messages: 3 }).messages, 3);
    assert.deepEqual(
      log.redactExtra({ nested: { digits: '85261234567', body: 'secret' }, list: ['85261234567@c.us'] }),
      {
        nested: { digits: log.redactId('85261234567'), body: '[redacted]' },
        list: [log.redactId('85261234567@c.us')],
      },
    );
    const lines = await captureConsole(() => {
      log.info('circular extra', circular);
    });
    assert.equal(lines.length, 1);
    assert.doesNotMatch(lines[0], /85261234567|陳大文|91234567/);
    assert.match(lines[0], /\[circular\]/);
  });

  it('redacts formatted phones and preserves ISO/hyphenated timestamps', () => {
    const redacted = log.redactId('85261234567');
    assert.equal(log.redactText('+852 (6123) 4567'), redacted);
    assert.equal(log.redactText('852.6123.4567'), redacted);
    assert.equal(log.redactText('call (+852)  (6123)  4567'), `call ${redacted}`);
    assert.equal(log.redactText('multi  +852   (6123)   4567'), `multi  ${redacted}`);
    assert.equal(log.redactText('2026-12-23 10:00:00'), '2026-12-23 10:00:00');
    assert.equal(log.redactText('2026-12-23T10:00:00Z'), '2026-12-23T10:00:00Z');
    assert.equal(
      log.redactText('at 2026-12-23 10:00:00.123+08:00 done'),
      'at 2026-12-23 10:00:00.123+08:00 done',
    );
    assert.equal(
      log.redactText('2026-12-23 10:00:00 call +852 (6123) 4567'),
      `2026-12-23 10:00:00 call ${redacted}`,
    );
  });

  it('keeps raw phone digits, chatIds, and transcripts out of default inbound logs', async () => {
    const chatId = '85261234567@c.us';
    const digits = '85261234567';
    const sentinel = 'SECRET_TRANSCRIPT_SENTINEL_123';
    const contactName = '陳大文';
    const env = {
      CONTEXT_LLM_ENABLED: 'false',
      LLM_REVIEW_ENABLED: 'true',
      LLM_REVIEW_MIN_CONFIDENCE: '0.7',
      LLM_REVIEW_COOLDOWN_MS: '0',
      HEURISTIC_ENABLED: 'true',
    };

    const lines = await captureConsole(async () => {
      await processIncomingMessage(
        {
          type: 'chat',
          body: `${sentinel} 電話 91234567`,
          chatId,
          savedContact: false,
          messageId: 'log-pii-benign',
          pushName: contactName,
        },
        {
          env,
          maskClient: createStubJevlikeClient(),
          llmReview: {
            enabled: true,
            apiUrl: 'http://llm.test/v1',
            fetchImpl: llmChatResponse({ label: 'not_scam', confidence: 0.9, should_archive: false, reason: 'benign' }),
          },
          resolveNumber: async () => ({ digits, unresolvedLid: false }),
          archiveChat: async () => {},
        },
      );

      await processIncomingMessage(
        {
          type: 'chat',
          body: `按此 https://malicious-block-test.invalid/login ${sentinel}`,
          chatId,
          savedContact: false,
          messageId: 'log-pii-block',
          pushName: contactName,
        },
        {
          env,
          maskClient: createStubJevlikeClient(),
          llmReview: {
            enabled: true,
            apiUrl: 'http://llm.test/v1',
            fetchImpl: scamLlmFetch(),
          },
          resolveNumber: async () => ({ digits, unresolvedLid: false }),
          archiveChat: async () => {},
          blockContact: async () => ({ renamed: true, blocked: true, muted: true, errors: [] }),
          recordBlock: async () => {},
        },
      );

      await processIncomingMessage(
        {
          type: 'chat',
          body: `${sentinel} 電話 91234567`,
          chatId,
          savedContact: false,
          messageId: 'log-pii-mask-fail',
          pushName: contactName,
        },
        {
          env,
          maskClient: {
            async maskMessages() {
              throw new Error(`mask failed for ${chatId}`);
            },
          },
          llmReview: {
            enabled: true,
            apiUrl: 'http://llm.test/v1',
            fetchImpl: async () => {
              throw new Error('must not call llm');
            },
          },
          resolveNumber: async () => ({ digits, unresolvedLid: false }),
          archiveChat: async () => {},
        },
      );
    });

    const all = lines.join('\n');
    assert.ok(lines.length > 0);
    assert.match(all, /message inbound/);
    assert.match(all, /blocked contact \(malicious_host\)/);
    assert.match(all, /id#[0-9a-f]{8}/);
    assert.doesNotMatch(all, new RegExp(chatId));
    assert.doesNotMatch(all, new RegExp(digits));
    assert.doesNotMatch(all, /91234567/);
    assert.doesNotMatch(all, new RegExp(sentinel));
    assert.doesNotMatch(all, new RegExp(contactName));
    assert.doesNotMatch(all, /<(?:PHONE|NAME|PII)_\d+>/);
    assert.doesNotMatch(all, /mask failed for 8526/);
  });
});
