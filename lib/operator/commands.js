// @ts-check
'use strict';

const { defaultBlockLogPath, scanBlockRecordsBackward } = require('../store/block-log');
const { personLabel } = require('../core/decision-person');
const { URGENT_HELP } = require('../core/operator-help');
const { stripBotPrefix } = require('../core/bot-message');

const RECONFIGURE_COMMAND = '設定';

// What the menu's 「點用」 shows: no commands to remember.
const OPERATOR_GUIDE_TEXT = [
  `有事想搵人幫手，撳下面「${URGENT_HELP.label}」。`,
  '想知上次幾時成功檢查訊息，撳「睇檢查狀態」。你唔使打字，撳問卷就得。',
  '檢查到可疑訊息，我會喺呢度話你知，或者出問卷問你點做。冇提醒唔代表安全。',
  '如果我封鎖錯咗人，喺封鎖通知下面嘅問卷揀「解除封鎖」。',
  '想改處理方式、睇返封鎖咗邊個，撳下面選單。',
  '搵唔返選單？亦可以喺呢度直接打「選單」。',
  '私隱：訊息送去 AI 之前，會先喺呢部機遮走個人資料。對方個名同電話只會喺呢部機加落通知度，唔會送出去。',
].join('\n');

// Typed 「幫助」 adds the command list for whoever maintains the install.
const OPERATOR_HELP_TEXT = [
  OPERATOR_GUIDE_TEXT,
  '',
  '打字指令（唔記都得）：',
  '選單 / menu — 開選單求助，未揀設定都用得',
  '狀態 / status — 睇檢查狀態同處理方式',
  '暫停 / pause — 暫停自動封鎖、收埋對話同改聯絡人名',
  '恢復 / resume — 恢復自動處理',
  '解除 [電話號碼] — 搵返對方，再喺問卷確認解除封鎖',
  '解除 — 揀人，再核對名同電話號碼',
  '保持 / keep — 有待決定嘅解除問題時保持封鎖',
  '最近封鎖 / blocks — 列出最近封鎖',
  '幫助 / help — 顯示呢段說明',
  '設定 — 改處理方式',
].join('\n');

/**
 * Operator text as the parsers expect it: NFKC folds full-width digits,
 * letters, punctuation, and ideographic space (`２`, `ｈｅｌｐ`, U+3000) to ASCII.
 * @param {unknown} body
 * @returns {string}
 */
function normalizeOperatorText(body) {
  return stripBotPrefix(String(body || '')).normalize('NFKC').trim();
}

function normalizeDigits(value) {
  return value == null ? '' : String(value).normalize('NFKC').replace(/\D/g, '');
}

function exactNumber(stored, query) {
  return stored === query || query === '00' + stored;
}

function digitsMatch(stored, query) {
  const s = normalizeDigits(stored);
  const q = normalizeDigits(query);
  if (!q || !s) return false;
  return s.endsWith(q) || exactNumber(s, q);
}

function blockDisplayName(record) {
  if (!record) return null;
  return record.listName || record.pushName || null;
}

function parseOperatorCommand(body) {
  const text = normalizeOperatorText(body);
  if (!text) return { kind: 'ignore' };
  if (/^(幫助|help)$/i.test(text)) return { kind: 'help' };
  if (/^(狀態|status)$/i.test(text)) return { kind: 'status' };
  if (/^(暫停|pause)$/i.test(text)) return { kind: 'pause' };
  if (/^(恢復|resume)$/i.test(text)) return { kind: 'resume' };
  if (/^(最近封鎖|blocks)$/i.test(text)) return { kind: 'list_blocks' };
  if (/^(保持|keep)$/i.test(text)) return { kind: 'keep_blocked' };
  const unblockMatch = text.match(/^(?:解除|unblock)(?:\s+(.+))?$/i);
  if (unblockMatch) {
    const rest = (unblockMatch[1] || '').trim();
    if (!rest) return { kind: 'unblock', digits: null };
    if (!/^\+?[\d\s()-]+$/.test(rest)) return { kind: 'ignore' };
    const digits = normalizeDigits(rest);
    if (!digits) return { kind: 'ignore' };
    return { kind: 'unblock', digits };
  }
  return { kind: 'ignore' };
}

function isMenuCommand(text) {
  return /^(選單|menu|求助|點用)$/i.test(text);
}

function shouldProcessSelfMessageBody(body, hasQuotedMsg) {
  if (hasQuotedMsg) return true;
  const text = normalizeOperatorText(body);
  return text === RECONFIGURE_COMMAND || isMenuCommand(text) || parseOperatorCommand(text).kind !== 'ignore';
}

/**
 * @param {unknown} digits
 * @param {{ env?: NodeJS.ProcessEnv, openUnblockPolls?: Array<Record<string, any>>, accountId?: string | null, stateDb?: any }} [options]
 */
