# Design decisions

This document explains **why** the live bot behaves as it does. For setup steps, see [README.md](README.md). Agent invariants: [AGENTS.md](AGENTS.md). The exact action matrix is locked in `lib/action-matrix.test.js`.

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

After a successful primary or context review recommends archive, the same `chatId` skips further mask and LLM for `LLM_REVIEW_COOLDOWN_MS` (default 10 minutes). Automatic mode starts this window after the archive succeeds; guided mode starts it before the operator acts.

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
| Pure-Go `whatsmeow` Docker packaging | Chromium-free runtime with a static `wa-bridge` binary; low RAM for Raspberry Pi. |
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
- Image, voice, or OCR.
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

## Cloud environment notes

- `python3-venv` may be missing from the base image; install it before creating `.venv`. `npm test` uses system `python3` and does not import torch.
- The public release URL can 404 on this private repo; `scripts/download_pii_mask_ckpt.sh` then falls back to `gh`.
