// @ts-check
'use strict';

/**
 * Compile-time lock (never executed): raw strings must not reach the chat API.
 * `npm run typecheck` fails if any of these calls start to type-check.
 */

const { requestMaskedChat, reviewRedactedMessage } = require('./llm-review');
const { reviewMaskedTranscript, maskMessagesForLlm, buildTranscript } = require('./context-llm');

/** @param {string} raw */
async function rawTextIsRejected(raw) {
  // @ts-expect-error raw text is not MaskedText
  await requestMaskedChat({}, 'system', raw);
  // @ts-expect-error raw text is not MaskedText
  await reviewRedactedMessage(raw);
  // @ts-expect-error raw text is not MaskedText
  await reviewMaskedTranscript(raw);
  // @ts-expect-error raw lines are not MaskedText
  buildTranscript([raw]);
}

/** @param {string} raw @param {any} maskResult */
async function maskedTextIsAccepted(raw, maskResult) {
  const masked = maskMessagesForLlm([raw], maskResult);
  await requestMaskedChat({}, 'system', masked[0]);
  await reviewMaskedTranscript(buildTranscript(masked));
}

module.exports = { rawTextIsRejected, maskedTextIsAccepted };
