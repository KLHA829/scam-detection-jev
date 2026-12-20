'use strict';

const {
  parseReviewChoice,
  parseSetupChoice,
  parseUnblockChoice,
  parseMenuChoice,
} = require('./review-prompt');
const { normalizeOperatorText, parseOperatorCommand } = require('./operator-commands');

const RECONFIGURE_COMMAND = '設定';
// An unquoted self-chat text this short is the owner talking to the bot: an attempted
// answer while the first-run poll is open, a request for the menu afterwards.
const SHORT_TEXT_MAX_CHARS = 10;

/** @param {string} text */
function isShortOwnerText(text) {
  return Boolean(text) && text.length <= SHORT_TEXT_MAX_CHARS;
}

function serializedId(id) {
  if (!id) return null;
  if (typeof id === 'string') return id;
  if (typeof id._serialized === 'string') return id._serialized;
  return null;
}

function messageIdOf(value) {
  if (!value) return null;
  if (typeof value === 'string') return value;
  return serializedId(value.id) || serializedId(value.pollId) || serializedId(value);
}

function parentIdFromVote(vote) {
  if (!vote) return null;
  const parent = vote.parentMessage || vote.parentMsg || null;
  return (
    serializedId(parent && parent.id) ||
    serializedId(vote.parentMsgKey) ||
    (typeof vote.parentMessageId === 'string' ? vote.parentMessageId : null)
  );
}

function voteChatId(vote) {
  if (!vote) return null;
  const parent = vote.parentMessage || vote.parentMsg || null;
  return (
    serializedId(vote.chatId) ||
    serializedId(parent && parent.chatId) ||
    serializedId(parent && parent.to) ||
    serializedId(parent && parent.from) ||
    serializedId(vote.parentMsgKey && vote.parentMsgKey.remote) ||
    null
  );
}

function selectedVoteNames(vote) {
  const options = vote && vote.selectedOptions;
  if (!Array.isArray(options)) return [];
  return options
    .map((option) => {
      if (typeof option === 'string') return option;
      return option && option.name ? String(option.name) : '';
    })
    .filter(Boolean);
}

function isVoidedReview(queue, pollId, item) {
  return Boolean(
    (item && item.voidReason) ||
    (queue && typeof queue.isPendingVoid === 'function' && queue.isPendingVoid(pollId)),
  );
}

/**
 * Where a self-chat text or poll vote goes. Every kind except `ignore` and
 * `reconfigure` names the poll it answers.
 * @typedef {{ kind: 'ignore' | 'reconfigure' | 'setup_hint' }
 *   | { kind: 'menu', choice?: string }
 *   | { kind: 'unblock_pick', label: string, pollId: string }
 *   | { kind: 'setup', mode: string, pollId: string }
 *   | { kind: 'already' | 'voided', pollId: string }
 *   | { kind: 'review' | 'unblock', choice: string, pollId: string }} SelfRoute
 */

/**
 * @param {Object} [options]
 * @param {string} [options.body]
 * @param {string|null} [options.quotedId]
 * @param {any} [options.operator]
 * @param {any} [options.queue]
 * @returns {SelfRoute}
 */
function routeSelfText({ body, quotedId, operator, queue } = {}) {
  const text = normalizeOperatorText(body);
  if (text === RECONFIGURE_COMMAND) return { kind: 'reconfigure' };
  if (!quotedId) {
    // First run only: the owner may answer without quoting the poll.
    const pending =
      operator && typeof operator.pendingSetupPollId === 'function'
        ? operator.pendingSetupPollId()
        : null;
    const mode = pending ? parseSetupChoice(text) : null;
    if (mode) return { kind: 'setup', mode, pollId: pending };
    if (!isShortOwnerText(text)) return { kind: 'ignore' };
    if (parseOperatorCommand(text).kind !== 'ignore') return { kind: 'ignore' };
    return pending ? { kind: 'setup_hint' } : { kind: 'menu' };
  }
  const pollId = quotedId;
  if (operator && typeof operator.isSetupPoll === 'function' && operator.isSetupPoll(pollId)) {
    const mode = parseSetupChoice(text);
    return mode ? { kind: 'setup', mode, pollId } : { kind: 'setup_hint' };
  }
  if (!queue || typeof queue.get !== 'function') return { kind: 'ignore' };
  const item = queue.get(pollId);
  if (!item || item.kind === 'unblock_pick') return { kind: 'ignore' };
  if (item.kind === 'unblock') {
    const choice = parseUnblockChoice(text, item.safeFirstUnblock);
    if (!choice) return { kind: 'ignore' };
    if (item.resolved) return { kind: 'already', pollId };
    return { kind: 'unblock', choice, pollId };
  }
  const choice = parseReviewChoice(text, item.safeFirstReview);
  if (!choice) return { kind: 'ignore' };
  if (isVoidedReview(queue, pollId, item)) return { kind: 'voided', pollId };
  if (item.resolved) return { kind: 'already', pollId };
  return { kind: 'review', choice, pollId };
}

/**
 * @param {any} vote
 * @param {Object} [options]
 * @param {any} [options.operator]
 * @param {any} [options.queue]
 * @returns {SelfRoute}
 */
function routeVote(vote, { operator, queue } = {}) {
  const names = selectedVoteNames(vote);
  if (names.length !== 1) return { kind: 'ignore' };
  const pollId = parentIdFromVote(vote);
  if (!pollId) return { kind: 'ignore' };
  if (operator && typeof operator.isSetupPoll === 'function' && operator.isSetupPoll(pollId)) {
    const mode = parseSetupChoice(names[0]);
    return mode ? { kind: 'setup', mode, pollId } : { kind: 'ignore' };
  }
  const item = queue && typeof queue.get === 'function' ? queue.get(pollId) : null;
  if (!item) {
    // Menu polls are not stored: only the bot's own self-chat polls produce votes.
    const menu = parseMenuChoice(names[0]);
    return menu ? { kind: 'menu', choice: menu } : { kind: 'ignore' };
  }
  if (item.kind === 'unblock_pick') {
    if (item.resolved) return { kind: 'already', pollId };
    return { kind: 'unblock_pick', label: names[0], pollId };
  }
  if (item.kind === 'unblock') {
    const choice = parseUnblockChoice(names[0], item.safeFirstUnblock);
    if (!choice) return { kind: 'ignore' };
    if (item.resolved) return { kind: 'already', pollId };
    return { kind: 'unblock', choice, pollId };
  }
  const choice = parseReviewChoice(names[0], item.safeFirstReview);
  if (!choice) return { kind: 'ignore' };
  if (isVoidedReview(queue, pollId, item)) return { kind: 'voided', pollId };
  if (item && item.resolved) return { kind: 'already', pollId };
  return { kind: 'review', choice, pollId };
}

module.exports = {
  RECONFIGURE_COMMAND,
  isShortOwnerText,
  normalizeOperatorText,
  serializedId,
  messageIdOf,
  parentIdFromVote,
  voteChatId,
  selectedVoteNames,
  routeSelfText,
  routeVote,
};
