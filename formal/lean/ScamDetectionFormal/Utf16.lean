import ScamDetectionFormal.Spans

/-!
# Unbounded Inductive Proofs for UTF-16 Span Conversion

Models `_sanitize_surrogates` (`mask_spans.py:865`) and `_to_utf16_spans`
(`mask_spans.py:872-891`) for arbitrary-length Unicode code-point sequences.
Current `_to_utf16_spans` counts non-BMP code points before each offset with
`bisect_left` over `_NON_BMP`; `utf16Prefix` is the equivalent prefix sum of
UTF-16 widths (non-BMP width 2, BMP and lone surrogates width 1).

Proves:
  1. `sanitizeCodePoint_preserves_width`: replacing lone UTF-16 surrogates
     (`0xD800..0xDFFF`) 1:1 with `U+FFFD` preserves UTF-16 code-unit width (= 1).
  2. `utf16Prefix_strictMono`: the converted offset `prefixes[i]` is strictly
     increasing across arbitrary sequences of BMP (width 1) and supplementary-plane
     (width 2) code points.
  3. `convertSpan_nonEmpty` & `convertSpan_inBounds`: every valid in-bounds
     non-empty code-point span maps to a valid in-bounds non-empty UTF-16 span.
  4. `toUtf16Spans_preserves_disjointSorted`: `_to_utf16_spans` maps any
     in-bounds `DisjointSorted` code-point span list to a `DisjointSorted`
     UTF-16 span list bounded by the total UTF-16 length.
-/

namespace ScamDetectionFormal

/-- Replace lone UTF-16 surrogate code points `0xD800..0xDFFF` with `U+FFFD`,
    matching `mask_spans.py:_sanitize_surrogates`. -/
def sanitizeCodePoint (cp : Nat) : Nat :=
  if 0xD800 ≤ cp ∧ cp ≤ 0xDFFF then 0xFFFD else cp

/-- Number of UTF-16 code units occupied by a Unicode scalar value
    (1 for BMP `≤ 0xFFFF`, 2 for supplementary plane `> 0xFFFF`). -/
def utf16UnitWidth (cp : Nat) : Nat :=
  if cp > 0xFFFF then 2 else 1

theorem utf16UnitWidth_pos (cp : Nat) : 1 ≤ utf16UnitWidth cp := by
  unfold utf16UnitWidth
  split <;> omega

theorem utf16UnitWidth_le_two (cp : Nat) : utf16UnitWidth cp ≤ 2 := by
  unfold utf16UnitWidth
  split <;> omega

/-- Sanitizing a surrogate code point 1:1 with `U+FFFD` preserves UTF-16 code-unit width. -/
theorem sanitizeCodePoint_preserves_width (cp : Nat) :
    utf16UnitWidth (sanitizeCodePoint cp) = utf16UnitWidth cp := by
  unfold sanitizeCodePoint utf16UnitWidth
  by_cases h1 : 0xD800 ≤ cp ∧ cp ≤ 0xDFFF
  · have h2 : ¬ (cp > 0xFFFF) := by omega
    simp [h1, h2]
  · simp [h1]

/-- UTF-16 code-unit offset after the first `i` code points of `cps`
    (matching `start + bisect_left(extra_units, start)` in
    `mask_spans.py:_to_utf16_spans`). -/
def utf16Prefix : List Nat → Nat → Nat
  | [], _ => 0
  | _, 0 => 0
  | cp :: rest, i + 1 => utf16UnitWidth (sanitizeCodePoint cp) + utf16Prefix rest i

/-- Total UTF-16 code-unit length of `cps`. -/
def utf16Total (cps : List Nat) : Nat :=
  utf16Prefix cps cps.length

theorem utf16Prefix_strictMono (cps : List Nat) :
    ∀ i j, i < j → j ≤ cps.length → utf16Prefix cps i < utf16Prefix cps j := by
  induction cps with
  | nil =>
    intro i j hij hj
    simp at hj
    omega
  | cons cp rest ih =>
    intro i j hij hj
    cases i with
    | zero =>
      cases j with
      | zero => omega
      | succ j' =>
        simp only [utf16Prefix]
        have hpos : 1 ≤ utf16UnitWidth (sanitizeCodePoint cp) := utf16UnitWidth_pos _
        omega
    | succ i' =>
      cases j with
      | zero => omega
      | succ j' =>
        simp only [utf16Prefix, List.length_cons] at hj ⊢
        have hsub : utf16Prefix rest i' < utf16Prefix rest j' :=
          ih i' j' (by omega) (by omega)
        omega

