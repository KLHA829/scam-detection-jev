'use strict';

/**
 * Parsed JSON body, or null when the body is empty or not JSON.
 * @param {string} text
 * @returns {any}
 */
function parseJsonBody(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

module.exports = { parseJsonBody };
