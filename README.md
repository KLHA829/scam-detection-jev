# scam-detection-jev

Local-first WhatsApp Web scam-filter bot with fail-closed PII redaction, structural link heuristics, and AI-confirmed operator controls.

Protects WhatsApp users—especially elderly users for whom false blocks carry extreme cost—from phishing and social-engineering scams without exposing personal data to external APIs. Every 1:1 inbound message is redacted locally via a fine-tuned RoBERTa PII AttentionHead (`POST /v1/mask`) before any text reaches an OpenAI-compatible LLM, and the pipeline **fails closed** (no LLM call, no archive, no block) if local masking fails or the checkpoint is missing. Curated URL and email-domain matches also go through mask → LLM before any action is taken.

### Key Highlights

- **Multi-Service Local Architecture:** Chromium-free pure-Go `whatsmeow` + SQLite sidecar (`wa-bridge/`), Node.js 20+ policy/orchestration engine (`whatsapp-bot.js`), and Python 3.11+ local PII mask worker (`jevlike_serve.py`).
- **Fail-Closed Zero-PII Guarantee:** Replaces names, phone numbers, and IDs with typed placeholders (`<PHONE_1>`, `<NAME_1>`, `<PII_1>`) locally; mask failure, missing PII head, or missing LLM config halts the pipeline with zero automated action.
- **Graded Enforcement & Safety Guards:** Unsaved contacts auto-block **only** on a current-message `data/malicious-hosts.json` URL match after AI confirms scam. Saved contacts, unresolved `@lid` / unknown saved status, and guided-mode chats always defer to an interactive self-chat review card.
- **Low-RAM & ARM64 Optimized:** Multi-stage Docker image caps the Node.js heap at `256 MB` (`NODE_OPTIONS=--max-old-space-size=256`), `wa-bridge` enforces a `64MiB` Go GC soft limit, and the Python worker defaults to exact-FP32 ONNX Runtime on CPU (`JEVLIKE_BACKEND=auto`) for Raspberry Pi 4+ / ARM64.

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
    LLM -->|"Scam Confirmed (Unsaved, No Blocklist URL)"| Archive["Auto-Archive + Receipt"]
    LLM -->|"Saved Contact / Unknown Status / Guided Mode"| Card["Self-Chat Review Card (Poll)"]
