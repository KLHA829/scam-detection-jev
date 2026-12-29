---
name: verify-formal-invariants
description: "Run and interpret the Lean 4 machine-checked proofs in formal/lean/ for the scam-detection-jev inbound decision policy, PII span merging, and UTF-16 span conversion. Use after changing lib/pipeline/handle-incoming.js, lib/core/block-policy.js, lib/pipeline/context-llm.js, lib/pipeline/llm-review.js, lib/pipeline/link-rules.js, lib/core/pii-xxx.js, or mask_spans.py span/decision logic, or when checking saved/unknown contact protection, paused/guided/holdBlock/userRestoredDegraded/canAutoWrite deferral, pitch-label opt-in, curated malicious-host auto-block, fail-closed confidence, or PII span invariants."
---

# Verify formal invariants (Lean 4.16.0)

The proofs in `formal/lean/` are a hand check of the live decision policy and
masking helpers against every input in their stated scope. They are **not** a
Python/JS parser and do not run the bot. They are exhaustive for the modeled
functions: arbitrary-length span lists and Unicode code-point sequences, and
every combination of the modeled policy fields (including arbitrary `Int`
confidence values, in-range or not).

- **Sync commit:** `04d4f8a` (verified zero logic changes in modeled policy/span/UTF-16 functions since `647b836`; `d44cb5e` moved the JS files into the 5-layer `lib/` layout and `b81c79e` changed only prompt/semantic-mask text outside the policy model).
- **Toolchain:** `formal/lean/lean-toolchain` pins `leanprover/lean4:v4.16.0`, zero external package dependencies, zero `sorry`.
- **Kernel axiom audit:** `formal/lean/CheckAxioms.lean` prints axioms for every one of the 62 top-level theorems (public safety theorems and helper lemmas). A clean run uses only Lean's standard kernel axioms (`propext`, `Quot.sound`, and `Classical.choice` where classical list lemmas use it); `sorryAx` or any custom axiom is a failure.

## Rerun

One command from the repo root (automatically prepends `$HOME/.elan/bin` when `lake` is not on `PATH` — do **not** run bare `lake build` or `lake env lean` directly):

```bash
formal/lean/verify.sh
```

Exit 0 means every proof compiled, `CheckAxioms.lean` audited all 62+ theorems, and no `sorryAx` or custom axiom appeared (the script exits non-zero on `sorryAx` or unexpected axioms). The whole check is small and should stay part of review after any covered file changes.

To prove the check can still fail, temporarily remove a guard in
`formal/lean/ScamDetectionFormal/Policy.lean` (for example remove `&& !inp.paused`
from `mayChangeContact`), run `formal/lean/verify.sh`, confirm Lean rejects the relevant
theorem, and revert immediately. Never weaken a theorem to make a changed product
behavior pass.

## Coverage record at `04d4f8a`

