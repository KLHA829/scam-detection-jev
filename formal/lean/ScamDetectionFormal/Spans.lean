/-!
# Unbounded Inductive Proofs for PII Span Merging

Models `mergeSpans` (`lib/pii-xxx.js`) and `merge_mask_spans` (`mask_spans.py`)
in Lean 4 and proves for arbitrary-length span lists and arbitrary natural-number
coordinates:
  1. `mergeSpans_disjointSorted`: output is sorted, strictly non-overlapping,
     and every span is non-empty (`start < stop`).
  2. `mergeSpans_inBounds`: output preserves any upper bound `stop ≤ n`.
  3. `mergeSpans_covers_iff`: exact pointwise union preservation — every index `x`
     is masked after merging iff it was covered by some non-empty input span.
  4. `mergeSpans_idempotent`: `mergeSpans (mergeSpans spans) = mergeSpans spans`.
-/

namespace ScamDetectionFormal

structure Span where
  start : Nat
  stop : Nat
  deriving DecidableEq, Repr

namespace Span

def nonEmpty (s : Span) : Prop := s.start < s.stop

def covers (s : Span) (x : Nat) : Prop := s.start ≤ x ∧ x < s.stop

end Span

/-- Whether an index `x` falls inside at least one span in `xs`. -/
def ListCovers (xs : List Span) (x : Nat) : Prop :=
  ∃ s ∈ xs, s.covers x

/-- Order key matching `lib/pii-xxx.js:89` and `mask_spans.py:268`:
    ascending `start`, tie-broken by descending `stop`. -/
def spanLe (a b : Span) : Bool :=
  decide (a.start < b.start ∨ (a.start = b.start ∧ b.stop ≤ a.stop))

def insertSorted (s : Span) : List Span → List Span
  | [] => [s]
  | x :: xs => if spanLe s x then s :: x :: xs else x :: insertSorted s xs

def sortSpans : List Span → List Span
  | [] => []
  | x :: xs => insertSorted x (sortSpans xs)

def filterNonEmpty (xs : List Span) : List Span :=
  xs.filter (fun s => decide (s.start < s.stop))

/-- Single forward pass over a `start`-sorted list merging any overlapping spans
    (`next.start < cur.stop`), matching `lib/pii-xxx.js:91-104` and `mask_spans.py:281-296`. -/
def mergeStep (cur : Span) : List Span → List Span
  | [] => [cur]
  | next :: rest =>
    if next.start < cur.stop then
      mergeStep { start := cur.start, stop := max cur.stop next.stop } rest
    else
      cur :: mergeStep next rest

def mergeSorted : List Span → List Span
  | [] => []
  | x :: xs => mergeStep x xs

def mergeSpans (spans : List Span) : List Span :=
  mergeSorted (sortSpans (filterNonEmpty spans))

/-- Weakly increasing start coordinates. -/
def StartSorted : List Span → Prop
  | [] => True
  | [_] => True
  | a :: b :: rest => a.start ≤ b.start ∧ StartSorted (b :: rest)

/-- Output contract: every span is non-empty and consecutive spans are sorted
    and strictly non-overlapping (`a.stop ≤ b.start`). -/
def DisjointSorted : List Span → Prop
  | [] => True
  | [a] => a.start < a.stop
  | a :: b :: rest => a.start < a.stop ∧ a.stop ≤ b.start ∧ DisjointSorted (b :: rest)

/-! ### Helper lemmas for filtering and sorting -/

theorem mem_filterNonEmpty {s : Span} {xs : List Span} :
    s ∈ filterNonEmpty xs ↔ s ∈ xs ∧ s.start < s.stop := by
  simp [filterNonEmpty]

theorem spanLe_start_le {a b : Span} (h : spanLe a b = true) : a.start ≤ b.start := by
  simp [spanLe] at h
  omega

theorem spanLe_false_start_le {a b : Span} (h : spanLe a b = false) : b.start ≤ a.start := by
  simp [spanLe] at h
  omega

theorem mem_insertSorted {y s : Span} {xs : List Span} :
    y ∈ insertSorted s xs ↔ y = s ∨ y ∈ xs := by
  induction xs with
  | nil => simp [insertSorted]
  | cons x tl ih =>
    unfold insertSorted
    split
    · simp
    · simp [ih, or_left_comm]

