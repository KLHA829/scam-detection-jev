# scam-detection-jev

Local-first WhatsApp Web scam-filter bot with fail-closed PII redaction, structural link heuristics, and AI-confirmed operator controls.

Protects WhatsApp users—especially elderly users for whom false blocks carry extreme cost—from phishing and social-engineering scams with **fail-closed local PII masking** before text reaches an external LLM. Every 1:1 inbound message runs through the local RoBERTa PII AttentionHead (`POST /v1/mask`) before any call to an OpenAI-compatible LLM, and the pipeline **fails closed** (no LLM call, no archive, no block) if local masking fails or the checkpoint is missing. Curated URL and email-domain matches also go through mask → LLM before any action is taken. Local masking reduces exposure but is **not** a zero-PII guarantee for arbitrary real-world messages.

### Key Highlights

- **Multi-Service Local Architecture:** Chromium-free pure-Go `whatsmeow` + SQLite sidecar (`wa-bridge/`), Node.js 20+ policy/orchestration engine (`whatsapp-bot.js`), and Python 3.11+ local PII mask worker (`jevlike_serve.py`).
- **Fail-Closed Local Masking (Not Zero-PII):** Replaces detected names, phone numbers, and IDs with typed placeholders (`<PHONE_1>`, `<NAME_1>`, `<PII_1>`) locally before outbound LLM calls; mask failure, missing PII head, or missing LLM config halts the pipeline with zero automated action. Because neural masking can miss unlabelled details or over-mask ambiguous names/brands (e.g. `我係周大福`), treat masking as risk reduction rather than a zero-PII guarantee.
- **Ask-First Safe Default & Status Screen:** Before the owner answers setup, the bot stays ask-first (warning-only, no auto-archive or auto-block). Owners can tap **睇檢查狀態** (or send `狀態` / `status`) to see whether WhatsApp is connected, when a real message was last checked successfully, and whether messages may have been missed — no alert does not mean safe.
- **Graded Enforcement & Safety Guards:** Unsaved contacts auto-block **only** on a current-message `data/malicious-hosts.json` URL match after AI confirms scam. Saved contacts, unresolved `@lid` / unknown saved status, and guided-mode chats always defer to an interactive self-chat review card.
- **Low-RAM & ARM64 Optimized:** Multi-stage [`Dockerfile`](Dockerfile) caps the Node.js heap at `256 MB` (`NODE_OPTIONS=--max-old-space-size=256`), `wa-bridge` enforces a `64MiB` Go GC soft limit, and the PyTorch-free ONNX mask worker ([`Dockerfile.mask`](Dockerfile.mask) + [`requirements-onnx-runtime.txt`](requirements-onnx-runtime.txt)) runs exact-FP32 ONNX Runtime on CPU (`JEVLIKE_BACKEND=onnx`) for Raspberry Pi 4+ / ARM64. One-command deployment: [`docker-compose.yml`](docker-compose.yml).

---

## System Architecture

```mermaid
flowchart LR
    WA["WhatsApp Web"] -->|"SSE Events / Actions"| Bridge["Go Sidecar (wa-bridge)"]
    Bridge -->|"1:1 Inbound DM"| Filters["Filters & Link Heuristics"]
    Filters -->|"Curated Hosts / Lookalikes"| Mask["Local PII Masker (/v1/mask, fail-closed)"]
    Mask -->|"Mask Error / Missing Head"| FailClosed["Fail Closed (No Action)"]
    Mask -->|"Typed Placeholders (<PHONE_1>, <NAME_1>)"| LLM["OpenAI-Compatible LLM (Context Review)"]
    LLM -->|"Scam Confirmed + Unsaved + Malicious Host"| Block["Auto-Block + Mute + Receipt"]
    LLM -->|"First-contact archive held despite confident verdict"| Warn["Local safety advice in self-chat"]
    LLM -->|"Archive eligible (Unsaved, No Blocklist URL)"| Archive["Auto-Archive + Receipt"]
    LLM -->|"Saved Contact / Unknown Status / Guided Mode"| Card["Local Safety Advice + Review Poll"]
```

- **Filters & Structural Link Rules ([`lib/filters.js`](lib/filters.js), [`lib/link-rules.js`](lib/link-rules.js)):** Drops `fromMe`, groups, channels, and official WhatsApp chats. Checks current-message URLs/emails against [`data/malicious-hosts.json`](data/malicious-hosts.json) and brand lookalikes without natural-language intent regexes.
- **Local PII Masking ([`jevlike_serve.py`](jevlike_serve.py), [`lib/jevlike-client.js`](lib/jevlike-client.js)):** Runs `hfl/chinese-roberta-wwm-ext` + `models/jevlike_hf_pii_mask.pt` (`AttentionHead`) locally; only allowlisted `officialHosts` remain readable in prompts.
- **Context LLM & Decision Engine ([`lib/context-llm.js`](lib/context-llm.js), [`lib/block-policy.js`](lib/block-policy.js)):** Reviews masked recent 1:1 transcripts (`CONTEXT_LLM_ENABLED` defaults on). On user-restored chats (`USER_RESTORED_CHATS_PATH`), ordinary model verdicts defer to the review card, while for unsaved senders a current-message curated malicious-host match removes that restored-chat deferral after AI confirmation (guided mode still asks first).
- **Owner warnings** start with local Cantonese advice to pause and check through a previously saved number. The original DM stays in its chat. The bot sends the review poll or automatic receipt and any unblock poll before requesting an optional explanation. The model sees a masked transcript and selects a reason from a fixed list. Only the corresponding locally written Cantonese sentence can appear in self-chat.

<!-- TODO: Add redacted WhatsApp Review Card screenshot & live LLM latency -->

---

## 點樣搵返防騙助手？

