'use strict';

const {
  DEFAULT_INBOUND_MESSAGE_MAX_CHARS,
  TRUNCATION_MARKER,
  resolveInboundMaxChars,
  truncateInboundText: truncateCore,
} = require('../core/inbound-truncate');
const { loadTruncationHostMatchers } = require('../store/malicious-hosts');

/**
 * @param {unknown} text
 * @param {{ env?: NodeJS.ProcessEnv, maxChars?: number }} [options]
 * @returns {string}
 */
function truncateInboundText(text, options = {}) {
  const env = options.env || process.env;
  return truncateCore(text, {
    ...options,
    ...loadTruncationHostMatchers(env),
  });
}

module.exports = {
  DEFAULT_INBOUND_MESSAGE_MAX_CHARS,
  TRUNCATION_MARKER,
  resolveInboundMaxChars,
  truncateInboundText,
};
