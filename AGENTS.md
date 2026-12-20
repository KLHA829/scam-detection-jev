# AGENTS.md — read this before changing anything

Local WhatsApp Web scam-filter bot: masks PII locally (`POST /v1/mask`), sends masked text to a required OpenAI-compatible LLM on every 1:1 DM, and auto-blocks **unsaved contacts only** on curated malicious-host URL matches after AI confirms scam. Human docs: [README.md](README.md), [DESIGN_DECISIONS.md](DESIGN_DECISIONS.md).

## Pull requests

- Each PR solves exactly one problem. Do not bundle several problems into one PR, and do not split one problem across several PRs.

## Where things live

| Path | Role |
|---|---|
| `whatsapp-bot.js` | WhatsApp client orchestration (transport-agnostic) |
| `wa-bridge/`, `lib/wa-transport/` | pure-Go `whatsmeow` + SQLite loopback HTTP/SSE sidecar (no Chromium/CGO) and JS adapter |
| `lib/handle-incoming.js` | inbound pipeline: structural link check → mask → LLM → block/operator policy |
| `lib/operator-handlers.js` | self-chat operator setup/review/unblock polls, commands, and action notices |
| `jevlike_serve.py`, `mask_spans.py`, `lib/jevlike-client.js` | local PII mask worker (`POST /v1/mask` required), its offline regex span/UTF-16 helpers, and HTTP client (`createMaskClient`) |
| `canto_tts_serve.py`, `lib/canto-tts-client.js` | opt-in loopback Cantonese WAV worker and client; local ONNX weights, no WhatsApp integration yet |
| `lib/operator-tts-phrases.js`, `data/operator-tts/`, `scripts/render-operator-tts.js` | fixed operator speech inventory, bundled Ogg/Opus clips and offline renderer; dynamic speech stays on the local worker |
| `lib/link-rules.js`, `lib/url-extract.js`, `lib/lookalike.js`, `lib/malicious-hosts.js` | structural URL/lookalike checks (no NL intent/warning regexes; `link-rules` is the public API over URL extraction and lookalike detection); `data/malicious-hosts.json` (blocklist) vs `data/threat-feed-hosts.json` (offline PhishTank prompt note only, never archives/blocks) |
| `lib/context-llm.js`, `lib/llm-review.js` | masked transcript review (`CONTEXT_LLM_ENABLED`, default **on**) and single-message fallback review |
| `lib/block-policy.js`, `lib/wa-actions.js`, `lib/operator-mode.js`, `lib/review-queue.js` | graded block, paced writes, automatic vs guided self-chat review |
| `lib/types.js` | shared JSDoc `@typedef` contracts for pipeline, LLM, transport, and review queue (`checkJs: true`) |
| `lib/operator-commands.js`, `lib/bot-contact-names.js`, `lib/user-restored-chats.js` | self-chat operator commands (`unblock`/`list`/`help`) and persisted bot-label / user-restored-chat registries |
| `lib/mini-whatsapp.js` (+ `-bridge.js` routes, `-util.js` helpers), `lib/mini-whatsapp-ui.js`, `scripts/mini-whatsapp.js` | local offline Mini-WhatsApp UI harness for testing without live QR |
| `stub-jevlike.js`, `test/support/mask-spans-stub.js` | offline test-only mask stub (never imported by live code) |

## Invariants — do not break