| Module / synchronized code | Functions / branches modeled | What is proved (plain English) |
|---|---|---|
| `formal/lean/ScamDetectionFormal/Policy.lean` · `lib/pipeline/handle-incoming.js` (`runIncomingMessage`, `isFirstContact`, `executeWhatsAppWrite`, `executeContactLabel`, `executeClearContactLabel`, `mayChangeContact`, `mustDefer`, `liveState`), `lib/core/block-policy.js` (`blockEnabled`, `pitchLabelEnabled`, `savedContactStatus`, `blockEligibility`, `applyBlockPolicy`), `lib/pipeline/context-llm.js` (`contextMeetsMinConfidence`, `clearsPitchLabel`, `applyContextLlmDecision`), `lib/pipeline/llm-review.js` (`isValidConfidence`, `llmMeetsMinConfidence`, `mergeLlmDecision`), `lib/pipeline/link-rules.js` (`isCuratedMaliciousHit`) | `PolicyInput` carries `savedContact`, review mode/trigger/okness, context/single verdict fields, scaled `confidence`/`minConfidence`/`scale`, `strong`, `pitch`, `firstContact`, `heuristicHit`/`heuristicId`, `blockEnabled`, `holdBlock`, `userRestored`, `userRestoredDegraded`, `paused`, `pitchLabelEnabled`, `canAutoWrite`, `operatorMode`, `labelledByBot`. `evaluatePolicy` mirrors `modelSavedContact` (degraded or restored non-curated), context/single archive confirmation with first-contact strong gate and curated-host exemption, context `pitch: true` labeling, `applyBlockPolicy` (malicious URL host only; email host never blocks), pitch opt-in filter, `holdBlock` downgrade to archive + `heldBlock`, label-write deferral, clear-label guard, cooldown flag, and `warnFirstContact`. | 16 safety theorems listed below; helper characterization lemmas are also kernel-checked. |
| `formal/lean/ScamDetectionFormal/Spans.lean` · `lib/core/pii-xxx.js:85-106` (`mergeSpans`), `mask_spans.py:268-296` (`merge_mask_spans`) | Filter non-empty spans, sort by start ascending / end descending, forward merge while `next.start < cur.end`, label/replacement metadata ignored by the structural proofs. | `mergeSpans_disjointSorted` (output sorted, strictly non-overlapping, non-empty), `mergeSpans_inBounds` (stops stay `≤ n`), `mergeSpans_covers_iff` (every position covered after merge iff covered by a non-empty input span: no PII leak, no over-masking), `mergeSpans_idempotent` (merging already-merged spans is a no-op). |
| `formal/lean/ScamDetectionFormal/Utf16.lean` · `mask_spans.py:865-870` (`_sanitize_surrogates`), `mask_spans.py:872-891` (`_to_utf16_spans`) | `_sanitize_surrogates` replaces lone surrogates `0xD800..0xDFFF` with `U+FFFD` 1:1; current `_to_utf16_spans` adds one extra UTF-16 unit per non-BMP (`> 0xFFFF`) code point before each offset via `_NON_BMP` + `bisect_left`. The model uses the equivalent prefix sum of UTF-16 widths (BMP/lone surrogate = 1, supplementary = 2). `_utf16_units` from older code is no longer present. | `sanitizeCodePoint_preserves_width` (sanitizing never shifts UTF-16 offsets), `utf16Prefix_strictMono` / `utf16Prefix_mono` / `utf16Prefix_le_total`, `convertSpan_nonEmpty` / `convertSpan_inBounds`, `toUtf16Spans_preserves_disjointSorted` (span order/disjointness preserved), `toUtf16Spans_inBounds` (UTF-16 offsets stay within string length). Invalid-span filtering (`start < 0`, `end > limit`, `end <= start`) is a precondition assumption: proofs cover in-bounds non-empty spans. |

### Policy properties and the harm each guards

1. `saved_or_unknown_never_autoWrite` — a saved contact or unknown saved status never gets an automatic archive/block; false-blocking family or an unknown sender is the worst failure.
2. `saved_or_unknown_never_block` — saved/unknown senders are never placed on the WhatsApp block path.
3. `saved_or_unknown_never_label_or_clear` — saved/unknown senders are never renamed `（可疑推銷）` or have a label cleared.
4. `paused_never_autoWrite_or_label_or_clear` — the emergency pause brake stops archive/block writes, label writes, and clear-label writes. The recommendation `action` may still be computed for the review card; `autoWrite`/`labelled`/`clearLabel` are the effective writes and are all false.
5. `userRestoredDegraded_never_autoWrite_or_label_or_clear` — a corrupt/unreadable restored-chat registry fails safe: no automatic write, label, or clear.
6. `autoBlock_iff` — exact characterization of `action = block`: unsaved sender + curated malicious **URL** host (`malicious_host`, not email) + `blockEnabled` + `holdBlock = false` + AI-confirmed archive (`reviewConfirmsArchive`); prevents drift in the only auto-block path.
7. `model_never_blocks_without_curated_host` — an LLM, lookalike, short link, threat-feed hit, or email host can never auto-block without a current-message curated malicious URL host.
8. `fail_closed_on_untriggered_or_error` — disabled/cooldown/empty/failed/mask-failed review produces `ignore`, no defer/auto-write/label/clear/cooldown; outages cannot trigger action.
9. `fail_closed_on_invalid_or_low_confidence` — negative, above-1 (`> scale`), or below-threshold confidence never archives, blocks, or labels/clears; malformed model confidence fails closed.
10. `pitch_label_requires_opt_in_and_unsaved_auto_unpaused` — an effective pitch label requires `PITCH_LABEL_ENABLED=true`, an unsaved sender, automatic mode, paused=false, holdBlock=false, non-degraded restored state, and `canAutoWrite=true`; prevents accidental renaming and default-on behavior.
11. `guided_mode_never_autoWrite` — guided / pre-setup mode waits for operator approval instead of automatically writing.
12. `user_restored_defers_non_curated` — ordinary non-curated verdicts on a user-restored chat defer to the review card instead of auto-writing.
13. `user_restored_curated_unsaved_auto_writes` — in automatic/unpaused/unheld/non-degraded mode, a curated review hit on an unsaved restored chat clears only the restored-chat deferral and executes the write.
14. `pitch_never_archives_or_blocks_alone` — a `no_action` / pitch-only context verdict cannot archive or block; at most it labels when opt-in permits.
15. `hold_block_never_blocks` — while `holdBlock` is set, an auto-block candidate is downgraded to archive and never calls the block action.
16. `first_contact_unsaved_guard` — an unsaved sender's first message without `strong: true` and without a curated review hit cannot archive or block in context mode; it can at most warn (and optionally label).

