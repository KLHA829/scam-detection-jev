// @ts-check
'use strict';

const { appendBlockRecord, defaultBlockLogPath, scanBlockRecordsBackward } = require('./block-log');
const { contactNameForBlock } = require('./block-policy');
const { sendUnblockPoll } = require('./operator-handlers');
const { EFFECTS } = require('./inbound-decisions');
const log = require('./log');

/** @param {import('./inbound-decisions').InboundAttempt} row */
function recoveryText(row) {
  const who = [row.listName, row.digits].filter(Boolean).join(' · ') || '未能確認電話號碼';
  const lines = [`請檢查上次嘅處理結果：${who}`];
  if (row.confirmed.length) lines.push(`當時已完成：${row.confirmed.map((name) => EFFECTS.get(name)).join('、')}`);
  if (row.attempting) lines.push(`未能確認：${EFFECTS.get(row.attempting)}`);
  lines.push('我冇再做一次。');
  if (row.attempting === 'archiveChat' || row.confirmed.includes('archiveChat')) {
    lines.push('搵唔到對話，可以喺 WhatsApp「已封存」入面搵返。');
  }
  return lines.join('\n');
}

/**
 * A crash after a confirmed block can precede the ordinary block log. Repair
 * that gap once, without reviving an entry superseded by an owner decision.
 * @param {import('./inbound-decisions').InboundAttempt} row
 * @param {NodeJS.ProcessEnv} env
 */
function recoverBlock(row, env) {
  const file = defaultBlockLogPath(env);
  const { at, accountId, chatId, digits, listName, confirmed } = row;
  let recorded = false;
  let superseded = false;
  scanBlockRecordsBackward(file, (entry) => {
    if (entry.accountId !== accountId || entry.chatId !== chatId || (!entry.blocked && !entry.unblocked)) return true;
    if (entry.at >= at) {
      recorded = entry.blocked === true;
      superseded = entry.unblocked === true || (recorded && entry.inboundKey !== row.key);
    }
    return false;
  });
  if (superseded) return null;
  const target = {
    chatId, digits, listName, savedContact: false,
    renamed: confirmed.includes('saveContactName'),
    contactName: contactNameForBlock(),
  };
  if (!recorded && confirmed.includes('blockContact')) {
    appendBlockRecord({
      ...target, at, accountId, inboundKey: row.key, blocked: true, interrupted: true,
      muted: confirmed.includes('muteChat'), archived: confirmed.includes('archiveChat'),
    }, file);
  }
  return target;
}

/**
 * @param {import('./inbound-decisions').InboundAttempt} row
 * @param {import('./operator-handlers').OperatorDeps & { isCurrent: () => boolean }} deps
 * @param {() => void} notified
 */
async function deliverInboundRecovery(row, { transport, pacer, reviewQueue, isCurrent, env = process.env }, notified) {
  return pacer.exclusive(async () => {
    if (!isCurrent() || transport.getSelfWid() !== row.accountId) return false;
    const mayBeBlocked = row.confirmed.includes('blockContact') || row.attempting === 'blockContact';
    /** @type {ReturnType<typeof recoverBlock>} */
    let target = null;
    if (mayBeBlocked) {
      try {
        target = recoverBlock(row, env);
        if (!target) return true;
      } catch (err) {
        log.error('cannot reconcile interrupted block log', { code: err.code });
      }
    }
    if (!row.notified) {
      await transport.sendText(row.accountId, recoveryText(row));
      notified();
    }
    if (!mayBeBlocked) return true;
    if (!target || !isCurrent()) return false;
    const existing = reviewQueue?.findOpenUnblock?.().find((item) => item.chatId === row.chatId);
    if (existing) {
      // The queue retains sent polls in memory after a failed save. Require a durable retry.
      reviewQueue.add(existing);
      return true;
    }
    const id = await sendUnblockPoll(transport, reviewQueue, pacer, { ...target, askedAgain: true });
    return Boolean(id && isCurrent());
  });
}

module.exports = { deliverInboundRecovery };