theorem utf16Prefix_mono (cps : List Nat) {i j : Nat}
    (hij : i ≤ j) (hj : j ≤ cps.length) :
    utf16Prefix cps i ≤ utf16Prefix cps j := by
  by_cases h : i = j
  · subst h; exact Nat.le_refl _
  · exact Nat.le_of_lt (utf16Prefix_strictMono cps i j (by omega) hj)

theorem utf16Prefix_le_total (cps : List Nat) {i : Nat} (hi : i ≤ cps.length) :
    utf16Prefix cps i ≤ utf16Total cps :=
  utf16Prefix_mono cps hi (Nat.le_refl _)

/-- Convert a code-point span to UTF-16 code-unit coordinates. -/
def convertSpan (cps : List Nat) (s : Span) : Span :=
  { start := utf16Prefix cps s.start, stop := utf16Prefix cps s.stop }

def toUtf16Spans (cps : List Nat) (spans : List Span) : List Span :=
  spans.map (convertSpan cps)

theorem convertSpan_nonEmpty (cps : List Nat) (s : Span)
    (hne : s.start < s.stop) (hb : s.stop ≤ cps.length) :
    (convertSpan cps s).start < (convertSpan cps s).stop :=
  utf16Prefix_strictMono cps s.start s.stop hne hb

theorem convertSpan_inBounds (cps : List Nat) (s : Span)
    (hb : s.stop ≤ cps.length) :
    (convertSpan cps s).stop ≤ utf16Total cps :=
  utf16Prefix_le_total cps hb

/-- Any in-bounds `DisjointSorted` list of code-point spans remains `DisjointSorted`
    after `_to_utf16_spans` conversion for arbitrary Unicode strings. -/
theorem toUtf16Spans_preserves_disjointSorted (cps : List Nat) (spans : List Span)
    (hd : DisjointSorted spans)
    (hb : ∀ s ∈ spans, s.stop ≤ cps.length) :
    DisjointSorted (toUtf16Spans cps spans) := by
  induction spans with
  | nil => trivial
  | cons a tl ih =>
    cases tl with
    | nil =>
      exact convertSpan_nonEmpty cps a hd (hb a (List.Mem.head []))
    | cons b ys =>
      rcases hd with ⟨ha_ne, hab, htail⟩
      have ha_b : a.stop ≤ cps.length := hb a (List.Mem.head (b :: ys))
      have hb_b : b.stop ≤ cps.length := hb b (List.Mem.tail a (List.Mem.head ys))
      have htl_b : ∀ s ∈ b :: ys, s.stop ≤ cps.length :=
        fun s hs => hb s (List.Mem.tail a hs)
      have hb_ne : b.start < b.stop := by
        cases ys with
        | nil => exact htail
        | cons _ _ => exact htail.1
      have hconv_a : (convertSpan cps a).start < (convertSpan cps a).stop :=
        convertSpan_nonEmpty cps a ha_ne ha_b
      have hconv_gap : (convertSpan cps a).stop ≤ (convertSpan cps b).start :=
        utf16Prefix_mono cps hab (by omega)
      exact ⟨hconv_a, hconv_gap, ih htail htl_b⟩

/-- Every span produced by `toUtf16Spans` from in-bounds inputs stays bounded
    by the UTF-16 total code-unit length of the string. -/
theorem toUtf16Spans_inBounds (cps : List Nat) (spans : List Span)
    (hb : ∀ s ∈ spans, s.stop ≤ cps.length) :
    ∀ s ∈ toUtf16Spans cps spans, s.stop ≤ utf16Total cps := by
  intro s hs
  simp only [toUtf16Spans, List.mem_map] at hs
  rcases hs with ⟨orig, horig, rfl⟩
  exact convertSpan_inBounds cps orig (hb orig horig)

end ScamDetectionFormal
