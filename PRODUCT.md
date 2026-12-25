# PRODUCT.md — scam-detection-jev

Drafted for the autonomous software factory from repo-local evidence
(`README.md`, `DESIGN_DECISIONS.md`, `AGENTS.md`).
Items marked **OWNER TODO** / **Not yet specified** are gaps the repository
does not answer; do not guess them.

## What it is

A personal, self-hosted WhatsApp Web bot for a single operator's own account.
It screens inbound 1:1 direct messages for scams: PII is masked on the local
machine by a jevlike worker (`POST /v1/mask`), the masked text is judged by an
OpenAI-compatible LLM, suspicious DMs are archived, and unsaved contacts are
auto-blocked only on a curated malicious-host URL match confirmed by AI.
Benign, `no_action`, and fail-closed outcomes never archive, block, or route
to review — with one exception: a confident context-LLM `no_action` with
`pitch: false` may clear a prior bot-written pitch label (never a
user-saved name). Only suspicious cases that fall outside the
automatic-action rules route to the operator's self-chat for review.

## Target users

- **Primary protected users: elderly WhatsApp users.** The false-block cost is
  treated as extreme because a wrong block cuts off family and caregivers
  (DESIGN_DECISIONS.md "Why false blocks matter most"; AGENTS.md invariants).
- **Operator: the WhatsApp account owner**, who runs the bot on their own
  machine (Windows / macOS / Linux / Raspberry Pi) and answers self-chat
  review cards in automatic or guided mode.
- Language and scam-pattern focus: Hong Kong Cantonese and
  traditional-Chinese DMs — FPS 轉數快, OTP 驗證碼, courier and impersonation
  tropes; HK and TW DM patterns are named in DESIGN_DECISIONS.md, and the
  committed corpus includes a Cantonese-focus subset
  ([scam-detection-jev-lab](https://github.com/KLHA829/scam-detection-jev-lab) `data/corpus/README.md`).
- **OWNER TODO:** whether the product stays a single-operator personal tool
  or is meant to be packaged for other elderly users / caregivers is not
  stated anywhere in the repo.

## Objectives

Documented behavior the product must deliver:

1. Screen every non-ignored inbound 1:1 DM — including DMs from saved
   contacts, since account-takeover scams arrive from hijacked numbers —
   except that per-chat cooldown (`LLM_REVIEW_COOLDOWN_MS`, default 10 min)
   skips LLM review for ordinary messages after a deferred review
   recommendation or automatic archive unless the current message matches
   the curated malicious-host blocklist.
2. Keep PII on the machine: mask before every external LLM call and fail
   closed when the mask worker is unavailable or the PII head is missing.
3. Archive suspicious chats from unsaved senders automatically (automatic
   mode), or hold them for the operator (guided mode, saved senders, unknown
   saved status, user-restored chats).
4. Auto-block **only** the narrow case: unsaved contact + current-message
   curated malicious-host URL + AI-confirmed archive/scam recommendation +
   an operator mode already chosen (`OPERATOR_MODE` set, or the first
   self-chat setup poll answered). Before setup and in guided mode,
   the bot asks before changing a chat and leaves contact names alone
   unless the owner explicitly chooses a block.
5. Give the operator a local audit trail: self-chat review cards, receipts
   with chat name and phone, `blocks.jsonl`, and operator commands
   (`unblock` / `list` / `help`).

**OWNER TODO:** no measurable success criteria are documented — no target
scam catch rate, user-count goal, or adoption metric.

## False-positive / false-negative posture

Explicitly asymmetric, per AGENTS.md invariants and DESIGN_DECISIONS.md:

- **A false block is the worst outcome** (extreme cost). Saved contacts and
  senders whose saved status cannot be resolved are never auto-archived,
  auto-blocked, or auto-labeled — suspicious results always go to the
  operator review card, even in automatic mode or before setup.
- **A false archive is cheaper than a block** but still guarded: LLM archive
  requires `confidence >= LLM_REVIEW_MIN_CONFIDENCE` (default `0.7`). The
  extra first-message gate applies only to the default context-LLM path
  (`lib/context-llm.js`): a first message from an unsaved sender also needs
  `strong: true` or a current-message curated malicious-host match. The
  single-message fallback (`lib/llm-review.js`, `CONTEXT_LLM_ENABLED=0`)
  has no `strong` field in its schema and archives on a scam verdict
  meeting confidence. Ordinary verdicts in user-restored chats defer to
  review, though an unsaved sender with a current-message curated
  malicious-host match can clear that deferral after AI confirmation
  (guided mode still asks).
- **A false negative (missed scam) is the accepted trade-off**: mask failure,
  LLM errors, `unknown`, and low confidence never archive or block (fail
  closed); on the default context-LLM path, however, an unsaved sender with
  `pitch: true` can still receive a non-archiving `（可疑推銷）` label
  without meeting the archive confidence threshold when the operator opts in
  with `PITCH_LABEL_ENABLED=true` (default `false`; `lib/context-llm.js`).
- Measured today by `node scripts/legit-fpr.js`: ~300 legitimate messages
  (family, banks, delivery, clinics, government, forwarded anti-scam
  warnings; Chinese, English, and mixed) run through the real inbound
  handler with the model forced to `not_scam`, so every hit comes from the
  bot's own rules. The resulting false-positive list is locked to
  `fixtures/legit-fpr-baseline.json` in `npm test`.
- **OWNER TODO:** no numeric FPR/FN budget or recall target is documented.
  The baseline fixture gates *changes* in the false-positive set, not an
  absolute rate. `scripts/eval_pii_mask.py` (lab repo) measures PII-mask
  recall/overmasking against the real checkpoint (lab only); scam/LLM
  judgment is evaluated by the `scripts/review-eval.js --llm live`
  harness, which is also outside offline CI.

## Non-goals (documented)

From DESIGN_DECISIONS.md "Deferred"/"Rejected" and AGENTS.md:

- No runtime network lookups of phone numbers or URLs (no Scameter or other
  external registries); threat-feed refresh is manual/cron only.
- No image-based enforcement, voice, or OCR screening; optional [image
  fingerprints](IMAGE_HASHES.md) only support explicit private collection and
  local shadow metrics. Conversation-level scoring beyond the
  context-LLM window is deferred.
- No LLM-based PII redaction — the local mask head owns desensitisation.
- Never auto-block saved contacts (if the operator explicitly chooses Block
  on a self-chat review card, `lib/apply-review-choice.js` honors that
  manual block without renaming the saved contact); never auto-block from a
  score, lookalike host, or short link alone; no foreign-number hard
  archive.
- No group-chat handling (group messages are filtered out).
- No CAPTCHA solving or scraping third-party sites.
- No committing secrets or model weights (`.env`, `*.pt`, `wa-bridge.db*`).

## Where the rules live

| Doc | Role |
|---|---|
| AGENTS.md | Invariants, file map, and commands for agents |
| DESIGN_DECISIONS.md | Why the live path works this way + action matrix |
| README.md | Setup and runtime configuration |
| ARCHITECTURE.md | Components, data flow, evaluation boundaries |
| factory-policy.yaml | Factory worker caps and protected files |
