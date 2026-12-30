---
name: scam-bot-dev-workflow
description: "Daily engineering workflow for scam-detection-jev: worktree bootstrap (agent-preflight.js), 5-layer lib/ architecture, checkJs JSDoc rules, Windows CI SQLite handle hygiene, isolated test runner, single-pass npm run verify, and targeted Python/ruff checks."
---

# scam-detection-jev Developer & Agent Workflow

## 1. Fresh worktree & off-PATH tool bootstrap (run first)

Fresh git worktrees do not contain `node_modules`, and non-interactive subagent shells may omit `~/.local/bin` (`ruff`, `go`, `rg`) or `~/.elan/bin` (`lake`). Run the zero-dependency preflight script **before** running `eslint`, `tsc`, `ruff`, `python`, or `npm test`:

```bash
node scripts/agent-preflight.js
```

- Automatically symlinks `node_modules` from the main checkout (instant, offline, keeps `git status` clean) instead of slow network `npm ci`.
- Prints exact paths for `node`, `npm`, `python`, `torchPython`, `ruff`, `go`, `rg`, `lake`, and `formal/lean/verify.sh`.
- Run `ruff` or targeted Python unit tests without PATH failures via:
  - `node scripts/agent-preflight.js --ruff check mask_spans.py`
  - `node scripts/agent-preflight.js --py-test test_url_parity_invariants`
  - `node scripts/agent-preflight.js --py-test test_jevlike_serve.<TestClass>`

## 2. Five-layer `lib/` architecture & single owners

Production JS may live **only** in `whatsapp-bot.js` or inside one of the 5 acyclic layers (`scripts/boundaries.js` + `eslint.config.js` + `scripts/ci-static-gates.js`):

```
lib/core/  <-  lib/store/  <-  lib/clients/  <-  lib/pipeline/  <-  lib/operator/
```

- Never place production `.js` files directly in `lib/` root (only `.test.js` files live there).
- `lib/core/` is pure: it may only `require` sibling `./` modules, `node:crypto`, `node:url`, or `psl`, and may **not** read `process.env` directly (pass `env` as a parameter).
- **Single SQLite owner:** `lib/store/db.js` (no other production file may `require('node:sqlite')`).
- **Single outbound LLM chat API owner:** `lib/clients/chat-client.js` (`requestMaskedChat`). No other production file may call `chat/completions` or `fetch` outside the allowlisted egress clients in `scripts/boundaries.js`.

## 3. Strict JS typechecking (`checkJs` + `strictNullChecks`)

`tsconfig.json` enables `allowJs: true`, `checkJs: true`, and `strictNullChecks: true` across `whatsapp-bot.js`, `lib/**/*.js`, `scripts/**/*.js`, `tools/**/*.js`, and `stub-jevlike.js`.

- Annotate nullable inputs, returns, and shared options with JSDoc (`@param`, `@returns`, `@typedef`) and update `lib/core/types.js` whenever adding fields to shared contracts (e.g. `OperatorDeps`).
- Always verify with `npm run typecheck`.

## 4. SQLite tests & Windows CI (`EBUSY`)

Every test that calls `openStateDb(...)` (from `lib/store/db.js`) in a temporary directory **must** explicitly `.close()` every opened DB handle inside `t.after(...)` or `finally { ... }` **before** calling `fs.rmSync(tmpDir, { recursive: true, force: true })`. Unclosed handles pass on Linux but fail `verify-smoke-windows` with `EBUSY: resource busy or locked`.

## 5. Testing & single-pass PR verification

- **Targeted JS tests (always use the wrapper):** `npm test -- <test-file>` (runs `scripts/run-tests.js`, which strips dirty host env vars and preloads `scripts/block-log-test-setup.js`). **Never** run raw `node --test` directly.
- **Single-pass pre-PR gate (with coverage):** `npm run verify` (`node scripts/ci-static-gates.js && npm run lint && npm run typecheck && npm run test:coverage`). **Never** chain `npm run check && npm run test:coverage` — both run the entire test suite.
- **Formal Lean 4 proofs:** `formal/lean/verify.sh` (handles `$HOME/.elan/bin` automatically).
- **Targeted Python tests:** run only the relevant module/class (`node scripts/agent-preflight.js --py-test test_url_parity_invariants` or `test_jevlike_serve.<TestClass>`) instead of the full multi-minute `test_jevlike_serve` suite during iteration.
