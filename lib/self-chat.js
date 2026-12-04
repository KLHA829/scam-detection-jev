'use strict';

const {
  parseReviewChoice,
  parseSetupChoice,
  parseUnblockChoice,
} = require('./review-prompt');
const { legacySerializedPollIdForStanza } = require('./legacy-poll-state');

const RECONFIGURE_COMMAND = '設定';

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

/**
 * @param {Object} [options]
 * @param {string} [options.body]
 * @param {string|null} [options.quotedId]
 * @param {any} [options.operator]
 * @param {any} [options.queue]
 * @param {string|null} [options.selfWid]
 */
function routeSelfText({ body, quotedId, operator, queue, selfWid = null } = {}) {
  const text = String(body || '').trim();
  if (text === RECONFIGURE_COMMAND) return { kind: 'reconfigure' };
  if (!quotedId) return { kind: 'ignore' };
  const legacyId = legacySerializedPollIdForStanza(quotedId, selfWid);
  const candidates = legacyId ? [quotedId, legacyId] : [quotedId];
  const setupId = candidates.find((id) =>
    operator && typeof operator.isSetupPoll === 'function' && operator.isSetupPoll(id));
  if (setupId) {
    const mode = parseSetupChoice(text);
    return mode ? { kind: 'setup', mode, pollId: setupId } : { kind: 'ignore' };
  }
  if (!queue || typeof queue.get !== 'function') return { kind: 'ignore' };
  /** @type {string|null} */
  let pollId = null;
  /** @type {import('./types').ReviewQueueRecord|null|undefined} */
  let item = null;
  for (const id of candidates) {
    item = queue.get(id);
    if (item) {
      pollId = id;
      break;
    }
  }
  if (!item) return { kind: 'ignore' };
  if (item.kind === 'unblock') {
    const choice = parseUnblockChoice(text);
    if (!choice) return { kind: 'ignore' };
    if (item.resolved) return { kind: 'already', pollId };
    return { kind: 'unblock', choice, pollId };
  }
  const choice = parseReviewChoice(text);
  if (!choice) return { kind: 'ignore' };
  if (item.voidReason) return { kind: 'voided', pollId };
  if (item.resolved) return { kind: 'already', pollId };
  return { kind: 'review', choice, pollId };
}

/**
 * @param {any} vote
 * @param {Object} [options]
 * @param {any} [options.operator]
 * @param {any} [options.queue]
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
  if (!queue || typeof queue.get !== 'function' || !queue.get(pollId)) return { kind: 'ignore' };
  const item = queue.get(pollId);
  if (item && item.kind === 'unblock') {
    const choice = parseUnblockChoice(names[0]);
    if (!choice) return { kind: 'ignore' };
    if (item.resolved) return { kind: 'already', pollId };
    return { kind: 'unblock', choice, pollId };
  }
  const choice = parseReviewChoice(names[0]);
  if (!choice) return { kind: 'ignore' };
  if (item && item.voidReason) return { kind: 'voided', pollId };
  if (item && item.resolved) return { kind: 'already', pollId };
  return { kind: 'review', choice, pollId };
}

module.exports = {
  RECONFIGURE_COMMAND,
  serializedId,
  messageIdOf,
  parentIdFromVote,
  selectedVoteNames,
  routeSelfText,
  routeVote,
};
