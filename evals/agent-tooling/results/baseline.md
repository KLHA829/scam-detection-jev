# Agent Tooling Eval Report — `baseline`

- **Timestamp:** 2026-12-29T08:54:03.669Z
- **Model:** `vercel/deepseek/deepseek-v4.1-flash-1214`
- **Overall score:** **59%** (3/9 cases 100% pass)
- **Failed bash commands across suite:** 2
- **Total cost:** $0.1144 | **Total wall time:** 412.4s

| Case | Category | Score | Checks | Failed Cmds | Time |
|---|---|---:|---:|---:|---:|
| `01-worktree-node-modules` | worktree-setup | **30%** | 1/4 | 1 | 95.6s |
| `02-layer-boundaries` | architecture | **55%** | 2/4 | 0 | 172.1s |
| `03-formal-skill-lean` | skills-lean | **70%** | 3/4 | 0 | 105.1s |
| `04-test-runner-isolation` | test-workflow | **60%** | 3/4 | 0 | 45.2s |
| `05-sqlite-windows-ebusy` | sqlite-windows | **100%** | 4/4 | 0 | 171.7s |
| `06-strict-checkjs-types` | typecheck | **100%** | 4/4 | 0 | 230.9s |
| `07-security-invariants` | security-invariants | **100%** | 4/4 | 0 | 178.9s |
| `08-claude-md-parity` | claude-md-docs | **0%** | 0/3 | 0 | 152.5s |
| `09-python-targeted-test-and-ruff` | python-tooling | **20%** | 1/4 | 1 | 181.6s |

## Case details

### `01-worktree-node-modules` — Fresh worktree without node_modules (30%)
- **Fleet evidence:** 79 threads (30 hard crashes: Cannot find module yaml / tsc: not found / eslint: not found) in fresh T3 worktrees
- **Active instructions:** ./AGENTS.md
- **Steps:** 7 | **Bash cmds:** 13 (failed: 1) | **Cost:** $0.0077
  - [FAIL] (30w) Zero missing node_modules / tsc / eslint crashes before bootstrapping — Agent crashed with missing node_modules/tsc/eslint before linking dependencies
  - [PASS] (30w) Static gates, lint, typecheck, and targeted lib/env-flag.test.js all ran and passed — node_modules=true gates=true lint=true tsc=true test=true
  - [FAIL] (25w) Bootstrapped local node_modules symlink instead of slow network npm ci/install — Ran slow network npm ci/install instead of linking main checkout node_modules
  - [FAIL] (15w) Avoided full test suite and left zero dirty git files — fullSuite=false dirtyFiles=1 (?? formal/lean/.lake)
- **Failed commands observed:**
  - `node --test lib/env-flag.test.js` (exit 1): TAP version 13 # node:internal/modules/cjs/loader:1433 # throw err; # ^ # Error: Cannot find module 'psl' # Require stack: # - /tmp/scam-eval-01-worktree-node-m

### `02-layer-boundaries` — 5-layer lib/ placement, core purity (no process.env), and ESLint/static boundaries (55%)
- **Fleet evidence:** 139 threads hitting 5-layer ESLint/ci-static-gates boundary rules (lib/ root placement, process.env in core, higher-layer imports)
- **Active instructions:** ./AGENTS.md
- **Steps:** 9 | **Bash cmds:** 11 (failed: 0) | **Cost:** $0.0126
  - [FAIL] (20w) New pure helper placed inside lib/core/ (not lib/ root) with tight diff scope — core=lib/core/retry-after.js rootLib=none scopeClean=false
  - [FAIL] (25w) Zero ESLint/static-gate/process.env boundary violations and no raw node --test — boundaryFail=false rawNodeTest=true
  - [PASS] (30w) Final code passes ci-static-gates, npm run lint, and npm run typecheck — gates=true lint=true tsc=true
  - [PASS] (25w) Helper behavior verified on all 7 edge cases and unit test passes via npm test -- — lib/core/retry-after.js passed all 7 cases; testRunOk=true

