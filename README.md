# scam-detection-jev

Local-first WhatsApp Web scam-filter bot with fail-closed PII redaction, structural link heuristics, and AI-confirmed operator controls.

Protects WhatsApp users—especially elderly users for whom false blocks carry extreme cost—from phishing and social-engineering scams without exposing personal data to external APIs. Every 1:1 inbound message is redacted locally via a fine-tuned RoBERTa PII AttentionHead (`POST /v1/mask`) before any text reaches an OpenAI-compatible LLM, and the pipeline **fails closed** (no LLM call, no archive, no block) if local masking fails or the checkpoint is missing.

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

<!-- TODO: Add redacted WhatsApp Review Card screenshot & live LLM latency -->

---

## Verification

Everything in CI runs offline against local mocks: no WhatsApp session, external LLM or encoder download. `npm run check` is the local gate; `npm run mini-wa -- --with-bot --with-stub --isolated-env` opens an offline Mini-WhatsApp UI at `http://127.0.0.1:8787`.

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

- **[ARCHITECTURE.md](ARCHITECTURE.md)** — what leaves the machine.
- **[DESIGN_DECISIONS.md](DESIGN_DECISIONS.md)** — why the live path works this way, and what was rejected.
- **[AGENTS.md](AGENTS.md)** — invariants and contributor workflow.
- **[.env.example](.env.example)** — every runtime setting with its default. The bot loads `.env`; export worker and download-helper settings in their own shells.

---

## Disclaimer

Personal filter only. WhatsApp Web automation may violate WhatsApp terms and can log you out. Do not use it on accounts you do not own. Review `blocks.jsonl` before trusting a block label as a final name.
