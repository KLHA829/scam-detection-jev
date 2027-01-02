'use strict';

const {
  parseReviewChoice,
  parseSetupChoice,
  parseUnblockChoice,
  parseMenuChoice,
  UNBLOCK_PICK_CANCEL,
} = require('../core/review-prompt');
const { RECONFIGURE_COMMAND, normalizeOperatorText, isMenuCommand } = require('./commands');

const latestMenuPolls = new WeakMap();
const latestMenuPollKinds = new WeakMap();
const answeredSetupPolls = new WeakMap();

/**
 * Remember the only menu poll currently answerable for this operator state.
 * @param {any} owner
 * @param {string} pollId
 * @param {string|null} [kind]
 */
function rememberMenuPoll(owner, pollId, kind = null) {
  if (!owner || (typeof owner !== 'object' && typeof owner !== 'function') || !pollId) return;
  latestMenuPolls.set(owner, String(pollId));
  latestMenuPollKinds.set(owner, kind || null);
}

/**
 * @param {any} owner
 * @param {string} kind
 * @returns {boolean}
 */
function hasActiveMenuPollKind(owner, kind) {
  if (!owner || (typeof owner !== 'object' && typeof owner !== 'function') || !kind) return false;
  return latestMenuPolls.has(owner) && latestMenuPollKinds.get(owner) === kind;
}

/** Remember setup polls this operator already answered so a repeated tap stays quiet. */
function rememberAnsweredSetupPoll(owner, pollId) {
  if (!owner || (typeof owner !== 'object' && typeof owner !== 'function') || !pollId) return;
  let ids = answeredSetupPolls.get(owner);
  if (!ids) {
    ids = new Set();
    answeredSetupPolls.set(owner, ids);
  }
  ids.add(String(pollId));
  if (ids.size > 20) ids.delete(ids.values().next().value);
}

function isAnsweredSetupPoll(owner, pollId) {
  if (!owner || (typeof owner !== 'object' && typeof owner !== 'function') || !pollId) return false;
  const ids = answeredSetupPolls.get(owner);
  return Boolean(ids && ids.has(String(pollId)));
}

/** True only for the most recent menu poll sent in this process. */
function isLatestMenuPoll(owner, pollId) {
  if (!owner || (typeof owner !== 'object' && typeof owner !== 'function') || !pollId) return false;
  return latestMenuPolls.get(owner) === String(pollId);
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

function voidedReviewReason(queue, pollId, item) {
  if (!item) return null;
  if (item.voidReason) return item.voidReason;
  if (queue && typeof queue.isPendingVoid === 'function' && queue.isPendingVoid(pollId)) {
    if (typeof queue.voidReason === 'function') {
      return queue.voidReason(pollId) || 'edited';
    }
    return 'edited';
  }
  return null;
}

/**
 * Where a self-chat text or poll vote goes. Decisions name the poll they answer.
 * @typedef {{ kind: 'ignore' | 'reconfigure' | 'setup_hint' }
 *   | { kind: 'menu', choice?: string }
 *   | { kind: 'unblock_pick', label: string, pollId: string }
 *   | { kind: 'setup', mode: string, pollId: string }
 *   | { kind: 'already', pollId: string, choice?: string }
 *   | { kind: 'expired' | 'expired_menu', pollId: string }
 *   | { kind: 'voided', pollId: string, voidReason: string }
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
  if (!quotedId) {
    if (text === RECONFIGURE_COMMAND) return { kind: 'reconfigure' };
    return isMenuCommand(text) ? { kind: 'menu' } : { kind: 'ignore' };
  }
  const pollId = quotedId;
  if (operator && typeof operator.isSetupPoll === 'function' && operator.isSetupPoll(pollId)) {
    if (isMenuCommand(text) || parseMenuChoice(text) === 'menu') return { kind: 'menu' };
    const mode = parseSetupChoice(text, operator.setupByName?.());
    if (!mode) return { kind: 'setup_hint' };
    rememberAnsweredSetupPoll(operator, pollId);
    return { kind: 'setup', mode, pollId };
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
  const voidReason = voidedReviewReason(queue, pollId, item);
  if (voidReason) return { kind: 'voided', pollId, voidReason };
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
    // Opening help is navigation only, never a mode selection.
    if (parseMenuChoice(names[0]) === 'menu') return { kind: 'menu', choice: 'menu' };
    const mode = parseSetupChoice(names[0], operator.setupByName?.());
    if (!mode) return { kind: 'ignore' };
    rememberAnsweredSetupPoll(operator, pollId);
    return { kind: 'setup', mode, pollId };
  }
  const item = queue && typeof queue.get === 'function' ? queue.get(pollId) : null;
  if (!item) {
    // Menu polls are not stored in the review queue: only the latest menu poll this process sent is answerable.
    const menu = parseMenuChoice(names[0]);
    if (menu) {
      return isLatestMenuPoll(operator, pollId)
        ? { kind: 'menu', choice: menu }
        : { kind: 'expired_menu', pollId };
    }
    const folded = String(names[0] || '').normalize('NFKC').trim();
    if (!/^\d/.test(folded) && parseSetupChoice(folded, true)) {
      if (isAnsweredSetupPoll(operator, pollId)) {
        // Safe correction: switching from automatic back to ask-me-first stays allowed.
        const nextMode = parseSetupChoice(folded, true);
        if (nextMode === 'guided' && operator?.mode?.() === 'auto' && !operator?.pinned?.()) {
          return { kind: 'setup', mode: 'guided', pollId };
        }
        return { kind: 'ignore' };
      }
      return { kind: 'expired', pollId };
    }
    const expiredChoice = /^\d/.test(folded)
      ? null
      : parseReviewChoice(folded) ||
        parseUnblockChoice(folded, true) ||
        (folded === UNBLOCK_PICK_CANCEL ? 'cancel' : null);
    return expiredChoice ? { kind: 'expired', pollId } : { kind: 'ignore' };
  }
  if (item.kind === 'unblock_pick') {
    if (item.resolved) return { kind: 'already', pollId };
    return { kind: 'unblock_pick', label: names[0], pollId };
  }
  if (item.kind === 'unblock') {
    const choice = parseUnblockChoice(names[0], item.safeFirstUnblock);
    if (!choice) return { kind: 'ignore' };
    if (item.resolved) return { kind: 'already', pollId, choice };
    return { kind: 'unblock', choice, pollId };
  }
  const choice = parseReviewChoice(names[0], item.safeFirstReview);
  if (!choice) return { kind: 'ignore' };
  const voidReason = voidedReviewReason(queue, pollId, item);
  if (voidReason) return { kind: 'voided', pollId, voidReason };
  if (item && item.resolved) return { kind: 'already', pollId, choice };
  return { kind: 'review', choice, pollId };
}

module.exports = {
  RECONFIGURE_COMMAND,
  normalizeOperatorText,
  rememberMenuPoll,
  hasActiveMenuPollKind,
  serializedId,
  messageIdOf,
  parentIdFromVote,
  voteChatId,
  selectedVoteNames,
  routeSelfText,
  routeVote,
};
