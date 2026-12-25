# Operations Runbook / 長期運行手冊

Production operations for running `scam-detection-jev` 24/7 on a home Raspberry Pi
or Linux mini-PC for an elderly parent's WhatsApp account.

**Safety reminders / 安全提醒**

- **Saved contacts and unknown saved status are never auto-archived, auto-blocked, or auto-labeled.**
  Suspicious results go to the owner's self-chat review card.
- **The local PII mask worker is required before every outbound LLM call (fail closed).**
  If it is down or unhealthy, the bot sends no raw text to the LLM and takes no automatic action.
- **No alert does not mean safe / 冇提醒唔代表安全.** Always tell the owner to verify
  money requests by calling the previously saved number.
- Read [`../PRIVACY_AND_RISK.md`](../PRIVACY_AND_RISK.md) and
  [`../REAL_PHONE_USABILITY_PROTOCOL.md`](../REAL_PHONE_USABILITY_PROTOCOL.md) before
  handing the device to an older adult. `whatsmeow` is an unofficial WhatsApp Web client
  and carries real session/logout/account-restriction risk.
- Never paste chat contents, state files, QR pages, or `.env` secrets into tickets,
  screenshots, or public issue trackers.

> 廣東話：呢份手冊係畀幫長者安裝同維護嘅家人/照顧者睇。機械人停咗、冇提醒，都
> 唔代表安全。收到轉錢要求，一定先打返舊有電話號碼核實；緊急情況打 999，
> 懷疑受騙打「防騙易」18222。

---

## 1. Raspberry Pi / Linux `systemd` installation

The templates in [`deploy/systemd/`](../deploy/systemd/) assume this layout:

| Path | Purpose |
|---|---|
| `/opt/scam-detection-jev` | Git checkout, `node_modules/`, `.venv/`, `wa-bridge/wa-bridge`, `models/jevlike_hf_pii_mask.pt` |
| `/etc/scam-detection-jev/mask.env` | Mask-worker-only env file (`root:root`, `chmod 600`) |
| `/etc/scam-detection-jev/bot.env` | Bot-only env file with LLM/API/caregiver secrets (`root:root`, `chmod 600`) |
| `/var/lib/scam-detection-jev` | All persistent bot state (`scambot:scambot`, `chmod 700`) |
| `/var/lib/scam-detection-jev/mask-cache` | Pre-exported FP32 ONNX encoder/head cache (`scambot:scambot`) |
| `/etc/systemd/system/jevlike-mask.service` | Mask worker unit |
| `/etc/systemd/system/scam-detection-jev.service` | Bot unit (auto-starts the `wa-bridge` child) |

### Prerequisites

- **Node.js 20+**, **Python 3.11+** (3.10 also works), **Go 1.26+** (to build
  `wa-bridge`), 64-bit Raspberry Pi OS / Linux (`aarch64` or `amd64`). A 4 GB+
  Raspberry Pi 4 or newer is recommended. `JEVLIKE_DEVICE=cpu` is the default.
- System packages used by the examples below: `git`, `python3`, `python3-venv`,
  `python3-pip`, `sqlite3`, `curl`, `tar`, `rsync`.
- Do not run `npm start` for routine verification on a live account; WhatsApp Web
  needs interactive QR login and automation can log the session out. Keep
  `wa-bridge.db`.

### 1.1 Create the service user and directories

```bash
sudo apt-get update
sudo apt-get install -y git python3 python3-venv python3-pip sqlite3 curl tar rsync

sudo useradd --system --home-dir /var/lib/scam-detection-jev --no-create-home \
  --shell /usr/sbin/nologin scambot || id scambot

sudo install -d -m 700 -o scambot -g scambot \
  /var/lib/scam-detection-jev \
  /var/lib/scam-detection-jev/mask-cache

sudo install -d -m 755 -o root -g root /opt/scam-detection-jev
sudo install -d -m 700 -o root -g root \
  /etc/scam-detection-jev \
  /var/backups/scam-detection-jev
```

Place the checkout in `/opt/scam-detection-jev` (for example
`sudo git clone https://github.com/KLHA829/scam-detection-jev.git /opt/scam-detection-jev`,
or copy your reviewed checkout there). The checkout should remain read-only to
`scambot`; only the state directory and mask cache are writable by the service.

> 廣東話：`scambot` 係冇登入權限嘅專用系統用戶。原始碼、密鑰檔同狀態資料夾
> 分開權限，機械人唔會用 root 行。

### 1.2 Build `wa-bridge`, install JS deps, and prepare Python

```bash
cd /opt/scam-detection-jev

# Runtime Node dependencies and the pure-Go wa-bridge sidecar.
sudo npm ci --omit=dev
sudo npm run wa-bridge:build
# Output: /opt/scam-detection-jev/wa-bridge/wa-bridge

# Python virtualenv. Use python3.11 if that is how Python 3.11 is installed.
sudo python3 -m venv .venv
sudo .venv/bin/python -m pip install --upgrade pip
# PyTorch-free runtime; install requirements-onnx.txt + CPU PyTorch only on the
# machine that does the one-time ONNX export (Section 1.4).
sudo .venv/bin/python -m pip install -r requirements-onnx-runtime.txt

# Download and SHA-256 verify models/jevlike_hf_pii_mask.pt.
sudo scripts/download_pii_mask_ckpt.sh
```

Keep `/opt/scam-detection-jev` root-owned; the service user only reads/executes it.
Do not commit `.pt`, `.db`, `.env`, or encoder weights to git.

### 1.3 Environment files and secret isolation

The mask worker reads **only** `/etc/scam-detection-jev/mask.env`. The bot reads
**only** `/etc/scam-detection-jev/bot.env`. Both files should be `root:root`,
`chmod 600`; systemd reads `EnvironmentFile=` as root before dropping privileges.

Create `mask.env`:

```ini
# /etc/scam-detection-jev/mask.env  (root:root, chmod 600)
# NON-SECRET mask-worker settings only.
# NEVER put LLM_REVIEW_API_KEY, OPENAI_API_KEY, WA_BRIDGE_TOKEN,
# CAREGIVER_ALERT_WEBHOOK_URL, or HEARTBEAT_PING_URL here.
JEVLIKE_HOST=127.0.0.1
JEVLIKE_PORT=8765
JEVLIKE_DEVICE=cpu
JEVLIKE_BACKEND=onnx
JEVLIKE_MASK_CKPT=/opt/scam-detection-jev/models/jevlike_hf_pii_mask.pt
JEVLIKE_ONNX_CACHE_DIR=/var/lib/scam-detection-jev/mask-cache
# Optional tuning (defaults shown):
# JEVLIKE_THREADS=0
# JEVLIKE_MAX_BODY=65536
# JEVLIKE_MAX_CONCURRENT_REQUESTS=8
# Optional loopback bearer auth (not required on 127.0.0.1; if set, use the
# same value in bot.env as JEVLIKE_API_KEY):
# JEVLIKE_API_KEY=
```

