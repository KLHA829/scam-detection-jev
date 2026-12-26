'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');

const { explainSuspicion } = require('./pipeline/review-guide');
const {
  optionLabels,
  SETUP_OPTIONS,
  localFacts,
  parseSetupChoice,
} = require('./core/review-prompt');
const { defaultReviewQueuePath, createReviewQueue } = require('./store/review-queue');
const { reviewContactName } = require('./operator/deliver-review');
const { defaultOperatorModePath } = require('./store/operator-mode');
const {
  serializedId,
  messageIdOf,
  parentIdFromVote,
  selectedVoteNames,
  routeSelfText,
  routeVote,
} = require('./operator/self-chat');
const { JevlikeClient, JevlikeError } = require('./clients/jevlike-client');
const { createActionPacer } = require('./core/action-pacer');
const { isLidId } = require('./core/lid');
const log = require('./core/log');
const { startStubServer } = require('../stub-jevlike');
const { defaultBlockLogPath } = require('./store/block-log');
const { heuristicEnabled } = require('./pipeline/link-rules');
const { blockEnabled } = require('./core/block-policy');
const { maskMessagesForLlm } = require('./pipeline/context-llm');
const { spawnSync } = require('child_process');
const fs = require('fs');

describe('review and routing helpers', () => {
  it('keeps the latest guide bodies and names a block contact', () => {
    assert.deepEqual(optionLabels(SETUP_OPTIONS), ['每次問我先', '幫我自動處理']);
    assert.equal(parseSetupChoice('每次問我先'), 'guided');
    assert.equal(parseSetupChoice('幫我自動處理（建議）'), 'auto');
    // Polls sent with the earlier wording must still be answerable.
    assert.equal(parseSetupChoice('逐條問我'), 'guided');
    assert.equal(parseSetupChoice('自動封鎖同封存'), 'auto');
    const facts = localFacts({
      decision: { action: 'archive', archiveReason: 'llm_review_scam' },
      savedContact: true,
      pushName: 'Ada',
      digits: '85260000000',
    });
    assert.match(facts, /Ada/);
    assert.doesNotMatch(facts, /分數/);
    assert.equal(
      reviewContactName({
        savedContact: false,
        decision: { contactName: '封鎖·惡意域名' },
      }),
      '封鎖·惡意域名',
    );
    assert.equal(reviewContactName({ savedContact: true }), null);
  });

  it('routes a self-chat quote and a single poll vote', () => {
    assert.equal(serializedId({ _serialized: 'abc' }), 'abc');
    assert.equal(messageIdOf({ id: 'm1' }), 'm1');
    assert.equal(parentIdFromVote({ parentMessageId: 'poll-9' }), 'poll-9');
    assert.deepEqual(selectedVoteNames({ selectedOptions: [{ name: '只封存' }, '留低'] }), ['只封存', '留低']);
    const queue = createReviewQueue({ filePath: path.join(os.tmpdir(), `audit-q-${process.pid}.json`) });
    queue.add({ pollId: 'poll-9', messageId: 'm', chatId: 'c', resolved: false });
    assert.equal(routeSelfText({ body: '設定' }).kind, 'reconfigure');
    assert.equal(
      routeSelfText({ body: '2', quotedId: 'poll-9', queue }).kind,
      'review',
    );
    assert.equal(
      routeVote(
        { selectedOptions: [{ name: '只封存' }], parentMessage: { id: 'poll-9' } },
        { queue },
      ).choice,
      'archive',
    );
  });
});

describe('mask and score clients', () => {
  it('rejects a mask payload that would leave the text raw', async () => {
    const client = new JevlikeClient({
      baseURL: 'http://mask.test',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ messages: [{}] });
        },
      }),
    });
    await assert.rejects(() => client.maskMessages(['電話91234567']), JevlikeError);
    assert.throws(() => maskMessagesForLlm(['電話91234567'], { messages: [{}] }), /incomplete mask/);
    const explained = await explainSuspicion({
      messages: ['電話91234567'],
      maskClient: client,
      llmOptions: {
        apiUrl: 'http://llm.test/v1',
        fetchImpl: async () => {
          throw new Error('should not be called');
        },
      },
      env: {},
    });
    assert.equal(explained.skipped, 'mask_failed');
  });

  it('checks health and masks through the stub server', async () => {
    const server = await startStubServer({ port: 0 });
    try {
      const port = server.address().port;
      const health = await fetch(`http://127.0.0.1:${port}/health`);
      const healthJson = await health.json();
      assert.equal(healthJson.ok, true);
      assert.equal(healthJson.pii_mask, true);
      const masked = await fetch(`http://127.0.0.1:${port}/v1/mask`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: ['電話91234567'] }),
      });
      const maskJson = await masked.json();
      assert.ok(Array.isArray(maskJson.messages[0].spans));
    } finally {
      await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
});