theorem mem_sortSpans {y : Span} {xs : List Span} :
    y ∈ sortSpans xs ↔ y ∈ xs := by
  induction xs with
  | nil => simp [sortSpans]
  | cons x tl ih =>
    simp [sortSpans, mem_insertSorted, ih]

theorem insertSorted_startSorted {s : Span} {xs : List Span} (h : StartSorted xs) :
    StartSorted (insertSorted s xs) := by
  induction xs with
  | nil => trivial
  | cons x tl ih =>
    unfold insertSorted
    cases hle : spanLe s x
    · simp only [Bool.false_eq_true, ↓reduceIte]
      have hxs : x.start ≤ s.start := spanLe_false_start_le hle
      cases tl with
      | nil =>
        simp [insertSorted, StartSorted, hxs]
      | cons y ys =>
        rcases h with ⟨hxy, htail⟩
        have hrec := ih htail
        unfold insertSorted at hrec ⊢
        cases hsy : spanLe s y <;> simp only [hsy, Bool.false_eq_true, ↓reduceIte] at hrec ⊢
        · exact ⟨hxy, hrec⟩
        · exact ⟨hxs, hrec⟩
    · simp only [↓reduceIte]
      exact ⟨spanLe_start_le hle, h⟩

theorem sortSpans_startSorted (xs : List Span) : StartSorted (sortSpans xs) := by
  induction xs with
  | nil => trivial
  | cons x tl ih => exact insertSorted_startSorted ih

theorem startSorted_tail {a : Span} {xs : List Span} (h : StartSorted (a :: xs)) :
    StartSorted xs := by
  cases xs with
  | nil => trivial
  | cons _ _ => exact h.2

theorem startSorted_head_le_mem {a : Span} {xs : List Span} (h : StartSorted (a :: xs)) :
    ∀ s ∈ xs, a.start ≤ s.start := by
  induction xs generalizing a with
  | nil => intro s hs; cases hs
  | cons b tl ih =>
    intro s hs
    rcases h with ⟨hab, htail⟩
    cases hs with
    | head => exact hab
    | tail _ hmem =>
      have hbs := ih htail s hmem
      omega

theorem startSorted_replace_head {a b : Span} {xs : List Span}
    (hle : b.start ≤ a.start) (h : StartSorted (a :: xs)) :
    StartSorted (b :: xs) := by
  cases xs with
  | nil => trivial
  | cons c tl =>
    rcases h with ⟨hac, htail⟩
    exact ⟨Nat.le_trans hle hac, htail⟩

/-! ### Structural invariants of `mergeStep` and `mergeSpans` -/

theorem mergeStep_head_start (cur : Span) (rest : List Span) :
    ∃ h tl, mergeStep cur rest = h :: tl ∧ h.start = cur.start := by
  induction rest generalizing cur with
  | nil => exact ⟨cur, [], rfl, rfl⟩
  | cons next tl ih =>
    unfold mergeStep
    split
    · rcases ih { start := cur.start, stop := max cur.stop next.stop } with ⟨h, tail, heq, hst⟩
      exact ⟨h, tail, heq, hst⟩
    · exact ⟨cur, mergeStep next tl, rfl, rfl⟩

theorem mergeStep_disjointSorted (cur : Span) (rest : List Span)
    (hcur : cur.start < cur.stop)
    (hrest : ∀ s ∈ rest, s.start < s.stop)
    (hsort : StartSorted (cur :: rest)) :
    DisjointSorted (mergeStep cur rest) := by
  induction rest generalizing cur with
  | nil =>
    simpa [mergeStep, DisjointSorted] using hcur
  | cons next tl ih =>
    unfold mergeStep
    have hnext : next.start < next.stop := hrest next (List.Mem.head tl)
    have htl_ne : ∀ s ∈ tl, s.start < s.stop := fun s hs => hrest s (List.Mem.tail next hs)
    rcases hsort with ⟨hle, hsort_next⟩
    split
    · rename_i hov
      let merged : Span := { start := cur.start, stop := max cur.stop next.stop }
      have hmerged_ne : merged.start < merged.stop := by
        show cur.start < max cur.stop next.stop
        omega
      have hmerged_sort : StartSorted (merged :: tl) :=
        startSorted_replace_head hle hsort_next
      exact ih merged hmerged_ne htl_ne hmerged_sort
    · rename_i hdisj
      have hstop_le : cur.stop ≤ next.start := by omega
      have hrec : DisjointSorted (mergeStep next tl) := ih next hnext htl_ne hsort_next
      rcases mergeStep_head_start next tl with ⟨hd, tail, heq, hhd_start⟩
      rw [heq] at hrec ⊢
      exact ⟨hcur, by omega, hrec⟩