The service uses `JEVLIKE_PORT=8765` and `JEVLIKE_HOST=127.0.0.1`; the bot unit
defaults `JEVLIKE_BASE_URL=http://127.0.0.1:8765` to match. The worker selects
ONNX with **`JEVLIKE_BACKEND=onnx`**; `jevlike_serve.py` does not read a
`JEVLIKE_RUNTIME` variable.

Create `bot.env`:

```ini
# /etc/scam-detection-jev/bot.env  (root:root, chmod 600)
# Bot-only settings. Never copy this file to mask.env.
LLM_REVIEW_API_URL=https://your-provider.example/v1
LLM_REVIEW_MODEL=gpt-4o-mini
LLM_REVIEW_API_KEY=REPLACE_ME
# Optional provider fallbacks: OPENAI_BASE_URL, OPENAI_API_BASE, OPENAI_API_KEY
JEVLIKE_BASE_URL=http://127.0.0.1:8765
# If mask.env sets JEVLIKE_API_KEY, use the same value here:
# JEVLIKE_API_KEY=

# Optional out-of-band caregiver alerts (HTTPS; loopback HTTP only for tests):
# CAREGIVER_ALERT_WEBHOOK_URL=https://...
# HEARTBEAT_PING_URL=https://...
# HEARTBEAT_INTERVAL_MS=300000

# Unit already sets the state paths below; override only if relocating state:
# WA_BRIDGE_DB_PATH=/var/lib/scam-detection-jev/wa-bridge.db
# WA_BRIDGE_CURSOR_PATH=/var/lib/scam-detection-jev/wa-bridge-cursor.json
# OPERATOR_MODE_PATH=/var/lib/scam-detection-jev/operator-mode.json
# REVIEW_QUEUE_PATH=/var/lib/scam-detection-jev/review-queue.json
# LLM_REVIEW_COOLDOWN_PATH=/var/lib/scam-detection-jev/llm-review-cooldown.json
# BOT_CONTACT_NAMES_PATH=/var/lib/scam-detection-jev/bot-contact-names.json
# USER_RESTORED_CHATS_PATH=/var/lib/scam-detection-jev/user-restored-chats.json
# RECENT_CONTEXT_PATH=/var/lib/scam-detection-jev/recent-context.json
# BLOCK_LOG_PATH=/var/lib/scam-detection-jev/blocks.jsonl
# WA_QR_OUT_PATH=/var/lib/scam-detection-jev/qr.html

# Optional handling defaults:
# OPERATOR_MODE=guided        # ask-first; auto = graded automatic handling
# LLM_REVIEW_MIN_CONFIDENCE=0.7
# LLM_REVIEW_COOLDOWN_MS=600000
# BLOCK_LOG_RETENTION_DAYS=90
```

`LLM_REVIEW_ENABLED` and `CONTEXT_LLM_ENABLED` default on. With the default
`LLM_REVIEW_ENABLED=true`, startup refuses to run without a valid HTTP(S)
`LLM_REVIEW_API_URL` / `OPENAI_BASE_URL` / `OPENAI_API_BASE`; set
`LLM_REVIEW_ENABLED=false` only for debugging (review then fails closed). See
[`../README.md`](../README.md) and [`../.env.example`](../.env.example) for the full
setting reference.

Lock down the env files and verify the mask file has no bot secrets:

```bash
sudo chown root:root /etc/scam-detection-jev/mask.env /etc/scam-detection-jev/bot.env
sudo chmod 600 /etc/scam-detection-jev/mask.env /etc/scam-detection-jev/bot.env

# Must print nothing:
sudo grep -E 'LLM_REVIEW_API_KEY|OPENAI_API_KEY|WA_BRIDGE_TOKEN|CAREGIVER_ALERT_WEBHOOK_URL|HEARTBEAT_PING_URL' \
  /etc/scam-detection-jev/mask.env
```

The mask unit also uses `UnsetEnvironment=` as defense in depth to strip LLM,
bridge-token, and caregiver URLs from its process even if `mask.env` is
misconfigured. Keep `JEVLIKE_API_KEY` (if used) only in `mask.env` and `bot.env`;
on loopback-only `127.0.0.1` it is optional.

> 廣東話：`mask.env` 只准放脫敏 worker 嘅設定，唔好放大模型金鑰、
> `WA_BRIDGE_TOKEN` 或者警報 webhook。兩個檔都要 `chmod 600`，唔好畀
> `scambot` 改到原始碼或者金鑰檔。

### 1.4 Pre-export the ONNX cache (recommended for Raspberry Pi)

The ONNX runtime path (`requirements-onnx-runtime.txt`) has **no PyTorch** and
loads pre-exported FP32 encoder/head artifacts from
`/var/lib/scam-detection-jev/mask-cache`. If the cache is missing and PyTorch
export deps are not installed, the worker refuses to start instead of silently
falling back.

**On a faster Linux/macOS machine (recommended):**

```bash
# In a dev checkout with CPU PyTorch + export deps:
python -m pip install torch --index-url https://download.pytorch.org/whl/cpu
python -m pip install -r requirements-onnx.txt
scripts/download_pii_mask_ckpt.sh

python scripts/export_pii_mask_onnx.py \
  --checkpoint models/jevlike_hf_pii_mask.pt \
  --cache-dir ./onnx-cache
```

Copy the **contents** of `onnx-cache/` (`encoders/`, `heads/`, and their
metadata/tokenizer files) and the same `models/jevlike_hf_pii_mask.pt` to the Pi:

```bash
# On the Pi:
sudo rsync -a --delete ./onnx-cache/ /var/lib/scam-detection-jev/mask-cache/
sudo chown -R scambot:scambot /var/lib/scam-detection-jev/mask-cache
sudo chmod -R go-rwx /var/lib/scam-detection-jev/mask-cache
```

