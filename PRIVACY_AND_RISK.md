# Privacy & WhatsApp Terms-of-Service Risk Notice / 私隱及 WhatsApp 服務條款風險須知

This one-page guide is for the household that runs this bot on a local device.
It is a plain-language summary, not legal advice. / 本頁畀喺屋企自己部機行呢個機械人嘅家庭睇，係簡單說明，唔係法律意見。

## 1. Local masking is not a zero-PII guarantee / 本機脫敏唔等於零個人資料

**English:** Before any message goes to an AI model, the bot runs a local PII mask worker (`POST /v1/mask`) intended to replace names, phone numbers, IDs, and similar details with typed placeholders such as `<PHONE_1>` or `<NAME_1>`. If masking fails or the model checkpoint is missing, the bot fails closed (no AI review, no archive, no block). Local masking **reduces** risk; it is **not** a 100% zero-PII guarantee. A neural masker can miss uncommon names, addresses, or mixed-language details, and it can over-mask ordinary words.

**廣東話：** 訊息送去 AI 之前，機械人會先喺本機用脫敏程式（`POST /v1/mask`）盡量將姓名、電話、證件號碼等換做 `<PHONE_1>`、`<NAME_1>` 之類嘅代號。脫敏失敗或者模型檔案唔見咗，機械人會停手（唔送 AI、唔收埋對話、唔封鎖）。本機脫敏只係**減低**風險，**唔係**百分百零個人資料保證。神經網絡脫敏有機會漏咗少見嘅名、地址或者中英夾雜嘅資料，亦可能過度遮蓋普通字詞。

## 2. Masked 1:1 DM transcripts go to your external LLM provider / 已脫敏嘅單對單對話會送去你揀嘅外部 AI 供應商

**English:** The bot sends **masked** 1:1 direct-message transcripts (up to the configured recent-message window) to the external OpenAI-compatible LLM endpoint configured by the household (`LLM_REVIEW_API_URL`, `LLM_REVIEW_MODEL`). That provider may log or train on requests depending on its terms. Prefer a provider with **zero data retention** and **no training on your data**, or a self-hosted/local endpoint if you can run one. Do not deploy with a provider whose data handling your household has not accepted.

**廣東話：** 機械人會將**已脫敏**嘅單對單訊息紀錄（最近幾條，數量由設定決定）送去你哋自己設定嘅外部 OpenAI 相容 LLM 端點（`LLM_REVIEW_API_URL`、`LLM_REVIEW_MODEL`）。供應商會唔會保留紀錄或者用嚟訓練，要睇佢嘅條款。最好揀講明**零資料保留**同**唔會用你資料訓練**嘅供應商；有能力嘅話用自己部機或者自架端點。未接受該供應商資料處理方式之前，唔好部署。

## 3. Unofficial WhatsApp Web client risk / 非官方 WhatsApp Web 客戶端風險

**English:** The bot talks to WhatsApp through `whatsmeow`, an **unofficial** WhatsApp Web client in `wa-bridge/`. Using unofficial clients may violate Meta/WhatsApp Terms of Service and carries real risk of session logout, temporary restriction, or permanent account ban. **Do not deploy on a WhatsApp account without explicit consent from the account owner and everyone in the household who relies on it.** For an elderly user's main number, consider whether the benefit is worth possible loss of WhatsApp access.

**廣東話：** 機械人透過 `wa-bridge/` 入面嘅 `whatsmeow`（**非官方** WhatsApp Web 客戶端）連接 WhatsApp。用非官方客戶端可能違反 Meta/WhatsApp 服務條款，會有被登出、暫時限制甚至永久封鎖帳戶嘅真實風險。**未得到帳戶持有人同同住家人明確同意之前，唔好裝落佢個 WhatsApp 帳戶。** 如果係長者嘅主號碼，請先衡量好處同失去 WhatsApp 使用權嘅風險。

## 4. Where local personal data lives & how to wipe it / 本機個人資料喺邊度同點樣清除

**English:** Local runtime state and PII can live in the data directory (usually the repo root, or `/data` in Docker):

