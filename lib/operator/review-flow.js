'use strict';

const log = require('../core/log');
const { reviewPerson } = require('../core/decision-person');
const { blockAndRename } = require('../clients/wa-actions');
const { loadSenderContact } = require('./sender-contact');
const { applyReviewChoice } = require('./apply-review-choice');
const guided = require('./guided-action');
const { buildActionNotice } = require('../core/action-notice');
const { sendBotText } = require('../core/bot-message');
const { beginWarning, sendReviewExplanation } = require('../pipeline/review-guide');
const { firstContactWarning, UNIDENTIFIED_WARNING } = require('../core/review-prompt');
const { selfWid } = require('./menu-flow');
const { consumeChoice, finishGuidedChoice, sendUnblockPoll } = require('./unblock-flow');

/**
 * @param {import('./flow-types').OperatorTransport} transport
 * @param {any} result
 * @param {import('./flow-types').ActionNoticeOptions} options
 */
async function sendActionNotice(transport, result, {
  maskClient, maskCache, llmReview, env, listName, pacer, reviewQueue, isCurrent = () => true,
}) {
  const action = result && result.decision && result.decision.action;
  if (!result || result.ignored || result.deferred) return;
  const warnFirstContact = result.decision?.warnFirstContact;
  if (!warnFirstContact && action !== 'archive' && action !== 'block') return;
  const wid = selfWid(transport);
  if (!wid) {
    log.warn('self chat unavailable; action notice not sent', { chatId: log.redactId(result.chatId) });
    return;
  }
  const blocked = action === 'block' ? Boolean(result.blocked) : false;
  try {
    const canExplain = beginWarning(reviewQueue || pacer, isCurrent);
    if (warnFirstContact) {
      await pacer.exclusive(async () => {
        if (isCurrent()) await sendBotText(transport, wid, firstContactWarning(result.formattedNumber));
      });
      return;
    }
    const notice = buildActionNotice({
      action,
      blocked,
      archived: Boolean(result.archived),
      listName,
      digits: result.formattedNumber,
      decision: result.decision,
      heuristic: result.heuristic,
      offerUnblock: blocked,
    });
    let receiptSent = false;
    const pollId = await pacer.exclusive(async () => {
      try {
        await sendBotText(transport, wid, notice);
        receiptSent = true;
      } catch (err) {
        log.error('action notice failed', {
          chatId: log.redactId(result.chatId),
          error: err && err.message ? err.message : String(err),
        });
      }
      if (result.blocked) {
        return sendUnblockPoll(transport, reviewQueue, pacer, {
          ...result,
          listName,
          digits: result.formattedNumber,
          contactName: result.decision && result.decision.contactName,
          renamed: result.renamed,
          savedContact: result.savedContact,
        });
      }
    });
    if (!receiptSent) return { pollId };
    return {
      pollId,
      explanation: sendReviewExplanation({
        messages: result.reviewMessages, maskClient, maskCache, llmReview, env,
        digits: result.formattedNumber, queue: reviewQueue, pollId, isCurrent: canExplain,
        sendText: (text) => sendBotText(transport, wid, text),
        exclusive: (fn) => pacer.exclusive(fn),
      }),
    };
  } catch (err) {
    log.error('action notice failed', {
      chatId: log.redactId(result.chatId),
      error: err && err.message ? err.message : String(err),
    });
  }
}

/**
 * @param {import('./flow-types').OperatorTransport} transport
 * @param {import('./flow-types').ReviewQueue} queue
 * @param {import('./flow-types').ActionPacer} pacer
 * @param {string} choice
 * @param {string} pollId
 * @param {{botContactNames?: any, env?: NodeJS.ProcessEnv, isCurrent?: () => boolean, operator?: any, stateDb?: any}} [options]
 * @returns {Promise<void>}
 */
async function confirmReviewChoice(transport, queue, pacer, choice, pollId, { botContactNames, env = process.env, isCurrent, operator, stateDb = null } = {}) {
  const pending = queue.get(pollId);
  if (pending && !pending.resolved && !reviewPerson(pending)) {
    const owner = selfWid(transport);
    if (!owner || (pending.accountId && pending.accountId !== owner)) return;
    queue.retire?.(pollId, 'unidentified');
    await pacer.exclusive(() => sendBotText(transport, owner, UNIDENTIFIED_WARNING));
    return;
  }
  const claimed = await consumeChoice(transport, queue, pacer, pollId, 'review', env, choice, stateDb);
  if (!claimed) return;
  const { wid, record } = claimed;
  const tracked = guided.trackGuidedAction(transport, queue, record, env, isCurrent, stateDb);
  const { client } = tracked;
  const result = await applyReviewChoice(record, choice, {
    env,
    stateDb,
    accountId: wid,
    actionId: record.guidedAction.id,
    observePerson: tracked.observePerson,
    isCurrent: tracked.current,
    exclusive: (fn) => pacer.exclusive(fn),
    pause: () => pacer.pause(),
    getChat: (id) => client.getChat(id),
    getContact: async (chat) => {
      const contact = await client.getChatContact(chat);
      return (await loadSenderContact(client, { senderId: record.chatId, contact, botContactNames })) || contact;
    },
    refreshContact: async (chat) =>
      loadSenderContact(client, {
        senderId: record.chatId,
        contact: await client.getChatContact(chat),
        botContactNames,
      }),
    botContactNames,
    archiveChat: async (chat) => {
      await client.archiveChat(chat);
    },
    blockContact: ({ chat, contact, record: row, contactName, canRenameContact, isCurrent: canWrite }) =>
      blockAndRename({
        client,
        contact,
        chat,
        digits: row.digits,
        contactName,
        canRenameContact,
        isCurrent: canWrite,
        pause: () => pacer.pause(),
        botContactNames,
        extraIds: [record.chatId],
      }),
  });
  await finishGuidedChoice(transport, queue, pacer, record, result, tracked, env, false, isCurrent, operator, stateDb);
}

module.exports = {
  sendActionNotice,
  confirmReviewChoice,
};
