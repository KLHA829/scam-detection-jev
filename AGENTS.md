# AGENTS.md — read this before changing anything

Local WhatsApp scam-filter bot: masks PII locally (`POST /v1/mask`), asks an OpenAI-compatible LLM about the masked text, and auto-blocks unsaved contacts only on curated malicious-host URLs. Why it works this way: [DESIGN_DECISIONS.md](DESIGN_DECISIONS.md). Setup: [README.md](README.md). Settings: [.env.example](.env.example).

## Pull requests

- Each PR solves exactly one problem. Do not bundle several problems into one PR, and do not split one problem across several PRs.

## Invariants — do not break

- **Primary users are elderly; a false block costs the most.** Saved contacts and senders with unknown saved status are never auto-archived, auto-blocked or auto-labeled; suspicious results go to the operator's self-chat review card.
- **Auto-block:** only an unsaved contact, a current-message URL in `data/malicious-hosts.json`, and masked AI confirming scam. Nothing else blocks, and no link rule archives without masked AI confirmation.
- **Mask before every external LLM call, fail closed.** Only typed placeholders leave the machine; mask failure skips the LLM with no archive or block.
- **Offline-only and env-configured:** no runtime lookup of numbers or URLs; change thresholds and toggles through env, not code constants.
- **Enforcement:** `lib/agent-trust.test.js`, `lib/agents-invariants.test.js` and `scripts/ci-static-gates.js` lock the details. Change behavior there, not in prose.

## Commands

- `npm run check` — the offline gate (static gates, lint, typecheck, `npm test`); also run `ruff check .`.
- `npm test -- <test-file>` runs targeted JS tests with the same isolated env.
- `node scripts/legit-fpr.js --update-baseline` only for an intended false-positive change.
- `(cd wa-bridge && go vet ./... && go test ./...)` for the Go sidecar.
- `npm run test:e2e:boot` waits for a QR code — **never scan it**.

## Landmines & workflow

- Do not launch `npm start` for routine verification — WhatsApp needs an interactive QR login and automation can log the session out (keep `wa-bridge.db`).
- **Root-cause fixes:** trace callers and state transitions; fix the root cause and add regression coverage — no symptom workarounds, silent fallbacks, or weakened tests.
- **Gardener:** encode behavior fixes and doc corrections in tests, CI, or `.cursor/skills/verify-scam-bot/` — not only in this file.
- **Autopilot & verification:** follow [`.cursor/skills/full-autopilot/SKILL.md`](.cursor/skills/full-autopilot/SKILL.md) and [`.cursor/skills/verify-scam-bot/SKILL.md`](.cursor/skills/verify-scam-bot/SKILL.md). Do not reopen settled invariants above.
