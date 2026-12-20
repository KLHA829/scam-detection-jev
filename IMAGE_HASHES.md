# Local image fingerprints / 本機圖片指紋

**Both modes are off by default.** Collection does not require a database;
shadow evaluation does not enable collection. Neither mode changes existing
caption, URL, PII masking, LLM, archive or block behavior.

## Collect from zero

1. Build the [companion CLI](https://github.com/KLHA829/scam-image-hashdb)
   from a reviewed version (`make check`, or `CGO_ENABLED=0 go build -trimpath -o bin/hashdb-cli ./cmd/hashdb-cli`).
   Record the Git revision and executable digest in your deployment. Its
   `version` command must report `SIHDB001` and `sha256+pdq256-v1/canonical-v1`.
   Use an absolute path to an operator-controlled executable. Rebuild the bot's
   Go bridge using `npm run wa-bridge:build`.
2. Set the following in the bot's `.env`, using private writable storage **outside
   the checkout**. If using an external bridge configure the binary and enable
   flags in that process too. For Docker, mount the matching Linux CLI binary
   read-only, and a private data volume writable by the `node` user.

   ```ini
   IMAGE_HASH_BIN=/opt/hashdb/hashdb-cli
   IMAGE_HASH_COLLECT=1
   IMAGE_HASH_INBOX=/data/image-hash-inbox
   ```

3. Restart the bridge and bot. **Manually** send or forward a permitted image
   to your own WhatsApp self-chat while the bridge is connected. Within ten
   minutes reply **to that copy** with a new, unforwarded text message:

   | Text | Private label |
   |---|---|
   | `收錄詐騙圖` | `reported_scam` — unverified report |
   | `收錄正常圖` | `benign` — potential suppression example |

   即係先將有權處理、冇個人資料嘅圖傳去「傳訊息畀自己」，再引用嗰張圖回覆。
   唔好將指令放喺圖片說明。收到本機確認，**唔代表上傳咗或者已經判定係詐騙**。
   The time limit starts at the original WhatsApp timestamp. A redelivery
   cannot renew it. Both verified self aliases are supported, but forwarded
   or nested text never counts as consent. If the bridge restarted, the
   copy was edited, the ticket was used, the original media is unavailable,
   or processing timed out, resend the image and quote that new copy.
4. A successful explicit request creates one `*.candidate.json` in a private,
   account-partitioned subfolder. POSIX directories are created with `0700`
   and files with `0600`; use appropriate ACLs on Windows. Use a local
   filesystem supporting hard links. No second label can overwrite a file.
   Review and remove rejected or processed reports promptly (target ≤30 days).
   Collection stops at 1,000 files per account directory; it never evicts
   user-owned reports. Deleting a local file does not delete WhatsApp copies.

### Optional single-report publication

Review the original and provenance privately. **Hashes are not anonymous.**
Anyone with the same image can test membership; perceptual fingerprints can
link related images. Never submit personal receipts, private conversations,
identities or unlicensed samples. On a separate operator terminal:

```sh
/opt/hashdb/hashdb-cli submit -candidate /path/to/chosen.candidate.json
```

This previews the entire body locally. Only rerun with `-confirm-public CODE`
after checking the preview, authorization and consent. The separate CLI uses
`gh` to post that one untrusted report as a **public GitHub issue**, including
the label, algorithm version, SHA-256, PDQ, quality and dimensions. Your
GitHub identity and posting time are public. The bot itself needs **no GitHub
credentials**. The maintainer still independently reviews every admission.

## Signed shadow mode (optional, after the first real release)

Follow the [installation and revocation runbook](https://github.com/KLHA829/scam-image-hashdb/blob/main/docs/OPERATIONS.md)
to obtain a trusted public key and install the signed database separately.
Set these **in addition to** the binary path, independently of collection:

```ini
IMAGE_HASH_MODE=shadow
IMAGE_HASH_STORE=/data/image-hash-store
IMAGE_HASH_PUBKEY=/opt/hashdb/release.pub
```

This authorizes extra WhatsApp attachment downloads for eligible inbound
one-to-one images. No external image lookup or automatic feed sync occurs.
Untrusted, stale, unavailable or globally disabled state yields no positive
signal. The observer checks for store/key changes and expiry before and
after lookup. Its local metric contains only status, snapshot/revision and,
on a match, tier/distance. A match is not sender intent. No prompts, alerts,
review cards or actions are added, including for captionless images.
An active review cooldown suppresses observation. Overlapping queries may
be dropped. Stop shadow matching by unsetting `IMAGE_HASH_MODE` and restarting.

Run `node --max-old-space-size=256 scripts/image-hash-bench.js` on the target
machine for 50 warm synthetic lookups per size. It reports process RSS, not
the memory of the full bot; measure the real deployment separately. No image
files, bridge, user messages or signed data are needed for this benchmark.

## Scope and limits

- Direct images, instant images, the first direct supported template/button
  image header, and JPEG/PNG/WebP image documents only. Never scan a quoted
  preview, sticker, view-once or ephemeral image, group, channel or history
  import. Self-chat collection requests the selected **stored self copy**, not
  a nested quoted payload. Captions are not commands for this feature.
- The 5 MiB encoded limit is checked before download and on the actual in-memory
  writes (with a small encrypted framing allowance). Only one download/decode
  runs at once. The 5 s download and 2 s decode budgets are deliberately
  conservative. The CLI checks magic, container, metadata and dimensions
  (160–4096 pixels per side). Quality below 50 cannot enter the inbox.
- Only the content SHA-256 verified from downloaded bytes is used, never
  a thumbnail or an unverified attachment hint. The isolated process has a
  soft Go memory target, **not** a hard RSS guarantee. Use an OS resource
  limit and measure Pi memory before enabling unattended observation.
- Existing WhatsApp self-chat copies, backups, message protobuf cache and
  authentication state are governed by their own retention policies. This
  feature does not persist newly downloaded image files, nor guarantee
  erasure from device backups. Account partition names are pseudonymous.
