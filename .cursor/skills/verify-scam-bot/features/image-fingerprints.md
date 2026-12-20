# Image fingerprints

Both features are off unless configured. No real WhatsApp account or GitHub submission is needed for verification.

## Sub-features

- Owner-selected copies produce only a local untrusted candidate, never a submission.
- Image documents, direct images and supported headers have separate, short-lived eligibility from captions.
- Shadow matching has no review or enforcement capability. Check that a cooldown starting mid-load prevents retrieval, and a cooldown or edit during retrieval prevents reporting.
- A replay cannot renew an existing ticket; concurrent identical deliveries preserve the first image hint. Self aliases share one ticket, not a second download.

## How to get to it (user POV)

See [operator setup](../../../../IMAGE_HASHES.md). Send a permitted image to your own chat, then quote it with `收錄詐騙圖` or `收錄正常圖`. No activation on a forwarded command, media caption or other person's message.

## Driving it with verify-scam-bot

```sh
npm test -- lib/image-candidates.test.js lib/image-shadow.test.js lib/wa-transport/whatsmeow.test.js
(cd wa-bridge && go test -race ./...)
```

To check the real companion binary against an in-memory synthetic PNG, run `TEST_IMAGE_HASH_BIN=/absolute/path/to/hashdb-cli go test -count=1 -run TestBoundedHashSubprocess` inside `wa-bridge`.

## Gotchas

The normal Go test uses a POSIX helper when the companion is not installed.
The offline adapter test mocks the WhatsApp server. Neither covers real media retention or Pi resource limits. Never test with a private screenshot or by opening a real issue.
