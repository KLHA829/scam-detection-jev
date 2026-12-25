'use strict';

const { SAFETY_ADVICE, reasonLines } = require('./review-prompt');

const PHONE_UNRESOLVED = '電話：搵唔到號碼';
const ARCHIVE_RECOVERY_HELP = '想搵返個對話？喺 WhatsApp 聊天列表最底（有啲手機會喺最頂）撳「已封存」，入面打開個對話，再撳「取消封存」。';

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
  if (action === 'archive') return archiveFailed ? '收埋未完成' : '已收埋對話，未封鎖';
  if (action === 'block') {
    if (blocked === false && archiveFailed) return '封鎖未完成，收埋亦未完成';
    if (blocked === false) {return archived === true
      ? '封鎖未完成，對話已收埋'
      : '封鎖未完成，對話未收埋';}
    if (archiveFailed) return '已封鎖，收埋未完成';
    return '已封鎖並收埋對話';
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
  offerUnblock = false,
  review = false,
} = {}) {
  const act = action || (decision && decision.action) || '';
  const title = review ? reviewHeadline(act, blocked, archived) : headline(act, blocked, archived);
  if (!title) return '';

  const lines = [title];
  if (!review) lines.push(SAFETY_ADVICE);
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

  if (act === 'archive' && archived !== false) {
    lines.push(ARCHIVE_RECOVERY_HELP);
  }

  if (blocked === true && offerUnblock) {
    lines.push('如果封錯咗，喺下面揀「解除封鎖」。解除之後，對話可能仲係收埋咗，可以喺 WhatsApp「已封存」入面搵返。');
  }

  return lines.join('\n');
}

module.exports = {
  PHONE_UNRESOLVED,
  ARCHIVE_RECOVERY_HELP,
  chatListName,
  buildActionNotice,
};
