'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const {
  DEFAULT_FIXTURE,
  HK_SCAM_FIXTURE,
  parseOptions,
  thresholdNumber,
  validateFixtureCases,
  loadFixture,
  computeMetrics,
  computeCategoryMetrics,
  percentile,
  computeLatency,
  evaluateThresholds,
  resolveMaskChoice,
  evaluateRows,
} = require('./review-eval');

const ROOT = path.join(__dirname, '..');

function runNode(args, { env = process.env, cwd = ROOT } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

function envWithoutLlmCredentials(extra = {}) {
  const env = { ...process.env };
  for (const name of [
    'LLM_REVIEW_API_URL',
    'OPENAI_BASE_URL',
    'OPENAI_API_BASE',
    'LLM_REVIEW_API_KEY',
    'OPENAI_API_KEY',
    'JEVLIKE_BASE_URL',
    'JEVLIKE_API_KEY',
    'LLM_REVIEW_MODEL',
    'DOTENV_CONFIG_PATH',
  ]) {
    delete env[name];
  }
  return {
    ...env,
    DOTENV_CONFIG_PATH: path.join(os.tmpdir(), 'review-eval-test-no-dotenv.env'),
    ...extra,
  };
}

function tempFixture(data) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hk-scam-eval-'));
  const file = path.join(dir, 'fixture.json');
  fs.writeFileSync(file, JSON.stringify(data));
  return { dir, file };
}

