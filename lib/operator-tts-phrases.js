'use strict';

const {
  ARCHIVE_REASON_LINES, GUIDE_UNAVAILABLE, REVIEW_INSTRUCTION, REVIEW_OPTIONS, REVIEW_POLL_NAME,
  UNBLOCK_OPTIONS, UNBLOCK_PICK_CANCEL, UNBLOCK_PICK_POLL_NAME, UNBLOCK_POLL_NAME,
  localFacts, optionLabels, reasonLines, reviewReminder,
} = require('./review-prompt');
const { PHONE_UNRESOLVED, UNBLOCK_OFFER, headline } = require('./action-notice');
const { confirmation, unblockConfirmation } = require('./apply-review-choice');
const { HEURISTIC_CONTACT_LABELS } = require('./block-policy');
const { POLL_FALLBACK } = require('./deliver-review');

function fixedOperatorPhrases() {
  const phrases = [
    REVIEW_POLL_NAME, REVIEW_INSTRUCTION, ...optionLabels(REVIEW_OPTIONS), POLL_FALLBACK,
    ...reviewReminder('').split('\n'), GUIDE_UNAVAILABLE,
    localFacts({ savedContact: true }), localFacts({ savedContact: null }),
    localFacts({ decision: { action: 'block' } }), localFacts(),
    ...Object.keys(HEURISTIC_CONTACT_LABELS).flatMap((id) => reasonLines(id, null)),
    ...[...Object.keys(ARCHIVE_REASON_LINES), 'unknown'].flatMap((id) => reasonLines(null, id)),
    confirmation('leave'), confirmation('unknown'), PHONE_UNRESOLVED,
    headline('archive', true, true), headline('archive', true, false),
    ...[true, false].flatMap((blocked) =>
      [true, false, undefined].map((archived) => headline('block', blocked, archived))),
    UNBLOCK_OFFER, UNBLOCK_POLL_NAME, ...optionLabels(UNBLOCK_OPTIONS),
    UNBLOCK_PICK_POLL_NAME, UNBLOCK_PICK_CANCEL,
    unblockConfirmation({ unblocked: true }), unblockConfirmation({ unblocked: false }),
    '18222',
  ];
  return [...new Set(phrases.filter(Boolean))].sort();
}

module.exports = { fixedOperatorPhrases };