- `wa-bridge.db` (plus `-wal`/`-shm`) — linked WhatsApp session keys, contact/message cache, bridge journal.
- `wa-bridge-cursor.json` and `*.inbound.json*` — SSE cursor, pending actions, handled aliases.
- `blocks.jsonl` — local block/unblock history (names, phone numbers, reasons).
- `recent-context.json` — recent raw inbound/own message turns retained for context.
- `review-queue.json`, `operator-mode.json`, `llm-review-cooldown.json`, `bot-contact-names.json`, `user-restored-chats.json` — operator choices, pending cards, bot labels and chat state.
- `.bak` / `.corrupt.*` backups, saved QR pairing pages (`qr.html`, `qr.svg`, `*.qr.svg`, `wa-qr.*`, or a configured `WA_QR_OUT_PATH` inside the data directory), and `image-hash-inbox` candidate/`.tmp` files (`.candidate.json` / `.tmp`).

Retention helps: `RECENT_CONTEXT_TTL_MS` (default 14 days; `0` disables) prunes old recent-context turns on load/push and removes chats whose turns all expire, and `BLOCK_LOG_RETENTION_DAYS` (default 90 days; `0` keeps all) prunes old `blocks.jsonl` records while keeping the latest active block per chat so a false block can still be unblocked.

**To wipe completely:** stop the bot and `wa-bridge` first. From the repo, preview then delete all recognized runtime/PII files:

```bash
npm run wipe-data                 # dry run: lists files, deletes nothing
npm run wipe-data -- --confirm    # deletes those runtime/PII files
```

The wipe tool only touches the listed runtime files (and their backups), QR pairing pages, and `image-hash-inbox` candidate/`.tmp` files in the target data directory (`--dir <path>` for Docker `/data` etc.). It never touches source code, `.git/`, `models/`, `.env`, or `data/malicious-hosts.json` / `data/threat-feed-hosts.json`. If you also keep a Docker volume, extra copies, device backups, or `.env` credentials, remove those separately; revoke the provider API key at the provider if needed. Wiping `wa-bridge.db` logs WhatsApp out, so you will need to scan a QR code again.

**廣東話：** 本機執行狀態同個人資料通常喺資料目錄（一般係專案根目錄，Docker 就係 `/data`）：

- `wa-bridge.db`（連 `-wal`/`-shm`）— WhatsApp 登入金鑰、聯絡人/訊息快取同事件紀錄。
- `wa-bridge-cursor.json` 同 `*.inbound.json*` — SSE 游標、待處理動作、已處理別名。
- `blocks.jsonl` — 本機封鎖/解除封鎖紀錄（名、電話、原因）。
- `recent-context.json` — 用嚟做上下文嘅近期原始訊息。
- `review-queue.json`、`operator-mode.json`、`llm-review-cooldown.json`、`bot-contact-names.json`、`user-restored-chats.json` — 操作選擇、待答卡片、機械人標籤同對話狀態。
- `.bak` / `.corrupt.*` 備份、儲存咗嘅 QR 配對頁（`qr.html`、`qr.svg`、`*.qr.svg`、`wa-qr.*`，或者喺資料目錄內設定嘅 `WA_QR_OUT_PATH`），以及 `image-hash-inbox` 候選/`.tmp` 檔案（`.candidate.json` / `.tmp`）。

保留期限有幫助：`RECENT_CONTEXT_TTL_MS`（預設 14 日；`0` 關閉）會喺載入/寫入時清走過期 `recent-context.json` 訊息，訊息全部過期嘅對話亦會移除；`BLOCK_LOG_RETENTION_DAYS`（預設 90 日；`0` 全部保留）會清走過期 `blocks.jsonl` 紀錄，但會保留每個對話最新嘅生效封鎖，方便長者仍然可以解除錯誤封鎖。

**想徹底清除：** 先停咗機械人同 `wa-bridge`。喺專案目錄先預覽，再刪除所有認得嘅執行/個人資料檔案：

```bash
npm run wipe-data                 # 只列出檔案，唔會刪除
npm run wipe-data -- --confirm    # 真正刪除呢啲執行/個人資料檔案
```

清除工具只會處理目標資料目錄（Docker `/data` 等可用 `--dir <path>`）入面列出嘅執行檔案同備份、QR 配對頁，以及 `image-hash-inbox` 候選/`.tmp` 檔案；絕對唔會掂原始碼、`.git/`、`models/`、`.env`，或者 `data/malicious-hosts.json`、`data/threat-feed-hosts.json`。如果你另外有 Docker volume、其他副本、手機/電腦備份或者 `.env` 金鑰，請另行刪除；需要時去供應商網站撤銷 API 金鑰。清除 `wa-bridge.db` 之後 WhatsApp 會登出，要重新掃 QR 碼。