```

- **Filters & Structural Link Rules ([`lib/filters.js`](lib/filters.js), [`lib/link-rules.js`](lib/link-rules.js)):** Drops `fromMe`, groups, channels, and official WhatsApp chats. Checks current-message URLs/emails against [`data/malicious-hosts.json`](data/malicious-hosts.json) and brand lookalikes without natural-language intent regexes.
- **Local PII Masking ([`jevlike_serve.py`](jevlike_serve.py), [`lib/jevlike-client.js`](lib/jevlike-client.js)):** Runs `hfl/chinese-roberta-wwm-ext` + `models/jevlike_hf_pii_mask.pt` (`AttentionHead`) locally; only allowlisted `officialHosts` remain readable in prompts.
- **Context LLM & Decision Engine ([`lib/context-llm.js`](lib/context-llm.js), [`lib/block-policy.js`](lib/block-policy.js)):** Reviews masked recent 1:1 transcripts (`CONTEXT_LLM_ENABLED` defaults on). On user-restored chats (`USER_RESTORED_CHATS_PATH`), ordinary model verdicts defer to the review card, while for unsaved senders a current-message curated malicious-host match removes that restored-chat deferral after AI confirmation (guided mode still asks first).

<!-- TODO: Add redacted WhatsApp Review Card screenshot & live LLM latency -->

---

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
| **Offline Test Suite** | **807** JS tests across **106** suites (806 pass, 1 platform-specific skip) + **72** Python `unittest` cases | `npm test` (CI `python-torch` job enforces 0 skipped Python tests) |
| **Static Invariant Gates** | **7 / 7** gates passing (policy validation, fail-closed doc/code locks, no circular JS deps) | [`scripts/ci-static-gates.js`](scripts/ci-static-gates.js), [`lib/agent-trust.test.js`](lib/agent-trust.test.js) |
| **Normalized Corpus** | **6,044** train / **559** dev / **30** public holdout (`uci_sms`: 5,574; `vanila434_elder_safety`: 1,059 incl. 401 Cantonese) | [`data/corpus/ingest_stats.json`](https://github.com/KLHA829/scam-detection-jev-lab/blob/main/data/corpus/ingest_stats.json) (lab repo) |
| **CI Pipeline** | Static gates, `eslint` + `ruff`, `tsc --noEmit`, HTTP & Mini-WA E2E, `go test -race` + 4-OS cross-build, Docker smoke, `npm audit` + `govulncheck` | [`.github/workflows/test.yml`](.github/workflows/test.yml) |
| **Container Memory Caps** | Node.js heap `--max-old-space-size=256`; Go `wa-bridge` `WA_BRIDGE_MEM_LIMIT=64MiB`; Python `JEVLIKE_THREADS=min(4, cpu_count)` | [`Dockerfile`](Dockerfile), [`wa-bridge/main.go`](wa-bridge/main.go), [`jevlike_serve.py`](jevlike_serve.py) |

<details>
<summary>Run local verification & offline evaluation scripts</summary>

```bash
node scripts/ci-static-gates.js   # Static invariant & circular-dep checks
npm test                          # Offline JS + Python unit/integration suite
node scripts/legit-fpr.js         # 322-message legitimate FPR benchmark
node scripts/review-eval.js --llm dry --mode all   # Dry-run mask -> LLM payload check
npm run lint                      # ESLint
ruff check .                      # Python Ruff lint
npm run typecheck                 # TypeScript checkJs (--noEmit)
npm run test:e2e                  # Local HTTP mock E2E
npm run test:e2e:mini-wa          # Mini-WhatsApp sandbox E2E (no QR login)
```

`(cd wa-bridge && go vet ./... && go test ./...)` verifies the Go sidecar (`go test -race ./...` on Linux/macOS). For offline interactive UI testing without QR login, run `npm run mini-wa -- --with-bot --with-stub --isolated-env` and open `http://127.0.0.1:8787`.

</details>

---

## Quick Start & Deployment

**Prerequisites:** **Node.js 20+**, **Python 3.11+** (3.10 works; 3.11 preferred), **Go 1.26+** (for building `wa-bridge`), a WhatsApp account to link via QR, and an OpenAI-compatible API endpoint (`LLM_REVIEW_*`).

## Run the worker and the bot

<details>
<summary>Local Setup (Windows / macOS / Linux)</summary>

```bash
cp .env.example .env
python -m venv .venv
source .venv/bin/activate   # Windows: .venv\Scripts\activate
python -m pip install --upgrade pip
python -m pip install torch --index-url https://download.pytorch.org/whl/cpu
python -m pip install -r requirements-onnx.txt   # Raspberry Pi / Linux / Windows / macOS 14+ (or requirements.txt on macOS 13)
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

</details>

### Optional offline Cantonese TTS worker

The worker generates mono WAV audio on CPU with [JyutVoice ONNX](https://huggingface.co/hon9kon9ize/JyutVoice). It is **off by default**. The self-trained acoustic weights are [research-only](https://huggingface.co/hon9kon9ize/JyutVoice/blob/ac21b3874bd8abac0986080c71ffdb8adbfc56ae/LICENSE); **commercial and other non-research use require prior written permission** from the author. The upstream runtime and CosyVoice2 components use Apache 2.0; the bundled `yue-high-1` reference clip is from Mozilla Common Voice Cantonese (CC0).

When opted in, the bot can send a separate self-chat voice note for the guided card's generated `AI 點睇` explanation only, after the text and poll. The guide must pass a second local privacy check; unsafe or unavailable audio is skipped without changing the written review. It does not read the forwarded message, poll choices or automatic receipts.

In a dedicated Python 3.11 virtual environment, download the pinned runtime and about 430 MiB of ONNX weights once, then install the runtime dependencies. Neither CI nor worker startup downloads a model.

```bash
python -m pip install huggingface_hub
OPERATOR_TTS_PYTHON=python bash scripts/download_canto_tts_model.sh
python -m pip install torch==2.6.0 torchaudio==2.6.0 --index-url https://download.pytorch.org/whl/cpu
python -m pip install -r models/jyutvoice/runtime/api/requirements.txt
python -m pip install https://github.com/indiejoseph/WeTextProcessing/archive/ae36e7c2781ff79373610d0158f195e25690c4b0.zip
python -m nltk.downloader cmudict averaged_perceptron_tagger averaged_perceptron_tagger_eng
OPERATOR_TTS_ENABLED=1 python canto_tts_serve.py
# In another terminal:
curl http://127.0.0.1:8768/health
curl --fail http://127.0.0.1:8768/v1/synthesize \
  -H 'Content-Type: application/json' -d '{"text":"請用 18222 核實。"}' -o sample.wav
