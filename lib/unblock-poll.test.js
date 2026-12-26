'use strict';

require('../scripts/block-log-test-setup');

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createReviewQueue } = require('./store/review-queue');
const { parseUnblockChoice } = require('./core/review-prompt');
const { routeSelfText, routeVote } = require('./operator/self-chat');
const { applyUnblockChoice } = require('./operator/apply-review-choice');
const { unblockContact } = require('./clients/wa-actions');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'unblock-poll-'));
}

describe('unblock poll routing', () => {
  it('maps unblock poll labels and routes votes separately from guided review', () => {
    assert.equal(parseUnblockChoice('解除封鎖'), 'unblock');
    assert.equal(parseUnblockChoice('2'), 'keep');
    const queue = createReviewQueue({ filePath: path.join(tempDir(), 'q.json') });
    queue.add({ pollId: 'ub-1', kind: 'unblock', chatId: 'c1', resolved: false });
    queue.add({ pollId: 'ub-2', kind: 'unblock', safeFirstUnblock: true, chatId: 'c3', resolved: false });
    queue.add({ pollId: 'rv-1', chatId: 'c2', resolved: false });
    assert.equal(routeSelfText({ body: '1', quotedId: 'ub-1', queue }).kind, 'unblock');
    assert.equal(routeSelfText({ body: '１', quotedId: 'ub-1', queue }).choice, 'unblock');
    assert.equal(routeSelfText({ body: '１', quotedId: 'ub-2', queue }).choice, 'keep');
    assert.equal(routeSelfText({ body: '2', quotedId: 'ub-2', queue }).choice, 'unblock');
    assert.equal(routeSelfText({ body: '1 解除封鎖', quotedId: 'ub-2', queue }).kind, 'ignore');
    assert.equal(routeSelfText({ body: '1', quotedId: 'rv-1', queue }).kind, 'review');
    assert.equal(
      routeVote(
        { selectedOptions: [{ name: '解除封鎖' }], parentMessage: { id: 'ub-1' } },
        { queue },
      ).kind,
      'unblock',
    );
  });

  it('calls unblockContact when the operator chooses 解除封鎖', async () => {
    let unblocked = false;
    const result = await applyUnblockChoice(
      { chatId: '85290000000@c.us', digits: '85290000000', contactName: '封鎖·惡意域名' },
      'unblock',
      {
        getChat: async () => ({
          async getContact() {
            return { unblock: async () => {} };
          },
        }),
        getContact: async (chat) => chat.getContact(),
        unblockContact: async () => {
          unblocked = true;
          return { unblocked: true, clearedRename: true, unmuted: false, errors: [] };
        },
      },
    );
    assert.equal(unblocked, true);
    assert.match(result.text, /已解除封鎖/);
    assert.match(result.text, /仲係收埋咗.*已封存/);
  });

  it('clears a legacy poll name only when the fresh contact still matches it', async () => {
    const blockName = '封鎖·惡意域名';
    const queue = createReviewQueue({ filePath: path.join(tempDir(), 'q.json') });
    queue.add({
      kind: 'unblock',
      pollId: 'ub-legacy',
      chatId: '85290000000@c.us',
      digits: '85290000000',
      contactName: blockName,
      blockContactName: blockName,
    });
    const poll = queue.get('ub-legacy');
    const calls = [];
    const liveContact = {
      id: '85290000000@c.us',
      name: blockName,
    };
    const client = {
      canUnblockContact: () => true,
      async unblockContact() {
        calls.push('unblock');
      },
      async deleteContactName(phone) {
        calls.push(`delete:${phone}`);
      },
      async saveContactName() {
        calls.push('save');
      },
    };
    let freshContactFetched = false;
    const result = await applyUnblockChoice(poll, 'unblock', {
      getChat: async (chatId) => ({ id: { _serialized: chatId } }),
      getContact: async () => {
        freshContactFetched = true;
        return liveContact;
      },
      unblockContact: (args) =>
        unblockContact({ ...args, client, pause: async () => {} }),
    });

    assert.equal(freshContactFetched, true);
    assert.equal(result.clearedRename, true);
    assert.deepEqual(calls, ['unblock', 'delete:85290000000']);
  });

  it('warns when unblock succeeds but clearing the bot label fails and logs the partial failure', async () => {
    let recorded = null;
    const result = await applyUnblockChoice(
      { chatId: '85290000000@c.us', digits: '85290000000', contactName: '封鎖·惡意域名' },
      'unblock',
      {
        getChat: async () => ({}),
        unblockContact: async () => ({
          unblocked: true,
          clearedRename: false,
          unmuted: false,
          errors: ['clear_rename:bridge 500'],
        }),
        recordBlock: async (record) => {
          recorded = record;
        },
      },
    );
    assert.equal(result.ok, true);
    assert.match(result.text, /已解除封鎖/);
    assert.match(result.text, /清唔走「封鎖·…」聯絡人標籤/);
    assert.match(result.text, /WhatsApp 聯絡人手動改返或刪除/);
    assert.equal(recorded.clearedRename, false);
    assert.deepEqual(recorded.errors, ['clear_rename:bridge 500']);
  });

  it('does not warn when the label clear is intentionally skipped for safety', async () => {
    let recorded = null;
    const result = await applyUnblockChoice(
      { chatId: '85290000000@c.us', digits: '85290000000', contactName: '封鎖·惡意域名' },
      'unblock',
      {
        getChat: async () => ({}),
        unblockContact: async () => ({
          unblocked: true,
          clearedRename: false,
          clearRenameSkipped: 'name_mismatch',
          unmuted: false,
          errors: [],
        }),
        recordBlock: async (record) => {
          recorded = record;
        },
      },
    );
    assert.equal(result.ok, true);
    assert.doesNotMatch(result.text, /清唔走/);
    assert.equal(recorded.clearedRename, false);
    assert.equal('errors' in recorded, false);
  });

  it('keeps the confirmation clean and records clearedRename when the label is cleared', async () => {
    let recorded = null;
    const result = await applyUnblockChoice(
      { chatId: '85290000000@c.us', digits: '85290000000', contactName: '封鎖·惡意域名' },
      'unblock',
      {
        getChat: async () => ({}),
        unblockContact: async () => ({
          unblocked: true,
          clearedRename: true,
          unmuted: true,
          errors: [],
        }),
        recordBlock: async (record) => {
          recorded = record;
        },
      },
    );
    assert.equal(result.ok, true);
    assert.match(result.text, /已解除封鎖/);
    assert.doesNotMatch(result.text, /清唔走/);
    assert.equal(recorded.clearedRename, true);
    assert.equal('errors' in recorded, false);
  });

  it('keeps block without calling unblockContact', async () => {
    let called = false;
    const result = await applyUnblockChoice(
      { chatId: '85290000000@c.us', digits: '85290000000' },
      'keep',
      {
        unblockContact: async () => {
          called = true;
          return { unblocked: true };
        },
      },
    );
    assert.equal(called, false);
    assert.match(result.text, /保持封鎖/);
  });
});

describe('voiding guided polls on edit', () => {
  it('voids only the open review polls for that message and routes them as void', () => {
    const queue = createReviewQueue({ filePath: path.join(tempDir(), 'q.json') });
    queue.add({ pollId: 'rv-1', messageId: 'm1', chatId: 'c1', resolved: false });
    queue.add({ pollId: 'rv-2', messageId: 'm2', chatId: 'c2', resolved: false });
    queue.add({ pollId: 'ub-1', kind: 'unblock', messageId: 'm1', chatId: 'c1', resolved: false });

    const voided = queue.voidByMessageId('m1', 'edited');
    assert.deepEqual(voided.map((item) => item.pollId), ['rv-1']);
    assert.equal(queue.get('rv-1').resolved, true);
    assert.equal(queue.get('rv-2').resolved, false);
    assert.equal(queue.get('ub-1').resolved, false);
    assert.deepEqual(queue.voidByMessageId('m1', 'edited'), []);

    assert.equal(routeSelfText({ body: '2', quotedId: 'rv-1', queue }).kind, 'voided');
    assert.equal(
      routeVote(
        { selectedOptions: [{ name: '只封存' }], parentMessage: { id: 'rv-1' } },
        { queue },
      ).kind,
      'voided',
    );
  });

});
