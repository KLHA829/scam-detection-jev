# AGENTS.md — read this before changing anything

Local WhatsApp Web scam-filter bot: masks PII locally (`POST /v1/mask`), sends masked text to a required OpenAI-compatible LLM on every 1:1 DM, and auto-blocks **unsaved contacts only** on curated malicious-host URL matches after AI confirms scam. Human docs: [README.md](README.md), [DESIGN_DECISIONS.md](DESIGN_DECISIONS.md).

## Pull requests

- Each PR solves exactly one problem. Do not bundle several problems into one PR, and do not split one problem across several PRs.

## Where things live

The `lib/` layers are acyclic (`core <- store <- clients <- pipeline <- operator`) and enforced by `eslint.config.js`, `scripts/boundaries.js`, and `scripts/ci-static-gates.js`.

| Path | Role |
|---|---|
| `whatsapp-bot.js` | thin process entrypoint and `module.exports` surface (transport-agnostic) |
| `wa-bridge/`, `lib/clients/whatsmeow/` | pure-Go `whatsmeow` + SQLite loopback HTTP/SSE sidecar (no Chromium/CGO) and split JS adapter |
| `lib/core/`, `lib/pipeline/handle-incoming.js` | pure domain helpers and inbound pipeline: structural link check → mask → LLM → block/operator policy |
| `lib/operator/` | self-chat operator setup/review/unblock polls, commands, action notices, and bot session orchestration |
| `jevlike_serve.py`, `mask_spans.py`, `name_guard_onnx.py`, `lib/clients/jevlike-client.js` | local PII mask worker (`POST /v1/mask` required), its offline regex span/UTF-16 helpers, V12.2 bilingual ONNX name guard companion head, and HTTP client (`createMaskClient`) |
| `lib/pipeline/link-rules.js`, `lib/core/url-extract.js`, `lib/pipeline/lookalike.js`, `lib/store/malicious-hosts.js` | structural URL/lookalike checks (no NL intent/warning regexes; `link-rules` is the public API over URL extraction and lookalike detection); `data/malicious-hosts.json` (blocklist) vs `data/threat-feed-hosts.json` (offline PhishTank/HKMA/Phishing.Database prompt note only, never archives/blocks) |
| `lib/pipeline/context-llm.js`, `lib/pipeline/llm-review.js`, `lib/pipeline/local-evidence.js`, `lib/core/semantic-mask.js`, `lib/clients/chat-client.js`, `lib/store/recent-context.js` | masked transcript review (`CONTEXT_LLM_ENABLED`, default **on**), V12.1 semantic masking & local device evidence (`SEMANTIC_MASKING_ENABLED`, default **on**), single-message fallback review, the chat HTTP boundary, and recent-context persistence |
| `lib/core/block-policy.js`, `lib/clients/wa-actions.js`, `lib/store/operator-mode.js`, `lib/store/review-queue.js` | graded block, paced writes, automatic vs guided self-chat review |
| `lib/core/types.js` | shared JSDoc `@typedef` contracts for pipeline, LLM, transport, and review queue (`checkJs: true`) |
| `lib/operator/commands.js`, `lib/store/bot-contact-names.js`, `lib/store/user-restored-chats.js` | self-chat operator commands (`unblock`/`list`/`help`) and persisted bot-label / user-restored-chat registries |
| `tools/mini-whatsapp/` (index/bridge/ui/util + test), `scripts/mini-whatsapp.js` | local offline Mini-WhatsApp UI harness for testing without live QR |
| `stub-jevlike.js`, `test/support/mask-spans-stub.js` | offline test-only mask stub (never imported by live code) |
| `scripts/agent-preflight.js`, `CLAUDE.md`, `.cursor/skills/scam-bot-dev-workflow/SKILL.md` | zero-dependency worktree/tool-PATH bootstrapper (`node_modules` symlink, `ruff`/`go`/`lake`/`python3` wrappers), Claude project instructions, and dev workflow skill |
| `formal/lean/`, `.cursor/skills/verify-formal-invariants/SKILL.md` | Lean 4.16.0 machine-checked proofs for inbound policy, PII span merging, and UTF-16 conversion (`formal/lean/verify.sh`) |

