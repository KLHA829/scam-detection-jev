/-!
# Machine-Checked Proofs for the Inbound Scam-Detection Decision Policy

Pure Lean 4 specification of the current `main` inbound decision policy
(`lib/pipeline/handle-incoming.js`, `lib/core/block-policy.js`, `lib/pipeline/context-llm.js`,
`lib/pipeline/llm-review.js`) over arbitrary-precision integer-scaled confidence values
`(confidence, minConfidence, scale : Int)` with `scale > 0`, `0 ≤ minConfidence ≤ scale`,
and arbitrary `confidence : Int` (including out-of-range values `< 0` or `> scale`).

The model tracks the operator safety controls on current `main`: `paused` emergency
brake, `userRestoredDegraded` (unreadable restored-chat registry), `canAutoWrite`,
`pitchLabelEnabled` opt-in, `holdBlock`, `userRestored`, `operatorMode`, and
`savedContact`. One call to `evaluatePolicy` models one inbound message decision with
live state read once at write time (the handler re-reads state before each write; the
model assumes state does not change during that indivisible step).
-/

namespace ScamDetectionFormal

inductive SavedContact where
  | saved
  | unsaved
  | unknown
  deriving DecidableEq, Repr

inductive ReviewMode where
  | context
  | single
  | none
  deriving DecidableEq, Repr

inductive ContextAction where
  | archive
  | block
  | noAction
  | unknown
  deriving DecidableEq, Repr

inductive SingleLabel where
  | scam
  | notScam
  | unknown
  deriving DecidableEq, Repr

inductive PitchState where
  | pitchTrue
  | pitchFalse
  | pitchUnset
  deriving DecidableEq, Repr

inductive HeuristicId where
  | none
  | maliciousHost
  | maliciousEmailHost
  | lookalikeDomain
  | threatFeedHost
  deriving DecidableEq, Repr

inductive OperatorMode where
  | automatic
  | guided
  deriving DecidableEq, Repr

inductive DecisionAction where
  | ignore
  | label
  | archive
  | block
  deriving DecidableEq, Repr

structure PolicyInput where
  savedContact : SavedContact
  mode : ReviewMode
  trigger : Bool
  reviewOk : Bool
  ctxAction : ContextAction
  singleLabel : SingleLabel
  /-- Scaled confidence (valid range is `0 ≤ confidence ≤ scale`). -/
  confidence : Int
  /-- Scaled minimum threshold (valid range is `0 ≤ minConfidence ≤ scale`). -/
  minConfidence : Int
  /-- Positive precision scale (e.g. `1000`, `10^9`, or any arbitrary `> 0`). -/
  scale : Int
  strong : Bool
  pitch : PitchState
  firstContact : Bool
  heuristicHit : Bool
  heuristicId : HeuristicId
  blockEnabled : Bool
  holdBlock : Bool
  userRestored : Bool
  /-- Restored-chat registry unreadable/corrupt: every automatic write defers. -/
  userRestoredDegraded : Bool
  /-- Operator emergency brake: no archive, block, label, or label clear. -/
  paused : Bool
  /-- `PITCH_LABEL_ENABLED` opt-in (default false). -/
  pitchLabelEnabled : Bool
  /-- `deps.canAutoWrite?.() !== false`; true means automatic writes are permitted. -/
  canAutoWrite : Bool
  operatorMode : OperatorMode
  /-- The bot previously wrote the pitch label for this sender. -/
  labelledByBot : Bool
  deriving DecidableEq, Repr

structure PolicyOutcome where
  action : DecisionAction
  heldBlock : Bool
  writes : Bool
  defer : Bool
  autoWrite : Bool
  /-- A label write actually runs (`action = label` and not deferred). -/
  labelled : Bool
  clearLabel : Bool
  cooldownEligible : Bool
  warnFirstContact : Bool
  deriving DecidableEq, Repr

/-! ### Mirrors of `lib/pipeline/handle-incoming.js`, `lib/core/block-policy.js`,
    `lib/pipeline/context-llm.js`, `lib/pipeline/llm-review.js` -/

def isUnsaved (inp : PolicyInput) : Bool :=
  decide (inp.savedContact = .unsaved)

/-- Matches `isCuratedMaliciousHit` (`lib/pipeline/link-rules.js`):
    curated malicious URL host or email-domain host. -/