function resolveUnblockCommand(digits, { env = process.env, openUnblockPolls = [], accountId = null, stateDb = null } = {}) {
  const query = normalizeDigits(digits);
  const recentBlocks = loadRecentBlocksForCommands(
    env,
    query ? Infinity : 20,
    {
      ...(query ? { filter: (row) => digitsMatch(row.digits, query) } : {}),
      ...(accountId ? { accountId } : {}),
      ...(stateDb ? { stateDb } : {}),
    },
  );
  return resolveUnblockTarget(digits, { openUnblockPolls, recentBlocks });
}

/**
 * @param {unknown} digits
 * @param {{ openUnblockPolls?: Array<Record<string, any>>, recentBlocks?: Array<Record<string, any>> }} [options]
 */
function resolveUnblockTarget(digits, { openUnblockPolls = [], recentBlocks = [] } = {}) {
  recentBlocks = activeBlockRecords(recentBlocks);
  const query = normalizeDigits(digits);

  if (!query) {
    const open = openUnblockPolls.filter((row) => row && row.chatId);
    if (open.length === 1) {
      return { kind: 'poll', pollId: open[0].pollId, record: open[0] };
    }
    if (open.length > 1) {
      return { kind: 'ambiguous', candidates: open.map(pollRowToCandidate) };
    }
    const blocked = recentBlocks.filter((row) => row && row.blocked !== false && row.chatId);
    if (blocked.length === 0) return { kind: 'not_found' };
    const latest = blocked[blocked.length - 1];
    return { kind: 'record', record: logRowToRecord(latest) };
  }

  const matches = [];
  const seen = new Set();
  const exactKeys = new Set([...openUnblockPolls, ...recentBlocks]
    .filter((row) => row && row.digits && exactNumber(normalizeDigits(row.digits), query))
    .map((row) => row.chatId || row.pollId)
    .filter(Boolean));
  function addCandidate(candidate) {
    const key = candidate.chatId || candidate.pollId;
    if (exactKeys.size > 0 && !exactKeys.has(key)) return;
    if (!key || seen.has(key)) return;
    seen.add(key);
    matches.push(candidate);
  }

  for (const poll of openUnblockPolls) {
    if (poll && digitsMatch(poll.digits, query)) {
      addCandidate({
        source: 'poll',
        blockId: poll.blockId,
        ...(poll.priorBlockId !== undefined ? { priorBlockId: poll.priorBlockId } : {}),
        pollId: poll.pollId,
        chatId: poll.chatId,
        digits: poll.digits,
        contactName: poll.contactName,
        blockContactName: poll.blockContactName,
        renamed: poll.renamed,
        savedContact: poll.savedContact,
        listName: poll.listName,
        displayName: blockDisplayName(poll),
      });
    }
  }

  for (const row of [...recentBlocks].reverse()) {
    if (!row || row.blocked === false || !row.chatId) continue;
    if (!digitsMatch(row.digits, query)) continue;
    addCandidate({
      source: 'log',
      blockId: row.blockId,
      chatId: row.chatId,
      digits: row.digits,
      contactName: row.contactName,
      blockContactName: row.blockContactName || row.contactName,
      renamed: row.renamed,
      savedContact: row.savedContact,
      listName: blockDisplayName(row),
      displayName: blockDisplayName(row),
    });
  }

  if (matches.length === 0) return { kind: 'not_found' };
  if (matches.length === 1) {
    const only = matches[0];
    if (only.source === 'poll') {
      return { kind: 'poll', pollId: only.pollId, record: only };
    }
    return { kind: 'record', record: logRowToRecord(only) };
  }
  return { kind: 'ambiguous', candidates: matches };
}

function pollRowToCandidate(poll) {
  return {
    source: 'poll',
    pollId: poll.pollId,
    chatId: poll.chatId,
    digits: poll.digits,
    blockContactName: poll.blockContactName || poll.contactName,
    renamed: poll.renamed,
    savedContact: poll.savedContact,
    displayName: blockDisplayName(poll),
  };
}

function logRowToRecord(row) {
  return {
    blockId: row.blockId,
    chatId: row.chatId,
    digits: row.digits,
    contactName: row.contactName,
    blockContactName: row.blockContactName || row.contactName,
    renamed: row.renamed,
    savedContact: row.savedContact,
    listName: blockDisplayName(row),
  };
}

/**
 * Poll options for picking someone to unblock: newest first, one per chat, unique labels.
 * @param {Array<Record<string, any>>} records
 * @param {{ limit?: number }} [options]
 * @returns {Array<{ label: string, record: Record<string, any>, at?: string }>}
 */