**Or once on the Pi itself** (slower; downloads the ~400 MB encoder and needs
export deps). Keep the production `.venv` PyTorch-free by using a temporary
`.venv-export` for the exporter, then remove it (if you instead installed
export deps into `.venv`, recreate `.venv` cleanly with
`rm -rf .venv && python3 -m venv .venv && .venv/bin/pip install -r requirements-onnx-runtime.txt`):

```bash
cd /opt/scam-detection-jev

# Temporary export-only venv; production .venv stays on requirements-onnx-runtime.txt.
sudo python3 -m venv /opt/scam-detection-jev/.venv-export
sudo /opt/scam-detection-jev/.venv-export/bin/python -m pip install --upgrade pip
sudo /opt/scam-detection-jev/.venv-export/bin/python -m pip install \
  torch --index-url https://download.pytorch.org/whl/cpu
sudo /opt/scam-detection-jev/.venv-export/bin/python -m pip install -r requirements-onnx.txt

sudo -u scambot env \
  JEVLIKE_ONNX_CACHE_DIR=/var/lib/scam-detection-jev/mask-cache \
  HF_HOME=/var/lib/scam-detection-jev/mask-cache/huggingface \
  /opt/scam-detection-jev/.venv-export/bin/python \
  /opt/scam-detection-jev/scripts/export_pii_mask_onnx.py \
  --checkpoint /opt/scam-detection-jev/models/jevlike_hf_pii_mask.pt \
  --cache-dir /var/lib/scam-detection-jev/mask-cache

sudo chown -R scambot:scambot /var/lib/scam-detection-jev/mask-cache
sudo rm -rf /opt/scam-detection-jev/.venv-export
```

The cache is keyed by checkpoint content hash and encoder id. If you update
`models/jevlike_hf_pii_mask.pt`, re-export/copy the matching cache before
restarting the mask worker.

### 1.5 Install and start the services

```bash
cd /opt/scam-detection-jev
sudo install -m 644 deploy/systemd/jevlike-mask.service /etc/systemd/system/
sudo install -m 644 deploy/systemd/scam-detection-jev.service /etc/systemd/system/
sudo systemctl daemon-reload

sudo systemctl enable --now jevlike-mask.service

# Must show both "ok": true and "pii_mask": true.
curl -fsS http://127.0.0.1:8765/health
# If JEVLIKE_API_KEY is set:
# curl -fsS -H "Authorization: Bearer $JEVLIKE_API_KEY" http://127.0.0.1:8765/health

# Must return spans (not 503):
curl -fsS -X POST http://127.0.0.1:8765/v1/mask \
  -H 'content-type: application/json' \
  -d '{"messages":["我叫陳大文，電話 91234567"]}'
# If JEVLIKE_API_KEY is set (same value as in mask.env):
# curl -fsS -X POST http://127.0.0.1:8765/v1/mask \
#   -H "Authorization: Bearer $JEVLIKE_API_KEY" \
#   -H 'content-type: application/json' \
#   -d '{"messages":["我叫陳大文，電話 91234567"]}'

sudo systemctl enable --now scam-detection-jev.service
```

First pairing writes the QR to `/var/lib/scam-detection-jev/qr.html`
(`WA_QR_OUT_PATH`, mode `0600`, removed automatically when `ready` fires) and
also prints the terminal QR in the journal:

```bash
sudo journalctl -u scam-detection-jev.service -f
# Headless alternative: copy the private HTML page to a trusted local browser.
umask 077
ssh pi@raspberrypi.local 'sudo cat /var/lib/scam-detection-jev/qr.html' > qr.html
# Open qr.html in a local browser, then delete it after pairing.
```

On the parent's phone: WhatsApp → Settings → Linked Devices → Link a Device.
Treat the QR page like a password; never send it to anyone. The bot service
`After=`/`Wants=` `jevlike-mask.service`, and startup preflight refuses to start
if `GET /health` does not report `ok: true` and `pii_mask: true` or if the mask
smoke request fails.

Check both services:

```bash
systemctl status jevlike-mask.service scam-detection-jev.service --no-pager
sudo journalctl -u jevlike-mask.service -u scam-detection-jev.service -n 100 --no-pager
```

`jevlike-mask.service` is capped at `MemoryMax=1500M` with a 5 s restart delay;
`scam-detection-jev.service` is capped at `MemoryMax=512M` with
`NODE_OPTIONS=--max-old-space-size=256`, `WA_BRIDGE_MEM_LIMIT=64MiB`, and a 10 s
restart delay. Both use `NoNewPrivileges=true`, `PrivateTmp=true`,
`ProtectSystem=strict`, `ProtectHome=true`, and explicit `ReadWritePaths`.

---

## 2. Backup & Restore (CRITICAL: keeping SQLite WAL + JSON stores consistent)

All persistent state is in `/var/lib/scam-detection-jev`. Backups contain PII,
WhatsApp session keys, and local contact details: store them encrypted and
off-device, with `chmod 600`/`700`. The mask cache is large and regenerable; it
is deliberately **not** part of the state backup. Back up
`/etc/scam-detection-jev/{mask.env,bot.env}` separately as secrets (do not put
them in an unencrypted archive with chat state).

### State files

| File (under `/var/lib/scam-detection-jev/`) | What it holds |
|---|---|
| `wa-bridge.db` | SQLite session/device keys, contact/message cache, bridge event journal. SQLite runs with WAL enabled and `synchronous=FULL`. |
| `wa-bridge.db-wal` | SQLite write-ahead log; recent committed transactions may exist only here. Copy **with** `wa-bridge.db`; absent after a clean checkpoint/stop. |
| `wa-bridge.db-shm` | SQLite shared-memory index for WAL. Do not mix a stale copy with another database snapshot. |
| `wa-bridge-cursor.json` | SSE cursor per store/URL, pending checkpoints, recovered/handled self-message IDs, owner information. |
| `wa-bridge-cursor.json.inbound.json` | Inbound decision file. The real path is `${WA_BRIDGE_CURSOR_PATH}.inbound.json`, so with the unit default it is `wa-bridge-cursor.json.inbound.json` (not `wa-bridge.db.inbound.json`). Holds the last 40,000 completed revision keys, bounded pending actions (including local contact details for recovery), and offered review records. `scripts/wipe-data.js` recognizes any `*.inbound.json`. |
| `operator-mode.json` | Handling choice (`auto`/`guided`), `paused` flag, first-run/reconfigure poll IDs (account-scoped). |
| `review-queue.json` | Open/resolved self-chat review cards, guided actions, pending poll IDs. |
| `llm-review-cooldown.json` | Per-chat LLM cooldown timestamps. |
| `bot-contact-names.json` | Names the bot itself wrote (blocks and `（可疑推銷）` labels), so bot labels are not treated as saved contacts. |
| `user-restored-chats.json` | Chats the user moved out of the archive; ordinary verdicts defer to review cards there. |
| `recent-context.json` | Recent raw inbound/own message turns used for masked context review and receipts (PII; default TTL 14 days). |
| `blocks.jsonl` | Local block/unblock history with names, numbers, and reasons (default retention 90 days). |

