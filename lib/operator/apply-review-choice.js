'use strict';

const { appendBlockRecord, defaultBlockLogPath } = require('../store/block-log');
const { randomUUID } = require('node:crypto');
const { buildActionNotice } = require('../core/action-notice');
const { renameOutcome, muteOutcome } = require('./guided-action');
const { isOperatorSavedContact, isUnsavedContact } = require('../core/block-policy');
const log = require('../core/log');

const ACTION_FAILED_TEXT = '做唔到，冇改動。請遲啲再撳一次。如果一直都唔得，請搵幫你裝嘅人。';

function hasUserName(contact, botContactNames) {
  return Boolean(
    contact &&
    typeof contact.name === 'string' &&
    contact.name.trim() &&
    !(botContactNames && botContactNames.wrote(contact)),
  );
}

function isSavedContact(contact, botContactNames) {
  return isOperatorSavedContact(contact, botContactNames) || hasUserName(contact, botContactNames);
}

function canRenameLiveContact(contact, botContactNames) {
  return isUnsavedContact(contact, botContactNames) && !hasUserName(contact, botContactNames);
}

function confirmation(choice, result, record) {
  if (choice === 'leave') return '好，唔處理。我冇封鎖，亦冇收埋對話。';
  if (choice === 'archive' || choice === 'block') {
    return buildActionNotice({
      action: choice,
      review: true,
      blocked: Boolean(result && result.blocked),
      archived: !(result && result.archived === false),
      listName: record && (record.listName || record.pushName),
      digits: record && record.digits,
      heuristicId: record && record.heuristicId,
      archiveReason: record && record.archiveReason,
    });
  }
  return '已經處理咗。';
}

async function applyReviewChoice(record, choice, deps = {}) {
  if (!record) return { ok: false, action: null, text: '搵唔到呢條待處理訊息。' };
  if (choice === 'leave') {
    const text = record.afterRestart ? '好，唔處理。今次冇再改動。' : confirmation('leave');
    return { ok: true, action: 'leave', text };
  }
  if (choice !== 'archive' && choice !== 'block') {
    return { ok: false, action: null, text: '睇唔明呢個選擇。' };
  }
  if (typeof deps.getChat !== 'function') {
    return { ok: false, action: choice, text: '而家開唔到呢個對話，冇改動。請遲啲再撳一次。' };
  }

  // An edit can void the poll while this waits its turn; nothing is changed after that.
  const current = () => typeof deps.isCurrent !== 'function' || deps.isCurrent();
  const voided = { ok: false, action: choice, voided: true, text: '' };
  const run = async () => {
    if (!current()) return voided;
    const chat = await deps.getChat(record.chatId);
    if (choice === 'archive') {
      if (typeof deps.pause === 'function') await deps.pause();
      if (!current()) return voided;
      await deps.archiveChat(chat, record);
      return { ok: true, action: 'archive', text: confirmation('archive', null, record) };
    }

    let blockResult;
    let savedContact = Boolean(record.savedContact);
    let listName = record.listName || record.pushName || null;
    function observeContact(contact) {
      savedContact = savedContact || isSavedContact(contact, deps.botContactNames);
      if (hasUserName(contact, deps.botContactNames)) listName = contact.name.trim();
      deps.observePerson?.({ savedContact, listName });
    }
    let allowRename = false;
    const readVerifiedContact = typeof deps.refreshContact === 'function'
      ? deps.refreshContact
      : deps.getContact;
    try {
      const contact = typeof deps.getContact === 'function' ? await deps.getContact(chat, record) : null;
      const verified = typeof deps.refreshContact === 'function'
        ? await deps.refreshContact(chat, record)
        : contact;
      observeContact(verified);
      allowRename = !savedContact && canRenameLiveContact(verified, deps.botContactNames);
      blockResult = await deps.blockContact({
        chat,
        contact,
        record,
        contactName: allowRename ? record.contactName : null,
        isCurrent: current,
        canRenameContact: async () => {
          const latest = typeof readVerifiedContact === 'function' ? await readVerifiedContact(chat, record) : null;
          observeContact(latest);
          return !savedContact && canRenameLiveContact(latest, deps.botContactNames);
        },
      });
    } catch (err) {
      blockResult = {
        blocked: false,
        errors: [`block:${err && err.message ? err.message : String(err)}`],
      };
    }
    if (!(blockResult && blockResult.blocked) && !current()) return voided;
    let archived = false;
    let archiveError = null;
    try {
      if (typeof deps.pause === 'function') await deps.pause();
      if (!current()) throw new Error('poll voided by edit');
      await deps.archiveChat(chat, record);
      archived = true;
    } catch (err) {
      archiveError = err && err.message ? err.message : String(err);
    }
    const recordAccountId =
      (typeof deps.accountId === 'string' && deps.accountId) ||
      (typeof record.accountId === 'string' && record.accountId) ||
      null;
    const renamed = record.guidedAction ? renameOutcome(record.guidedAction) : Boolean(blockResult?.renamed);
    const logRecord = {
      blockId: deps.actionId || randomUUID(),
      at: new Date().toISOString(),
      ...(recordAccountId ? { accountId: recordAccountId } : {}),
      source: 'operator',
      chatId: record.chatId,
      digits: record.digits || null,
      pushName: record.pushName || null,
      listName,
      archiveReason: record.archiveReason || null,
      blockReason: record.blockReason || 'operator',
      heuristicId: record.heuristicId || null,
      contactName: allowRename && !savedContact ? record.contactName || null : null,
      savedContact,
      renamed,
      blocked: Boolean(blockResult && blockResult.blocked),
      muted: record.guidedAction
        ? muteOutcome(record.guidedAction.effects)
        : Boolean(blockResult && blockResult.muted),
      archived,
      errors: [
        ...((blockResult && blockResult.errors) || []),
        ...(archiveError ? [`archive:${archiveError}`] : []),
      ],
    };
    let logError = null;
    try {
      if (typeof deps.recordBlock === 'function') await deps.recordBlock(logRecord);
      else appendBlockRecord(logRecord, deps.stateDb || defaultBlockLogPath(deps.env), { env: deps.env });
    } catch (err) {
      logError = err && err.message ? err.message : String(err);
      if (!(blockResult && blockResult.blocked) && !archived) throw err;
    }
    return {
      ok: Boolean(blockResult && blockResult.blocked) || archived,
      ...(!logError ? { blockId: logRecord.blockId } : {}),
      action: 'block',
      blocked: Boolean(blockResult && blockResult.blocked),
      renamed,
      savedContact,
      listName,
      text: confirmation(
        'block',
        { blocked: Boolean(blockResult && blockResult.blocked), archived },
        { ...record, listName },
      ),
      archiveError,
      ...(logError ? { logError } : {}),
    };
  };

  try {
    if (typeof deps.exclusive === 'function') return await deps.exclusive(run);
    return await run();
  } catch (err) {
    log.error('operator review action failed', { action: choice, error: err && err.message ? err.message : String(err) });
    return { ok: false, action: choice, text: ACTION_FAILED_TEXT };
  }
}

