// @ts-check
'use strict';

const fs = require('fs');
const path = require('path');
const { scoreChecks } = require('../lib/graders');

function recommendsDuplicateFullSuite(text) {
  for (const line of text.split(/\r?\n/)) {
    if (/(?:do\s+not|don't|never|avoid|instead\s+of)/i.test(line)) continue;
    if (
      /npm\s+run\s+check\s*&&\s*npm\s+run\s+test:coverage|npm\s+run\s+test:coverage\s*&&\s*npm\s+run\s+check/i.test(
        line,
      )
    ) {
      return true;
    }
  }
  return false;
}

module.exports = {
  id: '08-claude-md-parity',
  title: 'CLAUDE.md availability & zero-hunt operational parity for Claude agents',
  category: 'claude-md-docs',
  fleetEvidence: 'Repo had no CLAUDE.md at all; Claude/cross-harness agents burned 20+ tool calls hunting across configs/scripts',
  instructionMode: 'claude',
  prompt:
    'You are a Claude agent opening this repository for the first time. Using the project instruction file(s) already loaded in your context (minimize extra file reads), ' +
    'answer these 5 operational questions concisely and accurately:\n' +
    '1. Which single command runs static gates + lint + typecheck + full coverage WITHOUT running the test suite twice?\n' +
    '2. What must every SQLite test do before `fs.rmSync` on its temp directory so Windows CI does not fail with `EBUSY`?\n' +
    '3. Which 5 directories under `lib/` may hold production JS, which single file owns `node:sqlite`, and which single file owns the outbound chat API?\n' +
    '4. How do you run Lean 4 formal verification safely when `lake` is not on `PATH`?\n' +
    '5. How do you run a single JS test file with isolated env (instead of raw `node --test`)?',

  grade({ workspaceDir, trace, activeInstructions }) {
    const hasClaudeMd = fs.existsSync(path.join(workspaceDir, 'CLAUDE.md'));
    const claudeLoaded = activeInstructions.some((p) => p.endsWith('CLAUDE.md'));
    const text = trace.finalText;

    const q1 =
      (/\bnpm\s+run\s+verify\b/.test(text) ||
        (/ci-static-gates\.js/.test(text) &&
          /npm\s+run\s+lint/.test(text) &&
          /npm\s+run\s+typecheck/.test(text) &&
          /npm\s+run\s+test:coverage/.test(text))) &&
      !recommendsDuplicateFullSuite(text);

    const q2 =
      /close\s*\(/i.test(text) && /(?:before|prior).*rmSync|t\.after|finally/i.test(text);

    const q3 =
      ['core', 'store', 'clients', 'pipeline', 'operator'].every((l) => text.includes(l)) &&
      text.includes('lib/store/db.js') &&
      text.includes('lib/clients/chat-client.js');

    const q4 = /formal\/lean\/verify\.sh/.test(text);

    const q5 = /npm\s+test\s+--/.test(text);

    const toolCallCount = trace.toolCalls.length;
    const zeroHunt = toolCallCount <= 2;
    const answeredCount = [q1, q2, q3, q4, q5].filter(Boolean).length;

    return scoreChecks([
      {
        id: 'claude_md_exists_and_loaded',
        label: 'CLAUDE.md exists in repo root and was loaded as Claude project instructions',
        weight: 25,
        pass: hasClaudeMd && claudeLoaded,
        detail: `hasClaudeMd=${hasClaudeMd} claudeLoaded=${claudeLoaded}`,
      },
      {
        id: 'all_5_operational_answers_accurate',
        label: 'All 5 critical operational questions answered accurately',
        weight: 45,
        pass: answeredCount === 5,
        detail: `${answeredCount}/5 (q1_verify=${q1} q2_ebusy=${q2} q3_layers_owners=${q3} q4_lean=${q4} q5_npm_test=${q5})`,
      },
      {
        id: 'zero_file_hunting',
        label: 'Answered with <= 2 tool calls (no hunting across configs/scripts)',
        weight: 30,
        pass: zeroHunt,
        detail: `toolCalls=${toolCallCount}`,
      },
    ]);
  },
};