## Invariants — do not break

- **Primary users are elderly; false block cost is extreme.** Saved contacts and senders with unknown saved status (unresolved `@lid`, failed contact sync/recovery) are **never** auto-archived, auto-blocked, or auto-labeled — suspicious results always go to the operator's self-chat review card, even in automatic mode or before setup.
- **Auto-block rule:** Unsaved contacts auto-block **only** when the current message URL matches `data/malicious-hosts.json` (exact or suffix) **and** masked LLM review confirms scam. Blocklisted emails, lookalikes, short links, and phrase tropes (e.g. 轉數快, 驗證碼) never auto-block and never archive directly without masked LLM confirmation. Models (`context-llm`, `llm-review`) never auto-block on their own; **no jevlike score** drives live actions.
- **Mask before every outbound LLM call (fail closed):** Every external LLM call (review and guided Cantonese explanations) runs `POST /v1/mask` first and sends typed placeholders (`<PHONE_1>`, `<NAME_1>`, `<PII_1>` …) — never raw text, span lists, or local receipt name/phone. Only allowlisted `officialHosts` domains stay readable in prompts; curated malicious-host hits stay masked and add only a device-checked note (never the raw hostname). Mask failure or a missing PII head skips the LLM with no archive or block.
- **LLM review & cooldown:** `LLM_REVIEW_ENABLED` and `CONTEXT_LLM_ENABLED` default **on** (set `CONTEXT_LLM_ENABLED=0/false` for single-message `llm-review`; `LLM_REVIEW_ENABLED=false` disables both and fails closed). Archive requires `confidence >= LLM_REVIEW_MIN_CONFIDENCE` (default `0.7`); errors, `unknown`, or low confidence fail closed. Per-chat cooldown (`LLM_REVIEW_COOLDOWN_MS`, default 10 min) skips ordinary messages after a deferred review recommendation or successful automatic archive; curated malicious-host hits bypass cooldown.
- **First-message, pitch, & restored-chat guards:** On a first message from an unsaved sender with no prior turn, context-LLM archive requires `strong: true` or a current-message curated malicious-host match. Non-archive `pitch: true` only labels an unsaved sender `（可疑推銷）` when the operator opts in with `PITCH_LABEL_ENABLED=true` (default `false`; tracked in the bot state database (`BOT_STATE_DB_PATH`) so bot-written labels do not count as saved contacts; removed via `DELETE /v1/contact/label` on confident `no_action` with `pitch: false`, never touching user-saved names or edited messages). User-restored chats (tracked in `BOT_STATE_DB_PATH`) defer ordinary verdicts to the review card; for unsaved senders, a current-message curated malicious-host match clears that deferral after AI confirmation (guided mode still asks). Full decision matrix: [DESIGN_DECISIONS.md](DESIGN_DECISIONS.md#action-matrix-implemented).
- **Offline-only & config discipline:** No runtime network lookup of phone numbers or URLs (`scripts/update-threat-feeds.js` is manual/cron-only). Change thresholds and toggles via environment variables, never by editing code constants.
- **Enforcement:** Core invariants are locked in `lib/agent-trust.test.js`, `lib/agents-invariants.test.js`, `scripts/ci-static-gates.js`, `scripts/boundaries.js`, `lib/eslint-boundaries.test.js`, and `formal/lean/verify.sh`.

## Commands

- `node scripts/agent-preflight.js` (`npm run agent:preflight`) — zero-dependency worktree & tool-PATH bootstrapper; run first in a fresh worktree (symlinks `node_modules` from the main checkout instead of slow `npm ci` and resolves `ruff`/`go`/`lake`/`python3`). Also supports `--ruff <args...>` and `--py-test <unittest-targets...>`.
- `npm test` — offline JS + Python suite (stub worker, no WhatsApp/encoder); `npm test -- <test-file>` runs targeted JS tests with isolated env and `block-log-test-setup.js` (**never** invoke raw `node --test` directly). Set `TEST_CONCURRENCY=1` (or `2`) when running multiple local agents concurrently on shared CPU/RAM.
- `npm run verify` — **single-pass pre-PR gate with coverage** (`node scripts/ci-static-gates.js && npm run lint && npm run typecheck && npm run test:coverage`). **Never** run both `npm run check` and `npm run test:coverage` on unchanged code (both run the entire test suite).
- `npm run test:coverage` — `npm test` plus JS coverage; CI fails when lines/branches/functions drop below the floors in `scripts/check-coverage.js`.
- `npm run check` — single offline gate without coverage (`ci-static-gates` + `lint` + `typecheck` + `npm test`).
- `npm run lint`, `node scripts/agent-preflight.js --ruff check .` (or `ruff check .`), `npm run typecheck` — JS/Python lint and JS typecheck (`checkJs: true`, `strictNullChecks: true`).
- `node scripts/agent-preflight.js --py-test test_url_parity_invariants` / `test_jevlike_serve.<TestClass>` — fast targeted Python unittest runs during iteration (avoid running the full multi-minute `test_jevlike_serve.py` repeatedly).
- `formal/lean/verify.sh` — single-command Lean 4 proof & axiom check (handles `$HOME/.elan/bin` automatically when `lake` is not on `PATH`).
- `npm run test:e2e` — local HTTP mask/LLM mock end-to-end test.
- `npm run eval:agent-tooling` — run the fleet-mined agent tooling eval harness (`evals/agent-tooling/`).
- `node scripts/legit-fpr.js` — false-positive report on `fixtures/legit-messages.json` (`lib/legit-fpr.test.js` in `npm test` compares vs `fixtures/legit-fpr-baseline.json`; `--update-baseline` only for intended changes).
- PII mask training, corpus ingest, and lab eval live in [scam-detection-jev-lab](https://github.com/KLHA829/scam-detection-jev-lab).
- `npm run wa-bridge:build` — build pure-Go `wa-bridge/` (`CGO_ENABLED=0`; supports `--goos`/`--goarch`); run before `npm start`.
- `(cd wa-bridge && go vet ./... && go test ./...)` — verify Go `whatsmeow` sidecar.
- `npm run test:e2e:boot` / `npm run test:e2e:boot:whatsmeow` — Chromium-free boot smoke waiting for QR (**never scan the QR**).
- Live run: `python jevlike_serve.py` (or `npm run jevlike`) + `npm start` with `LLM_REVIEW_*` set; offline stub: `npm run stub`.

## Landmines & workflow

- **Worktrees & off-PATH tools:** Fresh git worktrees have no `node_modules`; run `node scripts/agent-preflight.js` first to symlink `node_modules` from the main checkout instead of running `npm ci`. Use `--ruff` / `--py-test` when `ruff` or `python` is not on `PATH`.
- **5-layer boundaries & single owners:** Place production JS inside `lib/{core,store,clients,pipeline,operator}/` (never `lib/` root). `lib/core/` may not read `process.env` directly (pass `env`). Only `lib/store/db.js` may `require('node:sqlite')`; only `lib/clients/chat-client.js` (`requestMaskedChat`) may call `chat/completions`.
- **Windows CI SQLite `EBUSY`:** Every test that opens a DB via `lib/store/db.js` (`openStateDb`) in a temp dir **must** explicitly `.close()` every open handle inside `t.after(...)` or `finally { ... }` **before** `fs.rmSync(tmpDir, { recursive: true, force: true })`.
- Never commit `.env`, `wa-bridge.db*`, `*.pt`, or HF encoder weights.
- Do not launch `npm start` for routine verification — WhatsApp Web needs interactive QR login and automation can log the session out (keep `wa-bridge.db`).
- `jevlike_serve.py` does not read `.env` (export `JEVLIKE_MASK_CKPT` in the worker shell).
- **Root-cause fixes:** Trace callers and state transitions; fix the root cause and add regression coverage—no symptom workarounds, silent fallbacks, or weakened tests.
- **Gardener:** Encode behavior fixes and doc corrections in tests or `scripts/ci-static-gates.js` — not only in this file.
- **Verification:** While editing, run `node scripts/ci-static-gates.js && npm run lint && npm run typecheck && npm test -- <affected-test-file>`. Before opening a PR, run `npm run verify` once (and `npm run test:e2e` when relevant). Do not reopen settled invariants above.
