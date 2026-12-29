'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { parseOpenCodeTrace } = require('../evals/agent-tooling/lib/opencode-runner');
const { scoreChecks } = require('../evals/agent-tooling/lib/graders');
const { loadProfile, createSandbox } = require('../evals/agent-tooling/lib/sandbox');
const { formatMarkdownReport } = require('../evals/agent-tooling/lib/report');

describe('evals/agent-tooling harness', () => {
  it('parseOpenCodeTrace extracts bash commands, failures, text, tokens, and cost', () => {
    const ndjson = [
      JSON.stringify({
        type: 'tool_use',
        sessionID: 'ses_1',
        part: {
          tool: 'bash',
          state: {
            status: 'completed',
            input: { command: 'ruff check .' },
            output: 'ruff: command not found',
            metadata: { exit: 127 },
          },
        },
      }),
      JSON.stringify({
        type: 'text',
        sessionID: 'ses_1',
        part: { text: 'Done.' },
      }),
      JSON.stringify({
        type: 'step_finish',
        sessionID: 'ses_1',
        part: { cost: 0.0025, tokens: { input: 100, output: 20, reasoning: 5 } },
      }),
    ].join('\n');

    const trace = parseOpenCodeTrace(ndjson);
    assert.equal(trace.sessionId, 'ses_1');
    assert.equal(trace.steps, 1);
    assert.equal(trace.bashCommands.length, 1);
    assert.equal(trace.failedBashCommands.length, 1);
    assert.equal(trace.failedBashCommands[0].exitCode, 127);
    assert.equal(trace.finalText, 'Done.');
    assert.equal(trace.totalCost, 0.0025);
    assert.equal(trace.tokens.input, 100);
  });

  it('scoreChecks computes weighted percentages and pass state accurately', () => {
    const res = scoreChecks([
      { id: 'a', label: 'A', weight: 30, pass: true },
      { id: 'b', label: 'B', weight: 70, pass: false },
    ]);
    assert.equal(res.score, 30);
    assert.equal(res.passed, false);
    assert.equal(res.passedCount, 1);
    assert.equal(res.totalChecks, 2);
  });

  it('createSandbox enforces owner-only permissions on sandbox config dir and opencode.json', (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-provider-test-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const tinyRepo = path.join(tmpDir, 'repo');
    fs.mkdirSync(tinyRepo, { recursive: true });
    fs.writeFileSync(path.join(tinyRepo, 'README.md'), 'tiny\n', 'utf8');
    spawnSync('git', ['init', '--quiet'], { cwd: tinyRepo });
    spawnSync('git', ['config', 'user.name', 'Test'], { cwd: tinyRepo });
    spawnSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: tinyRepo });
    spawnSync('git', ['add', 'README.md'], { cwd: tinyRepo });
    spawnSync('git', ['commit', '--quiet', '-m', 'init'], { cwd: tinyRepo });

    const providerFile = path.join(tmpDir, 'opencode.json');
    fs.writeFileSync(
      providerFile,
      JSON.stringify({ provider: { dummy: { options: { apiKey: '{env:DUMMY_KEY}' } } } }),
      'utf8',
    );

    const profile = loadProfile('current');
    const sb = createSandbox({
      caseDef: { id: 'perm-test', instructionMode: 'default', omitNodeModules: true },
      profile,
      providerConfigPath: providerFile,
      repoRoot: tinyRepo,
    });
    t.after(() => sb.cleanup());

    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(sb.rootDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(sb.configDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(sb.configDir, 'opencode.json')).mode & 0o777, 0o600);
    }
    assert.equal(fs.existsSync(path.join(sb.workspaceDir, 'CLAUDE.md')), true);
  });

  it('formatMarkdownReport renders comparison deltas cleanly', () => {
    const base = {
      timestamp: '2026-12-29T00:00:00Z',
      profile: 'baseline',
      model: 'test-model',
      overallScore: 50,
      passedCases: 0,
      totalCases: 1,
      totalFailedBashCommands: 2,
      totalCost: 0.01,
      wallTimeMs: 1000,
      cases: [{ id: 'c1', title: 'C1', category: 'cat', fleetEvidence: 'ev', activeInstructions: [], durationMs: 1000, steps: 1, bashCount: 1, failedBashCount: 2, failedCommandsSample: [], cost: 0.01, grade: { score: 50, passedCount: 1, totalChecks: 2, checks: [] } }],
    };
    const curr = { ...base, profile: 'current', overallScore: 100, passedCases: 1, totalFailedBashCommands: 0, cases: [{ ...base.cases[0], failedBashCount: 0, grade: { score: 100, passedCount: 2, totalChecks: 2, checks: [] } }] };
    const md = formatMarkdownReport(curr, base);
    assert.match(md, /\+50 pts/);
    assert.match(md, /50% -> 100%/);
  });
});