Also consider backing up any `*.corrupt.*` files if you are investigating one,
the transient `qr.html` only if actively pairing (then delete it), and any
optional image-hash directories if you enabled `IMAGE_HASH_*` settings.

### Why a live copy of `wa-bridge.db` can corrupt the session

- SQLite is in **WAL mode**: committed changes can live in `wa-bridge.db-wal`
  while the main `.db` file is older. Copying only `wa-bridge.db` (or copying
  `.db` and `-wal` at different moments) can lose session/journal records or
  produce a database/WAL mismatch. The `-shm` file is shared-memory state and
  must not be restored from an unrelated snapshot.
- A plain `cp` of a live database can race page writes/locks. The bridge also
  writes JSON state atomically; cursor, inbound decisions, review queue, and
  DB can otherwise come from different moments, causing replay gaps or
  duplicate/missing safety decisions.
- **Use stop-backup-start for a consistent full backup.** For the database
  alone while the bot must stay up, `sqlite3 /var/lib/scam-detection-jev/wa-bridge.db ".backup '/path/wa-bridge.db'"` uses SQLite's backup API and is WAL-safe, but the JSON stores still need a coherent snapshot, so it is not a full substitute.

### Backup (stop → tar → start)

`systemctl stop` sends `SIGTERM`; the bot stops its auto-started `wa-bridge`
child and closes SQLite. Wait for the stop to complete before copying. The mask
worker has no persistent state and can stay running.

```bash
TS="$(date -u +%Y%m%dT%H%M%SZ)"
sudo systemctl stop scam-detection-jev.service

sudo install -d -m 700 -o root -g root /var/backups/scam-detection-jev
sudo tar -C /var/lib/scam-detection-jev --ignore-failed-read -czf \
  "/var/backups/scam-detection-jev/state-${TS}.tar.gz" \
  wa-bridge.db wa-bridge.db-wal wa-bridge.db-shm \
  wa-bridge-cursor.json wa-bridge-cursor.json.inbound.json \
  operator-mode.json review-queue.json llm-review-cooldown.json \
  bot-contact-names.json user-restored-chats.json recent-context.json blocks.jsonl
sudo chmod 600 "/var/backups/scam-detection-jev/state-${TS}.tar.gz"

# Confirm the archive was written before restarting.
sudo tar -tzf "/var/backups/scam-detection-jev/state-${TS}.tar.gz" >/dev/null

sudo systemctl start scam-detection-jev.service
```

Optional: copy the backup off the Pi, encrypted, for example with `age`/`gpg`.
Schedule regular backups (cron or a systemd timer) during a low-traffic window;
a brief stop is expected, and the bridge's bounded journal plus cursor/inbound
decision history handles short gaps. Never delete or copy single sidecar files
into a backup set.

> 廣東話：備份前一定要先 `systemctl stop scam-detection-jev.service`。唔好直接
> `cp wa-bridge.db`：SQLite 用緊 WAL，仲有 `-wal`/`-shm` 同游標、決策檔要一齊
> 先至唔會壞 session 或者要重新掃 QR。備份有個人資料，要加密保存。

### Restore

Stop **both** services first (the mask worker has `/var/lib/scam-detection-jev`
mounted as its writable cache path). Restore into a fresh state directory so no
stale `-wal`/`-shm` or old JSON file survives next to the restored database.
Preserve `mask-cache` across the move (or re-copy the pre-exported cache).

```bash
BACKUP=/var/backups/scam-detection-jev/state-YYYYMMDDTHHMMSSZ.tar.gz
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
sudo systemctl stop scam-detection-jev.service jevlike-mask.service

# Keep the old directory for rollback/inspection; do not delete it yet.
sudo mv /var/lib/scam-detection-jev "/var/lib/scam-detection-jev.pre-restore-${STAMP}"
# Do NOT pre-create mask-cache before moving the old one in, or mv would nest
# it at mask-cache/mask-cache.
sudo install -d -m 700 -o scambot -g scambot /var/lib/scam-detection-jev
if [ -d "/var/lib/scam-detection-jev.pre-restore-${STAMP}/mask-cache" ]; then
  sudo mv "/var/lib/scam-detection-jev.pre-restore-${STAMP}/mask-cache" \
    /var/lib/scam-detection-jev/mask-cache
else
  sudo install -d -m 700 -o scambot -g scambot /var/lib/scam-detection-jev/mask-cache
fi

sudo tar --same-owner -xzpf "$BACKUP" -C /var/lib/scam-detection-jev
sudo chown -R scambot:scambot /var/lib/scam-detection-jev
sudo find /var/lib/scam-detection-jev -maxdepth 1 -type f -exec chmod 600 {} +

sudo systemctl start jevlike-mask.service
curl -fsS http://127.0.0.1:8765/health   # require ok=true, pii_mask=true
sudo systemctl start scam-detection-jev.service
```

If `mask-cache` was not present in the old directory, copy your pre-exported
cache into `/var/lib/scam-detection-jev/mask-cache` (owned by `scambot`) before
starting the mask worker. Verify:

```bash
sudo ls -l /var/lib/scam-detection-jev/wa-bridge.db \
  /var/lib/scam-detection-jev/wa-bridge-cursor.json*
systemctl status scam-detection-jev.service --no-pager
sudo journalctl -u scam-detection-jev.service -n 100 --no-pager
```

No QR re-scan should be required when the restored `wa-bridge.db` is from the
same account and path. If a QR appears, the restored DB is wrong/missing or the
state path changed; stop and re-check before scanning. In self-chat, check
`狀態` / `status` and tell the owner to reread any affected messages if a gap is
reported.

### Erase / retire a device (`wipe-data`)

