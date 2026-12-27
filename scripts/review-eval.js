#!/usr/bin/env node
'use strict';

/**
 * Offline evaluation against a labelled HK corpus: link heuristics then mask → LLM.
 *
 * Usage:
 *   node scripts/review-eval.js [--fixture fixtures/review-eval-smoke.json] [--split ci_smoke] \
 *   node scripts/review-eval.js --from-run ../jevlike-lab/runs/r1_head_only.json --split real_test \
 *        [--mode off|all] [--llm off|dry|live] [--sample 3]
 *   node scripts/review-eval.js --fixture fixtures/hk-scam-eval.json --mode all --llm live \
 *        [--review context|single] [--mask auto|stub|live] \
 *        [--min-recall 0.9] [--max-fpr 0.05] [--out report.json]
 *
 *   --fixture / --from-run  JSON file with either a `cases` array (new corpus format,
 *                           each case has id/category/expected/text) or legacy named splits
 *                           whose rows have label/context
 *   --split                 split name for legacy files (default ci_smoke)
 *   --mode  off (default: no LLM), all (review every DM except direct blocklist archives)
 *   --review context (default) = mask -> context transcript review (reviewOpeningMessages /
 *                   applyContextLlmDecision) with the first-contact strong guard
 *            single   = mask -> single-message fallback review (reviewRedactedMessage /
 *                   mergeLlmDecision)
 *   --mask  auto (default) = use the real POST /v1/mask worker when --llm live and
 *                   JEVLIKE_BASE_URL is set; otherwise use the offline stub
 *           stub    = always use the offline stub
 *           live    = always use createMaskClient (POST /v1/mask)
 *   --llm   off   = no call, merge is skipped        (numbers are meaningful)
 *           dry   = mask with the offline stub, capture the payload, DO NOT send, treat LLM as
 *                   unknown so every number stays honest ("what would have been asked");
 *                   needs no credentials, and exits 1 if any call fails to build a request
 *           live  = with --mode all, POST to LLM_REVIEW_API_URL (uses the real mask worker when
 *                   JEVLIKE_BASE_URL is set unless --mask stub is passed);
 *                   use only data safe to share (needs LLM_REVIEW_API_KEY or OPENAI_API_KEY)
 *   Later CLI flags override earlier ones (e.g. `--llm live --llm dry` runs dry).
 *   --min-recall / --max-fpr  when running --llm live, exit 1 if the measured metric misses
 *                             the threshold. Ignored for --llm dry/off so CI stays green.
 */

const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');

const {
  feedHostHitsInText,
  heuristicEnabled,
  matchObviousScam,
  shortLinkHitInText,
} = require('../lib/pipeline/link-rules');
const { applyBlockPolicy } = require('../lib/core/block-policy');
const {
  applyContextLlmDecision,
  buildChatTranscript,
  maskMessagesForLlm,
  reviewOpeningMessages,
} = require('../lib/pipeline/context-llm');
const { createMaskClient } = require('../lib/clients/jevlike-client');
const { createStubJevlikeClient } = require('../stub-jevlike');
const {
  createLlmReviewConfig,
  shouldTriggerLlmReview,
  reviewRedactedMessage,
  mergeLlmDecision,
  resolveChatCompletionsUrl,
} = require('../lib/pipeline/llm-review');

const ROOT = path.join(__dirname, '..');
const DEFAULT_FIXTURE = path.join(ROOT, 'fixtures', 'review-eval-smoke.json');
const HK_SCAM_FIXTURE = path.join(ROOT, 'fixtures', 'hk-scam-eval.json');
const DRY_RUN_API_URL = 'https://llm-review.dry-run.invalid/v1';
const EXPECTED_LABELS = new Map([
  ['scam', 1],
  ['archive', 1],
  ['legit', 0],
  ['no_action', 0],
]);

function optionValue(argv, name, fallback) {
  let value = fallback;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === `--${name}`) {
      const next = argv[i + 1];
      value = next !== undefined && !next.startsWith('--') ? next : fallback;
      if (next !== undefined && !next.startsWith('--')) i += 1;
    } else if (token.startsWith(`--${name}=`)) {
      value = token.slice(name.length + 3);
    }
  }
  return value;
}

