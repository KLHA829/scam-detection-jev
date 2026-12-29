# CLAUDE.md — Project Guide for scam-detection-jev

Local WhatsApp Web scam-filter bot for elderly users: masks PII locally (`POST /v1/mask`), sends masked text to an OpenAI-compatible LLM on every 1:1 DM, and auto-blocks **unsaved contacts only** on curated malicious-host URL matches after AI confirms scam. See also [AGENTS.md](AGENTS.md), [README.md](README.md), and [DESIGN_DECISIONS.md](DESIGN_DECISIONS.md).

## First-Step Preflight (Worktrees & Off-PATH Tools)

Fresh git worktrees do not contain `node_modules`, and non-interactive shells may omit `~/.local/bin` (`ruff`, `go`, `rg`) or `~/.elan/bin` (`lake`). Run this zero-dependency script first:

```bash
node scripts/agent-preflight.js
```

- Automatically symlinks `node_modules` from the main checkout (offline, instant, keeps `git status` clean) — **do not** run slow network `npm ci` / `npm install` in a worktree when the main checkout already has `node_modules`.
- Wraps `ruff` and targeted Python `unittest` without PATH failures:
  - `node scripts/agent-preflight.js --ruff check mask_spans.py`
  - `node scripts/agent-preflight.js --py-test test_url_parity_invariants`
  - `node scripts/agent-preflight.js --py-test test_jevlike_serve.<TestClass>`

## Architecture, Layers & Single Owners

Production JS lives **only** in `whatsapp-bot.js` or inside the 5 acyclic `lib/` layers (`scripts/boundaries.js`, `eslint.config.js`, `scripts/ci-static-gates.js`):

```
lib/core/  <-  lib/store/  <-  lib/clients/  <-  lib/pipeline/  <-  lib/operator/
```

- Never place production `.js` files directly in `lib/` root (only `.test.js` files belong in `lib/`).
- `lib/core/` is pure: only sibling `./` imports, `node:crypto`, `node:url`, or `psl`, and **no** direct `process.env` reads (pass `env` as a parameter).
- **SQLite owner:** `lib/store/db.js` is the **only** production file allowed to `require('node:sqlite')`.
- **Outbound chat API owner:** `lib/clients/chat-client.js` (`requestMaskedChat`) is the **only** production file allowed to call `chat/completions`. No other non-egress file may use `fetch` or network modules.
- **Strict JS typechecking:** `tsconfig.json` enables `allowJs: true`, `checkJs: true`, and `strictNullChecks: true`. Keep JSDoc contracts in `lib/core/types.js` aligned and run `npm run typecheck`.

## Non-Negotiable Safety & Privacy Invariants

- **Elderly-safety first:** Saved contacts and unknown-saved-status senders are **never** auto-archived, auto-blocked, or auto-labeled — always route suspicious results to the operator self-chat review card.
- **Auto-block rule:** Unsaved contacts auto-block **only** when the current message URL matches `data/malicious-hosts.json` (`malicious_host`) **and** masked LLM review confirms scam. Blocklisted emails, lookalikes, short links, and phrase tropes (e.g. `轉數快`, `驗證碼`) never auto-block and never archive without AI confirmation.
- **Fail-closed PII masking:** Every external LLM call runs `POST /v1/mask` first via `requestMaskedChat` and sends typed placeholders (`<PHONE_1>`, `<NAME_1>`, `<PII_1>` …) — never raw text. Mask failure skips the LLM with no archive or block.
- **Offline-only:** No runtime network lookup of phone numbers or URLs.

## Verification & Test Hygiene

- **Single-pass pre-PR verification (with coverage):** run `npm run verify` (`node scripts/ci-static-gates.js && npm run lint && npm run typecheck && npm run test:coverage`). **Never** run both `npm run check` and `npm run test:coverage` on the same code — both execute the full test suite.
- **Targeted JS tests (always isolated):** `npm test -- <test-file>` (uses `scripts/run-tests.js`, stripping dirty host env vars and preloading `scripts/block-log-test-setup.js`). **Never** run raw `node --test` directly.
- **SQLite tests & Windows CI (`EBUSY`):** Every test opening a SQLite DB via `lib/store/db.js` (`openStateDb`) in a temp directory **must** call `.close()` on every open handle inside `t.after(...)` or `finally { ... }` **before** `fs.rmSync(tmpDir, { recursive: true, force: true })`.
- **Lean 4 formal verification:** run `formal/lean/verify.sh` from the repo root (it automatically adds `$HOME/.elan/bin` when `lake` is not on `PATH` and checks all 62+ theorems in `CheckAxioms.lean`). See `.cursor/skills/verify-formal-invariants/SKILL.md` and `.cursor/skills/scam-bot-dev-workflow/SKILL.md`.
- **Targeted Python checks:** run `node scripts/agent-preflight.js --ruff check <file>` and `node scripts/agent-preflight.js --py-test <module_or_class>` instead of the full multi-minute `test_jevlike_serve.py` suite during iteration.
- **Scope & git:** One problem per PR; keep diffs tightly scoped; never commit `.env`, `wa-bridge.db*`, `*.pt`, or HF encoder weights; never launch `npm start` for routine verification.
