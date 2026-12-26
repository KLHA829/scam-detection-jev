# AGENTS.md invariants

The bot must never auto-block a saved contact. An unsaved contact auto-blocks **only** on a current-message URL in `data/malicious-hosts.json`. Lookalike heuristics require AI confirmation and do not auto-block; short links go directly to masked AI review. Models do not auto-block. **Live** inbound is link heuristics then mask→LLM.

## Sub-features

- `saved-alert-only` requires manual review instead of auto-archive or auto-block for saved contacts.
- `first-contact-warning` checks that a confident context verdict held by the first-message guard gives the owner independent verification advice without an archive, block, decision poll or cooldown. The separate pitch-label rule still applies when `PITCH_LABEL_ENABLED=true` (default `false`).
- `warnings while the optional explanation is pending` covers local advice and recorded controls before optional model work, no automatic forwarding, and suppression of unsafe, failed or late explanations in both modes.
- `lookalike-no-block` lookalike heuristics do not pass `blockEligibility`.
- `malicious-host-block` blocks unsaved contacts when `heuristic.id === 'malicious_host'`.
- `context-archive-only` context model `block` archives only; no `blockContact`.
- `pitch-label-only` with `PITCH_LABEL_ENABLED=true` (default `false`) context model `pitch: true` without an archive renames an unsaved sender to `（可疑推銷）` without archive or block, keeps a saved contact's name, and only a name the bot recorded for that number counts as unsaved; a user-saved contact with the same text stays protected and an edit during pacing writes nothing (`keeps a contact the user saved under the label name protected from a listed-URL block`, `does not write the label when the pitch is edited during rename pacing`, `labels an unsaved pitch sender, and the label does not shield a later scam` in `lib/wa-handlers.test.js`, `keeps the name of a contact the user saved` in `lib/wa-actions.test.js`); `drive-agents-invariants` checks both TAP results. By default it does not label or clear while still warning on a held first-contact pitch (`does not label or clear by default, while still warning on a held first-contact pitch` in `lib/context-llm.test.js`, also checked by the drive).
- `fail-closed-unknown` keeps `applyBlockPolicy` fail-closed and fails closed on LLM `unknown`/failure in `processIncomingMessage`; no archive and no block.

## How to get to it (user POV)

- Live session: a suspicious message from a saved contact only opens a review card. An unsaved stranger with a **listed** URL is blocked and renamed in automatic mode only after masked AI confirmation (not before setup or in guided/paused mode). A lookalike without a list entry archives an unsaved chat only if masked AI confirms the scam. AI verdicts do not auto-block.
- Smoke path: `node --test lib/agents-invariants.test.js` exercises `blockEligibility`, `applyBlockPolicy`, and `processIncomingMessage` with the in-process stub client. No WhatsApp session and no HTTP stub worker are required.

## Driving it with verify-scam-bot

Preconditions:

- Repo root is the working directory.
- `npm ci` has been run if you will run the full suite afterward.
- Unset `BLOCK_ENABLED`, `HEURISTIC_ENABLED`, `OPERATOR_MODE`, `CONTEXT_LLM_ENABLED`, and `LLM_REVIEW_ENABLED`.
- The HTTP stub is not required for this feature.

- **Scripted proof.** Run `.cursor/skills/verify-scam-bot/bin/drive-agents-invariants`. Exit code `0`. `summary.json` has `"proved": true`. `node-test.txt` contains `# fail 0` and an `ok` line for every invariant test named in that script.

- **Manual subset.** From the repo root, with toggle env vars unset:

```bash
node --test --test-reporter tap lib/agents-invariants.test.js
```

Exit code `0`. TAP shows passing tests under the `AGENTS.md invariants` suites.

- **Proof.** Save TAP to `.cursor/skills/verify-scam-bot/evidence/<UTC-stamp>-agents-md-invariants/node-test.txt`. The file contains `ok` for `invariant: blockEligibility stays null without a malicious_host match` and for `invariant: unsaved malicious_host on the current message may block`.

## Gotchas

- `BLOCK_ENABLED=false` (off values: `0`, `false`, `off`, `no`, `disabled`; `lib/env-flag.js`) keeps archive-only even when a malicious-host match would otherwise block; that toggle is not the default invariant path.
- Context-model tests stub the chat API with `fetchImpl`; they expect archive-only on `block` answers.
- Phrase tropes (驗證碼, 轉數快, and similar) are out of scope here; they are not hard-archive gates — judgment is link heuristics and mask→LLM.