function thresholdNumber(name, raw) {
  if (raw == null || raw === '') return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`--${name} must be a number between 0 and 1 (got ${JSON.stringify(String(raw))})`);
  }
  return value;
}

function parseOptions(argv) {
  const fixture =
    optionValue(argv, 'fixture', null) ||
    optionValue(argv, 'from-run', null) ||
    DEFAULT_FIXTURE;
  const review = optionValue(argv, 'review', 'context');
  const mask = optionValue(argv, 'mask', 'auto');
  validateReviewAndMask(review, mask);
  return {
    fixture,
    split: optionValue(argv, 'split', 'ci_smoke'),
    mode: optionValue(argv, 'mode', 'off'),
    llm: optionValue(argv, 'llm', 'off'),
    review,
    mask,
    sample: Number(optionValue(argv, 'sample', '3')),
    outPath: optionValue(argv, 'out', null),
    thresholds: {
      minRecall: thresholdNumber('min-recall', optionValue(argv, 'min-recall', null)),
      maxFpr: thresholdNumber('max-fpr', optionValue(argv, 'max-fpr', null)),
    },
  };
}

function expectedLabel(value) {
  if (typeof value !== 'string') return null;
  const key = value.trim().toLowerCase();
  return EXPECTED_LABELS.has(key) ? EXPECTED_LABELS.get(key) : null;
}