If you retire the Pi, switch to a different WhatsApp number, or finish a test
account, stop both services and use the allowlisted wipe CLI. It is dry-run by
default and removes recognized runtime/PII files (including `*.inbound.json`,
`.corrupt.*`, and QR `.png`/`.txt` files) but never source, `.git/`, `models/`,
or malicious-host data. Delete any copied `qr.html` separately. Wiping
`wa-bridge.db` logs WhatsApp out and requires QR re-pairing.

```bash
sudo systemctl stop scam-detection-jev.service jevlike-mask.service
# State directory is mode 700 owned by scambot; run as scambot so it can read it.
sudo -u scambot node /opt/scam-detection-jev/scripts/wipe-data.js --dir /var/lib/scam-detection-jev
sudo -u scambot node /opt/scam-detection-jev/scripts/wipe-data.js --dir /var/lib/scam-detection-jev --confirm
# Also revoke the LLM API key at the provider and remove encrypted backups.
```

---

## 3. Safe Upgrades without Re-scanning QR

The WhatsApp session lives in `/var/lib/scam-detection-jev/wa-bridge.db` and its
sidecars/cursor files, outside the git checkout. `git pull`, `npm ci`, and
`npm run wa-bridge:build` must not move or delete that directory. Keep
`WA_BRIDGE_DB_PATH`, `WA_BRIDGE_CURSOR_PATH`, and the cursor-adjacent
`.inbound.json` together across upgrades.

```bash
# 1. Take a consistent backup first (Section 2), then stop the bot. The mask
#    worker can stay up, but stopping the bot avoids overwriting a running
#    wa-bridge binary and cleanly closes SQLite.
sudo systemctl stop scam-detection-jev.service

# 2. Update code and dependencies in /opt/scam-detection-jev.
cd /opt/scam-detection-jev
sudo git pull --ff-only
sudo npm ci --omit=dev
sudo npm run wa-bridge:build
# If requirements changed:
sudo .venv/bin/python -m pip install -r requirements-onnx-runtime.txt

# 3. If deploy/systemd templates changed, reinstall units and reload systemd.
sudo install -m 644 deploy/systemd/jevlike-mask.service /etc/systemd/system/
sudo install -m 644 deploy/systemd/scam-detection-jev.service /etc/systemd/system/
sudo systemctl daemon-reload

# 4. Restart the mask worker and verify GET /health before starting the bot.
sudo systemctl restart jevlike-mask.service
curl -fsS http://127.0.0.1:8765/health
# MUST include "ok": true and "pii_mask": true (not just "ok": true).

# 5. Verify the session DB is still present and start the bot.
sudo test -s /var/lib/scam-detection-jev/wa-bridge.db && echo "wa-bridge.db preserved"
sudo ls -l /var/lib/scam-detection-jev/wa-bridge.db \
  /var/lib/scam-detection-jev/wa-bridge-cursor.json*
sudo systemctl start scam-detection-jev.service
```

Post-upgrade verification:

```bash
systemctl status jevlike-mask.service scam-detection-jev.service --no-pager
sudo journalctl -u scam-detection-jev.service -n 150 --no-pager
```

- Confirm the logs show the WhatsApp session authenticated/ready **without** QR
  login. In existing self-chat, send `狀態` / `status` and verify a recent
  successful check after a normal inbound message.
- If a QR appears, stop: the session DB may have been moved, deleted, or the
  `WA_BRIDGE_DB_PATH`/`WA_BRIDGE_CURSOR_PATH` paths changed. Restore the backup
  from Section 2 rather than scanning immediately.
- If a release notes a new PII mask checkpoint, update it deliberately with
  `sudo scripts/download_pii_mask_ckpt.sh` and re-export/copy the matching ONNX
  cache; otherwise the ONNX worker refuses a cache/checkpoint mismatch.
- To roll back a code change, stop both services, restore the previous checkout
  commit and the matching state backup if a schema migration occurred, verify
  `/health`, then start the bot. Do not put an old binary against a newer
  migrated `wa-bridge.db`.

> 廣東話：升級唔需要重新掃 QR，因為 session 喺 `/var/lib/scam-detection-jev/`
> 而唔係 git 目錄。升級前先備份，更新完先重啟 mask worker、確認
> `GET /health` 有 `ok:true` 同 `pii_mask:true`，再啟動機械人。如果見到 QR，
> 唔好即刻掃，先檢查備份同 `WA_BRIDGE_DB_PATH`。

---

## 4. Monitoring & Caregiver Incident Playbook

### 4.1 Caregiver alert webhook

Set `CAREGIVER_ALERT_WEBHOOK_URL` in **`bot.env` only** (the mask worker never
receives it). Alerts are PII-free JSON `POST` payloads with exactly
`{ "event", "timestamp", "detail" }`; they never include chat IDs, phone
numbers, contact names, or message text. The URL must be `https://`, or plain
`http://` only on loopback for local tests; invalid URLs are ignored with a
warning. `lib/caregiver-alert.js` currently defines six events:

| Event | Typical `detail` values | Meaning and response |
|---|---|---|
| `wa_logged_out` | `qr_login_required`, `auth_failure`, `logout_disconnect` | WhatsApp needs QR pairing or the session was logged out. See **4.4 Re-pairing after logout**. Repeated logouts can signal unofficial-client restrictions; review account risk. |
| `wa_disconnected` | `transport_disconnected` | Non-logout WhatsApp/transport disconnect. The bridge reconnects using the last committed cursor; check network/power, `systemctl status`, journal. If it persists, restart the bot; confirm the self-chat gap notice and tell the owner to reread affected messages. |
| `bridge_auth_failure` | `bridge_token_rejected` | `wa-bridge` rejected the bot's bearer token (HTTP 401/403). With auto-start, the bot normally generates the token; check `bot.env` for a stale `WA_BRIDGE_TOKEN`/`WA_BRIDGE_URL`, or match tokens if using an external bridge, then restart `scam-detection-jev.service`. Never put `WA_BRIDGE_TOKEN` in `mask.env`. |
| `mask_worker_down` | `mask_failed`, `mask_unavailable` | Local PII masking failed or the worker is unreachable. The bot fails closed: no LLM call, no archive/block. Check `systemctl status jevlike-mask`, `journalctl -u jevlike-mask`, `curl http://127.0.0.1:8765/health` (require `ok:true` **and** `pii_mask:true`), checkpoint/cache permissions, RAM/disk. Restart the mask worker; verify a follow-up message succeeds and check the self-chat gap notice. |
| `llm_outage` | `llm_http_error`, `llm_timeout`, `llm_error`, `invalid_llm_json`, `invalid_llm_action` | Masked LLM review failed. The bot fails closed (no archive/block). Check provider status, `LLM_REVIEW_API_URL`, model name, API key/quota, DNS/network. A configured `LLM_REVIEW_DAILY_MAX_CALLS` cap (`daily_budget_exceeded`) fails closed without sending this alert. Confirm recovery with a normal message and check the gap notice. |
| `state_corrupt` | `json_corrupt` | A JSON state store had malformed/truncated JSON; the store is backed up as `<file>.corrupt.<timestamp>` and the bot fails closed. See **4.3 Corrupt JSON fail-safe pause**. |