```

Set `OPERATOR_TTS_ENABLED=1` in the bot environment as well (or in its `.env`) to send guided voice notes. The worker and bot must use the same `OPERATOR_TTS_PORT`.

Export these settings in the worker shell; the worker does not read `.env`. The JS factory `createCantoTtsClient(env)` returns `null` when disabled, otherwise a `synthesize(text)` client returning a WAV `Buffer`. The service accepts only local HTTP requests and has no cloud fallback. It reads ASCII and full-width digits individually, rejects oversized text and serves one synthesis at a time (HTTP 503 when busy). Don't expose the port via a proxy. See [`.env.example`](.env.example) for the port, model directory, CPU threads, request and generation limits, and timeout settings. Use a gitignored model directory or keep weights outside the checkout.

The worker is tested on x86-64 Linux. The bundled PyDIPS Cantonese segmenter has native binaries for x86-64 Linux and arm64 macOS (macOS is not verified here). It does not ship binaries for ARM Linux, including Raspberry Pi, or for Windows. The worker checks Cantonese text preparation before opening its health endpoint and exits if it cannot load the segmenter.

| Setting | Default | Purpose |
| --- | --- | --- |
| `OPERATOR_TTS_ENABLED` | `0` | Set to `1` to opt in to both the worker and the client. |
| `OPERATOR_TTS_PORT` | `8768` | Loopback port for both the worker and the client; separate from the standalone WhatsApp bridge on 8767. |
| `OPERATOR_TTS_MODEL_DIR` | `models/jyutvoice` | Local runtime and model directory (relative to the repository root or absolute). |
| `OPERATOR_TTS_THREADS` | `4` | ONNX CPU thread count. |
| `OPERATOR_TTS_MAX_CHARS` | `160` | Maximum Unicode code points before number expansion. |
| `OPERATOR_TTS_MAX_BODY_BYTES` | `4096` | Maximum HTTP JSON body size. |
| `OPERATOR_TTS_MAX_FRAMES` | `1500` | 20 ms acoustic frames (30 seconds); at or above the limit returns HTTP 422 before decoding instead of partial audio. |
| `OPERATOR_TTS_READ_TIMEOUT_SECONDS` | `5` | Worker socket timeout. |
| `OPERATOR_TTS_TIMEOUT_MS` | `60000` | JS synthesis timeout and overall guided voice-note budget in milliseconds. |
| `OPERATOR_TTS_PYTHON` | `python3` | Python executable for the one-time download. |

The WhatsApp transport exposes `sendVoiceNote(chatId, wav)` as a separate primitive. The bridge accepts raw `audio/wav` on authenticated loopback `POST /v1/send/voice-note?chatId=…` and verifies the destination against the paired account before encoding or uploading. It accepts at most 6 MiB and 30 seconds of audio, converts to mono Ogg/Opus using FFmpeg with libopus, and sends an actual WhatsApp voice note. Install FFmpeg in the bridge environment to use this method; it is not required for other bridge operations. No operator text is read or sent automatically by this transport.

<details>
<summary>Docker (ARM64 / amd64, 256 MB Node heap cap)</summary>

The multi-stage [`Dockerfile`](Dockerfile) (`golang:1.27-bookworm` → `node:26-bookworm-slim`) compiles `wa-bridge` with `CGO_ENABLED=0` and runs `WA_TRANSPORT=whatsmeow` with **no Chromium**. Run `jevlike_serve.py` beside it and mount `/data` for persistent state:

```bash
docker build -t scam-detection-jev .
mkdir -p wa-data
docker run --rm -it \
  -e JEVLIKE_BASE_URL=http://host.docker.internal:8766 \
  -v "$(pwd)/wa-data:/data" \
  scam-detection-jev
