'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

async function siblingUnblockScenario({ root = path.resolve(__dirname, '../..'), choice = '解除封鎖' } = {}) {
  const { attachHandlers } = require(path.join(root, 'whatsapp-bot'));
  const { createReviewQueue } = require(path.join(root, 'lib/store/review-queue'));
  const { createOperatorState } = require(path.join(root, 'lib/store/operator-mode'));
  const { createActionPacer } = require(path.join(root, 'lib/core/action-pacer'));
  const { resolveUnblockTarget } = require(path.join(root, 'lib/operator/commands'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sibling-unblock-'));
  const previousLog = process.env.BOT_STATE_DB_PATH;
  process.env.BOT_STATE_DB_PATH = path.join(dir, 'blocks.jsonl');
  try {
    const env = { BOT_STATE_DB_PATH: process.env.BOT_STATE_DB_PATH };
    const queue = createReviewQueue({ filePath: path.join(dir, 'queue.json') });
    const chatId = '85290000000@c.us';
    let unblockCalls = 0;
    let blockCalls = 0;
    let sent = 0;
    const transport = {
      handlers: {},
      on(event, fn) { this.handlers[event] = fn; },
      getSelfWid: () => 'me@c.us',
      async isSelfChatId(id) { return id === 'me@c.us'; },
      async sendText() { return { id: `sent-${++sent}` }; },
      async sendPoll() { return { id: `sent-${++sent}` }; },
      async getChat(id) { return { id }; },
      async getChatContact(chat) { return { id: chat.id, isMyContact: false }; },
      async archiveChat() {},
      async muteChat() { return true; },
      async unmuteChat() { return true; },
      canBlockContact: () => true,
      async blockContact() { blockCalls++; },
      canUnblockContact: () => true,
      async unblockContact() { unblockCalls++; },
    };
    attachHandlers(transport, {
      env,
      operator: createOperatorState({ env: { ...env, OPERATOR_MODE: 'guided' }, filePath: path.join(dir, 'mode.json') }),
      reviewQueue: queue,
      pacer: createActionPacer({ env: { ...env, WA_ACTION_GAP_MS: '0' } }),
    });
    const vote = (pollId, label) => transport.handlers.vote_update({
      selectedOptions: [{ name: label }], parentMessage: { id: { _serialized: pollId } },
    });
    for (const pollId of ['review-1', 'review-2']) {
      queue.add({ pollId, chatId, digits: '85290000000', resolved: false });
      await vote(pollId, '封鎖並封存');
    }
    const polls = queue.findOpenUnblock();
    if (polls.length !== 2) throw new Error(`Expected two guided unblock polls, got ${polls.length}`);
    // A reply to the newer block closes both polls, even if both arrived in the same millisecond.
    polls.sort((a, b) => Number(b.pollId.slice(5)) - Number(a.pollId.slice(5)));
    await vote(polls[0].pollId, choice);
    // Isolate pending-poll resolution from the independent block-history fallback (#105).
    process.env.BOT_STATE_DB_PATH = env.BOT_STATE_DB_PATH = path.join(dir, 'poll-only-history.jsonl');
    const secondPending = !queue.get(polls[1].pollId).resolved;
    const bareTarget = resolveUnblockTarget(null, { openUnblockPolls: queue.findOpenUnblock(), recentBlocks: [] }).kind;
    await transport.handlers.message_create({
      fromMe: true, type: 'chat', body: '解除', hasQuotedMsg: false,
      async getChat() { return { id: 'me@c.us' }; },
      async getContact() { return { isMe: true }; },
    });
    await vote(polls[1].pollId, '解除封鎖');
    return { choice, blockCalls, secondPending, bareTarget, unblockCalls };
  } finally {
    if (previousLog == null) delete process.env.BOT_STATE_DB_PATH;
    else process.env.BOT_STATE_DB_PATH = previousLog;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { siblingUnblockScenario };