def isCuratedReviewHit (inp : PolicyInput) : Bool :=
  inp.heuristicHit &&
  decide (inp.heuristicId = .maliciousHost ∨ inp.heuristicId = .maliciousEmailHost)

/-- Matches `blockEligibility` (`lib/core/block-policy.js`):
    only a curated malicious URL host can auto-block, never an email domain. -/
def isBlockHost (inp : PolicyInput) : Bool :=
  inp.heuristicHit && decide (inp.heuristicId = .maliciousHost)

def meetsMinConfidence (inp : PolicyInput) : Bool :=
  inp.reviewOk &&
  decide (0 ≤ inp.confidence ∧ inp.confidence ≤ inp.scale ∧ inp.minConfidence ≤ inp.confidence)

/-- `applyContextLlmDecision` / `mergeLlmDecision` archive recommendation,
    including the first-contact `strong` gate and curated-host exemption. -/
def reviewConfirmsArchive (inp : PolicyInput) : Bool :=
  if !inp.trigger || !inp.reviewOk then
    false
  else
    match inp.mode with
    | .none => false
    | .single =>
      decide (inp.singleLabel = .scam) && meetsMinConfidence inp
    | .context =>
      let wantsArchive := decide (inp.ctxAction = .archive ∨ inp.ctxAction = .block)
      let effFirst := isUnsaved inp && inp.firstContact
      let heldForMore := effFirst && !inp.strong && !isCuratedReviewHit inp
      wantsArchive && !heldForMore && meetsMinConfidence inp

/-- `modelSavedContact` (`lib/pipeline/handle-incoming.js`): a restored chat or a
    corrupt/unreadable restored-chat registry protects non-curated verdicts. -/
def modelSavedContact (inp : PolicyInput) : SavedContact :=
  if inp.userRestoredDegraded || (inp.userRestored && !isCuratedReviewHit inp) then
    .saved
  else
    inp.savedContact

/-- Context pitch-label decision (`lib/pipeline/context-llm.js`): opt-in, confident
    `pitch: true`, unsaved `modelSavedContact`, and review does not archive. -/
def contextLabelsPitch (inp : PolicyInput) : Bool :=
  decide (inp.mode = .context) &&
  inp.trigger &&
  inp.reviewOk &&
  !reviewConfirmsArchive inp &&
  decide (inp.pitch = .pitchTrue) &&
  decide (modelSavedContact inp = .unsaved) &&
  meetsMinConfidence inp &&
  inp.pitchLabelEnabled

/-- First-contact archive held by the safety guard (`heldForMore`). -/
def heldForMore (inp : PolicyInput) : Bool :=
  decide (inp.mode = .context) &&
  decide (inp.ctxAction = .archive ∨ inp.ctxAction = .block) &&
  meetsMinConfidence inp &&
  isUnsaved inp &&
  inp.firstContact &&
  !inp.strong &&
  !isCuratedReviewHit inp

/-- Local self-chat safety warning for a held first-contact verdict. -/
def warnFirstContact (inp : PolicyInput) : Bool :=
  inp.trigger && inp.reviewOk && heldForMore inp

/-- Decision after context/single review and before operator policy/block upgrade. -/
def prePolicyAction (inp : PolicyInput) : DecisionAction :=
  if reviewConfirmsArchive inp then .archive
  else if contextLabelsPitch inp then .label
  else .ignore

/-- `blockEligibility` (`lib/core/block-policy.js`): unsaved + block enabled +
    curated malicious URL host only. -/
def blockEligible (inp : PolicyInput) : Bool :=
  inp.blockEnabled && isUnsaved inp && isBlockHost inp

/-- `applyBlockPolicy` followed by the `pitchLabelEnabled` label filter
    (`lib/pipeline/handle-incoming.js`). -/
def postPolicyAction (inp : PolicyInput) : DecisionAction :=
  let a :=
    if prePolicyAction inp = .archive && blockEligible inp then .block
    else prePolicyAction inp
  if a = .label && !inp.pitchLabelEnabled then .ignore else a

/-- `holdBlock` downgrades an auto-block to archive and records `heldBlock`. -/
def heldBlockDecision (inp : PolicyInput) : Bool :=
  inp.holdBlock && decide (postPolicyAction inp = .block)

