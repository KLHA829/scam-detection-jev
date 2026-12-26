'use strict';

// A robot emoji at the start of every bot self-chat message lets elderly owners
// tell automated notices, cards, and menus apart from their own personal notes.
const BOT_PREFIX = '🤖 ';
const BOT_GLYPH = '🤖';
// WhatsApp caps a poll question at 255 characters; keep the prefix inside it.
const MAX_POLL_NAME_LENGTH = 255;

/**
 * Strip any leading robot prefix (including repeated ones) for parsing.
 * @param {unknown} text
 * @returns {string}
 */
function stripBotPrefix(text) {
  let value = String(text ?? '');
  while (value.startsWith(BOT_GLYPH)) {
    value = value.replace(/^🤖(?:\uFE0F|\s)*/, '');
  }
  return value;
}

/**
 * Idempotently prefix bot-owned self-chat text. Never returns `🤖 🤖 ...`.
 * @param {unknown} text
 * @returns {string}
 */
function prefixBotMessage(text) {
  const value = String(text ?? '');
  if (!value.startsWith(BOT_GLYPH)) return `${BOT_PREFIX}${value}`;
  return `${BOT_PREFIX}${stripBotPrefix(value)}`;
}

/**
 * Prefix a poll title, clipping to WhatsApp's poll question character limit.
 * Poll option labels are untouched: votes and typed replies match on those.
 * @param {unknown} name
 * @returns {string}
 */
function prefixBotPollName(name) {
  const prefixed = prefixBotMessage(name);
  if (prefixed.length <= MAX_POLL_NAME_LENGTH) return prefixed;
  let clipped = '';
  for (const char of prefixed) {
    if (clipped.length + char.length > MAX_POLL_NAME_LENGTH) break;
    clipped += char;
  }
  return clipped;
}

/**
 * @param {unknown} poll
 * @returns {unknown}
 */
function prefixBotPoll(poll) {
  if (!poll || typeof poll !== 'object' || typeof (/** @type {any} */ (poll).name) !== 'string') {
    return poll;
  }
  const typed = /** @type {{ name: string } & Record<string, unknown>} */ (poll);
  return { ...typed, name: prefixBotPollName(typed.name) };
}

/**
 * Send a bot-owned self-chat text message with the robot prefix.
 * @param {{ sendText: (to: string, text: string) => any }} transport
 * @param {string} to
 * @param {unknown} text
 * @returns {any}
 */
function sendBotText(transport, to, text) {
  return transport.sendText(to, prefixBotMessage(text));
}

/**
 * Send a bot-owned self-chat poll with a prefixed title.
 * @param {{ sendPoll: (to: string, poll: any) => any }} transport
 * @param {string} to
 * @param {any} poll
 * @returns {any}
 */
function sendBotPoll(transport, to, poll) {
  return transport.sendPoll(to, prefixBotPoll(poll));
}

module.exports = {
  BOT_PREFIX,
  MAX_POLL_NAME_LENGTH,
  stripBotPrefix,
  prefixBotMessage,
  prefixBotPollName,
  prefixBotPoll,
  sendBotText,
  sendBotPoll,
};
