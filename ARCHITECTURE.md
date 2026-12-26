# ARCHITECTURE.md — scam-detection-jev

System layout of the local WhatsApp scam-filter bot. See PRODUCT.md for user
value and FP/FN posture, DESIGN_DECISIONS.md for rationale, and AGENTS.md for
the enforced invariants.

## Processes

Three cooperating processes run on one machine. What leaves the machine:
WhatsApp Web itself (the external service `wa-bridge` connects to), the
operator-configured OpenAI-compatible LLM API, and one-time setup downloads
(the HF encoder `hfl/chinese-roberta-wwm-ext` and the PII head checkpoint).
At runtime nothing else is sent off-machine — all state and the mask worker
stay local. The only auxiliary maintenance traffic is the manual/cron
threat-feed snapshot refresh (`scripts/update-threat-feeds.js`,
`.github/workflows/update-threat-feeds.yml`), which merges PhishTank, HKMA
Fraudulent Bank Scams (DATA.GOV.HK), and Phishing.Database outside the live
message path.

1. **Bot** — `node whatsapp-bot.js` (Node.js 20+). Transport-agnostic
   orchestration; owns the inbound pipeline and all WhatsApp writes.
2. **wa-bridge** — pure-Go `whatsmeow` sidecar (`wa-bridge/`, Go 1.26+,
   `CGO_ENABLED=0`, no Chromium). Exposes a bearer-token-authenticated
   loopback HTTP/SSE API and holds the WhatsApp session, poll options, and
   recent-message cache in SQLite `wa-bridge.db` (`WA_BRIDGE_DB_PATH`,
   `0600` on POSIX). Auto-start (`WA_BRIDGE_AUTO_START=1`/`true`, even
   when a URL or token is set; or by default when neither `WA_BRIDGE_URL`
   nor `WA_BRIDGE_TOKEN` is set) spawns the sidecar on `WA_BRIDGE_URL` if
   set or an ephemeral `127.0.0.1` loopback port otherwise. External-sidecar
   mode applies when `WA_BRIDGE_AUTO_START=0`/`false`, or when
   `WA_BRIDGE_URL` or `WA_BRIDGE_TOKEN` is set without
   `WA_BRIDGE_AUTO_START=1`/`true`, defaulting to `http://127.0.0.1:8767`
   and requiring `WA_BRIDGE_TOKEN`.
3. **jevlike worker** — `python jevlike_serve.py` (Python 3.11+, PyTorch or
   ONNX Runtime CPU). Binds `JEVLIKE_HOST` and `JEVLIKE_PORT` (default
   `127.0.0.1:8766`) to serve `POST /v1/mask`, which `lib/jevlike-client.js`
   calls via `JEVLIKE_BASE_URL` (default `http://127.0.0.1:8766`). Loads the
   frozen HF encoder `hfl/chinese-roberta-wwm-ext` plus the PII mask head
   `models/jevlike_hf_pii_mask.pt` (`JEVLIKE_MASK_CKPT`) and refuses to
   start without it. It does not read `.env`.

## Inbound pipeline (data flow)

Per `lib/handle-incoming.js` and the DESIGN_DECISIONS.md action matrix:

1. `wa-bridge` emits WhatsApp events over SSE → `lib/wa-transport/` adapter →
   `whatsapp-bot.js` → `lib/handle-incoming.js`.
2. **Filters** (`lib/filters.js`): drop `fromMe`, groups, notification types,
   official WhatsApp names, `isMe`.
3. **Structural link check** on the current message only
   (`lib/link-rules.js`, `lib/malicious-hosts.js`): curated `malicious_host`
   and `malicious_email_host` matches against `data/malicious-hosts.json`,
   plus brand `lookalike_domain`. There are no natural-language
   warning/intent regexes. Allowlisted `officialHosts` stay readable in the
   prompt; curated hits attach a device-checked note without the raw
   hostname. `data/threat-feed-hosts.json` (offline merged threat-feed
   snapshot) only adds a prompt note — it never archives or blocks.
4. **Mask** — `lib/jevlike-client.js` → `POST /v1/mask`; returned spans
   become typed placeholders (`<PHONE_1>`, `<NAME_1>`, `<PII_1>` …; type
   classified from span shape, identical values share one token per batch).
   Mask failure or a missing PII head → skip the LLM, no archive or block
   (fail closed).