describe('small pure helpers', () => {
  it('covers paths, pacing, lids, and intent edges', async () => {
    assert.match(defaultReviewQueuePath({ REVIEW_QUEUE_PATH: '/tmp/q.json' }), /q\.json$/);
    assert.match(defaultOperatorModePath({ OPERATOR_MODE_PATH: '/tmp/mode.json' }), /mode\.json$/);
    assert.match(defaultBlockLogPath({ BOT_STATE_DB_PATH: '/tmp/blocks.jsonl' }), /blocks\.jsonl$/);
    assert.equal(heuristicEnabled({ HEURISTIC_ENABLED: 'false' }), false);
    assert.equal(blockEnabled({ BLOCK_ENABLED: '0' }), false);
    assert.equal(isLidId('123@lid'), true);

    const lines = [];
    const orig = { log: console.log, warn: console.warn, error: console.error };
    console.log = (line) => lines.push(line);
    console.warn = (line) => lines.push(line);
    console.error = (line) => lines.push(line);
    try {
      log.scan('s', { n: 1 });
      log.info('i');
      log.ok('o');
      log.warn('w');
      log.error('e');
    } finally {
      console.log = orig.log;
      console.warn = orig.warn;
      console.error = orig.error;
    }
    assert.deepEqual(
      lines.map((line) => line.split(' ')[1]),
      ['[SCAN]', '[INFO]', '[OK]', '[WARN]', '[ERROR]'],
    );
    for (const line of lines) {
      assert.match(line, /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] /);
    }

    const order = [];
    const pacer = createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } });
    await pacer.exclusive(async () => {
      order.push('a');
    });
    await pacer.exclusive(async () => {
      order.push('b');
    });
    assert.deepEqual(order, ['a', 'b']);
    assert.equal(pacer.gapMs, 0);
  });
});

describe('review-eval script', () => {
  const envWithoutLlmCredentials = () => {
    const env = { ...process.env };
    for (const name of [
      'LLM_REVIEW_API_URL',
      'OPENAI_BASE_URL',
      'OPENAI_API_BASE',
      'LLM_REVIEW_API_KEY',
      'OPENAI_API_KEY',
    ]) {
      delete env[name];
    }
    return env;
  };

  it('scores a tiny labelled file without calling an LLM', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-eval-'));
    const file = path.join(dir, 'run.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        real_test: [
          { label: 1, context: '請把驗證碼發給我 91234567' },
          { label: 0, context: '今晚食飯' },
        ],
      }),
    );
    const out = spawnSync(
      process.execPath,
      [
        'scripts/review-eval.js',
        '--from-run',
        file,
        '--split',
        'real_test',
        '--llm',
        'off',
        '--mode',
        'off',
      ],
      { cwd: path.join(__dirname, '..'), encoding: 'utf8' },
    );
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /2 \/ 1 \/ 1/);
    assert.match(out.stdout, /stage2 triggered +0 \(0\.0%\)/);
  });

  it('does not call the LLM when --mode is omitted, even with --llm live', () => {
    const out = spawnSync(
      process.execPath,
      ['scripts/review-eval.js', '--llm', 'live'],
      { cwd: path.join(__dirname, '..'), encoding: 'utf8', env: envWithoutLlmCredentials() },
    );
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /stage2=off \| llm=live/);
    assert.match(out.stdout, /LLM calls made +0\n/);
  });

  for (const [name, extraEnv] of [
    ['without credentials', {}],
    ['with a blank API URL', { LLM_REVIEW_API_URL: '   ' }],
  ]) {
    it(`builds a dry-run request and does not send it ${name}`, () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-eval-dry-'));
      const file = path.join(dir, 'run.json');
      fs.writeFileSync(
        file,
        JSON.stringify({
          real_test: [{ label: 1, context: '今晚方便傾兩句嗎？我電話 91234567' }],
        }),
      );
      const out = spawnSync(
        process.execPath,
        [
          'scripts/review-eval.js',
          '--from-run',
          file,
          '--split',
          'real_test',
          '--llm',
          'dry',
          '--mode',
          'all',
        ],
        {
          cwd: path.join(__dirname, '..'),
          encoding: 'utf8',
          env: { ...envWithoutLlmCredentials(), ...extraEnv },
        },
      );
      assert.equal(out.status, 0, out.stderr);
      assert.match(out.stdout, /dry run/);
      assert.match(out.stdout, /LLM transport failures \(=unknown\) +0\n/);
      assert.match(out.stdout, /建好 1 個 request/);
      assert.match(out.stdout, /<PHONE_1>/);
      assert.match(out.stdout, /0\/0 {2}\(n\/a\)/);
      assert.doesNotMatch(out.stdout, /NaN/);
    });
  }

  it('rejects the retired triggers mode', () => {
    const out = spawnSync(
      process.execPath,
      ['scripts/review-eval.js', '--mode', 'triggers'],
      { cwd: path.join(__dirname, '..'), encoding: 'utf8' },
    );
    assert.equal(out.status, 1);
    assert.match(out.stderr, /unsupported --mode triggers; expected off or all/);
  });

  it('refuses an empty split before writing a table', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-eval-empty-'));
    const file = path.join(dir, 'run.json');
    const outFile = path.join(dir, 'out.json');
    fs.writeFileSync(file, JSON.stringify({ real_test: [] }));
    const out = spawnSync(
      process.execPath,
      [
        'scripts/review-eval.js',
        '--from-run',
        file,
        '--split',
        'real_test',
        '--llm',
        'off',
        '--out',
        outFile,
      ],
      { cwd: path.join(__dirname, '..'), encoding: 'utf8' },
    );
    assert.equal(out.status, 1);
    assert.match(out.stderr, /split real_test is empty/);
    assert.equal(fs.existsSync(outFile), false);
  });
});

describe('stub server rejects a bad mask body', () => {
  it('returns 422 for a non-list', async () => {
    const server = await startStubServer({ port: 0 });
    try {
      const port = server.address().port;
      const res = await fetch(`http://127.0.0.1:${port}/v1/mask`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: 'nope' }),
      });
      assert.equal(res.status, 422);
      const missing = await fetch(`http://127.0.0.1:${port}/nope`);
      assert.equal(missing.status, 404);
    } finally {
      await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
});