喺 WhatsApp 打開同自己嘅對話。第一次見到問卷，撳「開選單求助（唔改設定）」。主選單會按你而家嘅設定，顯示「求助」、「睇檢查狀態」、暫停或恢復自動處理、有需要時顯示「幫人解除封鎖」，同埋「更多功能（改方式、練習、點用）」。想睇說明，撳「更多功能（改方式、練習、點用）」再撳「點用」。如果仲有舊提示卡未處理，「更多功能」會多一個「清走舊提示卡」；提示卡到咗上限時，主選單都會顯示，撳確認只會清走提示卡，唔會封鎖或者收埋任何對話。

搵唔到問卷？喺自己嘅對話直接打「選單」，再撳傳送。打「幫助」或者「help」都會有說明同選單。平時記低覆診時間、電話號碼、買餸清單，助手唔會覆你。想揀設定，撳問卷入面嘅選項。

## 喺香港懷疑受騙，點做？

喺選單撳「求助（過咗數、畀咗驗證碼或唔肯定）」。每一步都可以撳「返選單」。唔使傳個人資料、密碼、驗證碼或者相畀助手。

可以印低以下幾點，入唔到 WhatsApp 都睇到。

- **先停一停。** 唔好再過數、撳連結或者畀人驗證碼。緊急情況請打 **999**。
- **過咗數、畀咗銀行驗證碼，或者有筆錢唔係你畀嘅？** 即刻打提款卡或信用卡背面嘅電話搵銀行。冇卡就開返平時用嘅銀行程式搵客戶服務。唔好打訊息入面嘅號碼。
- **畀咗 WhatsApp 驗證碼？** 即刻打電話提親友，有人可能扮你借錢。仲用到 WhatsApp 就去「已連結裝置」，撳唔認得嗰部，再撳「登出」。喺「帳戶」開「雙重認證」。
- **入唔到 WhatsApp？** 自己開返手機嘅 WhatsApp，撳「重新登入」，再撳「繼續」。用返自己嘅電話號碼。驗證碼只喺自己部手機嘅登入畫面輸入，唔好話畀任何人知。
- **唔肯定？** 打「防騙易」**18222**，24 小時都可以查詢。懷疑受騙，保留訊息同過數紀錄，盡快去就近警署報案。