def finalDecisionAction (inp : PolicyInput) : DecisionAction :=
  if heldBlockDecision inp then .archive else postPolicyAction inp

/-- `mayChangeContact` (`lib/pipeline/handle-incoming.js`): archiving, blocking, and
    label writes are permitted only for an unsaved sender in automatic, unpaused
    mode with no hold/degradation and with page permission. -/
def mayChangeContact (inp : PolicyInput) : Bool :=
  inp.canAutoWrite &&
  isUnsaved inp &&
  !inp.holdBlock &&
  !inp.userRestoredDegraded &&
  decide (inp.operatorMode = .automatic) &&
  !inp.paused

/-- `mustDefer` (`lib/pipeline/handle-incoming.js`): non-curated writes in restored
    chats also defer; curated hits clear only the restored-chat deferral. -/
def mustDefer (inp : PolicyInput) : Bool :=
  !mayChangeContact inp ||
  inp.userRestoredDegraded ||
  (inp.userRestored && !isCuratedReviewHit inp)

/-- `clearsPitchLabel` (`lib/pipeline/context-llm.js`) under the context branch. -/
def clearRequested (inp : PolicyInput) : Bool :=
  decide (inp.mode = .context) &&
  inp.trigger &&
  inp.reviewOk &&
  inp.pitchLabelEnabled &&
  isUnsaved inp &&
  decide (inp.ctxAction = .noAction) &&
  decide (inp.pitch = .pitchFalse) &&
  meetsMinConfidence inp &&
  decide (prePolicyAction inp = .ignore)

def evaluatePolicy (inp : PolicyInput) : PolicyOutcome :=
  let action := finalDecisionAction inp
  let writes := decide (action = .block ∨ action = .archive)
  let defer := writes && mustDefer inp
  let autoWrite := writes && !defer
  let labelled := decide (action = .label) && !mustDefer inp
  let clearLabel := clearRequested inp && inp.labelledByBot && mayChangeContact inp
  let cooldownEligible :=
    inp.trigger && inp.reviewOk && decide (prePolicyAction inp = .archive)
  { action := action
    heldBlock := heldBlockDecision inp
    writes := writes
    defer := defer
    autoWrite := autoWrite
    labelled := labelled
    clearLabel := clearLabel
    cooldownEligible := cooldownEligible
    warnFirstContact := warnFirstContact inp }

/-! ### Helper characterization lemmas -/

theorem prePolicyAction_eq_archive_iff (inp : PolicyInput) :
    prePolicyAction inp = .archive ↔ reviewConfirmsArchive inp = true := by
  unfold prePolicyAction
  cases reviewConfirmsArchive inp <;> cases contextLabelsPitch inp <;> simp

theorem prePolicyAction_ne_block (inp : PolicyInput) :
    prePolicyAction inp ≠ .block := by
  unfold prePolicyAction
  cases reviewConfirmsArchive inp <;> cases contextLabelsPitch inp <;> simp

theorem modelSavedContact_unsaved_implies_unsaved (inp : PolicyInput)
    (h : modelSavedContact inp = .unsaved) : inp.savedContact = .unsaved := by
  unfold modelSavedContact at h
  split at h
  · simp at h
  · exact h

theorem postPolicyAction_eq_block_iff (inp : PolicyInput) :
    postPolicyAction inp = .block ↔
      prePolicyAction inp = .archive ∧ blockEligible inp = true := by
  have hpre_ne := prePolicyAction_ne_block inp
  unfold postPolicyAction
  cases hp : prePolicyAction inp with
  | block => exact absurd hp hpre_ne
  | ignore => simp [hp]
  | label =>
    cases hopt : inp.pitchLabelEnabled <;> simp [hp, hopt]
  | archive =>
    cases hbe : blockEligible inp <;> simp [hp, hbe]

theorem postPolicyAction_eq_label_iff (inp : PolicyInput) :
    postPolicyAction inp = .label ↔
      prePolicyAction inp = .label ∧ inp.pitchLabelEnabled = true := by
  have hpre_ne := prePolicyAction_ne_block inp
  unfold postPolicyAction
  cases hp : prePolicyAction inp with
  | block => exact absurd hp hpre_ne
  | ignore => simp [hp]
  | label =>
    cases hopt : inp.pitchLabelEnabled <;> simp [hp, hopt]
  | archive =>
    cases hbe : blockEligible inp <;> simp [hp, hbe]