function unblockPickCandidates(records, { limit = 10 } = {}) {
  const seenChats = new Set();
  const seenLabels = new Set();
  const out = [];
  for (const row of activeBlockRecords(records).reverse()) {
    if (!row.chatId || seenChats.has(row.chatId)) continue;
    seenChats.add(row.chatId);
    const base = personLabel(row);
    let label = base;
    for (let n = 2; seenLabels.has(label); n += 1) label = `${base} (${n})`;
    seenLabels.add(label);
    out.push({ label, record: logRowToRecord(row), at: row.at });
    if (out.length >= limit) break;
  }
  return out;
}

function formatRecentBlocksList(records, { limit = 5 } = {}) {
  const blocked = activeBlockRecords(records);
  const slice = blocked.slice(-limit);
  if (slice.length === 0) return '最近冇封鎖紀錄。';
  const lines = slice.reverse().map(personLabel);
  return ['最近封鎖：', ...lines].join('\n');
}

function formatAmbiguousUnblock(candidates) {
  const lines = candidates.slice(0, 10).map(personLabel);
  return ['有多個符合，請打「解除」再打完整電話號碼：', ...lines].join('\n');
}

function formatAmbiguousKeepBlocked(candidates) {
  const lines = candidates.slice(0, 10).map(personLabel);
  return ['有多個待決定嘅解除封鎖問題，請喺想保持封鎖嗰張問卷揀「保持封鎖」：', ...lines].join('\n');
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @param {number} [limit]
 * @param {{ filter?: (row: Record<string, any>) => boolean, accountId?: string | null, stateDb?: any }} [options]
 */
function loadRecentBlocksForCommands(env = process.env, limit = 20, options = {}) {
  const rawLimit = Number(limit);
  const max = Number.isFinite(rawLimit)
    ? Math.max(1, rawLimit || 20)
    : rawLimit === Infinity
      ? Infinity
      : 20;
  const filter = options && typeof options.filter === 'function' ? options.filter : null;
  const accountId = options && typeof options.accountId === 'string' && options.accountId.trim()
    ? options.accountId.trim()
    : null;
  const stateDb = options && options.stateDb ? options.stateDb : null;
  const unblockedForSelf = new Set();
  const unblockedByOther = new Set();
  const rows = [];
  scanBlockRecordsBackward(stateDb || defaultBlockLogPath(env), (row, offset) => {
    if (!row) return true;
    const isForeign = Boolean(accountId && row.accountId && row.accountId !== accountId);
    if (row.unblocked === true || row.uncertain) {
      if (isForeign) unblockedByOther.add(row.chatId);
      else unblockedForSelf.add(row.chatId);
      return true;
    }
    if (isForeign) {
      if (row.blocked !== false) unblockedByOther.delete(row.chatId);
      return true;
    }
    if (row.blocked === false || unblockedForSelf.has(row.chatId)) return true;
    if (!row.accountId && unblockedByOther.has(row.chatId)) return true;
    if (filter && !filter(row)) return true;
    rows.push({ ...row, blockId: blockRevision(row, offset) });
    return rows.length < max;
  });
  return rows.reverse();
}

// The JSONL log is append-only. Legacy entries can share (or lack) a timestamp.
function blockRevision(row, offset) {
  return row.blockId || `legacy:${offset}:${row.at || ''}:${row.digits || ''}`;
}

/** @param {string} accountId @param {string} chatId @param {NodeJS.ProcessEnv} [env] @param {{ stateDb?: any }} [options] @returns {Record<string, any>|null} */
function latestBlockChange(accountId, chatId, env = process.env, { stateDb = null } = {}) {
  /** @type {Record<string, any>|null} */
  let latest = null;
  scanBlockRecordsBackward(stateDb || defaultBlockLogPath(env), (row, offset) => {
    if (row.chatId !== chatId || (row.accountId && row.accountId !== accountId)) return true;
    if (row.blocked === false && !row.unblocked && !row.uncertain) return true;
    latest = { ...row, blockId: blockRevision(row, offset) };
    return false;
  });
  return latest;
}

function activeBlockRecords(records) {
  const unblocked = new Set();
  return [...records].reverse().filter((row) => {
    if (!row) return false;
    if (row.unblocked === true || row.uncertain) {
      unblocked.add(row.chatId);
      return false;
    }
    return row.blocked !== false && !unblocked.has(row.chatId);
  }).reverse();
}

module.exports = {
  RECONFIGURE_COMMAND,
  OPERATOR_GUIDE_TEXT,
  OPERATOR_HELP_TEXT,
  normalizeOperatorText,
  parseOperatorCommand,
  isMenuCommand,
  shouldProcessSelfMessageBody,
  resolveUnblockTarget,
  resolveUnblockCommand,
  unblockPickCandidates,
  formatRecentBlocksList,
  formatAmbiguousUnblock,
  formatAmbiguousKeepBlocked,
  loadRecentBlocksForCommands,
  latestBlockChange,
  digitsMatch,
};