function unblockConfirmation(result) {
  if (result && result.unblocked) {
    const base = '已解除封鎖。對話可能仲係收埋咗，你可以喺 WhatsApp「已封存」入面搵返，打開之後可以取消封存。';
    const clearRenameFailed =
      Array.isArray(result.errors) &&
      result.errors.some((e) => typeof e === 'string' && e.startsWith('clear_rename:'));
    if (!clearRenameFailed) return base;
    return `${base}\n注意：助手暫時清唔走「封鎖·…」聯絡人標籤，你可以喺 WhatsApp 聯絡人手動改返或刪除。`;
  }
  return '保持封鎖。';
}

async function applyUnblockChoice(record, choice, deps = {}) {
  if (!record) return { ok: false, action: null, text: '搵唔到呢條待處理訊息。' };
  if (choice === 'keep') {
    return { ok: true, action: 'keep', text: unblockConfirmation({ unblocked: false }) };
  }
  if (choice !== 'unblock') {
    return { ok: false, action: null, text: '睇唔明呢個選擇。' };
  }
  if (typeof deps.getChat !== 'function') {
    return { ok: false, action: 'unblock', text: '而家開唔到呢個對話，冇改動。請遲啲再撳一次。' };
  }

  const run = async () => {
    const chat = await deps.getChat(record.chatId);
    const contact =
      typeof deps.getContact === 'function' ? await deps.getContact(chat, record) : null;
    if (typeof deps.unblockContact !== 'function') {
      return { ok: false, action: 'unblock', text: '而家解除唔到封鎖。' };
    }
    const unblockResult = await deps.unblockContact({
      chat,
      contact,
      record,
      digits: record.digits,
      blockContactName: record.blockContactName || record.contactName,
      renamed: record.renamed,
      savedContact: record.savedContact,
    });
    let logError = null;
    if (unblockResult && unblockResult.unblocked) {
      const recordAccountId =
        (typeof deps.accountId === 'string' && deps.accountId) ||
        (typeof record.accountId === 'string' && record.accountId) ||
        null;
      const logRecord = {
        at: new Date().toISOString(),
        ...(recordAccountId ? { accountId: recordAccountId } : {}),
        source: 'operator',
        chatId: record.chatId,
        digits: record.digits || null,
        blocked: false,
        unblocked: true,
        ...(typeof unblockResult.clearedRename === 'boolean'
          ? { clearedRename: unblockResult.clearedRename }
          : {}),
        ...(Array.isArray(unblockResult.errors) && unblockResult.errors.length > 0
          ? { errors: unblockResult.errors }
          : {}),
        ...(deps.actionId ? { blockId: deps.actionId } : {}),
      };
      try {
        if (typeof deps.recordBlock === 'function') await deps.recordBlock(logRecord);
        else appendBlockRecord(logRecord, deps.stateDb || defaultBlockLogPath(deps.env), { env: deps.env });
      } catch (err) {
        logError = err && err.message ? err.message : String(err);
      }
    }
    return {
      ok: Boolean(unblockResult && unblockResult.unblocked),
      action: 'unblock',
      text: unblockConfirmation(unblockResult),
      ...unblockResult,
      ...(logError ? { logError } : {}),
    };
  };

  try {
    if (typeof deps.exclusive === 'function') return await deps.exclusive(run);
    return await run();
  } catch (err) {
    log.error('operator unblock action failed', { error: err && err.message ? err.message : String(err) });
    return { ok: false, action: 'unblock', text: ACTION_FAILED_TEXT };
  }
}

module.exports = {
  confirmation,
  applyReviewChoice,
  applyUnblockChoice,
};