theorem postPolicyAction_not_write_of_pre_ne_archive (inp : PolicyInput)
    (h : prePolicyAction inp ≠ .archive) :
    postPolicyAction inp ≠ .block ∧ postPolicyAction inp ≠ .archive := by
  have hpre_ne := prePolicyAction_ne_block inp
  unfold postPolicyAction
  cases hp : prePolicyAction inp with
  | block => exact absurd hp hpre_ne
  | ignore => simp [hp]
  | label =>
    cases hopt : inp.pitchLabelEnabled <;> simp [hp, hopt]
  | archive => exact absurd hp h

theorem finalDecisionAction_eq_block_iff (inp : PolicyInput) :
    finalDecisionAction inp = .block ↔
      postPolicyAction inp = .block ∧ inp.holdBlock = false := by
  unfold finalDecisionAction heldBlockDecision
  cases hpost : postPolicyAction inp with
  | block =>
    cases hh : inp.holdBlock <;> simp [hpost, hh]
  | archive => simp [hpost]
  | label => simp [hpost]
  | ignore => simp [hpost]

theorem finalDecisionAction_eq_label_iff (inp : PolicyInput) :
    finalDecisionAction inp = .label ↔ postPolicyAction inp = .label := by
  unfold finalDecisionAction heldBlockDecision
  cases hpost : postPolicyAction inp with
  | block =>
    cases hh : inp.holdBlock <;> simp [hpost, hh]
  | archive => simp [hpost]
  | label => simp [hpost]
  | ignore => simp [hpost]

theorem finalDecisionAction_eq_archive_or_block_iff (inp : PolicyInput) :
    (finalDecisionAction inp = .block ∨ finalDecisionAction inp = .archive) ↔
      (postPolicyAction inp = .block ∨ postPolicyAction inp = .archive) := by
  unfold finalDecisionAction heldBlockDecision
  cases hpost : postPolicyAction inp with
  | block =>
    cases hh : inp.holdBlock <;> simp [hpost, hh]
  | archive => simp [hpost]
  | label => simp [hpost]
  | ignore => simp [hpost]

theorem finalDecisionAction_not_write_of_pre_ne_archive (inp : PolicyInput)
    (h : prePolicyAction inp ≠ .archive) :
    finalDecisionAction inp ≠ .archive ∧ finalDecisionAction inp ≠ .block := by
  have hnot := postPolicyAction_not_write_of_pre_ne_archive inp h
  unfold finalDecisionAction heldBlockDecision
  simp only [hnot.1, decide_false, Bool.and_false, Bool.false_eq_true, ↓reduceIte]
  exact ⟨hnot.2, hnot.1⟩

theorem postPolicyAction_write_iff (inp : PolicyInput) :
    (postPolicyAction inp = .block ∨ postPolicyAction inp = .archive) ↔
      reviewConfirmsArchive inp = true := by
  have hpre_iff := prePolicyAction_eq_archive_iff inp
  have hpre_ne := prePolicyAction_ne_block inp
  unfold postPolicyAction
  cases hp : prePolicyAction inp with
  | block => exact absurd hp hpre_ne
  | ignore =>
    have hrev : reviewConfirmsArchive inp = false := by
      cases h : reviewConfirmsArchive inp with
      | false => rfl
      | true =>
        have harch := hpre_iff.mpr h
        rw [hp] at harch
        cases harch
    simp [hp, hrev]
  | label =>
    have hrev : reviewConfirmsArchive inp = false := by
      cases h : reviewConfirmsArchive inp with
      | false => rfl
      | true =>
        have harch := hpre_iff.mpr h
        rw [hp] at harch
        cases harch
    cases hopt : inp.pitchLabelEnabled <;> simp [hp, hrev, hopt]
  | archive =>
    have hrev : reviewConfirmsArchive inp = true := hpre_iff.mp hp
    cases hbe : blockEligible inp <;> simp [hp, hrev, hbe]

theorem writes_iff_reviewConfirmsArchive (inp : PolicyInput) :
    (evaluatePolicy inp).writes = true ↔ reviewConfirmsArchive inp = true := by
  unfold evaluatePolicy
  dsimp only
  simp only [decide_eq_true_eq]
  rw [finalDecisionAction_eq_archive_or_block_iff]
  exact postPolicyAction_write_iff inp