function normalizeFixtureCase(raw, index, source) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${source} case ${index + 1} must be an object`);
  }
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) throw new Error(`${source} case ${index + 1} is missing a non-empty id`);
  const category = typeof raw.category === 'string' ? raw.category.trim() : '';
  if (!category) throw new Error(`${source} case ${id} is missing a non-empty category`);
  const label = expectedLabel(raw.expected);
  if (label === null) {
    throw new Error(
      `${source} case ${id} has unsupported expected ${JSON.stringify(raw.expected)}; ` +
      'use scam/archive for scam cases or legit/no_action for legitimate cases',
    );
  }
  const text = typeof raw.text === 'string' ? raw.text : '';
  if (!text.trim()) throw new Error(`${source} case ${id} is missing non-empty text`);
  return {
    id,
    category,
    expected: raw.expected.trim().toLowerCase(),
    label,
    context: text,
    text,
    lang: typeof raw.lang === 'string' ? raw.lang : undefined,
    index,
  };
}

function validateFixtureCases(cases, source = 'fixture') {
  if (!Array.isArray(cases) || cases.length === 0) {
    throw new Error(`${source} must contain a non-empty cases array`);
  }
  const seen = new Set();
  const rows = cases.map((raw, index) => {
    const row = normalizeFixtureCase(raw, index, source);
    if (seen.has(row.id)) throw new Error(`${source} has duplicate case id ${row.id}`);
    seen.add(row.id);
    return row;
  });
  return rows;
}

function normalizeLegacyRow(raw, index, split) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`split ${split} row ${index + 1} must be an object`);
  }
  const text = typeof raw.context === 'string'
    ? raw.context
    : typeof raw.text === 'string'
      ? raw.text
      : '';
  const label = raw.label === 1
    ? 1
    : raw.label === 0
      ? 0
      : expectedLabel(raw.expected) ?? 0;
  return {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `row-${index + 1}`,
    category: typeof raw.category === 'string' && raw.category.trim()
      ? raw.category.trim()
      : 'uncategorized',
    expected: label === 1 ? 'scam' : 'legit',
    label,
    context: text,
    text,
    lang: typeof raw.lang === 'string' ? raw.lang : undefined,
    index,
  };
}

function loadFixture(file, split = 'ci_smoke') {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(
      `failed to read fixture ${file}: ${err && err.message ? err.message : String(err)}`,
      { cause: err },
    );
  }
  if (
    data &&
    typeof data === 'object' &&
    !Array.isArray(data) &&
    Object.prototype.hasOwnProperty.call(data, 'cases')
  ) {
    const rows = validateFixtureCases(data.cases, path.basename(file));
    const splitName =
      typeof data.split === 'string' && data.split.trim()
        ? data.split.trim()
        : path.basename(file, '.json');
    return { rows, split: splitName, format: 'cases' };
  }
  if (
    !data ||
    typeof data !== 'object' ||
    Array.isArray(data) ||
    !Object.prototype.hasOwnProperty.call(data, split)
  ) {
    throw new Error(`split ${split} not in ${file}`);
  }
  const list = data[split];
  if (!Array.isArray(list)) throw new Error(`split ${split} not in ${file}`);
  if (list.length === 0) throw new Error(`split ${split} is empty`);
  return {
    rows: list.map((raw, index) => normalizeLegacyRow(raw, index, split)),
    split,
    format: 'split',
  };
}

function ratio(numerator, denominator) {
  return denominator > 0 ? numerator / denominator : null;
}

function computeMetrics(rows) {
  let rowsCount = 0;
  let scam = 0;
  let innocent = 0;
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  for (const row of rows) {
    const label = row.label === 1 ? 1 : 0;
    const flagged = Boolean(row.flagged);
    rowsCount += 1;
    if (label === 1) {
      scam += 1;
      if (flagged) tp += 1;
      else fn += 1;
    } else {
      innocent += 1;
      if (flagged) fp += 1;
      else tn += 1;
    }
  }
  const recall = ratio(tp, tp + fn);
  const precision = ratio(tp, tp + fp);
  const fpr = ratio(fp, fp + tn);
  const f1 = recall === null || precision === null
    ? null
    : recall + precision === 0
      ? 0
      : (2 * recall * precision) / (recall + precision);
  return {
    rows: rowsCount,
    scam,
    innocent,
    tp,
    fp,
    fn,
    tn,
    recall,
    precision,
    fpr,
    f1,
    accuracy: ratio(tp + tn, rowsCount),
  };
}

function percentile(values, p) {
  const numbers = values
    .filter((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0)
    .sort((a, b) => a - b);
  if (!numbers.length) return null;
  const rank = Math.ceil((p / 100) * numbers.length);
  const index = Math.min(numbers.length - 1, Math.max(0, rank - 1));
  return numbers[index];
}

function computeLatency(rows) {
  const samples = rows
    .map((row) => row.latencyMs)
    .filter((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0);
  if (!samples.length) return { samples: 0, p50: null, p95: null, mean: null, max: null };
  return {
    samples: samples.length,
    p50: percentile(samples, 50),
    p95: percentile(samples, 95),
    mean: samples.reduce((sum, value) => sum + value, 0) / samples.length,
    max: Math.max(...samples),
  };
}

function computeCategoryMetrics(rows) {
  /** @type {Map<string, any[]>} */
  const byCategory = new Map();
  for (const row of rows) {
    const category = typeof row.category === 'string' && row.category.trim()
      ? row.category.trim()
      : 'uncategorized';
    let list = byCategory.get(category);
    if (!list) {
      list = [];
      byCategory.set(category, list);
    }
    list.push(row);
  }
  return [...byCategory.entries()].map(([category, list]) => ({
    category,
    ...computeMetrics(list),
    latency: computeLatency(list),
  }));
}

function evaluateThresholds(metrics, thresholds) {
  const failures = [];
  if (thresholds.minRecall != null) {
    if (metrics.recall === null) {
      failures.push(`recall unavailable, cannot meet --min-recall ${thresholds.minRecall}`);
    } else if (metrics.recall < thresholds.minRecall) {
      failures.push(`recall ${metrics.recall.toFixed(3)} < --min-recall ${thresholds.minRecall}`);
    }
  }
  if (thresholds.maxFpr != null) {
    if (metrics.fpr === null) {
      failures.push(`FPR unavailable, cannot meet --max-fpr ${thresholds.maxFpr}`);
    } else if (metrics.fpr > thresholds.maxFpr) {
      failures.push(`FPR ${metrics.fpr.toFixed(3)} > --max-fpr ${thresholds.maxFpr}`);
    }
  }
  return failures;
}

// dry-run transport: records the outbound request, never sends it, answers `unknown`
function dryTransport(sink) {
  return async (url, init) => {
    sink.push({ url, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [{
            message: {
              content:
                '{"label":"unknown","action":"no_action","pitch":false,"strong":false,' +
                '"confidence":0.5,"reason":"dry-run"}',
            },
          }],
        }),
    };
  };
}

function validateModeAndLlm(mode, llm) {
  if (mode !== 'off' && mode !== 'all') {
    throw new Error(`unsupported --mode ${mode}; expected off or all`);
  }
  if (llm !== 'off' && llm !== 'dry' && llm !== 'live') {
    throw new Error(`unsupported --llm ${llm}; expected off, dry, or live`);
  }
}

function validateReviewAndMask(review, mask) {
  if (review !== 'context' && review !== 'single') {
    throw new Error(`unsupported --review ${review}; expected context or single`);
  }
  if (mask !== 'auto' && mask !== 'stub' && mask !== 'live') {
    throw new Error(`unsupported --mask ${mask}; expected auto, stub, or live`);
  }
}

function resolveMaskChoice(mask, llm, env = {}) {
  validateReviewAndMask('context', mask);
  if (mask === 'stub') return 'stub';
  if (mask === 'live') return 'live';
  const configured = typeof env.JEVLIKE_BASE_URL === 'string' && env.JEVLIKE_BASE_URL.trim() !== '';
  return llm === 'live' && configured ? 'live' : 'stub';
}

function createMaskTracker(client) {
  let spans = 0;
  return {
    client: {
      async health() {
        return typeof client.health === 'function' ? client.health() : { ok: true };
      },
      async maskMessages(messages) {
        const result = await client.maskMessages(messages);
        spans = Array.isArray(result && result.messages)
          ? result.messages.reduce(
            (sum, message) => sum + (Array.isArray(message && message.spans) ? message.spans.length : 0),
            0,
          )
          : 0;
        return result;
      },
    },
    reset() {
      spans = 0;
    },
    spanCount() {
      return spans;
    },
  };
}

async function evaluateRows(rows, options = {}) {
  const mode = options.mode || 'off';
  const llm = options.llm || 'off';
  const review = options.review || 'context';
  const mask = options.mask || 'stub';
  validateModeAndLlm(mode, llm);
  validateReviewAndMask(review, mask);
  const env = options.env || process.env;
  const sample = Number.isFinite(options.sample) ? options.sample : 3;
  const cfg = createLlmReviewConfig(env);
  const requests = [];
  const transport = llm === 'dry' ? dryTransport(requests) : options.fetchImpl;
  const maskClient = options.maskClient || (mask === 'live'
    ? createMaskClient(env, options.maskFetchImpl ? { fetchImpl: options.maskFetchImpl } : {})
    : createStubJevlikeClient());
  const maskTracker = createMaskTracker(maskClient);
  const firstContact = options.firstContact !== false;

  const stats = {
    rows: 0, scam: 0, innocent: 0,
    triggered: 0, called: 0, failed_transport: 0,
    tp: 0, fp: 0, fn: 0, tn: 0,
    fp_archived: 0, fp_blocked: 0, scam_blocked: 0,
    redacted_rows: 0,
    trigger_reasons: {},
  };
  /**
   * @type {{
   *   fp: { why: string | null | undefined, text: string }[],
   *   redacted: { before: string, after: string, kept_local: number }[],
   * }}
   */
  const samples = { fp: [], redacted: [] };
  const results = [];

  for (const r of rows) {
    const label = r.label === 1 ? 1 : 0;
    const text = r.context || r.text || '';
    const category = typeof r.category === 'string' && r.category.trim()
      ? r.category.trim()
      : 'uncategorized';
    stats.rows += 1;
    if (label === 1) stats.scam += 1; else stats.innocent += 1;

    const heuristic = matchObviousScam(text, env);
    const decision = { action: 'ignore', archiveReason: null };

    // stage 2 — the repo's own trigger + redaction + merge
    const trig = shouldTriggerLlmReview({
      env,
      enabled: mode === 'all',
    });
    if (trig.trigger) {
      stats.triggered += 1;
      const reasons = review === 'context' ? ['context_llm'] : trig.reasons;
      for (const reason of reasons) {
        stats.trigger_reasons[reason] = (stats.trigger_reasons[reason] || 0) + 1;
      }
    }

    /** @type {import('../lib/core/types').LlmReviewResult | import('../lib/core/types').ContextLlmResult | null} */
    let llmReview = null;
    /** @type {number | null} */
    let latencyMs = null;
    if (trig.trigger && llm !== 'off') {
      stats.called += 1;
      let feedHit = false;
      let shortLinkHit = false;
      if (heuristicEnabled(env)) {
        try {
          feedHit = Boolean(feedHostHitsInText(text));
        } catch {
          feedHit = false;
        }
        try {
          shortLinkHit = shortLinkHitInText(text);
        } catch {
          shortLinkHit = false;
        }
      }
      const llmOptions = {
        ...cfg,
        env,
        enabled: true,
        fetchImpl: transport,
        heuristic,
        feedHit,
        shortLinkHit,
        ...(llm === 'dry' && !resolveChatCompletionsUrl(cfg.apiUrl)
          ? { apiUrl: DRY_RUN_API_URL }
          : {}),
      };
      const startedAt = performance.now();
      if (review === 'context') {
        maskTracker.reset();
        const turns = [{ fromMe: false, body: text }];
        const reviewed = await reviewOpeningMessages({
          turns,
          maskClient: maskTracker.client,
          llmOptions,
          heuristic,
          feedHit,
          env,
        });
        llmReview = reviewed.llmReview;
        const baseline = buildChatTranscript(turns, [text]);
        if (reviewed.redacted !== null && reviewed.redacted !== baseline) {
          stats.redacted_rows += 1;
          if (samples.redacted.length < sample * 2) {
            const after = reviewed.redacted.startsWith('[1] other: ')
              ? reviewed.redacted.slice('[1] other: '.length)
              : reviewed.redacted;
            samples.redacted.push({ before: text, after, kept_local: maskTracker.spanCount() });
          }
        }
      } else {
        maskTracker.reset();
        let redacted = null;
        try {
          const maskResult = await maskTracker.client.maskMessages([text]);
          redacted = maskMessagesForLlm([text], maskResult, undefined, { env })[0];
        } catch (err) {
          llmReview = {
            ok: false,
            label: 'unknown',
            confidence: 0,
            signals: [],
            should_archive: false,
            reason: 'mask_failed',
            error: err && err.message ? err.message : String(err),
          };
        }
        if (redacted !== null) {
          if (redacted !== text) {
            stats.redacted_rows += 1;
            if (samples.redacted.length < sample * 2) {
              samples.redacted.push({ before: text, after: redacted, kept_local: maskTracker.spanCount() });
            }
          }
          llmReview = await reviewRedactedMessage(redacted, llmOptions);
        }
      }
      latencyMs = performance.now() - startedAt;
      if (llmReview && !llmReview.ok) stats.failed_transport += 1;
    }

    const merged = review === 'context'
      ? applyContextLlmDecision(decision, llmReview, {
        savedContact: false,
        firstContact,
        heuristic,
        env,
      })
      : llmReview
        ? mergeLlmDecision(decision, llmReview, { env })
        : decision;
    const finalDecision = applyBlockPolicy(merged, {
      savedContact: false,
      heuristic,
      env,
    });
    const flagged = finalDecision.action !== 'ignore';
    const blocked = finalDecision.action === 'block';

    if (label === 1) {
      if (flagged) stats.tp += 1; else stats.fn += 1;
      if (blocked) stats.scam_blocked += 1;
    } else {
      if (flagged) {
        stats.fp += 1;
        stats.fp_archived += 1;
        if (blocked) stats.fp_blocked += 1;
        if (samples.fp.length < sample) {
          samples.fp.push({ why: finalDecision.archiveReason, text: text.slice(0, 60) });
        }
      } else {
        stats.tn += 1;
      }
    }

    results.push({
      id: r.id,
      category,
      expected: r.expected || (label === 1 ? 'scam' : 'legit'),
      label,
      flagged,
      blocked,
      action: finalDecision.action,
      heuristicId: heuristic && heuristic.hit ? heuristic.id : null,
      reason: finalDecision.archiveReason || finalDecision.blockReason || null,
      warnFirstContact: Boolean(finalDecision.warnFirstContact),
      latencyMs,
    });
  }

  return { cfg, stats, requests, samples, results };
}

function formatMetric(value) {
  return value === null ? '-' : value.toFixed(3);
}

function printReport(out, samples, requests) {
  const { stats, metrics, categories, latency, thresholds } = out;
  const line = (k, v) => console.log(`${k.padEnd(34)} ${v}`);
  console.log(
    `\n=== ${out.head} | ${out.split} | stage2=${out.mode} | llm=${out.llm} | ` +
    `review=${out.review} | mask=${out.mask} | model=${out.model} ===`,
  );
  line('rows / scam / innocent', `${stats.rows} / ${stats.scam} / ${stats.innocent}`);
  line('stage2 triggered', `${stats.triggered} (${((100 * stats.triggered) / stats.rows).toFixed(1)}%)`);
  line('LLM calls made', stats.called);
  line('LLM transport failures (=unknown)', stats.failed_transport);
  line(
    'scams caught / missed',
    `${stats.tp} / ${stats.fn}  recall=${metrics.recall === null ? '-' : metrics.recall.toFixed(3)}`,
  );
  const innocentRate = stats.innocent
    ? `${((100 * stats.fp) / stats.innocent).toFixed(1)}%`
    : 'n/a';
  line('innocents wrongly flagged', `${stats.fp}/${stats.innocent}  (${innocentRate})`);
  line('...of those would auto-block', stats.fp_blocked);
  line('precision of a flag', formatMetric(metrics.precision));
  line('false positive rate (FPR)', formatMetric(metrics.fpr));
  line('F1 score', formatMetric(metrics.f1));
  line('accuracy', formatMetric(metrics.accuracy));
  line('rows where PII was masked', `${stats.redacted_rows}/${stats.called} calls`);
  line('trigger reasons', JSON.stringify(stats.trigger_reasons));
  line(
    'latency p50 / p95 (ms)',
    latency.p50 === null ? '-' : `${latency.p50.toFixed(3)} / ${latency.p95.toFixed(3)}`,
  );

  console.log('\n-- per-category');
  console.log(
    `${'category'.padEnd(26)} ${'n'.padStart(4)} ${'scam'.padStart(5)} ${'legit'.padStart(5)} ` +
    `${'TP'.padStart(3)} ${'FP'.padStart(3)} ${'FN'.padStart(3)} ${'TN'.padStart(3)} ` +
    `${'recall'.padStart(7)} ${'prec'.padStart(7)} ${'FPR'.padStart(7)} ${'F1'.padStart(7)} ` +
    `${'p50/p95 ms'.padStart(15)}`,
  );
  for (const c of categories) {
    const catLatency = c.latency.p50 === null
      ? '-'
      : `${c.latency.p50.toFixed(2)}/${c.latency.p95.toFixed(2)}`;
    console.log(
      `${c.category.padEnd(26)} ${String(c.rows).padStart(4)} ${String(c.scam).padStart(5)} ` +
      `${String(c.innocent).padStart(5)} ${String(c.tp).padStart(3)} ${String(c.fp).padStart(3)} ` +
      `${String(c.fn).padStart(3)} ${String(c.tn).padStart(3)} ` +
      `${formatMetric(c.recall).padStart(7)} ${formatMetric(c.precision).padStart(7)} ` +
      `${formatMetric(c.fpr).padStart(7)} ${formatMetric(c.f1).padStart(7)} ${catLatency.padStart(15)}`,
    );
  }

  if (samples.fp.length) {
    console.log('\n-- 誤封 樣本');
    for (const s of samples.fp) console.log(`   why=${s.why} | ${s.text}`);
  }
  if (samples.redacted.length) {
    console.log('\n-- 遮罩樣本 (本地 mapping 唔會 outbound)');
    for (const s of samples.redacted) console.log(`   ${s.before.slice(0, 44)}  ->  ${s.after.slice(0, 44)}`);
  }
  if (out.llm === 'dry') {
    console.log(`\n-- dry run: 建好 ${requests.length} 個 request，冇送出（未計任何判斷）`);
    if (requests[0]) {
      console.log(`   url=${requests[0].url}\n   body=${JSON.stringify(requests[0].body).slice(0, 400)}`);
    }
  }
  if (out.llm === 'live') {
    console.log('\n注意：live 模式嘅數字取決於你用邊個 model，需自行記錄 model id 同呼叫數。');
  }
  if (thresholds.minRecall != null || thresholds.maxFpr != null) {
    if (out.thresholdFailures.length) {
      for (const failure of out.thresholdFailures) {
        console.error(`threshold check failed: ${failure}`);
      }
    } else if (out.thresholdsEnforced) {
      console.log('\nthreshold check passed');
    } else {
      console.log(`\nthresholds not enforced for --llm ${out.llm}${out.llm === 'dry' ? ' (dry run)' : ''}`);
    }
  }
}

async function runCli(argv = process.argv.slice(2), deps = {}) {
  const options = parseOptions(argv);
  validateModeAndLlm(options.mode, options.llm);
  const { rows, split } = loadFixture(options.fixture, options.split);
  const env = deps.env || process.env;
  const mask = resolveMaskChoice(options.mask, options.llm, env);
  const evaluated = await evaluateRows(rows, {
    mode: options.mode,
    llm: options.llm,
    review: options.review,
    mask,
    env,
    fetchImpl: deps.fetchImpl,
    maskClient: deps.maskClient,
    sample: options.sample,
  });
  const { cfg, stats, requests, samples, results } = evaluated;
  const metrics = computeMetrics(results);
  const categories = computeCategoryMetrics(results);
  const latency = computeLatency(results);
  const thresholdsEnforced = options.llm === 'live';
  const hasThresholds =
    options.thresholds.minRecall != null || options.thresholds.maxFpr != null;
  const thresholdFailures =
    hasThresholds && thresholdsEnforced
      ? evaluateThresholds(metrics, options.thresholds)
      : [];

  const out = {
    head: path.basename(options.fixture, '.json'),
    split,
    mode: options.mode,
    llm: options.llm,
    review: options.review,
    mask,
    model: cfg.model,
    api_url_set: Boolean(cfg.apiUrl),
    stats,
    precision: metrics.precision,
    recall: metrics.recall,
    fpr: metrics.fpr,
    f1: metrics.f1,
    accuracy: metrics.accuracy,
    metrics,
    latency,
    categories,
    thresholds: options.thresholds,
    thresholdsEnforced,
    thresholdFailures,
    requests: requests.length,
  };

  printReport(out, samples, requests);

  if (options.llm === 'dry' && requests.length !== stats.called) {
    throw new Error(`dry run built ${requests.length} of ${stats.called} LLM requests`);
  }

  if (options.outPath) {
    fs.writeFileSync(options.outPath, JSON.stringify(out, null, 2));
    console.log(`\n寫入 ${options.outPath}`);
  }
  return out;
}

async function main() {
  const out = await runCli(process.argv.slice(2));
  if (out.thresholdFailures.length) process.exitCode = 1;
}

if (require.main === module) {
  const dotenvOptions = { quiet: true };
  if (process.env.DOTENV_CONFIG_PATH) dotenvOptions.path = process.env.DOTENV_CONFIG_PATH;
  require('dotenv').config(dotenvOptions);
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = {
  DEFAULT_FIXTURE,
  HK_SCAM_FIXTURE,
  DRY_RUN_API_URL,
  optionValue,
  thresholdNumber,
  parseOptions,
  normalizeFixtureCase,
  validateFixtureCases,
  normalizeLegacyRow,
  loadFixture,
  computeMetrics,
  computeCategoryMetrics,
  percentile,
  computeLatency,
  evaluateThresholds,
  dryTransport,
  validateModeAndLlm,
  validateReviewAndMask,
  resolveMaskChoice,
  createMaskTracker,
  evaluateRows,
  runCli,
  main,
};