5. **LLM review** — `lib/context-llm.js` (default on: masked transcript of up
   to `CONTEXT_LLM_MESSAGES` recent 1:1 bodies, including the operator's own
   `user:` messages) or `lib/llm-review.js` single-message fallback when
   `CONTEXT_LLM_ENABLED=0`. The API is configured by `LLM_REVIEW_*`. Archive
   needs `confidence >= LLM_REVIEW_MIN_CONFIDENCE` (default `0.7`). Only the
   context path adds a first-message gate (`applyContextLlmDecision`): on a
   first message from an unsaved sender it also needs `strong: true` or a
   current-message malicious-host match. When this gate holds a confident
   `archive` or `block` verdict, `warnFirstContact` sends local advice to
   self-chat without opening a poll or starting a cooldown. The fallback
   schema has no `strong` field and archives on a `scam` label meeting confidence. A
   non-archive `pitch: true` only labels an unsaved sender `（可疑推銷）`
   when `PITCH_LABEL_ENABLED=true` (opt-in, default `false`; tracked in
   `BOT_CONTACT_NAMES_PATH` so bot-written labels do not count as saved
   contacts; a confident context `no_action` with `pitch: false` removes
   that bot-written label, never a user-saved name).
6. **Block policy** (`lib/block-policy.js`): an archive recommendation
   upgrades to block (`封鎖·惡意域名` + mute + `blocks.jsonl` entry via
   `BLOCK_LOG_PATH`) only for an unsaved sender with a current-message
   malicious-host URL match and AI-confirmed scam, and only once an
   operator mode is configured. While the first-run setup poll is
   unanswered (`whatsapp-bot.js` passes `holdBlock` from
   `operator.awaitingChoice()`), `lib/handle-incoming.js` downgrades a
   block to an archive recommendation (`heldBlock`) for owner review.
   Pending setup and guided mode both withhold automatic changes,
   including applying or clearing contact names. Models never auto-block.
7. **Operator policy** (`lib/operator-mode.js`, `lib/review-queue.js`,
   `lib/operator-handlers.js`, `lib/operator-commands.js`): saved contacts,
   unknown saved status (unresolved `@lid`, failed contact sync),
   user-restored chats (`USER_RESTORED_CHATS_PATH`), and guided mode all
   defer to the self-chat review card (唔處理 / 收埋對話（唔封鎖） / 封鎖同收埋對話). The
   restored-chat deferral covers ordinary verdicts only: for an unsaved
   sender, a current-message curated malicious-host match clears it after
   AI confirmation, while guided mode still asks first.
   Guided delivery sends a local Cantonese warning, then the decision poll.
   The original message stays in the sender's chat. Automatic mode sends
   a local receipt with the same safety advice and offers recovery after a block.
   Only after these sends and queue registration does `lib/review-guide.js`
   mask the inbound history for a separate model call. The handler can return
   while the call runs. The model can select one locally worded reason and
   has no action authority. A new warning, edit, session change or resolved
   poll suppresses a late explanation before the final serialized send.
   All WhatsApp writes are paced serially (`lib/wa-actions.js`,
   `lib/action-pacer.js`, `WA_ACTION_GAP_MS` default 3 s).
   A saved mode, setup polls and reminder counts belong to a single linked
   WhatsApp account. Older preferences without a verified account require
   a fresh choice. An explicit `OPERATOR_MODE` pin applies to the installation.
   Rebuild the bridge together with the adapter. Authenticated health and
   ready events supply a new `sessionId` on each connection. The bridge
   rejects writes with a missing or stale `X-WA-Session` header (HTTP 409).
   `lib/llm-review-cooldown.js` skips ordinary re-review for
   `LLM_REVIEW_COOLDOWN_MS` (default 10 min) after a deferred or successful
   archive verdict; curated malicious-host hits bypass the cooldown.

## Models and heuristics

| Component | Kind | Role |
|---|---|---|
| `hfl/chinese-roberta-wwm-ext` + `jevlike_hf_pii_mask.pt` | Local token-classification head (PyTorch / ONNX FP32) | PII span detection behind `POST /v1/mask`; no jevlike score drives live actions. |
| OpenAI-compatible chat LLM (`LLM_REVIEW_MODEL`, default `gpt-4o-mini`) | External API | Scam judgment on masked text only; recommends archive, never directly blocks. |
| `lib/link-rules.js` | Structural heuristics | Host, lookalike, and email-domain evidence for the prompt; never an action by itself. |
| `lib/url-extract.js`, `lib/lookalike.js` | Link-rule internals | URL/host/email extraction and brand-lookalike detection used by `lib/link-rules.js`. |
| `data/malicious-hosts.json` | Curated blocklist | The only automatic-block signal (exact/suffix URL match + unsaved sender + AI-confirmed scam). |
| `data/threat-feed-hosts.json` | Offline merged threat-feed snapshot (PhishTank, HKMA, Phishing.Database) | Prompt evidence note only; manual/cron refresh via `scripts/update-threat-feeds.js`. |