theorem autoWrite_false_of_mustDefer (inp : PolicyInput)
    (h : mustDefer inp = true) : (evaluatePolicy inp).autoWrite = false := by
  unfold evaluatePolicy
  dsimp only
  rw [h]
  simp only [Bool.and_true]
  cases decide (finalDecisionAction inp = .block ∨ finalDecisionAction inp = .archive) <;> simp

theorem labelled_false_of_mustDefer (inp : PolicyInput)
    (h : mustDefer inp = true) : (evaluatePolicy inp).labelled = false := by
  unfold evaluatePolicy
  dsimp only
  rw [h]
  simp

/-! ### Core Safety Theorems (AGENTS.md & DESIGN_DECISIONS.md) -/

/-- 1. Saved or unknown contacts NEVER receive an automatic write (block or archive). -/
theorem saved_or_unknown_never_autoWrite (inp : PolicyInput)
    (h : inp.savedContact ≠ .unsaved) :
    (evaluatePolicy inp).autoWrite = false := by
  have hns : isUnsaved inp = false := by simp [isUnsaved, h]
  have hmc : mayChangeContact inp = false := by
    unfold mayChangeContact
    simp [hns]
  have hmd : mustDefer inp = true := by
    unfold mustDefer
    simp [hmc]
  exact autoWrite_false_of_mustDefer inp hmd

/-- 2. Saved or unknown contacts are NEVER auto-blocked. -/
theorem saved_or_unknown_never_block (inp : PolicyInput)
    (h : inp.savedContact ≠ .unsaved) :
    (evaluatePolicy inp).action ≠ .block := by
  intro hblock
  have hfb := (finalDecisionAction_eq_block_iff inp).mp hblock
  have hpostb := ((postPolicyAction_eq_block_iff inp).mp hfb.1)
  have hbe := hpostb.2
  have hns : isUnsaved inp = false := by simp [isUnsaved, h]
  have hbe_false : blockEligible inp = false := by
    unfold blockEligible
    simp [hns]
  rw [hbe_false] at hbe
  cases hbe

/-- 3. Saved or unknown contacts are NEVER auto-labeled or label-cleared. -/
theorem saved_or_unknown_never_label_or_clear (inp : PolicyInput)
    (h : inp.savedContact ≠ .unsaved) :
    (evaluatePolicy inp).action ≠ .label ∧ (evaluatePolicy inp).clearLabel = false := by
  have hns : isUnsaved inp = false := by simp [isUnsaved, h]
  have hmodel_not : modelSavedContact inp ≠ .unsaved := by
    intro hm
    exact h (modelSavedContact_unsaved_implies_unsaved inp hm)
  have hcp : contextLabelsPitch inp = false := by
    unfold contextLabelsPitch
    simp [hmodel_not]
  have hpre_ne : prePolicyAction inp ≠ .label := by
    unfold prePolicyAction
    cases reviewConfirmsArchive inp <;> simp [hcp]
  have hpost_ne : postPolicyAction inp ≠ .label := by
    intro hp
    exact hpre_ne ((postPolicyAction_eq_label_iff inp).mp hp).1
  have hclearreq : clearRequested inp = false := by
    unfold clearRequested
    simp [hns]
  unfold evaluatePolicy
  dsimp only
  constructor
  · intro hact
    exact hpost_ne ((finalDecisionAction_eq_label_iff inp).mp hact)
  · simp [hclearreq]

/-- 4. Paused mode NEVER performs an automatic write, label write, or label clear. -/
theorem paused_never_autoWrite_or_label_or_clear (inp : PolicyInput)
    (h : inp.paused = true) :
    (evaluatePolicy inp).autoWrite = false ∧
    (evaluatePolicy inp).labelled = false ∧
    (evaluatePolicy inp).clearLabel = false := by
  have hmc : mayChangeContact inp = false := by
    unfold mayChangeContact
    simp [h]
  have hmd : mustDefer inp = true := by
    unfold mustDefer
    simp [hmc]
  refine ⟨autoWrite_false_of_mustDefer inp hmd, labelled_false_of_mustDefer inp hmd, ?_⟩
  unfold evaluatePolicy
  dsimp only
  simp [hmc]

