# WhatsApp transport (whatsmeow / Docker)

Chromium-free `WaTransport` adapter (`WA_TRANSPORT=whatsmeow`) connecting over loopback HTTP/SSE to the pure-Go `wa-bridge/` sidecar, plus multi-stage Linux Docker packaging in [`Dockerfile`](../../../../Dockerfile).

## Sub-features

- **Stream heartbeat and recovery** (`lib/wa-transport/identity-lifecycle-invariants.test.js`). The cooldown drive advances a fake clock through quiet 20-second pings and a frozen stream. After 60 seconds without a complete ping or event, the adapter resumes from the last committed cursor. The same owner receives one possible-gap notice once a fresh ping or event confirms delivery has resumed. A failed self-chat send retries. An account change clears the previous owner's interval.
- **Transport selection & contract** (`lib/wa-transport/index.js`, `lib/wa-transport/contract.test.js`): `resolveTransportName` defaults to `whatsmeow` when unset (`SUPPORTED_TRANSPORTS = ['whatsmeow']`) and throws on unsupported transport names (including retired `wwebjs`).
- **Loopback HTTP/SSE adapter & auto-start** (`lib/wa-transport/whatsmeow.js`, `lib/wa-transport/whatsmeow.test.js`): `validateBridgeBaseUrl` restricts `WA_BRIDGE_URL` (default `http://127.0.0.1:8767`) to loopback (`127.*`, `localhost`, `::1`, `http://` only when auto-starting), enables `autoStart` automatically when `WA_BRIDGE_AUTO_START` is unset and neither `WA_BRIDGE_URL` nor `WA_BRIDGE_TOKEN` is supplied (normalizing whitespace-only values as unset), rotates an auto-generated random `WA_BRIDGE_TOKEN` on each auto-start attempt (configured tokens remain reusable), retries transient ephemeral loopback port bind conflicts up to 3 attempts (including slow SQLite-init bind races where another local listener answers `/health` 200 and `/v1/events` 401 before the sidecar hits `net.Listen`, plus `deadline`-boundary exits), fails fast with an actionable `ENOENT` recovery hint (`npm run wa-bridge:build`) when the sidecar binary is missing, and persists SSE cursors plus handled self message IDs via `WA_BRIDGE_CURSOR_PATH` (default `./wa-bridge-cursor.json`, auto-start included; `Dockerfile` sets `/data/wa-bridge-cursor.json`), keyed by the bridge DB's durable `storeId` from `/health` (not the ephemeral auto-start URL) so a restarted bot resumes with `Last-Event-ID`.
- **Bounded recovery** (`lib/wa-transport/sse-commit-invariants.test.js`, `lib/wa-transport/identity-lifecycle-invariants.test.js`). The cooldown drive covers 200, 201 and 300 pre-ready events, missing owner identity, store rotation and a crash after a possible action. The adapter reserves each actionable frame before dispatch. If that reservation survives a crash, skip that frame and tell the same owner about the uncertainty. A failed notice retries and the latest gap stays in status after delivery.
- **Journal continuity** (`wa-bridge/events_journal_test.go`). Run `go vet ./...` and `go test ./...` from `wa-bridge`. Prove cursor and owner continuity across SQLite reopens. Exercise missing rows, a failed final append, an unsealed epoch, pruning and an unreadable journal. A fresh store can replay from the start until chat delivery. An unknown position after possible delivery reports an incomplete gap at the live boundary.
- **Pure-Go sidecar** (`wa-bridge/`): Go module using `go.whatsmeow` and pure-Go SQLite (`WA_BRIDGE_DB_PATH`) with unit tests in `wa-bridge/*_test.go`; contact-label writes record exact `keyID`/`indexMAC`/`valueMAC` ownership only when post-write sync still shows that committed MAC (`recordBotContactLabelIfUnchanged`); contact-label removal uses `DELETE /v1/contact/label` with the expected bot-written name and an app-state `REMOVE` mutation rather than a blank-name `SET`, rechecks the live name after conflict resync before retrying, refuses unowned historical-key records (`resolveAppStateKeyIDsForRemove`), and reconciles any surviving other-key records via full sync (`PutAllContactNames` / `events.Contact`) while preserving user-saved names and staying fail-closed when unresolved. Archive mutations applied during full sync are reconciled at sync completion so user-unarchived chats emit the same `chat_archived` restore event as live unarchives.
- **Document and link-preview review text** (`wa-bridge/message_text.go`, `wa-bridge/review_text_test.go`): a received document adds its `Title` and `FileName` to the review text beyond its caption, and a link preview adds its `Title`, `Description`, and `MatchedText` when not already present in the message text; the same mask → LLM path reviews them (`TestReviewTextIncludesFileNameAndLinkPreview`).
- **Contact app-state ingestion** (`wa-bridge/client.go`, `wa-bridge/bridge_test.go`): the sidecar imports legacy `contact` and newer `lid_contact` mutations during full and incremental sync, stores live `lid_contact` app-state events, and keeps contact status fail-closed until recovery-triggered full resync succeeds (`TestLidContactMutationSavedInFullSync`, `TestLidContactLiveAppStateEventSaved`, `TestContactRecoveryResyncsFailClosed`, `TestContactRecoveryDuringInflightSyncForcesFullResync`).
- **Cross-platform build helper** (`scripts/build-wa-bridge.js`, `npm run wa-bridge:build`): builds `CGO_ENABLED=0` binaries (`wa-bridge/wa-bridge[.exe]` for native host builds, or `wa-bridge/wa-bridge-<goos>-<goarch>[.exe]` when cross-compiling with `--goos`/`--goarch` unless `--out` is given).
- **Linux Docker packaging** (`Dockerfile`, `.dockerignore`): two-stage `golang:1.26-bookworm` builder + `node:22-bookworm-slim` runtime setting `WA_TRANSPORT=whatsmeow`, `WA_BRIDGE_AUTO_START=1`, `WA_BRIDGE_BIN=/app/wa-bridge/wa-bridge`, and `/data` persistence paths (`WA_BRIDGE_DB_PATH`, `WA_BRIDGE_CURSOR_PATH`, `OPERATOR_MODE_PATH`, `REVIEW_QUEUE_PATH`, `LLM_REVIEW_COOLDOWN_PATH`, `BOT_CONTACT_NAMES_PATH`, `USER_RESTORED_CHATS_PATH`, `RECENT_CONTEXT_PATH`, `BLOCK_LOG_PATH`). `.dockerignore` excludes local `wa-data`, `wa-bridge/wa-bridge-*`, `**/wa-bridge.db*`, and `**/wa-bridge-cursor.json`.

