'use strict';

/**
 * Class-wide invariant tests for Rank 3:
 * Saved-Contact, Unknown-Status & Bot-Label Protection (LHA anti-false-block policy).
 *
 * Covers:
 * - lib/core/block-policy.js (isOperatorSavedContact, isUnsavedContact, savedContactStatus, blockEligibility, applyBlockPolicy)
 * - lib/operator/sender-contact.js (loadSenderContact)
 * - lib/store/bot-contact-names.js (record, wrote, wroteForNumber, forget across @lid/phone key rotation)
 * - lib/pipeline/handle-incoming.js (processIncomingMessage, executeWhatsAppWrite, executeContactLabel, executeClearContactLabel)
 * - lib/clients/wa-actions.js (blockAndRename, labelUnsavedContact, clearUnsavedContactLabel, unblockContact)
 * - lib/operator/apply-review-choice.js (applyReviewChoice, applyUnblockChoice, canRenameLiveContact)
 * - lib/operator/handlers.js (confirmUnblockChoice real handler wiring)
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
require('../scripts/block-log-test-setup');

const {
  applyBlockPolicy,
  blockEligibility,
  contactNameForBlock,
  isOperatorSavedContact,
  isUnsavedContact,
  savedContactStatus,
  SUSPICIOUS_PITCH_CONTACT_NAME,
} = require('./core/block-policy');
const { createBotContactNames } = require('./store/bot-contact-names');
const { loadSenderContact } = require('./operator/sender-contact');
const { processIncomingMessage } = require('./pipeline/handle-incoming');
const {
  blockAndRename,
  clearUnsavedContactLabel,
  labelUnsavedContact,
  unblockContact,
} = require('./clients/wa-actions');
const { applyReviewChoice, applyUnblockChoice } = require('./operator/apply-review-choice');
const { confirmUnblockChoice } = require('./operator/handlers');
const { createReviewQueue } = require('./store/review-queue');
const { createActionPacer } = require('./core/action-pacer');
const { createStubJevlikeClient } = require('../stub-jevlike');

const BLOCK_NAME = contactNameForBlock();
const PITCH_NAME = SUSPICIOUS_PITCH_CONTACT_NAME;

function makeLlmFetch(payload) {
  return async () =>
    new Response(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify(payload) } }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
}

describe('Rank 3 invariants — saved-contact, unknown-status & bot-label protection', () => {
  it('invariant: policy matrix (savedContact x mode x signal) enforces zero false auto-actions', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'contact-policy-matrix-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const feedPath = path.join(dir, 'threat-feed-hosts.json');
    fs.writeFileSync(feedPath, JSON.stringify({ hosts: ['feed-only-test.invalid'] }));
    const blockLogPath = path.join(dir, 'blocks.jsonl');

    const baseEnv = {
      BOT_STATE_DB_PATH: blockLogPath,
      THREAT_FEED_HOSTS_PATH: feedPath,
      LLM_REVIEW_MIN_CONFIDENCE: '0.7',
      LLM_REVIEW_COOLDOWN_MS: '0',
      PITCH_LABEL_ENABLED: 'true',
    };

    const signals = [
      {
        name: 'curated_url',
        body: '請登入 https://malicious-block-test.invalid/login 核實帳戶',
        llm: { action: 'block', strong: true, confidence: 0.95, reason: 'curated_scam' },
      },
      {
        name: 'curated_email',
        body: '請發電郵到 support@malicious-block-test.invalid 領取獎品',
        llm: { action: 'archive', strong: true, confidence: 0.95, reason: 'curated_email' },
      },
      {
        name: 'lookalike',
        body: '立即登入 https://hsbc-verify-login.com/check',
        llm: { action: 'archive', strong: true, confidence: 0.95, reason: 'lookalike' },
      },
      {
        name: 'feed_hit',
        body: '按此查看 https://feed-only-test.invalid/prize',
        llm: { action: 'archive', strong: true, confidence: 0.95, reason: 'feed_hit' },
      },
      {
        name: 'llm_scam',
        body: '快啲轉數快轉一萬蚊去我新戶口，急用',
        llm: { action: 'block', strong: true, confidence: 0.95, reason: 'model_only_scam' },
      },
      {
        name: 'pitch',
        body: '你好，我哋提供最新低息私人貸款，歡迎查詢',
        llm: { action: 'no_action', pitch: true, strong: false, confidence: 0.9, reason: 'sales_pitch' },
      },
    ];

    const modes = [
      { name: 'auto', operatorMode: 'auto', holdBlock: false },
      { name: 'guided', operatorMode: 'guided', holdBlock: false },
      { name: 'unset', operatorMode: 'auto', holdBlock: true },
    ];

    let seq = 0;
    for (const savedContact of [true, null, false]) {
      for (const mode of modes) {
        for (const signal of signals) {
          seq += 1;
          const digits = `8526100${String(seq).padStart(4, '0')}`;
          const chatId = `${digits}@c.us`;
          const calls = { archive: 0, block: 0, label: 0 };

          const out = await processIncomingMessage(
            {
              type: 'chat',
              body: signal.body,
              chatId,
              savedContact,
              messageId: `matrix-${seq}`,
            },
            {
              env: baseEnv,
              maskClient: createStubJevlikeClient('benign'),
              llmReview: {
                enabled: true,
                apiUrl: 'http://llm.test/v1',
                fetchImpl: makeLlmFetch(signal.llm),
              },
              operatorMode: mode.operatorMode,
              holdBlock: mode.holdBlock,
              resolveNumber: async () => ({ digits, unresolvedLid: false }),
              archiveChat: async () => { calls.archive += 1; },
              blockContact: async () => {
                calls.block += 1;
                return { blocked: true, renamed: true, muted: true, errors: [] };
              },
              labelContact: async () => {
                calls.label += 1;
                return { labelled: true };
              },
              recordBlock: async () => {},
            },
          );

          const label = `savedContact=${String(savedContact)} mode=${mode.name} signal=${signal.name}`;
          if (savedContact === true || savedContact === null) {
            assert.equal(calls.archive, 0, `${label}: must never auto-archive`);
            assert.equal(calls.block, 0, `${label}: must never auto-block`);
            assert.equal(calls.label, 0, `${label}: must never auto-label`);
            assert.equal(out.blocked, false, label);
            assert.equal(out.archived, false, label);
            assert.equal(out.labelled, false, label);
            if (signal.name !== 'pitch') {
              assert.equal(out.deferred, true, `${label}: suspicious verdict must defer to review card`);
            }
            continue;
          }

          // savedContact === false (unsaved)
          if (signal.name === 'pitch') {
            assert.equal(calls.block, 0, `${label}: pitch must never block`);
            assert.equal(calls.archive, 0, `${label}: pitch must never archive`);
            assert.equal(calls.label, mode.name === 'auto' ? 1 : 0, label);
            assert.equal(out.labelled, mode.name === 'auto', label);
          } else if (mode.name === 'guided') {
            assert.equal(calls.block, 0, `${label}: guided mode must never auto-block`);
            assert.equal(calls.archive, 0, `${label}: guided mode must never auto-archive`);
            assert.equal(out.deferred, true, label);
          } else if (mode.name === 'unset') {
            assert.equal(calls.block, 0, `${label}: unset mode must hold auto-block`);
            assert.equal(calls.archive, 0, `${label}: unset mode holds archive`);
            assert.equal(out.deferred, true, label);
            if (signal.name === 'curated_url') {
              assert.equal(out.decision.heldBlock, true, label);
            }
          } else if (signal.name === 'curated_url') {
            assert.equal(calls.block, 1, `${label}: unsaved curated URL + LLM scam auto-blocks in auto mode`);
            assert.equal(calls.archive, 1, label);
            assert.equal(out.decision.action, 'block', label);
          } else {
            // curated_email, lookalike, feed_hit, llm_scam: archive-only, NEVER auto-block
            assert.equal(calls.block, 0, `${label}: non-curated-URL signal must never auto-block`);
            assert.equal(calls.archive, 1, `${label}: confirmed scam archives in auto mode`);
            assert.equal(out.decision.action, 'archive', label);
          }
        }
      }
    }

    // Negative checks for unsaved curated_url: benign LLM or mask failure must never block or archive
    for (const [reason, depsOverride] of [
      [
        'llm_benign',
        {
          maskClient: createStubJevlikeClient('benign'),
          llmReview: {
            enabled: true,
            apiUrl: 'http://llm.test/v1',
            fetchImpl: makeLlmFetch({ action: 'no_action', pitch: false, confidence: 0.95, reason: 'benign' }),
          },
        },
      ],
      [
        'mask_failure',
        {
          maskClient: { async maskMessages() { throw new Error('mask 503'); } },
          llmReview: {
            enabled: true,
            apiUrl: 'http://llm.test/v1',
            fetchImpl: async () => assert.fail('LLM must not be called on mask failure'),
          },
        },
      ],
    ]) {
      const calls = { archive: 0, block: 0 };
      const out = await processIncomingMessage(
        {
          type: 'chat',
          body: '請登入 https://malicious-block-test.invalid/login',
          chatId: `85261990001@c.us`,
          savedContact: false,
          messageId: `neg-${reason}`,
        },
        {
          env: baseEnv,
          ...depsOverride,
          operatorMode: 'auto',
          holdBlock: false,
          resolveNumber: async () => ({ digits: '85261990001', unresolvedLid: false }),
          archiveChat: async () => { calls.archive += 1; },
          blockContact: async () => {
            calls.block += 1;
            return { blocked: true, renamed: true, muted: true, errors: [] };
          },
        },
      );
      assert.equal(calls.block, 0, `${reason}: must not auto-block`);
      assert.equal(calls.archive, 0, `${reason}: must not auto-archive`);
      assert.equal(out.decision.action, 'ignore', reason);
    }

    // Mid-pacing refresh race: unsaved sender becomes saved or unknown before write -> 0 writes, deferred
    for (const [raceName, liveContact] of [
      ['became_saved', { id: '85261990002@c.us', isMyContact: true, name: 'Mom' }],
      ['became_unknown', { id: '85261990002@c.us', isMyContact: undefined }],
      ['lookup_null', null],
    ]) {
      const calls = { archive: 0, block: 0, rename: 0 };
      const botContactNames = createBotContactNames();
      const out = await processIncomingMessage(
        {
          type: 'chat',
          body: '請登入 https://malicious-block-test.invalid/login',
          chatId: '85261990002@c.us',
          savedContact: false,
          messageId: `race-${raceName}`,
        },
        {
          env: baseEnv,
          maskClient: createStubJevlikeClient('benign'),
          llmReview: {
            enabled: true,
            apiUrl: 'http://llm.test/v1',
            fetchImpl: makeLlmFetch({ action: 'block', strong: true, confidence: 0.95, reason: 'scam' }),
          },
          operatorMode: 'auto',
          holdBlock: false,
          botContactNames,
          resolveNumber: async () => ({ digits: '85261990002', unresolvedLid: false }),
          refreshContact: async () => liveContact,
          archiveChat: async () => { calls.archive += 1; },
          blockContact: (info) =>
            blockAndRename({
              client: {
                canBlockContact: () => true,
                async blockContact() { calls.block += 1; },
                async saveContactName() { calls.rename += 1; },
              },
              contact: { id: '85261990002@c.us', isMyContact: false },
              chat: { id: '85261990002@c.us' },
              digits: info.digits,
              contactName: info.contactName,
              refreshUnsavedContact: async () => liveContact,
              botContactNames,
            }),
        },
      );
      assert.equal(calls.block, 0, `${raceName}: must not block after contact ceased to be unsaved`);
      assert.equal(calls.rename, 0, `${raceName}: must not rename`);
      assert.equal(calls.archive, 0, `${raceName}: must not archive`);
      assert.equal(out.deferred, true, `${raceName}: must defer to review card`);
    }
  });

  it('holds every remaining automatic write when contact sync drops during pacing', async () => {
    const digits = '85261231234';
    const id = digits + '@c.us';
    for (const stopAt of [1, 2, 3, 4, 5]) {
      const names = createBotContactNames();
      const contact = { id, isMyContact: true, name: PITCH_NAME, contactsSynced: true };
      names.record(contact, digits, PITCH_NAME);
      const writes = [];
      let pauses = 0;
      const pause = async () => { contact.contactsSynced = ++pauses < stopAt; };
      const refreshContact = async () => ({ ...contact });
      let logged;
      const client = {
        async blockContact() { writes.push('block'); },
        async saveContactName(phone, name) { contact.name = name; writes.push('rename'); },
        async muteChat() { writes.push('mute'); return true; },
      };
      const result = await processIncomingMessage({
        type: 'chat', chatId: id, savedContact: false, body: 'https://malicious-block-test.invalid/login',
      }, {
        env: { LLM_REVIEW_COOLDOWN_MS: '0' },
        operatorMode: 'auto',
        maskClient: createStubJevlikeClient('benign'),
        llmReview: {
          enabled: true, apiUrl: 'http://llm.test/v1',
          fetchImpl: makeLlmFetch({ action: 'block', strong: true, confidence: 0.95, reason: 'scam' }),
        },
        botContactNames: names,
        resolveNumber: async () => ({ digits, unresolvedLid: false }),
        refreshContact,
        pauseAction: pause,
        blockContact: () => blockAndRename({
          client, chat: { id }, contact, digits, contactName: BLOCK_NAME, pause,
          refreshUnsavedContact: refreshContact, botContactNames: names,
        }),
        archiveChat: async () => { writes.push('archive'); },
        recordBlock: (row) => { logged = row; },
      });
      assert.deepEqual(writes, ['block', 'rename', 'mute', 'archive'].slice(0, stopAt - 1), 'pause ' + stopAt);
      if (!logged?.renamed || contact.contactsSynced) continue;
      assert.equal(result.savedContact, null, 'the undo poll must retain unknown ownership');
      assert.equal(logged.savedContact, null, 'history must retain unknown ownership');
      contact.contactsSynced = true;
      const deletions = [];
      const undo = await unblockContact({
        client: {
          async unblockContact() {},
          async deleteContactName(...args) { deletions.push(args); },
        },
        contact, digits, blockContactName: logged.contactName, renamed: logged.renamed,
        savedContact: logged.savedContact, botContactNames: names, refreshContact,
      });
      assert.equal(undo.clearedRename, true);
      assert.deepEqual(deletions, [[digits, BLOCK_NAME]]);
    }
  });

  it('invariant: block-policy, sender-contact & bot-contact-names handle saved, unknown, and @lid rotation', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'contact-names-rot-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const filePath = path.join(dir, 'bot-contact-names.json');
    const names = createBotContactNames({ filePath });

    const digits = '85261234567';
    const cUsId = `${digits}@c.us`;
    const lidId = '555111222@lid';

    // Record bot label under @c.us + digits + @lid extraId
    names.record({ id: { _serialized: cUsId } }, digits, PITCH_NAME, { extraIds: [lidId] });
    const reloaded = createBotContactNames({ filePath });

    // Both @c.us and @lid identities match while name is still bot-written
    for (const contact of [
      { id: cUsId, isMyContact: true, name: PITCH_NAME },
      { id: { _serialized: lidId }, isMyContact: true, name: PITCH_NAME },
    ]) {
      assert.equal(reloaded.wrote(contact), true);
      assert.equal(isOperatorSavedContact(contact, reloaded), false);
      assert.equal(isUnsavedContact(contact, reloaded), true);
      assert.equal(savedContactStatus(contact, reloaded), false);
      const cold = { ...contact, contactsSynced: false };
      assert.equal(savedContactStatus(cold, reloaded), null);
      assert.equal(isUnsavedContact(cold, reloaded), false);
      const fromLid = await loadSenderContact({
        resolveLidMappings: async () => [{ lid: lidId, pn: cUsId }],
        getContact: async () => ({ id: cUsId, isMyContact: false, contactsSynced: true }),
      }, { senderId: lidId, contact: cold, botContactNames: reloaded });
      assert.equal(savedContactStatus(fromLid, reloaded), null);
    }

    // User renames the contact -> immediately protected as saved on both @c.us and @lid
    for (const contact of [
      { id: cUsId, isMyContact: true, name: '陳醫生' },
      { id: { _serialized: lidId }, isMyContact: true, name: '陳醫生' },
    ]) {
      assert.equal(reloaded.wrote(contact), false);
      assert.equal(isOperatorSavedContact(contact, reloaded), true);
      assert.equal(isUnsavedContact(contact, reloaded), false);
      assert.equal(savedContactStatus(contact, reloaded), true);
    }

    // Another contact saved by the user under the exact same label text stays protected
    for (const other of [
      { id: '85269999999@c.us', isMyContact: true, name: PITCH_NAME },
      { id: '999888777@lid', isMyContact: true, name: PITCH_NAME },
    ]) {
      assert.equal(reloaded.wrote(other), false);
      assert.equal(isOperatorSavedContact(other, reloaded), true);
      assert.equal(savedContactStatus(other, reloaded), true);
    }

    // Unknown status never reads as unsaved or eligible for auto-block
    for (const unknown of [null, undefined, { id: cUsId, isMyContact: undefined }]) {
      assert.equal(isOperatorSavedContact(unknown, reloaded), false);
      assert.equal(isUnsavedContact(unknown, reloaded), false);
      assert.equal(savedContactStatus(unknown, reloaded), null);
    }
    for (const status of [true, null, undefined]) {
      assert.equal(
        blockEligibility({ savedContact: status, heuristic: { hit: true, id: 'malicious_host' } }),
        null,
      );
      assert.equal(
        applyBlockPolicy({ action: 'archive', archiveReason: 'context_llm' }, {
          savedContact: status,
          heuristic: { hit: true, id: 'malicious_host' },
        }).action,
        'archive',
      );
    }

    // loadSenderContact fails closed on unresolved @lid, keeps saved @lid, and resolves bot-labelled phone contact
    const unresolvedLid = await loadSenderContact(
      { resolveLidMappings: async () => [], getContact: async () => ({ id: cUsId, isMyContact: false }) },
      { senderId: lidId, contact: { id: lidId, isMyContact: false }, botContactNames: reloaded },
    );
    assert.equal(unresolvedLid, null);

    const savedLidFallback = await loadSenderContact(
      { resolveLidMappings: async () => { throw new Error('bridge down'); } },
      { senderId: lidId, contact: { id: lidId, isMyContact: true, name: 'Mom' }, botContactNames: reloaded },
    );
    assert.equal(savedContactStatus(savedLidFallback, reloaded), true);

    const botLabelledViaPhone = await loadSenderContact(
      {
        resolveLidMappings: async () => [{ lid: lidId, pn: `${digits}@s.whatsapp.net` }],
        getContact: async () => ({ id: cUsId, isMyContact: true, name: PITCH_NAME }),
      },
      { senderId: lidId, contact: { id: lidId, isMyContact: true, name: PITCH_NAME }, botContactNames: reloaded },
    );
    assert.equal(savedContactStatus(botLabelledViaPhone, reloaded), false);

    // forget clears both @c.us and @lid keys
    reloaded.forget({ id: cUsId }, digits, { extraIds: [lidId] });
    assert.equal(reloaded.wrote({ id: cUsId, name: PITCH_NAME }), false);
    assert.equal(reloaded.wrote({ id: lidId, name: PITCH_NAME }), false);
    assert.equal(reloaded.wroteForNumber(digits, PITCH_NAME), false);
  });

  it('invariant: guided block, label, clear-label, and unblock never rename or delete saved/unknown contacts', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'contact-actions-inv-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const env = { BOT_STATE_DB_PATH: path.join(dir, 'blocks.jsonl') };

    // 1. labelUnsavedContact & clearUnsavedContactLabel protect saved, unknown, and user-saved-same-text
    for (const [label, contact] of [
      ['saved_named', { id: '85261111111@c.us', isMyContact: true, name: 'Alice' }],
      ['saved_same_text', { id: '85261111111@c.us', isMyContact: true, name: PITCH_NAME }],
      ['unknown_flag', { id: '85261111111@c.us', isMyContact: undefined }],
      ['cold_bot_label', { id: '85261111111@c.us', isMyContact: true, name: PITCH_NAME, contactsSynced: false }],
      ['cold_unsaved', { id: '85261111111@c.us', isMyContact: false, contactsSynced: false }],
      ['missing_contact', null],
    ]) {
      const writes = [];
      const names = createBotContactNames();
      if (label === 'cold_bot_label') names.record(contact, '85261111111', PITCH_NAME);
      const client = {
        async saveContactName(...args) { writes.push(['save', ...args]); },
        async deleteContactName(...args) { writes.push(['delete', ...args]); },
      };
      const labelled = await labelUnsavedContact({
        client,
        digits: '85261111111',
        contactName: PITCH_NAME,
        refreshUnsavedContact: async () => contact,
        botContactNames: names,
      });
      const cleared = await clearUnsavedContactLabel({
        client,
        digits: '85261111111',
        contactName: PITCH_NAME,
        refreshUnsavedContact: async () => contact,
        botContactNames: names,
      });
      assert.equal(labelled.labelled, false, label);
      assert.equal(cleared.cleared, false, label);
      assert.deepEqual(writes, [], `${label}: must not save or delete contact name`);
    }

    // 2. Guided block (applyReviewChoice) never renames saved or unknown contacts
    for (const [label, recordSaved, liveContact] of [
      ['saved_contact', true, { id: '85262222222@c.us', isMyContact: true, name: 'Dad' }],
      ['unknown_record_and_live', null, { id: '85262222222@c.us', isMyContact: undefined, name: '' }],
      ['unknown_missing_live', null, null],
      ['user_saved_same_block_name', false, { id: '85262222222@c.us', isMyContact: true, name: BLOCK_NAME }],
    ]) {
      const saveCalls = [];
      const botContactNames = createBotContactNames();
      const result = await applyReviewChoice(
        {
          chatId: '85262222222@c.us',
          digits: '85262222222',
          savedContact: recordSaved,
          contactName: BLOCK_NAME,
        },
        'block',
        {
          env,
          botContactNames,
          getChat: async () => ({ id: '85262222222@c.us' }),
          getContact: async () => liveContact || { id: '85262222222@c.us' },
          refreshContact: async () => liveContact,
          archiveChat: async () => {},
          blockContact: (info) =>
            blockAndRename({
              ...info,
              digits: info.record.digits,
              botContactNames,
              client: {
                canBlockContact: () => true,
                async blockContact() {},
                async saveContactName(...args) { saveCalls.push(args); },
              },
            }),
        },
      );
      assert.equal(result.blocked, true, label);
      assert.equal(result.renamed, false, label);
      assert.deepEqual(saveCalls, [], `${label}: guided block must not rename`);
    }

    // 3. unblockContact, applyUnblockChoice, and confirmUnblockChoice never delete saved/unknown
    //    contacts unless botContactNames.wrote(liveContact) is strictly true
    const unblockMatrix = [
      { label: 'saved_true_no_tracker', savedContact: true, renamed: undefined, tracked: false, expectDelete: false },
      { label: 'saved_true_renamed_true_untracked', savedContact: true, renamed: true, tracked: false, expectDelete: false },
      { label: 'saved_null_renamed_omitted_no_tracker', savedContact: null, renamed: undefined, tracked: false, expectDelete: false },
      { label: 'saved_null_renamed_true_untracked', savedContact: null, renamed: true, tracked: false, expectDelete: false },
      { label: 'saved_null_renamed_false_tracked', savedContact: null, renamed: false, tracked: true, expectDelete: false },
      { label: 'saved_null_bot_tracked', savedContact: null, renamed: undefined, tracked: true, expectDelete: true },
      { label: 'saved_true_bot_tracked', savedContact: true, renamed: true, tracked: true, expectDelete: false },
      { label: 'saved_false_renamed_false', savedContact: false, renamed: false, tracked: false, expectDelete: false },
      { label: 'saved_false_renamed_true', savedContact: false, renamed: true, tracked: false, expectDelete: true },
    ];

    for (const row of unblockMatrix) {
      const digits = '85291234567';
      const chatId = `${digits}@c.us`;
      const liveContact = { id: chatId, name: BLOCK_NAME, isMyContact: true };

      // 3a. Direct unblockContact
      {
        const botContactNames = row.tracked ? createBotContactNames() : undefined;
        if (row.tracked) botContactNames.record(liveContact, digits, BLOCK_NAME);
        const deleteCalls = [];
        const client = {
          canUnblockContact: () => true,
          async unblockContact() {},
          async getChatContact() { return liveContact; },
          async deleteContactName(p, n) { deleteCalls.push([p, n]); },
        };
        const out = await unblockContact({
          client,
          contact: liveContact,
          chat: { id: chatId },
          digits,
          blockContactName: BLOCK_NAME,
          renamed: row.renamed,
          savedContact: row.savedContact,
          botContactNames,
          pause: async () => {},
        });
        assert.equal(out.unblocked, true, `direct:${row.label}`);
        assert.equal(out.clearedRename, row.expectDelete, `direct:${row.label}`);
        assert.equal(deleteCalls.length, row.expectDelete ? 1 : 0, `direct:${row.label}`);
        if (row.tracked && row.expectDelete) {
          assert.equal(botContactNames.wrote(liveContact), false, `direct:${row.label}: must forget`);
        }
      }

      // 3b. applyUnblockChoice
      {
        const botContactNames = row.tracked ? createBotContactNames() : createBotContactNames();
        if (row.tracked) botContactNames.record(liveContact, digits, BLOCK_NAME);
        const deleteCalls = [];
        const client = {
          canUnblockContact: () => true,
          async unblockContact() {},
          async getChatContact() { return liveContact; },
          async deleteContactName(p, n) { deleteCalls.push([p, n]); },
        };
        const out = await applyUnblockChoice(
          {
            chatId,
            digits,
            blockContactName: BLOCK_NAME,
            renamed: row.renamed,
            savedContact: row.savedContact,
          },
          'unblock',
          {
            env,
            getChat: async () => ({ id: chatId }),
            getContact: async () => liveContact,
            unblockContact: (info) =>
              unblockContact({ ...info, client, botContactNames, pause: async () => {} }),
          },
        );
        assert.equal(out.unblocked, true, `applyUnblockChoice:${row.label}`);
        assert.equal(out.clearedRename, row.expectDelete, `applyUnblockChoice:${row.label}`);
        assert.equal(deleteCalls.length, row.expectDelete ? 1 : 0, `applyUnblockChoice:${row.label}`);
      }

      // 3c. confirmUnblockChoice (operator-handlers wiring)
      {
        const botContactNames = createBotContactNames();
        if (row.tracked) botContactNames.record(liveContact, digits, BLOCK_NAME);
        const queue = createReviewQueue({ filePath: path.join(dir, `q-${row.label}.json`) });
        const pollId = `ub-${row.label}`;
        queue.add({
          kind: 'unblock',
          pollId,
          chatId,
          digits,
          blockContactName: BLOCK_NAME,
          renamed: row.renamed,
          savedContact: row.savedContact,
          resolved: false,
        });
        const deleteCalls = [];
        const transport = {
          getSelfWid: () => 'me@c.us',
          async getChat(id) { return { id }; },
          async getChatContact() { return liveContact; },
          canUnblockContact: () => true,
          async unblockContact() {},
          async deleteContactName(p, n) { deleteCalls.push([p, n]); },
          async sendText() {},
        };
        await confirmUnblockChoice(
          transport,
          queue,
          createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
          'unblock',
          pollId,
          { botContactNames, env: { BOT_STATE_DB_PATH: path.join(dir, `unblock-${row.label}.jsonl`) } },
        );
        assert.equal(deleteCalls.length, row.expectDelete ? 1 : 0, `confirmUnblockChoice:${row.label}`);
      }
    }

    // 4. Refresh race during unblock: tracked before wait, refreshed to untracked/different contact -> 0 deletes
    {
      const digits = '85291234567';
      const botContactNames = createBotContactNames();
      botContactNames.record({ id: `${digits}@c.us` }, digits, BLOCK_NAME);
      const deleteCalls = [];
      const out = await unblockContact({
        client: {
          canUnblockContact: () => true,
          async unblockContact() {},
          async deleteContactName(p, n) { deleteCalls.push([p, n]); },
        },
        contact: { id: `${digits}@c.us`, name: BLOCK_NAME, isMyContact: true },
        chat: { id: `${digits}@c.us` },
        digits,
        blockContactName: BLOCK_NAME,
        savedContact: null,
        botContactNames,
        pause: async () => {},
        // Refreshed contact has an untracked id (e.g. unmapped @lid)
        refreshContact: async () => ({ id: 'untracked@lid', name: BLOCK_NAME, isMyContact: true }),
      });
      assert.equal(out.unblocked, true);
      assert.equal(out.clearedRename, false);
      assert.equal(deleteCalls.length, 0);
    }
  });
});