/-- 5. Degraded restored-chat state NEVER auto-writes, labels, or clears. -/
theorem userRestoredDegraded_never_autoWrite_or_label_or_clear (inp : PolicyInput)
    (h : inp.userRestoredDegraded = true) :
    (evaluatePolicy inp).action ≠ .label ∧
    (evaluatePolicy inp).autoWrite = false ∧
    (evaluatePolicy inp).labelled = false ∧
    (evaluatePolicy inp).clearLabel = false := by
  have hmc : mayChangeContact inp = false := by
    unfold mayChangeContact
    simp [h]
  have hmd : mustDefer inp = true := by
    unfold mustDefer
    simp [h]
  have hmodel : modelSavedContact inp = .saved := by
    unfold modelSavedContact
    simp [h]
  have hcp : contextLabelsPitch inp = false := by
    unfold contextLabelsPitch
    simp [hmodel]
  have hpre_ne : prePolicyAction inp ≠ .label := by
    unfold prePolicyAction
    cases reviewConfirmsArchive inp <;> simp [hcp]
  have hpost_ne : postPolicyAction inp ≠ .label := by
    intro hp
    exact hpre_ne ((postPolicyAction_eq_label_iff inp).mp hp).1
  have hact_ne : (evaluatePolicy inp).action ≠ .label := by
    unfold evaluatePolicy
    dsimp only
    intro hact
    exact hpost_ne ((finalDecisionAction_eq_label_iff inp).mp hact)
  refine ⟨hact_ne, autoWrite_false_of_mustDefer inp hmd,
    labelled_false_of_mustDefer inp hmd, ?_⟩
  unfold evaluatePolicy
  dsimp only
  simp [hmc]

/-- 6. Auto-block necessary and sufficient characterization:
       `action = block` iff unsaved + curated malicious URL host + block enabled +
       not held + AI-confirmed archive. -/
theorem autoBlock_iff (inp : PolicyInput) :
    (evaluatePolicy inp).action = .block ↔
      isUnsaved inp = true ∧
      isBlockHost inp = true ∧
      inp.blockEnabled = true ∧
      inp.holdBlock = false ∧
      reviewConfirmsArchive inp = true := by
  unfold evaluatePolicy
  dsimp only
  rw [finalDecisionAction_eq_block_iff]
  rw [postPolicyAction_eq_block_iff]
  rw [prePolicyAction_eq_archive_iff]
  unfold blockEligible
  simp only [Bool.and_eq_true] at *
  constructor
  · intro h; simp_all [and_assoc, and_left_comm, and_comm]
  · intro h; simp_all [and_assoc, and_left_comm, and_comm]

/-- 7. Models NEVER auto-block without a current-message curated malicious URL host. -/
theorem model_never_blocks_without_curated_host (inp : PolicyInput)
    (h : isBlockHost inp = false) :
    (evaluatePolicy inp).action ≠ .block := by
  rw [ne_eq, autoBlock_iff]
  simp [h]

/-- 8. Fail-closed on untriggered or failed review (mask failure, timeout, error). -/
theorem fail_closed_on_untriggered_or_error (inp : PolicyInput)
    (h : inp.trigger = false ∨ inp.reviewOk = false) :
    (evaluatePolicy inp).action = .ignore ∧
    (evaluatePolicy inp).defer = false ∧
    (evaluatePolicy inp).autoWrite = false ∧
    (evaluatePolicy inp).labelled = false ∧
    (evaluatePolicy inp).clearLabel = false ∧
    (evaluatePolicy inp).cooldownEligible = false := by
  have hrc : reviewConfirmsArchive inp = false := by
    unfold reviewConfirmsArchive
    rcases h with ht | hok
    · simp [ht]
    · simp [hok]
  have hcl : contextLabelsPitch inp = false := by
    unfold contextLabelsPitch
    rcases h with ht | hok
    · simp [ht]
    · simp [hok]
  have hpre : prePolicyAction inp = .ignore := by
    unfold prePolicyAction
    simp [hrc, hcl]
  have hpost : postPolicyAction inp = .ignore := by
    unfold postPolicyAction
    simp [hpre]
  have hact : finalDecisionAction inp = .ignore := by
    unfold finalDecisionAction heldBlockDecision
    simp [hpost]
  have hclearreq : clearRequested inp = false := by
    unfold clearRequested
    rcases h with ht | hok
    · simp [ht]
    · simp [hok]
  have hcool :
      (inp.trigger && inp.reviewOk && decide (prePolicyAction inp = .archive)) = false := by
    rcases h with ht | hok
    · simp [ht]
    · simp [hok]
  unfold evaluatePolicy
  dsimp only
  simp [hact, hclearreq, hcool]