```

Ensure host permissions on `./wa-data` allow user `node` (uid `1000`) to write. First run requires terminal/logs to scan the QR code.

</details>

<details>
<summary>Raspberry Pi (正體中文部署指南 / ARM64)</summary>

### Raspberry Pi (正體中文)

需要 **Node.js 20+**、**Python 3.11+**、**Go 1.26+**（`whatsmeow` sidecar 需要）、64-bit OS（Raspberry Pi OS 64-bit / `aarch64`，建議 4 GB RAM 以上，`JEVLIKE_DEVICE=cpu` 為預設）。

```bash
git clone git@github.com:KLHA829/scam-detection-jev.git && cd scam-detection-jev
cp .env.example .env
python3.11 -m venv .venv && source .venv/bin/activate
python -m pip install --upgrade pip
python -m pip install torch --index-url https://download.pytorch.org/whl/cpu
python -m pip install -r requirements-onnx.txt
npm install && npm run wa-bridge:build
scripts/download_pii_mask_ckpt.sh

python jevlike_serve.py   # Terminal 1（首次啟動會下載約 400 MB 編碼器）

# Terminal 2：先確認脫敏頭已載入，再啟動 bot
curl -s localhost:8766/health
# 必須包含 "pii_mask": true；只有 "ok": true 並不足夠
curl -s -X POST localhost:8766/v1/mask -H 'content-type: application/json' -d '{"messages":["我叫陳大文，電話 91234567"]}'
npm start
```

掃 QR 後 session 存在 `wa-bridge.db`。脫敏權重見 Release [jevlike-pii-mask-hn2](https://github.com/KLHA829/scam-detection-jev/releases/tag/jevlike-pii-mask-hn2)（切勿把 `.pt`、`.db` 或 encoder 推進 git）。Worker 不會讀取 `.env`，若自訂頭檔路徑須在啟動 shell 執行 `export JEVLIKE_MASK_CKPT=/path/to/jevlike_hf_pii_mask.pt`。

</details>

### Windows notes

- Under Git Bash, `scripts/download_pii_mask_ckpt.sh` uses a relative `--dir` so native `gh.exe` writes cleanly without path mangling.
- Cross-compile Linux binaries from Windows or macOS with `node scripts/build-wa-bridge.js --goos linux --goarch amd64`.

---

## Deep-Dive Documentation & Configuration

- **[ARCHITECTURE.md](ARCHITECTURE.md)** — Process boundaries, data flow, protected evaluation boundaries, and CI layout.
- **[DESIGN_DECISIONS.md](DESIGN_DECISIONS.md)** — Full decision matrix, operator modes (`auto` vs `guided`), and rationale.
- **[AGENTS.md](AGENTS.md)** — Enforced product invariants, contributor workflow, and repository map.

<details>
<summary>Runtime & Environment Settings Reference (verified against <code>.env.example</code>)</summary>

The bot loads `.env`; export worker and download-helper settings in their starting shells. Defaults below reflect code defaults when unset.

| Setting | Default | Meaning |
|---|---|---|
| `JEVLIKE_BASE_URL` | `http://127.0.0.1:8766` | Bot's local worker URL. |
| `JEVLIKE_API_KEY` | Empty | Worker bearer auth; set the same key on bot and worker. Empty disables worker auth. |
| `JEVLIKE_TIMEOUT_MS` | `30000` | Bot's worker request timeout in ms. |
| `JEVLIKE_HOST`, `JEVLIKE_PORT` | `127.0.0.1`, `8766` | Worker bind address and port (stub also reads the port). Avoid an open bind without auth. |
| `JEVLIKE_MAX_BODY` | `65536` | Maximum worker HTTP body bytes; larger requests return 413. |
| `JEVLIKE_DEVICE` | `cpu` | Worker device. Only exactly `cuda` checks CUDA availability and falls back to CPU when unavailable; `cuda:0` and other device strings bypass that check. |
| `JEVLIKE_ENCODER`, `JEVLIKE_HF_MODEL` | Checkpoint `hf_model`, then `hfl/chinese-roberta-wwm-ext` | Encoder overrides, in that precedence order. |
| `JEVLIKE_MASK_CKPT` | `models/jevlike_hf_pii_mask.pt` | Required PII mask head; a missing or invalid checkpoint stops `jevlike_serve.py` startup before listening. |
| `JEVLIKE_BACKEND` | `auto` | Worker inference backend: exact-FP32 ONNX Runtime on CPU when available, falling back to PyTorch; accepts `auto`, `onnx`, or `torch`. |
| `JEVLIKE_THREADS` | `min(4, cpu_count)` | Worker CPU intra-op thread cap, reducing thread-pool RAM overhead. |
| `JEVLIKE_ONNX_CACHE_DIR` | `~/.cache/scam-detection-jev/onnx` | Cache directory for exported FP32 ONNX encoder and head artifacts. |
| `HEURISTIC_ENABLED` | `true` | Enables structural link rules and curated blocklist matching; matches still require mask → LLM confirmation. |
| `BLOCK_ENABLED` | `true` | Enables malicious-host auto-block of unsaved contacts, not model-based blocking. |
| `MALICIOUS_HOSTS_PATH` | `data/malicious-hosts.json` in the repo | Maintained host list override. |
| `MALICIOUS_FEED_HOSTS_PATH` | `data/threat-feed-hosts.json` in the repo | Offline PhishTank verified-online snapshot. A feed host match **never archives or blocks**; it only adds a line to the review LLM prompt as strong scam evidence. Refresh with `node scripts/update-threat-feeds.js` — manual/cron only; the bot itself never downloads. |
| `MALICIOUS_HOSTS_ALLOW_EMPTY` | Off | Set `1` or `true` to allow a reload with `hosts:[]` to clear the in-memory list. |
| `BLOCK_LOG_PATH` | `./blocks.jsonl` | Local block history used by operator commands. |
| `BOT_CONTACT_NAMES_PATH` | `./bot-contact-names.json` | Contacts whose name the bot wrote (block or `（可疑推銷）` label); only those names do not count as saved contacts. |
| `USER_RESTORED_CHATS_PATH` | `./user-restored-chats.json` | Chats the user moved out of the archive. |
| `OPERATOR_MODE` | Unset | `auto` or `guided` pins mode; otherwise use saved choice or ask on first run. |
| `SETUP_REMINDER_MS`, `SETUP_REMINDER_MAX` | `86400000`, `3` | While the first-run poll is unanswered, remind in self-chat at this interval, at most this many times; `0` disables. |
| `REVIEW_REMINDER_MS`, `REVIEW_REMINDER_MAX` | `86400000`, `3` | While a review card is unanswered, remind in self-chat and re-send its poll at this interval, at most this many times per card; `0` disables. |
| `REVIEW_GUIDE_MAX_CHARS` | `80` | Maximum visible characters for the guided review card's AI explanation. The card shows at most two sentences. |
| `OPERATOR_MODE_PATH`, `REVIEW_QUEUE_PATH` | `./operator-mode.json`, `./review-queue.json` | Saved operator mode and guided review queue. |
| `WA_ACTION_GAP_MS` | `3000` | Gap between queued WhatsApp writes in ms. |
| `CONTEXT_TURNS` | `4` | Recent inbound messages available to archive/block receipts and guided explanations, including the current message; capped at 10. |
| `CONTEXT_LLM_ENABLED` | On | Use masked recent-message review; `0` or `false` selects single-message review. |
| `CONTEXT_LLM_MESSAGES` | `10` | Recent 1:1 message limit (inbound plus your own messages) including current message; capped at 10. |
| `RECENT_CONTEXT_PATH` | `./recent-context.json` | Persist per-chat AI review context across restarts (cleared on logout or account switch). |
| `LLM_REVIEW_ENABLED` | `true` | Enable LLM judgment; disabling it fails closed with no archive or block. |
| `LLM_REVIEW_ALL` | `false` | Legacy compatibility flag; no longer affects review enablement or trigger selection. |
| `LLM_REVIEW_API_URL`, `OPENAI_BASE_URL`, `OPENAI_API_BASE` | Empty | First nonempty URL wins, in this order. Without a URL, review fails closed. |
| `LLM_REVIEW_API_KEY`, `OPENAI_API_KEY` | Empty | First nonempty key wins; empty omits the authorization header. |
| `LLM_REVIEW_MODEL` | `gpt-4o-mini` | Chat model name. |
| `LLM_REVIEW_TIMEOUT_MS` | `8000` | Chat request timeout in ms. |
| `LLM_REVIEW_MIN_CONFIDENCE` | `0.7` | Minimum confidence for primary or context review to archive. |
| `LLM_REVIEW_COOLDOWN_MS` | `600000` | Per-chat cooldown in ms after successful automatic archive or guided archive recommendation; nonpositive disables it. |
| `LLM_REVIEW_COOLDOWN_PATH` | `./llm-review-cooldown.json` | Persist cooldown across restarts. |
| `WA_TRANSPORT` | `whatsmeow` | Transport backend: `whatsmeow` (Chromium-free `wa-bridge` Go sidecar). |
| `WA_BRIDGE_AUTO_START` | Auto (`On` if `WA_BRIDGE_URL`/`WA_BRIDGE_TOKEN` unset) | Spawn and supervise the local `wa-bridge` binary automatically. |
| `WA_BRIDGE_BIN` | `wa-bridge/wa-bridge` (`.exe` on Windows) | Path to the compiled `wa-bridge` binary for `WA_BRIDGE_AUTO_START=1`. |
| `WA_BRIDGE_FFMPEG_BIN` | `ffmpeg` on PATH | Optional FFmpeg executable with libopus for self-chat voice notes; set in the bridge process environment. |
| `WA_BRIDGE_URL` | `http://127.0.0.1:8767` | Loopback base URL (`127.0.0.1`, `localhost`, or `::1`) of an external `wa-bridge` process. |
| `WA_BRIDGE_TOKEN` | Empty | Required bearer token when connecting to an external `wa-bridge`; auto-generated when `WA_BRIDGE_AUTO_START=1` leaves it unset. |
| `WA_BRIDGE_DB_PATH` | `./wa-bridge.db` | SQLite database storing the `whatsmeow` session, poll options, and recent text message cache (`0600` on POSIX). |
| `WA_BRIDGE_CURSOR_PATH` | `./wa-bridge-cursor.json` | Persisted SSE replay cursor and handled self-message IDs for the `whatsmeow` adapter. |
| `WA_BRIDGE_TIMEOUT_MS` | `15000` | HTTP/startup timeout in ms for `wa-bridge` calls. |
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
| `JEVLIKE_DOWNLOAD_URL` | `https://github.com/{repo}/releases/download/jevlike-pii-mask-hn2/jevlike_hf_pii_mask_hn2.pt` | Direct download URL override. |
| `JEVLIKE_MASK_CKPT` | Repo `models/jevlike_hf_pii_mask.pt` | Helper destination (relative paths resolve from repo root). |
| `JEVLIKE_CKPT_MIN_BYTES` | `1000000` | Minimum size accepted as a checkpoint. |
| `JEVLIKE_CKPT_FORCE` | `0` | Exactly `1` bypasses the existing-destination shortcut and downloads again. |
| `GH_TOKEN`, `GITHUB_TOKEN` | Unset | Optional GitHub auth; first nonempty token wins. Never commit tokens. |

</details>

---

## Disclaimer

Personal filter only. WhatsApp Web automation may violate WhatsApp terms and can log you out. Do not use it on accounts you do not own. Review `blocks.jsonl` before trusting a block label as a final name.