/-- Theorem 1: For any list of spans of arbitrary length, `mergeSpans` produces a
    sorted, strictly non-overlapping list of non-empty spans. -/
theorem mergeSpans_disjointSorted (spans : List Span) :
    DisjointSorted (mergeSpans spans) := by
  unfold mergeSpans
  have hsort : StartSorted (sortSpans (filterNonEmpty spans)) :=
    sortSpans_startSorted (filterNonEmpty spans)
  have hne : ∀ s ∈ sortSpans (filterNonEmpty spans), s.start < s.stop := by
    intro s hs
    rw [mem_sortSpans, mem_filterNonEmpty] at hs
    exact hs.2
  cases hlist : sortSpans (filterNonEmpty spans) with
  | nil => trivial
  | cons hd tl =>
    rw [hlist] at hsort hne
    exact mergeStep_disjointSorted hd tl (hne hd (List.Mem.head tl))
      (fun s hs => hne s (List.Mem.tail hd hs)) hsort

/-! ### Bound preservation -/

theorem mergeStep_inBounds (n : Nat) (cur : Span) (rest : List Span)
    (hcur : cur.stop ≤ n)
    (hrest : ∀ s ∈ rest, s.stop ≤ n) :
    ∀ s ∈ mergeStep cur rest, s.stop ≤ n := by
  induction rest generalizing cur with
  | nil =>
    intro s hs
    simp [mergeStep] at hs
    subst hs
    exact hcur
  | cons next tl ih =>
    unfold mergeStep
    have hnext : next.stop ≤ n := hrest next (List.Mem.head tl)
    have htl : ∀ s ∈ tl, s.stop ≤ n := fun s hs => hrest s (List.Mem.tail next hs)
    split
    · have hmax : ({ start := cur.start, stop := max cur.stop next.stop } : Span).stop ≤ n := by
        show max cur.stop next.stop ≤ n
        omega
      exact ih { start := cur.start, stop := max cur.stop next.stop } hmax htl
    · intro s hs
      cases hs with
      | head => exact hcur
      | tail _ hmem => exact ih next hnext htl s hmem

/-- Theorem 2: If every non-empty input span is bounded by `n`, then every merged
    output span is bounded by `n`. -/
theorem mergeSpans_inBounds (n : Nat) (spans : List Span)
    (hb : ∀ s ∈ spans, s.start < s.stop → s.stop ≤ n) :
    ∀ s ∈ mergeSpans spans, s.stop ≤ n := by
  unfold mergeSpans
  have hall : ∀ s ∈ sortSpans (filterNonEmpty spans), s.stop ≤ n := by
    intro s hs
    rw [mem_sortSpans, mem_filterNonEmpty] at hs
    exact hb s hs.1 hs.2
  cases hlist : sortSpans (filterNonEmpty spans) with
  | nil => intro s hs; cases hs
  | cons hd tl =>
    rw [hlist] at hall
    exact mergeStep_inBounds n hd tl (hall hd (List.Mem.head tl))
      (fun s hs => hall s (List.Mem.tail hd hs))

/-! ### Exact pointwise union preservation -/

theorem listCovers_cons {a : Span} {xs : List Span} {x : Nat} :
    ListCovers (a :: xs) x ↔ a.covers x ∨ ListCovers xs x := by
  constructor
  · rintro ⟨s, hs, hcov⟩
    cases hs with
    | head => exact Or.inl hcov
    | tail _ hmem => exact Or.inr ⟨s, hmem, hcov⟩
  · rintro (hcov | ⟨s, hmem, hcov⟩)
    · exact ⟨a, List.Mem.head xs, hcov⟩
    · exact ⟨s, List.Mem.tail a hmem, hcov⟩