## How to get to it (user POV)

1. Build the native sidecar (`npm run wa-bridge:build`) and run `npm start` directly (`WA_TRANSPORT=whatsmeow` and `wa-bridge` auto-start are enabled by default when `WA_BRIDGE_URL`/`WA_BRIDGE_TOKEN` are unset), or point both `WA_BRIDGE_URL` and `WA_BRIDGE_TOKEN` at a running standalone `wa-bridge`.
2. Start the live PII mask worker (`JEVLIKE_MASK_CKPT` exported), then run `npm start` and scan the terminal QR code once to link the WhatsApp Web device.
3. For Docker, build `docker build -t scam-detection-jev .` and mount a persistent volume at `/data` (passing `JEVLIKE_BASE_URL` and `LLM_REVIEW_*` via env).

## Driving it with verify-scam-bot

Keep offline verification separate from live-network QR boot smoke and manual Docker checks:

1. **Offline adapter & Go sidecar verification** (no stub HTTP server or WhatsApp connection needed):

   ```bash
   npm test -- lib/wa-transport/contract.test.js lib/wa-transport/whatsmeow.test.js lib/wa-transport/identity-lifecycle-invariants.test.js lib/wa-transport/sse-commit-invariants.test.js lib/screening-status.test.js
   node scripts/build-wa-bridge.js --goos linux --goarch amd64
   (cd wa-bridge && go vet ./... && go test -v ./... && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" .)
   ```

   On Linux CI (`ubuntu-latest` in `.github/workflows/test.yml`), run `go test -race ./...` inside `wa-bridge/`. Also check full repo compatibility with `npm test`, `npm run lint`, and `npm run typecheck`.

2. **Best-effort live QR boot smoke** (no QR scan; connects only far enough to emit `scan QR to link WhatsApp Web`):

   ```bash
   npm run test:e2e:boot:whatsmeow
   ```

   `scripts/e2e-boot-qr.js` compiles `wa-bridge` into a temp binary, starts an isolated runtime dir with an in-process stub mask server and mock OpenAI completion server, verifies `[INFO] scan QR to link WhatsApp Web`, and stops the process tree cleanly. In `.github/workflows/whatsmeow-boot.yml` the boot step uses `continue-on-error: ${{ github.event_name == 'pull_request' }}`: only pull-request runs are best-effort because they depend on outbound WhatsApp server reachability; scheduled and manual failures fail the workflow.

3. **Manual Docker build / `/data` runtime check** (requires a running Docker daemon; not executed by `npm test`):

   Build `docker build -t scam-detection-jev .` and run with a fresh mounted `/data` volume to verify `/data` state file creation and QR boot output without Chromium installed.

## Gotchas

- `npm test` covers `lib/wa-transport/*.test.js` and `scripts/build-wa-bridge` via Node tests, not Go tests in `wa-bridge/` or `docker build`.
- Leaving `WA_TRANSPORT` unset selects `whatsmeow` both locally and in `Dockerfile`; any other `WA_TRANSPORT` value fails fast. If `wa-bridge` has not been built yet, auto-start fails fast on `ENOENT` with a prompt to run `npm run wa-bridge:build`.
- `go test -race ./...` needs CGO (`gcc`); on Windows hosts without `gcc`, run `go test -v ./...` alongside `CGO_ENABLED=0 go build -trimpath -ldflags="-s -w"`.
- On Windows, `scripts/e2e-boot-qr.js` and local loopback tests can occasionally hit a transient `WSAEADDRINUSE` port race when binding ephemeral sockets immediately before handing a port to `wa-bridge`.
