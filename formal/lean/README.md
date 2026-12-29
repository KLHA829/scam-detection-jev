# Lean 4 Machine-Checked Proofs

Self-contained Lean 4 (`v4.16.0`, zero external package dependencies, zero `sorry`s)
formalization proving **unbounded** properties of the bot's core algorithms and
inbound decision policy. Synced to `main` commit `04d4f8a`.

## Modules

| Module | Production code modeled | Proved theorems |
|---|---|---|
| [`ScamDetectionFormal/Spans.lean`](./ScamDetectionFormal/Spans.lean) | `lib/core/pii-xxx.js` (`mergeSpans`), `mask_spans.py` (`merge_mask_spans`) | `mergeSpans_disjointSorted`, `mergeSpans_inBounds`, `mergeSpans_covers_iff` (exact pointwise union preservation), `mergeSpans_idempotent` |
| [`ScamDetectionFormal/Utf16.lean`](./ScamDetectionFormal/Utf16.lean) | `mask_spans.py` (`_sanitize_surrogates`, `_to_utf16_spans`) | `sanitizeCodePoint_preserves_width`, `utf16Prefix_strictMono`, `convertSpan_nonEmpty`, `convertSpan_inBounds`, `toUtf16Spans_preserves_disjointSorted`, `toUtf16Spans_inBounds` |
| [`ScamDetectionFormal/Policy.lean`](./ScamDetectionFormal/Policy.lean) | `lib/pipeline/handle-incoming.js`, `lib/core/block-policy.js`, `lib/pipeline/context-llm.js`, `lib/pipeline/llm-review.js`, `lib/pipeline/link-rules.js` | Safety theorems over integer-scaled confidence and `main` at `04d4f8a` fields (`paused`, `userRestoredDegraded`, `canAutoWrite`, `pitchLabelEnabled`, `holdBlock`, `labelledByBot`), including `saved_or_unknown_never_autoWrite`, `paused_never_autoWrite_or_label_or_clear`, `autoBlock_iff`, `model_never_blocks_without_curated_host`, `fail_closed_on_untriggered_or_error`, `pitch_label_requires_opt_in_and_unsaved_auto_unpaused`, `guided_mode_never_autoWrite`, `hold_block_never_blocks`, `first_contact_unsaved_guard`, `user_restored_defers_non_curated`, `user_restored_curated_unsaved_auto_writes` |

## Running locally

With Lean 4 (`elan`) installed, run the single script from the repo root (it automatically adds `$HOME/.elan/bin` when `lake` is not on `PATH` and runs both `lake build` and `CheckAxioms.lean`):

```bash
formal/lean/verify.sh
```

`CheckAxioms.lean` prints the kernel axioms of every top-level theorem; neither
`sorryAx` nor any custom axiom may appear.