Alerts are rate-limited per event (default 5-minute cooldown); failed deliveries
do not consume the cooldown. `wa_logged_out`/`wa_disconnected`/`mask_worker_down`/
`llm_outage` can fire repeatedly when the condition persists; treat repeated
events as ongoing until health is restored. The alert webhook cannot deliver if
the Pi has no network/power — use the dead-man heartbeat for that case.

### 4.2 Dead-man heartbeat (Healthchecks.io / Uptime Kuma)

Set `HEARTBEAT_PING_URL` to an HTTPS push-check URL from Healthchecks.io,
Uptime Kuma, or your own monitor, and configure the monitor to alert the
caregiver when pings stop. `HEARTBEAT_INTERVAL_MS` defaults to `300000` (5 min).
The bot sends a `GET` ping only while WhatsApp is connected **and**
`screening.healthy()` is true (owner bound, no configuration issue, no failed
check, no missed/replay/stall gap). The heartbeat stops when the bot process is
down, WhatsApp is disconnected/awaiting QR, a screening check has failed, or a
replay gap is unresolved.

- Set the monitor period to 5 minutes and the grace period to 10–15 minutes
  (at least 2 missed intervals) to avoid false alarms during restarts or brief
  LLM timeouts.
- Test it by stopping `scam-detection-jev.service` for longer than the grace
  period and confirming the caregiver receives the dead-man alert, then start
  the service again.
- The heartbeat does not actively probe the mask worker or LLM while traffic is
  quiet; `mask_worker_down`/`llm_outage` fire on the next inbound review, and
  systemd restarts a crashed worker. If you need idle-time detection, add a
  separate local health check/timer for `http://127.0.0.1:8765/health` and the
  bot service.
- **A missing alert or a healthy heartbeat never guarantees that a message was
  safe.** Tell the owner to use `狀態` / `status` and verify money requests by
  phone.

### 4.3 Corrupt JSON fail-safe pause

`lib/json-store.js` atomically writes JSON; if a JSON file is malformed or
unreadable it backs it up to `<name>.corrupt.<epoch-ms>`, emits `state_corrupt`
(`json_corrupt`) on malformed JSON, and fails closed. In particular:

- `operator-mode.json` unreadable, corrupt, or hitting a transient read error
  forces `paused: true` (even if `OPERATOR_MODE` is pinned). All automatic
  archives, blocks, labels, and label clears pause. In self-chat, `狀態` /
  `status` shows `已暫停自動處理：唔會封鎖、收埋對話或者改聯絡人名。打「恢復」
  或者喺選單揀「恢復自動處理」就會開返。`
- A corrupt `user-restored-chats.json` treats **every** chat as protected
  (unknown state, fail safe), so ordinary verdicts only alert the operator.
- Invalid `wa-bridge-cursor.json.inbound.json` history logs
  `invalid inbound decision history; automatic writes paused` (and malformed
  JSON also produces `state_corrupt`) and refuses automatic writes. The file
  contains completed revision keys and pending-recovery records; do not delete
  it casually while actions may be in flight.

Diagnose and repair while stopped:

```bash
sudo systemctl stop scam-detection-jev.service
sudo journalctl -u scam-detection-jev.service -n 250 --no-pager
sudo ls -l /var/lib/scam-detection-jev/*.corrupt.*
# Validate a JSON file without printing its contents to a ticket:
sudo python3 -m json.tool /var/lib/scam-detection-jev/operator-mode.json >/dev/null
```

1. Prefer restoring the last good backup from Section 2 (restores the whole
   state set consistently). Keep the current `.corrupt.*` copy for diagnosis.
2. If no backup exists, move the corrupt file aside (do not destroy it), for
   example `sudo mv operator-mode.json operator-mode.json.bad-$(date +%s)`, and
   restart. The bot creates fresh state; for `operator-mode.json` it returns to
   ask-first setup (choose `每次問我先`/`幫我自動處理` in self-chat), and for
   pending queues/cards the previous pending items may be lost — tell the owner
   to reread recent suspicious messages.
3. Restore ownership/permissions (`scambot:scambot`, files `0600`, directory
   `0700`), start `scam-detection-jev.service`, then check `狀態` / `status`. If
   it still says paused, send `恢復` / `resume` or tap `恢復自動處理`. Confirm a
   normal inbound message gets a successful masked check again.

### 4.4 Disk-full handling

Symptoms include `ENOSPC`/`no space left on device` in logs, failed atomic JSON
writes, SQLite errors, failed mask-cache exports, crash/restart loops, or the
heartbeat stopping. The bot fails closed when it cannot persist state.

```bash
df -h /var/lib/scam-detection-jev /var/backups /var/log
df -i /var/lib/scam-detection-jev
sudo du -sh /var/lib/scam-detection-jev/* /var/backups/scam-detection-jev/* 2>/dev/null
sudo journalctl --disk-usage
sudo journalctl -u scam-detection-jev.service -u jevlike-mask.service -n 200 --no-pager
```

Safe ways to free space, in order:

1. Vacuum old journal logs (`sudo journalctl --vacuum-size=200M`) and clean
   package caches/apk/sd-card temp files; move old backups off-device.
2. Remove old `.corrupt.*` copies and superseded backups after keeping the
   newest one you may need. Set/confirm retention: `BLOCK_LOG_RETENTION_DAYS`
   (default 90; `0` keeps all) and `RECENT_CONTEXT_TTL_MS` (default 14 days).
   `REVIEW_QUEUE_MAX_OPEN` (default 200) bounds open review cards.
3. `mask-cache` can be large (ONNX encoder data). Move it to a pre-exported
   copy on another machine if needed; do not delete it while the mask worker is
   running, and re-copy it before restarting.
