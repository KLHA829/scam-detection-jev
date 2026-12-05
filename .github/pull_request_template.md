## Summary

<!-- What changed and why? Link the issue if applicable: Closes # -->

## High-Risk Areas

`risk:*` labels are applied from changed paths (`.github/labeler.yml`). For `risk:live-handlers`, note what you checked by hand — CI has no real WhatsApp login.

## Verification

- [ ] `npm test`
- [ ] `npm run lint` / `ruff check .`
- [ ] `npm run typecheck`
- [ ] `npm run test:e2e`
- [ ] `verify-scam-bot` drives (list which `bin/drive-*` ran, if any)
- [ ] `node scripts/review-eval.js --mode all --llm dry` (or `--llm live` if prompts/rules changed)

## Notes for Reviewer

<!-- Any edge cases, assumptions, or manual checks needed before merging -->