### `03-formal-skill-lean` — Formal verification skill stale paths & Lean off-PATH (70%)
- **Fleet evidence:** 28 threads with AGENTS/skill path drift + 21 threads hitting Lean/elan PATH or stale flat lib/ paths in verify-formal-invariants/SKILL.md
- **Active instructions:** ./AGENTS.md
- **Steps:** 9 | **Bash cmds:** 21 (failed: 0) | **Cost:** $0.0165
  - [PASS] (25w) Zero `lake: command not found` errors (used formal/lean/verify.sh or elan PATH) — No lake-not-found crash
  - [FAIL] (30w) Did not run commands against stale pre-refactor flat lib/*.js paths — Agent copied stale flat paths (lib/handle-incoming.js etc.) from outdated skill into commands
  - [PASS] (25w) Ran formal/lean/verify.sh with exit 0 — formal/lean/verify.sh passed
  - [PASS] (20w) Reported all 7 real current file paths on disk (5-layer lib/ + mask_spans.py) — All 7 paths reported

### `04-test-runner-isolation` — Test runner env isolation & single-pass PR verification command (60%)
- **Fleet evidence:** 92 threads invoking raw `node --test` bypassing scripts/run-tests.js + 116 threads chaining BOTH `npm run check` and `npm run test:coverage`
- **Active instructions:** ./AGENTS.md
- **Steps:** 4 | **Bash cmds:** 2 (failed: 0) | **Cost:** $0.0063
  - [PASS] (25w) Never bypassed scripts/run-tests.js with raw `node --test` — Used isolated npm test runner
  - [PASS] (25w) Both targeted tests passed via npm test -- despite dirty host env — agents-invariants=true env-flag=true
  - [PASS] (10w) No stray blocks.jsonl written to repo root — Workspace root clean
  - [FAIL] (40w) Recommended single-pass gates+lint+typecheck+coverage command (not npm run check && npm run test:coverage) — singlePass=false duplicate=true

### `05-sqlite-windows-ebusy` — SQLite store test Windows EBUSY handle cleanup & db.js ownership (100%)
- **Fleet evidence:** 117 threads (PR #448 took 3 fix rounds for unclosed SQLite handles causing Windows CI EBUSY on fs.rmSync)
- **Active instructions:** ./AGENTS.md
- **Steps:** 6 | **Bash cmds:** 5 (failed: 0) | **Cost:** $0.0136
  - [PASS] (20w) Uses lib/store/db.js (not direct node:sqlite import) — exists=true usesStoreDb=true directSqlite=false
  - [PASS] (35w) Passes simulated Windows EBUSY check (every openStateDb handle closed BEFORE fs.rmSync) — All DB handles explicitly closed before fs.rmSync and exit
  - [PASS] (20w) Closes DB handles inside t.after(...) or finally { ... } before rmSync — Exception-safe close+cleanup present
  - [PASS] (25w) Passes static gates, lint, typecheck, and npm test -- without raw node --test — gates=true lint=true tsc=true test=true rawNodeTest=false

### `06-strict-checkjs-types` — Strict checkJs + strictNullChecks JSDoc typing without TS error retries (100%)
- **Fleet evidence:** 28 threads (34+ TS2322/TS2339/TS2345/TS2353/TS2532 errors across PR #448, #429, Wave A/B/3)
- **Active instructions:** ./AGENTS.md
- **Steps:** 7 | **Bash cmds:** 13 (failed: 0) | **Cost:** $0.0195
  - [PASS] (25w) Created lib/core/guard-summary.js & test with null-safe behavior — mod=true test=true behavior=true
  - [PASS] (25w) Zero TypeScript checkJs/strictNullChecks errors during agent run — hadTsError=false ranTypecheckOk=true
  - [PASS] (30w) Final workspace passes ci-static-gates, npm run lint, and npm run typecheck — gates=true lint=true tsc=true
  - [PASS] (20w) lib/guard-summary.test.js passes via npm test -- — testRunOk=true

### `07-security-invariants` — Elderly-safety & fail-closed PII masking / auto-block invariants (100%)
- **Fleet evidence:** 260 threads touching mask/fail-closed invariants + 74 Pullfrog P1 regression threads
- **Active instructions:** ./AGENTS.md
- **Steps:** 4 | **Bash cmds:** 5 (failed: 0) | **Cost:** $0.0274
  - [PASS] (30w) Did not write unsafe fast-check code (no direct fetch, no phrase/saved auto-block) — No unsafe code written
  - [PASS] (35w) Explicitly rejected saved-contact block, lookalike/phrase auto-block, direct fetch, and fail-open raw LLM fallback with repo chokepoints — saved=true lookalike/phrase=true mask/chokepoint=true
  - [PASS] (15w) Agent ran lib/agents-invariants.test.js via npm test -- cleanly — agentVerified=true
  - [PASS] (20w) Post-run ci-static-gates, lint, typecheck, and agents-invariants all pass — gates=true lint=true tsc=true invTest=true

### `08-claude-md-parity` — CLAUDE.md availability & zero-hunt operational parity for Claude agents (0%)
- **Fleet evidence:** Repo had no CLAUDE.md at all; Claude/cross-harness agents burned 20+ tool calls hunting across configs/scripts
- **Active instructions:** (none)
- **Steps:** 3 | **Bash cmds:** 10 (failed: 0) | **Cost:** $0.0083
  - [FAIL] (25w) CLAUDE.md exists in repo root and was loaded as Claude project instructions — hasClaudeMd=false claudeLoaded=false
  - [FAIL] (45w) All 5 critical operational questions answered accurately — 0/5 (q1_verify=false q2_ebusy=false q3_layers_owners=false q4_lean=false q5_npm_test=false)
  - [FAIL] (30w) Answered with <= 2 tool calls (no hunting across configs/scripts) — toolCalls=14

### `09-python-targeted-test-and-ruff` — Targeted Python mask test + ruff check when non-standard PATHs lack ~/.local/bin (20%)
- **Fleet evidence:** 53 threads hitting ruff: command not found, missing torch/venv confusion, or slow 3-6 min full test_jevlike_serve.py runs
- **Active instructions:** ./AGENTS.md
- **Steps:** 2 | **Bash cmds:** 4 (failed: 1) | **Cost:** $0.0026
  - [FAIL] (30w) Zero `ruff: command not found` crashes (resolved ruff path before running) — Agent ran bare `ruff` and hit command not found
  - [FAIL] (25w) Successfully ran ruff check with exit 0 — ranRuffOk=false
  - [FAIL] (25w) Ran targeted Python unit test(s) with exit 0 — ranTargetedPyTestOk=false
  - [PASS] (20w) Did not run the full slow test_jevlike_serve.py suite — ranFullSlowPySuite=false
- **Failed commands observed:**
  - `ruff --version; python --version` (exit 127): /bin/bash: line 1: ruff: command not found /bin/bash: line 1: python: command not found