theorem mergeStep_covers_iff (cur : Span) (rest : List Span) (x : Nat)
    (hsort : StartSorted (cur :: rest)) :
    ListCovers (mergeStep cur rest) x ↔ cur.covers x ∨ ListCovers rest x := by
  induction rest generalizing cur with
  | nil =>
    simp [mergeStep, ListCovers]
  | cons next tl ih =>
    unfold mergeStep
    rcases hsort with ⟨hle, hsort_next⟩
    split
    · rename_i hov
      let merged : Span := { start := cur.start, stop := max cur.stop next.stop }
      have hmerged_sort : StartSorted (merged :: tl) :=
        startSorted_replace_head hle hsort_next
      rw [ih merged hmerged_sort, listCovers_cons]
      have hcov_merged : merged.covers x ↔ cur.covers x ∨ next.covers x := by
        simp only [merged, Span.covers]
        omega
      rw [hcov_merged, or_assoc]
    · rw [listCovers_cons, ih next hsort_next, listCovers_cons]

/-- Theorem 3: For arbitrary-length span lists and EVERY position `x : Nat`,
    `x` is covered by `mergeSpans spans` iff `x` is covered by some valid
    non-empty input span in `spans` (zero PII leakage, zero over-masking). -/
theorem mergeSpans_covers_iff (spans : List Span) (x : Nat) :
    ListCovers (mergeSpans spans) x ↔ ListCovers (filterNonEmpty spans) x := by
  unfold mergeSpans
  have hsort_cov :
      ListCovers (sortSpans (filterNonEmpty spans)) x ↔
      ListCovers (filterNonEmpty spans) x := by
    constructor <;> rintro ⟨s, hs, hcov⟩
    · exact ⟨s, (mem_sortSpans.mp hs), hcov⟩
    · exact ⟨s, (mem_sortSpans.mpr hs), hcov⟩
  rw [← hsort_cov]
  have hsort : StartSorted (sortSpans (filterNonEmpty spans)) :=
    sortSpans_startSorted (filterNonEmpty spans)
  cases hlist : sortSpans (filterNonEmpty spans) with
  | nil =>
    simp [mergeSorted, ListCovers]
  | cons hd tl =>
    rw [hlist] at hsort
    rw [mergeSorted, mergeStep_covers_iff hd tl x hsort, listCovers_cons]

/-! ### Unbounded idempotence -/

theorem filterNonEmpty_of_disjointSorted {xs : List Span} (h : DisjointSorted xs) :
    filterNonEmpty xs = xs := by
  induction xs with
  | nil => rfl
  | cons a tl ih =>
    cases tl with
    | nil =>
      have ha : a.start < a.stop := h
      simp [filterNonEmpty, ha]
    | cons b ys =>
      rcases h with ⟨ha, _, htail⟩
      have hrec := ih htail
      unfold filterNonEmpty at hrec ⊢
      simp [ha, hrec]

theorem sortSpans_of_disjointSorted {xs : List Span} (h : DisjointSorted xs) :
    sortSpans xs = xs := by
  induction xs with
  | nil => rfl
  | cons a tl ih =>
    cases tl with
    | nil => rfl
    | cons b ys =>
      rcases h with ⟨ha, hab, htail⟩
      have hrec := ih htail
      have hlt : a.start < b.start := by omega
      have hle : spanLe a b = true := by
        unfold spanLe
        simp only [decide_eq_true_eq]
        exact Or.inl hlt
      change insertSorted a (sortSpans (b :: ys)) = a :: b :: ys
      rw [hrec]
      simp only [insertSorted, hle, ↓reduceIte]

theorem mergeSorted_of_disjointSorted {xs : List Span} (h : DisjointSorted xs) :
    mergeSorted xs = xs := by
  cases xs with
  | nil => rfl
  | cons a tl =>
    simp only [mergeSorted]
    induction tl generalizing a with
    | nil => rfl
    | cons b ys ih =>
      rcases h with ⟨_, hab, htail⟩
      have hnot : ¬ (b.start < a.stop) := by omega
      simp [mergeStep, hnot, ih b htail]

/-- Theorem 4: Merging an already-merged span list is an exact identity. -/
theorem mergeSpans_idempotent (spans : List Span) :
    mergeSpans (mergeSpans spans) = mergeSpans spans := by
  have hd : DisjointSorted (mergeSpans spans) := mergeSpans_disjointSorted spans
  change mergeSorted (sortSpans (filterNonEmpty (mergeSpans spans))) = mergeSpans spans
  rw [filterNonEmpty_of_disjointSorted hd,
      sortSpans_of_disjointSorted hd,
      mergeSorted_of_disjointSorted hd]

end ScamDetectionFormal