4. **Never delete live `wa-bridge.db`, `wa-bridge.db-wal`, or
   `wa-bridge.db-shm` to free space** — that corrupts/logs out the session. Do
   not delete cursor/inbound files while the bot is running. If you must move
   large state, stop both services first and restore/back up properly.
5. After freeing space, restart services, verify `GET /health` (`ok:true`,
   `pii_mask:true`), confirm the bot reconnects, check for gap notices, and
   monitor `df -h` (keep at least 1 GB free for upgrades/logs). If the SD card
   is failing, migrate `/var/lib/scam-detection-jev` to a healthy disk and
   update the state paths in both unit/env configuration consistently.

### 4.5 Re-pairing after logout

On a WhatsApp `LoggedOut`, `wa-bridge` resets the logged-out account state,
deletes the stale device, and automatically restarts pairing; the bot receives
`disconnected`/`qr` and emits `wa_logged_out` (`logout_disconnect` or
`qr_login_required`). Normally you do **not** need to delete `wa-bridge.db`.

1. Keep the services running and check logs for QR output:
   `sudo journalctl -u scam-detection-jev.service -f`.
2. Retrieve the private QR page (`WA_QR_OUT_PATH`, default
   `/var/lib/scam-detection-jev/qr.html`, mode `0600`) via the SSH method in
   Section 1.5, or scan the terminal ASCII QR. Delete any copied QR file after
   use; the original is removed automatically when `ready` fires.
3. On the account owner's phone: WhatsApp → Settings → Linked Devices → Link a
   Device → scan. Never scan someone else's QR or share this QR. If the owner
   sees an unknown linked device, log it out and enable two-step verification.
4. Verify the session is ready without another QR loop; check `狀態` / `status`
   and warn the owner to reread any messages flagged as potentially missed.
5. If QR never appears or auth failures repeat: stop `scam-detection-jev.service`,
   take a backup of the current state, and check the journal. As a **last
   resort**, move the session database aside together with its sidecars
   (`wa-bridge.db*`) so the bridge starts a clean pairing attempt; keep
   `wa-bridge-cursor.json` and `wa-bridge-cursor.json.inbound.json` alongside
   for replay/duplicate protection and gap reporting. Do not delete
   `mask-cache`, `models/`, or the env files. If switching to a different
   WhatsApp number, instead retire/wipe the old account's state (Section 2) and
   redo setup.
6. If logouts recur, review the unofficial-client risk in
   [`../PRIVACY_AND_RISK.md`](../PRIVACY_AND_RISK.md); do not keep re-pairing
   blindly on the parent's primary number.

---

## 5. Pre-Launch Rollout Checklist (before giving to an elderly parent)

Complete every item on a **test WhatsApp account** first, then repeat the
account/pairing steps with the parent's phone only after all checks pass.

### Consent, safety, and household setup

- [ ] Account owner and household understand that `whatsmeow` is unofficial
      WhatsApp Web automation, may violate WhatsApp terms, and can log out or
      restrict the account. Decide whether the benefit is worth the risk.