參考資料（2026 年 12 月 21 日核對） [香港警方防騙易](https://www.adcc.gov.hk/zh-hk/contact-us.html) · [金管局銀行熱線指引](https://www.hkma.gov.hk/chi/news-and-media/press-releases/2017/01/20170124-5/) · [HKMA card guidance](https://www.hkma.gov.hk/eng/smart-consumers/beware-of-fraudsters/) · [WhatsApp 帳戶復原](https://faq.whatsapp.com/1131652977717250/?locale=zh_HK) · [已連結裝置](https://faq.whatsapp.com/834124628020911/?locale=zh_HK) · [雙重認證](https://faq.whatsapp.com/1920866721452534/?locale=zh_HK)

### 第一次用，想試吓？

喺主選單撳「更多功能（改方式、練習、點用）」，再撳「防騙練習（假例子）」。有人自稱係阿女，話換咗電話，催你過數。撳一下揀你會用邊個號碼問清楚。揀完可以撳「再練一次」或者「返選單」。練習只會喺自己嘅對話出問卷，唔會聯絡其他人或者改設定。[香港警方防騙指引](https://www.police.gov.hk/offbeat120/scam/09_hk-whatsapp-scam-prevention.html)

## Optional image fingerprints / 圖片指紋（預設關閉）

Use [scam-image-hashdb](https://github.com/KLHA829/scam-image-hashdb) to
collect individual image fingerprints **locally, from an empty database**.
See the [setup, reporting and privacy guide](IMAGE_HASHES.md) before enabling.
The bot does not submit reports, send image evidence to an LLM or use image
matches to trigger an action. Signed snapshot matching is separately opt-in,
shadow only. The existing caption review and host-only auto-block policy remain unchanged.

## Evaluation, Benchmarks & CI Rigor

All core tests, static gates, and false-positive checks run **100% offline** against local mocks (no live WhatsApp session, external LLM, or encoder download required in CI).

| Dimension | Verified Metric / Gate | Scope & Source |
|---|---|---|
| **Legitimate Message FPR** | **0 / 322 (0.0%)** false blocks & **0 / 322 (0.0%)** false archives (both unsaved & saved; 644 total runs) | [`scripts/legit-fpr.js`](scripts/legit-fpr.js), [`fixtures/legit-fpr-baseline.json`](fixtures/legit-fpr-baseline.json) |
| **Offline Test Suite** | **2,108** JS tests across **91** test files (lines 95.35%, branches 89.71%, functions 95.74%) + **180** Python `unittest` cases | `npm test` / `npm run test:coverage` (CI `python-torch` job enforces 0 skipped Python tests) |
| **Static Invariant Gates** | **8 / 8** gates (9 checks) passing (policy validation, fail-closed doc/code locks, no circular JS deps, chat API chokepoint, offline egress) | [`scripts/ci-static-gates.js`](scripts/ci-static-gates.js), [`lib/agent-trust.test.js`](lib/agent-trust.test.js) |
| **Formal Invariant Proofs** | **62** Lean 4.16.0 kernel-checked theorems (zero `sorryAx`, standard axioms only: inbound policy, PII span merge, UTF-16 conversion) | [`formal/lean/verify.sh`](formal/lean/verify.sh), [`.cursor/skills/verify-formal-invariants/SKILL.md`](.cursor/skills/verify-formal-invariants/SKILL.md) |
| **Normalized Corpus** | **6,044** train / **559** dev / **30** public holdout (`uci_sms`: 5,574; `vanila434_elder_safety`: 1,059 incl. 401 Cantonese) | [`data/corpus/ingest_stats.json`](https://github.com/KLHA829/scam-detection-jev-lab/blob/main/data/corpus/ingest_stats.json) (lab repo) |
| **CI Pipeline** | Static gates, `eslint` + `ruff`, `tsc --noEmit`, HTTP & Mini-WA E2E, `go test -race` + 4-OS cross-build, Docker smoke, `npm audit` + `govulncheck` | [`.github/workflows/test.yml`](.github/workflows/test.yml) |
| **Container Memory Caps** | Node.js heap `--max-old-space-size=256`; Go `wa-bridge` `WA_BRIDGE_MEM_LIMIT=64MiB`; Python `JEVLIKE_THREADS=min(4, cpu_count)` | [`Dockerfile`](Dockerfile), [`wa-bridge/main.go`](wa-bridge/main.go), [`jevlike_serve.py`](jevlike_serve.py) |

<details>
<summary>Run local verification & offline evaluation scripts</summary>

```bash
node scripts/ci-static-gates.js   # Static invariant, chokepoint, egress & circular-dep checks
formal/lean/verify.sh             # Lean 4.16.0 machine-checked proofs & fail-closed axiom audit
npm test                          # Offline JS + Python unit/integration suite
node scripts/legit-fpr.js         # 322-message legitimate FPR benchmark
node scripts/review-eval.js --llm dry --mode all   # Dry-run mask -> LLM payload check
npm run eval:hk-scam -- --min-recall 0.9 --max-fpr 0.05  # HK scam benchmark against a live LLM
npm run lint                      # ESLint
ruff check .                      # Python Ruff lint
npm run typecheck                 # TypeScript checkJs (--noEmit)
npm run test:e2e                  # Local HTTP mock E2E
npm run test:e2e:mini-wa          # Mini-WhatsApp sandbox E2E (no QR login)
```

`(cd wa-bridge && go vet ./... && go test ./...)` verifies the Go sidecar (`go test -race ./...` on Linux/macOS). For offline interactive UI testing without QR login, run `npm run mini-wa -- --with-bot --with-stub --isolated-env` and open `http://127.0.0.1:8787`.

### Hong Kong scam evaluation benchmark

[`fixtures/hk-scam-eval.json`](fixtures/hk-scam-eval.json) is a curated, PII-free corpus of 77 Hong Kong Cantonese scam and tricky-legit cases across fake carrier/customs/HKeToll alerts, bank/payment lookalikes and short/obfuscated links, Carousell/FPS refunds, investment and fake-relative scams, fake government/police messages, adversarial prompt-injection attempts, and legitimate clinic, delivery, bank, community, bargaining, and anti-scam-warning chats.

Before prompt or model releases, configure `LLM_REVIEW_API_URL` and `LLM_REVIEW_MODEL` (plus a key if your provider needs one) and run the benchmark against the real model:

```bash
npm run eval:hk-scam -- --min-recall 0.9 --max-fpr 0.05 --out eval-report.json
```

`scripts/review-eval.js` reports **Recall**, **Precision**, **FPR**, **F1**, a per-category breakdown, and p50/p95 LLM latency. With `--llm live`, it exits non-zero when `--min-recall` or `--max-fpr` is missed; `--llm dry` and `--llm off` never enforce thresholds, so the offline CI payload check stays green. All personal identifiers, phone numbers, account numbers, and OTPs are synthetic; legitimate test cases intentionally reference real public HK official domains and public hotlines (`18222`).

</details>

---

## Quick Start & Deployment

**Prerequisites:** **Node.js 20+**, **Python 3.11+** (3.10 works; 3.11 preferred), **Go 1.26+** (for building `wa-bridge`), a WhatsApp account to link via QR, and an OpenAI-compatible API endpoint (`LLM_REVIEW_*`).

## Run the worker and the bot

Before starting the bot, set `LLM_REVIEW_API_URL` to your chosen OpenAI-compatible HTTP(S) endpoint, select `LLM_REVIEW_MODEL` and supply a key if your provider requires one. The example leaves the endpoint blank. The owner can still save a handling preference when screening is off or unavailable.

In WhatsApp self-chat, tap **睇檢查狀態** or type **狀態** or **status**. The reply shows the handling preference and the last successful check in Hong Kong time. A check counts only after an incoming message passes local masking and gets a usable verdict at the configured minimum confidence. Skipped, uncertain and failed reviews cannot establish readiness.

In WhatsApp self-chat, type **暫停** (or **pause**) or tap **暫停自動處理** in the menu to pause all automatic archives, blocks, labels, and label clears. While paused, **狀態** / **status** shows the paused state; type **恢復** (or **resume**) or tap **恢復自動處理** to resume. The paused state persists across restarts.

When masking or review fails, the bot sends one notice and reports the affected interval on the next successful check. It retries failed notices while connected. These observations stay in memory for the linked session. During quiet periods the last check can be old, and a stopped bot cannot send self-chat updates.

The bridge sends a heartbeat every 20 seconds. After three missed heartbeats with no events, the bot reconnects using its last committed cursor. When events or heartbeats return and WhatsApp is ready, the same owner gets one self-chat message with the times to check for missed messages. This reports a possible gap even if replay succeeded.

If the bridge cannot account for all messages, self-chat asks the owner to reread the affected messages. When the start time is unknown it says 「有啲訊息可能漏咗檢查。請睇返最近收到嘅訊息。」 The latest gap stays in **狀態** after new checks succeed and across restarts with the same owner and store.

The bridge holds chat events until it knows the linked account. It uses a 256-event memory buffer and a bounded SQLite journal to resume that owner's stream. A missing cursor after possible delivery, a change of store or an interrupted write can leave a gap. The bot skips actions that might already have run. Keep the cursor file with the bridge database when restarting.

<details>
<summary>Local Setup (Windows / macOS / Linux)</summary>

```bash
cp .env.example .env
# Edit .env to set the review endpoint and model before starting the bot.
python -m venv .venv
source .venv/bin/activate   # Windows: .venv\Scripts\activate
python -m pip install --upgrade pip
python -m pip install torch --index-url https://download.pytorch.org/whl/cpu
# Full export/dev path (torch + ONNX export); for runtime-only ONNX serving without torch use requirements-onnx-runtime.txt.
python -m pip install -r requirements-onnx.txt   # Linux / Windows / macOS 14+ (or requirements.txt on macOS 13)
npm install
npm run wa-bridge:build     # Build pure-Go whatsmeow sidecar (Go 1.26+)
scripts/download_pii_mask_ckpt.sh

# Terminal 1 — first start downloads the frozen HF encoder once (~400 MB)
python jevlike_serve.py

# Terminal 2 — verify PII mask head is loaded before starting the bot
curl -s localhost:8766/health
# Must include "pii_mask": true ("ok": true alone is not enough)
curl -s -X POST localhost:8766/v1/mask -H 'content-type: application/json' -d '{"messages":["我叫陳大文，電話 91234567"]}'
# Must return spans, not a 503 error
npm start
```

Scan the QR code on first run. Session keys live in `wa-bridge.db` (gitignored); keep it across restarts to avoid re-scanning or logging out. `scripts/download_pii_mask_ckpt.sh` downloads `models/jevlike_hf_pii_mask.pt` and verifies its SHA-256 (see [models/README.md](models/README.md)); alternatively export `JEVLIKE_MASK_CKPT` in the worker shell (`jevlike_serve.py` does not read `.env`). Set `JEVLIKE_DEVICE=cuda` only with a compatible NVIDIA GPU.

Requirements files: `requirements.txt` is for the PyTorch path; `requirements-onnx.txt` adds `onnxruntime`/`onnx` for first-run ONNX export/dev. Neither file installs PyTorch: install CPU PyTorch separately first from the CPU index URL (`python -m pip install torch --index-url https://download.pytorch.org/whl/cpu`). `requirements-onnx-runtime.txt` is the PyTorch-free runtime (`onnxruntime`, `tokenizers`, `numpy`) for serving pre-exported ONNX artifacts.

</details>

<details>
<summary>Docker Compose (one command: bot + PyTorch-free ONNX mask worker)</summary>

[`docker-compose.yml`](docker-compose.yml) starts both `mask-worker` ([`Dockerfile.mask`](Dockerfile.mask), `python:3.12-slim`, non-root, `requirements-onnx-runtime.txt`, **no PyTorch**) and `whatsapp-bot` ([`Dockerfile`](Dockerfile)) on a private bridge network. It shares `.env`, waits for the worker healthcheck (`ok` + `pii_mask`), restarts `unless-stopped`, caps memory (`1536m` worker, `512m` bot), and keeps persistent named volumes `bot-data:/data`, `mask-models:/models`, and `mask-cache:/cache`.

1. Configure `.env` with `LLM_REVIEW_API_URL`, `LLM_REVIEW_MODEL`, and a non-empty `JEVLIKE_API_KEY` (required because the worker binds non-loopback inside Compose).
2. One-time seed the `/models` checkpoint and pre-exported `/cache` ONNX artifacts (export on a dev host using `requirements-onnx.txt`, see [models/README.md](models/README.md)):

   ```bash
   scripts/download_pii_mask_ckpt.sh
   python scripts/export_pii_mask_onnx.py --checkpoint models/jevlike_hf_pii_mask.pt --cache-dir ./onnx-cache
   docker compose run --rm -T --no-deps --entrypoint sh mask-worker -c 'cat > /models/jevlike_hf_pii_mask.pt' < models/jevlike_hf_pii_mask.pt
   tar -C onnx-cache -cf - . | docker compose run --rm -T --no-deps --entrypoint sh mask-worker -c 'tar -C /cache -xf -'
   ```

3. Start both containers:

   ```bash
   docker compose up -d --build
   ```

   On first pairing, logs show the terminal ASCII QR plus a private (`0600`) self-contained HTML QR page at `/data/qr.html` (`WA_QR_OUT_PATH` default in Compose; removed automatically once `ready` fires). Copy it out and open it in a local browser on loopback:

   ```bash
   docker compose cp whatsapp-bot:/data/qr.html ./qr.html
   ```

   Check status with `docker compose ps` and `docker compose logs -f whatsapp-bot`. The standalone multi-stage [`Dockerfile`](Dockerfile) (`golang:1.26-bookworm` → `node:22-bookworm-slim`) still builds `wa-bridge` with `CGO_ENABLED=0` and runs `WA_TRANSPORT=whatsmeow` with **no Chromium** and a bridge/process liveness `HEALTHCHECK`.

</details>

<details>
<summary>Docker (standalone bot image, ARM64 / amd64, 256 MB Node heap cap)</summary>

The multi-stage [`Dockerfile`](Dockerfile) (`golang:1.26-bookworm` → `node:22-bookworm-slim`) compiles `wa-bridge` with `CGO_ENABLED=0` and runs `WA_TRANSPORT=whatsmeow` with **no Chromium**. Run `jevlike_serve.py` beside it and mount `/data` for persistent state:

```bash
docker build -t scam-detection-jev .
mkdir -p wa-data
docker run --rm -it \
  --env-file .env \
  -e JEVLIKE_BASE_URL=http://host.docker.internal:8766 \
  -e WA_QR_OUT_PATH=/data/qr.html \
  -v "$(pwd)/wa-data:/data" \
  scam-detection-jev
```

Ensure host permissions on `./wa-data` allow user `node` (uid `1000`) to write. First run requires terminal/logs or `/data/qr.html` to scan the QR code.

The worker accepts `Host: host.docker.internal` (with optional port) in addition to loopback hosts, so the Docker bot can reach a host-side worker out of the box. On Linux, `host.docker.internal` resolves to the host gateway only if you add `--add-host=host.docker.internal:host-gateway`; start the host worker with `JEVLIKE_HOST=0.0.0.0` and a shared `JEVLIKE_API_KEY` (required for non-loopback binds) and pass the same key to the bot with `-e JEVLIKE_API_KEY=...`.

</details>

<details>
<summary>Raspberry Pi (正體中文部署指南 / ARM64)</summary>

### Raspberry Pi (正體中文)

需要 **Node.js 20+**、**Python 3.11+**、**Go 1.26+**（`whatsmeow` sidecar 需要）、64-bit OS（Raspberry Pi OS 64-bit / `aarch64`，建議 4 GB RAM 以上，`JEVLIKE_DEVICE=cpu` 為預設）。

```bash
git clone git@github.com:KLHA829/scam-detection-jev.git && cd scam-detection-jev
cp .env.example .env
# 先喺 .env 填好 LLM_REVIEW_API_URL 同 LLM_REVIEW_MODEL，按需要設定金鑰。
python3.11 -m venv .venv && source .venv/bin/activate
python -m pip install --upgrade pip
python -m pip install torch --index-url https://download.pytorch.org/whl/cpu
python -m pip install -r requirements-onnx.txt  # 匯出/開發用；只 serve 已匯出 ONNX cache 可改用 requirements-onnx-runtime.txt（無 torch）
npm install && npm run wa-bridge:build
scripts/download_pii_mask_ckpt.sh

python jevlike_serve.py   # Terminal 1（首次啟動會下載約 400 MB 編碼器）

# Terminal 2：先確認脫敏頭已載入，再啟動 bot
curl -s localhost:8766/health
# 必須包含 "pii_mask": true；只有 "ok": true 並不足夠
curl -s -X POST localhost:8766/v1/mask -H 'content-type: application/json' -d '{"messages":["我叫陳大文，電話 91234567"]}'
npm start
```

揀好處理方式之後，喺 WhatsApp 同自己嘅對話撳「睇檢查狀態」，就會見到上次幾時成功檢查訊息。檢查中斷同恢復嗰陣，機械人會喺呢度提你。冇提醒唔代表安全。

掃 QR 後 session 存在 `wa-bridge.db`。脫敏權重見 Release [jevlike-pii-mask-v5-conv-crf](https://github.com/KLHA829/scam-detection-jev/releases/tag/jevlike-pii-mask-v5-conv-crf)（之前嘅 [jevlike-pii-mask-v4-bio](https://github.com/KLHA829/scam-detection-jev/releases/tag/jevlike-pii-mask-v4-bio) 同 `jevlike-pii-mask-hn2` fallback Releases 仍然可用）（切勿把 `.pt`、`.db` 或 encoder 推進 git）。Worker 不會讀取 `.env`，若自訂頭檔路徑須在啟動 shell 執行 `export JEVLIKE_MASK_CKPT=/path/to/jevlike_hf_pii_mask.pt`。

</details>

### Windows notes

- Under Git Bash, `scripts/download_pii_mask_ckpt.sh` uses a relative `--dir` so native `gh.exe` writes cleanly without path mangling.
- Cross-compile Linux binaries from Windows or macOS with `node scripts/build-wa-bridge.js --goos linux --goarch amd64`.

---

## Deep-Dive Documentation & Configuration

- **[PRIVACY_AND_RISK.md](PRIVACY_AND_RISK.md)** — Bilingual (Traditional Cantonese + English) household guide to masking limits, external LLM data handling, unofficial WhatsApp client / ToS risk, local PII locations, and `npm run wipe-data`.
- **[LICENSE](LICENSE)** / **[NOTICE](NOTICE)** — MIT license for original code (MPL-2.0 headers under `wa-bridge/` retained) and third-party software/data/model attribution.
- **[ARCHITECTURE.md](ARCHITECTURE.md)** — Process boundaries, data flow, protected evaluation boundaries, and CI layout.
- **[DESIGN_DECISIONS.md](DESIGN_DECISIONS.md)** — Full decision matrix, operator modes (`auto` vs `guided`), and rationale.
- **[AGENTS.md](AGENTS.md)** — Enforced product invariants, contributor workflow, and repository map.

<details>
<summary>Runtime & Environment Settings Reference (verified against <code>.env.example</code>)</summary>

The bot loads `.env`; export worker and download-helper settings in their starting shells. Defaults below reflect code defaults when unset.

| Setting | Default | Meaning |
|---|---|---|
| `JEVLIKE_BASE_URL` | `http://127.0.0.1:8766` | Bot's local worker URL. |
| `JEVLIKE_API_KEY` | Empty | Worker bearer auth; set the same key on bot and worker. Empty disables worker auth, but is rejected when `JEVLIKE_HOST` is non-loopback. |
| `JEVLIKE_TIMEOUT_MS` | `30000` | Bot's worker request timeout in ms. |
| `JEVLIKE_HOST`, `JEVLIKE_PORT` | `127.0.0.1`, `8766` | Worker bind address and port (stub also reads the port). Non-loopback binds require `JEVLIKE_API_KEY`; loopback binds accept `localhost`, `127.0.0.1`, `[::1]`, and `host.docker.internal` in the `Host` header. |
| `JEVLIKE_MAX_BODY` | `65536` | Maximum worker HTTP body bytes; larger requests return 413. |
| `JEVLIKE_MAX_CONCURRENT_REQUESTS` | `8` | Maximum concurrent worker `POST /v1/mask` requests; excess requests return 503 with `Retry-After: 2`. |
| `JEVLIKE_DEVICE` | `cpu` | Worker device. Only exactly `cuda` checks CUDA availability and falls back to CPU when unavailable; `cuda:0` and other device strings bypass that check. |
| `JEVLIKE_ENCODER`, `JEVLIKE_HF_MODEL` | Checkpoint `hf_model`, then `hfl/chinese-roberta-wwm-ext` | Encoder overrides, in that precedence order. |
| `JEVLIKE_MASK_CKPT` | `models/jevlike_hf_pii_mask.pt` | Required PII mask head; a missing or invalid checkpoint stops `jevlike_serve.py` startup before listening. |
| `JEVLIKE_BACKEND` | `auto` | Worker inference backend: exact-FP32 ONNX Runtime on CPU when available, falling back to PyTorch; accepts `auto`, `onnx`, or `torch`. |
| `JEVLIKE_THREADS` | `min(4, cpu_count)` | Worker CPU intra-op thread cap, reducing thread-pool RAM overhead. |
| `JEVLIKE_ONNX_CACHE_DIR` | `~/.cache/scam-detection-jev/onnx` | Cache directory for exported FP32 ONNX encoder and head artifacts. |
| `JEVLIKE_MASK_NORMALIZATION` | Checkpoint `normalization` | Overrides BIO text normalization (`none`, `nfkc_zw_ws`, `nfkc_zw_ws_emoji`); emoji mode also strips decorative emoji and CJK inner whitespace noise. |
| `JEVLIKE_WINDOW_FUSION` | Checkpoint `window_fusion` (or `union`) | Overrides overlapping sliding-window fusion (`union` or `center_logit` in the typed BIO decoder). |
| `JEVLIKE_CONTEXT_TOKENS` | Checkpoint `context_tokens` (or `96`) | Overrides tokenizer window size (minimum 8) for the mask worker. |
| `HEURISTIC_ENABLED` | `true` | Enables structural link rules and curated blocklist matching; matches still require mask → LLM confirmation. |
| `BLOCK_ENABLED` | `true` | Enables malicious-host auto-block of unsaved contacts, not model-based blocking. Set it to `0`, `false`, `off`, `no` or `disabled` to turn it off. The same values turn off `HEURISTIC_ENABLED`, `PITCH_LABEL_ENABLED`, `CONTEXT_LLM_ENABLED` and `LLM_REVIEW_ENABLED`. |
| `MALICIOUS_HOSTS_PATH` | `data/malicious-hosts.json` in the repo | Maintained host list override. |
| `MALICIOUS_FEED_HOSTS_PATH` | `data/threat-feed-hosts.json` in the repo | Offline threat-feed snapshot merging PhishTank, HKMA Fraudulent Bank Scams (DATA.GOV.HK), and Phishing.Database (MIT). A feed host match **never archives or blocks**; it only adds a line to the review LLM prompt as strong scam evidence. Refresh with `node scripts/update-threat-feeds.js` — manual/cron only; the bot itself never downloads. |
| `THREAT_FEED_SOURCES` | `phishtank,hkma,phishing-database` | Comma-separated sources enabled for `scripts/update-threat-feeds.js`. |
| `THREAT_FEED_MAX_HOSTS` | `5000` | Global cap on merged hosts written to `data/threat-feed-hosts.json`; sources are round-robin merged and deduped. |
| `THREAT_FEED_HOSTS_OUT` | `data/threat-feed-hosts.json` | Output path override for `scripts/update-threat-feeds.js` (also accepts a CLI path argument). |
| `PHISHTANK_CSV_URL` | PhishTank `online-valid.csv` | PhishTank feed URL override for the manual/cron refresh script. |
| `HKMA_FRAUD_SCAMS_URL`, `HKMA_FRAUD_PAGE_SIZE`, `HKMA_FRAUD_MAX_PAGES` | HKMA API URL (`?lang=en`), `100`, `50` | HKMA Fraudulent Bank Scams API endpoint, per-request `limit` (clamped to the API maximum of `100`), and pagination safety cap for the manual/cron refresh script. |
| `PHISHING_DATABASE_URL` | `https://phish.co.za/latest/phishing-domains-ACTIVE.txt` | Phishing.Database combined ACTIVE feed URL override for the manual/cron refresh script; when the filtered list exceeds the host cap, it is deterministically stride-sampled across the full A–Z list. |
| `MALICIOUS_HOSTS_ALLOW_EMPTY` | Off | Set `1` or `true` to allow a reload with `hosts:[]` to clear the in-memory list. |
| `BLOCK_LOG_PATH` | `./blocks.jsonl` | Local block history used by operator commands. |
| `BLOCK_LOG_RETENTION_DAYS` | `90` | Prune `blocks.jsonl` records older than this many days when appending/pruning; `0` keeps all. Untimestamped legacy records are kept, and the latest active block per chat is kept even when older so it remains unblockable. |
| `BOT_CONTACT_NAMES_PATH` | `./bot-contact-names.json` | Contacts whose name the bot wrote (block or `（可疑推銷）` label); only those names do not count as saved contacts. |
| `PITCH_LABEL_ENABLED` | `false` | Opt-in: set `true` to allow renaming an unsaved pitched sender to `（可疑推銷）` (and clearing that bot label later). Default `false` avoids contact-book mutations. |
| `USER_RESTORED_CHATS_PATH` | `./user-restored-chats.json` | Chats the user moved out of the archive. |
| `OPERATOR_MODE` | Unset | `auto` or `guided` pins mode; otherwise use saved choice, staying ask-first (warning-only) until setup is answered. |
| `SETUP_REMINDER_MS`, `SETUP_REMINDER_MAX` | `86400000`, `3` | While the first-run poll is unanswered, remind in self-chat at this interval, at most this many times; `0` disables. |
| `REVIEW_REMINDER_MS`, `REVIEW_REMINDER_MAX` | `86400000`, `3` | While a review card is unanswered, remind in self-chat and re-send its poll at this interval, at most this many times per card; `0` disables. |
| `REVIEW_GUIDE_MAX_CHARS` | `80` | Maximum characters in the optional explanation sentence after a guided poll or automatic receipt. Longer sentences are omitted. The initial safety advice always appears in full. |
| `OPERATOR_MODE_PATH`, `REVIEW_QUEUE_PATH` | `./operator-mode.json`, `./review-queue.json` | Saved operator mode and guided review queue. |
| `REVIEW_QUEUE_MAX_OPEN` | `200` | Maximum unresolved open review cards (positive integer). When reached, new suspicious messages still get a clear safety warning in self-chat plus a tap-only `清走舊提示卡` recovery poll, no new review card is added, and existing unresolved cards are never evicted; confirming the poll clears only old review cards and never blocks, archives, or renames any chat. |
| `CAREGIVER_ALERT_WEBHOOK_URL` | Unset | Optional HTTPS (or loopback HTTP for tests) webhook for PII-free critical operational alerts `{ event, timestamp, detail }` only: `wa_logged_out`, `wa_disconnected`, `bridge_auth_failure`, `mask_worker_down`, `llm_outage`, `state_corrupt`. Rate-limited per delivered event; failed deliveries do not consume the cooldown; never includes chat IDs, phone numbers, contact names, or message text. |
| `HEARTBEAT_PING_URL`, `HEARTBEAT_INTERVAL_MS` | Unset, `300000` | Optional dead-man's-switch URL pinged only while WhatsApp is connected and screening is healthy; interval in ms (default 5 min). |
| `CAREGIVER_ALERT_TIMEOUT_MS` | `10000` | Timeout in ms for one caregiver alert webhook or heartbeat request (positive integer). Timed-out requests are aborted and release in-flight state. |
| `WA_ACTION_GAP_MS` | `3000` | Gap between queued WhatsApp writes in ms. |
| `WA_ACTION_PACER_JITTER_MS` | `0` | Optional random extra delay (0..N ms) added to each action-pacer gap. |
| `ACTION_PACER_DAILY_MAX` | `0` | Optional daily cap on paced WhatsApp writes (`0` = unlimited); exceeding it rejects `pause()` and skips the write (fail closed). |
| `CONTEXT_TURNS` | `4` | Recent inbound messages available to archive/block receipts and guided explanations, including the current message; capped at 10. |
| `CONTEXT_LLM_ENABLED` | On | Use masked recent-message review; `0` or `false` selects single-message review. |
| `CONTEXT_LLM_MESSAGES` | `10` | Recent 1:1 message limit (inbound plus your own messages) including current message; capped at 10. |
| `RECENT_CONTEXT_PATH` | `./recent-context.json` | Persist per-chat AI review context across restarts (cleared on logout or account switch). |
| `RECENT_CONTEXT_TTL_MS` | `1209600000` (14 days) | Prune raw recent-context turns older than this many ms on load and push, removing chats whose turns all expire; `0` disables the age limit. |
| `INBOUND_MESSAGE_MAX_CHARS` | `1024` | Per-message safe budget for recent-context storage and `POST /v1/mask`. Longer inbound messages are truncated with `[TRUNCATED]`, keeping head, URL/malicious-host excerpts, and tail before masking/review. |
| `INBOUND_MAX_CONCURRENCY` | `4` | Maximum concurrent inbound message reviews; excess reviews wait for a slot while per-chat ordering stays preserved. |
| `LLM_REVIEW_ENABLED` | `true` | Enable LLM judgment; disabling it fails closed with no archive or block. |
| `LLM_REVIEW_ALL` | `false` | Legacy compatibility flag; no longer affects review enablement or trigger selection. |
| `LLM_REVIEW_API_URL`, `OPENAI_BASE_URL`, `OPENAI_API_BASE` | Empty | First nonempty URL wins, in this order. With the default `LLM_REVIEW_ENABLED=true`, startup refuses to run without a valid HTTP(S) URL; set `LLM_REVIEW_ENABLED=false` to start without one (review then fails closed). |
| `LLM_REVIEW_API_KEY`, `OPENAI_API_KEY` | Empty | First nonempty key wins; empty omits the authorization header. |
| `LLM_REVIEW_MODEL` | `gpt-4o-mini` | Chat model name. |
| `LLM_REVIEW_TIMEOUT_MS` | `8000` | Chat request timeout in ms. |
| `LLM_REVIEW_MAX_RETRIES` | `2` | Retries for transient HTTP `429`/`5xx` or network errors with exponential backoff and jitter (bounded to 5); invalid values fail startup. |
| `LLM_REVIEW_DAILY_MAX_CALLS` | `0` | Optional daily cap on outbound LLM HTTP attempts per UTC day, tracked in memory per client (`0` = unlimited); exceeding it skips the request and fails closed with `daily_budget_exceeded`. Non-negative integer only. |
| `LLM_REVIEW_MAX_TOKENS` | `400` | Maximum output tokens (`max_tokens`) sent per review request; positive integer or `0`/`off` to omit `max_tokens`; invalid values fail startup. |
| `LLM_REVIEW_MIN_CONFIDENCE` | `0.7` | Minimum confidence for primary or context review to archive; must be within `[0, 1]` or startup fails. |
| `LLM_REVIEW_COOLDOWN_MS` | `600000` | Per-chat cooldown in ms after successful automatic archive or guided archive recommendation; nonpositive disables it. |
| `LLM_REVIEW_COOLDOWN_PATH` | `./llm-review-cooldown.json` | Persist cooldown across restarts. |
| `WA_QR_OUT_PATH` | Unset | Optional path for a private (`0600`) self-contained HTML (or standalone SVG when the path ends in `.svg`) QR pairing page written on every `qr` event and deleted when `ready` fires; no external CDN links. |
| `WA_TRANSPORT` | `whatsmeow` | Transport backend: `whatsmeow` (Chromium-free `wa-bridge` Go sidecar). |
| `WA_BRIDGE_AUTO_START` | Auto (`On` if `WA_BRIDGE_URL`/`WA_BRIDGE_TOKEN` unset) | Spawn and supervise the local `wa-bridge` binary automatically. |
| `WA_BRIDGE_BIN` | `wa-bridge/wa-bridge` (`.exe` on Windows) | Path to the compiled `wa-bridge` binary for `WA_BRIDGE_AUTO_START=1`. |
| `WA_BRIDGE_URL` | `http://127.0.0.1:8767` | Loopback base URL (`127.0.0.1`, `localhost`, or `::1`) of an external `wa-bridge` process. |
| `WA_BRIDGE_TOKEN` | Empty | Required bearer token when connecting to an external `wa-bridge`; auto-generated when `WA_BRIDGE_AUTO_START=1` leaves it unset. |
| `WA_BRIDGE_DB_PATH` | `./wa-bridge.db` | SQLite database storing the `whatsmeow` session, poll options, and recent text message cache (`0600` on POSIX). |
| `WA_BRIDGE_CURSOR_PATH` | `./wa-bridge-cursor.json` | SSE cursor, pending event IDs, owner fingerprint, latest recovery notice and handled self-message IDs. Keep the adjacent `.inbound.json` file across restarts and relinks. It holds the last 40,000 completed revision keys (including verified phone/LID aliases) and separate bounded records of pending actions and review offers. Pending actions include local contact details for recovery. |
| `WA_BRIDGE_TIMEOUT_MS` | `15000` | HTTP/startup timeout in ms for `wa-bridge` calls. |
| `WA_BRIDGE_CRASH_BACKOFF_MAX_MS` | `60000` | Maximum exponential backoff in ms for an auto-started `wa-bridge` that keeps exiting; resets only after 60s of healthy connected uptime. |
| `WA_BRIDGE_SSE_IDLE_MS` | `60000` | Maximum time between bridge events or pings. Values outside 60000–2147483647 ms fall back to 60000. |
| `WA_BRIDGE_HOST`, `WA_BRIDGE_PORT`, `WA_BRIDGE_LOG_LEVEL` | `127.0.0.1`, `8767`, `WARN` | Standalone `wa-bridge` loopback bind host/port and log level (`ERROR` \| `WARN` \| `INFO` \| `DEBUG`). |
| `WA_BRIDGE_MEM_LIMIT` | `64MiB` | Soft Go GC memory limit for `wa-bridge` when `GOMEMLIMIT` is unset; `0` or `off` disables it. |
| `IMAGE_HASH_BIN` | Unset | Absolute path to the reviewed companion `hashdb-cli` executable. |
| `IMAGE_HASH_COLLECT` | Off | Only `1` permits private collection by explicitly replying to a self-chat image. |
| `IMAGE_HASH_INBOX` | Unset | Absolute path to the local private candidate directory, required for collection. |
| `IMAGE_HASH_MODE` | Off | Only `shadow` permits opt-in inbound downloads and local match metrics. |
| `IMAGE_HASH_PUBKEY` | Unset | Absolute path to the independently pinned minisign public key file. |
| `IMAGE_HASH_STORE` | Unset | Absolute path to a separately synchronized signed snapshot store. |

#### PII mask checkpoint download helper settings (`scripts/download_pii_mask_ckpt.sh`)

| Setting | Default | Meaning |
|---|---|---|
| `JEVLIKE_RELEASE_REPO` | `KLHA829/scam-detection-jev` | GitHub release repository. |
| `JEVLIKE_DOWNLOAD_URL` | `https://github.com/{repo}/releases/download/jevlike-pii-mask-v5-conv-crf/jevlike_hf_pii_mask_v5_conv_crf.pt` | Direct download URL override. |
| `JEVLIKE_MASK_CKPT` | Repo `models/jevlike_hf_pii_mask.pt` | Helper destination (relative paths resolve from repo root). |
| `JEVLIKE_CKPT_MIN_BYTES` | `2000000` | Minimum size accepted as a checkpoint. |
| `JEVLIKE_CKPT_FORCE` | `0` | Exactly `1` bypasses the existing-destination shortcut and downloads again. |
| `GH_TOKEN`, `GITHUB_TOKEN` | Unset | Optional GitHub auth; first nonempty token wins. Never commit tokens. |

</details>

---

## Disclaimer

Personal filter only. WhatsApp Web automation may violate WhatsApp terms and can log you out. Do not use it on accounts you do not own. Review `blocks.jsonl` before trusting a block label as a final name. Local masking reduces risk but is not a zero-PII guarantee, and masked transcripts are sent to your configured LLM provider. Read [PRIVACY_AND_RISK.md](PRIVACY_AND_RISK.md) before deploying, and use `npm run wipe-data -- --confirm` to remove local runtime/PII files.

### Known Limits & Unverified Areas

- **Local PII masking:** Tested on synthetic sets only — not zero-PII on real-world Hong Kong Cantonese chats. The published `jevlike-pii-mask-v5-conv-crf` checkpoint (23-class Conv-MLP + Linear-Chain BioCRF, requires PR #376–#378 runtime) reports synthetic-only evals: zero-exposure `blind_hk_v3_audit.jsonl` F1 0.9810 (full cover 164/164, hard-neg clean 29/30), `blind_hk_holdout_v2` F1 0.9862, `ood_test` F1 0.9827 (NLL 0.0366, ECE 0.0046, neg clean 193/193, cf_neg 45/45), `independent_hk_stress` F1 0.9888, grouped 5-fold CV 0.9739 ± 0.0077, and 17/322 ordinary non-name overmask on `legit-messages.json`. Known limitations: trained on synthetic HK data, so real-world Cantonese WhatsApp domain gap remains; public venue street addresses, institution names containing surnames, and non-birth historical dates can still be conservatively over-masked; ambiguous brand/person names such as `我係周大福` are over-masked as `<NAME_1>` by the neural head and cannot be separated structurally without a brand list. `jevlike-pii-mask-v4-bio` and `jevlike-pii-mask-hn2` remain available as previous fallback releases; with the earlier `jevlike-pii-mask-hn2` head (`torch==2.12.1+cpu`), `main` leaked `1949` in `"Born in 1949, please call back."` and left partial fragments on a few birth-date/address examples (see PR #356 for explicit-field post-masking coverage).
- **Status & missed messages:** Tapping **睇檢查狀態** shows the last successfully masked check and any recorded replay/check gap (stalled-stream gaps currently send a one-time reconnect notice rather than persisting on the status screen). Absence of a warning never guarantees a message is safe.
- **Real-phone behaviour:** Whether older Hong Kong Cantonese adults notice a self-chat warning in time while a payment request is on screen has **not** been tested with real people yet (see the usability protocol in PR #357).
- **Native OS startup:** Automated CI covers Linux containers and offline stubs only. Native Windows, macOS, and Raspberry Pi startup must be verified manually before handing a device to an older adult (see PR #359).

