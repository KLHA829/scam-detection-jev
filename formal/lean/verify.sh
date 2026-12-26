#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
if ! command -v lake >/dev/null 2>&1 && [ -x "$HOME/.elan/bin/lake" ]; then
  export PATH="$HOME/.elan/bin:$PATH"
fi

lake build
OUT="$(lake env lean CheckAxioms.lean 2>&1)"
printf '%s\n' "$OUT"

if printf '%s\n' "$OUT" | grep -q 'sorryAx'; then
  echo "ERROR: CheckAxioms.lean reported sorryAx" >&2
  exit 1
fi

BAD="$(printf '%s\n' "$OUT" | grep -E "depends on axioms:" | grep -Ev "^'[^']+' depends on axioms: \[(propext|Classical\.choice|Quot\.sound)(, (propext|Classical\.choice|Quot\.sound))*\]$" || true)"
if [ -n "$BAD" ]; then
  echo "ERROR: unexpected axioms detected:" >&2
  printf '%s\n' "$BAD" >&2
  exit 1
fi

COUNT="$(printf '%s\n' "$OUT" | grep -Ec "depends on axioms:|does not depend on any axioms" || true)"
if [ "$COUNT" -lt 62 ]; then
  echo "ERROR: expected at least 62 audited theorems, got $COUNT" >&2
  exit 1
fi
echo "ok: $COUNT Lean 4 theorems verified with standard kernel axioms only"