## Bounds, assumptions, and out of scope

- **Unbounded within the model:** span lists and code-point strings have arbitrary length; natural-number span coordinates are unbounded; policy confidence is an arbitrary-precision `Int` with valid `scale > 0`, `0 ≤ minConfidence ≤ scale`.
- **Single-step policy model:** one `evaluatePolicy` call represents one message decision with live state read once. The production handler re-reads `liveState()` before each write and checks `isCurrent()`; the model does not cover two live reads separated by an `await`, stale edits, action pacing, or async cancellation races.
- **Assumed encoded in inputs:** `savedContact` already reflects `savedContactStatus` / bot-label tracking; `canAutoWrite` is the page/write capability boolean; `labelledByBot` is the bot-contact-name check; `isCuratedReviewHit` is already computed from the current message. `isCuratedReviewHit` includes `malicious_email_host` for the first-contact/restored gates, while `isBlockHost` is `malicious_host` only for auto-block.
- **Not modeled:** prompt construction, mask-vs-LLM transport, JSON/LLM parsing details, persistence/durability, operator command parsing, review-queue polling, cooldown storage and expiry, `find_mask_spans` regex accuracy, normalization/surrogate-sanitization of entire strings beyond width/offset conversion, and WhatsApp transport/rate limits. Passing here does not prove PII recall, model behavior in the wild, or live WhatsApp safety end to end.

## Real bug vs modeling error

Read the failing theorem name, then compare the changed production branch to the corresponding function in the coverage table.

- **Real bug** — the production branch still intends the invariant, but a changed guard/condition lets a counterexample through. Example: removing `savedContact === false` from `mayChangeContact` or `savedContact !== false` from `blockEligibility` makes `saved_or_unknown_never_*` fail; removing `!paused` makes `paused_never_autoWrite_or_label_or_clear` fail; adding a new block path for LLM verdicts makes `autoBlock_iff` / `model_never_blocks_without_curated_host` fail. Report the counterexample in code terms (which field values select the bad branch) and fix product code unless the change was explicitly intended.
- **Modeling error** — the production code gained an intentional new condition/state or renamed a branch, so the proof fails because `PolicyInput` / `evaluatePolicy` (or `Spans` / `Utf16` definitions) no longer match the code 1-for-1. Update the model definition and proof to the new behavior while keeping the safety theorem statement; do not weaken or delete a safety property to get green. Re-run the one command and inspect the axiom audit.
- If the check passes, that only covers the code at the sync commit. Any diff after `04d4f8a` in the covered files means re-run and re-audit correspondence.

## Updating the sync commit

Only move the sync commit forward after confirming every changed branch in the
covered files is represented in `formal/lean/ScamDetectionFormal/*.lean`:

1. Run `git diff 04d4f8a..HEAD -- lib/pipeline/handle-incoming.js lib/core/block-policy.js lib/pipeline/context-llm.js lib/pipeline/llm-review.js lib/pipeline/link-rules.js lib/core/pii-xxx.js mask_spans.py` and read every changed line in the functions from the coverage table.
2. Update `Policy.lean`, `Spans.lean`, and/or `Utf16.lean` for any new guard/state/condition; add or strengthen a theorem if a new safety guarantee appears.
3. Run `formal/lean/verify.sh`. Confirm exit 0, no `sorryAx`, no custom axioms, and every top-level theorem (including new ones) is printed by `CheckAxioms.lean`.
4. Update the sync commit and coverage record in this skill and `formal/lean/README.md` to the confirmed commit. Never bump the commit merely because tests pass; bump only after step 1's correspondence check.

Longer term drift maintenance uses the global pstack `/maintain-formal-verification-skill`
workflow (when installed in the agent host) when the verification falls out of step with later changes.
