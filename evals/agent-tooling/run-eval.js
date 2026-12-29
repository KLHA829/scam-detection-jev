#!/usr/bin/env node
// @ts-check
'use strict';

const fs = require('fs');
const path = require('path');
const { REPO_ROOT, loadProfile, createSandbox } = require('./lib/sandbox');
const { runOpenCodeAgent } = require('./lib/opencode-runner');
const { formatMarkdownReport } = require('./lib/report');

const EVAL_ROOT = __dirname;
const CONFIG_PATH = path.join(EVAL_ROOT, 'config.json');
const CASES_DIR = path.join(EVAL_ROOT, 'cases');

/**
 * @param {string[]} argv
 */
function parseArgs(argv) {
  /** @type {{
   *   profile: string | null,
   *   model: string | null,
   *   cases: string[],
   *   concurrency: number | null,
   *   timeoutMs: number | null,
   *   compare: string | null,
   *   out: string | null,
   *   keepSandboxes: boolean,
   *   list: boolean,
   * }} */
  const opts = {
    profile: null,
    model: null,
    cases: [],
    concurrency: null,
    timeoutMs: null,
    compare: null,
    out: null,
    keepSandboxes: false,
    list: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--profile' && argv[i + 1]) opts.profile = argv[++i];
    else if (a === '--model' && argv[i + 1]) opts.model = argv[++i];
    else if (a === '--case' && argv[i + 1]) opts.cases.push(argv[++i]);
    else if (a === '--concurrency' && argv[i + 1]) opts.concurrency = Number(argv[++i]);
    else if (a === '--timeout-ms' && argv[i + 1]) opts.timeoutMs = Number(argv[++i]);
    else if (a === '--compare' && argv[i + 1]) opts.compare = argv[++i];
    else if (a === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (a === '--keep-sandboxes') opts.keepSandboxes = true;
    else if (a === '--list') opts.list = true;
    else if (a === '--help' || a === '-h') {
      console.log(`Usage: node evals/agent-tooling/run-eval.js [options]

Options:
  --profile <name|path>   Profile to evaluate: baseline, current (default), or directory path
  --model <provider/id>   Override model (default from config.json)
  --case <id>             Run only matching case id/prefix (repeatable)
  --concurrency <n>       Parallel cases to run (default from config.json)
  --timeout-ms <ms>       Per-case agent timeout in ms
  --compare <file.json>   Compare scores against a prior result JSON
  --out <prefix>          Output file prefix under results/ (writes .json and .md)
  --keep-sandboxes        Do not delete temporary /tmp/scam-eval-* workspaces
  --list                  List all available eval cases and exit`);
      process.exit(0);
    }
  }
  return opts;
}

function loadAllCases() {
  const files = fs
    .readdirSync(CASES_DIR)
    .filter((f) => f.endsWith('.js') && !f.endsWith('.test.js'))
    .sort();
  return files.map((f) => require(path.join(CASES_DIR, f)));
}

async function runSingleCase(caseDef, { profile, model, timeoutMs, providerConfigPath, keepSandboxes }) {
  const sandbox = createSandbox({ caseDef, profile, providerConfigPath });
  const t0 = Date.now();
  try {
    const run = await runOpenCodeAgent({
      workspaceDir: sandbox.workspaceDir,
      env: sandbox.env,
      model,
      prompt: caseDef.prompt,
      timeoutMs,
    });

    const grade = await caseDef.grade({
      workspaceDir: sandbox.workspaceDir,
      repoRoot: REPO_ROOT,
      caseState: sandbox.caseState,
      activeInstructions: sandbox.activeInstructions,
      profile,
      run,
      trace: run.trace,
    });

    const failedCommandsSample = run.trace.failedBashCommands.slice(0, 6).map((fc) => ({
      command: fc.command,
      exitCode: fc.exitCode,
      outputSnippet: (fc.output || fc.error || '').replace(/\s+/g, ' ').trim(),
    }));

    return {
      id: caseDef.id,
      title: caseDef.title,
      category: caseDef.category,
      fleetEvidence: caseDef.fleetEvidence,
      activeInstructions: sandbox.activeInstructions,
      durationMs: Date.now() - t0,
      agentExitCode: run.exitCode,
      timedOut: run.timedOut,
      steps: run.trace.steps,
      bashCount: run.trace.bashCommands.length,
      failedBashCount: run.trace.failedBashCommands.length,
      failedCommandsSample,
      cost: run.trace.totalCost,
      tokens: run.trace.tokens,
      finalTextPreview: run.trace.finalText.slice(0, 1200),
      grade,
      sandboxDir: keepSandboxes ? sandbox.workspaceDir : null,
    };
  } finally {
    if (!keepSandboxes) sandbox.cleanup();
  }
}

async function runWithConcurrency(items, concurrency, fn) {
  const results = new Array(items.length);
  let nextIdx = 0;

  async function worker() {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await fn(items[idx], idx);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

async function main() {
  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  const opts = parseArgs(process.argv.slice(2));
  const allCases = loadAllCases();

  if (opts.list) {
    for (const c of allCases) {
      console.log(`${c.id.padEnd(30)} [${c.category}] ${c.title}`);
      console.log(`  Fleet evidence: ${c.fleetEvidence}`);
    }
    return;
  }

  const selectedCases = opts.cases.length > 0
    ? allCases.filter((c) => opts.cases.some((q) => c.id === q || c.id.startsWith(q)))
    : allCases;

  if (selectedCases.length === 0) {
    console.error(`No cases matched: ${opts.cases.join(', ')}`);
    process.exit(2);
  }

  const profile = loadProfile(opts.profile || config.defaultProfile);
  const model = opts.model || config.defaultModel;
  const concurrency = Math.max(1, opts.concurrency || config.concurrency || 4);
  const timeoutMs = opts.timeoutMs || config.timeoutMs || 180000;

  console.log(`Running ${selectedCases.length} eval case(s) | profile=${profile.name} | model=${model} | concurrency=${concurrency}`);

  const wallStart = Date.now();
  const caseResults = await runWithConcurrency(selectedCases, concurrency, async (caseDef) => {
    process.stdout.write(`  -> starting ${caseDef.id}...\n`);
    const res = await runSingleCase(caseDef, {
      profile,
      model,
      timeoutMs,
      providerConfigPath: config.providerConfigPath,
      keepSandboxes: opts.keepSandboxes,
    });
    const statusLabel = res.grade.passed ? 'PASS' : 'FAIL';
    process.stdout.write(
      `  <- ${statusLabel} ${caseDef.id}: ${res.grade.score}% (${res.grade.passedCount}/${res.grade.totalChecks} checks, ${res.failedBashCount} failed cmds, ${(res.durationMs / 1000).toFixed(1)}s)\n`,
    );
    return res;
  });

  const wallTimeMs = Date.now() - wallStart;
  const overallScore = Math.round(
    caseResults.reduce((acc, c) => acc + c.grade.score, 0) / caseResults.length,
  );
  const passedCases = caseResults.filter((c) => c.grade.passed).length;
  const totalFailedBashCommands = caseResults.reduce((acc, c) => acc + c.failedBashCount, 0);
  const totalCost = caseResults.reduce((acc, c) => acc + c.cost, 0);

  const runResult = {
    timestamp: new Date().toISOString(),
    profile: profile.name,
    model,
    overallScore,
    passedCases,
    totalCases: caseResults.length,
    totalFailedBashCommands,
    totalCost,
    wallTimeMs,
    cases: caseResults,
  };

  let compareResult = null;
  if (opts.compare) {
    compareResult = JSON.parse(fs.readFileSync(path.resolve(opts.compare), 'utf8'));
  }

  const md = formatMarkdownReport(runResult, compareResult);
  const resultsDir = path.resolve(REPO_ROOT, config.resultsDir || 'evals/agent-tooling/results');
  fs.mkdirSync(resultsDir, { recursive: true });

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const prefix = opts.out || `${profile.name}-${stamp}`;
  const jsonPath = path.join(resultsDir, `${prefix}.json`);
  const mdPath = path.join(resultsDir, `${prefix}.md`);
  fs.writeFileSync(jsonPath, `${JSON.stringify(runResult, null, 2)}\n`, 'utf8');
  fs.writeFileSync(mdPath, md, 'utf8');

  console.log('\n' + md);
  console.log(`Saved JSON: ${jsonPath}`);
  console.log(`Saved MD:   ${mdPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