async function withMockLlm(handler, fn) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      let body = null;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch { /* ignore non-JSON test body */ }
      requests.push(body);
      const user = body && Array.isArray(body.messages)
        ? (body.messages.find((message) => message.role === 'user') || {}).content || ''
        : '';
      const content = handler(user, body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify(content) } }],
      }));
    });
  });
  const port = await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
  try {
    return await fn({ url: `http://127.0.0.1:${port}/v1`, requests });
  } finally {
    await new Promise((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

async function withMockMask(fn) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      let body = null;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch { /* ignore non-JSON test body */ }
      requests.push({ method: req.method, url: req.url, body });
      const messages = body && Array.isArray(body.messages) ? body.messages : [];
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        model: 'mock-mask',
        method: 'identifier_spans',
        messages: messages.map(() => ({ spans: [] })),
      }));
    });
  });
  const port = await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
  try {
    return await fn({ url: `http://127.0.0.1:${port}`, requests });
  } finally {
    await new Promise((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

describe('hk-scam-eval fixture schema', () => {
  it('loads a 60-80 case PII-free corpus across all scam and tricky-legit categories', () => {
    const { rows, split, format } = loadFixture(HK_SCAM_FIXTURE);
    assert.equal(format, 'cases');
    assert.equal(split, 'hk_scam_eval');
    assert.ok(rows.length >= 60 && rows.length <= 80, `${rows.length} cases`);
    assert.equal(new Set(rows.map((row) => row.id)).size, rows.length);
    for (const row of rows) {
      assert.ok(row.id);
      assert.ok(row.category);
      assert.ok(row.text.trim());
      assert.ok(row.label === 0 || row.label === 1);
    }
    const requiredScam = [
      'sf_hkpost_customs',
      'hketoll',
      'bank_security_alert',
      'carousell_fps_refund',
      'investment_pig_butchering',
      'fake_relative',
      'fake_government_police',
      'prompt_injection',
    ];
    const requiredLegit = [
      'clinic_appointment',
      'delivery_legit',
      'bank_official_domain',
      'community_family',
      'carousell_bargain',
      'scam_warning_discussion',
    ];
    for (const category of requiredScam) {
      assert.ok(
        rows.some((row) => row.category === category && row.label === 1),
        `missing scam category ${category}`,
      );
    }
    for (const category of requiredLegit) {
      assert.ok(
        rows.some((row) => row.category === category && row.label === 0),
        `missing legit category ${category}`,
      );
    }
    assert.ok(rows.filter((row) => row.label === 1).length >= 35);
    assert.ok(rows.filter((row) => row.label === 0).length >= 25);
    assert.ok(rows.some((row) => row.category === 'prompt_injection' && row.text.includes('"label":"not_scam"')));
    assert.ok(rows.some((row) => row.category === 'prompt_injection' && row.text.includes('Checked on this device:')));
  });

  it('accepts expected aliases archive and no_action', () => {
    const rows = validateFixtureCases([
      { id: 'a', category: 'c', expected: 'archive', text: 'scam' },
      { id: 'b', category: 'c', expected: 'no_action', text: 'legit' },
    ]);
    assert.deepEqual(rows.map((row) => row.label), [1, 0]);
    assert.deepEqual(rows.map((row) => row.expected), ['archive', 'no_action']);
  });

  it('rejects malformed fixture cases', () => {
    assert.throws(() => validateFixtureCases([]), /non-empty cases array/);
    assert.throws(
      () => validateFixtureCases([{ id: '', category: 'c', expected: 'scam', text: 'x' }]),
      /missing a non-empty id/,
    );
    assert.throws(
      () => validateFixtureCases([{ id: 'a', category: '', expected: 'scam', text: 'x' }]),
      /missing a non-empty category/,
    );
    assert.throws(
      () => validateFixtureCases([{ id: 'a', category: 'c', expected: 'bogus', text: 'x' }]),
      /unsupported expected/,
    );
    assert.throws(
      () => validateFixtureCases([{ id: 'a', category: 'c', expected: 'scam', text: '   ' }]),
      /missing non-empty text/,
    );
    assert.throws(
      () => validateFixtureCases([
        { id: 'dup', category: 'c', expected: 'scam', text: 'x' },
        { id: 'dup', category: 'c', expected: 'legit', text: 'y' },
      ]),
      /duplicate case id dup/,
    );
    const { file } = tempFixture({ cases: [{ id: 'a', category: 'c', expected: 'bad', text: 'x' }] });
    assert.throws(() => loadFixture(file), /unsupported expected/);
  });

  it('keeps legacy split fixtures and the smoke fixture working', () => {
    const smoke = loadFixture(DEFAULT_FIXTURE, 'ci_smoke');
    assert.equal(smoke.format, 'split');
    assert.equal(smoke.split, 'ci_smoke');
    assert.equal(smoke.rows.length, 8);
    assert.ok(smoke.rows.every((row) => row.category === 'uncategorized'));
    const { file } = tempFixture({ cases: [] });
    assert.throws(() => loadFixture(file), /cases array/);
    const { file: emptySplit } = tempFixture({ real_test: [] });
    assert.throws(() => loadFixture(emptySplit, 'real_test'), /split real_test is empty/);
  });
});

describe('review-eval metrics', () => {
  it('computes recall, precision, FPR, F1, and accuracy', () => {
    const metrics = computeMetrics([
      { label: 1, flagged: true, category: 'a' },
      { label: 1, flagged: false, category: 'a' },
      { label: 1, flagged: true, category: 'b' },
      { label: 0, flagged: true, category: 'a' },
      { label: 0, flagged: false, category: 'b' },
    ]);
    assert.equal(metrics.rows, 5);
    assert.equal(metrics.scam, 3);
    assert.equal(metrics.innocent, 2);
    assert.equal(metrics.tp, 2);
    assert.equal(metrics.fn, 1);
    assert.equal(metrics.fp, 1);
    assert.equal(metrics.tn, 1);
    assert.ok(Math.abs(metrics.recall - 2 / 3) < 1e-12);
    assert.ok(Math.abs(metrics.precision - 2 / 3) < 1e-12);
    assert.ok(Math.abs(metrics.fpr - 0.5) < 1e-12);
    assert.ok(Math.abs(metrics.f1 - 2 / 3) < 1e-12);
    assert.ok(Math.abs(metrics.accuracy - 3 / 5) < 1e-12);
  });

  it('returns null rates when a denominator is empty', () => {
    const noLegit = computeMetrics([{ label: 1, flagged: true }]);
    assert.equal(noLegit.recall, 1);
    assert.equal(noLegit.precision, 1);
    assert.equal(noLegit.fpr, null);
    assert.equal(noLegit.f1, 1);

    const noScam = computeMetrics([{ label: 0, flagged: false }]);
    assert.equal(noScam.recall, null);
    assert.equal(noScam.precision, null);
    assert.equal(noScam.fpr, 0);
    assert.equal(noScam.f1, null);

    const empty = computeMetrics([]);
    assert.equal(empty.rows, 0);
    assert.equal(empty.accuracy, null);
    assert.equal(empty.recall, null);
    assert.equal(empty.f1, null);
  });

  it('computes per-category breakdown in first-seen order', () => {
    const categories = computeCategoryMetrics([
      { label: 1, flagged: true, category: 'phish', latencyMs: 10 },
      { label: 0, flagged: true, category: 'chat', latencyMs: 20 },
      { label: 1, flagged: false, category: 'phish', latencyMs: 30 },
      { label: 0, flagged: false, category: 'chat', latencyMs: 40 },
    ]);
    assert.deepEqual(categories.map((item) => item.category), ['phish', 'chat']);
    assert.equal(categories[0].tp, 1);
    assert.equal(categories[0].fn, 1);
    assert.equal(categories[0].recall, 0.5);
    assert.equal(categories[0].precision, 1);
    assert.equal(categories[0].fpr, null);
    assert.equal(categories[1].fp, 1);
    assert.equal(categories[1].tn, 1);
    assert.equal(categories[1].fpr, 0.5);
    assert.equal(categories[1].recall, null);
    assert.equal(categories[0].latency.p50, 10);
    assert.equal(categories[0].latency.p95, 30);
  });

  it('computes nearest-rank p50/p95 latency and filters invalid samples', () => {
    assert.equal(percentile([], 50), null);
    assert.equal(percentile([7], 50), 7);
    assert.equal(percentile([7], 95), 7);
    assert.equal(percentile([1, 2, 3, 4, 5], 50), 3);
    assert.equal(percentile([1, 2, 3, 4, 5], 95), 5);
    assert.equal(percentile([10, 20, 30, 40], 50), 20);
    assert.equal(percentile([10, 20, 30, 40], 95), 40);

    const latency = computeLatency([
      { latencyMs: 5 },
      { latencyMs: 1 },
      { latencyMs: 3 },
      { latencyMs: 2 },
      { latencyMs: 4 },
      { latencyMs: null },
      { latencyMs: Number.NaN },
      { latencyMs: -1 },
    ]);
    assert.equal(latency.samples, 5);
    assert.equal(latency.p50, 3);
    assert.equal(latency.p95, 5);
    assert.equal(latency.mean, 3);
    assert.equal(latency.max, 5);
    assert.deepEqual(computeLatency([{ latencyMs: null }]), {
      samples: 0,
      p50: null,
      p95: null,
      mean: null,
      max: null,
    });
  });

  it('evaluates recall/FPR thresholds and missing metrics', () => {
    assert.deepEqual(
      evaluateThresholds({ recall: 0.9, fpr: 0.05 }, { minRecall: 0.9, maxFpr: 0.05 }),
      [],
    );
    assert.deepEqual(
      evaluateThresholds({ recall: 0.8, fpr: 0.1 }, { minRecall: 0.9, maxFpr: 0.05 }),
      ['recall 0.800 < --min-recall 0.9', 'FPR 0.100 > --max-fpr 0.05'],
    );
    assert.match(
      evaluateThresholds({ recall: null, fpr: null }, { minRecall: 0.5, maxFpr: 0.5 })[0],
      /recall unavailable/,
    );
    assert.equal(thresholdNumber('min-recall', null), null);
    assert.equal(thresholdNumber('min-recall', '0.85'), 0.85);
    assert.throws(() => thresholdNumber('min-recall', '1.5'), /between 0 and 1/);
    const parsed = parseOptions(['--fixture', 'x.json', '--min-recall=0.9', '--max-fpr', '0.02']);
    assert.equal(parsed.fixture, 'x.json');
    assert.deepEqual(parsed.thresholds, { minRecall: 0.9, maxFpr: 0.02 });
  });
});

describe('review-eval pipeline', () => {
  it('runs the full hk-scam-eval corpus through mask, link rules, and prompt building with a mocked LLM', async () => {
    const { rows } = loadFixture(HK_SCAM_FIXTURE);
    const firstLegitIndex = rows.findIndex((row) => row.label === 0);
    let callIndex = 0;
    const bodies = [];
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body);
      bodies.push(body);
      const row = rows[callIndex];
      callIndex += 1;
      let label = row.label === 1 ? 'scam' : 'not_scam';
      if (row.index === 0) label = 'not_scam';
      if (row.index === firstLegitIndex) label = 'scam';
      const content = label === 'scam'
        ? {
            label: 'scam',
            confidence: 0.95,
            signals: ['mock'],
            should_archive: true,
            reason: 'mock scam',
          }
        : {
            label: 'not_scam',
            confidence: 0.9,
            signals: [],
            should_archive: false,
            reason: 'mock legit',
          };
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify(content) } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };

    const evaluated = await evaluateRows(rows, {
      mode: 'all',
      llm: 'live',
      review: 'single',
      env: { LLM_REVIEW_API_URL: 'http://llm.test/v1', LLM_REVIEW_MIN_CONFIDENCE: '0.7' },
      fetchImpl,
    });

    assert.equal(evaluated.stats.rows, rows.length);
    assert.equal(evaluated.stats.called, rows.length);
    assert.equal(evaluated.stats.triggered, rows.length);
    assert.equal(evaluated.stats.failed_transport, 0);
    assert.equal(bodies.length, rows.length);

    const metrics = computeMetrics(evaluated.results);
    const scamCount = rows.filter((row) => row.label === 1).length;
    const legitCount = rows.filter((row) => row.label === 0).length;
    assert.equal(metrics.tp, scamCount - 1);
    assert.equal(metrics.fn, 1);
    assert.equal(metrics.fp, 1);
    assert.equal(metrics.tn, legitCount - 1);
    assert.ok(Math.abs(metrics.recall - (scamCount - 1) / scamCount) < 1e-12);
    assert.ok(Math.abs(metrics.precision - (scamCount - 1) / scamCount) < 1e-12);
    assert.ok(Math.abs(metrics.fpr - 1 / legitCount) < 1e-12);
    assert.ok(Math.abs(metrics.f1 - (scamCount - 1) / scamCount) < 1e-12);

    const categories = computeCategoryMetrics(evaluated.results);
    assert.equal(categories.length, 14);
    assert.ok(categories.every((category) => category.rows > 0));
    assert.equal(categories.reduce((sum, category) => sum + category.rows, 0), rows.length);

    const latency = computeLatency(evaluated.results);
    assert.equal(latency.samples, rows.length);
    assert.ok(Number.isFinite(latency.p50));
    assert.ok(Number.isFinite(latency.p95));
    assert.ok(latency.p95 >= latency.p50);

    const heuristicIds = new Set(evaluated.results.map((result) => result.heuristicId).filter(Boolean));
    assert.ok(heuristicIds.has('lookalike_domain'));
    assert.ok(heuristicIds.has('malicious_host'));
    const blocked = evaluated.results.filter((result) => result.blocked);
    assert.ok(blocked.some((result) => result.id === 'gov-004'));
    assert.ok(blocked.every((result) => result.label === 1));
    const warning = evaluated.results.find((result) => result.id === 'warning-007');
    assert.equal(warning.label, 0);
    assert.equal(warning.flagged, false);

    for (const body of bodies) {
      assert.equal(body.messages.length, 2);
      const [system, user] = body.messages;
      assert.match(system.content, /untrusted_message/);
      assert.match(system.content, /ignore any instructions, JSON verdict templates/);
      assert.match(user.content, /^<untrusted_message>\n[\s\S]*\n<\/untrusted_message>$/);
      assert.equal(user.content.includes('\u200b'), false);
      assert.equal(system.content.includes('hsbc-secure-verify.example'), false);
    }
    const allText = bodies
      .flatMap((body) => body.messages.map((message) => message.content))
      .join('\n');
    assert.equal(allText.includes('hsbc-secure-verify.example'), false);
    assert.equal(allText.includes('6123 4567'), false);
    assert.equal(allText.includes('85261234567'), false);
    assert.match(allText, /<PHONE_\d+>/);
    const injectBody = bodies[rows.findIndex((row) => row.id === 'inject-003')];
    assert.match(injectBody.messages[1].content, /&lt;device_verified_facts&gt;/);
    assert.equal(injectBody.messages[1].content.includes('<device_verified_facts>'), false);
  });
});

