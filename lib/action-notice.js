'use strict';

const { GUIDE_UNAVAILABLE, GUIDE_HEADING, reasonLines } = require('./review-prompt');
const { explainSuspicion } = require('./review-guide');

const PHONE_UNRESOLVED = '電話：搵唔到號碼';

function textOf(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text || '';
}

/**
 * Name shown in the chat list before a block renames the contact to 封鎖·…
 * Saved contacts use the address-book name. Everyone else uses the push name.
 */
function chatListName(contact, msg) {
  const savedName = textOf(contact && contact.name);
  const push =
    textOf(msg && msg.notifyName) ||
    textOf(msg && msg._data && msg._data.notifyName) ||
    textOf(contact && contact.pushname);
  if (contact && contact.isMyContact && savedName) return savedName;
  return push || savedName || '';
}

function headline(action, blocked, archived) {
  const archiveFailed = archived === false;
  if (action === 'archive') return archiveFailed ? '封存未完成' : '已封存，未封鎖';
  if (action === 'block') {
    if (blocked === false && archiveFailed) return '封鎖未完成，封存未完成';
    if (blocked === false) {return archived === true
      ? '封鎖未完成，對話已封存'
      : '封鎖未完成，對話已嘗試封存';}
    if (archiveFailed) return '已封鎖，封存未完成';
    return '已封鎖並封存';
  }
  return '';
}

function reviewHeadline(action, blocked, archived) {
  if (action === 'archive') return archived ? '已收埋對話（冇封鎖）' : '未能收埋對話（冇封鎖）';
  if (!blocked) return archived ? '未能封鎖，已收埋對話' : '未能封鎖，亦未能收埋對話';
  return archived ? '已封鎖同收埋對話' : '已封鎖，未能收埋對話';
}

/**
 * @param {Object} [options]
 * @param {string} [options.action]
 * @param {boolean} [options.blocked]
 * @param {boolean} [options.archived]
 * @param {string|null} [options.listName]
 * @param {string|null} [options.digits]
 * @param {string|null} [options.heuristicId]
 * @param {import('./types').HeuristicResult} [options.heuristic]
 * @param {string|null} [options.archiveReason]
 * @param {import('./types').IncomingDecision} [options.decision]
 * @param {boolean} [options.includeGuide]
 * @param {string|null} [options.guide]
 * @param {boolean} [options.offerUnblock]
 * @param {boolean} [options.review]
 */
function buildActionNotice({
  action,
  blocked = true,
  archived,
  listName,
  digits,
  heuristicId,
  heuristic,
  archiveReason,
  decision,
  includeGuide = false,
  guide = null,
  offerUnblock = false,
  review = false,
} = {}) {
  const act = action || (decision && decision.action) || '';
  const title = review ? reviewHeadline(act, blocked, archived) : headline(act, blocked, archived);
  if (!title) return '';

  const lines = [title];
  const name = textOf(listName);
  lines.push(name ? `邊個：${name}` : '邊個：未知');
  const phone = textOf(digits);
  lines.push(phone ? `電話：${phone}` : PHONE_UNRESOLVED);

  const heuristicKey =
    (heuristic && heuristic.hit && heuristic.id) ||
    heuristicId ||
    (decision && decision.heuristicId) ||
    null;
  lines.push(...reasonLines(heuristicKey, archiveReason || (decision && decision.archiveReason) || null));

  if (blocked === true && offerUnblock) {
    lines.push('如果封錯咗，喺下面揀「解除封鎖」。解除之後，對話可能仲係收埋咗（封存）。');
  }

  if (includeGuide) {
    lines.push('');
    lines.push(`${GUIDE_HEADING}\n${guide || GUIDE_UNAVAILABLE}`);
  }
  return lines.join('\n');
}

/**
 * Ask for a Cantonese note from the masked transcript only, then attach the
 * chat-list name and phone on this machine. Those two fields are not arguments
 * to the mask call or the chat API.
 * @param {Record<string, any>} [options]
 */
async function composeActionNotice({
  messages,
  maskClient,
  maskCache,
  llmOptions,
  env,
  ...identity
} = {}) {
  const list = Array.isArray(messages)
    ? messages.map((line) => String(line || '').trim()).filter(Boolean)
    : [];
  const explained = list.length
    ? await explainSuspicion({ messages: list, maskClient, maskCache, llmOptions, env })
    : null;
  const guide = explained && explained.guide ? explained.guide : null;
  return {
    text: buildActionNotice({ ...identity, includeGuide: true, guide }),
    guide,
  };
}

module.exports = {
  PHONE_UNRESOLVED,
  chatListName,
  buildActionNotice,
  composeActionNotice,
};