## Local state (all gitignored)

`wa-bridge.db` (session + message cache), `wa-bridge-cursor.json`,
`blocks.jsonl`, `bot-contact-names.json`, `user-restored-chats.json`,
`operator-mode.json`, `review-queue.json`, `llm-review-cooldown.json`,
`.env`. Relative paths resolve from the bot's working directory.

## Optional local image boundary

The [image collection and shadow paths](IMAGE_HASHES.md) are disabled separately
by default. After eligibility checks `wa-bridge` keeps a short-lived in-memory
ticket bound to the current connection, message, purpose and cached content.
The only extra SSE field is a boolean `hasImage` for shadow-eligible messages.
The authenticated loopback `POST /v1/media/hash` accepts identifiers, not media
URLs. It downloads through `whatsmeow` into a bounded memory file, verifies
file length, type and SHA-256, then pipes bytes to `hashdb-cli hash -` without
exposing the bridge environment. No new image data enters the event journal.

Only the explicit self-chat workflow writes a private candidate. Incoming
shadow evaluation runs separately after the ordinary message decision. The
CLI verifies a local signed store before exporting SIHDB001 rows to Node.
The observer cannot add prompts, change decisions, issue WhatsApp writes
or submit reports. The CLI's manual GitHub report and sync commands are
outside the running bot.

## Offline test harness

- `stub-jevlike.js` and `test/support/mask-spans-stub.js` — regex-based mask
  stub for `npm test`; never imported by live code; no encoder download.
- `lib/mini-whatsapp.js`, `lib/mini-whatsapp-ui.js`,
  `scripts/mini-whatsapp.js` — local Mini-WhatsApp UI harness for end-to-end
  drives without QR login.
- `scripts/e2e-mock-http.js`, `scripts/mini-wa-smoke.js`,
  `scripts/e2e-boot-qr.js` — HTTP-mock E2E, Mini-WA E2E, and the
  best-effort QR-emission boot smoke (never scans the QR).

## Protected evaluation boundaries

These pin product behavior; editing them changes what the product accepts or
rejects and requires owner approval (see `factory-policy.yaml`):

- `fixtures/legit-messages.json` + `fixtures/legit-fpr-baseline.json` —
  ~300-message false-positive corpus; `npm test` (`lib/legit-fpr.test.js`)
  fails when the FP set changes.
- `fixtures/review-eval-smoke.json` — mask→LLM transport smoke run in CI
  (`node scripts/review-eval.js --llm dry --mode all`).
- PII mask training, `fixtures/pii-mask-eval.json`, `scripts/eval_pii_mask.py`,
  and the train/dev/holdout corpus (`data/corpus/`) live in
  [scam-detection-jev-lab](https://github.com/KLHA829/scam-detection-jev-lab); none of it runs on the live bot.
- `lib/agent-trust.test.js`, `lib/agents-invariants.test.js`,
  `scripts/ci-static-gates.js` — lock the AGENTS.md invariants in CI.
- `data/malicious-hosts.json`, `data/threat-feed-hosts.json` — curated
  detection data; edits shift live detection behavior.

## CI boundary

`.github/workflows/test.yml` runs static-gates, `npm test` + review-eval dry
smoke, python-torch (skipped tests fail the job), verify-smoke on Ubuntu and
Windows, lint (eslint + ruff), typecheck, e2e, wa-bridge `go vet`/`go test
-race` + cross-compile, a Docker build smoke, `npm audit` + `govulncheck`,
then a `ci-gate` aggregator job. `update-threat-feeds.yml` is an auxiliary
manual/scheduled flow; `whatsmeow-boot.yml` is manual/scheduled and also runs
on PRs that touch its listed transport/boot paths (`wa-bridge/**`,
`lib/wa-transport/**`, `whatsapp-bot.js`, `lib/operator-handlers.js`,
`stub-jevlike.js`, `package*.json`, `scripts/e2e-boot-qr.js`,
`scripts/build-wa-bridge.js`, `.github/workflows/whatsmeow-boot.yml`). No CI
job ever holds an authenticated WhatsApp session: `whatsmeow-boot.yml` is a
best-effort QR-emission boot check that never scans the QR
(`continue-on-error` on PRs), and `test.yml`'s test suites run offline
against local mocks with no live WhatsApp, external LLM, or encoder weights
(workflow setup and `security` jobs still contact package/vulnerability
registries for dependency installs, `npm audit`, and `govulncheck`).