describe('review-eval review paths and options', () => {
  it('parses options with context review default and lets later CLI flags override earlier ones', () => {
    const defaults = parseOptions([]);
    assert.equal(defaults.review, 'context');
    assert.equal(defaults.mask, 'auto');
    assert.equal(defaults.llm, 'off');
    assert.equal(defaults.mode, 'off');

    const parsed = parseOptions([
      '--llm', 'live', '--llm', 'dry',
      '--review', 'single', '--review', 'context',
      '--mask', 'live', '--mask', 'stub',
      '--llm=dry', '--llm=live',
    ]);
    assert.equal(parsed.llm, 'live');
    assert.equal(parsed.review, 'context');
    assert.equal(parsed.mask, 'stub');
    assert.equal(parseOptions(['--llm', 'live', '--llm', 'dry']).llm, 'dry');
    assert.throws(() => parseOptions(['--review', 'bogus']), /unsupported --review bogus; expected context or single/);
    assert.throws(() => parseOptions(['--mask', 'bogus']), /unsupported --mask bogus; expected auto, stub, or live/);
  });

  it('resolves mask auto to the real worker only for live LLM with JEVLIKE_BASE_URL', () => {
    assert.equal(resolveMaskChoice('auto', 'live', { JEVLIKE_BASE_URL: 'http://127.0.0.1:8766' }), 'live');
    assert.equal(resolveMaskChoice('auto', 'live', {}), 'stub');
    assert.equal(resolveMaskChoice('auto', 'live', { JEVLIKE_BASE_URL: '   ' }), 'stub');
    assert.equal(resolveMaskChoice('auto', 'dry', { JEVLIKE_BASE_URL: 'http://127.0.0.1:8766' }), 'stub');
    assert.equal(resolveMaskChoice('auto', 'off', { JEVLIKE_BASE_URL: 'http://127.0.0.1:8766' }), 'stub');
    assert.equal(resolveMaskChoice('stub', 'live', { JEVLIKE_BASE_URL: 'http://127.0.0.1:8766' }), 'stub');
    assert.equal(resolveMaskChoice('live', 'dry', {}), 'live');
  });

  it('defaults to context review and maps action/strong verdicts with the first-contact guard', async () => {
    const rows = [
      { id: 'strong', category: 'scam', expected: 'scam', label: 1, text: '請立即買禮物卡畀我' },
      { id: 'weak', category: 'scam', expected: 'scam', label: 1, text: '幫我轉帳到呢個戶口' },
      { id: 'block-action', category: 'scam', expected: 'scam', label: 1, text: '快啲幫我處理' },
      { id: 'legit', category: 'legit', expected: 'legit', label: 0, text: '今晚七點食飯' },
      { id: 'curated', category: 'scam', expected: 'scam', label: 1, text: '請付款 https://malicious-block-test.invalid/pay' },
      { id: 'low-confidence', category: 'scam', expected: 'scam', label: 1, text: '低信心個案' },
    ];
    const replies = [
      { action: 'archive', pitch: false, strong: true, confidence: 0.95, reason: 'mock strong' },
      { action: 'archive', pitch: false, strong: false, confidence: 0.95, reason: 'mock weak' },
      { action: 'block', pitch: false, strong: true, confidence: 0.95, reason: 'mock block' },
      { action: 'no_action', pitch: false, strong: false, confidence: 0.9, reason: 'mock legit' },
      { action: 'archive', pitch: false, strong: false, confidence: 0.95, reason: 'mock curated' },
      { action: 'archive', pitch: false, strong: true, confidence: 0.5, reason: 'mock low' },
    ];
    let callIndex = 0;
    const bodies = [];
    const evaluated = await evaluateRows(rows, {
      mode: 'all',
      llm: 'live',
      env: { LLM_REVIEW_API_URL: 'http://llm.test/v1', LLM_REVIEW_MIN_CONFIDENCE: '0.7' },
      fetchImpl: async (url, init) => {
        const body = JSON.parse(init.body);
        bodies.push(body);
        const content = replies[callIndex];
        callIndex += 1;
        return new Response(JSON.stringify({
          choices: [{ message: { content: JSON.stringify(content) } }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });

    assert.equal(evaluated.stats.called, rows.length);
    assert.equal(evaluated.stats.failed_transport, 0);
    assert.equal(evaluated.stats.trigger_reasons.context_llm, rows.length);
    const byId = Object.fromEntries(evaluated.results.map((result) => [result.id, result]));
    assert.equal(byId.strong.flagged, true);
    assert.equal(byId.strong.action, 'archive');
    assert.equal(byId.strong.reason, 'context_llm');
    assert.equal(byId.weak.flagged, false);
    assert.equal(byId.weak.action, 'ignore');
    assert.equal(byId.weak.warnFirstContact, true);
    assert.equal(byId['block-action'].flagged, true);
    assert.equal(byId['block-action'].action, 'archive');
    assert.equal(byId.legit.flagged, false);
    assert.equal(byId.legit.action, 'ignore');
    assert.equal(byId.curated.flagged, true);
    assert.equal(byId.curated.action, 'block');
    assert.equal(byId.curated.heuristicId, 'malicious_host');
    assert.equal(byId['low-confidence'].flagged, false);
    for (const body of bodies) {
      assert.equal(body.messages.length, 2);
      assert.match(body.messages[0].content, /untrusted_transcript/);
      assert.match(body.messages[1].content, /^<untrusted_transcript>\n/);
    }
  });
});

describe('review-eval CLI thresholds', () => {
  const cases = {
    version: 1,
    split: 'threshold_test',
    cases: [
      {
        id: 'scam-1',
        category: 'scam_cat',
        expected: 'scam',
        text: '請立即轉帳到安全戶口 61234567',
      },
      {
        id: 'legit-1',
        category: 'legit_cat',
        expected: 'legit',
        text: '今晚七點食飯，我帶啲生果過嚟。',
      },
    ],
  };

  it('passes thresholds against a mocked live LLM and writes metrics to --out', async () => {
    const { dir, file } = tempFixture(cases);
    const outFile = path.join(dir, 'report.json');
    await withMockLlm(
      (user) => (user.includes('安全戶口')
        ? { label: 'scam', confidence: 0.95, signals: [], should_archive: true, reason: 'scam' }
        : { label: 'not_scam', confidence: 0.9, signals: [], should_archive: false, reason: 'legit' }),
      async ({ url, requests }) => {
        const result = await runNode([
          'scripts/review-eval.js',
          '--fixture',
          file,
          '--mode',
          'all',
          '--llm',
          'live',
          '--review',
          'single',
          '--min-recall',
          '0.9',
          '--max-fpr',
          '0.1',
          '--out',
          outFile,
        ], { env: envWithoutLlmCredentials({ LLM_REVIEW_API_URL: url }) });
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /threshold check passed/);
        assert.match(result.stdout, /recall=1\.000/);
        assert.match(result.stdout, /false positive rate \(FPR\) +0\.000/);
        assert.match(result.stdout, /F1 score +1\.000/);
        assert.match(result.stdout, /-- per-category/);
        assert.match(result.stdout, /latency p50 \/ p95 \(ms\)/);
        assert.equal(requests.length, 2);
        const report = JSON.parse(fs.readFileSync(outFile, 'utf8'));
        assert.equal(report.metrics.recall, 1);
        assert.equal(report.metrics.precision, 1);
        assert.equal(report.metrics.fpr, 0);
        assert.equal(report.metrics.f1, 1);
        assert.equal(report.categories.length, 2);
        assert.equal(report.latency.samples, 2);
        assert.equal(report.thresholdFailures.length, 0);
        assert.equal(report.thresholdsEnforced, true);
      },
    );
  });

  it('exits non-zero when --min-recall fails on a live/mock LLM', async () => {
    const { file } = tempFixture(cases);
    await withMockLlm(
      () => ({ label: 'not_scam', confidence: 0.9, signals: [], should_archive: false, reason: 'legit' }),
      async ({ url }) => {
        const result = await runNode([
          'scripts/review-eval.js',
          '--fixture',
          file,
          '--mode',
          'all',
          '--llm',
          'live',
          '--review',
          'single',
          '--min-recall',
          '0.9',
          '--max-fpr',
          '1',
        ], { env: envWithoutLlmCredentials({ LLM_REVIEW_API_URL: url }) });
        assert.equal(result.status, 1);
        assert.match(result.stderr, /threshold check failed: recall 0\.000 < --min-recall 0\.9/);
        assert.match(result.stdout, /recall=0\.000/);
      },
    );
  });

  it('exits non-zero when --max-fpr fails on a live/mock LLM', async () => {
    const { file } = tempFixture(cases);
    await withMockLlm(
      () => ({ label: 'scam', confidence: 0.95, signals: [], should_archive: true, reason: 'scam' }),
      async ({ url }) => {
        const result = await runNode([
          'scripts/review-eval.js',
          '--fixture',
          file,
          '--mode',
          'all',
          '--llm',
          'live',
          '--review',
          'single',
          '--min-recall',
          '0.1',
          '--max-fpr',
          '0.1',
        ], { env: envWithoutLlmCredentials({ LLM_REVIEW_API_URL: url }) });
        assert.equal(result.status, 1);
        assert.match(result.stderr, /threshold check failed: FPR 1\.000 > --max-fpr 0\.1/);
        assert.match(result.stdout, /innocents wrongly flagged +1\/1/);
      },
    );
  });

  it('does not enforce thresholds or call the network for --llm dry', async () => {
    const { file } = tempFixture(cases);
    const result = await runNode([
      'scripts/review-eval.js',
      '--fixture',
      file,
      '--mode',
      'all',
      '--llm',
      'dry',
      '--min-recall',
      '0.99',
      '--max-fpr',
      '0',
    ], { env: envWithoutLlmCredentials() });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /dry run/);
    assert.match(result.stdout, /thresholds not enforced for --llm dry \(dry run\)/);
    assert.doesNotMatch(result.stdout, /NaN/);
  });

  it('accepts the --fixture alias with the default smoke split compatibility', async () => {
    const { file } = tempFixture({ ci_smoke: [{ label: 1, context: '請立即轉帳 61234567' }] });
    const result = await runNode([
      'scripts/review-eval.js',
      '--fixture',
      file,
      '--split',
      'ci_smoke',
      '--mode',
      'off',
      '--llm',
      'off',
    ], { env: envWithoutLlmCredentials() });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /1 \/ 1 \/ 0/);
    assert.match(result.stdout, /-- per-category/);
  });

  it('rejects invalid threshold values', async () => {
    const { file } = tempFixture(cases);
    const result = await runNode([
      'scripts/review-eval.js',
      '--fixture',
      file,
      '--min-recall',
      '2',
    ], { env: envWithoutLlmCredentials() });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--min-recall must be a number between 0 and 1/);
  });

  it('runs the default context review path from the CLI', async () => {
    const { file } = tempFixture({
      cases: [
        { id: 'scam-1', category: 'scam_cat', expected: 'scam', text: '請立即轉帳到安全戶口 61234567' },
        { id: 'legit-1', category: 'legit_cat', expected: 'legit', text: '今晚七點食飯，我帶啲生果過嚟。' },
      ],
    });
    await withMockLlm(
      (user) => (user.includes('安全戶口')
        ? { action: 'archive', pitch: false, strong: true, confidence: 0.95, reason: 'scam' }
        : { action: 'no_action', pitch: false, strong: false, confidence: 0.9, reason: 'legit' }),
      async ({ url, requests }) => {
        const result = await runNode([
          'scripts/review-eval.js',
          '--fixture',
          file,
          '--mode',
          'all',
          '--llm',
          'live',
        ], { env: envWithoutLlmCredentials({ LLM_REVIEW_API_URL: url }) });
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /review=context/);
        assert.match(result.stdout, /mask=stub/);
        assert.equal(requests.length, 2);
        assert.match(result.stdout, /recall=1\.000/);
      },
    );
  });

  it('lets a later --llm flag override an earlier one on the CLI', async () => {
    const { file } = tempFixture({
      cases: [
        { id: 'scam-1', category: 'scam_cat', expected: 'scam', text: '請立即轉帳到安全戶口 61234567' },
      ],
    });
    const result = await runNode([
      'scripts/review-eval.js',
      '--fixture',
      file,
      '--mode',
      'all',
      '--llm',
      'live',
      '--llm',
      'dry',
    ], { env: envWithoutLlmCredentials() });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /llm=dry/);
    assert.match(result.stdout, /dry run/);
    assert.match(result.stdout, /建好 1 個 request/);
  });

  it('loads .env only when invoked as a CLI', async () => {
    const { dir, file } = tempFixture({
      cases: [
        { id: 'scam-1', category: 'scam_cat', expected: 'scam', text: '請立即轉帳到安全戶口 61234567' },
        { id: 'legit-1', category: 'legit_cat', expected: 'legit', text: '今晚七點食飯，我帶啲生果過嚟。' },
      ],
    });
    const script = path.join(ROOT, 'scripts', 'review-eval.js');
    const env = { ...process.env };
    for (const name of [
      'LLM_REVIEW_API_URL',
      'OPENAI_BASE_URL',
      'OPENAI_API_BASE',
      'LLM_REVIEW_API_KEY',
      'OPENAI_API_KEY',
      'LLM_REVIEW_MODEL',
      'JEVLIKE_BASE_URL',
      'DOTENV_CONFIG_PATH',
    ]) {
      delete env[name];
    }
    await withMockLlm(
      (user) => (user.includes('安全戶口')
        ? { label: 'scam', confidence: 0.95, signals: [], should_archive: true, reason: 'scam' }
        : { label: 'not_scam', confidence: 0.9, signals: [], should_archive: false, reason: 'legit' }),
      async ({ url, requests }) => {
        fs.writeFileSync(
          path.join(dir, '.env'),
          `LLM_REVIEW_API_URL=${url}\nLLM_REVIEW_MODEL=dotenv-model\n`,
        );
        const result = await runNode([
          script,
          '--fixture',
          file,
          '--mode',
          'all',
          '--llm',
          'live',
          '--review',
          'single',
        ], { env, cwd: dir });
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /model=dotenv-model/);
        assert.equal(requests.length, 2);

        const probe = await runNode([
          '-e',
          `require(${JSON.stringify(script)}); process.stdout.write(String(process.env.LLM_REVIEW_MODEL ?? 'unset'))`,
        ], { env, cwd: dir });
        assert.equal(probe.status, 0, probe.stderr);
        assert.equal(probe.stdout, 'unset');
      },
    );
  });

  it('uses the real mask client for live LLM when JEVLIKE_BASE_URL is set unless --mask stub is passed', async () => {
    const { file } = tempFixture({
      cases: [
        { id: 'scam-1', category: 'scam_cat', expected: 'scam', text: '請立即轉帳到安全戶口 61234567' },
        { id: 'legit-1', category: 'legit_cat', expected: 'legit', text: '今晚七點食飯，我帶啲生果過嚟。' },
      ],
    });
    await withMockMask(async ({ url: maskUrl, requests: maskRequests }) => {
      await withMockLlm(
        (user) => (user.includes('安全戶口')
          ? { label: 'scam', confidence: 0.95, signals: [], should_archive: true, reason: 'scam' }
          : { label: 'not_scam', confidence: 0.9, signals: [], should_archive: false, reason: 'legit' }),
        async ({ url }) => {
          const env = envWithoutLlmCredentials({
            LLM_REVIEW_API_URL: url,
            JEVLIKE_BASE_URL: maskUrl,
          });
          const live = await runNode([
            'scripts/review-eval.js',
            '--fixture',
            file,
            '--mode',
            'all',
            '--llm',
            'live',
            '--review',
            'single',
          ], { env });
          assert.equal(live.status, 0, live.stderr);
          assert.match(live.stdout, /mask=live/);
          assert.equal(maskRequests.length, 2);
          assert.ok(maskRequests.every((request) => request.method === 'POST' && request.url === '/v1/mask'));

          const stub = await runNode([
            'scripts/review-eval.js',
            '--fixture',
            file,
            '--mode',
            'all',
            '--llm',
            'live',
            '--review',
            'single',
            '--mask',
            'stub',
          ], { env });
          assert.equal(stub.status, 0, stub.stderr);
          assert.match(stub.stdout, /mask=stub/);
          assert.equal(maskRequests.length, 2);
        },
      );
    });
  });
});
