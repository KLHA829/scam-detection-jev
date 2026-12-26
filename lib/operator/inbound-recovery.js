// @ts-check
'use strict';

const { appendBlockRecord, defaultBlockLogPath } = require('../store/block-log');
const { latestBlockChange } = require('./commands');
const { contactNameForBlock } = require('../core/block-policy');
const { sendUnblockPoll } = require('./handlers');
const { EFFECTS } = require('../store/inbound-decisions');
const log = require('../core/log');
const { sendBotText } = require('../core/bot-message');

/** @param {import('../store/inbound-decisions').InboundAttempt} row */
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
 * @param {import('../store/inbound-decisions').InboundAttempt} row
 * @param {NodeJS.ProcessEnv} env
 * @param {any} [stateDb]
 */
function recoverBlock(row, env, stateDb = null) {
  const file = stateDb || defaultBlockLogPath(env);
  const { at, accountId, chatId, digits, listName, confirmed } = row;
  const latest = latestBlockChange(accountId, chatId, env, { stateDb });
  const recorded = latest?.blocked === true && latest.inboundKey === row.key;
  if (!recorded && latest && latest.at >= at) return null;
  const uncertain = !recorded && !confirmed.includes('blockContact');
  const target = {
    chatId, digits, listName, savedContact: false,
    blockId: recorded ? latest.blockId : row.key,
    ...(uncertain ? { priorBlockId: latest?.blockId ?? null } : {}),
    // Leave an interrupted rename unknown. Undo then checks the exact
    // expected label on the live contact before attempting its removal.
    renamed: row.attempting === 'saveContactName' ? undefined : confirmed.includes('saveContactName'),
    contactName: contactNameForBlock(),
  };
  if (!recorded && confirmed.includes('blockContact')) {
    appendBlockRecord({
      ...target, at, accountId, inboundKey: row.key, blocked: true, interrupted: true,
      muted: confirmed.includes('muteChat'), archived: confirmed.includes('archiveChat'),
    }, file, { env });
  }
  return target;
}

/**
 * @param {import('../store/inbound-decisions').InboundAttempt} row
 * @param {import('./handlers').OperatorDeps & { isCurrent: () => boolean }} deps
 * @param {() => void} notified
 */
async function deliverInboundRecovery(row, { transport, pacer, reviewQueue, isCurrent, env = process.env, stateDb = null }, notified) {
  return pacer.exclusive(async () => {
    if (!isCurrent() || transport.getSelfWid() !== row.accountId) return false;
    const mayBeBlocked = row.confirmed.includes('blockContact') || row.attempting === 'blockContact';
    /** @type {ReturnType<typeof recoverBlock>} */
    let target = null;
    if (mayBeBlocked) {
      try {
        target = recoverBlock(row, env, stateDb);
        if (!target) return true;
      } catch (err) {
        log.error('cannot reconcile interrupted block log', { code: err.code });
      }
    }
    if (!row.notified) {
      await sendBotText(transport, row.accountId, recoveryText(row));
      notified();
    }
    if (!mayBeBlocked) return true;
    if (!target || !isCurrent()) return false;
    const existing = reviewQueue?.findOpenUnblock?.().find((item) =>
      item.chatId === row.chatId && item.blockId === target?.blockId);
    if (existing) {
      // The queue retains sent polls in memory after a failed save. Require a durable retry.
      reviewQueue.add(existing);
      return true;
    }
    const id = await sendUnblockPoll(transport, reviewQueue, pacer, target);
    return Boolean(id && isCurrent());
  });
}

module.exports = { deliverInboundRecovery };
