# Design decisions

This document explains **why** the live bot behaves as it does. For setup steps, see [README.md](README.md). Decision rules: [Action matrix](#action-matrix-implemented). Agent invariants: [AGENTS.md](AGENTS.md).

Live judgment (since 2026-10-16) is **mask, then OpenAI-compatible LLM**. Local jevlike serves **`POST /v1/mask`**. Legacy `/v1/score`, LightJev, and `SCORER=model_v2` are removed. There is no foreign-number hard archive.

## Why false blocks matter most

Primary users are elderly. A wrong block cuts off family and caregivers. The bot **never** auto-archives or auto-blocks saved contacts. It auto-blocks unsaved contacts **only** when the current message URL matches [`data/malicious-hosts.json`](data/malicious-hosts.json).

Lookalike hosts and short links go to AI review. They never archive or block by themselves. An email address on a listed domain is curated evidence for masked AI review; it can archive only after AI confirmation and never auto-blocks. Primary and context LLMs **archive** at most. They do not block. Phrase tropes (驗證碼, 轉數快, 封號, USDT, 順豐清關 wording) do not archive or block by themselves.

## Why mask before any external LLM

PII must not leave the machine in clear text. The jevlike **PII head** (`POST /v1/mask`) returns character spans. The bot replaces those spans with typed placeholders (`<PHONE_1>`, `<NAME_1>`, `<PII_1>` … — type classified locally from the shape of the hidden text, never its value; identical hidden values share one token within a review batch) and sends only redacted text to the chat API. Guided-mode Cantonese explanations use the same mask.

If the mask head is missing, the response is invalid, or the call fails, the bot **skips** the LLM and does not archive (fail closed). There is no regex stub on the live path.

## Why the LLM instead of jevlike score on inbound

HK and TW DMs reuse payment, OTP, courier, and impersonation patterns, but phrase rules alone false-positive on normal elderly chat. Curated URL and email-domain matches on the **current** message do not bypass AI; they bypass the per-chat cooldown, satisfy the context review's first-message strong-evidence gate, skip the user-restored deferral for unsaved contacts, and add a device-checked prompt note so the model can distinguish lures from anti-scam warnings.

All inbound DMs go through mask and an OpenAI-compatible review (`LLM_REVIEW_ENABLED` default **on**). Archive from the LLM needs `confidence >= LLM_REVIEW_MIN_CONFIDENCE` (default **0.7**). Lower or missing confidence means ignore. Errors and `unknown` mean ignore.

**`CONTEXT_LLM_ENABLED` defaults to on.** The bot sends a masked transcript of the latest inbound bodies (`CONTEXT_LLM_MESSAGES`, default 10). Set `CONTEXT_LLM_ENABLED=0` or `false` to use single-message primary LLM only. A model answer of `block` is treated as archive only.

After a successful primary or context review recommends archive, the same `chatId` skips further mask and LLM for `LLM_REVIEW_COOLDOWN_MS` (default 10 minutes). Automatic mode starts this window after the archive succeeds; guided mode starts it before the operator acts. If the sender deletes the message behind an open review card, the card is voided and can no longer protect the owner, so the window ends at once and the next message is reviewed.

The local jevlike model serves **`POST /v1/mask`** only. Legacy `/v1/score` scam scoring and `lab/score-message.js` have been removed.

## Kept

| Decision | Why |
|----------|-----|
| **Graded block** — `contact.block()` only for unsaved contacts on malicious-host match | Operator-maintained list is the only automatic block signal. Block reason becomes contact name and `blocks.jsonl` entry. |
| **Review every** non-ignored 1:1 body (mask then LLM), including saved contacts | Saved contacts are not safe. Account takeover and investment scams arrive from hijacked numbers. |
| **LID** — resolve `@lid` for logs and LLM context; never treat LID digits as a phone | LID is not a country code. Unresolved `@lid` still runs mask and LLM. |
| **Link rules + malicious-host list** | Curated URL and email-domain matches are structural evidence for masked AI review, not direct archive reasons. Other rule hits also go to masked AI review. Bare host counts. Allowlisted brands (`sf-express.com`, `whatsapp.com`, `hsbc.com`, …) and hosts like `github.io` are not lookalikes. |
| Filters: `fromMe`, groups, notification types, official WhatsApp names, `isMe` | Avoids loops on your own chats and system accounts. |
| Session in **`wa-bridge.db`** via `whatsmeow` | Chromium-free SQLite session storage in the pure-Go sidecar (`WA_BRIDGE_DB_PATH`). |
| Pure-Go `whatsmeow` Docker packaging | Chromium-free `node:26-bookworm-slim` runtime with static `wa-bridge` binary. |
| Log prefixes and archive or block reasons | Operator can see why an action ran. No live jevlike score breakdown on inbound. |
| **Fail closed** on timeout, 5xx, or invalid JSON | `unknown` alone does not archive. |

## Improved

| Decision | Why |
|----------|-----|
| **HF-encoder PII mask head** | Frozen `hfl/chinese-roberta-wwm-ext` plus `jevlike_hf_pii_mask.pt` for `POST /v1/mask` redaction before LLM review. |
| Persistent **`jevlike_serve.py`** | Avoid reloading HF weights on every DM. |
| Environment configuration | Tune review, cooldown, and transport settings via `.env` without code changes. |
| TTL cache and per-chat single-flight | Dedupes retries and overlapping handlers. |
| **Paced WhatsApp writes** | Block, rename, mute, and archive run serially with `WA_ACTION_GAP_MS` (default 3s). Failed block does not save the contact. |
| **Operator mode** — automatic or guided self-chat poll | Guided mode masks before Cantonese explanation. Explanation cannot archive or block. Link rules run before mask and LLM so structural host facts and official-domain unmasking are available to the prompt. Receipts attach name and phone locally. |
| **`stub-jevlike.js`** | `npm test` never downloads the encoder. |
| **Primary OpenAI-compatible LLM review** | See [Why the LLM instead of jevlike score on inbound](#why-the-llm-instead-of-jevlike-score-on-inbound). Curated link hits also require masked LLM confirmation. |

## Deferred

- Conversation-level scoring beyond the context LLM window.
- Image-based actions, voice, or OCR.
- Claiming jevlike probabilities are calibrated frequencies.
- Live WhatsApp or live encoder weights in CI.
- Using an LLM to redact PII (mask head handles desensitisation).

## Rejected

| Item | Why |
|------|-----|
| Scameter or any external phone or URL registry | No network lookup for numbers or URLs. |
| Hosted TypeSafe Jev / OpenJEV `POST /v1/systemone` as default | Replaced by local mask head and OpenAI-compatible LLM. |
| LightJev 0.6B / `SCORER=model_v2` | Removed. Not Pi-portable (~2.4 GB). |
| **Foreign-number hard archive** | Removed. Clean DMs from any country code are ignored unless link rules or mask and LLM apply. |
| llama-cpp / GGUF chat as primary classifier | Live path uses Chat Completions after mask; `/v1/score` has been removed. |
| Block saved contacts, block from score alone, block on lookalike or short link | Heuristic or model false positives must not lock someone out. |
| **Warning-word table**, `isWarningOnly`, and phrase-trope regexes as gates | Natural-language regexes break on adversarial/conversational phrasing; structural link rules plus mask and LLM judge intent and warnings. |
| CAPTCHA solving or scraping third-party sites | Out of scope unless explicitly requested. |
| Committing API keys or weight files | `.env` and `.pt` stay out of git. |

## Action matrix (implemented)

Live DM, after filters:

Steps 1–3 compute archive recommendations; step 4 may upgrade one to block. The operator policy in step 5 determines whether anything runs automatically.

1. Structural link check on the **current** message detects curated malicious hosts (`malicious_host`, `malicious_email_host`) and brand lookalikes (`lookalike_domain`). No link rule archives directly without AI, and there are no natural-language warning/intent regexes. Allowlisted hosts such as `sf-express.com` are not lookalikes. Curated malicious-host hits bypass per-chat LLM cooldown, satisfy the context review's first-message strong-evidence gate, skip the user-restored deferral for unsaved contacts, and attach a device-checked system prompt note (without leaking the raw hostname) so the LLM distinguishes real lures from anti-scam warnings.
2. If `CONTEXT_LLM_ENABLED` (default **on**): mask → context LLM on latest inbound bodies plus the user's own 1:1 messages (marked `user:`); on a first message from an unsaved number the archive also needs the model's `strong: true` (or a current-message curated malicious-host match) → archive `context_llm` when the model answers `archive` or `block` with confidence ≥ `LLM_REVIEW_MIN_CONFIDENCE`. When the review does not archive but answers `pitch: true` (unsolicited investment, trading or health-product pitch), an **unsaved** sender is renamed `（可疑推銷）` only when `PITCH_LABEL_ENABLED=true` (opt-in, default `false`) without archiving, blocking or muting; saved contacts keep their name. The bot records each number it names (`BOT_CONTACT_NAMES_PATH`), and only that recorded name does not make the sender a saved contact, so a later scam from it still archives; a contact the user saved under the same text keeps full saved-contact protection. An edit during rename pacing cancels the label. `no_action`, low confidence, mask failure, disabled review, or bad reply → **ignore** (fail closed). Model `block` is archive only unless step 4 applies.
3. If `CONTEXT_LLM_ENABLED` is off: mask → primary LLM (`LLM_REVIEW_*`, default on). Label `scam` with confidence at or above `LLM_REVIEW_MIN_CONFIDENCE` (default 0.7) → archive `llm_review_scam`. `should_archive` alone cannot trigger archive. `not_scam` → ignore. Mask failure, LLM off or unavailable, error, or `unknown` → **ignore**.
4. If step 2 or 3 recommends archive, the contact is unsaved, and the current message matched a **malicious-host URL** in step 1 → **block** (`封鎖·惡意域名`), mute, archive, append `blocks.jsonl`. Email-domain and non-listed LLM archives do not auto-block.
5. Before setup is answered (or when operator state is uncertain), the bot defaults to **ask-first (`guided`)** — withholding archive, block, label, and label-clear writes until the owner explicitly chooses a mode. Saved contacts always defer recommendations to the operator's self-chat card instead of auto-archiving or auto-blocking. Saved status comes from the phone-number contact, also for a `@lid` sender; a sender whose saved status cannot be read is treated the same way. Ordinary model verdicts in a user-restored chat also defer; for an unsaved sender, a current-message curated malicious-host match removes that restored-chat deferral, while guided mode still waits for operator approval. Primary and context LLMs never auto-block.

A confident context `archive` or `block` held by step 2's first-contact guard triggers a local safety warning in self-chat. It opens no poll and starts no cooldown. The separate pitch-label rule still applies when `PITCH_LABEL_ENABLED=true` (default `false`).

`OPERATOR_MODE=guided` (or the self-chat poll) computes the same suspicion and sends a local Cantonese warning followed by **唔處理**, **收埋對話（唔封鎖）**, or **封鎖同收埋對話** before any archive or block. The original DM stays in the sender's chat.

Automatic mode runs the steps and sends one receipt to your own chat when a write completes. Choosing **唔處理** does not archive or block.

The warning and automatic receipt give a safe check immediately, even if the owner never answers. The bot sends decision and recovery controls before it requests an optional reason. After local masking, the model selects a reason key, such as `family_payment`. The bot renders a complete local sentence or omits it for unrecognized, over-limit or stale answers. Free-form model text cannot supply a link, code or contact instruction. Explanation failures have no effect on the decision, cooldown or pending controls.

Before the owner answers setup, the bot defaults to ask-first (warning-only; no automatic archive, block, or label). **睇檢查狀態** reports the actual last successful masked check and any recorded replay/check gap (stalled-stream gaps currently send a one-time reconnect notice rather than persisting on the status screen) so silence is never presented as proof of safety. Local PII masking is fail-closed risk reduction rather than a zero-PII guarantee: synthetic evals with the published `jevlike-pii-mask-v5-conv-crf` Conv-MLP + BioCRF head (PR #376–#378 runtime) show a real-world Cantonese WhatsApp domain gap remains and can conservatively over-mask public venue street addresses, institution names containing surnames, and non-birth historical dates, while earlier pre-BIO head evals caught partial/unlabelled birth-year and address leaks (PR #356 adds explicit-field post-masking coverage only; unlabelled and real-world Cantonese PII recall remain unverified) and confirmed the neural head over-masks ambiguous brand names such as `我係周大福`; `jevlike-pii-mask-v4-bio` remains available as the previous fallback release; the legacy pre-BIO attention head is no longer supported. Real-phone warning noticeability (with a payment request on screen) and native Windows/macOS/Raspberry Pi startup remain unverified outside manual checks.

## Cursor Cloud environment notes

- Node 22 and Python 3.12 are on the default image. `python3-venv` is not, so a venv needs that package first. Worker dependencies live in `.venv` (gitignored). Start the worker with `.venv/bin/python jevlike_serve.py`. `npm test` uses system `python3` and does not import torch.
- The PII-mask head is not in git. `scripts/download_pii_mask_ckpt.sh` writes and hash-verifies `models/jevlike_hf_pii_mask.pt` and `models/jevlike_pii_name_guard_v122.onnx` from the pinned `jevlike-pii-mask-v12.2` release (previous fallback: `jevlike-pii-mask-v4-bio`). The public release URL can 404 on this private repo; the script falls back to `gh`. The frozen encoder `hfl/chinese-roberta-wwm-ext` caches under `~/.cache/huggingface`.
- `npm test` is the offline check (no WhatsApp, no encoder download). CI also runs `node scripts/review-eval.js --llm dry --mode all` on `fixtures/review-eval-smoke.json`. Live mask: `POST /v1/mask` with `{"messages":["..."]}`. The worker does not read `.env`.
- Do not launch `npm start` for routine verification. WhatsApp Web needs an interactive QR login and can log the session out.