/-- 9. Fail-closed on out-of-range or below-threshold confidence. -/
theorem fail_closed_on_invalid_or_low_confidence (inp : PolicyInput)
    (h : inp.confidence < 0 ∨ inp.confidence > inp.scale ∨ inp.confidence < inp.minConfidence) :
    (evaluatePolicy inp).action = .ignore ∧
    (evaluatePolicy inp).labelled = false ∧
    (evaluatePolicy inp).clearLabel = false := by
  have hmc : meetsMinConfidence inp = false := by
    unfold meetsMinConfidence
    have hnot : ¬ (0 ≤ inp.confidence ∧ inp.confidence ≤ inp.scale ∧
        inp.minConfidence ≤ inp.confidence) := by omega
    simp [hnot]
  have hrc : reviewConfirmsArchive inp = false := by
    unfold reviewConfirmsArchive
    cases inp.trigger <;> cases inp.reviewOk <;> cases inp.mode <;> simp [hmc]
  have hcl : contextLabelsPitch inp = false := by
    simp [contextLabelsPitch, hmc]
  have hpre : prePolicyAction inp = .ignore := by
    unfold prePolicyAction
    simp [hrc, hcl]
  have hpost : postPolicyAction inp = .ignore := by
    unfold postPolicyAction
    simp [hpre]
  have hact : finalDecisionAction inp = .ignore := by
    unfold finalDecisionAction heldBlockDecision
    simp [hpost]
  have hclearreq : clearRequested inp = false := by
    unfold clearRequested
    simp [hmc]
  unfold evaluatePolicy
  dsimp only
  simp [hact, hclearreq]

/-- 10. An effective pitch label requires opt-in and an unsaved sender in
       automatic, unpaused, unheld, non-degraded mode with page permission. -/
theorem pitch_label_requires_opt_in_and_unsaved_auto_unpaused (inp : PolicyInput)
    (h : (evaluatePolicy inp).labelled = true) :
    inp.pitchLabelEnabled = true ∧
    inp.savedContact = .unsaved ∧
    inp.operatorMode = .automatic ∧
    inp.paused = false ∧
    inp.holdBlock = false ∧
    inp.userRestoredDegraded = false ∧
    inp.canAutoWrite = true := by
  unfold evaluatePolicy at h
  dsimp only at h
  simp only [Bool.and_eq_true, decide_eq_true_eq] at h
  rcases h with ⟨hact, hnotmd⟩
  have hmd : mustDefer inp = false := by
    cases hm : mustDefer inp with
    | false => rfl
    | true => simp [hm] at hnotmd
  have hmc : mayChangeContact inp = true := by
    unfold mustDefer at hmd
    cases hm : mayChangeContact inp with
    | true => rfl
    | false => simp [hm] at hmd
  have hpost_label : postPolicyAction inp = .label :=
    (finalDecisionAction_eq_label_iff inp).mp hact
  have hopt : inp.pitchLabelEnabled = true :=
    ((postPolicyAction_eq_label_iff inp).mp hpost_label).2
  have hfields : inp.canAutoWrite = true ∧ inp.savedContact = .unsaved ∧
      inp.holdBlock = false ∧ inp.userRestoredDegraded = false ∧
      inp.operatorMode = .automatic ∧ inp.paused = false := by
    have hmc' := hmc
    unfold mayChangeContact isUnsaved at hmc'
    simp_all [decide_eq_true_eq]
  rcases hfields with ⟨hcan, huns, hhold, hdeg, hmode, hpaused⟩
  exact ⟨hopt, huns, hmode, hpaused, hhold, hdeg, hcan⟩

/-- 11. Guided operator mode NEVER performs an automatic write. -/
theorem guided_mode_never_autoWrite (inp : PolicyInput)
    (h : inp.operatorMode = .guided) :
    (evaluatePolicy inp).autoWrite = false := by
  have hmc : mayChangeContact inp = false := by
    unfold mayChangeContact
    simp [h]
  have hmd : mustDefer inp = true := by
    unfold mustDefer
    simp [hmc]
  exact autoWrite_false_of_mustDefer inp hmd

