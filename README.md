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

Local installs need Git, curl, **Node.js 20+**, **64-bit Python 3.11+** (3.11 or 3.12 recommended) and **Go 1.26+** for `wa-bridge`. The bot also needs a WhatsApp account to link via QR and an OpenAI-compatible endpoint (`LLM_REVIEW_*`).

## Run the worker and the bot

<details>
<summary>Local Setup (Windows, Apple Silicon macOS 13+, Linux)</summary>

Run these commands from the repo in Bash (Git Bash on Windows). Use `python3` to create the virtual environment if that's your Python 3 command. Keep both pip installation steps in order. They select CPU Torch 2.15.0 and Transformers 5.27.1, with Torch 2.11.0 and the Torch backend on macOS 13. Torch 2.16 rejects the published encoder's legacy weights during safe loading.

```bash
test -f .env || cp .env.example .env
python -m venv .venv
source .venv/bin/activate   # On Windows use: source .venv/Scripts/activate
python -m pip install --upgrade pip
python -m pip install --index-url https://download.pytorch.org/whl/cpu -r requirements-torch.txt
python -m pip install -r requirements-onnx.txt
python -m pip check
npm install
npm run wa-bridge:build     # Build pure-Go whatsmeow sidecar (Go 1.26+)
scripts/download_pii_mask_ckpt.sh
```

Set `LLM_REVIEW_*` in `.env`. Both processes use this file. The [download helper](models/README.md) verifies the release head's SHA-256. For a custom head, set `JEVLIKE_MASK_CKPT` in `.env`.

**Terminal 1** — Start the worker and leave it running. The first start downloads the pinned encoder (~400 MB). ONNX builds a cache on first use and rebuilds older caches that lack the pinned revision.

```bash
python jevlike_serve.py
```

**Terminal 2** — Once you see `pii mask worker listening`, run these checks from the repo.

```bash
curl -fsS http://127.0.0.1:8766/health
node -e "require('dotenv').config({quiet:true}); require('./lib/jevlike-client').createMaskClient().maskMessages(['我叫陳大文，電話 91234567']).then(r => console.log(r.messages[0].spans))"
```

When you see `"pii_mask": true` and spans for the name and phone, run `npm start` and scan the QR code. Keep `wa-bridge.db` (gitignored) across restarts. For later starts, activate the same virtual environment and repeat the two terminal steps. If the worker reports a Torch or import error, rerun the pip commands above in that environment.

</details>

<details>
<summary>Docker (ARM64 / amd64, 256 MB Node heap cap)</summary>

Build the CPU worker and the bot from the same [Dockerfile](Dockerfile). Configure `LLM_REVIEW_*` in `.env` and keep the default loopback address and port. The containers share loopback so the mask endpoint stays private.

```bash
test -f .env || cp .env.example .env
scripts/download_pii_mask_ckpt.sh
docker build --target mask-worker -t jevlike-mask .
docker build -t scam-detection-jev .
```

**Terminal 1** — Start the worker with a persistent model cache.

```bash
docker run --rm --name jevlike-mask \
  -v "$PWD/.env:/app/.env:ro" -v "$PWD/models:/app/models:ro" \
  -v jevlike-cache:/home/worker/.cache jevlike-mask
```

**Terminal 2** — Once you see `pii mask worker listening`, check for `"pii_mask": true`.

```bash
docker exec jevlike-mask python -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8766/health').read().decode())"
```

Start the bot from the same directory.

```bash
mkdir -p wa-data
docker run --rm -it --network container:jevlike-mask \
  -v "$PWD/.env:/app/.env:ro" -v "$PWD/wa-data:/data" \
  scam-detection-jev
```

The containers run as uid `1000`. Give it read access to `.env` and the head, and write access to `./wa-data`. Scan the QR code on first run. Restart both containers together after changing the worker settings.

</details>

<details>
<summary>Raspberry Pi (正體中文部署指南 / ARM64)</summary>

### Raspberry Pi (正體中文)

使用 Raspberry Pi OS 64-bit（`uname -m` 應顯示 `aarch64`，建議 4 GB RAM 以上）。先裝好 Git、curl、**Node.js 20+**、**Python 3.11+**（含 `python3-venv`）、**Go 1.26+**。請依次執行以下指令，安裝與編碼器相容的 CPU 版 Torch。

```bash
git clone https://github.com/KLHA829/scam-detection-jev.git && cd scam-detection-jev
test -f .env || cp .env.example .env
python3 -m venv .venv && source .venv/bin/activate
python -m pip install --upgrade pip
python -m pip install --index-url https://download.pytorch.org/whl/cpu -r requirements-torch.txt
python -m pip install -r requirements-onnx.txt
python -m pip check
npm install && npm run wa-bridge:build
scripts/download_pii_mask_ckpt.sh
```

**終端機 1** — 在 `.env` 填好 `LLM_REVIEW_*`，啟動後保持運行。首次下載約 400 MB 編碼器和建立 ONNX 快取需時數分鐘。

```bash
python jevlike_serve.py
```

**終端機 2** — 看到 `pii mask worker listening` 後，在專案根目錄執行以下檢查。

```bash
curl -fsS http://127.0.0.1:8766/health
node -e "require('dotenv').config({quiet:true}); require('./lib/jevlike-client').createMaskClient().maskMessages(['我叫陳大文，電話 91234567']).then(r => console.log(r.messages[0].spans))"
```

確認 `"pii_mask": true` 並看到姓名和電話兩段範圍後，執行 `npm start`。掃 QR 後請保留 `wa-bridge.db`。Worker 和 bot 都會讀取專案根目錄的 `.env`。自訂[脫敏頭](models/README.md)路徑可在檔內設定 `JEVLIKE_MASK_CKPT`，終端機已匯出的同名設定優先。日後只需先執行 `source .venv/bin/activate`，再按上面的兩個終端機步驟啟動。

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

The bot and worker read the repo's `.env`. The worker imports only its own settings. Exported variables take precedence, including blank values. Relative checkpoint and cache paths in `.env` start at the repo root. Export download-helper overrides in its shell. Defaults below apply when unset.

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