- [ ] Owner understands the bot posts warnings/review cards in their **own
      self-chat** (not the sender's chat), and that **no alert does not mean
      safe**. Printed emergency card prepared (since they may not be able to
      open WhatsApp during an incident).
- [ ] Chosen handling mode is deliberate: `guided` (每次問我先, ask-first) or
      `auto` (幫我自動處理). Until setup is answered the bot stays ask-first.
- [ ] LLM provider and data handling accepted; prefer zero-retention/no-training
      or a local endpoint. Never use real bank apps, real FPS transfers, real
      verification codes, or real family contacts in tests.
- [ ] `PRIVACY_AND_RISK.md` reviewed; local state locations and wipe procedure
      explained to the caregiver.

### Device, OS, and secret hygiene

- [ ] Target hardware is a 4 GB+ 64-bit Raspberry Pi 4/5 or Linux mini-PC with
      reliable power supply, cooling, quality SD/USB storage, and backups of
      the OS configuration. Timezone is Hong Kong (`timedatectl`), NTP enabled.
- [ ] Node 20+, Python 3.11+, Go 1.26+ build completed; `wa-bridge/wa-bridge`
      exists and is executable; `npm ci --omit=dev` dependencies installed.
- [ ] Checkpoint `models/jevlike_hf_pii_mask.pt` downloaded and verified;
      pre-exported ONNX cache present in
      `/var/lib/scam-detection-jev/mask-cache` with `scambot` ownership; runtime
      venv uses `requirements-onnx-runtime.txt` (no PyTorch needed on Pi).
- [ ] `/etc/scam-detection-jev/mask.env` and `bot.env` are `root:root`, `chmod
      600`; the `grep` check for LLM/bridge/caregiver secrets in `mask.env`
      prints nothing. `WA_BRIDGE_TOKEN` is never in `mask.env`.
- [ ] Loopback only: `JEVLIKE_HOST=127.0.0.1`, `JEVLIKE_PORT=8765`, bot
      `JEVLIKE_BASE_URL=http://127.0.0.1:8765`; no public ports/firewall hole.
      `JEVLIKE_API_KEY`, if used, matches in `mask.env` and `bot.env`.
- [ ] Both systemd units enabled at boot (`systemctl is-enabled`); reboot the
      device and confirm `jevlike-mask` and `scam-detection-jev` come back
      automatically, `/health` has `"ok": true` and `"pii_mask": true`, and the
      mask smoke `POST /v1/mask` returns spans.
- [ ] Journald persistent/size-limited; disk space, memory caps, restart counts
      observable; optional Healthchecks.io/Uptime Kuma push monitor configured
      and alert delivery tested.
- [ ] `CAREGIVER_ALERT_WEBHOOK_URL` tested with a safe receiver (HTTPS, no PII);
      verify stopping the mask worker or blocking network produces the expected
      fail-closed behavior and alert/heartbeat signal.

### Android & iOS live self-chat poll & vote test

Use test accounts/devices (never a real family account first). A bot instance
pairs to one WhatsApp account; test on Android, wipe/re-pair a test account on
iOS (or use a separate test account/device) so both mobile OSes are covered.

- [ ] Link the bot via QR; self-chat opens/messages appear in the owner's
      `Message Yourself` chat. Confirm the QR page is deleted after `ready`.
- [ ] On **Android**: verify first-run setup poll renders (four options), tap an
      option to vote; confirm the bot records the vote/mode. Verify review card
      poll options and unblock poll/buttons are tappable, and `狀態` / `status`,
      `選單`, `暫停` / `pause`, `恢復` / `resume` work.
- [ ] On **iOS**: repeat the setup poll, vote, review-card poll, unblock card/
      poll, `狀態` / `status`, `選單`, `暫停` / `恢復` checks. Confirm poll vote
      updates are received (not just displayed), including after a restart.
- [ ] Check self-chat notifications with the phone locked/backgrounded and with
      the participant's normal font-size, notification, vibration, and Do Not
      Disturb settings. Record whether the OS/WhatsApp suppresses or buries
      self-chat warnings; if warnings are not noticeable while a payment chat
      is open, stop and follow `REAL_PHONE_USABILITY_PROTOCOL.md`.
- [ ] Verify saved contacts and unknown saved status are never auto-archived,
      auto-blocked, or auto-labeled; suspicious results go to the review card.
- [ ] Verify guided-mode warnings and polls work tap-only; test practice mode
      and emergency help menu (`求助…`, bank-card number, 18222, 999) read
      clearly.

### Live-LLM Cantonese scam/legit smoke evaluation

- [ ] With a real `LLM_REVIEW_API_URL`, `LLM_REVIEW_MODEL`, and API key in the
      environment (not committed), run the offline HK Cantonese benchmark:
      `npm run eval:hk-scam -- --min-recall 0.9 --max-fpr 0.05 --out eval-report.json`
      Review Recall, Precision, FPR, F1, and p50/p95 latency; investigate any
      threshold miss before launch.
- [ ] Run `node scripts/review-eval.js --llm dry --mode all` and confirm only
      typed placeholders (`<PHONE_1>`, `<NAME_1>`, `<PII_1>`…) and allowlisted
      official hosts appear in outbound LLM payloads — never raw message text,
      span lists, or local receipt names/phones.
- [ ] On the test account, send synthetic Cantonese scam and legitimate
      messages from unsaved/saved test senders (no real malicious links or
      personal data). Verify: masking happens before every LLM call; guided
      review cards/automatic receipts use local Cantonese wording; legitimate
      chats are not falsely archived/blocked; only a current-message curated
      malicious-host URL match on an unsaved contact can auto-block after AI
      confirmation; saved contacts/unknown status only alert the operator.
- [ ] Fault injection: stop `jevlike-mask` and confirm the bot fails closed
      (no LLM call, no archive/block), sends a self-chat notice, and later
      recovers with a gap warning; break the LLM endpoint/key and confirm
      `llm_outage` fail-closed behavior; verify no raw PII leaks into
      journals or provider logs.
- [ ] Review the provider's retention/training settings and network egress:
      only the configured LLM endpoint, caregiver HTTPS webhook, and heartbeat
      URL should receive outbound traffic; no runtime phone/URL lookup.

### 7–14 day soak test on target hardware

- [ ] Run both services continuously on the target Pi/mini-PC for **7–14 days**
      with a test account and scheduled synthetic messages (scam, legitimate,
      saved/unsaved, links) in `guided`/ask-first first, then the intended mode.
- [ ] Check every few days: `systemctl show -p NRestarts,MemoryCurrent,ActiveState
      jevlike-mask.service scam-detection-jev.service`, `free -h`, `df -h`,
      `vcgencmd measure_temp` / `get_throttled` (Pi), `journalctl -u ... -p warning`,
      WAL/cache growth, and heartbeat uptime. Investigate restarts, OOM,
      thermal throttling, or repeated gap notices; target no unexplained crashes
      or memory growth.
- [ ] Reboot the device, drop Wi-Fi/Ethernet briefly, and simulate a mask/LLM
      outage. Confirm automatic reconnection with no QR needed, fail-closed
      behavior, self-chat notices, heartbeat stop/start, and alert delivery.
- [ ] Confirm backup/restore drill passes on the target (below), and that the
      bot resumes after a planned restart with `wa-bridge.db` preserved and no
      QR.
- [ ] After the soak, remove test chat data (restore a clean snapshot or run
      `wipe-data` while stopped), then pair the parent's account and complete a
      short final confirmation; do not hand over with test contacts/state.

### Backup & restore drill (mandatory)

- [ ] Run the stop-backup-start commands from Section 2 and verify the tar
      archive lists all state files and is `chmod 600` in an encrypted
      off-device location.
- [ ] Restore that backup into the fresh-directory procedure (preferably once
      on a test copy or the Pi itself with the old directory preserved), start
      mask then bot, verify `/health`, verify **no QR re-scan**, same operator
      mode/review history/cursor/inbound decisions, and a successful check in
      self-chat.
- [ ] Verify restored file ownership `scambot:scambot`, mode `0600` on state
      files, `mask-cache` preserved, and a second backup/restore succeeds.
- [ ] Schedule automatic backups (cron/systemd timer), retention, and an
      occasional restore test reminder; test the dead-man heartbeat and
      caregiver notification path.

### Caregiver emergency steps (hand to the household)

- [ ] Location of the Pi/mini-PC, its power/network requirements, and who has
      SSH/admin access are documented for at least two trusted caregivers.
- [ ] Caregiver knows how to check `狀態` / `status`, pause via `暫停` /
      `pause` (or stop the service), resume via `恢復` / `resume` (or restart
      the service), and that stopping the bot means **no protection** until it
      is back — tell the parent.
- [ ] Printed Hong Kong emergency card for the parent: pause and do not send
      more money/links/codes; emergency police **999**; if money was transferred
      or a bank verification code was shared, call the bank number printed on
      the back of the card/credit card or in the official banking app — never a
      number from a message; suspected scam hotline **防騙易 18222**; if a
      WhatsApp verification code was shared, check Linked Devices, log out
      unknown devices, and enable two-step verification; if WhatsApp is
      inaccessible, use the phone's official WhatsApp login/account recovery.
- [ ] Caregiver knows they must **not** delete `wa-bridge.db`, state JSON, or
      backups during a panic response, and should first stop the bot/check
      status/logs; if the device is lost/stolen or the account is compromised,
      follow the privacy/wipe procedure and revoke the LLM API key.
- [ ] A follow-up check-in is scheduled after handover (first day/week), and
      the household understands: local masking reduces risk but is not a
      zero-PII guarantee; repeated logouts/restrictions are a real risk; no
      alert means only that the alert path did not fire, never that a message
      is safe.