/-- 12. User-restored chats defer non-curated writes to the operator review card. -/
theorem user_restored_defers_non_curated (inp : PolicyInput)
    (hrest : inp.userRestored = true)
    (hnocur : isCuratedReviewHit inp = false) :
    (evaluatePolicy inp).autoWrite = false := by
  have hmd : mustDefer inp = true := by
    unfold mustDefer
    simp [hrest, hnocur]
  exact autoWrite_false_of_mustDefer inp hmd

/-- 13. In automatic unpaused mode, a curated malicious-host write for an unsaved
        user-restored chat clears restored-chat deferral and executes automatically. -/
theorem user_restored_curated_unsaved_auto_writes (inp : PolicyInput)
    (hrest : inp.userRestored = true)
    (hunsaved : inp.savedContact = .unsaved)
    (hcur : isCuratedReviewHit inp = true)
    (hauto : inp.operatorMode = .automatic)
    (hnotpaused : inp.paused = false)
    (hnothold : inp.holdBlock = false)
    (hnotdeg : inp.userRestoredDegraded = false)
    (hcan : inp.canAutoWrite = true)
    (hwrites : (evaluatePolicy inp).writes = true) :
    (evaluatePolicy inp).autoWrite = true := by
  have huns : isUnsaved inp = true := by simp [isUnsaved, hunsaved]
  have hmc : mayChangeContact inp = true := by
    unfold mayChangeContact
    simp [huns, hauto, hnotpaused, hnothold, hnotdeg, hcan]
  have hmd : mustDefer inp = false := by
    unfold mustDefer
    simp [hmc, hrest, hnotdeg, hcur]
  unfold evaluatePolicy at hwrites ⊢
  dsimp only at hwrites ⊢
  simp [hmd, hwrites]

/-- 14. Pitch verdict with `noAction` NEVER archives or blocks (at most labels). -/
theorem pitch_never_archives_or_blocks_alone (inp : PolicyInput)
    (hmode : inp.mode = .context)
    (hact : inp.ctxAction = .noAction) :
    (evaluatePolicy inp).action ≠ .archive ∧ (evaluatePolicy inp).action ≠ .block := by
  have hrc : reviewConfirmsArchive inp = false := by
    unfold reviewConfirmsArchive
    cases inp.trigger <;> cases inp.reviewOk <;> simp [hmode, hact]
  have hpre : prePolicyAction inp ≠ .archive := by
    intro hp
    have := (prePolicyAction_eq_archive_iff inp).mp hp
    simp [hrc] at this
  have hnot := finalDecisionAction_not_write_of_pre_ne_archive inp hpre
  unfold evaluatePolicy
  dsimp only
  exact hnot

/-- 15. `holdBlock = true` NEVER produces `.block`. -/
theorem hold_block_never_blocks (inp : PolicyInput)
    (h : inp.holdBlock = true) :
    (evaluatePolicy inp).action ≠ .block := by
  intro hblock
  have hfb := (finalDecisionAction_eq_block_iff inp).mp hblock
  simp [h] at hfb

/-- 16. First-contact guard: an unsaved sender's first message without `strong = true`
        and without a curated review hit cannot archive or block in context mode. -/
theorem first_contact_unsaved_guard (inp : PolicyInput)
    (hmode : inp.mode = .context)
    (hunsaved : inp.savedContact = .unsaved)
    (hfirst : inp.firstContact = true)
    (hweak : inp.strong = false)
    (hnocur : isCuratedReviewHit inp = false) :
    (evaluatePolicy inp).action ≠ .archive ∧ (evaluatePolicy inp).action ≠ .block := by
  have huns : isUnsaved inp = true := by simp [isUnsaved, hunsaved]
  have hrc : reviewConfirmsArchive inp = false := by
    unfold reviewConfirmsArchive
    cases inp.trigger <;> cases inp.reviewOk <;>
      simp [hmode, huns, hfirst, hweak, hnocur]
  have hpre : prePolicyAction inp ≠ .archive := by
    intro hp
    have := (prePolicyAction_eq_archive_iff inp).mp hp
    simp [hrc] at this
  have hnot := finalDecisionAction_not_write_of_pre_ne_archive inp hpre
  unfold evaluatePolicy
  dsimp only
  exact hnot

end ScamDetectionFormal
