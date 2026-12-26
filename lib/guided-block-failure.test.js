'use strict';

require('../scripts/block-log-test-setup');

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { attachHandlers } = require('../whatsapp-bot');
const { createReviewQueue } = require('./store/review-queue');
const { createOperatorState } = require('./store/operator-mode');
const { createActionPacer } = require('./core/action-pacer');

const FAILURES = ['lookup', 'before-block', 'archive-reply', 'block-reply'];

describe('guided block failure recovery', () => {
  for (const failure of FAILURES) {
    it(`${failure} failure keeps queue state and operator notices consistent`, async (t) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guided-block-failure-'));
      const previousBlockLogPath = process.env.BOT_STATE_DB_PATH;
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      t.after(() => {
        if (previousBlockLogPath === undefined) delete process.env.BOT_STATE_DB_PATH;
        else process.env.BOT_STATE_DB_PATH = previousBlockLogPath;
      });

      process.env.BOT_STATE_DB_PATH = path.join(dir, 'blocks.jsonl');

      const archiveFails = failure === 'archive-reply';
      const dispatched = failure === 'block-reply';
      const filePath = path.join(dir, `queue-${failure}.json`);
      const queue = createReviewQueue({ filePath });
      queue.add({ pollId: 'poll-1', chatId: '85261110001@c.us', listName: '陳生', savedContact: true, resolved: false });
      let archived = false;
      const attempts = [];
      const sent = [];
      const archive = async () => {
        attempts.push('archive');
        if (archiveFails) throw new Error('archive failed');
        archived = true;
      };
      const block = async () => {
        attempts.push('block');
        throw new Error('block failed');
      };
      const transport = {
        info: { wid: { _serialized: 'me@c.us' } },
        handlers: {},
        on(event, fn) { this.handlers[event] = fn; },
        getSelfWid: () => 'me@c.us',
        async sendText(_wid, text) {
          sent.push(text);
          return { id: `sent-${sent.length}` };
        },
        async sendMessage(_wid, text) {
          sent.push(text);
          return { id: { _serialized: `sent-${sent.length}` } };
        },
        async sendPoll(_wid, poll) {
          sent.push(poll);
          return { id: `sent-${sent.length}` };
        },
        async getChat(id) {
          if (failure === 'lookup') throw new Error('lookup failed');
          return { id };
        },
        async getChatById(id) {
          return {
            id,
            archive,
            async getContact() {
              return { id, isMyContact: true, block };
            },
          };
        },
        async getChatContact(chat) {
          return { id: chat.id, isMyContact: true };
        },
        canBlockContact: () => dispatched,
        blockContact: block,
        async archiveChat() {
          await archive();
        },
      };
      attachHandlers(transport, {
        operator: createOperatorState({ env: {}, filePath: path.join(dir, 'mode.json') }),
        reviewQueue: queue,
        pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      });
      const vote = {
        selectedOptions: [{ name: '封鎖並封存' }],
        parentMessage: { id: { _serialized: 'poll-1' } },
      };
      await transport.handlers.vote_update(vote);
      const unblockPoll = sent.some((text) => typeof text !== 'string');
      const pollClosed = queue.get('poll-1').resolved;

      assert.equal(unblockPoll, dispatched);
      assert.equal(archived, failure === 'before-block');
      assert.equal(pollClosed, failure !== 'lookup');
      const recovered = createReviewQueue({ filePath });
      assert.equal(recovered.get('poll-1').resolved, pollClosed);
      if (failure === 'lookup') {
        assert.match(sent[0], /冇改動/);
        assert.deepEqual(attempts, []);
        return;
      }
      await transport.handlers.vote_update(vote);
      assert.deepEqual(attempts, [dispatched ? 'block' : 'archive']);
      if (dispatched) {
        assert.match(sent[0], /未能確認：封鎖/);
        assert.match(sent[1].name, /陳生（85261110001）/);
        assert.equal(recovered.findOpenUnblock().length, 1);
      } else {
        assert.match(sent[0], archiveFails ? /未能確認：收埋對話/ : /^🤖 未能封鎖，已收埋對話/);
        assert.equal(recovered.findOpenUnblock().length, 0);
      }
    });
  }
});