- **Primary users are elderly; false block cost is extreme.** Saved contacts and senders with unknown saved status (unresolved `@lid`, failed contact sync/recovery) are **never** auto-archived, auto-blocked, or auto-labeled — suspicious results always go to the operator's self-chat review card, even in automatic mode or before setup.
- **Auto-block rule:** Unsaved contacts auto-block **only** when the current message URL matches `data/malicious-hosts.json` (exact or suffix) **and** masked LLM review confirms scam. Blocklisted emails, lookalikes, short links, and phrase tropes (e.g. 轉數快, 驗證碼) never auto-block and never archive directly without masked LLM confirmation. Models (`context-llm`, `llm-review`) never auto-block on their own; **no jevlike score** drives live actions.
- **Mask before every outbound LLM call (fail closed):** Every external LLM call (review and guided Cantonese explanations) runs `POST /v1/mask` first and sends typed placeholders (`<PHONE_1>`, `<NAME_1>`, `<PII_1>` …) — never raw text, span lists, or local receipt name/phone. Only allowlisted `officialHosts` domains stay readable in prompts; curated malicious-host hits stay masked and add only a device-checked note (never the raw hostname). Mask failure or a missing PII head skips the LLM with no archive or block.
- **LLM review & cooldown:** `LLM_REVIEW_ENABLED` and `CONTEXT_LLM_ENABLED` default **on** (set `CONTEXT_LLM_ENABLED=0/false` for single-message `llm-review`; `LLM_REVIEW_ENABLED=false` disables both and fails closed). Archive requires `confidence >= LLM_REVIEW_MIN_CONFIDENCE` (default `0.7`); errors, `unknown`, or low confidence fail closed. Per-chat cooldown (`LLM_REVIEW_COOLDOWN_MS`, default 10 min) skips ordinary messages after a deferred review recommendation or successful automatic archive; curated malicious-host hits bypass cooldown.
- **First-message, pitch, & restored-chat guards:** On a first message from an unsaved sender with no prior turn, context-LLM archive requires `strong: true` or a current-message curated malicious-host match. Non-archive `pitch: true` only labels an unsaved sender `（可疑推銷）` (tracked in `BOT_CONTACT_NAMES_PATH` so bot-written labels do not count as saved contacts; removed via `DELETE /v1/contact/label` on confident `no_action` with `pitch: false`, never touching user-saved names or edited messages). User-restored chats (`USER_RESTORED_CHATS_PATH`) defer ordinary verdicts to the review card; for unsaved senders, a current-message curated malicious-host match clears that deferral after AI confirmation (guided mode still asks). Full decision matrix: [DESIGN_DECISIONS.md](DESIGN_DECISIONS.md#action-matrix-implemented).
- **Offline-only & config discipline:** No runtime network lookup of phone numbers or URLs (`scripts/update-threat-feeds.js` is manual/cron-only). Change thresholds and toggles via environment variables, never by editing code constants.
- **Enforcement:** Core invariants are locked in `lib/agent-trust.test.js`, `lib/agents-invariants.test.js`, and `scripts/ci-static-gates.js`.

## Commands

- `npm test` — offline JS + Python suite (stub worker, no WhatsApp/encoder); `npm test -- <test-file>` runs targeted JS tests with isolated env and `block-log-test-setup.js`.
- `npm run test:coverage` — `npm test` plus JS coverage; CI fails when lines/branches/functions drop below the floors in `scripts/check-coverage.js`.
- `npm run check` — single offline gate (`ci-static-gates` + `lint` + `typecheck` + `npm test`).
- `npm run lint`, `ruff check .`, `npm run typecheck` — JS/Python lint and JS typecheck.
- `npm run test:e2e` — local HTTP mask/LLM mock end-to-end test.
- `node scripts/legit-fpr.js` — false-positive report on `fixtures/legit-messages.json` (`lib/legit-fpr.test.js` in `npm test` compares vs `fixtures/legit-fpr-baseline.json`; `--update-baseline` only for intended changes).
- PII mask training, corpus ingest, and lab eval live in [scam-detection-jev-lab](https://github.com/KLHA829/scam-detection-jev-lab).
- `npm run wa-bridge:build` — build pure-Go `wa-bridge/` (`CGO_ENABLED=0`; supports `--goos`/`--goarch`); run before `npm start`.
- `(cd wa-bridge && go vet ./... && go test ./...)` — verify Go `whatsmeow` sidecar.
- `npm run test:e2e:boot` / `npm run test:e2e:boot:whatsmeow` — Chromium-free boot smoke waiting for QR (**never scan the QR**).
- Live run: `python jevlike_serve.py` (or `npm run jevlike`) + `npm start` with `LLM_REVIEW_*` set; offline stub: `npm run stub`.

## Landmines & workflow

- Never commit `.env`, `wa-bridge.db*`, `*.pt`, or HF encoder weights.
- Do not launch `npm start` for routine verification — WhatsApp Web needs interactive QR login and automation can log the session out (keep `wa-bridge.db`).
- `jevlike_serve.py` does not read `.env` (export `JEVLIKE_MASK_CKPT` in the worker shell).
- **Root-cause fixes:** Trace callers and state transitions; fix the root cause and add regression coverage—no symptom workarounds, silent fallbacks, or weakened tests.
- **Gardener:** Encode behavior fixes and doc corrections in tests, CI, or `.cursor/skills/verify-scam-bot/` — not only in this file.
- **Autopilot & verification:** Follow [`.cursor/skills/full-autopilot/SKILL.md`](.cursor/skills/full-autopilot/SKILL.md) and [`.cursor/skills/verify-scam-bot/SKILL.md`](.cursor/skills/verify-scam-bot/SKILL.md) (`bin/doctor`, `bin/drive-*`, `npm test`). Do not reopen settled invariants above.
